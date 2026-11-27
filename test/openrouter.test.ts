import { mkdtempSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { maskKey, saveKey, storedKey } from '../src/credentials';
import { checkOpenRouterKey, modelHint, parseCatalog, sortForPicker } from '../src/llm/openrouter';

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
