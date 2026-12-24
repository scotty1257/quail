import { createElement, type KeyboardEvent, type ReactElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it } from 'vitest';
import type { Block } from '../src/interaction/blocks';
import type { ComposerSnapshot, SendTo } from '../web/src/composing';
import {
  EDIT_NO_COMMAND,
  EDIT_NO_IMAGES,
  EDIT_STALE,
  editPlan,
  type Held,
  leavesEdit,
  REVISE_PENDING,
  type Revising,
  type RevisingEvent,
  reviseStep,
  revising,
} from '../web/src/revise';
import { forgetSentImages, rememberSent, resetSentImages, sentImages } from '../web/src/sent';
import type { MessageAction } from '../web/src/views/MessageActions';
import { type EditingComposer, useRevisions } from '../web/src/views/Revise';

const user = (id: string, turnId: string, text: string, turn?: number): Block => ({
  id,
  kind: 'user',
  turnId,
  text,
  ...(turn === undefined ? {} : { turn }),
});
const answer = (id: string, turnId: string, text: string): Block => ({
  id,
  kind: 'assistant',
  turnId,
  text,
  streaming: false,
  toolCalls: [],
});

/** Two finished turns: message 1 and its answer, message 2 and its answer. */
const TWO: Block[] = [
  user('u1', 't1', 'Fix the parser', 1),
  answer('a1', 't1', 'Fixed.'),
  user('u2', 't2', 'Now add a test', 2),
  answer('a2', 't2', 'Added it.'),
];
type UserBlock = Extract<Block, { kind: 'user' }>;
const at = (blocks: Block[], id: string) => blocks.find((b) => b.id === id) as UserBlock;

/** Runs events through the reducer from a fresh state, keeping each step's fill. */
function run(events: RevisingEvent[], from: Revising = revising('s1')) {
  const fills: ({ text: string; images: string[] } | undefined)[] = [];
  let state = from;
  let keep: ReturnType<typeof reviseStep>['keep'];
  for (const event of events) {
    const next = reviseStep(state, event);
    fills.push(next.fill);
    ({ state, keep } = next);
  }
  return { state, keep, fills, fill: fills.at(-1) };
}

const typed = (text: string, images: string[] = []): RevisingEvent => ({ type: 'typed', held: { text, images } });
const edit = (blocks: Block[], id: string): RevisingEvent => ({ type: 'edit', message: at(blocks, id), blocks });
const send: RevisingEvent = { type: 'sent', text: 'Fix the lexer' };
/** The engine's answer to the edit that is on its way in `state`. */
const answered = (type: 'edited' | 'refused', { sent }: Revising): RevisingEvent =>
  type === 'edited' ? { type, sent } : { type, sent, there: true };

describe('the revision state', () => {
  it('starts with nothing edited, asked or pending', () => {
    expect(revising('s1')).toMatchObject({ sessionId: 's1', pending: false });
    expect(revising('s1').editing).toBeUndefined();
    expect(revising('s1').confirming).toBeUndefined();
  });

  it("puts the message's words in the composer when Edit is pressed", () => {
    const { state, fill } = run([edit(TWO, 'u1')]);
    expect(state.editing).toMatchObject({ id: 'u1', turn: 1 });
    expect(fill).toEqual({ text: 'Fix the parser', images: [] });
  });

  it('gives the composer back what it held when the edit is cancelled', () => {
    const { state, fill } = run([
      typed('half a thought', ['png1']),
      edit(TWO, 'u1'),
      typed('Fix the lexer'),
      { type: 'cancel' },
    ]);
    expect(state.editing).toBeUndefined();
    expect(fill).toEqual({ text: 'half a thought', images: ['png1'] });
  });

  it('changes nothing when Cancel comes with no edit open', () => {
    const { state, fill } = run([typed('a draft'), { type: 'cancel' }]);
    expect(fill).toBeUndefined();
    expect(state.held.text).toBe('a draft');
  });

  it('sets aside the images in the composer with its words when Edit is pressed', () => {
    const { state, fill } = run([typed('look at these', ['png1']), edit(TWO, 'u1')]);
    expect(fill).toEqual({ text: 'Fix the parser', images: [] });
    expect(state.editing?.aside).toEqual({ text: 'look at these', images: ['png1'] });
  });

  it('gives the composer back what it held as the edit goes to the engine, and leaves the box alone after that', () => {
    const sent = run([typed('look at these', ['png1']), edit(TWO, 'u1'), typed('Fix the lexer'), send]);
    expect(sent.fill).toEqual({ text: 'look at these', images: ['png1'] });
    expect(sent.state.editing).toBeUndefined();
    const { state, fill } = run([typed('look at these, too', ['png1']), answered('edited', sent.state)], sent.state);
    expect(state.sent).toBeUndefined();
    expect(fill).toBeUndefined();
  });

  it('opens a refused edit again with its words, and sets the draft aside again', () => {
    const sent = run([typed('my note', ['png1']), edit(TWO, 'u1'), typed('Fix the lexer'), send]).state;
    const { state, fill } = run([typed('my note', ['png1']), answered('refused', sent)], sent);
    expect(fill).toEqual({ text: 'Fix the lexer', images: [] });
    expect(state.editing).toMatchObject({ id: 'u1', turn: 1, aside: { text: 'my note', images: ['png1'] } });
  });

  it.each([
    ['typed in', typed('and how big?')],
    ['given an image', typed('', ['png2'])],
  ])('leaves a box %s since then alone when the edit is refused, and gives its words to be kept', (_how, change) => {
    const sent = run([edit(TWO, 'u1'), typed('Fix the lexer'), send]).state;
    const { state, fill, keep } = run([change, answered('refused', sent)], sent);
    expect(fill).toBeUndefined();
    expect(state.editing).toBeUndefined();
    expect(keep).toEqual({ turn: 1, original: 'Fix the parser', text: 'Fix the lexer' });
  });

  it('opens no refused edit whose message is not there any more, and gives its words to be kept', () => {
    const sent = run([edit(TWO, 'u1'), typed('Fix the lexer'), send]).state;
    const { state, fill, keep } = run([{ type: 'refused', sent: sent.sent, there: false }], sent);
    expect(state.editing).toBeUndefined();
    expect(fill).toBeUndefined();
    expect(keep?.text).toBe('Fix the lexer');
  });

  it('hears nothing of an edit made before the page moved to another conversation and back', () => {
    const sent = run([edit(TWO, 'u1'), typed('Fix the lexer'), send]).state;
    const back = run(
      [
        { type: 'session', sessionId: 's2' },
        { type: 'session', sessionId: 's1' },
      ],
      sent,
    ).state;
    expect(run([answered('refused', sent)], back)).toMatchObject({ state: back, fill: undefined });
  });

  it('gives it back too when the owner clears the box to leave the edit, keeping images added meanwhile', () => {
    const { state, fill } = run([typed('my note', ['png1']), edit(TWO, 'u1'), typed('', ['png2'])]);
    expect(state.editing).toBeUndefined();
    expect(fill).toEqual({ text: 'my note', images: ['png1', 'png2'] });
  });

  it('ends an edit when the page moves to another conversation, putting the draft back in its composer', () => {
    const { state, fill } = run([typed('my note'), edit(TWO, 'u1'), { type: 'session', sessionId: 's2' }]);
    expect(state.sessionId).toBe('s2');
    expect(state.editing).toBeUndefined();
    expect(fill).toEqual({ text: 'my note', images: [] });
    // The same conversation again changes nothing.
    expect(run([edit(TWO, 'u1'), { type: 'session', sessionId: 's1' }]).state.editing?.id).toBe('u1');
  });

  it('switches to another message pressed while editing, keeping words the owner typed', () => {
    const typedOver = run([typed('my note'), edit(TWO, 'u1'), typed('Fix the lexer'), edit(TWO, 'u2')]);
    expect(typedOver.state.editing).toMatchObject({ id: 'u2', turn: 2, aside: { text: 'my note', images: [] } });
    expect(typedOver.fill).toBeUndefined();
    // Nothing typed yet: the other message's words take the box.
    const untouched = run([edit(TWO, 'u1'), typed('Fix the parser'), edit(TWO, 'u2')]);
    expect(untouched.fill).toEqual({ text: 'Now add a test', images: [] });
    expect(untouched.state.editing?.aside).toEqual({ text: '', images: [] });
  });

  it('gives Delete the focus back when its question is cancelled, until something else happens', () => {
    const cancelled = run([{ type: 'ask', id: 'u2' }, { type: 'unask' }]).state;
    expect(cancelled.refocus).toBe('u2');
    expect(run([typed('a')], cancelled).state.refocus).toBe('u2');
    expect(run([{ type: 'ask', id: 'u1' }], cancelled).state.refocus).toBeUndefined();
    expect(run([edit(TWO, 'u1')], cancelled).state.refocus).toBeUndefined();
    // Deleting closes the question with nothing to go back to.
    expect(run([{ type: 'ask', id: 'u2' }, { type: 'answered' }]).state.refocus).toBeUndefined();
  });

  it('ends the edit when the owner clears the box', () => {
    expect(run([edit(TWO, 'u1'), typed('  \n')]).state.editing).toBeUndefined();
  });

  it('opens and closes the Delete question', () => {
    const asked = run([{ type: 'ask', id: 'u2' }]).state;
    expect(asked.confirming).toBe('u2');
    expect(run([{ type: 'unask' }], asked).state.confirming).toBeUndefined();
    expect(run([{ type: 'answered' }], asked).state.confirming).toBeUndefined();
  });

  it('records a change in flight', () => {
    expect(run([{ type: 'pending', on: true }]).state.pending).toBe(true);
    expect(
      run([
        { type: 'pending', on: true },
        { type: 'pending', on: false },
      ]).state.pending,
    ).toBe(false);
  });
});

describe('what an edit sends', () => {
  const editing = run([edit(TWO, 'u1')]).state;

  it('names the message being edited', () => {
    expect(editPlan(editing, 'Fix the lexer', [], TWO)).toEqual({ turn: 1 });
  });

  it('waits while a change this page asked for is unanswered, so nothing is sent twice', () => {
    const waiting = run([{ type: 'pending', on: true }], editing).state;
    expect(editPlan(waiting, 'Fix the lexer', [], TWO)).toEqual({ refused: REVISE_PENDING });
  });

  it('refuses a command line or new images, as /edit does', () => {
    expect(editPlan(editing, '/clear', [], TWO)).toEqual({ refused: EDIT_NO_COMMAND });
    expect(editPlan(editing, 'Fix it', ['iVBOR'], TWO)).toEqual({ refused: EDIT_NO_IMAGES });
  });
});

describe('an edit the conversation changed under', () => {
  const editing = run([edit(TWO, 'u2')]).state;

  it("is refused when another client's edit replaced the message: the engine reset and replayed it", () => {
    const replayed = [
      user('u1b', 't1', 'Fix the parser', 1),
      answer('a1b', 't1', 'Fixed.'),
      user('u2b', 't2b', 'Their version', 2),
      answer('a2b', 't2b', 'Done.'),
    ];
    expect(editPlan(editing, 'My version', [], replayed)).toEqual({ refused: EDIT_STALE });
  });

  it('is refused when another client sent a newer message, which the edit would drop', () => {
    const newer = [...TWO, user('u3', 't3', 'Three, from the phone', 3), answer('a3', 't3', 'Three.')];
    expect(editPlan(editing, 'My version', [], newer)).toEqual({ refused: EDIT_STALE });
  });

  it('goes ahead while the conversation is as it was', () => {
    expect(editPlan(editing, 'My version', [], [...TWO])).toEqual({ turn: 2 });
  });

  it('says what happened and what to do', () => {
    expect(EDIT_STALE).toBe(
      'The conversation changed while you were editing, so nothing was changed. Press Edit again.',
    );
  });
});

describe('messages that fail while an earlier one is edited', () => {
  const failed = (place: number, text: string): RevisingEvent => ({
    type: 'late',
    late: { place, text, attached: [{ id: text, name: text, mime: 'image/png', data: text.toUpperCase() }] },
  });

  /** Edit pressed, and the box saying it now holds the message's words. */
  const editOpen = [edit(TWO, 'u1'), typed('Fix the parser')];

  it('come back to the draft in the order they were typed, their pictures too', () => {
    const { fill } = run([
      typed('a draft', ['MINE']),
      ...editOpen,
      failed(3, 'three'),
      failed(1, 'one'),
      failed(2, 'two'),
      { type: 'cancel' },
    ]);
    expect(fill).toMatchObject({
      text: 'one\n\ntwo\n\nthree\n\na draft',
      images: ['ONE', 'TWO', 'THREE', 'MINE'],
    });
  });

  it('go around one that was back in the box before the edit, and the box knows them all afterwards', () => {
    const two = { place: 2, end: 3, images: 1 };
    const { fill } = run([
      { type: 'typed', held: { text: 'two', images: ['TWO'], returned: [two] } },
      ...editOpen,
      failed(3, 'three'),
      failed(1, 'one'),
      { type: 'cancel' },
    ]);
    expect(fill).toEqual({
      text: 'one\n\ntwo\n\nthree',
      images: ['ONE', 'TWO', 'THREE'],
      returned: [
        { place: 1, end: 'one'.length, images: 1 },
        { place: 2, end: 'one\n\ntwo'.length, images: 1 },
        { place: 3, end: 'one\n\ntwo\n\nthree'.length, images: 1 },
      ],
    });
  });
});

describe('Escape in the composer', () => {
  const editing = run([edit(TWO, 'u1')]).state;
  it('leaves an open edit, unless something nearer used it', () => {
    expect(leavesEdit({ key: 'Escape', defaultPrevented: false }, editing)).toBe(true);
    expect(leavesEdit({ key: 'Escape', defaultPrevented: true }, editing)).toBe(false);
    expect(leavesEdit({ key: 'Enter', defaultPrevented: false }, editing)).toBe(false);
    expect(leavesEdit({ key: 'Escape', defaultPrevented: false }, revising('s1'))).toBe(false);
  });

  it('is Stop’s once the edit is on its way', () => {
    const sent = run([edit(TWO, 'u1'), send, { type: 'pending', on: true }]).state;
    expect(leavesEdit({ key: 'Escape', defaultPrevented: false }, sent)).toBe(false);
  });

  it('leaves it open when the key only ends an input method’s composition', () => {
    const key = { key: 'Escape', defaultPrevented: false };
    expect(leavesEdit({ ...key, isComposing: true }, editing)).toBe(false);
    expect(leavesEdit({ ...key, keyCode: 229 }, editing)).toBe(false);
  });
});

type Revisions = ReturnType<typeof useRevisions>;

/** Runs the hook once and hands what it returned to `keep`. */
function Probe({ args, keep }: { args: Parameters<typeof useRevisions>[0]; keep: (r: Revisions) => void }) {
  keep(useRevisions(args));
  return null;
}

/**
 * The hook, driven without a browser: a static render runs it once and hands back what it returns, and its handlers
 * keep working on the state they close over. What it puts in the composer arrives as drafts; what it asks the engine
 * is recorded, and the engine says yes unless `refuse` is set.
 */
function drive(
  blocks: Block[] = TWO,
  o: { busy?: boolean; refuse?: string; hold?: boolean; beforeAnswer?: () => void } = {},
) {
  const requests: [string, unknown][] = [];
  const errors: string[] = [];
  const fills: Held[] = [];
  let diverted: SendTo | undefined;
  const composer: EditingComposer = {
    fill: (held) => void fills.push({ text: held.text, images: held.images }),
    divert: (send) => {
      diverted = send;
    },
    subscribe: () => () => {},
    getSnapshot: () => ({ text: '', images: [] }) as unknown as ComposerSnapshot,
  };
  const connection = {
    request: async (method: string, params: unknown) => {
      requests.push([method, params]);
      if (o.hold) await new Promise(() => {});
      // What the socket brings before the answer: the engine resets the transcript, then answers.
      o.beforeAnswer?.();
      if (o.refuse) throw new Error(o.refuse);
      return {};
    },
  };
  let api: Revisions | undefined;
  const args = {
    connection: connection as never,
    sessionId: 's1',
    blocks,
    busy: o.busy ?? false,
    onError: (m: string) => errors.push(m),
    composer,
    caughtUp: true,
  };
  renderToStaticMarkup(
    createElement(Probe, {
      args,
      keep: (r) => {
        api = r;
      },
    }),
  );
  if (!api) throw new Error('the hook did not run');
  const revisions = api;
  const row = (id: string) => revisions.actionsFor(blocks.find((b) => b.id === id) as UserBlock);
  const press = (id: string, action: string) => {
    const found = row(id).find((a) => a.id === action);
    if (!found || !('onAct' in found)) throw new Error(`no ${action} under ${id}`);
    found.onAct();
  };
  const key = (k: string, keyCode = 0) => {
    let prevented = false;
    revisions.onDockKeyDown({
      nativeEvent: { key: k, keyCode, defaultPrevented: false },
      preventDefault: () => {
        prevented = true;
      },
    } as unknown as KeyboardEvent);
    return prevented;
  };
  /** The composer as the hook sees it: where its sends go while an edit is open, and what it says it holds. */
  const seam = {
    get onSend() {
      return diverted;
    },
    onDraftChange: (text: string, images: string[]) => revisions.onDraftChange(text, images),
  };
  return { revisions, composer: seam, requests, errors, fills, row, press, key };
}

/** The props of the element a `render` action draws: the Delete question's answers. */
const question = (action: MessageAction | undefined) =>
  (action && 'render' in action ? (action.render() as ReactElement).props : {}) as {
    onConfirm: () => void;
    onCancel: () => void;
  };
const tick = () => new Promise((r) => setTimeout(r, 0));

describe('the revisions hook', () => {
  it('sends through the composer only while a message is edited', async () => {
    const d = drive();
    expect(d.composer.onSend).toBeUndefined();
    d.press('u1', 'edit');
    expect(d.fills.at(-1)?.text).toBe('Fix the parser');
    const send = d.composer.onSend;
    expect(send).toBeTypeOf('function');
    await send?.('Fix the lexer', []);
    expect(d.requests).toEqual([
      ['session.revise', { sessionId: 's1', action: 'edit', turn: 1, text: 'Fix the lexer' }],
    ]);
    expect(d.composer.onSend).toBeUndefined();
  });

  it('refuses a command line before asking the engine, and puts it back in the box', async () => {
    const d = drive();
    d.press('u1', 'edit');
    await expect(d.composer.onSend?.('/clear', [])).rejects.toThrow(EDIT_NO_COMMAND);
    expect(d.requests).toEqual([]);
    expect(d.fills.at(-1)?.text).toBe('/clear');
    // Still editing: the line can be changed and sent.
    expect(d.composer.onSend).toBeTypeOf('function');
  });

  it("hands the engine's refusal of an edit to the composer, which says why, and opens the edit again", async () => {
    const d = drive(TWO, { refuse: 'quail is still working.' });
    d.press('u2', 'edit');
    await expect(d.composer.onSend?.('Add two tests', [])).rejects.toThrow('quail is still working.');
    expect(d.fills.at(-1)?.text).toBe('Add two tests');
    expect(d.composer.onSend).toBeTypeOf('function');
  });

  it("leaves the edit on Escape, giving the composer back what it held, and takes the key from the composer's dock", () => {
    const d = drive();
    d.composer.onDraftChange('my unsent note', []);
    d.press('u1', 'edit');
    // Safari's Escape that ends a composition, told by its key code alone.
    expect(d.key('Escape', 229)).toBe(false);
    expect(d.key('Escape')).toBe(true);
    expect(d.fills.at(-1)?.text).toBe('my unsent note');
    expect(d.composer.onSend).toBeUndefined();
    // With nothing being edited, Escape is the composer's.
    expect(d.key('Escape')).toBe(false);
  });

  it('leaves Escape to Stop once the edit is on its way, and shows no line that says Cancel leaves it', () => {
    const d = drive(TWO, { hold: true });
    d.press('u1', 'edit');
    expect(d.revisions.bar).toBeDefined();
    void d.composer.onSend?.('Fix the lexer', []);
    expect(d.key('Escape')).toBe(false);
    expect(d.revisions.bar).toBeUndefined();
    expect(d.composer.onSend).toBeUndefined();
  });

  it("puts in place of the box's contents, images too, and gives the draft back after the edit", async () => {
    const d = drive();
    d.composer.onDraftChange('my note', ['png1']);
    d.press('u1', 'edit');
    expect(d.fills.at(-1)).toEqual({ text: 'Fix the parser', images: [] });
    d.composer.onDraftChange('Fix the parser', []);
    // The composer starts the send, then clears its box.
    const sent = d.composer.onSend?.('Fix the lexer', []);
    d.composer.onDraftChange('', []);
    await sent;
    expect(d.fills.at(-1)).toEqual({ text: 'my note', images: ['png1'] });
  });

  it('asks before a delete, and deletes only on the answer', async () => {
    const d = drive();
    d.press('u2', 'delete');
    expect(d.requests).toEqual([]);
    const asked = d.row('u2');
    expect(asked.map((a) => a.id)).toEqual(['confirm']);
    question(asked[0]).onConfirm();
    await tick();
    expect(d.requests).toEqual([['session.revise', { sessionId: 's1', action: 'delete', turn: 2 }]]);
  });

  it('leaves the conversation alone when the Delete question is cancelled', async () => {
    const d = drive();
    d.press('u2', 'delete');
    question(d.row('u2')[0]).onCancel();
    await tick();
    expect(d.requests).toEqual([]);
    expect(d.row('u2').map((a) => a.id)).toEqual(['edit', 'delete']);
  });

  it('keeps the Delete question on the message it was asked about: a message that took its number gets none', () => {
    const d = drive();
    d.press('u2', 'delete');
    expect(d.row('u2').map((a) => a.id)).toEqual(['confirm']);
    // Another client deleted message 2 and sent a new one: the engine reset the transcript, so every block is new,
    // and the new message is number 2 too.
    const theirs = user('u9', 't9', 'B new message', 2) as UserBlock;
    expect(d.revisions.actionsFor(theirs).map((a) => a.id)).not.toContain('confirm');
  });

  it('refuses an edit sent after another client changed the conversation, and keeps the text', async () => {
    const blocks = [...TWO];
    const d = drive(blocks);
    d.press('u1', 'edit');
    // Another client sends message 3 while this one edits message 1: the transcript the hook reads grows.
    blocks.push(user('u3', 't3', 'Three', 3), answer('a3', 't3', 'Three.'));
    await expect(d.composer.onSend?.('Fix the lexer', [])).rejects.toThrow(EDIT_STALE);
    expect(d.requests).toEqual([]);
  });

  it('sends an edit once: what is sent while it is unanswered goes the way of any message', async () => {
    const d = drive(TWO, { hold: true });
    d.press('u2', 'edit');
    void d.composer.onSend?.('Add two tests', []);
    expect(d.composer.onSend).toBeUndefined();
    await tick();
    expect(d.requests).toHaveLength(1);
  });

  it('refuses an edit sent while a Retry is unanswered', async () => {
    const d = drive(TWO, { hold: true });
    d.press('u1', 'edit');
    d.press('a2', 'retry');
    await tick();
    await expect(d.composer.onSend?.('Fix the lexer', [])).rejects.toThrow(REVISE_PENDING);
    expect(d.requests.map(([, p]) => (p as { action: string }).action)).toEqual(['retry']);
  });

  it("gives the row's Delete the focus back when the question is cancelled", () => {
    const d = drive();
    d.press('u2', 'delete');
    question(d.row('u2')[0]).onCancel();
    const del = d.row('u2').find((a) => a.id === 'delete');
    expect(del && 'focus' in del && del.focus).toBe(true);
    expect(d.row('u1').some((a) => 'focus' in a && a.focus)).toBe(false);
  });

  it('sends a stale edit once Edit is pressed again, with the words the owner typed', async () => {
    const blocks = [...TWO];
    const d = drive(blocks);
    d.press('u1', 'edit');
    d.composer.onDraftChange('Fix the lexer', []);
    blocks.push(user('u3', 't3', 'Three', 3), answer('a3', 't3', 'Three.'));
    await expect(d.composer.onSend?.('Fix the lexer', [])).rejects.toThrow(EDIT_STALE);
    const filled = d.fills.length;
    d.press('u1', 'edit');
    expect(d.fills).toHaveLength(filled);
    await d.composer.onSend?.('Fix the lexer', []);
    expect(d.requests).toEqual([
      ['session.revise', { sessionId: 's1', action: 'edit', turn: 1, text: 'Fix the lexer' }],
    ]);
  });

  it("retries at once and says the engine's refusal", async () => {
    const d = drive(TWO, { refuse: "Didn't retry: src/a.ts changed outside quail." });
    d.press('a2', 'retry');
    await tick();
    expect(d.requests).toEqual([['session.revise', { sessionId: 's1', action: 'retry', turn: 2 }]]);
    expect(d.errors).toEqual(["Didn't retry: src/a.ts changed outside quail."]);
  });

  describe('and the images this page sent', () => {
    /** Message 1 went with an image from this page; the engine then resets and starts the message sent again. */
    const withImage = () => {
      forgetSentImages('s1');
      rememberSent('s1', 'Fix the parser', ['PARSER']).answered({ turnId: 't1' });
      sentImages('s1', TWO);
    };
    /** The engine resets the transcript and then answers, as it does for an edit or a retry. */
    const resetFirst = { beforeAnswer: () => resetSentImages('s1', 'heard') };
    const sentAgain = (text: string) => sentImages('s1', [user('again', 't3', text)]).get('again');
    const afterReset = (text: string) => {
      resetSentImages('s1', 'heard');
      return sentAgain(text);
    };
    afterEach(() => forgetSentImages('s1'));

    it('shows the image under the edited message the engine sends again', async () => {
      withImage();
      const d = drive(TWO, resetFirst);
      d.press('u1', 'edit');
      await d.composer.onSend?.('Fix the lexer', []);
      expect(sentAgain('Fix the lexer')).toEqual(['PARSER']);
    });

    it('says in the editing bar that the message’s image stays attached', () => {
      withImage();
      const d = drive();
      expect(d.revisions.bar).toBeFalsy();
      d.press('u1', 'edit');
      expect(renderToStaticMarkup(d.revisions.bar as ReactElement)).toContain('Its image stays attached.');
      d.key('Escape');
      d.press('u2', 'edit');
      expect(renderToStaticMarkup(d.revisions.bar as ReactElement)).not.toContain('attached');
    });

    it('says so for a message replayed with the image its save gave back', () => {
      forgetSentImages('s1');
      const saved = TWO.map((b) => (b.id === 'u1' ? { ...b, images: ['id1', 'id2'] } : b)) as Block[];
      const d = drive(saved);
      d.press('u1', 'edit');
      expect(renderToStaticMarkup(d.revisions.bar as ReactElement)).toContain('Its images stay attached.');
    });

    it('shows the image under a retried message', async () => {
      forgetSentImages('s1');
      rememberSent('s1', 'Now add a test', ['TEST']).answered({ turnId: 't2' });
      sentImages('s1', TWO);
      const d = drive(TWO, resetFirst);
      d.press('a2', 'retry');
      await tick();
      expect(sentAgain('Now add a test')).toEqual(['TEST']);
    });

    it('shows no image under the message after a reset when the engine then refused the retry', async () => {
      forgetSentImages('s1');
      rememberSent('s1', 'Now add a test', ['TEST']).answered({ turnId: 't2' });
      sentImages('s1', TWO);
      // Another device's delete resets the transcript and its "Now add a test" starts before the retry lands.
      const d = drive(TWO, { ...resetFirst, refuse: 'quail is still working.' });
      d.press('a2', 'retry');
      expect(sentAgain('Now add a test')).toBeUndefined();
      await tick();
      expect(d.errors).toEqual(['quail is still working.']);
      expect(sentAgain('Now add a test')).toBeUndefined();
    });

    it('shows no image when the engine answers the retry without the reset it makes having come first', async () => {
      forgetSentImages('s1');
      rememberSent('s1', 'Now add a test', ['TEST']).answered({ turnId: 't2' });
      sentImages('s1', TWO);
      const d = drive();
      d.press('a2', 'retry');
      await tick();
      expect(afterReset('Now add a test')).toBeUndefined();
    });

    it('keeps nothing waiting when the engine refused the edit', async () => {
      withImage();
      const d = drive(TWO, { ...resetFirst, refuse: 'quail is still working.' });
      d.press('u1', 'edit');
      await expect(d.composer.onSend?.('Fix the lexer', [])).rejects.toThrow();
      // The message after the reset is not held for the refused edit: a later send of this page's shows its image.
      rememberSent('s1', 'Next', ['NEXT']).answered({ turnId: 't9' });
      const shown = sentImages('s1', [user('again', 't3', 'Fix the lexer'), user('next', 't9', 'Next')]);
      expect(shown.get('again')).toBeUndefined();
      expect(shown.get('next')).toEqual(['NEXT']);
    });

    it('waits for nothing after a delete: no later message takes the image', async () => {
      withImage();
      const d = drive(TWO, resetFirst);
      d.press('u1', 'delete');
      question(d.row('u1')[0]).onConfirm();
      await tick();
      expect(sentAgain('Fix the parser')).toBeUndefined();
    });
  });
});
