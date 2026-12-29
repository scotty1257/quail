import { EventEmitter } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  type Engine,
  type EngineOptions,
  type EngineProcess,
  messagePortFrames,
  type ParentChannel,
  PORT_MAX_BINARY_BYTES,
  runEngineProcess,
  startEngine,
} from '../electron/engine-core';
import {
  ATTENTION_KINDS,
  asMainToEngine,
  ENGINE_SHUTDOWN_GUARD_MS,
  type EngineToMain,
  type MainToEngine,
} from '../electron/messages';
import { type Config, DEFAULTS } from '../src/config';
import { settleOnceStarted } from '../src/engine/assistant';
import type { FramePort } from '../src/engine/channel';
import { PROTOCOL } from '../src/engine/protocol';
import { holdNow } from '../src/keeper/holds';
import { keeperLockPath } from '../src/keeper/lockpath';
import type { Keeper, KeeperParts } from '../src/keeper/types';
import { CAPTURE_EXIT_MS } from '../src/memory/capture';
import * as store from '../src/store/db';
import { isLocked } from '../src/store/oslock';
import { QUAIL_VERSION } from '../src/version';
import { FakeOllama } from './fake-ollama';
import { noteUseElsewhere } from './fakes/keeper-parts';

vi.mock('../src/engine/assistant', async (real) => {
  const own = await real<typeof import('../src/engine/assistant')>();
  return { ...own, settleOnceStarted: vi.fn(own.settleOnceStarted) };
});

const fake = new FakeOllama();
const TIMEOUT_MS = 15_000;
let root = '';
let engine: Engine | undefined;
let nextId = 0;

beforeAll(async () => {
  await fake.start();
});
afterAll(() => fake.close());

beforeEach(() => {
  fake.reset();
  root = realpathSync(mkdtempSync(join(tmpdir(), 'quail-engine-root-')));
});
afterEach(async () => {
  await engine?.shutdown();
  engine = undefined;
  // The tests of this file share one database, and an engine posts the replies it holds that nobody has seen.
  for (const { id } of store.unseenSessions()) store.markSeen(id);
});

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

/**
 * The main process's side of the engine: what the engine posted, and a way to send it a message. Posted messages go
 * through structuredClone, as Electron's parentPort does, so one that can't cross the process boundary fails here.
 */
function fakeParent() {
  const posted: EngineToMain[] = [];
  let handler: (msg: MainToEngine, port?: FramePort) => void = () => {};
  const parent: ParentChannel = {
    post: (msg) => posted.push(structuredClone(msg)),
    onMessage: (fn) => {
      handler = fn;
    },
  };
  const send = (msg: MainToEngine, port?: FramePort) => handler(msg, port);
  return { parent, posted, send };
}

/** Starts an engine on the fake model with a fake voice and a fake closeDb; the test's afterEach shuts it down. */
function start(o: { config?: Config; closeDb?: () => void; startKeeper?: EngineOptions['startKeeper'] } = {}) {
  const p = fakeParent();
  const closeDb = o.closeDb ?? (() => {});
  const logged: string[] = [];
  engine = startEngine({
    config: o.config ?? testConfig(),
    parent: p.parent,
    roots: [root],
    closeDb,
    log: (text) => logged.push(text),
    startKeeper: o.startKeeper,
  });
  return { ...p, engine, logged };
}

/** A window's end of a channel, in memory: what the engine sent it, a way to send frames, and how it was closed. */
function memoryPort() {
  const received: Record<string, unknown>[] = [];
  let onMessage: (text: string, isBinary?: boolean) => void = () => {};
  const closeHandlers: (() => void)[] = [];
  const state = { closed: false, reason: undefined as string | undefined };
  const port: FramePort = {
    post: (text) => received.push(JSON.parse(text)),
    onMessage: (fn) => {
      onMessage = fn;
    },
    onClose: (fn) => {
      closeHandlers.push(fn);
    },
    close: (reason) => {
      state.closed = true;
      state.reason = reason;
      for (const fn of closeHandlers) fn();
    },
  };
  const send = (frame: unknown) => onMessage(JSON.stringify(frame));
  const hangUp = () => {
    for (const fn of closeHandlers) fn();
  };
  const events = () => received.filter((f) => f.kind === 'event');
  async function call(method: string, params: Record<string, unknown>) {
    const requestId = `r${++nextId}`;
    send({ kind: 'request', requestId, method, params });
    return waitFor(
      () => received.find((f) => f.kind === 'reply' && f.requestId === requestId),
      `the reply to ${method}`,
    ) as Promise<{ ok: boolean; result?: Record<string, unknown>; error?: { code: string } }>;
  }
  async function result(method: string, params: Record<string, unknown>) {
    const reply = await call(method, params);
    if (!reply.ok || !reply.result) throw new Error(`${method}: ${reply.error?.code}`);
    return reply.result;
  }
  return { port, received, send, hangUp, events, call, result, state };
}

const hello = {
  kind: 'hello',
  protocol: { major: PROTOCOL.major, minor: PROTOCOL.minor },
  client: { name: 'test', version: '0' },
  requires: [],
};

/** A window connected to the engine that has said hello. */
function connect(send: (msg: MainToEngine, port?: FramePort) => void) {
  const window = memoryPort();
  send({ type: 'connect' }, window.port);
  window.send(hello);
  return window;
}

async function waitFor<T>(pick: () => T | undefined, what: string): Promise<T> {
  const deadline = Date.now() + TIMEOUT_MS;
  for (;;) {
    const found = pick();
    if (found !== undefined) return found;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 5));
  }
}

function projectDir() {
  const dir = join(root, `p${++nextId}`);
  mkdirSync(dir);
  return dir;
}

/** Scripts a code-mode turn whose edit of a.txt in `cwd` waits for the owner's approval, then replies "done". */
function scriptApprovalTurn(cwd: string): void {
  writeFileSync(join(cwd, 'a.txt'), 'v1\n');
  fake.script = [
    {
      tool_calls: [
        { function: { name: 'edit_file', arguments: { path: 'a.txt', old_string: 'v1', new_string: 'v2' } } },
      ],
    },
    { content: 'done' },
  ];
}

type Attention = Extract<EngineToMain, { type: 'attention' }>;
const attentionOf = (posted: EngineToMain[]) => posted.filter((m): m is Attention => m.type === 'attention');
const kindOf = (m: Attention) => (m.controller as { kind?: string }).kind;

type Lists = Extract<EngineToMain, { type: 'conversations' }>;
const listsOf = (posted: EngineToMain[]) => posted.filter((m): m is Lists => m.type === 'conversations');

describe('the engine process', () => {
  it('posts ready with the version and the notify settings', () => {
    const config = testConfig();
    config.ui.notify = false;
    config.ui.notifyAfter = 42;
    const { posted } = start({ config });
    expect(posted).toEqual([{ type: 'ready', version: QUAIL_VERSION, notify: { on: false, afterSeconds: 42 } }]);
  });

  it('a connected port answers hello with ready and can open a conversation in a folder inside the root', async () => {
    const { send } = start();
    const window = connect(send);
    expect(window.received[0]).toMatchObject({ kind: 'ready', protocol: { major: PROTOCOL.major } });

    const cwd = projectDir();
    const opened = await window.result('session.open', { cwd, mode: 'chat' });
    expect(opened).toMatchObject({ cwd, mode: 'chat' });
    expect(typeof opened.sessionId).toBe('string');

    const outside = realpathSync(mkdtempSync(join(tmpdir(), 'quail-engine-outside-')));
    const refused = await window.call('session.open', { cwd: outside, mode: 'chat' });
    expect(refused.error?.code).toBe('untrusted');
  });

  it("a connected port is the app's own window, so it may change machine settings", async () => {
    const { send } = start();
    const window = connect(send);
    const { fields } = (await window.result('config.fields', {})) as { fields: { key: string; editable: boolean }[] };
    expect(fields.find((f) => f.key === 'autoApprove')?.editable).toBe(true);
  });

  it('an approval in a conversation with no port attached is posted as attention', async () => {
    const { send, posted, engine } = start();
    const cwd = projectDir();
    scriptApprovalTurn(cwd);
    const window = connect(send);
    const sessionId = (await window.result('session.open', { cwd, mode: 'code' })).sessionId as string;
    await window.result('turn.submit', { sessionId, text: 'edit it' });
    window.hangUp();
    expect(engine.hub.live()).toEqual([expect.objectContaining({ sessionId, clients: 0 })]);

    const asked = await waitFor(
      () => attentionOf(posted).find((m) => kindOf(m) === 'approval.requested'),
      'the approval to be posted',
    );
    expect(asked).toEqual({
      type: 'attention',
      sessionId,
      cwd,
      controller: expect.objectContaining({ kind: 'approval.requested', decisionId: expect.any(String) }),
    });
    expect(window.events().some((f) => (f.controller as { kind?: string })?.kind === 'approval.requested')).toBe(false);
  });

  it("frames that aren't attention kinds are not posted", async () => {
    const { send, posted } = start();
    fake.script = [{ content: 'Hello.' }];
    const window = connect(send);
    const sessionId = (await window.result('session.open', { cwd: projectDir(), mode: 'chat' })).sessionId as string;
    await window.result('turn.submit', { sessionId, text: 'hi' });
    await waitFor(() => attentionOf(posted).find((m) => kindOf(m) === 'turn.ended'), 'the turn to end');
    await window.result('command.invoke', { sessionId, line: '/perf' });

    const controllerKinds = window.events().map((f) => (f.controller as { kind?: string } | undefined)?.kind);
    // The window saw the streamed answer (event frames) and a command's output (a controller kind that isn't attention).
    expect(controllerKinds).toContain(undefined);
    expect(controllerKinds).toContain('command.output');
    expect(ATTENTION_KINDS).not.toContain('command.output');
    expect(new Set(posted.map((m) => m.type))).toEqual(new Set(['ready', 'attention', 'conversations']));
    expect(attentionOf(posted).map(kindOf)).toEqual(['turn.started', 'turn.ended']);
  });

  it('shutdown saves and closes every conversation, then posts closed', async () => {
    const atCloseDb: { live: number; posted: EngineToMain[] }[] = [];
    const { send, posted, engine } = start({
      closeDb: () => atCloseDb.push({ live: engine.hub.live().length, posted: [...posted] }),
    });

    fake.script = [{ content: 'Hello.' }];
    const window = connect(send);
    const chat = (await window.result('session.open', { cwd: projectDir(), mode: 'chat' })).sessionId as string;
    await window.result('turn.submit', { sessionId: chat, text: 'hi' });
    await waitFor(() => attentionOf(posted).find((m) => kindOf(m) === 'turn.ended'), 'the chat turn to end');

    const cwd = projectDir();
    scriptApprovalTurn(cwd);
    const code = (await window.result('session.open', { cwd, mode: 'code' })).sessionId as string;
    await window.result('turn.submit', { sessionId: code, text: 'edit it' });
    await waitFor(() => attentionOf(posted).find((m) => kindOf(m) === 'approval.requested'), 'the approval');
    expect(engine.hub.live()).toHaveLength(2);

    send({ type: 'shutdown' });
    await waitFor(() => posted.find((m) => m.type === 'closed'), 'closed');

    // The database closed once, after closeAll had finished: the turn waiting on its approval had been interrupted
    // and its end posted, so the main process's running count is back to zero. closed came after, and last.
    expect(atCloseDb).toHaveLength(1);
    expect(atCloseDb[0].live).toBe(0);
    const codeKinds = attentionOf(atCloseDb[0].posted)
      .filter((m) => m.sessionId === code)
      .map(kindOf);
    expect(codeKinds).toEqual(expect.arrayContaining(['turn.started', 'approval.requested', 'turn.ended']));
    expect(atCloseDb[0].posted.some((m) => m.type === 'closed')).toBe(false);
    expect(engine.hub.live()).toEqual([]);
    expect(posted.filter((m) => m.type === 'closed')).toHaveLength(1);
    expect(posted.at(-1)).toEqual({ type: 'closed' });
    const saved = (id: string) => JSON.stringify(store.loadSession(id)?.messages ?? []);
    expect(saved(chat)).toContain('Hello.');
    expect(saved(code)).toContain('edit it');
  });

  it('starts the MCP servers from its config, offers them to the pages, and stops them before closing the database', async () => {
    const steps: string[] = [];
    const config = testConfig();
    let startedWith: Config | undefined;
    const p = fakeParent();
    engine = startEngine({
      config,
      parent: p.parent,
      roots: [root],
      closeDb: () => steps.push('closeDb'),
      startMcp: (c) => {
        startedWith = c;
        return {
          ready: Promise.resolve(),
          status: () => [],
          reload: async () => [],
          applySwitches: async () => {},
          stopUnused: () => {},
          stop: () => steps.push('stop'),
        };
      },
    });
    expect(startedWith).toBe(config);
    const window = connect(p.send);
    expect(await window.result('extensions.list', {})).toMatchObject({ mcpAvailable: true, canEdit: true });
    await engine.shutdown();
    expect(steps).toEqual(['stop', 'closeDb']);
  });

  it('a second shutdown waits for the first, and closed is posted once', async () => {
    let closes = 0;
    const { posted, engine } = start({ closeDb: () => closes++ });
    await Promise.all([engine.shutdown(), engine.shutdown()]);
    await engine.shutdown();
    expect(closes).toBe(1);
    expect(posted.filter((m) => m.type === 'closed')).toHaveLength(1);
  });

  it('a port that connects once shutdown has begun is closed, not served', async () => {
    const { send, engine } = start();
    const stopping = engine.shutdown();
    const late = memoryPort();
    send({ type: 'connect' }, late.port);
    late.send(hello);
    await stopping;
    expect(late.state.closed).toBe(true);
    expect(late.received).toEqual([]);
  });

  it('a connect without a port is ignored', () => {
    const { send, posted } = start();
    expect(() => send({ type: 'connect' })).not.toThrow();
    expect(posted.map((m) => m.type)).toEqual(['ready']);
  });

  it('writes a line to engine.log when the Mac wakes, so a turn that stopped over sleep can be explained', () => {
    const { send, posted, logged } = start();
    send({ type: 'resumed' });
    expect(logged).toHaveLength(1);
    expect(logged[0]).toMatch(/^--- \d{4}-\d\d-\d\dT[\d:.]+Z The Mac woke from sleep\.\n$/);
    expect(posted.map((m) => m.type)).toEqual(['ready']);
  });
});

describe('the keeper in the app', () => {
  /** A keeper that notes what it is told, and what it was given. `end` is what its stop() waits for. */
  function fakeKeeper(end: Promise<void> = Promise.resolve()) {
    const told: string[] = [];
    const given: { config?: Config; parts?: KeeperParts } = {};
    const startKeeper = (config: Config, parts: KeeperParts): Keeper => {
      Object.assign(given, { config, parts });
      return {
        state: 'working',
        start: () => void told.push('start'),
        poke: (why) => void told.push(why),
        lookAt: (source) => void told.push(`look at ${source}`),
        async stop() {
          told.push('stop');
          await end;
          told.push('stopped');
        },
      };
    };
    return { told, given, startKeeper };
  }

  it('starts with the engine, and looks again when the Mac woke', () => {
    const { told, given, startKeeper } = fakeKeeper();
    const config = testConfig();
    const { send } = start({ config, startKeeper });
    expect(told).toEqual(['start']);
    expect(given.config).toBe(config);
    expect(given.parts?.sources.map((s) => s.name)).toContain('schedules');
    send({ type: 'resumed' });
    expect(told).toEqual(['start', 'woke']);
  });

  it('tells a window how it stands and that something changed, and hears what a window decided', async () => {
    vi.stubEnv('QUAIL_CONFIG_DIR', mkdtempSync(join(tmpdir(), 'quail-engine-config-')));
    try {
      const { given, told, startKeeper } = fakeKeeper();
      const { send } = start({ startKeeper });
      const window = connect(send);
      given.parts?.changed();
      const frame = await waitFor(() => window.received.find((f) => f.kind === 'assistant'), 'the frame');
      expect(frame).toMatchObject({ state: 'off', waiting: 0, held: 0 });

      await window.result('config.set', { key: 'assistant.on', value: true });
      expect(told).toEqual(['start', 'setting']);
      await window.result('assistant.resume', {});
      expect(told.slice(2).sort()).toEqual(['resume', 'row']);
      const { view } = await window.result('assistant.get', {});
      expect((view as { state: string }).state).toBe('working');
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('has what another quail left undone looked after once, with the assistant off too', async () => {
    const cancel = vi.fn();
    vi.mocked(settleOnceStarted).mockClear();
    vi.mocked(settleOnceStarted).mockReturnValueOnce(cancel);
    const { send, engine, logged } = start();
    const window = connect(send);
    expect(settleOnceStarted).toHaveBeenCalledOnce();
    const [{ changed, log }] = vi.mocked(settleOnceStarted).mock.calls[0];
    changed();
    await waitFor(() => window.received.find((f) => f.kind === 'assistant'), 'the frame');
    log('It could not.');
    expect(logged.join('')).toMatch(/^--- \S+ It could not\.\n$/);
    await engine.shutdown();
    expect(cancel).toHaveBeenCalledOnce();
  });

  it('writes what it says to engine.log, with nothing in it that a terminal acts on', () => {
    const { given, startKeeper } = fakeKeeper();
    const { logged } = start({ startKeeper });
    given.parts?.log('The job 1 failed: no\x1b[2J page');
    expect(logged.join('')).toMatch(/^--- \S+ The job 1 failed: no page\n$/);
  });

  it('stops before the conversations are closed, and has ended before the database is', async () => {
    const { told, startKeeper } = fakeKeeper();
    const { engine } = start({ startKeeper, closeDb: () => told.push('closeDb') });
    const closeAll = engine.hub.closeAll.bind(engine.hub);
    engine.hub.closeAll = () => {
      told.push('closeAll');
      return closeAll();
    };
    await engine.shutdown();
    expect(told).toEqual(['start', 'stop', 'stopped', 'closeAll', 'closeDb']);
  });

  it('saves the conversations while an act goes on to its end, and keeps the database open for it', async () => {
    let end = () => {};
    const { told, startKeeper } = fakeKeeper(new Promise((resolve) => (end = resolve)));
    const { engine } = start({ startKeeper, closeDb: () => told.push('closeDb') });
    const closeAll = engine.hub.closeAll.bind(engine.hub);
    engine.hub.closeAll = () => {
      told.push('closeAll');
      return closeAll();
    };
    const over = engine.shutdown();
    await waitFor(() => told.includes('closeAll') || undefined, 'the conversations to be closed');
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(told).toEqual(['start', 'stop', 'closeAll']);
    end();
    await over;
    expect(told).toEqual(['start', 'stop', 'closeAll', 'stopped', 'closeDb']);
  });

  it('counts the time since a conversation last worked, and none while one does', async () => {
    const { given, startKeeper } = fakeKeeper();
    const { engine } = start({ startKeeper });
    const idle = () => given.parts?.idleMs() ?? -1;
    const began = Date.now();
    const now = vi.spyOn(Date, 'now');
    try {
      now.mockReturnValue(began + 5 * 60_000);
      expect(idle()).toBeGreaterThan(4 * 60_000);
      expect(idle()).toBeLessThan(6 * 60_000);

      const lists = vi.spyOn(engine.hub, 'lists');
      const none = { waiting: [], running: [], unseen: [] };
      const one = { sessionId: 'a', title: null, cwd: root };
      lists.mockReturnValue({ ...none, running: [one] });
      expect(idle()).toBe(0);
      now.mockReturnValue(began + 8 * 60_000);
      expect(idle()).toBe(0);
      // It waits for the owner, so the model is free.
      lists.mockReturnValue({ ...none, waiting: [one] });
      now.mockReturnValue(began + 9 * 60_000);
      expect(idle()).toBe(0);
      now.mockReturnValue(began + 10 * 60_000);
      expect(idle()).toBe(60_000);
    } finally {
      vi.restoreAllMocks();
    }
  });

  it('counts what another quail does with a model too', () => {
    vi.stubEnv('QUAIL_DATA_DIR', mkdtempSync(join(tmpdir(), 'quail-engine-data-')));
    const { given, startKeeper } = fakeKeeper();
    start({ startKeeper });
    const began = Date.now();
    const now = vi.spyOn(Date, 'now').mockReturnValue(began + 5 * 60_000);
    try {
      expect(given.parts?.idleMs()).toBeGreaterThan(4 * 60_000);
      noteUseElsewhere(began + 4 * 60_000);
      expect(given.parts?.idleMs()).toBe(0);
    } finally {
      now.mockRestore();
      vi.unstubAllEnvs();
    }
  });

  it('works as soon as a window switches the assistant on, and no longer once one switches it off', async () => {
    vi.stubEnv('QUAIL_CONFIG_DIR', mkdtempSync(join(tmpdir(), 'quail-engine-config-')));
    vi.stubEnv('QUAIL_STATE_DIR', mkdtempSync(join(tmpdir(), 'quail-engine-state-')));
    try {
      const { send } = start();
      const window = connect(send);
      const isAtWork = () => existsSync(keeperLockPath()) && isLocked(keeperLockPath());
      expect(isAtWork()).toBe(false);
      await window.result('config.set', { key: 'assistant.on', value: true });
      await waitFor(() => isAtWork() || undefined, 'the keeper to take its lock');
      await window.result('config.set', { key: 'assistant.on', value: false });
      await waitFor(() => !isAtWork() || undefined, 'the keeper to let go of its lock');
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('lets no hold run out while nobody has said where the owner is', () => {
    const { given, startKeeper } = fakeKeeper();
    start({ startKeeper });
    const now = Date.now();
    expect(holdNow(now, now, false, given.parts?.presence())).toBe('wait');
  });

  it('takes no lock and watches nothing while the assistant is off, as it is by default', async () => {
    start();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(existsSync(keeperLockPath())).toBe(false);
  });
});

describe('the lists of conversations the engine tells the main process', () => {
  /** A chat in a folder of its own with one message sent, and the folder. */
  async function chat(window: ReturnType<typeof connect>, text: string) {
    const cwd = projectDir();
    const sessionId = (await window.result('session.open', { cwd, mode: 'chat' })).sessionId as string;
    await window.result('turn.submit', { sessionId, text });
    return { sessionId, cwd };
  }
  const latest = (posted: EngineToMain[]) => listsOf(posted).at(-1);
  const unseenTitles = (posted: EngineToMain[]) => latest(posted)?.unseen.map((c) => c.title);

  it('names each that runs, waits or holds a reply nobody has seen, once and with no window open', async () => {
    const { send, posted } = start();
    const window = connect(send);
    const cwd = projectDir();
    scriptApprovalTurn(cwd);
    const sessionId = (await window.result('session.open', { cwd, mode: 'code' })).sessionId as string;
    await window.result('turn.submit', { sessionId, text: 'edit a.txt' });
    window.hangUp();

    const row = { sessionId, title: 'edit a.txt', cwd };
    const waits = await waitFor(() => listsOf(posted).find((m) => m.waiting.length > 0), 'it to wait');
    expect(waits).toEqual({ type: 'conversations', waiting: [row], running: [], unseen: [] });
    // It ran before it waited, and the title of its first message was known by then.
    expect(listsOf(posted)).toContainEqual({ type: 'conversations', waiting: [], running: [row], unseen: [] });

    const back = connect(send);
    await back.result('session.attach', { sessionId, afterSeq: 0 });
    const asked = await waitFor(
      () => attentionOf(posted).find((m) => kindOf(m) === 'approval.requested')?.controller,
      'the approval',
    );
    const { decisionId } = asked as { decisionId: string };
    await back.result('decision.answer', { sessionId, decisionId, answer: 'yes' });
    back.hangUp();
    const unseen = await waitFor(() => listsOf(posted).find((m) => m.unseen.length > 0), 'the mark');
    expect(unseen).toEqual({ type: 'conversations', waiting: [], running: [], unseen: [row] });
  });

  it('posts them only when one of them or a title changed, however much a turn streams', async () => {
    const { send, posted } = start();
    fake.script = [{ content: 'One two three four five six seven eight nine ten.' }];
    const window = connect(send);
    const { sessionId, cwd } = await chat(window, 'count');
    window.hangUp();
    await waitFor(() => (latest(posted)?.unseen.length ? true : undefined), 'the mark');
    const lists = listsOf(posted).map((m) => JSON.stringify(m));
    expect(lists.filter((m, i) => m === lists[i - 1])).toEqual([]);
    expect(latest(posted)?.unseen).toEqual([{ sessionId, title: 'count', cwd }]);
    expect(lists.length).toBeLessThanOrEqual(4);
  });

  it('says nothing of the moment between a turn and the queued message that starts after it', async () => {
    const { send, posted } = start();
    let release = () => {};
    const until = new Promise<void>((r) => {
      release = r;
    });
    fake.script = [{ first: 'One ', content: 'two.', until }, { content: 'Three.' }];
    const window = connect(send);
    const { sessionId } = await chat(window, 'first');
    await window.result('turn.submit', { sessionId, text: 'second', queue: true });
    release();
    await waitFor(() => (latest(posted)?.unseen.length ? true : undefined), 'the mark');
    expect(attentionOf(posted).filter((m) => kindOf(m) === 'turn.ended')).toHaveLength(2);
    expect(listsOf(posted).map((m) => [m.running.length, m.unseen.length])).toEqual([
      [1, 0],
      [0, 0],
      [0, 1],
    ]);
  });

  it('follows a rename and a delete of one that is only saved', async () => {
    const { send, posted } = start();
    fake.script = [{ content: 'Hello.' }];
    const { sessionId } = await chat(connect(send), 'hello there');
    await waitFor(() => (unseenTitles(posted)?.length ? true : undefined), 'the mark');

    const window = connect(send);
    await window.result('session.close', { sessionId }).catch(() => {});
    await window.result('sessions.rename', { sessionId, title: 'Greetings' });
    await waitFor(() => (unseenTitles(posted)?.[0] === 'Greetings' ? true : undefined), 'the new title');
    await window.result('sessions.delete', { sessionIds: [sessionId] });
    await waitFor(() => (latest(posted)?.unseen.length === 0 ? true : undefined), 'it to go');
    expect(latest(posted)).toEqual({ type: 'conversations', waiting: [], running: [], unseen: [] });
  });

  it('puts the newest reply first, also when its conversation was marked already', async () => {
    const { send, posted } = start();
    fake.script = [{ content: 'One.' }, { content: 'Two.' }, { content: 'Three.' }];
    const window = connect(send);
    const first = await chat(window, 'first');
    await waitFor(() => (unseenTitles(posted)?.length === 1 ? true : undefined), 'the first mark');
    await chat(window, 'second');
    await waitFor(() => (unseenTitles(posted)?.join() === 'second,first' ? true : undefined), 'the second mark');
    await window.result('turn.submit', { sessionId: first.sessionId, text: 'again' });
    window.hangUp();
    await waitFor(() => (unseenTitles(posted)?.join() === 'first,second' ? true : undefined), 'the new order');
  }, 15_000);

  it('drops one from New reply when a page says it was seen', async () => {
    const { send, posted } = start();
    fake.script = [{ content: 'Hello.' }];
    const window = connect(send);
    const { sessionId } = await chat(window, 'hi');
    await waitFor(() => (unseenTitles(posted)?.length ? true : undefined), 'the mark');
    await window.result('sessions.seen', { sessionId });
    await waitFor(() => (latest(posted)?.unseen.length === 0 ? true : undefined), 'the mark to go');
  });

  it('posts what an earlier engine left unseen, after ready', async () => {
    const first = start();
    fake.script = [{ content: 'Hello.' }];
    const { sessionId, cwd } = await chat(connect(first.send), 'before the restart');
    await waitFor(() => attentionOf(first.posted).find((m) => kindOf(m) === 'turn.ended'), 'the turn to end');
    await engine?.shutdown();

    const { posted } = start();
    expect(posted.slice(1)).toEqual([
      {
        type: 'conversations',
        waiting: [],
        running: [],
        unseen: [{ sessionId, title: 'before the restart', cwd }],
      },
    ]);
  });
});

describe("the engine's own process", () => {
  /** A fake of the engine's process: its exits, and a way to send it SIGTERM. */
  function fakeProcess() {
    const exits: number[] = [];
    let terminate = () => {};
    const proc: EngineProcess = {
      exit: (code) => void exits.push(code),
      onTerminate: (fn) => {
        terminate = fn;
      },
    };
    return { proc, exits, terminate: () => terminate() };
  }

  function run(o: { closeDb?: () => void; guardMs?: number } = {}) {
    const p = fakeParent();
    const f = fakeProcess();
    engine = runEngineProcess(
      { config: testConfig(), parent: p.parent, roots: [root], closeDb: o.closeDb ?? (() => {}) },
      f.proc,
      o.guardMs,
    );
    return { ...p, ...f };
  }

  it('saves, posts closed and exits through process.exit on a shutdown from the main process', async () => {
    const r = run();
    r.send({ type: 'shutdown' });
    await waitFor(() => (r.exits.length ? true : undefined), 'the exit');
    expect(r.posted.at(-1)).toEqual({ type: 'closed' });
    expect(r.exits).toEqual([0]);
  });

  it('takes the same way out on SIGTERM, so the exit handlers stop background jobs and servers', async () => {
    let dbClosed = false;
    const r = run({ closeDb: () => (dbClosed = true) });
    r.terminate();
    await waitFor(() => (r.exits.length ? true : undefined), 'the exit');
    expect(dbClosed).toBe(true);
    expect(r.posted.at(-1)).toEqual({ type: 'closed' });
    expect(r.exits).toEqual([0]);
  });

  it('exits anyway once the guard runs out while a save hangs', async () => {
    const r = run({ closeDb: () => {}, guardMs: 50 });
    const hanging = new Promise<void>(() => {});
    if (!engine) throw new Error('no engine');
    engine.hub.closeAll = () => hanging;
    r.terminate();
    await waitFor(() => (r.exits.length ? true : undefined), 'the guard exit');
    expect(r.exits[0]).toBe(0);
    expect(r.posted.some((m) => m.type === 'closed')).toBe(false);
    // The afterEach shutdown would wait on the hanging save.
    engine = undefined;
  });

  it('exits at once when told to, even while a save hangs, so the exit handlers still run', async () => {
    const r = run();
    if (!engine) throw new Error('no engine');
    engine.hub.closeAll = () => new Promise<void>(() => {});
    r.send({ type: 'shutdown' });
    r.send({ type: 'exit' });
    expect(r.exits).toEqual([1]);
    engine = undefined;
  });

  it('gives a shutdown five seconds for saving, after the time a last memory capture may take', () => {
    expect(ENGINE_SHUTDOWN_GUARD_MS).toBe(CAPTURE_EXIT_MS + 5_000);
  });
});

describe("the engine's messages from the main process", () => {
  it('reads connect, shutdown, exit and resumed, and refuses anything else', () => {
    expect(asMainToEngine({ type: 'connect' })).toEqual({ type: 'connect' });
    expect(asMainToEngine({ type: 'shutdown' })).toEqual({ type: 'shutdown' });
    expect(asMainToEngine({ type: 'exit' })).toEqual({ type: 'exit' });
    expect(asMainToEngine({ type: 'resumed', extra: 1 })).toEqual({ type: 'resumed' });
    for (const bad of [undefined, null, 'connect', 42, [], {}, { type: 'quit' }, { type: 7 }]) {
      expect(asMainToEngine(bad)).toBeUndefined();
    }
  });

  it('sets the keys an env message carries in its environment, and deletes a null', () => {
    const p = fakeParent();
    const env: Record<string, string | undefined> = { BRAVE_API_KEY: 'old', PATH: '/bin' };
    engine = startEngine({ config: testConfig(), parent: p.parent, roots: [root], closeDb: () => {}, env });
    p.send({ type: 'env', vars: { BRAVE_API_KEY: null, NVIDIA_API_KEY: 'nv' } });
    expect(env).toEqual({ NVIDIA_API_KEY: 'nv', PATH: '/bin' });
  });
});

/** Stands in for Electron's MessagePortMain: an emitter with postMessage, start and close. */
class FakeMainPort extends EventEmitter {
  posted: unknown[] = [];
  started = false;
  closed = false;
  postMessage(message: unknown) {
    this.posted.push(message);
  }
  start() {
    this.started = true;
  }
  close() {
    this.closed = true;
  }
}

describe("a window's message port as a frame port", () => {
  it('passes text through, and anything else as binary so the channel refuses it', () => {
    const main = new FakeMainPort();
    const port = messagePortFrames(main);
    const got: [string, boolean | undefined][] = [];
    port.onMessage((text, isBinary) => got.push([text, isBinary]));
    expect(main.started).toBe(true);
    main.emit('message', { data: '{"kind":"hello"}', ports: [] });
    main.emit('message', { data: { kind: 'hello' }, ports: [] });
    main.emit('message', { data: new Uint8Array([1, 2]), ports: [] });
    expect(got).toEqual([
      ['{"kind":"hello"}', undefined],
      ['', true],
      ['', true],
    ]);
    port.post('{"kind":"ready"}');
    expect(main.posted).toEqual(['{"kind":"ready"}']);
  });

  it('posts binary to the window as an ArrayBuffer of exactly its bytes, up to its limit', () => {
    const main = new FakeMainPort();
    const port = messagePortFrames(main);
    expect(port.maxBinaryBytes).toBe(PORT_MAX_BINARY_BYTES);
    const whole = new Uint8Array([9, 1, 2, 3, 4, 9]);
    port.postBinary?.(whole.subarray(1, 5));
    expect(main.posted).toHaveLength(1);
    const sent = main.posted[0] as ArrayBuffer;
    expect(sent).toBeInstanceOf(ArrayBuffer);
    expect([...new Uint8Array(sent)]).toEqual([1, 2, 3, 4]);
    port.close();
    port.postBinary?.(whole);
    expect(main.posted).toHaveLength(1);
  });

  it('closing it runs the close handlers once, even when the other end then disconnects', () => {
    const main = new FakeMainPort();
    const port = messagePortFrames(main);
    let closes = 0;
    port.onClose(() => closes++);
    port.close('Too many invalid frames.');
    expect(main.closed).toBe(true);
    expect(closes).toBe(1);
    main.emit('close');
    expect(closes).toBe(1);
    port.post('{"kind":"log"}');
    expect(main.posted).toEqual([]);
  });

  it('the other end disconnecting runs the close handlers once', () => {
    const main = new FakeMainPort();
    const port = messagePortFrames(main);
    let closes = 0;
    port.onClose(() => closes++);
    main.emit('close');
    port.close();
    expect(closes).toBe(1);
  });
});
