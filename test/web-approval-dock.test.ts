import { act, createElement, type ReactNode } from 'react';
import type { Root } from 'react-dom/client';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { Block } from '../src/interaction/blocks';
import type { Answer, SendAnswer } from '../web/src/views/ApprovalCard';
import { FakeEvent, type FakeNode, installFakeWindow } from './fake-dom';

/*
 * The approval dock in a running page: a pending approval sits on the composer, out of the transcript, until it is
 * answered; then the transcript draws it, answered, where the call was. A card answered from the dock folds its
 * buttons away there first, so the fold is never cut short by the move. The transcript here is a stand-in that draws
 * every approval the dock does not hold, as Transcript does with its `docked` set.
 */

vi.mock('@astryxdesign/core/DropdownMenu', async () => {
  const { createElement, Fragment } = await import('react');
  type Item = { label?: string; onClick?: () => void };
  const trigger = { id: 'menu', ref: () => {}, 'aria-haspopup': 'menu', 'aria-expanded': false, 'aria-controls': 'm' };
  return {
    DropdownMenu: ({ items, renderTrigger }: { items: Item[]; renderTrigger: (t: object) => ReactNode }) =>
      createElement(
        Fragment,
        null,
        renderTrigger(trigger),
        createElement(
          'div',
          { role: 'menu' },
          items.map((item, i) =>
            createElement('button', { key: i, type: 'button', role: 'menuitem', onClick: item.onClick }, item.label),
          ),
        ),
      ),
  };
});

type Approval = Extract<Block, { kind: 'approval' }>;

const REDUCE_MOTION = '(prefers-reduced-motion: reduce)';

const approval = (n: number, over: Partial<Approval> = {}): Approval => ({
  id: `t:${n}`,
  kind: 'approval',
  turnId: 't',
  decisionId: `d${n}`,
  tool: 'run_command',
  label: `step ${n}`,
  risk: 'exec',
  choices: ['yes', 'edit', 'feedback', 'no'],
  command: `step ${n}`,
  ...over,
});

const win = installFakeWindow();
vi.stubGlobal('HTMLButtonElement', class {});
vi.stubGlobal('HTMLInputElement', class {});
let createRoot: typeof import('react-dom/client').createRoot;
let card: typeof import('../web/src/views/ApprovalCard');
const mounted: { root: Root; node: FakeNode }[] = [];

beforeAll(async () => {
  ({ createRoot } = await import('react-dom/client'));
  card = await import('../web/src/views/ApprovalCard');
});

afterEach(async () => {
  for (const { root, node } of mounted.splice(0)) {
    await act(async () => root.unmount());
    node.parentNode?.removeChild(node);
  }
  win.matching.clear();
});

afterAll(() => {
  vi.unstubAllGlobals();
});

/** The conversation's part that matters here: a transcript of approvals, and the dock on the composer under it. */
function Page({ blocks, onAnswer }: { blocks: Approval[]; onAnswer: SendAnswer }): ReactNode {
  const dock = card.useApprovalDock(blocks);
  const inline = blocks.filter((b) => !dock.ids.has(b.id));
  return createElement(
    'div',
    null,
    createElement(
      'ol',
      { className: 'transcript' },
      inline.map((b) =>
        createElement('li', { key: b.id }, createElement(card.ApprovalCard, { block: b, onAnswer, autoFocus: false })),
      ),
    ),
    createElement(card.ApprovalDock, { approvals: dock.approvals, onAnswer, onKeep: dock.keep }),
  );
}

/** A page showing `blocks`; `send` is what the engine's link says about each answer (by default, that it got there). */
async function page(blocks: Approval[], send: () => Promise<boolean> = () => Promise.resolve(true)) {
  const answers: Answer[] = [];
  const node = win.document.createElement('div');
  win.document.body.appendChild(node);
  const root = createRoot(node as unknown as Element);
  mounted.push({ root, node });
  const onAnswer = (_decisionId: string, answer: Answer) => {
    answers.push(answer);
    return send();
  };
  const render = (b: Approval[]) => act(async () => root.render(createElement(Page, { blocks: b, onAnswer })));
  await render(blocks);
  const fire = (target: FakeNode, type: string, init: ConstructorParameters<typeof FakeEvent>[1] = {}) =>
    act(async () => {
      target.dispatchEvent(new FakeEvent(type, init));
    });
  const dock = () => node.querySelector('.approval-dock');
  const transcript = () => node.querySelector('.transcript');
  /** The cards in a part of the page, in order, each by the command it shows. */
  const cards = (part: FakeNode | null) =>
    part?.querySelectorAll('.approval').map((c) => c.querySelector('.approval-preview')?.textContent) ?? [];
  return {
    answers,
    render,
    docked: () => cards(dock()),
    inline: () => cards(transcript()),
    answered: () => transcript()?.querySelector('.approval-answer')?.textContent,
    /** Presses a docked card's button, found by the words it starts with (its key hint follows them). */
    press: (command: string, name: string) => {
      const at = dock()
        ?.querySelectorAll('.approval')
        .find((c) => c.querySelector('.approval-preview')?.textContent === command);
      const found = at?.querySelectorAll('button').find((b) => b.textContent.startsWith(name));
      if (!found) throw new Error(`no ${name} on ${command}`);
      return fire(found, 'click');
    },
    hints: () =>
      dock()
        ?.querySelectorAll('.approval-key')
        .map((h) => h.textContent) ?? [],
    /** Presses a key with the focus on the page itself. */
    key: (key: string, mods: { ctrlKey?: boolean; metaKey?: boolean } = {}) =>
      fire(win.document.body, 'keydown', { key, ...mods }),
    foldEnds: () => {
      const fold = dock()?.querySelector('[data-folding]');
      if (!fold) throw new Error('nothing is folding');
      return fire(fold, 'animationend');
    },
  };
}

describe('the approval dock', () => {
  it('holds a pending approval out of the transcript, and gives it back answered once its fold is over', async () => {
    const p = await page([approval(1, { answer: 'yes' }), approval(2)]);
    expect(p.docked()).toEqual(['step 2']);
    expect(p.inline()).toEqual(['step 1']);
    await p.press('step 2', 'Allow once');
    expect(p.answers).toEqual(['yes']);
    // The engine's answer arrives while the buttons fold away: the card stays docked until the fold ends.
    await p.render([approval(1, { answer: 'yes' }), approval(2, { answer: 'yes' })]);
    expect(p.docked()).toEqual(['step 2']);
    expect(p.inline()).toEqual(['step 1']);
    await p.foldEnds();
    expect(p.docked()).toEqual([]);
    expect(p.inline()).toEqual(['step 1', 'step 2']);
    expect(p.answered()).toBe('✓ Allowed');
  });

  it('keeps the card docked, folded, while the engine has yet to answer', async () => {
    const p = await page([approval(1)]);
    await p.press('step 1', 'No');
    await p.foldEnds();
    expect(p.docked()).toEqual(['step 1']);
    expect(p.inline()).toEqual([]);
    await p.render([approval(1, { answer: 'no' })]);
    expect(p.docked()).toEqual([]);
    expect(p.inline()).toEqual(['step 1']);
  });

  it('gives a card answered elsewhere straight to the transcript', async () => {
    const p = await page([approval(1)]);
    await p.render([approval(1, { answer: 'no' })]);
    expect(p.docked()).toEqual([]);
    expect(p.inline()).toEqual(['step 1']);
  });

  it('under Reduce Motion, gives the card to the transcript as soon as the engine answers', async () => {
    win.matching.add(REDUCE_MOTION);
    const p = await page([approval(1)]);
    await p.press('step 1', 'Allow once');
    expect(p.docked()).toEqual(['step 1']);
    await p.render([approval(1, { answer: 'yes' })]);
    expect(p.docked()).toEqual([]);
    expect(p.answered()).toBe('✓ Allowed');
  });

  it('keeps a card whose answer did not reach the engine docked, and live', async () => {
    const p = await page([approval(1)], async () => false);
    await p.press('step 1', 'Allow once');
    expect(p.docked()).toEqual(['step 1']);
    await p.press('step 1', 'No');
    expect(p.answers).toEqual(['yes', 'no']);
  });

  it('docks every waiting approval in order, the newest nearest the composer and owning the window’s keys', async () => {
    const p = await page([approval(1), approval(2)]);
    expect(p.docked()).toEqual(['step 1', 'step 2']);
    expect(p.inline()).toEqual([]);
    // Only the newest names the keys, and Ctrl+Enter allows it, not the older one.
    expect(p.hints()).toHaveLength(2);
    await p.key('Enter', { ctrlKey: true });
    await p.foldEnds();
    await p.render([approval(1), approval(2, { answer: 'yes' })]);
    expect(p.docked()).toEqual(['step 1']);
    expect(p.inline()).toEqual(['step 2']);
    // The older one, now the only one waiting, owns the keys.
    expect(p.hints()).toHaveLength(2);
    await p.key('Escape');
    expect(p.answers).toEqual(['yes', 'no']);
  });
});
