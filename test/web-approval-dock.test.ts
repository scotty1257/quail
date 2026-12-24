import { act, createElement, type ReactNode } from 'react';
import type { Root } from 'react-dom/client';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Block } from '../src/interaction/blocks';
import { menuPressTime } from '../web/src/desktop';
import type { Answer, SendAnswer } from '../web/src/views/ApprovalCard';
import { FakeEvent, type FakeNode, installFakeWindow } from './fake-dom';

/*
 * The approval dock in a running page: a pending approval sits on the composer, out of the transcript, until it is
 * answered; then the transcript draws it, answered, where the call was. A card answered from the dock folds its
 * buttons away there first, so the fold is never cut short by the move. The page here is Conversation's part that
 * matters: the transcript, given the dock's ids to leave out, and the dock in the `.dock` column with its keys.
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
// The transcript asks on every click whether text is selected, to tell a click on a message from a selection.
Object.assign(win.document, { getSelection: () => null });
vi.stubGlobal('HTMLButtonElement', class {});
vi.stubGlobal('HTMLInputElement', class {});
let createRoot: typeof import('react-dom/client').createRoot;
let card: typeof import('../web/src/views/ApprovalCard');
let Transcript: typeof import('../web/src/views/Transcript').Transcript;
let rules: typeof import('../web/src/approval');
const mounted: { root: Root; node: FakeNode }[] = [];

beforeAll(async () => {
  ({ createRoot } = await import('react-dom/client'));
  card = await import('../web/src/views/ApprovalCard');
  ({ Transcript } = await import('../web/src/views/Transcript'));
  rules = await import('../web/src/approval');
});

// The page's clock stands still, so a card that arrived live is still moving into place when a test looks at it.
beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
});

afterEach(async () => {
  vi.useRealTimers();
  for (const { root, node } of mounted.splice(0)) {
    await act(async () => root.unmount());
    node.parentNode?.removeChild(node);
  }
  win.matching.clear();
});

afterAll(() => {
  vi.unstubAllGlobals();
});

/** Whether the conversation has caught up: only what arrives after that moves into place. */
interface Seen {
  session: string;
  caughtUp: boolean;
}

/** The conversation's part that matters here: the transcript, and the dock in the composer's column under it. */
function Page({
  blocks,
  onAnswer,
  seen,
  onDockKey,
}: {
  blocks: Approval[];
  onAnswer: SendAnswer;
  seen: Seen;
  onDockKey: (key: string) => void;
}): ReactNode {
  const dock = card.useApprovalDock(blocks);
  return createElement(
    'div',
    null,
    createElement(Transcript, { blocks, docked: dock.ids, onAnswer, ...seen }),
    createElement(
      'div',
      { className: 'dock', onKeyDown: (e: { key: string }) => onDockKey(e.key) },
      createElement(card.ApprovalDock, {
        approvals: dock.approvals,
        onAnswer,
        onKeep: dock.keep,
        auto: false,
        ...seen,
      }),
    ),
  );
}

const LIVE: Seen = { session: 's', caughtUp: true };

/**
 * A page showing `blocks`; `send` is what the engine's link says about each answer (by default, that it got there),
 * and `seen` the conversation as the page first draws it (by default, caught up).
 */
async function page(blocks: Approval[], send: () => Promise<boolean> = () => Promise.resolve(true), seen = LIVE) {
  const answers: Answer[] = [];
  const dockKeys: string[] = [];
  const node = win.document.createElement('div');
  win.document.body.appendChild(node);
  const root = createRoot(node as unknown as Element);
  mounted.push({ root, node });
  const onAnswer = (_decisionId: string, answer: Answer) => {
    answers.push(answer);
    return send();
  };
  const render = (b: Approval[], now: Seen = LIVE) =>
    act(async () =>
      root.render(createElement(Page, { blocks: b, onAnswer, seen: now, onDockKey: (k) => dockKeys.push(k) })),
    );
  await render(blocks, seen);
  const fire = async (target: FakeNode, type: string, init: ConstructorParameters<typeof FakeEvent>[1] = {}) => {
    const e = new FakeEvent(type, init);
    await act(async () => {
      target.dispatchEvent(e);
    });
    return e;
  };
  const dock = () => node.querySelector('.approval-dock');
  const transcript = () => node.querySelector('.transcript');
  /** The cards in a part of the page, in order, each by the command it shows. */
  const cards = (part: FakeNode | null) =>
    part?.querySelectorAll('.approval').map((c) => c.querySelector('.approval-preview')?.textContent) ?? [];
  /** The answered cards in the transcript, folded to a line, by the command each one asked about. */
  const folded = () =>
    transcript()
      ?.querySelectorAll('.answered')
      .map((c) => c.querySelector('.approval-preview')?.textContent) ?? [];
  return {
    answers,
    dockKeys,
    render,
    fire,
    dock,
    docked: () => cards(dock()),
    inline: () => [...cards(transcript()), ...folded()],
    answered: () => transcript()?.querySelector('.answered-answer')?.textContent,
    /** The classes of each docked card, and of what moves into place in the transcript. */
    dockClasses: () =>
      dock()
        ?.querySelectorAll('.approval')
        .map((c) => c.className) ?? [],
    risingInTranscript: () => transcript()?.querySelectorAll('.rise-card').length ?? 0,
    /**
     * Presses a docked card's button, found by the words it starts with (its key hint follows them), once the card has
     * been read unless `timeStamp` says when.
     */
    press: async (command: string, name: string, timeStamp?: number) => {
      const at = dock()
        ?.querySelectorAll('.approval')
        .find((c) => c.querySelector('.approval-preview')?.textContent === command);
      const found = at?.querySelectorAll('button').find((b) => b.textContent.startsWith(name));
      if (!found) throw new Error(`no ${name} on ${command}`);
      return fire(found, 'click', { timeStamp: timeStamp ?? (await win.read()) });
    },
    hints: () =>
      dock()
        ?.querySelectorAll('.approval-key')
        .map((h) => h.textContent) ?? [],
    /** Presses a key with the focus on the page itself, once the cards have been read unless `mods` says when. */
    key: async (
      key: string,
      mods: { ctrlKey?: boolean; metaKey?: boolean; repeat?: boolean; timeStamp?: number } = {},
    ) => fire(win.document.body, 'keydown', { key, timeStamp: await win.read(), ...mods }),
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
    expect(p.answered()).toBe(' · Allowed');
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

  it('says beside its buttons that a preview goes on below, until the end is in view', async () => {
    const p = await page([approval(1)]);
    const line = () => p.dock()?.querySelector('.approval-actions')?.querySelector('.approval-below')?.textContent;
    const box = p.dock()?.querySelector('.approval-preview');
    if (!box) throw new Error('no preview');
    expect(line()).toBeUndefined();
    Object.assign(box, { scrollHeight: 900, clientHeight: 200, scrollTop: 0 });
    await p.fire(box, 'scroll');
    expect(line()).toBe('Scroll to see the rest');
    Object.assign(box, { scrollTop: 700 });
    await p.fire(box, 'scroll');
    expect(line()).toBeUndefined();
  });

  it('answers one card with a held key: the next takes a new press', async () => {
    const p = await page([approval(1)]);
    await p.key('Enter', { metaKey: true });
    await p.foldEnds();
    await p.render([approval(1, { answer: 'yes' }), approval(2)]);
    for (let i = 0; i < 3; i++) await p.key('Enter', { metaKey: true, repeat: true });
    expect(p.answers).toEqual(['yes']);
    expect(p.docked()).toEqual(['step 2']);
    await p.key('Enter', { metaKey: true });
    expect(p.answers).toEqual(['yes', 'yes']);
  });

  it('takes no answer from a key pressed before the card could be seen', async () => {
    const before = performance.now();
    const p = await page([approval(1)]);
    // Handled only now, since the page was busy drawing the card; and one pressed as it came into view.
    for (const timeStamp of [before, undefined]) {
      const now = await win.read().then((t) => t - 1000);
      const allow = await p.key('Enter', { metaKey: true, timeStamp: timeStamp ?? now });
      // Nor may the message box have it, which would send its draft, or the app's menu: its Allow Once is the same key.
      expect(allow.defaultPrevented).toBe(true);
      expect(allow.stopped).toBe(true);
      const no = await p.key('Escape', { timeStamp: timeStamp ?? now });
      expect(no.defaultPrevented).toBe(false);
    }
    expect(p.answers).toEqual([]);
    await p.key('Escape');
    expect(p.answers).toEqual(['no']);
  });

  it('starts that wait again when an older card gets the keys', async () => {
    const p = await page([approval(1), approval(2)]);
    await p.key('Enter', { metaKey: true });
    await p.foldEnds();
    await p.render([approval(1), approval(2, { answer: 'yes' })]);
    await p.key('Enter', { metaKey: true, timeStamp: performance.now() });
    expect(p.answers).toEqual(['yes']);
    await p.key('Enter', { metaKey: true });
    expect(p.answers).toEqual(['yes', 'yes']);
  });

  it('starts that wait again when another call takes the place of one in the same card', async () => {
    const p = await page([approval(1)]);
    await win.read();
    // Long enough for the first to be answered.
    await new Promise((done) => setTimeout(done, 200));
    await p.render([approval(1, { decisionId: 'other', label: 'step 9', command: 'step 9' })]);
    await p.key('Enter', { metaKey: true, timeStamp: performance.now() });
    expect(p.answers).toEqual([]);
    await p.key('Enter', { metaKey: true });
    expect(p.answers).toEqual(['yes']);
  });

  it('takes no answer from the second click of a double click that lands on the next card as it appears', async () => {
    const p = await page([approval(1)]);
    await p.press('step 1', 'Allow once');
    await p.foldEnds();
    await p.render([approval(1, { answer: 'yes' }), approval(2)]);
    // Before it is drawn, and just after.
    await p.press('step 2', 'Allow once', performance.now());
    const drawn = (await win.read()) - 1000;
    await p.press('step 2', 'Allow once', drawn + 50);
    // Nor does it open a form.
    await p.press('step 2', 'Edit first', drawn + 50);
    expect(p.dock()?.querySelector('form')).toBeNull();
    expect(p.answers).toEqual(['yes']);
    await p.press('step 2', 'Allow once', drawn + 200);
    expect(p.answers).toEqual(['yes', 'yes']);
  });

  /*
   * The app's menu has the same key as an accelerator, and gets it when the page does not: with the focus in a mockup's
   * frame. It says when it was used but nothing of a key held down, so a repeat is told by the time since the last.
   */
  describe('and the app menu’s Allow Once', () => {
    const REPEAT_MS = 90;

    it('allows a call that has been in sight, and none while the key stays down', async () => {
      const mayAllow = rules.allowFromMenu();
      await page([approval(1), approval(2)]);
      let now = await win.read();
      expect(mayAllow('d1', now)).toBe(true);
      for (let i = 0; i < 20; i++) {
        now += i ? REPEAT_MS : 500;
        expect(mayAllow('d2', now)).toBe(false);
      }
      expect(mayAllow('d2', now + 1000)).toBe(true);
    });

    it('allows nothing with a key that was down before the call appeared', async () => {
      const mayAllow = rules.allowFromMenu();
      await page([approval(1)]);
      const drawn = (await win.read()) - 1000;
      // The menu's item was off until now, so nothing was heard of the key before.
      for (let at = 160; at < 3000; at += 400) expect(mayAllow('d1', drawn + at)).toBe(false);
      expect(mayAllow('d1', drawn + 10_000)).toBe(true);
    });

    it('goes by when the key was pressed, not by when a page that stood still hears of it', async () => {
      const mayAllow = rules.allowFromMenu();
      await page([approval(1), approval(2)]);
      const wall = 1_800_000_000_000;
      const start = await win.read();
      /** The menu's command as the page hears it `late` ms after the key, `at` ms from the first press. */
      const heard = (decisionId: string, at: number, late = 0) =>
        mayAllow(decisionId, menuPressTime(wall + at, { page: start + at + late, wall: wall + at + late }));
      expect(heard('d1', 0)).toBe(true);
      // The page stands still from 100 to 1000 ms, and then hears the repeats of that time one after another.
      for (let at = 500; at < 1000; at += REPEAT_MS) expect(heard('d2', at, 1000 - at)).toBe(false);
      for (let at = 1000; at < 2000; at += REPEAT_MS) expect(heard('d2', at)).toBe(false);
      // Let go and pressed again, while the page stands still once more.
      expect(heard('d2', 3000, 900)).toBe(true);
    });

    it('allows nothing with a key pressed before the call could be read, however late the page hears of it', async () => {
      const mayAllow = rules.allowFromMenu();
      await page([approval(1)]);
      await win.read();
      const drawn = rules.cardDrawnAt('d1');
      const wall = 1_800_000_000_000;
      const heardLate = (at: number) => menuPressTime(wall - 5000 + at, { page: drawn + 5000, wall });
      expect(mayAllow('d1', heardLate(-100))).toBe(false);
      expect(mayAllow('d1', heardLate(2000))).toBe(true);
    });

    it('allows nothing with a time that is none, which changes nothing about a key held down', async () => {
      const mayAllow = rules.allowFromMenu();
      await page([approval(1), approval(2)]);
      const now = await win.read();
      expect(mayAllow('d1', undefined)).toBe(false);
      expect(mayAllow('d1', now)).toBe(true);
      expect(mayAllow('d2', undefined)).toBe(false);
      expect(mayAllow('d2', now + 500)).toBe(false);
    });

    it('allows nothing that is not on the page', async () => {
      const mayAllow = rules.allowFromMenu();
      const p = await page([approval(1)]);
      const read = await win.read();
      await p.render([]);
      expect(mayAllow('d1', read)).toBe(false);
      expect(mayAllow(undefined, read + 5000)).toBe(false);
    });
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
    expect(p.answered()).toBe(' · Allowed');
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

describe('the approval dock in motion', () => {
  it('rises a card that docks live, and hands it to the transcript answered with no second rise', async () => {
    const p = await page([]);
    await p.render([approval(1)]);
    expect(p.dockClasses()).toEqual(['approval risk-exec rise-card']);
    await p.press('step 1', 'Allow once');
    await p.render([approval(1, { answer: 'yes' })]);
    await p.foldEnds();
    expect(p.inline()).toEqual(['step 1']);
    // It rose once, into the dock: moving out of it into the transcript is no arrival.
    expect(p.risingInTranscript()).toBe(0);
  });

  it('moves no card that was docked as the conversation opened, or that a replay brought before it caught up', async () => {
    const opened = await page([approval(1)]);
    expect(opened.dockClasses()).toEqual(['approval risk-exec']);
    const replaying = await page([], undefined, { session: 's', caughtUp: false });
    await replaying.render([approval(1)], { session: 's', caughtUp: false });
    await replaying.render([approval(1)]);
    expect(replaying.dockClasses()).toEqual(['approval risk-exec']);
    // In another conversation, its first cards are there as it opens.
    await replaying.render([approval(1), approval(2)], { session: 'other', caughtUp: true });
    expect(replaying.dockClasses()).toEqual(['approval risk-exec', 'approval risk-exec']);
  });
});

describe('the approval dock’s boxes', () => {
  it('keeps Escape in a docked Edit or note box from the dock’s column, where it would leave a message edit', async () => {
    const p = await page([approval(1), approval(2)]);
    await p.press('step 1', 'Edit first');
    await p.press('step 2', 'No, with a note');
    const boxes = p.dock()?.querySelectorAll('textarea') ?? [];
    expect(boxes).toHaveLength(2);
    for (const box of boxes) {
      await p.fire(box, 'keydown', { key: 'Escape' });
      await p.fire(box, 'keydown', { key: 'a' });
    }
    // The other keys go on to the column as before; Escape stays with the box, and answers nothing.
    expect(p.dockKeys).toEqual(['a', 'a']);
    expect(p.answers).toEqual([]);
  });
});
