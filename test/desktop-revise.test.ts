import { mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Message } from 'ollama';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { type Config, DEFAULTS } from '../src/config';
import { SessionHub } from '../src/desktop/hub';
import { decodeFrame, type Frame } from '../src/desktop/protocol/frames';
import type { Block, Frame as ReplayFrame } from '../src/interaction/blocks';
import { replay } from '../src/interaction/reduce';
import { replayFrames } from '../src/interaction/replay';
import * as store from '../src/store/db';
import { FakeOllama } from './fake-ollama';

type RequestFrame = Extract<Frame, { kind: 'request' }>;
type ReplyFrame = Extract<Frame, { kind: 'reply' }>;
type EventFrame = Extract<Frame, { kind: 'event' }>;

const fake = new FakeOllama();
const TIMEOUT_MS = 15_000;
let root = '';
let hub: SessionHub;
let nextRequest = 0;

beforeAll(async () => {
  process.env.QUAIL_DATA_DIR = mkdtempSync(join(tmpdir(), 'quail-hub-revise-'));
  process.env.QUAIL_DB = join(process.env.QUAIL_DATA_DIR, 't.db');
  await fake.start();
});
afterAll(() => fake.close());

function testConfig(): Config {
  const models = Object.fromEntries(Object.keys(DEFAULTS.models).map((k) => [k, 'small'])) as Config['models'];
  return {
    ...structuredClone(DEFAULTS),
    host: fake.host,
    grounding: 'off',
    checkpoints: false,
    models,
    memory: { capture: 'off', remote: '' },
  };
}

beforeEach(() => {
  fake.reset();
  root = realpathSync(mkdtempSync(join(tmpdir(), 'quail-hub-revise-root-')));
  hub = new SessionHub({ config: testConfig(), roots: [root] });
});
afterEach(async () => {
  await hub.closeAll();
});

/** A client of the hub: the frames it received, and its connection. */
function client() {
  const frames: Frame[] = [];
  const conn = hub.attach({ send: (f) => frames.push(f) });
  const events = () => frames.filter((f): f is EventFrame => f.kind === 'event');
  async function call(method: string, params: Record<string, unknown>): Promise<ReplyFrame> {
    nextRequest += 1;
    const frame = { kind: 'request', requestId: `r${nextRequest}`, method, params } as RequestFrame;
    await conn.handle(frame);
    const reply = frames.find((f): f is ReplyFrame => f.kind === 'reply' && f.requestId === frame.requestId);
    if (!reply) throw new Error(`no reply for ${method}`);
    return reply;
  }
  async function result(method: string, params: Record<string, unknown>) {
    const reply = await call(method, params);
    if (!reply.ok) throw new Error(`${method}: ${reply.error.code} ${reply.error.message}`);
    return reply.result as Record<string, unknown>;
  }
  /** The transcript the page draws from every frame this client holds. */
  const blocks = () =>
    replay(
      events().map(
        (f) => ({ seq: f.seq, ...(f.event ? { event: f.event } : { controller: f.controller }) }) as ReplayFrame,
      ),
    ).blocks;
  /** The owner's messages as the page shows them: `[turn number, text]`. */
  const userBlocks = () =>
    blocks()
      .filter((b): b is Extract<Block, { kind: 'user' }> => b.kind === 'user')
      .map((b) => [b.turn, b.text]);
  const texts = () =>
    blocks().flatMap((b) => (b.kind === 'user' || b.kind === 'assistant' || b.kind === 'notice' ? [b.text] : []));
  const ended = () => events().filter((f) => f.controller?.kind === 'turn.ended').length;
  return { frames, conn, events, call, result, blocks, userBlocks, texts, ended };
}

async function waitFor<T>(pick: () => T | undefined | false, what: string): Promise<T> {
  const deadline = Date.now() + TIMEOUT_MS;
  for (;;) {
    const found = pick();
    if (found !== undefined && found !== false) return found;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 5));
  }
}

function projectDir() {
  const dir = join(root, `p${++nextRequest}`);
  mkdirSync(dir);
  return dir;
}

/** A chat with three finished turns, followed by `a`. */
async function threeTurns() {
  const a = client();
  const sessionId = (await a.result('session.open', { cwd: projectDir(), mode: 'chat' })).sessionId as string;
  fake.script = [{ content: 'one' }, { content: 'two' }, { content: 'three' }];
  for (const [k, text] of ['first', 'second', 'third'].entries()) {
    await a.result('turn.submit', { sessionId, text });
    await waitFor(() => a.ended() === k + 1, `turn ${k + 1} to end`);
  }
  return { a, sessionId };
}

const savedTexts = (sessionId: string) =>
  (store.loadSession(sessionId)?.messages ?? [])
    .filter((m) => m.role === 'user')
    .map((m) => m.content.split('\n').at(-1));

describe('turn numbers on the wire', () => {
  it('each message the owner sends starts a turn that carries its number', async () => {
    const { a } = await threeTurns();
    const started = a.events().flatMap((f) => (f.controller?.kind === 'turn.started' ? [f.controller] : []));
    expect(started.map((c) => [c.turnId, c.turn])).toEqual([
      ['t1', 1],
      ['t2', 2],
      ['t3', 3],
    ]);
    expect(a.userBlocks()).toEqual([
      [1, 'first'],
      [2, 'second'],
      [3, 'third'],
    ]);
    for (const f of a.frames) expect(decodeFrame(JSON.stringify(f)).ok, JSON.stringify(f)).toBe(true);
  });

  it('a replayed conversation numbers only what the owner typed, counting on from what compaction took', () => {
    const messages: Message[] = [
      { role: 'user', content: 'one' },
      { role: 'assistant', content: '1' },
      { role: 'user', content: '[automatic check] npm test failed' },
      { role: 'assistant', content: 'fixed' },
      { role: 'user', content: '<user_shell command="ls" exit="0">\na.txt\n</user_shell>' },
      { role: 'user', content: 'two' },
    ];
    const starts = (before?: number) =>
      replayFrames(messages, [], before).flatMap((f) =>
        'controller' in f.body && f.body.controller.kind === 'turn.started'
          ? [[f.body.controller.turn, f.body.controller.input.slice(0, 11)]]
          : [],
      );
    expect(starts()).toEqual([
      [1, 'one'],
      [undefined, '<user_shell'],
      [2, 'two'],
    ]);
    expect(starts(4).map(([n]) => n)).toEqual([5, undefined, 6]);
  });
});

describe('session.revise', () => {
  it('deletes a message and everything after it, and every client’s transcript matches what is left', async () => {
    const { a, sessionId } = await threeTurns();
    const b = client();
    await b.result('session.attach', { sessionId, afterSeq: a.events().at(-1)?.seq ?? 0 });
    const reply = await a.result('session.revise', { sessionId, action: 'delete', turn: 2 });
    expect(reply).toEqual({ action: 'delete', turn: 2, later: 1 });
    // The page that asked: the reset wipes what it showed, and the replay draws the one turn that is left.
    expect(a.userBlocks()).toEqual([[1, 'first']]);
    expect(a.texts()).toEqual(['first', 'one', 'Deleted message 2 and the message after it.']);
    // A client that attached after those turns ran gets the same reset and the same conversation.
    expect(b.events()[0].controller?.kind).toBe('transcript.reset');
    expect(b.texts()).toEqual(a.texts());
    expect(savedTexts(sessionId)).toEqual(['first']);
    expect(fake.requests).toHaveLength(3);
    for (const f of [...a.frames, ...b.frames]) expect(decodeFrame(JSON.stringify(f)).ok).toBe(true);
  });

  it('sends a message again with new text: the turn runs from the cut, numbered as the message it replaces', async () => {
    const { a, sessionId } = await threeTurns();
    fake.script = [{ content: 'two, again' }];
    const reply = await a.result('session.revise', { sessionId, action: 'edit', turn: 2, text: 'second, reworded' });
    expect(reply).toEqual({ action: 'edit', turn: 2, later: 1 });
    await waitFor(() => a.texts().includes('two, again'), 'the new answer');
    expect(a.userBlocks()).toEqual([
      [1, 'first'],
      [2, 'second, reworded'],
    ]);
    expect(a.texts()).toEqual([
      'first',
      'one',
      'Message 2 was replaced and sent again, and the message after it was dropped.',
      'second, reworded',
      'two, again',
    ]);
    // The new request extends the first turn's: everything up to the cut is byte-identical.
    const [, second, , again] = fake.requests;
    const upToCut = 1 + 2;
    expect(again.messages.slice(0, upToCut).map((m) => JSON.stringify(m))).toEqual(
      second.messages.slice(0, upToCut).map((m) => JSON.stringify(m)),
    );
    expect(again.messages).toHaveLength(upToCut + 1);
    expect(savedTexts(sessionId)).toEqual(['first', 'second, reworded']);
  });

  it('retries the last answer, and only the last', async () => {
    const { a, sessionId } = await threeTurns();
    const early = await a.call('session.revise', { sessionId, action: 'retry', turn: 2 });
    expect(early.ok).toBe(false);
    if (!early.ok) {
      expect(early.error).toEqual({
        code: 'stale',
        message: 'Only the last message can be retried. Edit message 2 to run it again from there.',
      });
    }
    fake.script = [{ content: 'three, again' }];
    expect(await a.result('session.revise', { sessionId, action: 'retry' })).toEqual({
      action: 'retry',
      turn: 3,
      later: 0,
    });
    await waitFor(() => a.texts().includes('three, again'), 'the retried answer');
    expect(a.userBlocks()).toEqual([
      [1, 'first'],
      [2, 'second'],
      [3, 'third'],
    ]);
    expect(a.texts()).not.toContain('three');
    expect(a.texts()).toContain('Retrying.');
  });

  it('refuses with a sentence, and changes nothing', async () => {
    const { a, sessionId } = await threeTurns();
    const refused = async (params: Record<string, unknown>) => {
      const reply = await a.call('session.revise', { sessionId, ...params });
      if (reply.ok) throw new Error('expected a refusal');
      return reply.error;
    };
    expect(await refused({ action: 'delete', turn: 9 })).toEqual({
      code: 'notFound',
      message: 'There is no message 9. This conversation has messages 1 to 3.',
    });
    expect(await refused({ action: 'edit', turn: 2, text: '  ' })).toEqual({
      code: 'invalid',
      message: "An empty message can't be sent. Type the new text, then send it again.",
    });
    expect(await refused({ action: 'edit', turn: 2 })).toMatchObject({ code: 'invalid' });
    expect(a.userBlocks()).toHaveLength(3);
    expect(savedTexts(sessionId)).toEqual(['first', 'second', 'third']);
    expect(a.events().some((f) => f.controller?.kind === 'transcript.reset')).toBe(false);
  });

  it('refuses while a turn runs, and a queued message stays queued', async () => {
    const { a, sessionId } = await threeTurns();
    fake.script = [{ content: 'slow slow slow slow slow slow', delayMs: 40 }, { content: 'queued answer' }];
    await a.result('turn.submit', { sessionId, text: 'fourth' });
    await a.result('turn.submit', { sessionId, text: 'fifth', queue: true });
    for (const action of ['retry', 'edit', 'delete']) {
      const reply = await a.call('session.revise', { sessionId, action, turn: 1, text: 'x' });
      expect(reply.ok).toBe(false);
      if (!reply.ok) {
        expect(reply.error).toEqual({ code: 'busy', message: 'quail is still working. Stop it, then try again.' });
      }
    }
    await waitFor(() => a.texts().includes('queued answer'), 'the queued message to run');
    expect(a.userBlocks().map(([n]) => n)).toEqual([1, 2, 3, 4, 5]);
  });

  it('keeps the queue through a cut made after an interrupt', async () => {
    // A turn stopped while it waits for an approval ends as interrupted, which leaves a queued message waiting.
    const cwd = projectDir();
    writeFileSync(join(cwd, 'a.txt'), 'v1\n');
    const a = client();
    const sessionId = (await a.result('session.open', { cwd, mode: 'code' })).sessionId as string;
    fake.script = [
      { content: 'one' },
      {
        tool_calls: [
          { function: { name: 'edit_file', arguments: { path: 'a.txt', old_string: 'v1', new_string: 'v2' } } },
        ],
      },
    ];
    await a.result('turn.submit', { sessionId, text: 'first' });
    await waitFor(() => a.ended() === 1, 'the first turn to end');
    await a.result('turn.submit', { sessionId, text: 'edit it' });
    await waitFor(() => a.events().some((f) => f.controller?.kind === 'approval.requested'), 'the approval');
    await a.result('turn.submit', { sessionId, text: 'waiting', queue: true });
    await a.result('turn.interrupt', { sessionId });
    await waitFor(() => a.ended() === 2, 'the interrupted turn to end');
    expect(a.events().findLast((f) => f.controller?.kind === 'turn.ended')?.controller).toMatchObject({
      outcome: 'interrupted',
    });

    await a.result('session.revise', { sessionId, action: 'delete', turn: 2 });
    expect(a.userBlocks()).toEqual([[1, 'first']]);
    expect(readFileSync(join(cwd, 'a.txt'), 'utf8')).toBe('v1\n');
    expect((await a.result('queue.recall', { sessionId })).text).toBe('waiting');
  });

  it('deleting the first message empties the page and the saved copy', async () => {
    const { a, sessionId } = await threeTurns();
    await a.result('session.revise', { sessionId, action: 'delete', turn: 1 });
    expect(a.userBlocks()).toEqual([]);
    expect(a.texts()).toEqual(['Deleted message 1 and the 2 messages after it.']);
    expect(store.loadSession(sessionId)).toBeUndefined();
    // The conversation is still open: the next message is its first.
    fake.script = [{ content: 'fresh' }];
    await a.result('turn.submit', { sessionId, text: 'start again' });
    await waitFor(() => a.texts().includes('fresh'), 'the new first turn');
    expect(a.userBlocks()).toEqual([[1, 'start again']]);
    expect(savedTexts(sessionId)).toEqual(['start again']);
  });

  it('/delete typed in the composer asks first, through a prompt', async () => {
    const { a, sessionId } = await threeTurns();
    const invoked = a.call('command.invoke', { sessionId, line: '/delete' });
    const asked = await waitFor(
      () => a.events().find((f) => f.controller?.kind === 'prompt.requested')?.controller,
      'the question',
    );
    expect(asked).toMatchObject({ type: 'pick', title: 'Delete message 3, “third”, and its answer?' });
    const promptId = (asked as { promptId: string }).promptId;
    await a.result('prompt.answer', { sessionId, promptId, value: 'yes' });
    expect((await invoked).ok).toBe(true);
    expect(a.userBlocks()).toEqual([
      [1, 'first'],
      [2, 'second'],
    ]);
  });

  it('only a client following the conversation may revise it', async () => {
    const { sessionId } = await threeTurns();
    const stranger = client();
    const reply = await stranger.call('session.revise', { sessionId, action: 'delete', turn: 1 });
    expect(reply.ok).toBe(false);
    if (!reply.ok) expect(reply.error.code).toBe('notFound');
    expect(savedTexts(sessionId)).toEqual(['first', 'second', 'third']);
  });
});
