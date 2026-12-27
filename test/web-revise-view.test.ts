import { readFileSync } from 'node:fs';
import { createElement, type ReactElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Block } from '../src/interaction/blocks';
import { keptLine, REVISE_WHILE_BUSY, revisionsFor } from '../web/src/revise';
import { MessageActions, tappedOffReason } from '../web/src/views/MessageActions';
import { DeleteConfirm, EditingBar, KeptEdits, revisionActions } from '../web/src/views/Revise';
import { Transcript } from '../web/src/views/Transcript';

/**
 * A static render cannot click, so each button is a stand-in that draws its name, tooltip and state and keeps its
 * props: the test presses one by calling its onClick, as a click or Enter would.
 */
interface Pressable {
  label: string;
  tooltip?: string;
  isDisabled?: boolean;
  onClick?: () => void;
  ref?: (element: HTMLElement | null) => void;
  'data-off-reason'?: string;
}
const seen = vi.hoisted(() => ({ buttons: [] as Pressable[] }));
const stand = vi.hoisted(() => (kind: string) => (props: Pressable) => {
  seen.buttons.push(props);
  return createElement('button', {
    type: 'button',
    'data-kind': kind,
    'aria-label': props.label,
    'data-tooltip': props.tooltip,
    'aria-disabled': props.isDisabled ? 'true' : undefined,
    'data-off-reason': props['data-off-reason'],
  });
});
vi.mock('@astryxdesign/core/IconButton', () => ({ IconButton: stand('icon') }));
vi.mock('@astryxdesign/core/Button', () => ({ Button: stand('text') }));

const press = (label: string) => {
  const found = seen.buttons.findLast((b) => b.label === label);
  if (!found) throw new Error(`no button named ${label}`);
  found.onClick?.();
};

beforeEach(() => {
  seen.buttons = [];
});

const BLOCKS: Block[] = [
  { id: 'u1', kind: 'user', turnId: 't1', text: 'Fix the parser', turn: 1 },
  { id: 'a1', kind: 'assistant', turnId: 't1', text: 'Fixed.', streaming: false, toolCalls: [] },
  { id: 'u2', kind: 'user', turnId: 't2', text: 'Add a test', turn: 2 },
  { id: 'a2', kind: 'assistant', turnId: 't2', text: 'Added.', streaming: false, toolCalls: [] },
];
type Message = Extract<Block, { kind: 'user' | 'assistant' }>;
/**
 * Each message's list item in the transcript's markup, from its tag on: quail's turn is an item of its own around its
 * rows.
 */
const messageRows = (html: string) =>
  html
    .split('<li ')
    .slice(1)
    .filter((row) => /^[^>]*data-message=/.test(row));
const message = (id: string) => BLOCKS.find((b) => b.id === id) as Message;

describe('the revision buttons under a message', () => {
  it("draws Edit and Delete after Copy under the owner's last message, each small and named; Retry under the answer", () => {
    const acted: string[] = [];
    const actions = revisionActions(revisionsFor(message('u2'), BLOCKS, { busy: false, pending: false }), (o) =>
      acted.push(`${o.action}:${o.turn}`),
    );
    const html = renderToStaticMarkup(createElement(MessageActions, { side: 'user', copy: 'Add a test', actions }));
    const labels = [...html.matchAll(/aria-label="([^"]+)"/g)].map((m) => m[1]);
    expect(labels).toEqual(['Copy message', 'Edit message', 'Delete message']);
    expect(html).toContain('data-tooltip="Edit message"');
    expect(html).not.toContain('aria-disabled');
    press('Edit message');
    press('Delete message');
    const retry = revisionActions(revisionsFor(message('a2'), BLOCKS, { busy: false, pending: false }), (o) =>
      acted.push(`${o.action}:${o.turn}`),
    );
    renderToStaticMarkup(createElement(MessageActions, { side: 'assistant', copy: 'Added.', actions: retry }));
    press('Retry');
    expect(acted).toEqual(['edit:2', 'delete:2', 'retry:2']);
  });

  it('hands focus to a button marked to take it, and to no other', () => {
    const actions = revisionActions(
      revisionsFor(message('u2'), BLOCKS, { busy: false, pending: false }),
      () => {},
      'u2',
    );
    renderToStaticMarkup(createElement(MessageActions, { side: 'user', copy: 'Add a test', actions }));
    const refs = seen.buttons.filter((b) => b.ref).map((b) => b.label);
    expect(refs).toEqual(['Delete message']);
  });

  it('keeps them while quail works, off, with the reason as the tooltip and the name unchanged', () => {
    const actions = revisionActions(revisionsFor(message('a2'), BLOCKS, { busy: true, pending: false }), () => {});
    const html = renderToStaticMarkup(createElement(MessageActions, { side: 'assistant', copy: 'Added.', actions }));
    const retry = html.match(/<button[^>]*aria-label="Retry"[^>]*>/)?.[0] ?? '';
    expect(retry).toContain('aria-disabled="true"');
    expect(retry).toContain(`data-tooltip="${REVISE_WHILE_BUSY}"`);
  });

  it('reach the transcript through actionsFor, under the right messages only', () => {
    const html = renderToStaticMarkup(
      createElement(Transcript, {
        blocks: BLOCKS,
        onAnswer: async () => true,
        actionsFor: (m: Message) => revisionActions(revisionsFor(m, BLOCKS, { busy: false, pending: false }), () => {}),
      }),
    );
    const rows = messageRows(html);
    const named = (row: string) => [...row.matchAll(/<button[^>]*aria-label="([^"]+)"/g)].map((m) => m[1]);
    expect(rows.map(named)).toEqual([
      ['Copy message', 'Edit message', 'Delete message'],
      ['Copy message', 'Fork'],
      ['Copy message', 'Edit message', 'Delete message'],
      ['Copy message', 'Retry', 'Fork'],
    ]);
  });
});

describe("the delete's inline question", () => {
  it('asks in words, and Delete or Cancel answers it', () => {
    const said: string[] = [];
    const html = renderToStaticMarkup(
      createElement(DeleteConfirm, {
        id: 'u2',
        question: 'Delete this message and its answer?',
        onConfirm: () => said.push('yes'),
        onCancel: () => said.push('no'),
      }),
    );
    expect(html).toContain('Delete this message and its answer?');
    expect(html).toMatch(/<fieldset class="message-confirm" aria-labelledby="[^"]+">/);
    press('Delete');
    press('Cancel');
    expect(said).toEqual(['yes', 'no']);
  });

  it('answers Cancel on Escape', () => {
    const said: string[] = [];
    const form = DeleteConfirm({
      id: 'u2',
      question: 'Delete this message and its answer?',
      onConfirm: () => said.push('yes'),
      onCancel: () => said.push('no'),
    }) as ReactElement<{ onKeyDown: (e: unknown) => void }>;
    const prevent = vi.fn();
    form.props.onKeyDown({ key: 'Enter', preventDefault: prevent });
    form.props.onKeyDown({ key: 'Escape', preventDefault: prevent });
    expect(said).toEqual(['no']);
    expect(prevent).toHaveBeenCalledOnce();
  });

  it('gives Cancel the focus when it opens, so Enter never deletes by accident', () => {
    renderToStaticMarkup(
      createElement(DeleteConfirm, { id: 'u2', question: 'Delete?', onConfirm: () => {}, onCancel: () => {} }),
    );
    const named = (label: string) => seen.buttons.find((b) => b.label === label);
    expect(named('Delete')?.ref).toBeUndefined();
    const focus = vi.fn();
    named('Cancel')?.ref?.({ focus } as unknown as HTMLElement);
    expect(focus).toHaveBeenCalledOnce();
  });
});

describe('the line above the composer while a message is edited', () => {
  it("says what Send and Cancel do, and offers Cancel alone: Send is the composer's", () => {
    const said: string[] = [];
    const line = 'Editing your message. Send replaces it and its answer; Cancel leaves it as it was.';
    const html = renderToStaticMarkup(
      createElement(EditingBar, { line, onCancel: () => said.push('cancel') }) as ReactNode,
    );
    expect(html).toContain(line);
    expect(seen.buttons.map((b) => b.label)).toEqual(['Cancel edit']);
    press('Cancel edit');
    expect(said).toEqual(['cancel']);
  });
});

describe('the bubble of the message being edited', () => {
  it('is marked on its row, and no other is', () => {
    const html = renderToStaticMarkup(
      createElement(Transcript, { blocks: BLOCKS, onAnswer: async () => true, editing: 'u1' }),
    );
    const rows = messageRows(html);
    expect(rows.map((r) => /^[^>]*data-editing=""/.test(r))).toEqual([true, false, false, false]);
    // In words too, not by the ring's colour alone.
    expect(rows.map((r) => r.includes('Editing this message'))).toEqual([true, false, false, false]);
  });
});

describe('a tap on a button that is off', () => {
  const offButton = (reason: string) => ({
    closest: (selector: string) =>
      selector === '[data-off-reason]'
        ? { getAttribute: (name: string) => (name === 'data-off-reason' ? reason : null) }
        : null,
  });

  it('says why on a screen that cannot hover, where the tooltip never shows', () => {
    expect(tappedOffReason(offButton(REVISE_WHILE_BUSY) as never, true)).toBe(REVISE_WHILE_BUSY);
    expect(tappedOffReason(offButton(REVISE_WHILE_BUSY) as never, false)).toBeUndefined();
    expect(tappedOffReason({ closest: () => null } as never, true)).toBeUndefined();
  });

  it('reaches the error line from the row, and the button carries its reason', () => {
    vi.stubGlobal('matchMedia', (q: string) => ({ matches: q === '(hover: none)' }));
    const errors: string[] = [];
    const actions = revisionActions(revisionsFor(message('u2'), BLOCKS, { busy: true, pending: false }), () => {});
    const html = renderToStaticMarkup(
      createElement(MessageActions, { side: 'user', copy: 'Add a test', actions, onError: (m) => errors.push(m) }),
    );
    expect(html).toContain(`data-off-reason="${REVISE_WHILE_BUSY}"`);
    const row = MessageActions({
      side: 'user',
      copy: 'Add a test',
      actions,
      onError: (m) => errors.push(m),
    }) as ReactElement<{
      children: ReactElement<{ onClickCapture: (e: unknown) => void }>[];
    }>;
    const buttons = [row.props.children].flat().find((c) => c && typeof c === 'object' && 'onClickCapture' in c.props);
    buttons?.props.onClickCapture({ target: offButton(REVISE_WHILE_BUSY) });
    expect(errors).toEqual([REVISE_WHILE_BUSY]);
    vi.unstubAllGlobals();
  });
});

describe('the words of an edit that was not sent', () => {
  const words = 'Fix the lexer\nand its tests';
  const edit = { turn: 1, original: `Fix the  parser ${'and more '.repeat(20)}`, text: words };
  const show = (there: boolean, off?: string) => {
    const done: string[] = [];
    const props = { edits: [{ edit, there }], off, onUse: () => done.push('used'), onDiscard: () => done.push('gone') };
    return { html: renderToStaticMarkup(createElement(KeptEdits, props) as ReactNode), done };
  };

  it('are shown whole, with whose message they are for, and can be used or discarded', () => {
    const { html, done } = show(true);
    expect(html).toContain(words);
    expect(html).toContain('Your change to “Fix the parser and more');
    expect(keptLine(edit, true).length).toBeLessThan(110);
    press('Edit message');
    press('Discard');
    expect(done).toEqual(['used', 'gone']);
  });

  // On a phone three long ones covered the whole conversation, with the first out of reach above the page.
  it('scroll together once they take up too much of the page', () => {
    const { html } = show(true);
    expect(html).toMatch(/^<div class="kept-edits">/);
    const css = readFileSync('web/src/app.css', 'utf8');
    const rule = /^\.kept-edits \{([^}]*)\}/m.exec(css)?.[1];
    expect(rule).toMatch(/max-height: max\(calc\(var\(--viewport-height, 100dvh\) \* 0\.4\)/);
    expect(rule).toContain('overflow-y: auto');
  });

  it('have a section each, named by its message, and by its place when a message has two', () => {
    const waiting = (original: string, turn: number, text: string) => ({ edit: { original, turn, text }, there: true });
    const edits = [waiting('Fix the parser', 1, 'a'), waiting('Add a test', 2, 'b'), waiting('Fix the parser', 1, 'c')];
    const html = renderToStaticMarkup(
      createElement(KeptEdits, { edits, onUse: () => {}, onDiscard: () => {} }) as ReactNode,
    );
    expect([...html.matchAll(/<section[^>]* aria-label="([^"]*)"/g)].map((m) => m[1])).toEqual([
      'Your change to “Fix the parser”, 1 of 2',
      'Your change to “Add a test”',
      'Your change to “Fix the parser”, 2 of 2',
    ]);
  });

  it('say so when their message changed, and offer the message box, also while Quail works', () => {
    const { html } = show(false, REVISE_WHILE_BUSY);
    expect(html).toContain('that message has changed or gone since');
    expect(seen.buttons.map((b) => [b.label, !!b.isDisabled])).toEqual([
      ['Add to message box', false],
      ['Discard', false],
    ]);
  });

  it('wait to be edited until Quail is done, and say why', () => {
    show(true, REVISE_WHILE_BUSY);
    expect(seen.buttons[0]).toMatchObject({ label: 'Edit message', isDisabled: true, tooltip: REVISE_WHILE_BUSY });
  });
});
