import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Session } from '../src/agent/session';
import { shellRunMessages } from '../src/attachments';
import { parseCliArgs } from '../src/cli/args';
import { sessionsCommand } from '../src/cli/sessions';
import { type Config, DEFAULTS, type Mode } from '../src/config';
import { SessionHub } from '../src/engine/hub';
import { savedQueue } from '../src/engine/input';
import type { Frame } from '../src/engine/protocol/frames';
import { savedConversation, switchMode } from '../src/interaction/lifecycle';
import { cutConversation } from '../src/interaction/revise';
import { cmdResume } from '../src/interaction/slash/session';
import { liveSource } from '../src/memory/capture';
import { createSession } from '../src/modes';
import * as store from '../src/store/db';
import { capturedUpto, setCapturedUpto } from '../src/store/memory';
import { startupNotices } from '../src/ui/transcript';
import { applyFrame, emptyConversation } from '../web/src/store';
import { FakeOllama, held } from './fake-ollama';
import { WAITS_FOR_GATE } from './shell-gate';

/**
 * One saved conversation open in two places at once (#395): the terminal and a page, or two terminals. Each keeps its
 * own copy in memory, so what is saved must never lose a turn the other one added, or bring back a deleted row.
 */

const fake = new FakeOllama();
let hubs: SessionHub[] = [];
let root = '';
let data = '';
let dbFile = '';
let n = 0;
beforeAll(async () => {
  await fake.start();
});
afterAll(() => fake.close());
beforeEach(() => {
  data = mkdtempSync(join(tmpdir(), 'quail-two-'));
  dbFile = join(data, 't.db');
  vi.stubEnv('QUAIL_DATA_DIR', data);
  vi.stubEnv('QUAIL_CONFIG_DIR', data);
  vi.stubEnv('QUAIL_DB', dbFile);
  vi.stubEnv('SHELL', '/bin/sh');
  store.closeDb();
  fake.reset();
  root = realpathSync(mkdtempSync(join(tmpdir(), 'quail-two-root-')));
});
afterEach(async () => {
  // Whatever a test left waiting for its gate goes on first, or a hub would leave its shell behind.
  if (existsSync(slowFolder())) openGate();
  for (const hub of hubs) await hub.closeAll();
  hubs = [];
  store.closeDb();
  for (const folder of [data, root]) rmSync(folder, { recursive: true, force: true });
});

/** The folder of the conversation whose /slow waits until its gate opens. */
const slowFolder = () => join(root, 'slow');
const openGate = () => writeFileSync(join(slowFolder(), 'gate'), '');

const models = Object.fromEntries(Object.keys(DEFAULTS.models).map((k) => [k, 'small'])) as Config['models'];
const config = (): Config => ({
  ...structuredClone(DEFAULTS),
  host: fake.host,
  local: { ...DEFAULTS.local, start: false },
  grounding: 'off',
  checkpoints: false,
  models: { ...models, embed: '' },
  compaction: { ...DEFAULTS.compaction, target: 0.01 }, // so /compact has something to take out of a short chat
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
function terminal(id?: string, mode: Mode = 'chat', checkpoints = false, folder?: string): Session {
  const row = id === undefined ? undefined : store.loadSessionById(id);
  if (id !== undefined && !row) throw new Error(`no row ${id}`);
  const cwd = row?.cwd ?? folder ?? join(root, `t${++n}`);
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

function newHub(idleCloseMs?: number, patch: Partial<Config> = {}): SessionHub {
  const hub = new SessionHub({ config: { ...config(), ...patch }, roots: [root], idleCloseMs });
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
  /** What the page makes of every frame it got. */
  const state = () =>
    frames.reduce(
      (s, f) => (f.kind === 'event' ? applyFrame(s, f, 0) : s),
      emptyConversation({ mode: 'chat' } as never),
    );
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
  return { frames, conn, events, notices, shown, state, call, result, turn, ended, seq };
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
/** A message typed in a terminal, which first takes in what another window added; returns the notices of its turn. */
async function type(s: Session, text: string): Promise<string[]> {
  s.catchUp();
  return say(s, text);
}
/** A saved chat of one turn, “first”. */
async function chat(): Promise<string> {
  const s = terminal();
  await say(s, 'first');
  return s.id;
}

describe('the output of a ! command that is still being checked for secrets', () => {
  /** Adds output to `s` as `!` does, saved before it is judged; `judged` ends the look with what it found. */
  function command(s: Session) {
    let found: (taint: string | undefined) => void = () => {};
    const noted = s.egress.noteLater(new Promise((done) => (found = done)));
    s.conversation.apply({ kind: 'append', messages: shellRunMessages('./show', 'printed', 0) });
    s.save();
    return async (taint?: string) => {
      found(taint);
      await noted;
      s.save();
    };
  }
  const egress = (id = '') => store.loadSessionById(id)?.egress;

  it.each([[undefined, ''] as const, ['read .env', 'read .env'] as const])(
    'counts as a secret in the second copy it is saved in, until the look found %s',
    async (found, after) => {
      const id = await chat();
      const s = terminal(id);
      await say(terminal(id), 'elsewhere');
      const judged = command(s);
      expect(s.savedId).not.toBe(id);
      expect(egress(s.savedId)).toMatch(/not checked/);
      await judged(found);
      expect(egress(s.savedId)).toBe(after);
      expect(egress(id)).toBe('');
    },
  );

  it('counts as one in a window that took it in meanwhile, and its save is not undone by the look', async () => {
    const id = await chat();
    const [s, other] = [terminal(id), terminal(id)];
    const judged = command(s);
    expect(await type(other, 'on the other side')).toEqual([]);
    expect(other.egress.taint).toMatch(/not checked/);
    await judged();
    expect(saved(id).at(-1)).toBe('on the other side');
    expect(egress(id)).toMatch(/not checked/);
  });

  it('counts in every later save of a window that took in turns with a secret during the look', async () => {
    const id = await chat();
    const [s, other] = [terminal(id), terminal(id)];
    const judged = command(s);
    other.catchUp();
    await say(other, 'on the other side');
    store.getDb().prepare("UPDATE sessions SET egress = 'read .env' WHERE id = ?").run(id);
    expect(s.catchUp()).toBeDefined();
    expect(s.egress.taint).toBe('read .env');
    await judged();
    await say(s, 'after that');
    expect(egress(id)).toBe('read .env');
  });
});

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
  it('count what an MCP server may have read in them, as opening the conversation again does', async () => {
    const id = await chat();
    const s = terminal(id);
    await say(terminal(id), 'elsewhere');
    // An older quail saved '' (nothing read) beside such a call when the server was off.
    const messages = [
      ...(store.loadSessionById(id)?.messages ?? []),
      { role: 'assistant', content: '', tool_calls: [{ function: { name: 'filesystem_echo', arguments: {} } }] },
      { role: 'tool', content: 'ok', tool_name: 'filesystem_echo' },
    ];
    store
      .getDb()
      .prepare("UPDATE sessions SET messages = ?, egress = '' WHERE id = ?")
      .run(JSON.stringify(messages), id);
    expect(s.egress.taint).toBeUndefined();
    expect(s.catchUp()).toBeDefined();
    expect(s.egress.taint).toMatch(/used filesystem_echo, which may have read files quail can't check/);
    expect(terminal(id).egress.taint).toBe(s.egress.taint);
  });

  it('count a look at a 3D part by the part that was open there, as opening the conversation again does', async () => {
    const id = await chat();
    const s = terminal(id);
    await say(terminal(id), 'elsewhere');
    const messages = [
      ...(store.loadSessionById(id)?.messages ?? []),
      { role: 'assistant', content: '', tool_calls: [{ function: { name: 'view3d', arguments: { action: 'info' } } }] },
      { role: 'tool', content: 'ok', tool_name: 'view3d' },
    ];
    const scene = {
      file: { path: join(s.cwd, 'part.stl'), size: 1, mtimeMs: 1 },
      camera: { azimuth: 0, elevation: 0, distance: 1, target: [0, 0, 0], projection: 'perspective' },
      partColor: '#aaaaaa',
      colors: {},
      selection: [],
      flags: [],
      nextFlagId: 1,
      numbers: 'none',
    };
    store
      .getDb()
      .prepare('UPDATE sessions SET messages = ?, view3d = ? WHERE id = ?')
      .run(JSON.stringify(messages), JSON.stringify(scene), id);
    expect(terminal(id).egress.taint).toBeUndefined();
    expect(s.catchUp()).toBeDefined();
    expect(s.egress.taint).toBeUndefined();
  });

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

  it.each([
    ['a secret', 'read .env'],
    ['an ordinary file from outside the project', { outside: 'read ~/notes.txt (a file outside the project)' }],
  ])(
    'with %s in them wait on a page whose model runs elsewhere, until the owner chooses the model',
    async (_what, read) => {
      fake.cloud = ['faraway'];
      const id = await chat();
      const page = client(newHub(undefined, { models: { ...models, embed: '', heavy: 'faraway' } }));
      await page.result('session.open', { cwd: root, resume: id });
      await page.result('command.invoke', { sessionId: id, line: '/model faraway' });
      const there = terminal(id);
      there.egress.note(read);
      await say(there, 'from the terminal');
      const { length } = fake.requests;

      await page.turn(id, 'third');
      // Long enough for a queue that went on by itself.
      await new Promise((r) => setTimeout(r, 50));
      expect(fake.requests).toHaveLength(length);
      expect(page.notices().filter((text) => /^Nothing was sent: .* faraway runs in/.test(text))).toHaveLength(1);
      expect(page.events('queue.updated').at(-1)).toMatchObject({ items: ['third'] });

      // Send is no choice of a model: it waits again, once and in its place, also with another one behind it.
      const send = async () => {
        const { turnId } = await page.result('queue.send', { sessionId: id, index: 0, text: 'third' });
        await page.ended(turnId);
      };
      const release = held();
      fake.listing = release.until;
      const { turnId } = await page.result('queue.send', { sessionId: id, index: 0, text: 'third' });
      await page.result('turn.submit', { sessionId: id, text: 'fourth', queue: true });
      release.release();
      await page.ended(turnId);
      await send();
      expect(page.events('queue.updated').at(-1)).toMatchObject({ items: ['third', 'fourth'] });
      expect(fake.requests).toHaveLength(length);

      await page.result('command.invoke', { sessionId: id, line: '/model faraway' });
      await send();
      await waitFor(() => (saved(id).length === 4 ? true : undefined), 'the message behind it');
      expect(fake.requests.at(-1)?.model).toBe('faraway');
      expect(saved(id)).toEqual(['first', 'from the terminal', 'third', 'fourth']);
    },
  );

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

  it.each([{ action: 'edit', turn: 1, text: 'new' }, { action: 'retry' }])(
    'are not cut either when they came while its message was got ready ($action)',
    async (ask) => {
      const id = await chat();
      const page = client(newHub(undefined, { hooks: [{ event: 'UserPromptSubmit', command: WAITS_FOR_GATE }] }));
      await page.result('session.open', { cwd: root, resume: id });
      const asked = page.call('session.revise', { sessionId: id, ...ask });
      await waitFor(() => existsSync(join(root, 'started')) || undefined, 'the hook to run');
      await say(terminal(id), 'from the terminal');
      const requests = fake.requests.length;
      writeFileSync(join(root, 'gate'), '');
      expect(await asked).toMatchObject({
        ok: false,
        error: { message: expect.stringMatching(/another window.*Nothing was changed.*try again/i) },
      });
      expect(fake.requests).toHaveLength(requests);
      expect(rows()).toHaveLength(1);
      expect(saved(id)).toEqual(['first', 'from the terminal']);
      expect(page.shown()).toEqual(['first', 'from the terminal']);
    },
  );
});

describe('/rewind on a page, with its list open while a turn is added elsewhere', { timeout: 30_000 }, () => {
  it.each([
    ['and not shown here yet', false],
    ['and shown here, since another page opened the conversation', true],
  ])('changes neither files nor words (%s)', async (_how, isShown) => {
    const hub = newHub(undefined, { checkpoints: true });
    const page = client(hub);
    const cwd = join(root, 'project');
    mkdirSync(cwd);
    const { sessionId: id } = await page.result('session.open', { cwd, mode: 'code' });
    await page.turn(id, 'first');
    const write = { function: { name: 'write_file', arguments: { path: 'a.txt', content: 'two' } } };
    fake.script = [{ tool_calls: [write] }, { content: 'done' }];
    await page.result('session.setAuto', { sessionId: id, auto: true });
    await page.turn(id, 'second');
    expect(existsSync(join(cwd, 'a.txt'))).toBe(true);

    const rewind = page.call('command.invoke', { sessionId: id, line: '/rewind' });
    const list = await waitFor(() => page.events('prompt.requested')[0], 'the list of checkpoints');
    if (list.kind !== 'prompt.requested') throw new Error('no list');
    await say(terminal(id, 'code', true), 'from the terminal');
    if (isShown) await client(hub).result('session.open', { cwd, resume: id });
    // The newest it lists is from before the second turn.
    await page.result('prompt.answer', { sessionId: id, promptId: list.promptId, value: list.items[0].value });
    await rewind;
    expect(page.notices().at(-1)).toMatch(/nothing was (rewound|changed).*\/rewind again/i);
    expect(existsSync(join(cwd, 'a.txt'))).toBe(true);
    expect(rows()).toHaveLength(1);
    expect(saved(id)).toEqual(['first', 'second', 'from the terminal']);
    expect(page.shown()).toEqual(['first', 'second', 'from the terminal']);
  });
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
  const TAKEN_ELSEWHERE = 'That message was already sent or removed in another window.';
  const queued = (id: string) => store.loadSessionById(id)?.queued ?? null;
  const waiting = (c: ReturnType<typeof client>) => {
    const frame = c.events('queue.updated').at(-1);
    return frame?.kind === 'queue.updated' ? frame : undefined;
  };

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
    // The turn shows where it went, so nothing more is said of it.
    expect(first.shown()).toEqual(['first', 'long one', 'and the hotel']);
    expect(first.notices()).not.toContain(TAKEN_ELSEWHERE);
    expect(saved(id)).toEqual(['first', 'long one', 'and the hotel']);
    expect(rows()).toHaveLength(1);
  });

  it.each([
    ['Send', 'queue.send', { turnId: null }],
    ['Edit or Remove', 'queue.recall', { text: null }],
  ])('dropped by one is said to be gone when it is pressed in the other (%s)', async (_how, method, nothing) => {
    const { id, first, second } = await both('and the hotel');
    const hotel = { sessionId: id, index: 0, text: 'and the hotel' };
    await second.result('queue.recall', hotel);
    // The second press is on a list that no longer has it.
    for (const _press of [1, 2]) expect(await first.result(method, hotel)).toEqual(nothing);
    expect(waiting(first)).toEqual({ kind: 'queue.updated', items: [] });
    expect(first.notices().filter((text) => text === TAKEN_ELSEWHERE)).toHaveLength(1);
  });

  it('that the other is just sending is not sent again, also before a word of its turn is saved', async () => {
    const { id, first, second } = await both('and the hotel');
    fake.script = [{ hang: true }];
    const { turnId } = await second.result('queue.send', { sessionId: id, index: 0, text: 'and the hotel' });
    expect(await first.result('queue.send', { sessionId: id, index: 0, text: 'and the hotel' })).toEqual({
      turnId: null,
    });
    await second.result('turn.interrupt', { sessionId: id });
    await second.ended(turnId);
  });

  it('sent by one is gone from the other as soon as that shows the turn, so Retry and then Send sends nothing', async () => {
    const { id, first, second } = await both('and the hotel');
    await second.result('queue.send', { sessionId: id, index: 0, text: 'and the hotel' });
    await waitFor(() => (saved(id).length === 3 ? true : undefined), 'the turn');
    expect(waiting(first)).toMatchObject({ items: ['and the hotel'] });
    expect(await first.call('session.revise', { sessionId: id, action: 'retry' })).toMatchObject({ ok: false });
    expect(waiting(first)).toEqual({ kind: 'queue.updated', items: [] });
    expect(await first.result('queue.send', { sessionId: id, index: 0, text: 'and the hotel' })).toEqual({
      turnId: null,
    });
    expect(saved(id)).toEqual(['first', 'long one', 'and the hotel']);
  });

  /** Has a page's turn stopped with `text` waiting behind it. */
  async function queueBehindStopped(page: ReturnType<typeof client>, id: string, text: string) {
    fake.script = [{ hang: true }];
    const asked = fake.requests.length;
    const { turnId } = await page.result('turn.submit', { sessionId: id, text: `before ${text}` });
    await waitFor(() => (fake.requests.length > asked ? true : undefined), 'the request');
    await page.result('turn.submit', { sessionId: id, text, queue: true });
    await page.result('turn.interrupt', { sessionId: id });
    await page.ended(turnId);
    fake.script = [];
  }
  const waitingIn = (id: string) => savedQueue(queued(id)).map((input) => input.text);

  it('queued by one is not erased when the other, which has not heard of it, drops one of its own', async () => {
    const { id, hub, first, second } = await both('and the hotel');
    await queueBehindStopped(second, id, 'and the train');
    expect(waitingIn(id)).toEqual(['and the hotel', 'and the train']);
    await first.result('queue.recall', { sessionId: id, index: 0, text: 'and the hotel' });
    expect(waitingIn(id)).toEqual(['and the train']);
    expect(waiting(first)).toMatchObject({ items: ['and the train'] });
    await hub.closeAll();
    expect(waitingIn(id)).toEqual(['and the train']);
  });

  it('stays with the first conversation when the other side goes on as a second copy', async () => {
    const id = await chat();
    const one = client(newHub());
    const other = client(newHub());
    await one.result('session.open', { cwd: root, resume: id });
    await other.result('session.open', { cwd: root, resume: id });
    fake.script = [{ hang: true }];
    const asked = fake.requests.length;
    const { turnId } = await one.result('turn.submit', { sessionId: id, text: 'on one' });
    await waitFor(() => (fake.requests.length > asked ? true : undefined), 'the request');
    await one.result('turn.submit', { sessionId: id, text: 'one waits', queue: true });
    fake.script = [];
    await say(terminal(id), 'in the terminal');
    await queueBehindStopped(other, id, 'other waits');
    await one.result('turn.interrupt', { sessionId: id });
    await one.ended(turnId);

    const copy = rows().find((r) => r.id !== id)?.id ?? '';
    expect(saved(copy)).toEqual(['first', 'on one']);
    expect(waitingIn(copy)).toEqual(['one waits']);
    expect(waitingIn(id)).toEqual(['other waits']);
  });

  it('stays with the conversation that /clear in the other window moved', async () => {
    const id = await chat();
    const clearing = client(newHub());
    await clearing.result('session.open', { cwd: root, resume: id });
    const hub = newHub();
    const page = client(hub);
    await page.result('session.open', { cwd: root, resume: id });
    await queueBehindStopped(page, id, 'and the hotel');
    await clearing.result('command.invoke', { sessionId: id, line: '/clear' });
    await clearing.turn(id, 'a new subject');
    await hub.closeAll();
    const moved = rows().find((r) => r.id !== id)?.id ?? '';
    expect(waitingIn(moved)).toEqual(['and the hotel']);
    expect(waitingIn(id)).toEqual([]);
  });

  /** The conversation that /clear moved away from `id`. */
  const movedFrom = (id: string) => rows().find((r) => r.id !== id)?.id ?? '';

  it('stays with the conversation, and out of the new one, when /clear was where it was shown and another window has it', async () => {
    const { id, hub, first, second } = await both('and the hotel');
    await second.result('command.invoke', { sessionId: id, line: '/clear' });
    expect(waiting(second)).toEqual({ kind: 'queue.updated', items: [] });
    await second.turn(id, 'a new subject');
    expect(waitingIn(movedFrom(id))).toEqual(['and the hotel']);
    const { turnId } = await first.result('queue.send', { sessionId: id, index: 0, text: 'and the hotel' });
    await first.ended(turnId);
    await hub.closeAll();
    expect(saved(movedFrom(id))).toEqual(['first', 'long one', 'and the hotel']);
    expect(saved(id)).toEqual(['a new subject']);
    expect([...waitingIn(id), ...waitingIn(movedFrom(id))]).toEqual([]);
  });

  it('stays with the conversation also when the other window has done nothing in it since it opened', async () => {
    const { id, hub, second } = await both('and the hotel');
    await hub.closeAll();
    await client(newHub()).result('session.open', { cwd: root, resume: id });
    await second.result('command.invoke', { sessionId: id, line: '/clear' });
    expect(waiting(second)).toEqual({ kind: 'queue.updated', items: [] });
    expect(waitingIn(movedFrom(id))).toEqual(['and the hotel']);
  });

  /** Submits a turn that the model answers with `reply`, and returns its id once the model was asked. */
  async function submitted(page: ReturnType<typeof client>, sessionId: string, text: string, reply: object) {
    fake.script = [reply as (typeof fake.script)[number]];
    const asked = fake.requests.length;
    const { turnId } = await page.result('turn.submit', { sessionId, text });
    await waitFor(() => (fake.requests.length > asked ? true : undefined), 'the request');
    return turnId as string;
  }

  /** A page whose turn runs with `text` waiting behind it, and another engine that opened the conversation since. */
  async function behindRunning(text: string) {
    const id = await chat();
    const [running, other] = [client(newHub()), client(newHub())];
    await running.result('session.open', { cwd: root, resume: id });
    // Long enough for the other window to do something meanwhile.
    await submitted(running, id, 'long one', { content: 'Done.', delayMs: 300 });
    await running.result('turn.submit', { sessionId: id, text, queue: true });
    await other.result('session.open', { cwd: root, resume: id });
    expect(waiting(other)).toMatchObject({ items: [text] });
    return { id, running, other };
  }

  /** Resolves when nothing waits on the page any more, and nothing works. */
  const sentAll = (page: ReturnType<typeof client>) =>
    waitFor(
      () => (waiting(page)?.items.length === 0 && hubs.every((hub) => hub.live().every((l) => !l.busy))) || undefined,
      'the queued turn',
    );

  it('is sent by the window whose turn it waits behind, also when the other one cleared the conversation meanwhile', async () => {
    const { id, running, other } = await behindRunning('and the hotel');
    await other.result('command.invoke', { sessionId: id, line: '/clear' });
    await sentAll(running);
    expect(saved(movedFrom(id))).toEqual(['first', 'long one', 'and the hotel']);
    expect(rows()).toHaveLength(1);
  });

  it('is sent by the window whose turn it waits behind, also when the other one became a second copy meanwhile', async () => {
    const id = await chat();
    const [running, other] = [client(newHub()), client(newHub())];
    await other.result('session.open', { cwd: root, resume: id });
    const otherTurn = await submitted(other, id, 'on the other', { hang: true });
    await running.result('session.open', { cwd: root, resume: id });
    await submitted(running, id, 'long one', { content: 'Done.', delayMs: 300 });
    await running.result('turn.submit', { sessionId: id, text: 'and the hotel', queue: true });
    // Queueing one of its own shows the other what waits in the conversation by now.
    await other.result('turn.submit', { sessionId: id, text: 'and the train', queue: true });
    expect(waiting(other)).toMatchObject({ items: ['and the hotel', 'and the train'] });
    await other.result('turn.interrupt', { sessionId: id });
    await other.ended(otherTurn);
    await sentAll(running);
    expect(waiting(other)).toMatchObject({ items: ['and the train'] });
    expect(rows()).toHaveLength(2);
    expect(saved(id).slice(-2)).toEqual(['long one', 'and the hotel']);
    expect(waitingIn(id)).toEqual([]);
    expect(waitingIn(movedFrom(id))).toEqual(['and the train']);
  });

  it('goes along with /clear when no other window has the conversation, once the new one is saved', async () => {
    const { id, hub, second } = await both('and the hotel');
    await hub.closeAll();
    await second.result('command.invoke', { sessionId: id, line: '/clear' });
    expect(waiting(second)).toMatchObject({ items: ['and the hotel'] });
    // Until then it is kept where it was: the engine may be killed at any moment.
    expect(waitingIn(movedFrom(id))).toEqual(['and the hotel']);
    await second.turn(id, 'a new subject');
    expect(waitingIn(movedFrom(id))).toEqual([]);
    expect(waitingIn(id)).toEqual(['and the hotel']);
  });

  it('dropped after /clear, before the new conversation is saved, does not come back with the old one', async () => {
    const { id, hub, second } = await both('and the hotel');
    await hub.closeAll();
    await second.result('command.invoke', { sessionId: id, line: '/clear' });
    await second.result('queue.recall', { sessionId: id, index: 0, text: 'and the hotel' });
    expect(waitingIn(movedFrom(id))).toEqual([]);
  });

  it('goes along with /clear when the engine of the other window was killed', async () => {
    const { id, hub, second } = await both('and the hotel');
    await hub.closeAll();
    const { pid } = spawnSync('true');
    store
      .getDb()
      .prepare('INSERT INTO open_conversations (engine, uid, pid) SELECT ?, uid, ? FROM sessions WHERE id = ?')
      .run('killed', pid, id);
    await second.result('command.invoke', { sessionId: id, line: '/clear' });
    await second.turn(id, 'a new subject');
    expect(waitingIn(id)).toEqual(['and the hotel']);
  });

  it.each(['sent', 'dropped'])('%s in one does not come back with the second copy the other becomes', async (how) => {
    const { id, first, second } = await both('and the hotel', 'and the train');
    fake.script = [{ hang: true }];
    const asked = fake.requests.length;
    const { turnId } = await second.result('turn.submit', { sessionId: id, text: 'on the second' });
    await waitFor(() => (fake.requests.length > asked ? true : undefined), 'the request');
    fake.script = [];
    const named = { sessionId: id, index: 0, text: 'and the hotel' };
    if (how === 'sent') await first.ended((await first.result('queue.send', named)).turnId);
    else {
      await first.result('queue.recall', named);
      await say(terminal(id), 'in the terminal');
    }
    await second.result('turn.interrupt', { sessionId: id });
    await second.ended(turnId);
    expect(rows()).toHaveLength(2);
    expect(rows().flatMap((r) => waitingIn(r.id))).not.toContain('and the hotel');
    expect(waiting(second)?.items ?? []).not.toContain('and the hotel');
  });

  it('dropped in one does not come back with /clear in the other', async () => {
    const { id, hub, first, second } = await both('and the hotel');
    await first.result('queue.recall', { sessionId: id });
    await hub.closeAll();
    await second.result('command.invoke', { sessionId: id, line: '/clear' });
    await second.turn(id, 'a new subject');
    expect(waiting(second)).toEqual({ kind: 'queue.updated', items: [] });
    expect(rows().flatMap((r) => waitingIn(r.id))).toEqual([]);
  });

  it('sent by both in the same moment goes once', async () => {
    const { id, first, second } = await both('and the hotel');
    const send = (c: ReturnType<typeof client>) =>
      c.result('queue.send', { sessionId: id, index: 0, text: 'and the hotel' });
    const sent = await Promise.all([send(first), send(second)]);
    const [turnId, none] = sent.map((reply) => reply.turnId).sort((a) => (a ? -1 : 1));
    expect(none).toBeNull();
    await Promise.race([first, second].map((c) => c.ended(turnId)));
    expect(rows()).toHaveLength(1);
    expect(saved(id)).toEqual(['first', 'long one', 'and the hotel']);
  });

  it.each([
    [
      'every message was deleted',
      (c: ReturnType<typeof client>, sessionId: string) =>
        c.result('session.revise', { sessionId, action: 'delete', turn: 1 }),
    ],
    [
      '/clear',
      (c: ReturnType<typeof client>, sessionId: string) => c.result('command.invoke', { sessionId, line: '/clear' }),
    ],
  ])('is still there after %s and the engine stopped, with nothing said since', async (_how, empty) => {
    const { id, hub, first } = await both('and the hotel', 'and the train');
    await hubs.find((h) => h !== hub)?.closeAll();
    await empty(first, id);
    await hub.closeAll();
    expect(store.loadSessionById(id)).toMatchObject({ title: 'and the hotel', messages: [] });
    expect(rows().flatMap((r) => waitingIn(r.id))).toEqual(['and the hotel', 'and the train']);
    const again = client(newHub());
    await again.result('session.open', { cwd: root, resume: id });
    expect(waiting(again)).toMatchObject({ items: ['and the hotel', 'and the train'], forOwner: [0, 1] });
    const { turnId } = await again.result('queue.send', { sessionId: id, index: 0, text: 'and the hotel' });
    await again.ended(turnId);
    await sentAll(again);
    expect(saved(id)).toEqual(['and the hotel', 'and the train']);
  });

  it('leaves no empty conversation behind once it is dropped from one', async () => {
    const { id, hub, first } = await both('and the hotel');
    await hubs.find((h) => h !== hub)?.closeAll();
    await first.result('session.revise', { sessionId: id, action: 'delete', turn: 1 });
    await hub.closeAll();
    const last = newHub();
    const again = client(last);
    await again.result('session.open', { cwd: root, resume: id });
    await again.result('queue.recall', { sessionId: id });
    await last.closeAll();
    expect(rows()).toEqual([]);
  });

  it('is saved with the new start after every message was deleted, also when its first turn was stopped', async () => {
    const { id, hub, first } = await both('and the hotel');
    await hubs.find((h) => h !== hub)?.closeAll();
    await first.result('session.revise', { sessionId: id, action: 'delete', turn: 1 });
    const turnId = await submitted(first, id, 'a new start', { hang: true });
    await first.result('turn.interrupt', { sessionId: id });
    await first.ended(turnId);
    expect(waitingIn(id)).toEqual(['and the hotel']);
  });

  it('dropped from an empty conversation in one window leaves it to the other, which goes on in it', async () => {
    const { id, hub, first } = await both('and the hotel');
    await hubs.find((h) => h !== hub)?.closeAll();
    await first.result('session.revise', { sessionId: id, action: 'delete', turn: 1 });
    await hub.closeAll();
    const [one, last] = [newHub(), newHub()];
    const [closing, staying] = [client(one), client(last)];
    await closing.result('session.open', { cwd: root, resume: id });
    await staying.result('session.open', { cwd: root, resume: id });
    await closing.result('queue.recall', { sessionId: id });
    await one.closeAll();
    const from = staying.frames.length;
    await staying.turn(id, 'a new start');
    expect(JSON.stringify(staying.frames.slice(from))).not.toContain('was deleted in another window');
    expect(saved(id)).toEqual(['a new start']);
    expect(rows().flatMap((r) => waitingIn(r.id))).toEqual([]);
    expect(rows()).toHaveLength(1);
  });

  it('dropped from an empty conversation leaves it to a message that another window put in it just then', async () => {
    const { id, hub, first } = await both('and the hotel');
    await hubs.find((h) => h !== hub)?.closeAll();
    await first.result('session.revise', { sessionId: id, action: 'delete', turn: 1 });
    await hub.closeAll();
    const last = newHub();
    const again = client(last);
    await again.result('session.open', { cwd: root, resume: id });
    const [entry] = JSON.parse(queued(id) ?? '[]');
    const uid = store.loadSessionById(id)?.uid ?? '';
    // Between the page hearing that nothing waits and the row being removed.
    let put = false;
    const page = last.attach({
      send: (f) => {
        if (put || f.kind !== 'event' || f.controller?.kind !== 'queue.updated' || f.controller.items.length) return;
        put = store.changeQueue(uid, () => JSON.stringify([{ ...entry, id: 'other', text: 'and the train' }]));
      },
    });
    const params = { sessionId: id, afterSeq: again.seq() };
    await page.handle({ kind: 'request', requestId: 'watch', method: 'session.attach', params } as never);
    await again.result('queue.recall', { sessionId: id });
    expect(put).toBe(true);
    expect(waitingIn(id)).toEqual(['and the train']);
    expect(waiting(again)).toMatchObject({ items: ['and the train'] });
  });

  it('dropped from an empty conversation leaves one that can be deleted while it is open', async () => {
    const { id, hub, first } = await both('and the hotel');
    await hubs.find((h) => h !== hub)?.closeAll();
    await first.result('session.revise', { sessionId: id, action: 'delete', turn: 1 });
    await hub.closeAll();
    const again = client(newHub());
    await again.result('session.open', { cwd: root, resume: id });
    await again.result('queue.recall', { sessionId: id });
    expect(await again.call('sessions.delete', { sessionIds: [id] })).toMatchObject({ ok: true });
    expect(rows()).toEqual([]);
  });

  it.each([
    [['and the hotel'], 'A message waits in this conversation. Open it in the desktop app or quail web to send it.'],
    [
      ['and the hotel', 'and the train'],
      '2 messages wait in this conversation. Open it in the desktop app or quail web to send them.',
    ],
  ])('is mentioned by a terminal that opens the conversation: %j', async (texts, notice) => {
    const { id } = await both(...texts);
    expect(startupNotices(terminal(id), { mcp: [] })).toContainEqual([notice, 'info']);
    const told = vi.fn();
    const s = terminal();
    const host = { session: () => s, replaceSession: vi.fn(), resetTranscript: vi.fn(), notice: told };
    await cmdResume({ host: host as never, cmd: '/resume', args: id, arg: id, rest: [id] });
    expect(told.mock.calls).toEqual([
      ['Resumed “first”', 'ok'],
      [notice, 'info'],
    ]);
  });

  it('is not mentioned by a terminal when none waits', async () => {
    const told = startupNotices(terminal(await chat()), { mcp: [] }).map(([text]) => text);
    expect(told.join()).not.toMatch(/waits?/);
  });

  describe('in a conversation that is gone', () => {
    const everyMessage = (c: ReturnType<typeof client>, sessionId: string) =>
      c.result('session.revise', { sessionId, action: 'delete', turn: 1 });
    const ways: [string, (c: ReturnType<typeof client>, id: string) => unknown][] = [
      ['deleted elsewhere', (_c, id) => store.deleteSessionsById([id])],
      ['emptied of every message in one of them', everyMessage],
    ];
    const hotel = (sessionId: string) => ({ sessionId, index: 0, text: 'and the hotel' });
    const asked = () => fake.requests.filter((r) => typed(String(r.messages.at(-1)?.content)) === 'and the hotel');

    it.each(ways)('is sent once, by the first that sends it (%s)', async (_how, end) => {
      for (const order of ['first', 'second']) {
        fake.requests.length = 0;
        const { id, ...windows } = await both('and the hotel');
        await end(windows.first, id);
        const [sends, late] = order === 'first' ? [windows.first, windows.second] : [windows.second, windows.first];
        await sends.ended((await sends.result('queue.send', hotel(id))).turnId);
        expect(await late.result('queue.send', hotel(id))).toEqual({ turnId: null });
        expect(waiting(late)).toEqual({ kind: 'queue.updated', items: [] });
        expect(asked()).toHaveLength(1);
      }
    });

    it.each(ways)('is not sent by one after it was dropped in the other (%s)', async (_how, end) => {
      const { id, first, second } = await both('and the hotel');
      await end(first, id);
      expect(await second.result('queue.recall', hotel(id))).toEqual({ text: 'and the hotel' });
      expect(await first.result('queue.send', hotel(id))).toEqual({ turnId: null });
      expect(asked()).toEqual([]);
    });

    it('is not sent by one window after the delete handed it back to the page that asked for it', async () => {
      const { id, first, second } = await both('and the hotel');
      expect(await first.result('sessions.delete', { sessionIds: [id] })).toEqual({
        deleted: 1,
        waited: [{ sessionId: id, items: ['and the hotel'] }],
      });
      expect(await second.result('queue.send', hotel(id))).toEqual({ turnId: null });
      expect(waiting(second)).toEqual({ kind: 'queue.updated', items: [] });
      expect(asked()).toEqual([]);
    });

    it.each([
      ['rm', (id: string) => ['rm', id]],
      ['prune', () => ['prune', '1']],
    ])('is not sent after quail sessions %s said that it was not', async (_how, words) => {
      const { id, second } = await both('and the hotel');
      backdate(id);
      const log = vi.spyOn(console, 'log').mockImplementation(() => {});
      await sessionsCommand(config(), parseCliArgs(['sessions', ...words(id)]));
      expect(log).toHaveBeenLastCalledWith('1 message was still waiting there, not sent: and the hotel');
      log.mockRestore();
      expect(await second.result('queue.send', hotel(id))).toEqual({ turnId: null });
      expect(asked()).toEqual([]);
    });

    it.each(['queue.send', 'queue.recall'])(
      'is not sent again when the other took it before that (%s)',
      async (how) => {
        const { id, first, second } = await both('and the hotel');
        const { turnId } = await second.result(how, hotel(id));
        if (turnId) await second.ended(turnId);
        store.deleteSessionsById([id]);
        expect(await first.result('queue.send', hotel(id))).toEqual({ turnId: null });
        expect(asked()).toHaveLength(how === 'queue.send' ? 1 : 0);
        expect(first.notices()).toContain(TAKEN_ELSEWHERE);
      },
    );

    it('does not go by itself after it was dropped in the other window, once this one is done', async () => {
      const id = await chat();
      const [working, other] = [client(newHub()), client(newHub())];
      await working.result('session.open', { cwd: root, resume: id });
      let answer = () => {};
      fake.script = [{ until: new Promise<void>((resolve) => (answer = resolve)) }];
      const { turnId } = await working.result('turn.submit', { sessionId: id, text: 'long one' });
      await working.result('turn.submit', { sessionId: id, text: 'and the hotel', queue: true });
      await other.result('session.open', { cwd: root, resume: id });
      expect(await other.result('queue.recall', hotel(id))).toEqual({ text: 'and the hotel' });
      await other.result('sessions.delete', { sessionIds: [id] });
      answer();
      await working.ended(turnId);
      await working.turn(id, 'the next one');
      expect(asked()).toEqual([]);
      expect(waiting(working)).toEqual({ kind: 'queue.updated', items: [] });
    });

    /** A page's turn that ends as a second copy, with a message waiting behind it that another window lists too. */
    async function movedToCopy() {
      const id = await chat();
      const [one, other] = [client(newHub()), client(newHub())];
      await one.result('session.open', { cwd: root, resume: id });
      fake.script = [{ hang: true }];
      const requests = fake.requests.length;
      const { turnId } = await one.result('turn.submit', { sessionId: id, text: 'on one' });
      await waitFor(() => (fake.requests.length > requests ? true : undefined), 'the request');
      await one.result('turn.submit', { sessionId: id, text: 'and the hotel', queue: true });
      await other.result('session.open', { cwd: root, resume: id });
      fake.script = [];
      await say(terminal(id), 'in the terminal');
      await one.result('turn.interrupt', { sessionId: id });
      await one.ended(turnId);
      expect(waitingIn(rows().find((r) => r.id !== id)?.id ?? '')).toEqual(['and the hotel']);
      return { id, one, other };
    }

    it('is not sent when it went along to a second copy', async () => {
      const { id, other } = await movedToCopy();
      store.deleteSessionsById([id]);
      expect(await other.result('queue.send', hotel(id))).toEqual({ turnId: null });
      expect(asked()).toEqual([]);
    });

    it('is sent when it went along to a second copy and came back', async () => {
      const { id, one } = await movedToCopy();
      await one.result('session.open', { cwd: root, resume: id });
      expect(waitingIn(id)).toEqual(['and the hotel']);
      store.deleteSessionsById([id]);
      await one.ended((await one.result('queue.send', hotel(id))).turnId);
      expect(asked()).toHaveLength(1);
    });

    it('is saved in one of the conversations that the two go on in, and in no empty one', async () => {
      const { id, hub, first, second } = await both('and the hotel');
      await everyMessage(first, id);
      await second.turn(id, 'on the second');
      await hub.closeAll();
      expect(rows()).toHaveLength(1);
      expect(rows().flatMap((r) => waitingIn(r.id))).toEqual(['and the hotel']);
    });

    it('is still there when every message is deleted a second time', async () => {
      const { id, first } = await both('and the hotel');
      await everyMessage(first, id);
      await first.turn(id, 'a new start');
      await everyMessage(first, id);
      await first.turn(id, 'another');
      expect(waitingIn(id)).toEqual(['and the hotel']);
      await first.ended((await first.result('queue.send', hotel(id))).turnId);
      expect(saved(id)).toEqual(['another', 'and the hotel']);
    });
  });

  /** The queue as a quail from before messages had ids saved it. */
  const savedByOlder = (id: string, ...texts: string[]) =>
    store
      .getDb()
      .prepare('UPDATE sessions SET queued = ? WHERE id = ?')
      .run(JSON.stringify(texts.map((text) => ({ text, mentions: {} }))), id);

  it('saved by an older quail is sent by the first Send, and dropped by the first Drop', async () => {
    const id = await chat();
    savedByOlder(id, 'and the hotel', 'and the train', 'and the hotel');
    const page = client(newHub());
    await page.result('session.open', { cwd: root, resume: id });
    /** As the page names it: by the id it was shown with. */
    const shownAt = (index: number, text: string) => ({ sessionId: id, index, text, id: waiting(page)?.ids?.[index] });
    const dropped = await page.result('queue.recall', shownAt(1, 'and the train'));
    expect(dropped).toEqual({ text: 'and the train' });
    expect(waitingIn(id)).toEqual(['and the hotel', 'and the hotel']);
    const { turnId } = await page.result('queue.send', shownAt(0, 'and the hotel'));
    await page.ended(turnId);
    await sentAll(page);
    expect(saved(id)).toEqual(['first', 'and the hotel', 'and the hotel']);
    expect(waitingIn(id)).toEqual([]);
  });

  it('is still there after every earlier message was deleted and something new was said', async () => {
    const { id, hub, first } = await both('and the hotel');
    expect(await first.call('session.revise', { sessionId: id, action: 'delete', turn: 1 })).toMatchObject({
      ok: true,
    });
    await first.turn(id, 'a new start');
    await hub.closeAll();
    const again = client(newHub());
    await again.result('session.open', { cwd: root, resume: id });
    expect(waiting(again)).toMatchObject({ items: ['and the hotel'] });
  });

  it('leaves a command that is still being prepared in the queue when the other side queued or sent something', async () => {
    const commands = join(process.env.QUAIL_CONFIG_DIR ?? '', 'commands');
    mkdirSync(commands);
    const cwd = slowFolder();
    mkdirSync(cwd);
    writeFileSync(join(commands, 'slow.md'), `Slow !\`${WAITS_FOR_GATE}\``);
    const started = terminal(undefined, 'chat', false, cwd);
    await say(started, 'first');
    const { id } = started;
    const page = client(newHub());
    await page.result('session.open', { cwd, resume: id });
    fake.script = [{ hang: true }];
    const asked = fake.requests.length;
    const { turnId } = await page.result('turn.submit', { sessionId: id, text: 'long one' });
    await waitFor(() => (fake.requests.length > asked ? true : undefined), 'the request');
    const command = page.result('command.invoke', { sessionId: id, line: '/slow' });
    await waitFor(() => (waiting(page) ? true : undefined), 'the queue');
    await page.result('turn.interrupt', { sessionId: id });
    await page.ended(turnId);

    const other = client(newHub());
    await other.result('session.open', { cwd, resume: id });
    await queueBehindStopped(other, id, 'and the hotel');
    await page.result('session.attach', { sessionId: id, afterSeq: page.seq() });
    expect(waiting(page)).toMatchObject({ items: expect.arrayContaining(['/slow', 'and the hotel']) });
    openGate();
    expect(await command).toEqual({ ran: true, turn: true });
    expect(savedQueue(queued(id)).map((input) => input.text)).toEqual(
      expect.arrayContaining([expect.stringContaining('opened'), 'and the hotel']),
    );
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

  it('is not what one is that an older quail saved while this one runs', async () => {
    const id = await chat();
    store.getDb().prepare('UPDATE sessions SET uid = NULL, rev = NULL WHERE id = ?').run(id);
    const s = terminal(id);
    expect(await say(s, 'second')).toEqual([]);
    expect(saved(id)).toEqual(['first', 'second']);
    expect(rows()).toHaveLength(1);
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
    expect(await type(s, 'the old subject')).toEqual([]);
    expect(rows().map((r) => saved(r.id))).toEqual([['first', 'the old subject'], ['a new subject']]);
    expect(saved(id)).toEqual(['a new subject']);
  });

  it.each([
    ['before anything new is said there', []],
    ['after something new was said there', ['a new subject']],
  ])(
    '/clear on a page after a turn the terminal has not seen: %s, its words still land in the old one',
    async (_when, after) => {
      const id = await chat();
      const s = terminal(id);
      const page = client(newHub());
      await page.result('session.open', { cwd: root, resume: id });
      await page.turn(id, 'on the page');
      await page.result('command.invoke', { sessionId: id, line: '/clear' });
      for (const text of after) await page.turn(id, text);

      expect(await type(s, 'the old subject')).toEqual([]);
      const moved = rows().find((r) => r.id !== id)?.id ?? '';
      expect(saved(moved)).toEqual(['first', 'on the page', 'the old subject']);
      expect(saved(id)).toEqual(after);
      expect(rows()).toHaveLength(1 + after.length);
      expect(s.savedId).toBe(moved);
    },
  );

  it('/clear in both windows: neither new conversation gets the words of the other, and neither is called a copy', async () => {
    const id = await chat();
    const pages = [client(newHub()), client(newHub())];
    for (const page of pages) await page.result('session.open', { cwd: root, resume: id });
    await pages[0].result('command.invoke', { sessionId: id, line: '/clear' });
    await pages[0].turn(id, 'one subject');
    await pages[1].result('command.invoke', { sessionId: id, line: '/clear' });
    await pages[1].turn(id, 'another subject');
    await pages[0].turn(id, 'more of the one');
    await pages[1].turn(id, 'more of the other');
    expect(rows().map((r) => saved(r.id))).toEqual([
      ['another subject', 'more of the other'],
      ['one subject', 'more of the one'],
      ['first'],
    ]);
    expect(rows().map((r) => r.title)).toEqual(['another subject', 'one subject', 'first']);
  });

  it('a page that opens the conversation again after /clear elsewhere shows the new one, and says where the old one is', async () => {
    const id = await chat();
    const page = client(newHub());
    await page.result('session.open', { cwd: root, resume: id });
    const clearing = client(newHub());
    await clearing.result('session.open', { cwd: root, resume: id });
    await clearing.result('command.invoke', { sessionId: id, line: '/clear' });
    await clearing.turn(id, 'a new subject');
    await page.result('session.attach', { sessionId: id, afterSeq: 0 });
    expect(page.shown()).toEqual(['a new subject']);
    expect(page.notices().at(-1)).toMatch(/saved as “first”/);
    await page.turn(id, 'more of it');
    expect(saved(id)).toEqual(['a new subject', 'more of it']);
  });

  it('a name given to the new conversation after /clear elsewhere is not given to the old one', async () => {
    const id = await chat();
    const page = client(newHub());
    await page.result('session.open', { cwd: root, resume: id });
    const clearing = client(newHub());
    await clearing.result('session.open', { cwd: root, resume: id });
    await clearing.result('command.invoke', { sessionId: id, line: '/clear' });
    await clearing.turn(id, 'a new subject');
    await page.result('sessions.rename', { sessionId: id, title: 'New name' });
    expect(store.loadSessionById(id)?.title).toBe('New name');
    expect(rows().find((r) => r.id !== id)?.title).toBe('first');
  });

  it.each([
    ['before anything new is said there', []],
    ['after something new was said there', ['a new start']],
  ])(
    'every message cut elsewhere, %s: what is said here is saved with what is on screen here',
    async (_when, after) => {
      const id = await chat();
      const s = terminal(id);
      const emptied = terminal(id);
      cutConversation(emptied, 0);
      for (const text of after) await say(emptied, text);

      const told = await type(s, 'the old subject');
      expect(told).toEqual([expect.stringMatching(/deleted in another window.*saved again.*“first”/)]);
      const own = s.savedId ?? '';
      expect(saved(own)).toEqual(['first', 'the old subject']);
      expect(store.loadSessionById(own)?.title).toBe('first');
      expect(own).not.toBe(id);
      expect(saved(id)).toEqual(after);
      await say(emptied, 'and on');
      expect(saved(id)).toEqual([...after, 'and on']);
      expect(rows().map((r) => r.title)).not.toContainEqual(expect.stringContaining('copy'));
    },
  );

  it('a call written as text that did not run in one window asks in the other too', async () => {
    const id = await chat();
    const [here, there] = [terminal(id), terminal(id)];
    await say(there, 'second');
    there.textHeldBack = 2;
    there.conversation.apply({ kind: 'append', messages: [{ role: 'user', kind: 'owner', content: 'third' }] });
    there.save();
    expect(here.textHeldBack).toBeUndefined();
    here.catchUp();
    expect(here.textHeldBack).toBe(2);
  });

  it('/compact is saved at once, so the other side takes it in and nothing splits', async () => {
    const id = await chat();
    // Long enough that /compact has something to take out.
    for (const text of ['second', 'third']) await say(terminal(id), `${text} ${'lorem ipsum '.repeat(600)}`);
    const page = client(newHub());
    await page.result('session.open', { cwd: root, resume: id });
    const s = terminal(id);
    const facts = JSON.stringify({ task: 'two questions', constraints: [], decisions: [], files: [], progress: '' });
    fake.script = [{ content: facts }];
    await page.result('command.invoke', { sessionId: id, line: '/compact' });
    expect(store.loadSessionById(id)?.summary).toContain('two questions');
    expect(await type(s, 'in the terminal')).toEqual([]);
    await page.turn(id, 'on the page');
    expect(rows()).toHaveLength(1);
    expect(saved(id).slice(-2)).toEqual(['in the terminal', 'on the page']);
  });

  describe('and /compact on a page that has not seen them', () => {
    const FACTS = JSON.stringify({ task: 'two questions', constraints: [], decisions: [], files: [], progress: '' });
    const isSummary = (r: { messages: { content: string }[] }) => r.messages.at(-1)?.content.startsWith('[compaction]');
    /** A page on a chat too short to summarize, to which a terminal then adds two long turns. */
    async function behind() {
      const id = await chat();
      const page = client(newHub());
      await page.result('session.open', { cwd: root, resume: id });
      const there = terminal(id);
      for (const text of ['second', 'third']) await say(there, `${text} ${'lorem ipsum '.repeat(600)}`);
      return { id, page };
    }

    it('show the page working for as long as the summary takes', async () => {
      const { id, page } = await behind();
      const summary = held();
      fake.responder = (r) => (isSummary(r) ? { content: FACTS, until: summary.until } : undefined);
      const isBusy = () => page.state().status.busy;
      const compacted = page.result('command.invoke', { sessionId: id, line: '/compact' });
      try {
        await waitFor(() => fake.requests.some(isSummary) || undefined, 'the summary to be asked for');
        expect(page.shown()).toHaveLength(3);
        expect(isBusy()).toBe(true);
      } finally {
        summary.release();
        await compacted;
      }
      expect(page.notices().at(-1)).toBe('Conversation summarized');
      expect(isBusy()).toBe(false);
    });

    it('count when the page asks whether there is anything to summarize', async () => {
      const { id, page } = await behind();
      const context = await page.result('session.context', { sessionId: id });
      expect(context.nothingToCompact).toBeUndefined();
      expect(page.shown()).toHaveLength(3);
      expect(page.notices().at(-1)).toMatch(/went on in another window/);
      fake.responder = (r) => (isSummary(r) ? { content: FACTS } : undefined);
      await page.result('command.invoke', { sessionId: id, line: '/compact' });
      expect(page.notices().at(-1)).toBe('Conversation summarized');
    });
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

/*
 * `quail code --worktree -c` goes on with the project's conversation in a new worktree, so one conversation is open in
 * two folders on purpose. It stays the project's: its row keeps the project's folder.
 */
describe('a conversation open in the project and in a worktree of it', { timeout: 30_000 }, () => {
  const labels = (list: readonly { label: string }[]) => list.map((c) => c.label);
  /** What `quail code -c` in the project opens. */
  const continued = (cwd: string) => store.latestSession('code', cwd)?.id;
  /** The project's window with one turn, and the worktree's window on the same conversation, as --worktree -c opens it. */
  async function bothFolders() {
    const project = terminal(undefined, 'code', true);
    await say(project, 'one');
    const row = store.loadSessionById(project.id);
    const cwd = join(project.cwd, '.quail', 'worktrees', 'w');
    mkdirSync(cwd, { recursive: true });
    const worktree = createSession({
      config: { ...config(), checkpoints: true },
      mode: 'code',
      cwd,
      savedIn: project.cwd,
      ...savedConversation(row),
    });
    await worktree.history.checkpoints();
    return { id: project.id, project, worktree };
  }

  it('is one conversation while they take turns: each has the turns of both, and rewinds its own folder', async () => {
    const { id, project, worktree } = await bothFolders();
    await type(worktree, 'two in the worktree');
    await type(project, 'three in the project');
    await type(worktree, 'four in the worktree');
    expect(rows()).toHaveLength(1);
    expect(saved(id)).toEqual(['one', 'two in the worktree', 'three in the project', 'four in the worktree']);
    expect(labels(store.loadCheckpoints(id)).sort()).toEqual([...saved(id)].sort());
    expect(labels(await worktree.history.checkpoints())).toEqual(['two in the worktree', 'four in the worktree']);
    project.catchUp();
    expect(labels(await project.history.checkpoints())).toEqual(['one', 'three in the project']);
    expect(continued(project.cwd)).toBe(id);
    expect(continued(worktree.cwd)).toBeUndefined();
  });

  it.each(['project', 'worktree'] as const)(
    'is two after turns at the same moment, the %s saving first',
    async (first) => {
      const { id, project, worktree } = await bothFolders();
      const [keeps, splits] = first === 'project' ? [project, worktree] : [worktree, project];
      let told: string[] = [];
      await say(keeps, 'said first', async () => {
        told = await say(splits, 'said second');
      });
      expect(told).toEqual([expect.stringMatching(/also went on in another window.*second copy/)]);
      const copy = splits.savedId ?? '';
      expect(
        rows()
          .map((r) => r.id)
          .sort(),
      ).toEqual([id, copy].sort());
      expect(store.loadSessionById(copy)?.cwd).toBe(splits.cwd);

      await type(worktree, 'last in the worktree');
      await type(project, 'last in the project');
      expect(rows()).toHaveLength(2);
      const [kept, second] = first === 'project' ? ['project', 'worktree'] : ['worktree', 'project'];
      expect(saved(id)).toEqual(['one', 'said first', `last in the ${kept}`]);
      expect(saved(copy)).toEqual(['one', 'said second', `last in the ${second}`]);
      // Each has the turn from before with its own, whichever folder can go back to it.
      for (const one of [id, copy]) expect(labels(store.loadCheckpoints(one)).sort()).toEqual([...saved(one)].sort());
      expect(continued(project.cwd)).toBe(project.savedId);
    },
  );

  it('does not count a file of the project, read there meanwhile, as read outside the worktree', async () => {
    const { id, project, worktree } = await bothFolders();
    writeFileSync(join(project.cwd, 'a.txt'), 'alpha');
    const read = { function: { name: 'read_file', arguments: { path: join(project.cwd, 'a.txt') } } };
    fake.script = [{ tool_calls: [read] }, { content: 'done' }];
    await say(project, 'read it');
    expect(store.loadSessionById(id)?.egress).toBe('');
    expect(worktree.catchUp()).toBeDefined();
    expect(worktree.egress.taint).toBeUndefined();

    const back = switchMode(switchMode(worktree, 'chat'), 'code');
    fake.script = [{ tool_calls: [read] }, { content: 'done' }];
    await type(project, 'read it again');
    expect(back.catchUp()).toBeDefined();
    expect(back.egress.taint).toBeUndefined();
  });
});

describe('what a save changes', () => {
  it('a model picked with nothing said since is still saved after the turns of the other side were taken in', async () => {
    const id = await chat();
    const s = terminal(id);
    s.model = 'picked';
    await say(terminal(id), 'elsewhere');
    expect(s.catchUp()).toBeDefined();
    s.save();
    expect(store.loadSessionById(id)?.model).toBe('picked');
    expect(saved(id)).toEqual(['first', 'elsewhere']);
  });

  it('a model picked elsewhere stays when nothing was picked here', async () => {
    const id = await chat();
    const s = terminal(id);
    const other = terminal(id);
    other.model = 'picked';
    await say(other, 'elsewhere');
    s.catchUp();
    s.save();
    expect(store.loadSessionById(id)?.model).toBe('picked');
  });

  it('memory reads what only the second copy says, and what both share just once', async () => {
    const id = await chat();
    const one = terminal(id);
    const other = terminal(id);
    setCapturedUpto(id, one.conversation.view.messages.length);
    await say(one, 'mine', async () => void (await say(other, 'theirs')));
    setCapturedUpto(id, one.conversation.view.messages.length);
    const source = liveSource(other);
    expect(source.id).toBe(other.savedId);
    expect(capturedUpto(source.id)).toBe(2);
    expect(capturedUpto(liveSource(one).id)).toBe(4);
  });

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
