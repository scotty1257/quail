import { mkdtempSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgentEvent, Session } from '../src/agent/session';
import { type Config, DEFAULTS } from '../src/config';
import type { Backend, RequestMetrics } from '../src/llm/backend';
import { calibration, resetCalibrationCache } from '../src/llm/calibration';
import { LlamaServerBackend, STATUS_LIMIT_MS } from '../src/llm/llamaserver';
import { resetModelUse } from '../src/llm/modeluse';
import { OpenAIBackend } from '../src/llm/openai';
import { DEFAULT_PROVIDERS, localProvider, type RemoteModel, setProviders } from '../src/llm/providers';
import { unloadModels } from '../src/models/unload';
import { createSession } from '../src/modes';
import { onTelemetry, type TelemetryRecord } from '../src/telemetry';
import { FakeOpenAI } from './fake-openai';

/*
 * A request for a model that quail's llama-server router doesn't hold waits while it loads, for a median of 14 s with
 * the unload before it, and llama-server's own numbers say nothing of that.
 */

const LOAD_MS = 300;
const llama = new FakeOpenAI('llama');
/** A llama-server of the owner's own, which quail doesn't start. */
const mine = new FakeOpenAI('llama');

beforeAll(() => Promise.all([llama.start(), mine.start()]));
afterAll(() => {
  llama.close();
  mine.close();
});
beforeEach(() => {
  llama.loadDelayMs = LOAD_MS;
  llama.routerModels = [
    { id: 'chat-model', status: 'loaded' },
    { id: 'other-model', status: 'unloaded' },
  ];
});
afterEach(() => {
  llama.reset();
  mine.reset();
  llama.singleModel = undefined;
  vi.restoreAllMocks();
});

const remote = (base: string, provider = 'local', kind: RemoteModel['kind'] = 'llama-server'): RemoteModel => ({
  provider,
  kind,
  id: 'm',
  baseUrl: `${base}/v1`,
  apiKey: undefined,
  keyHint: '',
  headers: {},
  body: {},
});

/** What a request for `model` measured. */
async function ask(b: Backend, model: string): Promise<RequestMetrics> {
  for await (const ev of b.chat({ model, messages: [{ role: 'user', content: 'hi' }] }))
    if (ev.type === 'done') return ev.metrics;
  throw new Error('no reply');
}

/** The model lists asked for from here on. */
function lists() {
  const spy = vi.spyOn(globalThis, 'fetch');
  return () => spy.mock.calls.filter(([url]) => String(url).endsWith('/models')).length;
}

describe("a request that loads its model on quail's router", () => {
  it('says how long the load took, apart from reading the prompt', async () => {
    const m = await ask(new LlamaServerBackend(remote(llama.base)), 'other-model');
    expect(m.reloaded).toBe(true);
    expect(m.loadMs).toBeGreaterThan(LOAD_MS * 0.8);
    expect(m.loadMs).toBe(m.ttftMs - m.prefillMs);
  });

  it('says nothing of a load when the model was there', async () => {
    const m = await ask(new LlamaServerBackend(remote(llama.base)), 'chat-model');
    expect(m).toMatchObject({ reloaded: false, loadMs: 0 });
  });

  it('counts the rest of a load that something else began', async () => {
    llama.routerModels = [{ id: 'chat-model', status: 'loading' }];
    expect((await ask(new LlamaServerBackend(remote(llama.base)), 'chat-model')).reloaded).toBe(true);
  });

  it('is never less than no time, whatever the server says of the prompt', async () => {
    llama.loadDelayMs = 0;
    llama.script = [{ content: 'ok', promptTokens: 50_000 }]; // the fake says a millisecond for each
    const m = await ask(new LlamaServerBackend(remote(llama.base)), 'other-model');
    expect(m).toMatchObject({ reloaded: true, loadMs: 0 });
  });
});

describe('asking whether the model is loaded', () => {
  /** A router whose model list is `answer`, in front of the fake that answers the chat. */
  async function withList(answer: (res: import('node:http').ServerResponse) => void, use: (base: string) => unknown) {
    const server = createServer((req, res) => {
      if (req.url === '/v1/models') return answer(res);
      res.writeHead(307, { Location: `${llama.base}${req.url}` }).end();
    });
    await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok));
    try {
      await use(`http://127.0.0.1:${(server.address() as AddressInfo).port}`);
    } finally {
      server.closeAllConnections();
      server.close();
    }
  }

  it.each([
    ['an error', (res: import('node:http').ServerResponse) => res.writeHead(500).end('no')],
    ['no JSON', (res: import('node:http').ServerResponse) => res.writeHead(200).end('<html>')],
    ['a list of nothing', (res: import('node:http').ServerResponse) => res.writeHead(200).end('{"data":[null]}')],
  ])('goes on with the request when the answer is %s', async (_name, answer) => {
    await withList(
      (res) => void answer(res),
      async (base) => {
        const m = await ask(new LlamaServerBackend(remote(base)), 'chat-model');
        expect(m).toMatchObject({ reloaded: false, loadMs: 0 });
      },
    );
  });

  it('goes on with the request when no answer comes, after a moment', async () => {
    await withList(
      () => {},
      async (base) => {
        const m = await ask(new LlamaServerBackend(remote(base)), 'chat-model');
        expect(m).toMatchObject({ reloaded: false, loadMs: 0 });
        expect(m.wallMs).toBeLessThan(STATUS_LIMIT_MS + 1000);
        expect(STATUS_LIMIT_MS).toBeLessThanOrEqual(300);
      },
    );
  });

  it("doesn't ask a hosted provider or the owner's own llama-server", async () => {
    const asked = lists();
    await ask(new OpenAIBackend(remote(llama.base, 'openrouter', 'openai')), 'chat-model');
    await ask(new LlamaServerBackend(remote(llama.base, 'mine')), 'chat-model');
    expect(asked()).toBe(0);
  });

  it('says nothing of a load on a server with one model, and does once a router has its port', async () => {
    const router = llama.routerModels;
    llama.routerModels = undefined;
    llama.singleModel = 'only';
    const b = new LlamaServerBackend(remote(llama.base));
    expect((await ask(b, 'only')).reloaded).toBe(false);
    llama.singleModel = undefined;
    llama.routerModels = router;
    expect((await ask(b, 'other-model')).reloaded).toBe(true);
  });
});

describe('a conversation whose model was unloaded in between', () => {
  const records: TelemetryRecord[] = [];
  let off = () => {};
  beforeEach(() => {
    records.length = 0;
    resetCalibrationCache();
    resetModelUse();
    off = onTelemetry((r) => records.push(r));
  });
  afterEach(() => {
    off();
    setProviders(DEFAULT_PROVIDERS);
  });

  function session(mode: 'chat' | 'code', model = 'local/chat-model', over: Partial<Config> = {}): Session {
    const port = Number(new URL(llama.base).port);
    const c: Config = {
      ...structuredClone(DEFAULTS),
      grounding: 'off',
      checkpoints: false,
      checks: { ...DEFAULTS.checks, auto: 'off', lspDiagnostics: false },
      memory: { ...DEFAULTS.memory, capture: 'off' },
      local: { ...DEFAULTS.local, port, start: false, slotCache: false },
      models: { ...DEFAULTS.models, fast: 'local/other-model', embed: '' },
      ...over,
    };
    c.providers = {
      ...c.providers,
      local: localProvider(port),
      mine: { kind: 'llama-server', baseUrl: `${mine.base}/v1` },
    };
    setProviders(c.providers);
    const cwd = mkdtempSync(join(tmpdir(), 'quail-proj-'));
    writeFileSync(join(cwd, 'a.txt'), 'a');
    return createSession({ config: c, mode, cwd, model }) as Session;
  }

  async function run(s: Session, input: string) {
    const events: AgentEvent[] = [];
    const opts = { signal: new AbortController().signal, approve: async () => 'yes' as const, ownWords: input };
    for await (const e of s.run(input, opts)) events.push(e);
    return events;
  }

  /** Another conversation's model takes the router. */
  const evict = () => {
    for (const m of llama.routerModels ?? []) m.status = m.id === 'other-model' ? 'loaded' : 'unloaded';
  };

  it('records a load, not a server that lost the cache', async () => {
    const s = session('chat');
    llama.script = [{ content: 'one' }, { content: 'two' }];
    await run(s, `first ${'context '.repeat(1000)}`);
    evict();
    await run(s, 'second');
    expect(records[1].cachedTokens).toBe(0);
    expect(records[1].reloaded).toBe(true);
    expect(records[1].fullReprocess).toBeUndefined();
    expect(s.perf).toMatchObject({ reloads: 1, fullReprocesses: 0 });
  });

  it("doesn't learn from it that switching thinking makes the model read everything again", async () => {
    const s = session('code');
    s.think = true;
    llama.responder = (body) => {
      const isFirst = !(body.messages as { role: string }[]).some((m) => m.role === 'tool');
      if (!isFirst) return { content: 'done' };
      setTimeout(evict); // once this request has found its model
      return { tool_calls: [{ function: { name: 'read_file', arguments: { path: 'a.txt' } } }], toolDelayMs: 5 };
    };
    const events = await run(s, 'read it');
    expect(records.map((r) => r.reloaded)).toEqual([false, true]);
    expect(records[1].think).not.toEqual(records[0].think); // the switch it could have learned from
    expect(events.filter((e) => e.type === 'notice')).toEqual([]);
    expect(calibration('local/chat-model').thinkToggle).toBeUndefined();
  });

  describe('when the decision whether to search the web comes first', () => {
    // A search engine that needs no key, so none in the environment is read; it is never asked.
    const always: Partial<Config> = { grounding: 'always', web: { ...DEFAULTS.web, provider: 'duckduckgo' } };
    /**
     * The decision comes in words, a while apart: that is no part of a load. Its prompt is short, since the fake says
     * that it read each token in a millisecond and takes no time over it.
     */
    const SLOW_WORDS = { delayMs: 25, words: 24 };
    const why = 'word '.repeat(SLOW_WORDS.words);
    beforeEach(() => {
      llama.responder = (body) =>
        body.response_format
          ? { content: `{"search":false,"query":"","why":"${why}"}`, delayMs: SLOW_WORDS.delayMs, promptTokens: 20 }
          : undefined;
    });

    it("counts the load that the decision waited for in the answer's first request, once", async () => {
      const s = session('chat', 'local/chat-model', always);
      evict();
      llama.script = [
        { tool_calls: [{ function: { name: 'calculate', arguments: { expression: '2 + 2' } } }] },
        { content: 'Four.' },
      ];
      await run(s, 'what is two plus two?');
      expect(llama.requests.map((r) => r.model)).toEqual(['chat-model', 'chat-model', 'chat-model']);
      expect(records.map((r) => r.reloaded)).toEqual([true, false]);
      const [first, second] = records;
      expect(first.loadMs).toBeGreaterThan(LOAD_MS * 0.8);
      expect(first.loadMs).toBeLessThan(LOAD_MS + (SLOW_WORDS.delayMs * SLOW_WORDS.words) / 2);
      expect(first.ttftMs).toBeGreaterThanOrEqual(first.loadMs);
      expect(first.wallMs).toBeGreaterThanOrEqual(first.ttftMs);
      expect(second.loadMs).toBe(0);
    });

    it('is no server that lost the cache either', async () => {
      const s = session('chat', 'local/chat-model', always);
      llama.script = [{ content: 'one' }, { content: 'two' }];
      await run(s, `first ${'context '.repeat(1000)}`);
      evict();
      await run(s, 'second');
      expect(records.map((r) => r.reloaded)).toEqual([false, true]);
      expect(records[1].fullReprocess).toBeUndefined();
    });

    it("doesn't count the load of another model that decided", async () => {
      const s = session('chat', 'mine/chat-model', always);
      await run(s, 'first');
      expect(llama.requests.map((r) => r.model)).toEqual(['other-model']);
      expect(mine.requests.map((r) => r.model)).toEqual(['chat-model']);
      expect(records).toHaveLength(1);
      expect(records[0]).toMatchObject({ reloaded: false, loadMs: 0 });
    });

    it('is not carried into the next turn when the turn was stopped', async () => {
      const s = session('chat', 'local/chat-model', always);
      evict();
      llama.script = [{ hang: true }, { content: 'two' }];
      const stop = new AbortController();
      const stopped = (async () => {
        const opts = { signal: stop.signal, approve: async () => 'yes' as const, ownWords: 'first' };
        for await (const _ of s.run('first', opts));
      })();
      await vi.waitFor(() => expect(llama.requests).toHaveLength(2), { timeout: 5000 });
      stop.abort();
      await stopped.catch(() => {});
      await run(s, 'second');
      expect(records.at(-1)).toMatchObject({ reloaded: false, loadMs: 0 });
    });

    it("says that quail's own switch of models was the cause", async () => {
      const s = session('chat', 'local/chat-model', always);
      llama.script = [{ content: 'one' }, { content: 'two' }, { content: 'three' }];
      await run(s, 'first');
      await run(session('chat', 'local/other-model'), 'elsewhere');
      await run(s, 'second');
      expect(records.at(-1)).toMatchObject({ reloaded: true, reloadCause: 'own' });
    });
  });

  describe('the cause it is recorded with', () => {
    beforeEach(() => {
      llama.script = [{ content: 'one' }, { content: 'two' }, { content: 'three' }];
    });

    it("is quail's own when quail used another model on the router since", async () => {
      const s = session('chat');
      await run(s, 'first');
      await run(session('chat', 'local/other-model'), 'elsewhere');
      await run(s, 'second');
      expect(records.map((r) => r.reloadCause)).toEqual([undefined, 'own', 'own']);
    });

    it('is unknown when quail used no other: another program did, or the router dropped it', async () => {
      evict();
      const s = session('chat');
      await run(s, 'first'); // the first request of all to this router
      evict();
      await run(s, 'second');
      expect(records.map((r) => r.reloadCause)).toEqual(['unknown', 'unknown']);
    });

    it("is quail's own when the owner had it unloaded, and only for the load after that", async () => {
      const s = session('chat');
      llama.routerModels = [{ id: 'chat-model', status: 'loaded' }];
      await run(s, 'first');
      await unloadModels({ ...s.config, host: '127.0.0.1:9' }, { pollMs: 5 });
      expect(llama.unloads).toEqual(['chat-model']);
      await run(s, 'second');
      llama.routerModels = [{ id: 'chat-model', status: 'unloaded' }];
      await run(s, 'third');
      expect(records.map((r) => r.reloadCause)).toEqual([undefined, 'own', 'unknown']);
      expect(s.perf).toMatchObject({ fullReprocesses: 0 });
    });

    it("isn't quail's own for a model that quail used on another server", async () => {
      const s = session('chat');
      await run(s, 'first');
      await run(session('chat', 'mine/chat-model'), 'elsewhere');
      evict();
      await run(s, 'second');
      expect(records.at(-1)).toMatchObject({ reloaded: true, reloadCause: 'unknown' });
    });
  });

  it('counts the wait for a server that quail starts for a provider, which is no server that lost the cache', async () => {
    const s = session('chat', 'mine/chat-model');
    mine.script = [{ content: 'one' }, { content: 'two' }];
    await run(s, `first ${'context '.repeat(1000)}`);
    Object.assign(s.config.providers.mine, { start: [process.execPath] });
    mine.loading = true; // stopped, and on its way up again
    mine.forgetCache();
    setTimeout(() => (mine.loading = false), LOAD_MS);
    const events = await run(s, 'second');
    expect(events.filter((e) => e.type === 'notice').map((e) => e.text)).toEqual([
      expect.stringMatching(/^Starting the server for mine/),
    ]);
    expect(records[1]).toMatchObject({ reloaded: true, reloadCause: 'own' });
    expect(records[1].loadMs).toBeGreaterThan(LOAD_MS * 0.8);
    expect(records[1].fullReprocess).toBeUndefined();
  });
});
