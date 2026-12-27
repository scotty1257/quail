import { describe, expect, it } from 'vitest';
import type { Block } from '../src/interaction/blocks';
import { RequestError } from '../web/src/connection';
import {
  deleteQuestion,
  EDIT_NO_COMMAND,
  EDIT_NO_IMAGES,
  editingLine,
  editRefusal,
  REVISE_PENDING,
  REVISE_WHILE_BUSY,
  reviseParams,
  revisionAnchor,
  revisionsFor,
  submitRevision,
} from '../web/src/revise';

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
  answer('a2a', 't2', 'Adding one.'),
  answer('a2', 't2', 'Added it.'),
];
const IDLE = { busy: false, pending: false };
const at = (blocks: Block[], id: string) => blocks.find((b) => b.id === id) as Extract<Block, { kind: 'user' }>;
const names = (offers: { action: string }[]) => offers.map((o) => o.action);

describe('which revisions a message offers', () => {
  it("offers Edit and Delete under each of the owner's numbered messages, and leaves Retry to the answer", () => {
    expect(names(revisionsFor(at(TWO, 'u1'), TWO, IDLE))).toEqual(['edit', 'delete']);
    // Edit is how to change what was asked; Retry is under the answer it would replace.
    expect(names(revisionsFor(at(TWO, 'u2'), TWO, IDLE))).toEqual(['edit', 'delete']);
    expect(revisionsFor(at(TWO, 'u1'), TWO, IDLE).every((o) => o.turn === 1)).toBe(true);
    expect(revisionsFor(at(TWO, 'u2'), TWO, IDLE).every((o) => o.turn === 2)).toBe(true);
  });

  it('offers no Edit for a command, whose typed line is not what the model got', () => {
    const blocks = [user('u1', 't1', '/recipe pancakes', 1), answer('a1', 't1', 'Flour, eggs, milk.')];
    expect(names(revisionsFor(at(blocks, 'u1'), blocks, IDLE))).toEqual(['delete']);
    expect(names(revisionsFor(at(blocks, 'a1'), blocks, IDLE))).toEqual(['retry', 'fork']);
  });

  it("offers Retry under quail's last answer only, naming the last message, and Fork under every answer", () => {
    expect(revisionsFor(at(TWO, 'a2'), TWO, IDLE)).toEqual([
      { action: 'retry', id: 'a2', turn: 2, label: 'Retry' },
      { action: 'fork', id: 'a2', turn: 2, label: 'Fork' },
    ]);
    expect(revisionsFor(at(TWO, 'a1'), TWO, IDLE)).toEqual([{ action: 'fork', id: 'a1', turn: 1, label: 'Fork' }]);
    // An earlier reply in the same turn is not the answer: a fork there would copy what came after it too.
    expect(revisionsFor(at(TWO, 'a2a'), TWO, IDLE)).toEqual([]);
  });

  it('puts them under the reply to an automatic check, which a saved conversation shows as a turn of its own', () => {
    // As replayed: the check has no message on the page, and its turn no number.
    const checked = [...TWO.slice(0, 2), answer('a1b', 't1-check', 'The test failed; fixed it.'), ...TWO.slice(2)];
    expect(revisionsFor(at(checked, 'a1'), checked, IDLE)).toEqual([]);
    expect(revisionsFor(at(checked, 'a1b'), checked, IDLE)).toMatchObject([{ action: 'fork', turn: 1 }]);
    const newest = checked.slice(0, 3);
    expect(revisionsFor(at(newest, 'a1'), newest, IDLE)).toEqual([]);
    expect(names(revisionsFor(at(newest, 'a1b'), newest, IDLE))).toEqual(['retry', 'fork']);
    // The rows are drawn again as that reply arrives, or the one before it would keep its buttons.
    expect(revisionAnchor(newest)).not.toBe(revisionAnchor(newest.slice(0, 2)));
  });

  it('offers Retry under the newest message when its turn has no answer to carry it (it failed or was declined)', () => {
    const unanswered = [...TWO.slice(0, 2), user('u2', 't2', 'Now add a test', 2), answer('a2', 't2', '  ')];
    expect(names(revisionsFor(at(unanswered, 'u2'), unanswered, IDLE))).toEqual(['edit', 'retry', 'delete']);
    expect(names(revisionsFor(at(unanswered, 'a1'), unanswered, IDLE))).toEqual(['fork']);
  });

  it('offers Retry under the answer that has the full row, not an aside after it that has Copy alone', () => {
    const called = (id: string, text: string, call: string): Block => ({
      ...(answer(id, 't1', text) as Extract<Block, { kind: 'assistant' }>),
      toolCalls: [call],
    });
    const ran = (id: string, name: string): Block => ({
      id,
      kind: 'tool',
      turnId: 't1',
      callId: id,
      name,
      label: 'src/parser.ts',
      state: 'done',
    });
    // The answer called a tool; then an aside called another; then the reply after it was empty.
    const blocks: Block[] = [
      user('u1', 't1', 'Why does the parser drop the last token?', 1),
      called('a1', 'It stops one short:\n\n- the loop bound is off by one\n- the tail is never flushed', 'read_file'),
      ran('c1', 'read_file'),
      called('a2', 'Let me also check.', 'grep'),
      ran('c2', 'grep'),
      answer('a3', 't1', ''),
    ];
    expect(names(revisionsFor(at(blocks, 'u1'), blocks, IDLE))).toEqual(['edit', 'delete']);
    expect(names(revisionsFor(at(blocks, 'a1'), blocks, IDLE))).toEqual(['retry', 'fork']);
    expect(revisionsFor(at(blocks, 'a2'), blocks, IDLE)).toEqual([]);
  });

  it('offers nothing for a message with no number: one still running, blocked by a hook, or a shell run', () => {
    const running = [...TWO, user('u3', 't3', 'And the docs')];
    expect(revisionsFor(at(running, 'u3'), running, IDLE)).toEqual([]);
    // The last message has no number, so neither it nor the answer before it can be retried.
    expect(names(revisionsFor(at(running, 'u2'), running, IDLE))).toEqual(['edit', 'delete']);
    expect(names(revisionsFor(at(running, 'a2'), running, IDLE))).toEqual(['fork']);
    // Nor has the answer that is being written.
    const writing = [...running, answer('a3', 't3', 'Writing them')];
    expect(revisionsFor(at(writing, 'a3'), writing, IDLE)).toEqual([]);
  });

  it('leaves Edit off a message with no words (images only): an edit needs text', () => {
    const blocks = [user('u1', 't1', '  ', 1), answer('a1', 't1', 'A cat.')];
    expect(names(revisionsFor(at(blocks, 'u1'), blocks, IDLE))).toEqual(['delete']);
  });

  it('names each button for what it does', () => {
    expect(revisionsFor(at(TWO, 'u2'), TWO, IDLE).map((o) => o.label)).toEqual(['Edit message', 'Delete message']);
    expect(revisionsFor(at(TWO, 'a2'), TWO, IDLE).map((o) => o.label)).toEqual(['Retry', 'Fork']);
  });

  it('keeps the buttons while quail works, each disabled with the reason', () => {
    const busy = revisionsFor(at(TWO, 'u2'), TWO, { busy: true, pending: false });
    expect(names(busy)).toEqual(['edit', 'delete']);
    expect(busy.every((o) => o.reason === REVISE_WHILE_BUSY)).toBe(true);
    const pending = revisionsFor(at(TWO, 'a2'), TWO, { busy: false, pending: true });
    expect(pending.map((o) => o.reason)).toEqual([REVISE_PENDING, REVISE_PENDING]);
    expect(revisionsFor(at(TWO, 'u1'), TWO, IDLE).every((o) => o.reason === undefined)).toBe(true);
  });
});

describe('the request a revision sends', () => {
  it('names the message by its number, and only an edit carries text', () => {
    expect(reviseParams('s1', 'retry', 2)).toEqual({ sessionId: 's1', action: 'retry', turn: 2 });
    expect(reviseParams('s1', 'delete', 1, 'ignored')).toEqual({ sessionId: 's1', action: 'delete', turn: 1 });
    expect(reviseParams('s1', 'edit', 1, 'New words')).toEqual({
      sessionId: 's1',
      action: 'edit',
      turn: 1,
      text: 'New words',
    });
  });

  it("sends it and hands back the engine's refusal sentence as it is", async () => {
    const asked: [string, unknown][] = [];
    const ok = async (method: string, params: unknown) => {
      asked.push([method, params]);
      return { action: 'delete', turn: 1, later: 1 };
    };
    await expect(submitRevision(ok, reviseParams('s1', 'delete', 1))).resolves.toBeUndefined();
    expect(asked).toEqual([['session.revise', { sessionId: 's1', action: 'delete', turn: 1 }]]);

    const sentence =
      "Didn't retry: src/a.ts changed outside quail since that turn. Use /rewind to choose what to keep.";
    const refusing = async () => {
      throw new RequestError('unavailable', sentence);
    };
    await expect(submitRevision(refusing, reviseParams('s1', 'retry', 2))).resolves.toBe(sentence);
  });
});

describe('an edit in the composer', () => {
  it('refuses a line the composer would run as a command, as /edit does', () => {
    expect(editRefusal('/clear', [])).toBe(EDIT_NO_COMMAND);
    expect(editRefusal('!ls', [])).toBe(EDIT_NO_COMMAND);
    // A path is text for the model, as the terminal reads it.
    expect(editRefusal('/usr/bin/env is missing', [])).toBeUndefined();
    expect(editRefusal('Fix the lexer instead', [])).toBeUndefined();
  });

  it('refuses images added in the composer: the engine keeps the ones the message was sent with', () => {
    expect(editRefusal('Fix it', ['iVBOR'])).toBe(EDIT_NO_IMAGES);
  });

  it('says a message is being edited and how much Send takes with it, without its number', () => {
    const line = (goes: string) => `Editing your message. Send replaces ${goes}; Cancel leaves it as it was.`;
    expect(editingLine(at(TWO, 'u2'), TWO)).toBe(line('it and its answer'));
    expect(editingLine(at(TWO, 'u1'), TWO)).toBe(line('it and the message after it'));
    const nine = [...TWO, ...[3, 4, 5, 6, 7, 8].map((n) => user(`u${n}`, `t${n}`, `Message ${n}`, n))];
    expect(editingLine(at(nine, 'u1'), nine)).toBe(line('it and the 7 messages after it'));
  });

  it('says the message’s images stay attached, as the terminal’s /edit title does, when the page knows of any', () => {
    const said = (images: number) => editingLine(at(TWO, 'u2'), TWO, images);
    expect(said(0)).not.toContain('attached');
    expect(said(1)).toBe(`${said(0)} Its image stays attached.`);
    expect(said(3)).toBe(`${said(0)} Its images stay attached.`);
  });

  it('asks before a delete, counting what goes with the message as /delete does', () => {
    expect(deleteQuestion(at(TWO, 'u2'), TWO)).toBe('Delete this message and its answer?');
    expect(deleteQuestion(at(TWO, 'u1'), TWO)).toBe('Delete this message, its answer and the message after it?');
    const four = [
      ...TWO,
      user('u3', 't3', 'Three', 3),
      answer('a3', 't3', 'Three.'),
      user('u4', 't4', 'Four', 4),
      answer('a4', 't4', 'Four.'),
    ];
    expect(deleteQuestion(at(four, 'u1'), four)).toBe('Delete this message, its answer and the 3 messages after it?');
    // A `!` run, or a message a hook blocked, is the newest and has no number: what goes is still counted.
    const thenRun = [...four, user('u5', 't5', '! npm test')];
    expect(deleteQuestion(at(thenRun, 'u1'), thenRun)).toBe(
      'Delete this message, its answer and the 3 messages after it?',
    );
    expect(editingLine(at(thenRun, 'u1'), thenRun)).toContain('Send replaces it and the 3 messages after it;');
    expect(deleteQuestion(at(thenRun, 'u4'), thenRun)).toBe('Delete this message and its answer?');
    // Retry is as it was: it names the newest message of all, so an unnumbered one leaves nothing to retry.
    const idle = { busy: false, pending: false };
    const a4 = thenRun.find((b) => b.id === 'a4') as Parameters<typeof revisionsFor>[0];
    expect(revisionsFor(a4, four, idle).map((o) => o.action)).toEqual(['retry', 'fork']);
    expect(revisionsFor(a4, thenRun, idle).map((o) => o.action)).toEqual(['fork']);
  });
});
