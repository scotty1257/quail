import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Config } from '../src/config';
import { forgetThinkMarks, rememberAlwaysThinks } from '../src/llm/client';
import { openRouterModels, parseCatalog } from '../src/llm/openrouter';
import { DEFAULT_PROVIDERS, setProviders } from '../src/llm/providers';
import { offeredLevels } from '../src/llm/thinklevels';

/** Which thinking levels each kind of model offers, so the menus never show a choice the model can't honour. */

const config = {} as Config;
const ALL = ['off', 'low', 'medium', 'high'];

beforeEach(() => {
  vi.stubEnv('QUAIL_DATA_DIR', mkdtempSync(join(tmpdir(), 'qlv-')));
  setProviders({
    ...DEFAULT_PROVIDERS,
    lvl: { kind: 'llama-server', baseUrl: 'http://127.0.0.1:1/v1' },
    mlx: { baseUrl: 'http://127.0.0.1:2/v1' },
    openrouter: { baseUrl: 'http://127.0.0.1:3/v1' },
  });
  forgetThinkMarks();
});
afterEach(() => {
  setProviders(DEFAULT_PROVIDERS);
  forgetThinkMarks();
  vi.unstubAllEnvs();
});

/** Writes the catalogue cache with these models, as a fetch would. */
async function cacheCatalog(models: { id: string; params: string[] }[]) {
  const data = models.map((m) => ({ id: m.id, supported_parameters: m.params }));
  await openRouterModels({ fetchImpl: (async () => new Response(JSON.stringify({ data }))) as typeof fetch });
}

describe('offeredLevels', () => {
  it('offers every level on a llama-server model', () => {
    expect(offeredLevels(config, 'lvl/ornith:q4')).toEqual(ALL);
  });

  it('offers every level on an OpenRouter model that reasons, minus Off once it is known to always think', async () => {
    await cacheCatalog([{ id: 'anthropic/claude-sonnet-5.5', params: ['tools', 'reasoning'] }]);
    const model = 'openrouter/anthropic/claude-sonnet-5.5';
    expect(offeredLevels(config, model)).toEqual(ALL);
    rememberAlwaysThinks(model);
    expect(offeredLevels(config, model)).toEqual(['low', 'medium', 'high']);
  });

  it('offers only Off on an OpenRouter model without reasoning', async () => {
    await cacheCatalog([{ id: 'a/plain', params: ['tools'] }]);
    expect(offeredLevels(config, 'openrouter/a/plain')).toEqual(['off']);
  });

  it('offers every level when there is no catalogue cache, or the model is not in it', async () => {
    expect(offeredLevels(config, 'openrouter/a/plain')).toEqual(ALL);
    await cacheCatalog([{ id: 'a/other', params: [] }]);
    expect(offeredLevels(config, 'openrouter/a/plain')).toEqual(ALL);
  });

  it('offers low, medium and high on Ollama gpt-oss, and only off or on elsewhere on Ollama', () => {
    expect(offeredLevels(config, 'gpt-oss:20b')).toEqual(['low', 'medium', 'high']);
    expect(offeredLevels(config, 'qwen3:8b')).toEqual(['off', 'high']);
  });

  it('offers off or on for any other provider', () => {
    expect(offeredLevels(config, 'mlx/qwen3')).toEqual(['off', 'high']);
  });
});

describe('parseCatalog', () => {
  it('reads reasoning from supported_parameters', () => {
    const ms = parseCatalog({
      data: [
        { id: 'a', supported_parameters: ['reasoning'] },
        { id: 'b', supported_parameters: ['tools'] },
        { id: 'c' },
      ],
    });
    expect(ms.map((m) => m.reasoning)).toEqual([true, false, false]);
  });
});
