import { mkdtempSync, statSync, utimesSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { maskKey, saveKey, storedKey } from '../src/config/credentials';
import {
  checkOpenRouterKey,
  creditNote,
  modelHint,
  openRouterModels,
  parseCatalog,
  sortForPicker,
} from '../src/llm/openrouter';

const catalog = {
  data: [
    {
      id: 'z/chat-only',
      name: 'Z',
      context_length: 32000,
      pricing: { prompt: '0.000001', completion: '0.000003' },
      supported_parameters: ['temperature'],
    },
    {
      id: 'a/agent',
      name: 'A',
      context_length: 128000,
      pricing: { prompt: '0.0000002', completion: '0.0000006' },
      supported_parameters: ['tools', 'temperature'],
      architecture: { input_modalities: ['text', 'image'] },
    },
    {
      id: 'b/free',
      name: 'B',
      context_length: 8000,
      pricing: { prompt: '0', completion: '0' },
      supported_parameters: ['tools'],
    },
    { name: 'no id' },
  ],
};

describe('OpenRouter catalog', () => {
  it('parses models, prices per million and capabilities', () => {
    const ms = parseCatalog(catalog);
    expect(ms.map((m) => m.id)).toEqual(['z/chat-only', 'a/agent', 'b/free']);
    expect(ms[1]).toMatchObject({ contextLength: 128000, tools: true, vision: true });
    expect(ms[1].promptPrice).toBeCloseTo(0.2);
  });
  it('lists tool-capable models first and says which are chat only', () => {
    const ms = sortForPicker(parseCatalog(catalog));
    expect(ms.map((m) => m.id)).toEqual(['a/agent', 'b/free', 'z/chat-only']);
    expect(modelHint(ms[0])).toBe('128k ctx · $0.20/$0.60 per M · vision');
    expect(modelHint(ms[1])).toBe('8k ctx · free');
    expect(modelHint(ms[2])).toBe('32k ctx · $1.00/$3.00 per M · chat only (no tools)');
  });
});

describe('OpenRouter catalog cache', () => {
  const HOUR = 3_600_000;
  /** Writes a cache by fetching once, then makes the file `ageMs` old. */
  async function cacheAged(ageMs: number) {
    vi.stubEnv('QUAIL_DATA_DIR', mkdtempSync(join(tmpdir(), 'qor-')));
    await openRouterModels({ fetchImpl: (async () => new Response(JSON.stringify(catalog))) as typeof fetch });
    const when = (Date.now() - ageMs) / 1000;
    utimesSync(join(process.env.QUAIL_DATA_DIR!, 'openrouter-models.json'), when, when);
  }
  const online = () => vi.fn(async () => new Response(JSON.stringify(catalog))) as unknown as typeof fetch;
  const offline = () =>
    vi.fn(async () => {
      throw new Error('offline');
    }) as unknown as typeof fetch;

  it('refetches a cache older than maxAgeMs, even when it is less than a day old', async () => {
    await cacheAged(HOUR);
    const fetchImpl = online();
    await openRouterModels({ fetchImpl, maxAgeMs: 10 * 60_000 });
    expect(fetchImpl).toHaveBeenCalledOnce();
    // Without maxAgeMs the same hour-old cache is still fresh.
    await cacheAged(HOUR);
    const unasked = online();
    await openRouterModels({ fetchImpl: unasked });
    expect(unasked).not.toHaveBeenCalled();
    vi.unstubAllEnvs();
  });

  it('serves a cache younger than maxAgeMs without fetching', async () => {
    await cacheAged(60_000);
    const fetchImpl = online();
    expect((await openRouterModels({ fetchImpl, maxAgeMs: 10 * 60_000 })).length).toBe(3);
    expect(fetchImpl).not.toHaveBeenCalled();
    vi.unstubAllEnvs();
  });

  it('falls back to the older cache when the fetch maxAgeMs asks for fails', async () => {
    await cacheAged(HOUR);
    const fetchImpl = offline();
    expect((await openRouterModels({ fetchImpl, maxAgeMs: 10 * 60_000 })).length).toBe(3);
    expect(fetchImpl).toHaveBeenCalledOnce();
    vi.unstubAllEnvs();
  });
});

describe('OpenRouter key check', () => {
  const fake = (status: number, body: unknown) =>
    (async () => new Response(JSON.stringify(body), { status })) as unknown as typeof fetch;
  it('accepts a good key and reports credit', async () => {
    expect(await checkOpenRouterKey('k', fake(200, { data: { label: 'quail', limit_remaining: 4.5 } }))).toEqual({
      ok: true,
      label: 'quail',
      remaining: 4.5,
    });
  });
  it("reports the account's credit, not the key's spending cap", async () => {
    // Measured: a free-tier account with a $50 cap on its key showed "$50.00 credit left" and then got 402 on a paid model.
    const routes = (async (url: string) =>
      new Response(
        JSON.stringify(
          url.endsWith('/credits')
            ? { data: { total_credits: 0, total_usage: 0.000229 } }
            : { data: { label: 'k', limit_remaining: 49.999771 } },
        ),
      )) as unknown as typeof fetch;
    expect(await checkOpenRouterKey('k', routes)).toMatchObject({ ok: true, remaining: 0 });
  });
  it("falls back to the key's cap when the credits endpoint doesn't answer", async () => {
    const routes = (async (url: string) =>
      url.endsWith('/credits')
        ? new Response('', { status: 500 })
        : new Response(JSON.stringify({ data: { limit_remaining: 7 } }))) as unknown as typeof fetch;
    expect(await checkOpenRouterKey('k', routes)).toMatchObject({ ok: true, remaining: 7 });
  });
  it('says what no credit means and where to add it', () => {
    expect(creditNote(4.5)).toBe(' · $4.50 credit left');
    expect(creditNote(0)).toBe(' · no credit: only :free models run (add credit at openrouter.ai/settings/credits)');
    expect(creditNote(null)).toBe('');
    expect(creditNote(undefined)).toBe('');
  });
  it('rejects a bad key', async () => {
    expect(await checkOpenRouterKey('k', fake(401, {}))).toEqual({ ok: false, error: 'OpenRouter rejected this key' });
  });
});

describe('credentials', () => {
  it('saves keys privately and forgets them', () => {
    const p = join(mkdtempSync(join(tmpdir(), 'qcred-')), 'credentials.json');
    expect(storedKey('openrouter', p)).toBeUndefined();
    saveKey('openrouter', 'sk-or-v1-secret-value', p);
    expect(storedKey('openrouter', p)).toBe('sk-or-v1-secret-value');
    expect(statSync(p).mode & 0o777).toBe(0o600);
    saveKey('openrouter', undefined, p);
    expect(storedKey('openrouter', p)).toBeUndefined();
    expect(maskKey('sk-or-v1-abcdefghijklmnop')).toBe('sk-or-v1…mnop');
  });
});
