import { mkdtempSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { checkNvidiaKey, modelHint, nvidiaModels, parseCatalog, sortForPicker } from '../src/llm/nvidia';

// The shape integrate.api.nvidia.com/v1/models returns (2026-11): capability fields only on some models.
const catalog = {
  data: [
    { id: 'google/gemma-3-4b-it', object: 'model', created: 1, owned_by: 'google' },
    {
      id: 'moonshotai/kimi-k3.1-pro',
      object: 'model',
      created: 1,
      owned_by: 'moonshotai',
      context_window: 1048576,
      model_type: 'vlm',
      supports_thinking: true,
      supports_tools: true,
    },
    { id: 'x/chat-only', context_window: 32768, supports_tools: false },
    { id: 'nvidia/nemotron-3.5-embed-1b' },
    { id: 'nvidia/llama-3.2-nv-embedqa-1b-v1' },
    { id: 'nvidia/nemotron-3.5-content-safety' },
    { id: 'nvidia/llama-3.1-nemotron-safety-guard-8b-v3' },
    { id: 'nvidia/ai-synthetic-video-detector' },
    { id: 'nvidia/nvclip' },
    { id: 'fastino/gliner2-pii' },
    { owned_by: 'no id' },
  ],
};

describe('NVIDIA catalog', () => {
  it('keeps chat models only and reads the capability fields NVIDIA sends', () => {
    const ms = parseCatalog(catalog);
    expect(ms.map((m) => m.id)).toEqual(['google/gemma-3-4b-it', 'moonshotai/kimi-k3.1-pro', 'x/chat-only']);
    expect(ms[0]).toEqual({ id: 'google/gemma-3-4b-it', contextLength: 0, tools: undefined, vision: false });
    expect(ms[1]).toEqual({ id: 'moonshotai/kimi-k3.1-pro', contextLength: 1048576, tools: true, vision: true });
    expect(ms[2].tools).toBe(false);
  });
  it('lists known tool callers first and only says "chat only" when NVIDIA says so', () => {
    const ms = sortForPicker(parseCatalog(catalog));
    expect(ms.map((m) => m.id)).toEqual(['moonshotai/kimi-k3.1-pro', 'google/gemma-3-4b-it', 'x/chat-only']);
    expect(modelHint(ms[0])).toBe('1049k ctx · free quota · vision · tools');
    expect(modelHint(ms[1])).toBe('free quota');
    expect(modelHint(ms[2])).toBe('33k ctx · free quota · chat only (no tools)');
  });
});

describe('NVIDIA key check', () => {
  const fake = (status: number, body: unknown) =>
    vi.fn(async () => new Response(JSON.stringify(body), { status })) as unknown as typeof fetch & {
      mock: { calls: [string, RequestInit][] };
    };
  it('accepts a key that gets past authorization (400 on the deliberately empty request)', async () => {
    const f = fake(400, { message: "Validation: The 'messages' field cannot be empty." });
    expect(await checkNvidiaKey('nvapi-k', f)).toEqual({ ok: true });
    const [url, init] = f.mock.calls[0];
    expect(url).toBe('https://integrate.api.nvidia.com/v1/chat/completions');
    expect(init.method).toBe('POST');
    expect((init.headers as Record<string, string>).Authorization).toBe('Bearer nvapi-k');
    // An empty message list is rejected before any model runs, so checking a key uses no quota.
    expect(JSON.parse(init.body as string).messages).toEqual([]);
  });
  it('rejects a key NVIDIA refuses', async () => {
    const f = fake(403, { status: 403, title: 'Forbidden', detail: 'Authorization failed' });
    expect(await checkNvidiaKey('bad', f)).toEqual({ ok: false, error: 'NVIDIA rejected this key' });
  });
  it('retries with a catalog model when the usual one has been retired (404 comes before authorization)', async () => {
    const f = vi.fn(async (url: string, init?: RequestInit) => {
      if (url.endsWith('/models')) return new Response(JSON.stringify({ data: [{ id: 'z-ai/glm-5.3-flash' }] }));
      const model = JSON.parse(String(init?.body)).model;
      return new Response('{}', { status: model === 'z-ai/glm-5.3-flash' ? 403 : 404 });
    }) as unknown as typeof fetch;
    vi.stubEnv('QUAIL_DATA_DIR', mkdtempSync(join(tmpdir(), 'qnv-')));
    expect(await checkNvidiaKey('bad', f)).toEqual({ ok: false, error: 'NVIDIA rejected this key' });
    vi.unstubAllEnvs();
  });
  it('counts a rate limit as a known key', async () => {
    expect(await checkNvidiaKey('k', fake(429, {}))).toEqual({ ok: true });
  });
  it('reports other failures as they are', async () => {
    expect(await checkNvidiaKey('k', fake(503, {}))).toEqual({ ok: false, error: 'NVIDIA answered HTTP 503' });
  });
});

describe('NVIDIA catalog cache', () => {
  it('serves a fresh cache, refetches an old-format one, and falls back to it offline', async () => {
    vi.stubEnv('QUAIL_DATA_DIR', mkdtempSync(join(tmpdir(), 'qnv-')));
    const online = vi.fn(async () => new Response(JSON.stringify(catalog))) as unknown as typeof fetch;
    const offline = vi.fn(async () => {
      throw new Error('offline');
    }) as unknown as typeof fetch;
    expect((await nvidiaModels({ fetchImpl: online })).length).toBe(3);
    expect((await nvidiaModels({ fetchImpl: offline })).length).toBe(3); // fresh cache: no fetch
    expect(offline).not.toHaveBeenCalled();
    expect((await nvidiaModels({ refresh: true, fetchImpl: offline })).length).toBe(3); // offline: the cache
    // A cache from the earlier draft (raw NVIDIA fields, no contextLength) is refetched, not trusted.
    writeFileSync(
      join(process.env.QUAIL_DATA_DIR!, 'nvidia-models.json'),
      JSON.stringify([{ id: 'old', object: 'model' }]),
    );
    expect((await nvidiaModels({ fetchImpl: online })).map((m) => m.id)).not.toContain('old');
    vi.unstubAllEnvs();
  });

  const HOUR = 3_600_000;
  /** Writes a cache by fetching once, then makes the file `ageMs` old. */
  async function cacheAged(ageMs: number) {
    vi.stubEnv('QUAIL_DATA_DIR', mkdtempSync(join(tmpdir(), 'qnv-')));
    await nvidiaModels({ fetchImpl: (async () => new Response(JSON.stringify(catalog))) as typeof fetch });
    const when = (Date.now() - ageMs) / 1000;
    utimesSync(join(process.env.QUAIL_DATA_DIR!, 'nvidia-models.json'), when, when);
  }
  const online = () => vi.fn(async () => new Response(JSON.stringify(catalog))) as unknown as typeof fetch;

  it('refetches a cache older than maxAgeMs, even when it is less than a day old', async () => {
    await cacheAged(HOUR);
    const fetchImpl = online();
    await nvidiaModels({ fetchImpl, maxAgeMs: 10 * 60_000 });
    expect(fetchImpl).toHaveBeenCalledOnce();
    // Without maxAgeMs the same hour-old cache is still fresh.
    await cacheAged(HOUR);
    const unasked = online();
    await nvidiaModels({ fetchImpl: unasked });
    expect(unasked).not.toHaveBeenCalled();
    vi.unstubAllEnvs();
  });

  it('serves a cache younger than maxAgeMs without fetching', async () => {
    await cacheAged(60_000);
    const fetchImpl = online();
    expect((await nvidiaModels({ fetchImpl, maxAgeMs: 10 * 60_000 })).length).toBe(3);
    expect(fetchImpl).not.toHaveBeenCalled();
    vi.unstubAllEnvs();
  });

  it('falls back to the older cache when the fetch maxAgeMs asks for fails', async () => {
    await cacheAged(HOUR);
    const fetchImpl = vi.fn(async () => {
      throw new Error('offline');
    }) as unknown as typeof fetch;
    expect((await nvidiaModels({ fetchImpl, maxAgeMs: 10 * 60_000 })).length).toBe(3);
    expect(fetchImpl).toHaveBeenCalledOnce();
    vi.unstubAllEnvs();
  });
});
