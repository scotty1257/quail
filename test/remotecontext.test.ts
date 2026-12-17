import { existsSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { type Config, DEFAULTS, numCtx } from '../src/config';
import { DEFAULT_PROVIDERS, setProviders } from '../src/llm/providers';
import { learnRemoteContext, remoteContextLength, windowFromListing } from '../src/llm/remotecontext';
import { dataDir } from '../src/paths';
import { FakeOpenAI } from './fake-openai';

const config = (patch: Partial<Config> = {}): Config => ({ ...structuredClone(DEFAULTS), ...patch });

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

const openRouterCatalog = {
  data: [
    { id: 'a/agent', name: 'A', context_length: 200000, supported_parameters: ['tools'] },
    { id: 'b/other', name: 'B', context_length: 8000 },
  ],
};

/** A fetch that answers one URL with `body` and fails the test on any other. */
const answering = (url: string, body: unknown, seen: string[] = []) =>
  (async (input: string | URL | Request) => {
    const u = String(input);
    seen.push(u);
    if (u !== url) throw new Error(`unexpected fetch ${u}`);
    return json(body);
  }) as typeof fetch;

beforeEach(() => {
  setProviders({
    ...DEFAULT_PROVIDERS,
    acme: { baseUrl: 'https://api.acme.example/v1/', apiKey: 'sk-acme', headers: { 'X-Team': 'q' } },
    mlx: { baseUrl: 'http://localhost:8081/v1' },
  });
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe('a hosted model’s context window', () => {
  it('comes from the OpenRouter catalog for an openrouter model', async () => {
    const c = config();
    expect(numCtx(c, 'openrouter/a/agent')).toBe(131072);
    const n = await learnRemoteContext('openrouter/a/agent', {
      fetchImpl: answering('https://openrouter.ai/api/v1/models', openRouterCatalog),
    });
    expect(n).toBe(200000);
    expect(remoteContextLength('openrouter/a/agent')).toBe(200000);
    expect(numCtx(c, 'openrouter/a/agent')).toBe(200000);
  });

  it('comes from the NVIDIA catalog for an nvidia model', async () => {
    const n = await learnRemoteContext('nvidia/moonshotai/kimi-k3.1-pro', {
      fetchImpl: answering('https://integrate.api.nvidia.com/v1/models', {
        data: [{ id: 'moonshotai/kimi-k3.1-pro', context_window: 1048576 }],
      }),
    });
    expect(n).toBe(1048576);
    expect(numCtx(config(), 'nvidia/moonshotai/kimi-k3.1-pro')).toBe(1048576);
  });

  it('is overridden by an explicit [context] entry, but beats [context].default', async () => {
    await learnRemoteContext('openrouter/a/agent', {
      fetchImpl: answering('https://openrouter.ai/api/v1/models', openRouterCatalog),
    });
    expect(numCtx(config({ context: { default: 32768, 'openrouter/a/agent': 64000 } }), 'openrouter/a/agent')).toBe(
      64000,
    );
    expect(numCtx(config({ context: { default: 32768 } }), 'openrouter/a/agent')).toBe(200000);
  });

  it('reads any other provider’s /models listing with its key and headers', async () => {
    let auth: string | null = null;
    let team: string | null = null;
    const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
      expect(String(input)).toBe('https://api.acme.example/v1/models');
      const h = new Headers(init?.headers);
      auth = h.get('authorization');
      team = h.get('x-team');
      return json({
        data: [
          { id: 'small', context_length: 4096 },
          { id: 'big', max_model_len: 65536 },
        ],
      });
    }) as typeof fetch;
    expect(await learnRemoteContext('acme/big', { fetchImpl })).toBe(65536);
    expect(auth).toBe('Bearer sk-acme');
    expect(team).toBe('q');
    expect(numCtx(config(), 'acme/big')).toBe(65536);
  });

  it('reads the first positive window field a listing entry has', () => {
    const listing = {
      data: [
        { id: 'a', context_window: 1000 },
        { id: 'b', max_model_len: 0, max_context_length: 3000 },
        { id: 'c', context_length: 'lots' },
        { id: 'd', context_length: 5000, context_window: 9000 },
      ],
    };
    expect(windowFromListing(listing, 'a')).toBe(1000);
    expect(windowFromListing(listing, 'b')).toBe(3000);
    expect(windowFromListing(listing, 'c')).toBeUndefined();
    expect(windowFromListing(listing, 'd')).toBe(5000);
    expect(windowFromListing(listing, 'missing')).toBeUndefined();
    expect(windowFromListing({ nope: true }, 'a')).toBeUndefined();
  });

  it('learns nothing when the provider fails or doesn’t list the model, and never throws', async () => {
    const down = (async () => {
      throw new Error('offline');
    }) as typeof fetch;
    expect(await learnRemoteContext('acme/down', { fetchImpl: down })).toBeUndefined();
    const error = (async () => json({ error: 'nope' }, 500)) as typeof fetch;
    expect(await learnRemoteContext('acme/error', { fetchImpl: error })).toBeUndefined();
    const missing = (async () => json({ data: [{ id: 'other', context_length: 9000 }] })) as typeof fetch;
    expect(await learnRemoteContext('acme/missing', { fetchImpl: missing })).toBeUndefined();
    for (const m of ['acme/down', 'acme/error', 'acme/missing']) {
      expect(remoteContextLength(m)).toBeUndefined();
      expect(numCtx(config(), m)).toBe(131072);
    }
  });

  it('leaves local models alone: Ollama names, local/ and any provider on this machine', async () => {
    const seen: string[] = [];
    const fetchImpl = answering('never', {}, seen);
    for (const m of ['gpt-oss:20b', 'local/ornith-35b-gguf', 'mlx/qwen']) {
      expect(await learnRemoteContext(m, { fetchImpl })).toBeUndefined();
      expect(remoteContextLength(m)).toBeUndefined();
      expect(numCtx(config({ context: { default: 16000 } }), m)).toBe(16000);
    }
    expect(seen).toEqual([]);
  });

  it('keeps what it learned on disk, per data directory, so another HOME never sees it', async () => {
    await learnRemoteContext('acme/kept', {
      fetchImpl: (async () => json({ data: [{ id: 'kept', context_window: 48000 }] })) as typeof fetch,
    });
    expect(existsSync(join(dataDir(), 'remote-context.json'))).toBe(true);
    vi.stubEnv('QUAIL_DATA_DIR', mkdtempSync(join(tmpdir(), 'quail-other-data-')));
    expect(remoteContextLength('acme/kept')).toBeUndefined();
    // Back to the first directory: what was learned is read again from its file.
    vi.unstubAllEnvs();
    expect(remoteContextLength('acme/kept')).toBe(48000);
  });
});

describe('a session on a hosted model', () => {
  const llama = new FakeOpenAI('llama');
  beforeAll(async () => {
    await llama.start();
  });
  afterAll(() => llama.close());

  async function session(model: string, heavy = '') {
    setProviders({
      ...DEFAULT_PROVIDERS,
      fake: { baseUrl: `${llama.base}/v1`, apiKey: 'k' },
      acme: { baseUrl: 'https://api.acme.example/v1', apiKey: 'sk-acme' },
    });
    const { createSession } = await import('../src/modes');
    const cwd = mkdtempSync(join(tmpdir(), 'quail-remotectx-'));
    const c: Config = {
      ...config(),
      grounding: 'off',
      checkpoints: false,
      models: { ...DEFAULTS.models, code: model, chat: model, heavy, fast: model },
    };
    return createSession({ config: c, mode: 'code', cwd, model });
  }

  it('sizes its budget from the learned window', async () => {
    await learnRemoteContext('acme/wide', {
      fetchImpl: (async () => json({ data: [{ id: 'wide', context_length: 400000 }] })) as typeof fetch,
    });
    const s = await session('acme/wide');
    expect(s.numCtx).toBe(400000);
    expect(s.contextBudget).toBe(400000 - DEFAULTS.watchdog.maxTokens);
  });

  it('learns the heavy model’s window at the start of a turn', async () => {
    llama.reset();
    llama.script = [{ content: 'hi' }];
    const realFetch = globalThis.fetch;
    const asked: string[] = [];
    vi.stubGlobal('fetch', (async (input: string | URL | Request, init?: RequestInit) => {
      const u = String(input instanceof Request ? input.url : input);
      if (!u.startsWith('https://api.acme.example/')) return realFetch(input, init);
      asked.push(u);
      return json({ data: [{ id: 'heavy', context_window: 300000 }] });
    }) as typeof fetch);
    const s = await session('fake/m', 'acme/heavy');
    for await (const _ of s.run('hello', { signal: new AbortController().signal, approve: async () => 'yes' })) {
    }
    expect(asked).toEqual(['https://api.acme.example/v1/models']);
    expect(s.budgetFor('acme/heavy')).toBe(300000 - DEFAULTS.watchdog.maxTokens);
    expect(s.numCtx).toBe(131072);
  });
});
