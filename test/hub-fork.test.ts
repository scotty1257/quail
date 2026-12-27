import { mkdirSync, mkdtempSync, realpathSync, renameSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { type Config, DEFAULTS } from '../src/config';
import { SessionHost } from '../src/engine/host';
import { SessionHub } from '../src/engine/hub';
import { decodeFrame, type Frame } from '../src/engine/protocol/frames';
import type { Frame as ReplayFrame } from '../src/interaction/blocks';
import { replay } from '../src/interaction/reduce';
import * as store from '../src/store/db';
import { FakeOllama, held } from './fake-ollama';

/**
 * /fork on a page, typed or by an answer's Fork button (both send command.invoke): the copy opens beside the original,
 * for the client that asked alone. Whoever else follows the original hears nothing of it.
 */

type EventFrame = Extract<Frame, { kind: 'event' }>;
const fake = new FakeOllama();
let hub: SessionHub;
let root = '';
let n = 0;
beforeAll(() => fake.start());
afterAll(() => fake.close());

function testConfig(): Config {
  const models = Object.fromEntries(Object.keys(DEFAULTS.models).map((k) => [k, 'small'])) as Config['models'];
  return {
    ...structuredClone(DEFAULTS),
    host: fake.host,
    grounding: 'off',
    checkpoints: false,
    checks: { ...DEFAULTS.checks, auto: 'off', lspDiagnostics: false },
    models,
    memory: { capture: 'off', remote: '' },
  };
}
beforeEach(() => {
  const data = mkdtempSync(join(tmpdir(), 'quail-hub-fork-'));
  vi.stubEnv('QUAIL_DATA_DIR', data);
  vi.stubEnv('QUAIL_DB', join(data, 't.db'));
  store.closeDb();
  fake.reset();
  root = realpathSync(mkdtempSync(join(tmpdir(), 'quail-hub-fork-root-')));
  hub = new SessionHub({ config: testConfig(), roots: [root] });
});
afterEach(() => hub.closeAll());

function client() {
  const frames: Frame[] = [];
  const conn = hub.attach({ send: (f) => frames.push(f) });
  const events = () => frames.filter((f): f is EventFrame => f.kind === 'event');
  async function call(method: string, params: Record<string, unknown>) {
    const requestId = `r${++n}`;
    await conn.handle({ kind: 'request', requestId, method, params } as never);
    const reply = frames.find((f) => f.kind === 'reply' && f.requestId === requestId);
    if (reply?.kind !== 'reply') throw new Error(`no reply for ${method}`);
    return reply;
  }
  async function result(method: string, params: Record<string, unknown>) {
    const reply = await call(method, params);
    if (!reply.ok) throw new Error(`${method}: ${reply.error.code} ${reply.error.message}`);
    return reply.result as Record<string, unknown>;
  }
  const effects = () =>
    events().flatMap((f) => (f.controller?.kind === 'client.effect' ? [f.controller] : [])) as {
      effect: string;
      surface?: string;
      arg?: string;
    }[];
  /** What the page draws of one conversation, from every frame this client holds of it. */
  const drawn = (sessionId: string) =>
    replay(
      events()
        .filter((f) => f.sessionId === sessionId)
        .map((f) => ({ seq: f.seq, ...(f.event ? { event: f.event } : { controller: f.controller }) }) as ReplayFrame),
    ).blocks.flatMap((b) => (b.kind === 'user' || b.kind === 'assistant' || b.kind === 'notice' ? [b.text] : []));
  const ended = (sessionId: string) =>
    events().filter((f) => f.sessionId === sessionId && f.controller?.kind === 'turn.ended').length;
  async function turn(sessionId: string, text: string) {
    const before = ended(sessionId);
    await result('turn.submit', { sessionId, text });
    await waitFor(() => (ended(sessionId) > before ? true : undefined), `the turn “${text}” to end`);
  }
  /** Runs `/fork …` and returns the id of the copy the page was told to open. */
  async function fork(sessionId: string, line = '/fork') {
    await result('command.invoke', { sessionId, line });
    const { arg } = effects().at(-1) ?? {};
    if (!arg) throw new Error(`no copy was opened: ${drawn(sessionId).at(-1)}`);
    return arg;
  }
  return { frames, conn, events, call, result, effects, drawn, turn, fork };
}
async function waitFor<T>(pick: () => T | undefined, what: string): Promise<T> {
  const deadline = Date.now() + 8000;
  for (;;) {
    const found = pick();
    if (found !== undefined) return found;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 5));
  }
}
function project() {
  const dir = join(root, `p${++n}`);
  mkdirSync(dir);
  return dir;
}
const row = (id: string) => JSON.stringify(store.getDb().prepare('SELECT * FROM sessions WHERE id = ?').get(id));
const rows = () => store.listSessions(undefined, 50);

/** A chat of two finished turns, open on `a`. */
async function twoTurns() {
  const a = client();
  const cwd = project();
  const sessionId = (await a.result('session.open', { cwd, mode: 'chat' })).sessionId as string;
  fake.script = [{ content: 'one' }, { content: 'two' }];
  await a.turn(sessionId, 'first');
  await a.turn(sessionId, 'second');
  return { a, sessionId, cwd };
}

describe('/fork on a page', () => {
  it('opens the copy for the client that asked, and leaves the original and who else follows it alone', async () => {
    const { a, sessionId } = await twoTurns();
    const b = client();
    await b.result('session.attach', { sessionId, afterSeq: 0 });
    const [seenByA, seenByB, before] = [a.events().length, b.events().length, row(sessionId)];

    const copy = await a.fork(sessionId);
    expect(copy).not.toBe(sessionId);
    expect(a.effects()).toEqual([expect.objectContaining({ effect: 'open', surface: 'conversation', arg: copy })]);
    // Nothing else is said in the original, to anyone.
    expect(a.events()).toHaveLength(seenByA + 1);
    expect(b.events()).toHaveLength(seenByB);
    expect(row(sessionId)).toBe(before);
    for (const f of a.frames) expect(decodeFrame(JSON.stringify(f)).ok, JSON.stringify(f)).toBe(true);

    await a.result('session.attach', { sessionId: copy, afterSeq: 0 });
    expect(a.drawn(copy)).toEqual([
      'first',
      'one',
      'second',
      'two',
      'This is a copy of “first”. The original is as it was, on the Conversations page.',
    ]);
    expect(rows().map((r) => r.title)).toEqual(expect.arrayContaining(['first', 'first (fork)']));
  });

  it('/fork 1 copies up to the first answer, and both go on by themselves', async () => {
    const { a, sessionId } = await twoTurns();
    const copy = await a.fork(sessionId, '/fork 1');
    await a.result('session.attach', { sessionId: copy, afterSeq: 0 });
    fake.script = [{ content: 'another way' }, { content: 'three' }];
    await a.turn(copy, 'second, differently');
    await a.turn(sessionId, 'third');
    const saved = (id: string) =>
      (store.loadSessionById(id)?.messages ?? []).filter((m) => m.role === 'assistant').map((m) => m.content);
    expect(saved(copy)).toEqual(['one', 'another way']);
    expect(saved(sessionId)).toEqual(['one', 'two', 'three']);
    expect(rows()).toHaveLength(2);
  });

  it('tells every page that there is a conversation more', async () => {
    const { a, sessionId } = await twoTurns();
    const elsewhere = client();
    await elsewhere.result('hello', { protocol: { major: 1, minor: 0 } }).catch(() => {});
    await a.fork(sessionId);
    expect(elsewhere.frames.filter((f) => f.kind === 'saved')).toEqual([{ kind: 'saved', deleted: [] }]);
  });

  it('the copy goes on as the original was set: auto, thinking and its own prompt cache', async () => {
    const a = client();
    const sessionId = (await a.result('session.open', { cwd: project(), mode: 'code' })).sessionId as string;
    fake.script = [{ content: 'one' }, { content: 'two' }];
    await a.turn(sessionId, 'first');
    const original = fake.requests.at(-1) as unknown as { messages: unknown[]; tools: unknown };
    await a.result('session.setAuto', { sessionId, auto: true });
    const copy = await a.fork(sessionId);
    const snapshot = await a.result('session.attach', { sessionId: copy, afterSeq: 0 });
    expect(snapshot).toMatchObject({ auto: true, mode: 'code', model: 'small', title: 'first (fork)' });
    await a.turn(copy, 'second');
    const sent = fake.requests.at(-1) as unknown as { messages: unknown[]; tools: unknown };
    expect(JSON.stringify(sent.tools)).toBe(JSON.stringify(original.tools));
    expect(JSON.stringify(sent.messages.slice(0, original.messages.length))).toBe(JSON.stringify(original.messages));
  });

  it('waits until quail is done, as /edit does', async () => {
    const { a, sessionId } = await twoTurns();
    const gate = held();
    fake.script = [{ content: 'slow', until: gate.until }];
    await a.result('turn.submit', { sessionId, text: 'third' });
    const reply = await a.call('command.invoke', { sessionId, line: '/fork' });
    expect(reply).toMatchObject({ ok: false, error: { code: 'busy' } });
    expect(a.effects()).toEqual([]);
    expect(rows()).toHaveLength(1);
    gate.release();
  });

  it('a bad number is said in the conversation, and nothing is copied', async () => {
    const { a, sessionId } = await twoTurns();
    await a.result('command.invoke', { sessionId, line: '/fork 99' });
    expect(a.drawn(sessionId)).toContain('There is no message 99. This conversation has messages 1 to 2.');
    expect(a.effects()).toEqual([]);
    expect(rows()).toHaveLength(1);
  });

  it('messages that wait stay with the original', async () => {
    const { a, sessionId } = await twoTurns();
    const gate = held();
    fake.script = [{ content: 'slow', until: gate.until }];
    await a.result('turn.submit', { sessionId, text: 'third' });
    await a.result('turn.submit', { sessionId, text: 'and then', queue: true });
    await a.result('turn.interrupt', { sessionId });
    gate.release();
    await waitFor(() => (hub.live().some((c) => c.busy) ? undefined : true), 'the stopped turn to end');
    const copy = await a.fork(sessionId);
    await a.result('session.attach', { sessionId: copy, afterSeq: 0 });
    const queues = (id: string) =>
      a.events().flatMap((f) => (f.sessionId === id && f.controller?.kind === 'queue.updated' ? [f.controller] : []));
    expect(JSON.stringify(queues(sessionId).at(-1))).toContain('and then');
    expect(queues(copy)).toEqual([]);
    expect(store.loadSessionById(copy)?.queued ?? null).toBeNull();
    expect(store.loadSessionById(sessionId)?.queued).toContain('and then');
  });

  it('one engine serves the copy, however many open it, and it closes when nobody comes', async () => {
    await hub.closeAll();
    hub = new SessionHub({ config: testConfig(), roots: [root], idleCloseMs: 30 });
    const { a, sessionId } = await twoTurns();
    const copy = await a.fork(sessionId);
    const b = client();
    const [one, two] = await Promise.all([
      a.result('session.attach', { sessionId: copy, afterSeq: 0 }),
      b.result('session.attach', { sessionId: copy, afterSeq: 0 }),
    ]);
    expect(one.generation).toBe(two.generation);
    const left = await a.fork(sessionId, '/fork 1');
    await waitFor(() => (hub.live().some((c) => c.sessionId === left) ? undefined : true), 'the copy to close');
    // It is saved, so it can still be opened.
    await a.result('session.attach', { sessionId: left, afterSeq: 0 });
    expect(a.drawn(left).slice(0, 2)).toEqual(['first', 'one']);
  });

  it('says where the copy is when it can’t be opened here, and moves nobody', async () => {
    const { a, sessionId, cwd } = await twoTurns();
    renameSync(cwd, `${cwd}-gone`);
    await a.result('command.invoke', { sessionId, line: '/fork' });
    expect(a.effects()).toEqual([]);
    expect(a.drawn(sessionId).at(-1)).toMatch(
      /^The copy is saved as “first \(fork\)”, but it couldn’t be opened\. This conversation works in .* no longer there\./,
    );
    expect(rows()).toHaveLength(2);
  });
});

describe('/fork over the app’s own pipe', () => {
  it('saves the copy and says so: its one conversation stays the one that is open', async () => {
    const frames: Frame[] = [];
    const host = new SessionHost({ config: testConfig(), send: (f) => frames.push(f) });
    const ask = (method: string, params: Record<string, unknown>) =>
      host.handle({ kind: 'request', requestId: `h${++n}`, method, params } as never);
    await ask('session.open', { cwd: project(), mode: 'chat' });
    const sessionId = host.info()?.sessionId ?? '';
    fake.script = [{ content: 'one' }];
    await ask('turn.submit', { sessionId, text: 'first' });
    await waitFor(() => (host.info()?.busy ? undefined : true), 'the turn to end');
    await ask('command.invoke', { sessionId, line: '/fork' });
    const notices = frames.flatMap((f) => (f.kind === 'event' && f.event?.type === 'notice' ? [f.event.text] : []));
    expect(notices.at(-1)).toBe(
      'The copy is saved as “first (fork)”, but it couldn’t be opened. Open it from the Conversations page.',
    );
    expect(host.info()?.sessionId).toBe(sessionId);
    expect(rows()).toHaveLength(2);
    await host.closeAll();
  });
});
