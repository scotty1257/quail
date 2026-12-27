import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Message } from 'ollama';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { prepareMessage } from '../src/agent/ready';
import type { StoredMessage } from '../src/agent/request';
import { typedWords } from '../src/attachments';
import { commandLineDraft } from '../src/cli/draft';
import { type Config, DEFAULTS } from '../src/config';
import { SessionHub } from '../src/engine/hub';
import { decodeFrame, type Frame } from '../src/engine/protocol/frames';
import { Checkpoints } from '../src/git/checkpoints';
import type { Block, Frame as ReplayFrame } from '../src/interaction/blocks';
import { replay } from '../src/interaction/reduce';
import { replayFrames } from '../src/interaction/replay';
import * as store from '../src/store/db';
import { FakeOllama, held } from './fake-ollama';

type RequestFrame = Extract<Frame, { kind: 'request' }>;
type ReplyFrame = Extract<Frame, { kind: 'reply' }>;
type EventFrame = Extract<Frame, { kind: 'event' }>;

const fake = new FakeOllama();
const TIMEOUT_MS = 15_000;
// The turns with checkpoints run git many times: 2 s on a quiet Mac, and past vitest's 5 s limit on a busy one.
vi.setConfig({ testTimeout: 2 * TIMEOUT_MS });
let root = '';
let hub: SessionHub;
let nextRequest = 0;

beforeAll(async () => {
  process.env.QUAIL_DATA_DIR = mkdtempSync(join(tmpdir(), 'quail-hub-revise-'));
  process.env.QUAIL_DB = join(process.env.QUAIL_DATA_DIR, 't.db');
  await fake.start();
});
afterAll(() => fake.close());

function testConfig(patch: Partial<Config> = {}): Config {
  const models = Object.fromEntries(Object.keys(DEFAULTS.models).map((k) => [k, 'small'])) as Config['models'];
  return {
    ...structuredClone(DEFAULTS),
    host: fake.host,
    grounding: 'off',
    checkpoints: false,
    checks: { ...DEFAULTS.checks, auto: 'off', lspDiagnostics: false },
    models,
    memory: { capture: 'off', remote: '' },
    ...patch,
  };
}

/** Replace the hub with one whose conversations run on `patch`ed settings. */
async function hubWith(patch: Partial<Config>) {
  await hub.closeAll();
  hub = new SessionHub({ config: testConfig(patch), roots: [root] });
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
async function threeTurns(texts = ['first', 'second', 'third']) {
  const a = client();
  const opened = await a.result('session.open', { cwd: projectDir(), mode: 'chat' });
  const { sessionId, generation } = opened as { sessionId: string; generation: string };
  fake.script = [{ content: 'one' }, { content: 'two' }, { content: 'three' }];
  for (const [k, text] of texts.entries()) {
    await a.result('turn.submit', { sessionId, text });
    await waitFor(() => a.ended() === k + 1, `turn ${k + 1} to end`);
  }
  return { a, sessionId, generation };
}

const savedTexts = (sessionId: string) =>
  (store.loadSession(sessionId)?.messages ?? [])
    .filter((m) => m.role === 'user')
    .map((m) => m.content.split('\n').at(-1));

describe('a message the owner typed', () => {
  it('is never said to be untyped, as it is sent or after an edit', async () => {
    const { a, sessionId } = await threeTurns();
    fake.script = [{ content: 'four' }];
    await a.result('session.revise', { sessionId, action: 'edit', turn: 3, text: 'third, again' });
    await waitFor(() => a.texts().includes('four'), 'the answer to the edited message');
    const started = a.events().flatMap((f) => (f.controller?.kind === 'turn.started' ? [f.controller] : []));
    expect(started.map((c) => c.input)).toContain('third, again');
    expect(started.filter((c) => 'untyped' in c)).toEqual([]);
  });
});

describe('turn numbers on the wire', () => {
  it('each turn says, when it ends, the number of the message it stored', async () => {
    const { a } = await threeTurns();
    const ended = a.events().flatMap((f) => (f.controller?.kind === 'turn.ended' ? [f.controller] : []));
    expect(ended.map((c) => [c.turnId, c.turn])).toEqual([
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
    const ends = (before?: number) =>
      replayFrames(messages, [], before).flatMap((f) =>
        'controller' in f.body && f.body.controller.kind === 'turn.ended'
          ? [[f.body.controller.turnId, f.body.controller.turn]]
          : [],
      );
    expect(ends()).toEqual([
      ['saved-1', 1],
      ['saved-2', undefined],
      ['saved-3', 2],
    ]);
    expect(ends(4).map(([, n]) => n)).toEqual([5, undefined, 6]);
    // The page puts each number on the message its turn started with.
    const frames = replayFrames(messages, [], 4).map((f, k) => ({ seq: k + 1, ...f.body }) as ReplayFrame);
    const users = replay(frames).blocks.filter((b): b is Extract<Block, { kind: 'user' }> => b.kind === 'user');
    expect(users.map((b) => [b.turn, b.text])).toEqual([
      [5, 'one'],
      [undefined, '! ls'],
      [6, 'two'],
    ]);
  });

  it('numbers only what was stored: a message a hook blocked has no number, and the next one is not off by one', async () => {
    await hubWith({
      hooks: [{ event: 'UserPromptSubmit', command: 'if grep -q BLOCKME; then echo "not that one" >&2; exit 2; fi' }],
    });
    const a = client();
    const sessionId = (await a.result('session.open', { cwd: projectDir(), mode: 'chat' })).sessionId as string;
    fake.script = [{ content: 'one' }, { content: 'two' }];
    for (const [k, text] of ['first', 'BLOCKME please', 'second'].entries()) {
      await a.result('turn.submit', { sessionId, text });
      await waitFor(() => a.ended() === k + 1, `turn ${k + 1} to end`);
    }
    expect(a.userBlocks()).toEqual([
      [1, 'first'],
      [undefined, 'BLOCKME please'],
      [2, 'second'],
    ]);
    expect(a.texts()).toContain('A UserPromptSubmit hook blocked this message: not that one');
    expect(savedTexts(sessionId)).toEqual(['first', 'second']);
    // The number on the page names the same message to the engine.
    await a.result('session.revise', { sessionId, action: 'delete', turn: 2 });
    expect(savedTexts(sessionId)).toEqual(['first']);
    for (const f of a.frames) expect(decodeFrame(JSON.stringify(f)).ok, JSON.stringify(f)).toBe(true);
  });
});

describe('session.revise', () => {
  it('deletes a message and everything after it, and every client’s transcript matches what is left', async () => {
    const { a, sessionId, generation } = await threeTurns();
    const b = client();
    await b.result('session.attach', { sessionId, afterSeq: a.events().at(-1)?.seq ?? 0, generation });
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

  it('tells every client how full the context is after a delete, before it replies', async () => {
    const { a, sessionId } = await threeTurns();
    const status = () =>
      a.events().flatMap((f) => (f.controller?.kind === 'status.changed' ? [f.controller.contextUsed] : []));
    const before = status().at(-1);
    expect(before).toBeGreaterThan(0);
    await a.result('session.revise', { sessionId, action: 'delete', turn: 2 });
    const now = (await a.result('session.snapshot', { sessionId })).contextUsed;
    expect(now).not.toBe(before);
    expect(status().at(-1)).toBe(now);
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

  it('retries text that was piped in with nothing typed as it was, and never names the conversation after it', async () => {
    const letter = 'I am allergic to peanuts, see @notes.md';
    const cwd = projectDir();
    writeFileSync(join(cwd, 'notes.md'), 'the notes themselves');
    const { text, ownWords, unread } = prepareMessage(
      commandLineDraft({ typed: '', piped: letter }),
      { cwd, rules: { allow: [], deny: [], ask: [] } },
      {},
    );
    const stored = { role: 'user', kind: 'owner', content: text, ownWords, unread } as Message;
    store.saveSession({ id: 'piped-alone', mode: 'chat', model: 'small', title: null, cwd }, [
      stored,
      { role: 'assistant', content: 'one' },
    ]);
    const a = client();
    await a.result('session.open', { cwd, mode: 'chat', resume: 'piped-alone' });
    fake.script = [{ content: 'one, again' }];
    await a.result('session.revise', { sessionId: 'piped-alone', action: 'retry' });
    await waitFor(() => a.texts().includes('one, again') && a.ended() > 0, 'the retried answer');

    expect(a.userBlocks()).toEqual([[1, letter]]);
    expect(a.blocks().find((b) => b.kind === 'user')).toMatchObject({ text: letter, untyped: true });
    const sent = fake.requests.at(-1)?.messages.at(-1)?.content ?? '';
    expect(sent.endsWith(`\n\n${letter}`)).toBe(true);
    expect(sent).not.toContain('<input>');
    const saved = store.loadSession('piped-alone');
    expect(saved?.title).toBeNull();
    expect(saved?.messages.find((m) => m.role === 'user')).toMatchObject({ ownWords, unread });
    const titles = a.events().flatMap((f) => (f.controller?.kind === 'status.changed' ? [f.controller.title] : []));
    expect(titles.filter(Boolean)).toEqual([]);
  });

  it('never takes piped text for the owner’s words once it was edited on the page', async () => {
    const letter = 'I am allergic to peanuts and Clara is moving to Lisbon';
    const cwd = projectDir();
    const { text, ownWords, unread } = prepareMessage(
      commandLineDraft({ typed: '', piped: letter }),
      { cwd, rules: { allow: [], deny: [], ask: [] } },
      {},
    );
    const stored = { role: 'user', kind: 'owner', content: text, ownWords, unread } as Message;
    store.saveSession({ id: 'piped-edited', mode: 'chat', model: 'small', title: null, cwd }, [
      stored,
      { role: 'assistant', content: 'one' },
    ]);
    const a = client();
    await a.result('session.open', { cwd, mode: 'chat', resume: 'piped-edited' });
    fake.script = [{ content: 'two' }];
    const fixed = letter.replace('Lisbon', 'Porto');
    await a.result('session.revise', { sessionId: 'piped-edited', action: 'edit', turn: 1, text: fixed });
    await waitFor(() => a.texts().includes('two') && a.ended() > 0, 'the answer to the edited message');

    expect(a.userBlocks()).toEqual([[1, fixed]]);
    expect(a.blocks().find((b) => b.kind === 'user')).toMatchObject({ text: fixed, untyped: true });
    const saved = store.loadSession('piped-edited');
    const message = saved?.messages.find((m) => m.role === 'user') as StoredMessage | undefined;
    expect(message?.content.endsWith(`\n\n${fixed}`)).toBe(true);
    expect(message?.ownWords).toBeDefined();
    expect(typedWords(message ?? {})).toBe('');
    expect(saved?.title).toBeNull();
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
    const { until, release } = held();
    fake.script = [{ content: 'slow answer', until }, { content: 'queued answer' }];
    await a.result('turn.submit', { sessionId, text: 'fourth' });
    await a.result('turn.submit', { sessionId, text: 'fifth', queue: true });
    for (const action of ['retry', 'edit', 'delete']) {
      const reply = await a.call('session.revise', { sessionId, action, turn: 1, text: 'x' });
      expect(reply.ok).toBe(false);
      if (!reply.ok) {
        expect(reply.error).toEqual({ code: 'busy', message: 'quail is still working. Stop it, then try again.' });
      }
    }
    release();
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

describe('session.revise when something else is going on', () => {
  const isCompaction = (r: { messages: { content: string }[] }) =>
    r.messages.at(-1)!.content.startsWith('[compaction]');
  /** Three turns that /compact takes something out of: it keeps almost nothing at this target. */
  const longTurns = async () => {
    await hubWith({ compaction: { ...DEFAULTS.compaction, target: 0.01 } });
    return threeTurns(['first', 'second', 'third'].map((n) => `${n} ${'lorem ipsum '.repeat(600)}`));
  };
  const facts = JSON.stringify({ task: 'three questions', constraints: [], decisions: [], files: [], progress: '' });

  it('a command that is changing the conversation holds it: a revision is refused and a message waits', async () => {
    const { a, sessionId } = await longTurns();
    const { until, release } = held();
    fake.responder = (r) => (isCompaction(r) ? { content: facts, until } : undefined);
    const compacting = a.call('command.invoke', { sessionId, line: '/compact' });
    await waitFor(() => fake.requests.some(isCompaction), 'the summary request');
    const revised = await a.call('session.revise', { sessionId, action: 'delete', turn: 1 });
    expect(revised.ok).toBe(false);
    if (!revised.ok) expect(revised.error.code).toBe('busy');
    const sent = await a.call('turn.submit', { sessionId, text: 'fourth' });
    expect(sent.ok).toBe(false);
    if (!sent.ok) expect(sent.error.code).toBe('busy');
    expect(await a.result('turn.submit', { sessionId, text: 'fourth, queued', queue: true })).toEqual({ queued: true });
    release();
    expect((await compacting).ok).toBe(true);
    expect(a.texts()).toContain('Conversation summarized');
    // The queued message runs once the command is done, on the compacted conversation.
    fake.responder = undefined;
    fake.script = [{ content: 'four' }];
    await waitFor(() => a.texts().includes('four'), 'the queued message to run');
    const saved = store.loadSession(sessionId)!;
    expect(saved.summary).toContain('three questions');
    expect(saved.messages.at(-2)!.content).toContain('fourth, queued');
  });

  it('a running /compact shows as busy where a page looks: the snapshot, the attach reply and the live list', async () => {
    const { a, sessionId } = await longTurns();
    const { until, release } = held();
    fake.responder = (r) => (isCompaction(r) ? { content: facts, until } : undefined);
    const compacting = a.call('command.invoke', { sessionId, line: '/compact' });
    await waitFor(() => fake.requests.some(isCompaction), 'the summary request');
    expect((await a.result('session.snapshot', { sessionId })).busy).toBe(true);
    const b = client();
    expect((await b.result('session.attach', { sessionId, afterSeq: 0 })).busy).toBe(true);
    expect(hub.live().find((c) => c.sessionId === sessionId)?.busy).toBe(true);
    release();
    expect((await compacting).ok).toBe(true);
    expect((await a.result('session.snapshot', { sessionId })).busy).toBe(false);
    expect(hub.live().find((c) => c.sessionId === sessionId)?.busy).toBe(false);
  });

  it('Stop ends a /compact whose summary stalled, and leaves the conversation as it was', async () => {
    const { a, sessionId } = await longTurns();
    const before = store.loadSession(sessionId)!.messages;
    fake.responder = (r) => (isCompaction(r) ? { hang: true } : undefined);
    const compacting = a.call('command.invoke', { sessionId, line: '/compact' });
    await waitFor(() => fake.requests.some(isCompaction), 'the summary request');
    expect(await a.result('turn.interrupt', { sessionId })).toEqual({ interrupted: true });
    expect((await compacting).ok).toBe(true);
    expect(a.texts().at(-1)).toBe('Stopped the summary, so the conversation is unchanged.');
    expect((await a.result('session.snapshot', { sessionId })).busy).toBe(false);
    const saved = store.loadSession(sessionId)!;
    expect(saved.summary ?? '').toBe('');
    expect(saved.messages).toEqual(before);
    // The conversation is free again: the next message runs.
    fake.responder = undefined;
    fake.script = [{ content: 'four' }];
    await a.result('turn.submit', { sessionId, text: 'fourth' });
    await waitFor(() => a.texts().includes('four'), 'the next turn');
  });

  it('Stop on a /compact keeps a queued message waiting, as Stop on a turn does', async () => {
    const { a, sessionId } = await longTurns();
    fake.responder = (r) => (isCompaction(r) ? { hang: true } : undefined);
    const compacting = a.call('command.invoke', { sessionId, line: '/compact' });
    await waitFor(() => fake.requests.some(isCompaction), 'the summary request');
    expect(await a.result('turn.submit', { sessionId, text: 'fourth, queued', queue: true })).toEqual({ queued: true });
    const asked = fake.requests.length;
    await a.result('turn.interrupt', { sessionId });
    expect((await compacting).ok).toBe(true);
    await new Promise((r) => setTimeout(r, 60));
    expect(fake.requests).toHaveLength(asked);
    expect(a.events().filter((f) => f.controller?.kind === 'turn.started')).toHaveLength(3);
    const queues = a.events().flatMap((f) => (f.controller?.kind === 'queue.updated' ? [f.controller.items] : []));
    expect(queues.at(-1)).toEqual(['fourth, queued']);
    // The owner sends it when they choose, by its place and words; a name nothing has starts nothing.
    const gone = { sessionId, index: 0, text: 'something else' };
    expect(await a.result('queue.send', gone)).toEqual({ turnId: null });
    const sent = await a.result('queue.send', { sessionId, index: 0, text: 'fourth, queued' });
    expect(sent.turnId).toEqual(expect.any(String));
    // Pressed again it is in the queue no more: nothing else starts, and nothing goes into its own turn.
    expect(await a.result('queue.send', { sessionId, index: 0, text: 'fourth, queued' })).toEqual({ turnId: null });
    await waitFor(
      () => a.events().some((f) => f.controller?.kind === 'turn.ended' && f.turnId === sent.turnId),
      'the queued message to run',
    );
    expect(JSON.stringify(fake.requests.at(-1)?.messages.at(-1))).toContain('fourth, queued');
    expect(a.events().filter((f) => f.controller?.kind === 'turn.started')).toHaveLength(4);
  });

  // No turn runs, so "Stop the turn first" would point at nothing: the refusal names what is running.
  it('a command typed while /compact runs is told that quail is summarizing, not to stop a turn', async () => {
    const { a, sessionId } = await longTurns();
    fake.responder = (r) => (isCompaction(r) ? { hang: true } : undefined);
    const compacting = a.call('command.invoke', { sessionId, line: '/compact' });
    await waitFor(() => fake.requests.some(isCompaction), 'the summary request');
    const refusal = async (line: string) => {
      const reply = await a.call('command.invoke', { sessionId, line });
      return reply.ok ? undefined : reply.error;
    };
    expect(await refusal('/compact')).toEqual({
      code: 'busy',
      message: 'quail is already summarizing this conversation. Wait for it to finish, or press Stop.',
    });
    expect(await refusal('/clear')).toEqual({
      code: 'busy',
      message: '/clear has to wait until quail has summarized this conversation. Wait for it to finish, or press Stop.',
    });
    await a.result('turn.interrupt', { sessionId });
    expect((await compacting).ok).toBe(true);
  });

  // The context panel's button in two windows, or one double-click: the second comes before the first has begun.
  it('two /compact at one moment make one summary, and the second is told that one is being made', async () => {
    const { a, sessionId, generation } = await longTurns();
    const b = client();
    await b.result('session.attach', { sessionId, afterSeq: a.events().at(-1)?.seq ?? 0, generation });
    fake.responder = (r) => (isCompaction(r) ? { content: facts } : undefined);
    const replies = await Promise.all([a, b].map((c) => c.call('command.invoke', { sessionId, line: '/compact' })));
    expect(replies.map((r) => (r.ok ? 'ran' : r.error.message))).toEqual([
      'ran',
      'quail is already summarizing this conversation. Wait for it to finish, or press Stop.',
    ]);
    expect(fake.requests.filter(isCompaction)).toHaveLength(1);
    expect(a.texts().filter((t) => t === 'Conversation summarized')).toHaveLength(1);
  });

  it('session.context says beforehand whether /compact has anything to do', async () => {
    const { a, sessionId } = await longTurns();
    const nothing = async () => (await a.result('session.context', { sessionId })).nothingToCompact;
    expect(await nothing()).toBeUndefined();
    fake.responder = (r) => (isCompaction(r) ? { content: facts } : undefined);
    await a.result('command.invoke', { sessionId, line: '/compact' });
    expect(a.texts().at(-1)).toBe('Conversation summarized');
    expect(await nothing()).toBe(true);
    await a.result('command.invoke', { sessionId, line: '/compact' });
    expect(a.texts().at(-1)).toBe('Nothing to compact yet');
  });

  it('a command typed while a turn runs is told to stop the turn first', async () => {
    const { a, sessionId } = await threeTurns();
    const { until, release } = held();
    fake.script = [{ content: 'slow answer', until }];
    await a.result('turn.submit', { sessionId, text: 'fourth' });
    const reply = await a.call('command.invoke', { sessionId, line: '/compact' });
    expect(reply.ok ? undefined : reply.error).toEqual({
      code: 'busy',
      message: '/compact has to wait until quail is done. Stop the turn first.',
    });
    release();
    await waitFor(() => a.texts().includes('slow answer'), 'the turn to end');
  });

  it('closing the conversation stops a /compact that is waiting for its summary', async () => {
    const { a, sessionId } = await longTurns();
    const before = store.loadSession(sessionId)!.messages;
    fake.responder = (r) => (isCompaction(r) ? { hang: true } : undefined);
    const compacting = a.call('command.invoke', { sessionId, line: '/compact' });
    await waitFor(() => fake.requests.some(isCompaction), 'the summary request');
    expect(await a.result('session.close', { sessionId })).toEqual({ closed: true });
    // The summary request was given up, not left to run until the watchdog.
    await waitFor(() => fake.aborted > 0, 'the summary request to be given up');
    expect((await compacting).ok).toBe(true);
    expect(store.loadSession(sessionId)!.messages).toEqual(before);
  });

  // The close waits for the /compact to end: a page is told nothing more about the conversation once it is closed.
  it('closing the conversation during a /compact sends nothing about it after session.closed', async () => {
    const { a, sessionId } = await longTurns();
    fake.responder = (r) => (isCompaction(r) ? { hang: true } : undefined);
    const compacting = a.call('command.invoke', { sessionId, line: '/compact' });
    await waitFor(() => fake.requests.some(isCompaction), 'the summary request');
    expect(await a.result('session.close', { sessionId })).toEqual({ closed: true });
    expect((await compacting).ok).toBe(true); // the command has ended, and said all it had to
    expect(a.events().at(-1)?.controller?.kind).toBe('session.closed');
  });

  it('two clients revising at once: one goes ahead, the other is told the conversation changed', async () => {
    const { a, sessionId, generation } = await threeTurns();
    const b = client();
    await b.result('session.attach', { sessionId, afterSeq: a.events().at(-1)?.seq ?? 0, generation });
    const [first, second] = await Promise.all([
      a.call('session.revise', { sessionId, action: 'delete', turn: 2 }),
      b.call('session.revise', { sessionId, action: 'delete', turn: 3 }),
    ]);
    expect(first.ok && first.result).toEqual({ action: 'delete', turn: 2, later: 1 });
    expect(second.ok).toBe(false);
    if (!second.ok) {
      expect(second.error).toEqual({
        code: 'stale',
        message: 'The conversation changed while quail was getting ready, so nothing was changed. Try again.',
      });
    }
    expect(a.userBlocks()).toEqual([[1, 'first']]);
    expect(b.texts()).toEqual(a.texts());
    expect(savedTexts(sessionId)).toEqual(['first']);
    expect(fake.requests).toHaveLength(3);
  });

  it('an edit holds the conversation until it is sent: a delete from another client at the same time is refused', async () => {
    const { a, sessionId, generation } = await threeTurns();
    const b = client();
    await b.result('session.attach', { sessionId, afterSeq: a.events().at(-1)?.seq ?? 0, generation });
    fake.script = [{ content: 'three, again' }];
    const [edited, deleted] = await Promise.all([
      a.call('session.revise', { sessionId, action: 'edit', turn: 3, text: 'third, changed' }),
      b.call('session.revise', { sessionId, action: 'delete', turn: 2 }),
    ]);
    expect(edited.ok).toBe(true);
    expect(deleted).toMatchObject({ ok: false, error: { code: 'busy' } });
    await waitFor(() => a.texts().includes('three, again'), 'the new answer');
    expect(savedTexts(sessionId)).toEqual(['first', 'second', 'third, changed']);
  });

  it('an edit a UserPromptSubmit hook blocks is refused before the cut, and the hook runs once for one that goes ahead', async () => {
    const seen = join(root, 'prompts.log');
    await hubWith({
      hooks: [
        {
          event: 'UserPromptSubmit',
          command: `tee -a ${JSON.stringify(seen)} | grep -q BLOCKME && { echo "not that one" >&2; exit 2; }; echo >> ${JSON.stringify(seen)}`,
        },
      ],
    });
    const { a, sessionId } = await threeTurns();
    const reply = await a.call('session.revise', { sessionId, action: 'edit', turn: 1, text: 'BLOCKME instead' });
    expect(reply.ok).toBe(false);
    if (!reply.ok) {
      expect(reply.error).toEqual({
        code: 'unavailable',
        message: 'A UserPromptSubmit hook blocked this message: not that one',
      });
    }
    expect(a.userBlocks()).toHaveLength(3);
    expect(savedTexts(sessionId)).toEqual(['first', 'second', 'third']);
    expect(a.events().some((f) => f.controller?.kind === 'transcript.reset')).toBe(false);

    const asked = () =>
      readFileSync(seen, 'utf8')
        .split('\n')
        .filter((line) => line.includes('third, reworded'));
    fake.script = [{ content: 'three, again' }];
    await a.result('session.revise', { sessionId, action: 'edit', turn: 3, text: 'third, reworded' });
    await waitFor(() => a.texts().includes('three, again'), 'the new answer');
    expect(asked()).toHaveLength(1);
    expect(savedTexts(sessionId)).toEqual(['first', 'second', 'third, reworded']);
  });
});

describe('a message sent again that waits for the model’s server', () => {
  const IMAGE = 'iVBORw0KGgo=';
  const STOPPED = 'Stopped before it was sent, so the conversation is as it was.';
  let server: ReturnType<typeof held>;
  beforeEach(() => {
    fake.capabilities = ['completion', 'tools', 'vision'];
    server = held();
    // Only the test ends the question: its own time limit never runs out.
    vi.spyOn(AbortSignal, 'timeout').mockReturnValue(new AbortController().signal);
  });
  afterEach(() => {
    server.release();
    vi.restoreAllMocks();
  });

  /** A conversation whose last message came with an image, and a server that says no more about images from now on. */
  async function imageTurn(mode: 'chat' | 'code' = 'chat', cwd = projectDir()) {
    const a = client();
    const sessionId = (await a.result('session.open', { cwd, mode })).sessionId as string;
    if (mode === 'code') await a.result('session.setAuto', { sessionId, auto: true });
    await a.result('turn.submit', { sessionId, text: 'what is this?', images: [IMAGE] });
    await waitFor(() => a.ended() === 1, 'the turn with the image to end');
    fake.showing = server.until;
    return { a, sessionId };
  }
  const isBusy = async (a: ReturnType<typeof client>, sessionId: string) =>
    (await a.result('session.snapshot', { sessionId })).busy;
  /** What the status frames told a page since `from`: whether quail is working. */
  const told = (a: ReturnType<typeof client>, from: number) =>
    a.events().flatMap((f) => {
      const c = f.seq > from && f.controller?.kind === 'status.changed' ? f.controller : undefined;
      return c?.busy === undefined ? [] : [c.busy];
    });

  it.each([
    ['an edit', 'session.revise', { action: 'edit', turn: 1, text: 'and what is this?' }],
    ['a retry', 'session.revise', { action: 'retry' }],
  ])('Stop ends the wait of %s, and the conversation is as it was', async (_what, method, params) => {
    fake.script = [{ content: 'A cat.' }];
    const { a, sessionId } = await imageTurn();
    const before = store.loadSession(sessionId)!.messages;
    const from = a.events().at(-1)!.seq;
    const revised = a.call(method, { sessionId, ...params });
    await waitFor(() => told(a, from).at(-1) === true, 'the page to hear that quail is working');
    expect(await isBusy(a, sessionId)).toBe(true);
    // The page's Stop: no turn runs, so it is for none.
    expect(await a.result('turn.interrupt', { sessionId, turnId: null })).toEqual({ interrupted: true });
    expect(await revised).toMatchObject({ ok: false, error: { code: 'unavailable', message: STOPPED } });
    expect(told(a, from)).toEqual([true, false]);
    expect(await isBusy(a, sessionId)).toBe(false);
    expect(a.userBlocks()).toEqual([[1, 'what is this?']]);
    expect(a.events().some((f) => f.controller?.kind === 'transcript.reset')).toBe(false);
    expect(store.loadSession(sessionId)!.messages).toEqual(before);
    expect(fake.requests).toHaveLength(1);
  });

  it('Stop ends the wait of a /retry typed in the composer, and the files are as the turn left them', async () => {
    await hubWith({ checkpoints: true });
    const cwd = projectDir();
    fake.script = [
      { tool_calls: [{ function: { name: 'write_file', arguments: { path: 'cat.txt', content: 'cat' } } }] },
      { content: 'A cat.' },
    ];
    const { a, sessionId } = await imageTurn('code', cwd);
    const retried = a.call('command.invoke', { sessionId, line: '/retry' });
    await waitFor(() => told(a, 0).at(-1) === true, 'the page to hear that quail is working');
    await a.result('turn.interrupt', { sessionId, turnId: null });
    expect((await retried).ok).toBe(true);
    expect(a.texts().at(-1)).toBe(STOPPED);
    expect(a.userBlocks()).toEqual([[1, 'what is this?']]);
    expect(readFileSync(join(cwd, 'cat.txt'), 'utf8')).toBe('cat');
    expect(savedTexts(sessionId)).toEqual(['what is this?']);
  });

  it('what is sent meanwhile waits behind it, and /clear is refused', async () => {
    fake.script = [{ content: 'A cat.' }, { content: 'Still a cat.' }, { content: 'Grey.' }];
    const { a, sessionId } = await imageTurn();
    const revised = a.call('session.revise', { sessionId, action: 'retry' });
    await waitFor(() => told(a, 0).at(-1) === true, 'the page to hear that quail is working');
    const next = { sessionId, text: 'what colour is it?', queue: true };
    expect(await a.result('turn.submit', next)).toEqual({ queued: true });
    expect(await a.call('command.invoke', { sessionId, line: '/clear' })).toMatchObject({
      ok: false,
      error: { code: 'busy', message: expect.stringContaining('until quail has got a message ready') },
    });
    server.release();
    expect(await revised).toMatchObject({ ok: true, result: { action: 'retry', turn: 1 } });
    await waitFor(() => a.texts().includes('Grey.'), 'the message that waited to be answered');
    expect(a.userBlocks()).toEqual([
      [1, 'what is this?'],
      [2, 'what colour is it?'],
    ]);
  });

  it('what is sent meanwhile goes once the message is refused, and after Stop it waits for the owner', async () => {
    fake.script = [{ content: 'A cat.' }, { content: 'Grey.' }];
    const { a, sessionId } = await imageTurn();
    const retryWhileSending = async (text: string) => {
      const from = a.events().at(-1)!.seq;
      const retried = a.call('session.revise', { sessionId, action: 'retry' });
      await waitFor(() => told(a, from).at(-1) === true, 'the page to hear that quail is working');
      expect(await a.result('turn.submit', { sessionId, text, queue: true })).toEqual({ queued: true });
      return { retried };
    };
    const stopped = await retryWhileSending('what colour is it?');
    await a.result('turn.interrupt', { sessionId, turnId: null });
    expect((await stopped.retried).ok).toBe(false);
    expect(await a.result('queue.recall', { sessionId })).toMatchObject({ text: 'what colour is it?' });

    // The server's answer is that the model sees no images, so the retry can't go.
    const refused = await retryWhileSending('how old is it?');
    fake.capabilities = ['completion', 'tools'];
    server.release();
    expect((await refused.retried).ok).toBe(false);
    await waitFor(() => a.texts().includes('Grey.'), 'the message that waited to be answered');
    expect(a.userBlocks().map(([, text]) => text)).toEqual(['what is this?', 'how old is it?']);
  });

  it('what is sent meanwhile goes too when the retry is refused for its files after all', async () => {
    await hubWith({ checkpoints: true });
    const cwd = projectDir();
    fake.script = [
      { tool_calls: [{ function: { name: 'write_file', arguments: { path: 'cat.txt', content: 'cat' } } }] },
      { content: 'A cat.' },
      { content: 'Grey.' },
    ];
    const { a, sessionId } = await imageTurn('code', cwd);
    writeFileSync(join(cwd, 'cat.txt'), 'my own cat');
    const from = a.events().at(-1)!.seq;
    const retried = a.call('session.revise', { sessionId, action: 'retry' });
    await waitFor(() => told(a, from).at(-1) === true, 'the page to hear that quail is working');
    await a.result('turn.submit', { sessionId, text: 'what colour is it?', queue: true });
    server.release();
    expect(await retried).toMatchObject({ ok: false, error: { message: expect.stringContaining('cat.txt') } });
    await waitFor(() => a.texts().includes('Grey.'), 'the message that waited to be answered');
    expect(readFileSync(join(cwd, 'cat.txt'), 'utf8')).toBe('my own cat');
  });

  it('Stop ends the hooks an edit waits for', async () => {
    const started = join(root, 'hook-started');
    const command = `grep -q reworded || exit 0; touch ${JSON.stringify(started)}; sleep 20`;
    await hubWith({ hooks: [{ event: 'UserPromptSubmit', command }] });
    const { a, sessionId } = await threeTurns();
    const revised = a.call('session.revise', { sessionId, action: 'edit', turn: 3, text: 'third, reworded' });
    await waitFor(() => existsSync(started), 'the hook to run');
    expect(await a.result('turn.interrupt', { sessionId, turnId: null })).toEqual({ interrupted: true });
    expect(await revised).toMatchObject({ ok: false, error: { message: STOPPED } });
    expect(savedTexts(sessionId)).toEqual(['first', 'second', 'third']);
  });

  it('closing the conversation ends the wait, and nothing is sent', async () => {
    fake.script = [{ content: 'A cat.' }];
    const { a, sessionId } = await imageTurn();
    const revised = a.call('session.revise', { sessionId, action: 'retry' });
    await waitFor(() => told(a, 0).at(-1) === true, 'the page to hear that quail is working');
    await a.result('session.close', { sessionId });
    expect((await revised).ok).toBe(false);
    expect(savedTexts(sessionId)).toEqual(['what is this?']);
    expect(fake.requests).toHaveLength(1);
  });

  it('a message without an image is sent again at once, though the conversation holds one', async () => {
    fake.script = [{ content: 'A cat.' }, { content: 'Grey.' }, { content: 'Still grey.' }, { content: 'Two.' }];
    const { a, sessionId } = await imageTurn();
    // The mocked limit is five seconds, and the answer is on the page long before.
    const answered = async (text: string) => {
      await vi.waitFor(() => expect(a.texts()).toContain(text), 3000);
      await vi.waitFor(async () => expect(await isBusy(a, sessionId)).toBe(false), 3000);
    };
    await a.result('turn.submit', { sessionId, text: 'what colour is it?' });
    await answered('Grey.');
    await a.result('session.revise', { sessionId, action: 'retry' });
    await answered('Still grey.');
    await a.result('session.revise', { sessionId, action: 'edit', turn: 2, text: 'how old is it?' });
    await answered('Two.');
  });
});

describe('a turn that wrote files, in the hub', () => {
  const write = (name: string) => ({
    tool_calls: [{ function: { name: 'write_file', arguments: { path: `${name}.txt`, content: name } } }],
  });

  /** Code mode with checkpoints on and auto mode: two turns, each writing one file. */
  async function twoWritingTurns() {
    await hubWith({ checkpoints: true });
    const cwd = projectDir();
    writeFileSync(join(cwd, 'a.txt'), 'v1\n');
    const a = client();
    const sessionId = (await a.result('session.open', { cwd, mode: 'code' })).sessionId as string;
    await a.result('session.setAuto', { sessionId, auto: true });
    fake.script = [write('one'), { content: '1' }, write('two'), { content: '2' }];
    for (const [k, text] of ['first', 'second'].entries()) {
      await a.result('turn.submit', { sessionId, text });
      await waitFor(() => a.ended() === k + 1, `turn ${k + 1} to end`);
    }
    expect(existsSync(join(cwd, 'two.txt'))).toBe(true);
    return { a, sessionId, cwd };
  }

  it('retry puts the turn’s own file back and runs it again: quail’s writes are not taken for someone else’s', async () => {
    const { a, sessionId, cwd } = await twoWritingTurns();
    fake.script = [{ content: 'again' }];
    expect(await a.result('session.revise', { sessionId, action: 'retry' })).toEqual({
      action: 'retry',
      turn: 2,
      later: 0,
    });
    await waitFor(() => a.texts().includes('again'), 'the retried answer');
    expect(a.texts()).toContain('Retrying — restored 1 file first.');
    expect(existsSync(join(cwd, 'two.txt'))).toBe(false);
    expect(existsSync(join(cwd, 'one.txt'))).toBe(true);
  });

  describe('while a retry puts the files back', () => {
    afterEach(() => void vi.restoreAllMocks());

    /**
     * A second client, and a retry that has `compared` the files with the checkpoint or has them `back`. It goes on
     * from there with `goOn`.
     */
    async function retrying(at: 'compared' | 'back') {
      const { a, sessionId, cwd } = await twoWritingTurns();
      const b = client();
      await b.result('session.attach', { sessionId, afterSeq: 0 });
      const { until, release } = held();
      onTestFinished(release);
      let reached = 0;
      const pause = async <T>(done: Promise<T>) => {
        const result = await done;
        reached += 1;
        await until;
        return result;
      };
      const { planRestore, restore } = Checkpoints.prototype;
      if (at === 'compared')
        vi.spyOn(Checkpoints.prototype, 'planRestore').mockImplementation(function (this: Checkpoints, ...args) {
          return pause(planRestore.apply(this, args));
        });
      else
        vi.spyOn(Checkpoints.prototype, 'restore').mockImplementation(function (this: Checkpoints, ...args) {
          return pause(restore.apply(this, args));
        });
      const asked = fake.requests.length;
      fake.script = [{ content: 'again' }, { content: 'and more' }];
      const retried = a.call('session.revise', { sessionId, action: 'retry' });
      await waitFor(() => reached === 1, `the retry to have the files ${at}`);
      const goOn = () => {
        release();
        return retried;
      };
      return { a, b, sessionId, goOn, wrote: join(cwd, 'two.txt'), requests: () => fake.requests.length - asked };
    }
    const outcomes = (a: ReturnType<typeof client>) =>
      a.events().flatMap((f) => (f.controller?.kind === 'turn.ended' ? [f.controller.outcome] : []));

    it.each(['compared', 'back'] as const)('a message sent with the files %s waits behind it', async (at) => {
      const { a, b, sessionId, goOn, wrote } = await retrying(at);
      expect(await b.result('turn.submit', { sessionId, text: 'third', queue: true })).toEqual({ queued: true });
      expect((await goOn()).ok).toBe(true);
      await waitFor(() => a.texts().includes('and more'), 'the message that waited to be answered');
      expect(savedTexts(sessionId)).toEqual(['first', 'second', 'third']);
      expect(existsSync(wrote)).toBe(false);
    });

    it('Stop before the files are touched leaves them and the conversation as they were', async () => {
      const { a, b, sessionId, goOn, wrote, requests } = await retrying('compared');
      expect((await b.result('session.snapshot', { sessionId })).busy).toBe(true);
      expect(await b.result('turn.interrupt', { sessionId, turnId: null })).toEqual({ interrupted: true });
      expect(await goOn()).toMatchObject({ ok: false, error: { message: expect.stringContaining('as it was') } });
      expect(readFileSync(wrote, 'utf8')).toBe('two');
      expect(a.userBlocks()).toHaveLength(2);
      expect(a.texts().at(-1)).toBe('2');
      expect(requests()).toBe(0);
    });

    it('Stop once the files are back stops the message as it starts, so files and conversation still fit', async () => {
      const { a, b, sessionId, goOn, wrote, requests } = await retrying('back');
      expect(await b.result('turn.interrupt', { sessionId, turnId: null })).toEqual({ interrupted: true });
      expect((await goOn()).ok).toBe(true);
      await waitFor(() => outcomes(a).at(-1) === 'interrupted', 'the message to be stopped');
      expect(existsSync(wrote)).toBe(false);
      expect(savedTexts(sessionId)).toEqual(['first', 'second']);
      expect(a.texts()).not.toContain('2');
      expect(requests()).toBe(0);
    });

    it('closing the conversation waits for the retry, and the model is asked nothing', async () => {
      const { a, b, sessionId, goOn, requests } = await retrying('back');
      const closed = b.result('session.close', { sessionId });
      await goOn();
      await closed;
      expect(a.events().at(-1)?.controller?.kind).toBe('session.closed');
      expect(savedTexts(sessionId)).toEqual(['first', 'second']);
      expect(requests()).toBe(0);
    });

    it('a delete of the conversation and a second Retry are refused', async () => {
      const { a, b, sessionId, goOn, requests } = await retrying('back');
      expect(await b.call('sessions.delete', { sessionIds: [sessionId] })).toMatchObject({ ok: false });
      expect(await b.call('session.revise', { sessionId, action: 'retry' })).toMatchObject({
        ok: false,
        error: { code: 'busy' },
      });
      expect((await goOn()).ok).toBe(true);
      await waitFor(() => a.texts().includes('again'), 'the retried answer');
      expect(Checkpoints.prototype.restore).toHaveBeenCalledTimes(1);
      expect(requests()).toBe(1);
    });
  });

  it('delete says the files are as the turn left them, and that /rewind puts them back', async () => {
    const { a, sessionId, cwd } = await twoWritingTurns();
    await a.result('session.revise', { sessionId, action: 'delete', turn: 2 });
    expect(a.texts().at(-1)).toBe(
      'Deleted message 2. The files that turn changed are as it left them. /rewind puts them back.',
    );
    expect(existsSync(join(cwd, 'two.txt'))).toBe(true);
  });

  it('/retry typed in the composer does the same as the terminal’s', async () => {
    const { a, sessionId, cwd } = await twoWritingTurns();
    fake.script = [{ content: 'again' }];
    expect((await a.call('command.invoke', { sessionId, line: '/retry' })).ok).toBe(true);
    await waitFor(() => a.texts().includes('again'), 'the retried answer');
    expect(a.texts()).toContain('Retrying — restored 1 file first.');
    expect(existsSync(join(cwd, 'two.txt'))).toBe(false);
  });

  it('/rewind typed in the composer goes back without asking about quail’s own files', async () => {
    const { a, sessionId, cwd } = await twoWritingTurns();
    const invoked = a.call('command.invoke', { sessionId, line: '/rewind' });
    const prompts = () => a.events().flatMap((f) => (f.controller?.kind === 'prompt.requested' ? [f.controller] : []));
    const asked = await waitFor(() => prompts()[0], 'the list of turns');
    const second = asked.items.find((i) => i.label.includes('second'))!;
    await a.result('prompt.answer', { sessionId, promptId: asked.promptId, value: second.value });
    expect((await invoked).ok).toBe(true);
    // One question (which turn), never a second about files changed outside quail.
    expect(prompts()).toHaveLength(1);
    expect(existsSync(join(cwd, 'two.txt'))).toBe(false);
    expect(a.userBlocks()).toEqual([[1, 'first']]);
  });
});

describe('a compacted conversation the hub opens again', () => {
  const writes = (path: string, times = 1) => ({
    tool_calls: [{ function: { name: 'write_file', arguments: { path, content: `${path} `.repeat(times) } } }],
  });
  const isCompaction = (r: { messages: { content: string }[] }) =>
    r.messages.at(-1)!.content.startsWith('[compaction]');
  const facts = JSON.stringify({ task: 'three files', constraints: [], decisions: [], files: [], progress: '' });

  /**
   * #211 as the page meets it: one.txt (long enough that /compact summarises its turn away), two.txt, /compact,
   * three.txt; then the conversation is closed and opened again from its saved copy.
   */
  async function compactedAndReopened() {
    await hubWith({
      checkpoints: true,
      context: { default: 6000 },
      watchdog: { ...DEFAULTS.watchdog, requestSec: 0, maxTokens: 1000 },
      compaction: { trigger: 50, target: 0.3, cooldownSteps: 100 },
    });
    const cwd = projectDir();
    const a = client();
    const sessionId = (await a.result('session.open', { cwd, mode: 'code' })).sessionId as string;
    await a.result('session.setAuto', { sessionId, auto: true });
    fake.script = [writes('one.txt', 400), { content: 'wrote one' }, writes('two.txt'), { content: 'wrote two' }];
    for (const [k, text] of ['write one.txt', 'write two.txt'].entries()) {
      await a.result('turn.submit', { sessionId, text });
      await waitFor(() => a.ended() === k + 1, `turn ${k + 1}`);
    }
    fake.responder = (r) => (isCompaction(r) ? { content: facts } : undefined);
    expect((await a.call('command.invoke', { sessionId, line: '/compact' })).ok).toBe(true);
    expect(a.texts().at(-1)).toBe('Conversation summarized');
    fake.responder = undefined;
    fake.script = [writes('three.txt'), { content: 'wrote three' }];
    await a.result('turn.submit', { sessionId, text: 'write three.txt' });
    await waitFor(() => a.ended() === 3, 'turn 3');
    await a.result('session.close', { sessionId });
    const b = client();
    await b.result('session.open', { cwd, resume: sessionId });
    return { b, sessionId, cwd };
  }

  it('keeps the message numbers it had: the summarised first message is still counted', async () => {
    const { b } = await compactedAndReopened();
    expect(b.userBlocks()).toEqual([
      [2, 'write two.txt'],
      [3, 'write three.txt'],
    ]);
  });

  // The page's Retry right after the reopen: the last turn's checkpoint, not an earlier one's, and not none.
  it('a Retry straight after it compares the files with the last turn’s checkpoint', async () => {
    const { b, sessionId, cwd } = await compactedAndReopened();
    const reply = await b.call('session.revise', { sessionId, action: 'retry' });
    expect(reply.ok).toBe(false);
    if (!reply.ok)
      expect(reply.error.message).toMatch(/^Didn't retry: 1 file may hold changes of yours .*\(three\.txt\)/);
    expect(['one.txt', 'two.txt', 'three.txt'].map((f) => existsSync(join(cwd, f)))).toEqual([true, true, true]);
  });
});
