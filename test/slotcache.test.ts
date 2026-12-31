import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Message } from 'ollama';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgentEvent, Session } from '../src/agent/session';
import { type Config, DEFAULTS } from '../src/config';
import { savedConversation } from '../src/interaction/lifecycle';
import { llamaLogPath } from '../src/llm/llamalog';
import { DEFAULT_PROVIDERS, localProvider, setProviders } from '../src/llm/providers';
import { pruneSlotFiles, SLOT_FILES_KEPT, sessionSlot, singleSlot, slotFile } from '../src/llm/slotcache';
import { llamaServerArgv } from '../src/models/llamastart';
import { forgetServersSeen } from '../src/models/seen';
import { slotsDir } from '../src/paths';
import { type LoadedSession, loadSessionById } from '../src/store/db';
import { FakeOpenAI } from './fake-openai';

/** quail's own llama-server router (the fake), with one model whose GGUF is a temp file. */
const llama = new FakeOpenAI('llama');
const gguf = join(mkdtempSync(join(tmpdir(), 'quail-gguf-')), 'ornith.gguf');
let port = 0;

type Ensure = typeof import('../src/models/llamastart').ensureLlamaServer;
/** How quail starts the server: `ensure` when a test sets it (it brings the fake back up), else for real. */
const start = vi.hoisted(() => ({ ensure: undefined as Ensure | undefined }));
vi.mock('../src/models/llamastart', async (importOriginal) => {
  const real = await importOriginal<typeof import('../src/models/llamastart')>();
  const ensureLlamaServer: Ensure = (...args) => (start.ensure ?? real.ensureLlamaServer)(...args);
  return { ...real, ensureLlamaServer };
});

beforeAll(async () => {
  await llama.start();
  port = Number(new URL(llama.base).port);
});
afterAll(() => llama.close());
beforeEach(() => {
  writeFileSync(gguf, 'weights');
  mkdirSync(slotsDir(), { recursive: true, mode: 0o700 });
  llama.routerModels = [{ id: 'ornith-35b-gguf', status: 'loaded', path: gguf }];
  llama.slotSavePath = slotsDir();
});
afterEach(() => {
  setProviders(DEFAULT_PROVIDERS);
  llama.reset();
  start.ensure = undefined;
  forgetServersSeen();
  rmSync(slotsDir(), { recursive: true, force: true });
});

function config(local: Partial<Config['local']> = {}): Config {
  const c: Config = {
    ...structuredClone(DEFAULTS),
    grounding: 'off',
    checkpoints: false,
    local: { ...DEFAULTS.local, port, start: false, ...local },
  };
  c.providers = { ...c.providers, local: localProvider(port) };
  setProviders(c.providers);
  return c;
}

async function session(
  c = config(),
  model = 'local/ornith-35b-gguf',
  messages?: Message[],
  mode: 'chat' | 'code' = 'chat',
): Promise<Session> {
  const { createSession } = await import('../src/modes');
  const cwd = mkdtempSync(join(tmpdir(), 'quail-proj-'));
  return createSession({ config: c, mode, cwd, model, messages });
}

/** The conversation saved as `row`, opened in another window. */
async function savedSession(row: LoadedSession, cwd: string): Promise<Session> {
  const { createSession } = await import('../src/modes');
  return createSession({
    config: config(),
    mode: 'chat',
    cwd,
    model: 'local/ornith-35b-gguf',
    ...savedConversation(row),
  });
}

async function run(s: Session, input: string, signal: AbortSignal = new AbortController().signal) {
  const evs: AgentEvent[] = [];
  for await (const e of s.run(input, { signal, approve: async () => 'yes' })) evs.push(e);
  return evs;
}

const actions = () => llama.slotActions.map((a) => a.action);
const metrics = (evs: AgentEvent[]) =>
  evs.flatMap((e) => (e.type === 'assistant' ? [{ ...e.stats.metrics, seconds: e.stats.seconds }] : []));

/** Runs `act` with the first question which models the server has refused, as when nothing listens there yet. */
async function firstListRefused(act: () => Promise<void>) {
  const real = globalThis.fetch;
  let refused = false;
  const spy = vi.spyOn(globalThis, 'fetch').mockImplementation((input, init) => {
    if (!refused && String(input).endsWith('/v1/models')) {
      refused = true;
      return Promise.reject(new TypeError('fetch failed'));
    }
    return real(input, init);
  });
  try {
    await act();
  } finally {
    spy.mockRestore();
  }
  expect(refused).toBe(true);
}

describe('the prompt cache on disk', () => {
  it('saves the slot once, after the first reply, when there is no file yet', async () => {
    const s = await session();
    llama.script = [{ content: 'one' }, { content: 'two' }];
    await run(s, 'hi');
    await run(s, 'again');
    expect(actions()).toEqual(['save']);
    const [save] = llama.slotActions;
    expect(save.slot).toBe('0');
    expect(save.chatsBefore).toBe(1);
    expect(save.body).toMatchObject({
      model: 'ornith-35b-gguf',
      filename: expect.stringMatching(/^[0-9a-f]{64}\.bin$/),
    });
    expect(existsSync(join(slotsDir(), String(save.body.filename)))).toBe(true);
  });

  it('keeps no conversation with money records there', async () => {
    const s = await session();
    s.egress.holdMoney();
    llama.script = [{ content: 'one' }];
    await run(s, 'hi');
    expect(actions()).toEqual([]);
  });

  it('still saves when the server was not up yet at the restore (quail starts it for the first request)', async () => {
    llama.script = [{ content: 'one' }];
    await firstListRefused(async () => void (await run(await session(), 'hi')));
    expect(actions()).toEqual(['save']);
    expect(existsSync(join(slotsDir(), String(llama.slotActions[0].body.filename)))).toBe(true);
  });

  it("restores the saved slot before the next session's first request, and doesn't save it again", async () => {
    llama.script = [{ content: 'one' }];
    await run(await session(), 'hi');
    const saved = llama.slotActions[0].body.filename;
    llama.reset();
    llama.script = [{ content: 'two' }, { content: 'three' }];
    const s = await session();
    await run(s, 'a different question');
    await run(s, 'and another');
    expect(actions()).toEqual(['restore']);
    expect(llama.slotActions[0]).toMatchObject({
      slot: '0',
      chatsBefore: 0,
      body: { model: 'ornith-35b-gguf', filename: saved },
    });
  });

  it('restores the file of the day before: the date is not in the prompt', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(new Date('2026-03-01T12:00:00'));
      llama.script = [{ content: 'one' }];
      await run(await session(), 'hi');
      const saved = llama.slotActions[0].body.filename;
      llama.reset();
      vi.setSystemTime(new Date('2026-03-02T12:00:00'));
      llama.script = [{ content: 'two' }];
      await run(await session(), 'good morning');
      expect(actions()).toEqual(['restore']);
      expect(llama.slotActions[0].body.filename).toBe(saved);
    } finally {
      vi.useRealTimers();
    }
  });

  describe('a restore that had to load the model', () => {
    const LOAD_MS = 300;
    /** The model leaves the router's memory with a slot saved for it. */
    async function savedAndUnloaded() {
      llama.script = [{ content: 'one' }];
      await run(await session(), 'hi');
      llama.reset();
      llama.loadDelayMs = LOAD_MS;
      llama.routerModels![0].status = 'unloaded';
    }
    afterEach(() => {
      llama.loadDelayMs = 20;
    });

    it("counts the load in the first request's times, and in no other's", async () => {
      await savedAndUnloaded();
      llama.script = [{ content: 'two' }, { content: 'three' }];
      const s = await session();
      const [first] = metrics(await run(s, 'a different question'));
      const [second] = metrics(await run(s, 'and another'));
      expect(actions()).toEqual(['restore']);
      expect(first.reloaded).toBe(true);
      expect(first.loadMs).toBeGreaterThan(LOAD_MS * 0.8);
      expect(first.ttftMs).toBeGreaterThanOrEqual(first.loadMs);
      expect(first.wallMs).toBeGreaterThanOrEqual(first.ttftMs);
      expect(first.seconds).toBe(first.wallMs / 1000);
      expect(second).toMatchObject({ reloaded: false, loadMs: 0 });
      expect(second.ttftMs).toBeLessThan(LOAD_MS * 0.8);
    });

    it('counts it in the first request of a turn with several', async () => {
      llama.script = [{ content: 'one' }];
      await run(await session(config(), undefined, undefined, 'code'), 'hi');
      llama.reset();
      llama.loadDelayMs = LOAD_MS;
      llama.routerModels![0].status = 'unloaded';
      const list = { tool_calls: [{ function: { name: 'list_dir', arguments: { path: '.' } } }] };
      llama.script = [list, { content: 'done' }];
      const requests = metrics(await run(await session(config(), undefined, undefined, 'code'), 'look around'));
      expect(actions()).toEqual(['restore']);
      expect(requests.map((m) => m.reloaded)).toEqual([true, false]);
      expect(requests[1].loadMs).toBe(0);
      expect(requests[1].ttftMs).toBeLessThan(LOAD_MS * 0.8);
    });

    it("isn't counted in a later turn when the first one was stopped", async () => {
      await savedAndUnloaded();
      llama.script = [{ hang: true }, { content: 'three' }];
      const s = await session();
      const stop = new AbortController();
      const stopped = (async () => {
        for await (const _ of s.run('a different question', { signal: stop.signal, approve: async () => 'yes' }));
      })();
      await vi.waitFor(() => expect(llama.requests).toHaveLength(1), { timeout: 5000 });
      stop.abort();
      await stopped.catch(() => {});
      const [next] = metrics(await run(s, 'and another'));
      expect(next).toMatchObject({ reloaded: false, loadMs: 0 });
    });

    it('is no load when the model was there', async () => {
      await savedAndUnloaded();
      llama.routerModels![0].status = 'loaded';
      llama.script = [{ content: 'two' }];
      const [first] = metrics(await run(await session(), 'a different question'));
      expect(actions()).toEqual(['restore']);
      expect(first).toMatchObject({ reloaded: false, loadMs: 0 });
    });
  });

  describe('when llama-server is not running and the first message starts it', () => {
    const LOAD_MS = 300;
    const starts = vi.fn<Ensure>();
    /** The server goes away, and comes back when quail starts it. */
    function goesDown() {
      llama.reset();
      llama.close();
      starts.mockReset().mockImplementation(async () => {
        await llama.start(port);
      });
      start.ensure = starts;
    }
    /** A slot saved for chat mode by an earlier conversation. */
    async function saved() {
      llama.script = [{ content: 'one' }];
      await run(await session(), 'hi');
      expect(actions()).toEqual(['save']);
    }
    const starting = () => session(config({ start: true }));

    it('restores the saved slot once it is up, before the request that is answered', async () => {
      await saved();
      const s = await starting();
      goesDown();
      llama.loadDelayMs = LOAD_MS;
      llama.routerModels![0].status = 'unloaded';
      llama.script = [{ content: 'good morning' }];
      try {
        const evs = await run(s, 'a different question');
        expect(starts).toHaveBeenCalledTimes(1);
        expect(actions()).toEqual(['restore']);
        expect(llama.slotActions[0].chatsBefore).toBe(0);
        expect(llama.requests).toHaveLength(1);
        expect(s.conversation.view.messages.at(-1)).toMatchObject({ role: 'assistant', content: 'good morning' });
        const [first] = metrics(evs);
        expect(first.reloaded).toBe(true);
        expect(first.loadMs).toBeGreaterThan(LOAD_MS * 0.8);
        expect(evs.flatMap((e) => (e.type === 'notice' ? [e.text] : []))).toEqual(['Starting llama-server…']);
      } finally {
        llama.loadDelayMs = 20;
      }
    });

    it('saves the slot once when there is no file yet', async () => {
      const s = await starting();
      goesDown();
      llama.script = [{ content: 'one' }, { content: 'two' }];
      await run(s, 'hi');
      await run(s, 'again');
      expect(starts).toHaveBeenCalledTimes(1);
      expect(actions()).toEqual(['save']);
    });

    it('restores with the next message when Stop ended the wait for it', async () => {
      await saved();
      const s = await starting();
      goesDown();
      starts.mockImplementation(
        (_local, o) => new Promise((resolve) => o?.signal?.addEventListener('abort', () => resolve())),
      );
      const stop = new AbortController();
      const stopped = expect(run(s, 'hi', stop.signal)).rejects.toMatchObject({ name: 'AbortError' });
      await vi.waitFor(() => expect(starts).toHaveBeenCalled());
      stop.abort();
      await stopped;
      await llama.start(port);
      llama.script = [{ content: 'two' }];
      await run(s, 'hello?');
      expect(actions()).toEqual(['restore']);
      expect(s.conversation.view.messages.at(-1)).toMatchObject({ role: 'assistant', content: 'two' });
    });

    it('loads nothing for a model that the owner has left meanwhile', async () => {
      await saved();
      const s = await session();
      goesDown();
      await expect(run(s, 'hi')).rejects.toThrow(/Can't reach/);
      await llama.start(port);
      llama.routerModels!.push({ id: 'other', status: 'loaded', path: gguf });
      s.model = 'local/other';
      llama.script = [{ content: 'two' }];
      await run(s, 'hello?');
      expect(actions()).toEqual([]);
    });

    it('never replaces the slot of a conversation that has a reply', async () => {
      const s = await starting();
      llama.script = [{ content: 'one' }];
      await firstListRefused(async () => void (await run(s, 'hi')));
      expect(actions()).toEqual(['save']);
      goesDown();
      llama.script = [{ content: 'two' }];
      await run(s, 'again');
      expect(starts).toHaveBeenCalledTimes(1);
      expect(actions()).toEqual([]);
    });

    it('never replaces the slot of a conversation that another window went on with', async () => {
      await saved();
      const s = await session();
      goesDown();
      await expect(run(s, 'hi')).rejects.toThrow(/Can't reach/);
      await llama.start(port);
      const row = loadSessionById(s.savedId!)!;
      const other = await savedSession(row, s.cwd);
      llama.script = [{ content: 'two' }, { content: 'three' }];
      await run(other, 'hello?');
      expect(llama.requests).toHaveLength(1);
      expect(s.catchUp()).toBeDefined();
      llama.slotActions = [];
      await run(s, 'and here');
      expect(s.conversation.view.messages.at(-1)).toMatchObject({ role: 'assistant', content: 'three' });
      expect(actions()).toEqual([]);
    });

    it('never replaces the slot of a conversation whose first message the server had begun to read', async () => {
      await saved();
      llama.reset();
      const s = await session();
      const stop = new AbortController();
      const reports = Array.from({ length: 40 }, (_, i) => ({
        total: 90_000,
        cache: 0,
        processed: (i + 1) * 1000,
        time_ms: (i + 1) * 100,
      }));
      llama.script = [{ reading: { reports, everyMs: 100, ends: 'hang' } }, { content: 'two' }];
      await firstListRefused(async () => {
        const evs = s.run('a long message', { signal: stop.signal, approve: async () => 'yes' });
        const stopped = (async () => {
          for await (const e of evs) if (e.type === 'reading') stop.abort();
        })();
        await expect(stopped).rejects.toMatchObject({ name: 'AbortError' });
      });
      await run(s, 'hello?');
      expect(actions()).not.toContain('restore');
    });

    it('tries a restore that the server refused only once', async () => {
      await saved();
      const s = await starting();
      llama.reset();
      starts.mockReset().mockResolvedValue(undefined);
      start.ensure = starts;
      llama.slotError = { status: 400, message: 'Unable to restore slot: invalid slot save file' };
      llama.script = [{ dropConnection: true }, { content: 'back again' }];
      await run(s, 'hi');
      expect(starts).toHaveBeenCalledTimes(1);
      expect(actions()).toEqual(['restore', 'save']);
    });
  });

  it('restores again for a new conversation in the same session (/new)', async () => {
    llama.script = [{ content: 'one' }];
    await run(await session(), 'hi');
    llama.reset();
    const s = await session();
    llama.script = [{ content: 'two' }, { content: 'three' }];
    await run(s, 'hi');
    s.clear();
    await run(s, 'hello');
    expect(actions()).toEqual(['restore', 'restore']);
  });

  it('ignores a failed restore without a notice, and notes it in llama-server.log', async () => {
    llama.script = [{ content: 'one' }];
    await run(await session(), 'hi');
    llama.reset();
    llama.slotError = { status: 400, message: 'Unable to restore slot: invalid slot save file' };
    llama.script = [{ content: 'still answered' }];
    const s = await session();
    const evs = await run(s, 'hi');
    expect(actions()).toEqual(['restore', 'save']);
    expect(evs.filter((e) => e.type === 'notice')).toEqual([]);
    expect(s.conversation.view.messages.at(-1)).toMatchObject({ role: 'assistant', content: 'still answered' });
    expect(readFileSync(llamaLogPath(), 'utf8')).toMatch(/slot cache .*restore for ornith-35b-gguf failed: 400/);
  });

  it('sends nothing when [local] slotCache is off', async () => {
    llama.script = [{ content: 'one' }];
    await run(await session(config({ slotCache: false })), 'hi');
    expect(llama.slotActions).toEqual([]);
  });

  it("sends nothing when the server doesn't save slots in quail's folder (an older server, another data folder)", async () => {
    llama.slotSavePath = mkdtempSync(join(tmpdir(), 'quail-other-slots-'));
    llama.script = [{ content: 'one' }];
    await run(await session(), 'hi');
    llama.slotSavePath = undefined;
    llama.script = [{ content: 'two' }];
    await run(await session(), 'hi');
    expect(llama.slotActions).toEqual([]);
  });

  it('does not restore a cache saved for a GGUF that has changed since', async () => {
    llama.script = [{ content: 'one' }];
    await run(await session(), 'hi');
    writeFileSync(gguf, 'other weights, another quant');
    llama.reset();
    llama.script = [{ content: 'two' }];
    await run(await session(), 'hi');
    expect(actions()).toEqual(['save']);
  });

  it('leaves a resumed conversation alone: the slot may still hold all of it', async () => {
    llama.script = [{ content: 'one' }];
    await run(await session(), 'hi');
    llama.reset();
    const saved: Message[] = [
      { role: 'user', content: 'hi', kind: 'owner' } as Message,
      { role: 'assistant', content: 'one' },
    ];
    llama.script = [{ content: 'two' }];
    await run(await session(config(), 'local/ornith-35b-gguf', saved), 'and then?');
    expect(llama.slotActions).toEqual([]);
  });

  it("leaves a subagent's shared slot alone", async () => {
    const parent = await session();
    const child = await session();
    child.inheritPrefix(parent);
    llama.script = [{ content: 'child' }];
    await run(child, 'look this up');
    expect(llama.slotActions).toEqual([]);
  });

  it('applies only to a local/… model on quail own server, with one slot', () => {
    expect(sessionSlot(config(), 'local/ornith-35b-gguf')).toBeDefined();
    expect(sessionSlot(config(), 'openrouter/qwen/qwen3-coder')).toBeUndefined();
    expect(sessionSlot(config(), 'qwen3.5:4b')).toBeUndefined();
    expect(sessionSlot(config({ args: ['-np', '2', '--jinja'] }), 'local/ornith-35b-gguf')).toBeUndefined();
    expect(sessionSlot(config({ args: ['-np', '1', '--slot-save-path', '/x'] }), 'local/x')).toBeUndefined();
    const own = config();
    own.providers.local = { ...localProvider(port), baseUrl: 'http://127.0.0.1:9999/v1' };
    expect(sessionSlot(own, 'local/ornith-35b-gguf')).toBeUndefined();
  });

  it('creates the slot folder private (0700) when it starts the server', async () => {
    const { ensureLlamaServer } = await import('../src/models/llamastart');
    const models = mkdtempSync(join(tmpdir(), 'quail-models-'));
    const local = { ...DEFAULTS.local, models, port: 1, start: true };
    // A fake spawn that never answers: the start times out, the folder is made before the spawn.
    await ensureLlamaServer(local, {
      findBin: () => '/bin/true',
      spawn: (() => ({ on() {}, unref() {} })) as never,
      timeoutMs: 1,
      pollMs: 1,
    }).catch(() => {});
    expect(statSync(slotsDir()).mode & 0o777).toBe(0o700);
  });
});

describe('the slot files', () => {
  it('are named by the model and the prefix', () => {
    expect(slotFile('prefix', 'a')).toMatch(/^[0-9a-f]{64}\.bin$/);
    expect(slotFile('prefix', 'a')).toBe(slotFile('prefix', 'a'));
    expect(slotFile('prefix', 'a')).not.toBe(slotFile('prefix', 'b'));
    expect(slotFile('prefix', 'a')).not.toBe(slotFile('prefix!', 'a'));
  });

  it(`keep the ${SLOT_FILES_KEPT} most recently used`, () => {
    const dir = mkdtempSync(join(tmpdir(), 'quail-slots-'));
    const names = Array.from({ length: 6 }, (_, i) => slotFile(String(i), 'm'));
    names.forEach((n, i) => {
      writeFileSync(join(dir, n), 'kv');
      utimesSync(join(dir, n), 1000 + i, 1000 + i);
    });
    writeFileSync(join(dir, 'notes.txt'), 'not a slot file');
    pruneSlotFiles(dir);
    expect(readdirSync(dir).sort()).toEqual([...names.slice(2), 'notes.txt'].sort());
  });

  it('are on the server command line with slotCache, unless [local] args choose a folder', () => {
    expect(llamaServerArgv({ ...DEFAULTS.local })).toEqual(expect.arrayContaining(['--slot-save-path', slotsDir()]));
    expect(llamaServerArgv({ ...DEFAULTS.local, slotCache: false })).not.toContain('--slot-save-path');
    const own = llamaServerArgv({ ...DEFAULTS.local, args: ['--slot-save-path', '/mine'] });
    expect(own.filter((a) => a === '--slot-save-path')).toHaveLength(1);
  });

  it('need one slot', () => {
    expect(singleSlot(['-np', '1'])).toBe(true);
    expect(singleSlot(['--parallel=1'])).toBe(true);
    expect(singleSlot(['-np', '4'])).toBe(false);
    expect(singleSlot([])).toBe(false);
  });
});
