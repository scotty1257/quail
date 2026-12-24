import { mkdirSync, mkdtempSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Session } from '../src/agent/session';
import { type Config, DEFAULTS, type Mode } from '../src/config';
import { SessionHub } from '../src/engine/hub';
import type { Frame } from '../src/engine/protocol/frames';
import { savedConversation } from '../src/interaction/lifecycle';
import { cutConversation } from '../src/interaction/revise';
import { createSession } from '../src/modes';
import * as store from '../src/store/db';
import { FakeOllama } from './fake-ollama';

/**
 * One saved conversation open in two places at once (#395): the terminal and a page, or two terminals. Each keeps its
 * own copy in memory, so what is saved must never lose a turn the other one added, or bring back a deleted row.
 */

const fake = new FakeOllama();
let hubs: SessionHub[] = [];
let root = '';
let dbFile = '';
let n = 0;
beforeAll(async () => {
  await fake.start();
});
afterAll(() => fake.close());
beforeEach(() => {
  const data = mkdtempSync(join(tmpdir(), 'quail-two-'));
  dbFile = join(data, 't.db');
  vi.stubEnv('QUAIL_DATA_DIR', data);
  vi.stubEnv('QUAIL_CONFIG_DIR', data);
  vi.stubEnv('QUAIL_DB', dbFile);
  store.closeDb();
  fake.reset();
  root = realpathSync(mkdtempSync(join(tmpdir(), 'quail-two-root-')));
});
afterEach(async () => {
  for (const hub of hubs) await hub.closeAll();
  hubs = [];
});

const models = Object.fromEntries(Object.keys(DEFAULTS.models).map((k) => [k, 'small'])) as Config['models'];
const config = (): Config => ({
  ...structuredClone(DEFAULTS),
  host: fake.host,
  local: { ...DEFAULTS.local, start: false },
  grounding: 'off',
  checkpoints: false,
  models: { ...models, embed: '' },
  memory: { capture: 'off', remote: '' },
});

/** What a row holds, whole: two equal readings mean nothing was written. */
const row = (id: string) => store.getDb().prepare('SELECT * FROM sessions WHERE id = ?').get(id);
/** What the owner typed, without the context quail puts before it. */
const typed = (content: string) => content.split('\n').at(-1);
const ownerWords = (messages: readonly { role: string; content: string }[]) =>
  messages.filter((m) => m.role === 'user').map((m) => typed(m.content));
const saved = (id: string) => ownerWords(store.loadSessionById(id)?.messages ?? []);
const rows = () => store.listSessions(undefined, 50);
/** Puts a row's date in the past, so that a save which moves it shows. */
const backdate = (id: string) => store.getDb().prepare('UPDATE sessions SET updated = 1000 WHERE id = ?').run(id);

/** The conversation open in a terminal: read from its saved row, as `quail -r` does. */
function terminal(id?: string, mode: Mode = 'chat', checkpoints = false): Session {
  const row = id === undefined ? undefined : store.loadSessionById(id);
  if (id !== undefined && !row) throw new Error(`no row ${id}`);
  const cwd = row?.cwd ?? join(root, `t${++n}`);
  mkdirSync(cwd, { recursive: true });
  return createSession({ config: { ...config(), checkpoints }, mode, cwd, ...savedConversation(row) });
}
/** One turn in a terminal; returns the notices it showed. `during` runs while the model's answer is awaited. */
async function say(s: Session, text: string, during?: () => unknown): Promise<string[]> {
  const notices: string[] = [];
  let ran = false;
  for await (const e of s.run(text, { signal: new AbortController().signal, approve: async () => 'yes' })) {
    if (e.type === 'notice') notices.push(e.text);
    if (e.type === 'request' && !ran) {
      ran = true;
      await during?.();
    }
  }
  return notices;
}

function newHub(idleCloseMs?: number): SessionHub {
  const hub = new SessionHub({ config: config(), roots: [root], idleCloseMs });
  hubs.push(hub);
  return hub;
}
function client(hub: SessionHub) {
  const frames: Frame[] = [];
  const conn = hub.attach({ send: (f) => frames.push(f) });
  const events = (kind: string) =>
    frames.flatMap((f) => (f.kind === 'event' && f.controller?.kind === kind ? [f.controller] : []));
  const notices = () => frames.flatMap((f) => (f.kind === 'event' && f.event?.type === 'notice' ? [f.event.text] : []));
  /** The owner's messages on the page: those since the transcript last started over. */
  const shown = () => {
    let at = 0;
    frames.forEach((f, i) => {
      if (f.kind === 'event' && f.controller?.kind === 'transcript.reset') at = i;
    });
    return frames
      .slice(at)
      .flatMap((f) => (f.kind === 'event' && f.controller?.kind === 'turn.started' ? [typed(f.controller.input)] : []));
  };
  const seq = () => Math.max(0, ...frames.map((f) => (f.kind === 'event' ? f.seq : 0)));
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
    // biome-ignore lint/suspicious/noExplicitAny: a test reads whatever the method returns
    return reply.result as Record<string, any>;
  }
  /** Resolves when the turn has ended. A replay has turns too, so its end is known by its id. */
  const ended = (turnId: string) =>
    waitFor(() => events('turn.ended').find((c) => c.kind === 'turn.ended' && c.turnId === turnId), `turn ${turnId}`);
  async function turn(sessionId: string, text: string) {
    const { turnId } = await result('turn.submit', { sessionId, text });
    await ended(turnId);
  }
  return { frames, conn, events, notices, shown, call, result, turn, ended, seq };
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
/** A saved chat of one turn, “first”. */
async function chat(): Promise<string> {
  const s = terminal();
  await say(s, 'first');
  return s.id;
}

describe('closing a conversation nothing was said in', () => {
  it('writes nothing, so its date stays', async () => {
    const id = await chat();
    backdate(id);
    const before = row(id);
    terminal(id).save();
    expect(row(id)).toEqual(before);
  });

  it.each(['the idle close', 'the server stopping'])('writes nothing on a page either (%s)', async (how) => {
    const id = await chat();
    backdate(id);
    const before = row(id);
    const hub = newHub(how === 'the idle close' ? 20 : undefined);
    const page = client(hub);
    await page.result('session.open', { cwd: root, resume: id });
    if (how === 'the idle close') page.conn.detach();
    else await hub.closeAll();
    await waitFor(() => (hub.live().length === 0 ? true : undefined), how);
    expect(row(id)).toEqual(before);
  });

  it('saves a model picked or a name given in it, and still leaves its date', async () => {
    const id = await chat();
    backdate(id);
    const s = terminal(id);
    s.model = 'other';
    s.title = 'Renamed';
    s.save();
    expect(store.loadSessionById(id)).toMatchObject({ model: 'other', title: 'Renamed', updated: 1000 });
  });
});

describe('turns added elsewhere', () => {
  it('are kept when an idle page closes', async () => {
    const id = await chat();
    const hub = newHub();
    await client(hub).result('session.open', { cwd: root, resume: id });
    await say(terminal(id), 'from the terminal');
    await hub.closeAll();
    expect(saved(id)).toEqual(['first', 'from the terminal']);
  });

  it('are kept when a terminal that added none quits', async () => {
    const id = await chat();
    const s = terminal(id);
    const page = client(newHub());
    await page.result('session.open', { cwd: root, resume: id });
    await page.turn(id, 'from the page');
    s.save();
    expect(saved(id)).toEqual(['first', 'from the page']);
  });

  it.each(['session.attach', 'session.open'])('are shown when the page opens it again (%s)', async (method) => {
    const id = await chat();
    const hub = newHub();
    const page = client(hub);
    await page.result('session.open', { cwd: root, resume: id });
    await say(terminal(id), 'from the terminal');
    const again = client(hub);
    await again.result(method, method === 'session.open' ? { cwd: root, resume: id } : { sessionId: id, afterSeq: 0 });
    for (const c of [page, again]) expect(c.shown()).toEqual(['first', 'from the terminal']);
    expect(page.notices().at(-1)).toMatch(/went on in another window/);
  });

  it('are read by the model with the next message, after the same bytes as before', async () => {
    const id = await chat();
    const hub = newHub();
    const page = client(hub);
    await page.result('session.open', { cwd: root, resume: id });
    await page.turn(id, 'second');
    const before = fake.requests.at(-1);
    await say(terminal(id), 'from the terminal');
    await page.turn(id, 'third');
    const after = fake.requests.at(-1);
    expect(ownerWords(after?.messages ?? [])).toEqual(['first', 'second', 'from the terminal', 'third']);
    expect(JSON.stringify(after?.tools)).toBe(JSON.stringify(before?.tools));
    expect(JSON.stringify(after?.messages.slice(0, before?.messages.length))).toBe(JSON.stringify(before?.messages));
    expect(page.shown()).toEqual(['first', 'second', 'from the terminal', 'third']);
    expect(saved(id)).toEqual(['first', 'second', 'from the terminal', 'third']);
    expect(rows()).toHaveLength(1);
  });

  it.each([{ action: 'delete', turn: 1 }, { action: 'edit', turn: 1, text: 'new' }, { action: 'retry' }])(
    'are not cut by a change asked of a page that has not shown them ($action)',
    async (ask) => {
      const id = await chat();
      const page = client(newHub());
      await page.result('session.open', { cwd: root, resume: id });
      await say(terminal(id), 'from the terminal');
      const reply = await page.call('session.revise', { sessionId: id, ...ask });
      expect(reply).toMatchObject({
        ok: false,
        error: { message: expect.stringMatching(/another window.*try again/i) },
      });
      expect(saved(id)).toEqual(['first', 'from the terminal']);
      expect(page.shown()).toEqual(['first', 'from the terminal']);
      // Shown now, so the same thing asked again is asked of what is there.
      expect(await page.call('session.revise', { sessionId: id, ...ask })).toMatchObject({ ok: true });
    },
  );
});

describe('both sides adding turns at the same moment', () => {
  it('keeps both: the one that saves second goes on as its own conversation, and says so', async () => {
    const id = await chat();
    const one = terminal(id);
    const other = terminal(id);
    let told: string[] = [];
    const toldOne = await say(one, 'mine', async () => {
      told = await say(other, 'theirs');
    });
    expect(toldOne).toEqual([]);
    expect(told).toEqual([expect.stringMatching(/also went on in another window.*“first \(second copy\)”/)]);
    expect(rows()).toHaveLength(2);
    const copy = other.savedId ?? '';
    expect(store.loadSessionById(copy)?.title).toBe('first (second copy)');
    expect(saved(id)).toEqual(['first', 'mine']);
    expect(saved(copy)).toEqual(['first', 'theirs']);

    // From here on each has its own row, so nothing splits again.
    expect(await say(one, 'mine again')).toEqual([]);
    expect(await say(other, 'theirs again')).toEqual([]);
    expect(rows()).toHaveLength(2);
    expect(saved(id)).toEqual(['first', 'mine', 'mine again']);
    expect(saved(copy)).toEqual(['first', 'theirs', 'theirs again']);
  });

  it('on a page: what waits goes with the second copy, and opening the conversation again shows the other side', async () => {
    const id = await chat();
    const page = client(newHub());
    await page.result('session.open', { cwd: root, resume: id });
    fake.script = [{ hang: true }];
    const asked = fake.requests.length;
    const { turnId } = await page.result('turn.submit', { sessionId: id, text: 'on the page' });
    await waitFor(() => (fake.requests.length > asked ? true : undefined), 'the request');
    await page.result('turn.submit', { sessionId: id, text: 'waiting', queue: true });
    // The terminal reads the page's message, and goes on from it before the page's turn is over.
    fake.script = [];
    await say(terminal(id), 'in the terminal');
    await page.result('turn.interrupt', { sessionId: id });
    await page.ended(turnId);

    const copy = rows().find((r) => r.id !== id);
    expect(copy?.title).toBe('first (second copy)');
    expect(saved(copy?.id ?? '')).toEqual(['first', 'on the page']);
    expect(saved(id)).toEqual(['first', 'on the page', 'in the terminal']);
    expect(page.notices()).toContainEqual(expect.stringMatching(/also went on in another window.*second copy/));
    expect(page.events('status.changed').at(-1)).toMatchObject({ title: 'first (second copy)' });

    expect(store.loadSessionById(copy?.id ?? '')?.queued).toMatch(/waiting/);
    expect(store.loadSessionById(id)?.queued).toBeNull();
    await page.result('queue.recall', { sessionId: id });

    // A dropped line is not a new look: the page stays with what it shows.
    const { generation } = await page.result('session.snapshot', { sessionId: id });
    await page.result('session.attach', { sessionId: id, afterSeq: page.seq(), generation });
    expect(page.shown()).toEqual(['first', 'on the page']);

    const again = client(hubs[0]);
    await again.result('session.attach', { sessionId: id, afterSeq: 0 });
    expect(again.shown()).toEqual(['first', 'on the page', 'in the terminal']);
    expect(again.notices().at(-1)).toMatch(/said here is saved as “first \(second copy\)”/);
    await again.turn(id, 'after');
    expect(saved(id)).toEqual(['first', 'on the page', 'in the terminal', 'after']);
    expect(rows()).toHaveLength(2);
  });
});

describe('a queued message, with two engines on the conversation', () => {
  /** A page whose turn was stopped with these messages waiting behind it, and another engine that opened it since. */
  async function both(...queued: string[]) {
    const id = await chat();
    const hub = newHub();
    const first = client(hub);
    await first.result('session.open', { cwd: root, resume: id });
    fake.script = [{ hang: true }];
    const asked = fake.requests.length;
    const { turnId } = await first.result('turn.submit', { sessionId: id, text: 'long one' });
    await waitFor(() => (fake.requests.length > asked ? true : undefined), 'the request');
    for (const text of queued) await first.result('turn.submit', { sessionId: id, text, queue: true });
    await first.result('turn.interrupt', { sessionId: id });
    await first.ended(turnId);
    const second = client(newHub());
    await second.result('session.open', { cwd: root, resume: id });
    fake.script = [];
    return { id, hub, first, second };
  }
  const queued = (id: string) => store.loadSessionById(id)?.queued ?? null;
  const waiting = (c: ReturnType<typeof client>) => c.events('queue.updated').at(-1);

  it('sent by one is not put back by the other when that closes', async () => {
    const { id, hub, second } = await both('and the hotel');
    const { turnId } = await second.result('queue.send', { sessionId: id, index: 0, text: 'and the hotel' });
    await second.ended(turnId);
    expect(queued(id)).toBeNull();
    await hub.closeAll();
    expect(queued(id)).toBeNull();
    expect(saved(id)).toEqual(['first', 'long one', 'and the hotel']);
  });

  it('sent by one is not sent again by the other, which shows what still waits', async () => {
    const { id, first, second } = await both('and the hotel', 'and the train');
    await second.result('queue.recall', { sessionId: id });
    const { turnId } = await second.result('queue.send', { sessionId: id, index: 0, text: 'and the hotel' });
    await second.ended(turnId);
    const again = await first.result('queue.send', { sessionId: id, index: 0, text: 'and the hotel' });
    expect(again).toEqual({ turnId: null });
    expect(waiting(first)).toEqual({ kind: 'queue.updated', items: [] });
    expect(first.shown()).toEqual(['first', 'long one', 'and the hotel']);
    expect(saved(id)).toEqual(['first', 'long one', 'and the hotel']);
    expect(rows()).toHaveLength(1);
  });
});

describe('a conversation deleted elsewhere', () => {
  it('stays deleted when the page that had it open closes', async () => {
    const id = await chat();
    const hub = newHub();
    await client(hub).result('session.open', { cwd: root, resume: id });
    store.deleteSessions([id]);
    await hub.closeAll();
    expect(rows()).toEqual([]);
  });

  it('stays deleted when a turn is running in it, and says once that nothing here is saved', async () => {
    const id = await chat();
    const s = terminal(id);
    const told = await say(s, 'still here', () => store.deleteSessionsById([id]));
    expect(rows()).toEqual([]);
    expect(told).toEqual([expect.stringMatching(/deleted in another window.*not saved/i)]);
    expect(await say(s, 'and again')).toEqual([]);
    s.save();
    expect(rows()).toEqual([]);
  });

  it('stays deleted when a message is queued in it, or the server stops in the middle of its turn', async () => {
    const id = await chat();
    const hub = newHub();
    const page = client(hub);
    await page.result('session.open', { cwd: root, resume: id });
    fake.script = [{ hang: true }];
    const asked = fake.requests.length;
    await page.result('turn.submit', { sessionId: id, text: 'long one' });
    await waitFor(() => (fake.requests.length > asked ? true : undefined), 'the request');
    store.deleteSessionsById([id]);
    await page.result('turn.submit', { sessionId: id, text: 'next', queue: true });
    await hub.closeAll();
    expect(rows()).toEqual([]);
  });

  it('is not what emptying a conversation of its messages here does: the next one is saved', async () => {
    const id = await chat();
    const s = terminal(id);
    cutConversation(s, 0);
    expect(rows()).toEqual([]);
    expect(await say(s, 'starting over')).toEqual([]);
    expect(saved(id)).toEqual(['starting over']);
  });
});

describe('changes that shorten a conversation on purpose', () => {
  it('are saved over the longer row they came from', async () => {
    const id = await chat();
    const s = terminal(id);
    await say(s, 'second');
    await say(s, 'third');
    const third = s.conversation.view.messages.findLastIndex((m) => m.role === 'user');
    cutConversation(s, third);
    expect(saved(id)).toEqual(['first', 'second']);
    const compacted = s.conversation.apply({
      kind: 'compact',
      basis: s.conversation.view.generation,
      cut: 2,
      pinned: { task: 'Talk', constraints: [], decisions: [], files: [], progress: 'said first' },
      tokensOf: () => 1,
    });
    expect(compacted.ok).toBe(true);
    s.save();
    expect(store.loadSessionById(id)?.compacted).toEqual({ away: 2, turns: 1 });
    expect(rows()).toHaveLength(1);
  });

  it('are taken in by the other side, which has nothing of its own', async () => {
    const id = await chat();
    await say(terminal(id), 'second');
    const page = client(newHub());
    await page.result('session.open', { cwd: root, resume: id });
    cutConversation(terminal(id), 2);
    await page.turn(id, 'after the cut');
    expect(saved(id)).toEqual(['first', 'after the cut']);
    expect(page.shown()).toEqual(['first', 'after the cut']);
    expect(rows()).toHaveLength(1);
  });

  it('/clear on a page moves the conversation, and a terminal that has it goes on saving where it went', async () => {
    const id = await chat();
    const s = terminal(id);
    const page = client(newHub());
    await page.result('session.open', { cwd: root, resume: id });
    await page.result('command.invoke', { sessionId: id, line: '/clear' });
    await page.turn(id, 'a new subject');
    expect(await say(s, 'the old subject')).toEqual([]);
    expect(rows().map((r) => saved(r.id))).toEqual([['first', 'the old subject'], ['a new subject']]);
    expect(saved(id)).toEqual(['a new subject']);
  });
});

// Each checkpoint is several runs of git, slow on a busy machine.
describe('the checkpoints of a project conversation', { timeout: 30_000 }, () => {
  /** Where each saved checkpoint points in the conversation. */
  const positions = (list: readonly { messageCount: number }[]) => list.map((c) => c.messageCount);
  /** A saved code conversation of three turns, with a checkpoint before each. */
  async function project(): Promise<string> {
    const s = terminal(undefined, 'code', true);
    for (const text of ['one', 'two', 'three']) await say(s, text);
    expect(positions(store.loadCheckpoints(s.id))).toEqual([0, 2, 4]);
    return s.id;
  }

  it('stay as they are when it closes, also before they were read back, and follow a cut made here', async () => {
    const id = await project();
    backdate(id);
    const before = row(id);
    const s = terminal(id, 'code', true);
    s.save();
    expect(row(id)).toEqual(before);
    await s.history.checkpoints();
    s.save();
    expect(row(id)).toEqual(before);
    cutConversation(s, 2);
    expect(positions(store.loadCheckpoints(id))).toEqual([0, 2, 2]);
  });

  it('follow a cut made in the other window', async () => {
    const id = await project();
    const s = terminal(id, 'code', true);
    const other = terminal(id, 'code', true);
    await other.history.checkpoints();
    cutConversation(other, 2);
    s.catchUp();
    expect(positions(await s.history.checkpoints())).toEqual([0, 2, 2]);
  });
});

describe('what a save changes', () => {
  it('a name given elsewhere is not put back', async () => {
    const id = await chat();
    const s = terminal(id);
    store.renameSession(id, 'Named on the page');
    await say(s, 'second');
    expect(store.loadSessionById(id)?.title).toBe('Named on the page');
    expect(saved(id)).toEqual(['first', 'second']);
  });

  it('nobody else can write between its check of the row and its write', async () => {
    const id = await chat();
    const s = terminal(id);
    s.conversation.apply({ kind: 'append', messages: [{ role: 'user', kind: 'owner', content: 'mine' }] });
    const elsewhere = new DatabaseSync(dbFile, { timeout: 0 });
    const db = store.getDb();
    const attempts: string[] = [];
    const prepare = db.prepare.bind(db);
    vi.spyOn(db, 'prepare').mockImplementation((sql) => {
      if (/^\s*SELECT/i.test(sql)) {
        try {
          elsewhere.exec("UPDATE sessions SET title = 'elsewhere'");
          attempts.push('written');
        } catch (e) {
          attempts.push((e as Error).message);
        }
      }
      return prepare(sql);
    });
    s.save();
    vi.restoreAllMocks();
    elsewhere.close();
    expect(attempts.length).toBeGreaterThan(0);
    expect(new Set(attempts)).toEqual(new Set(['database is locked']));
    expect(saved(id)).toEqual(['first', 'mine']);
  });
});
