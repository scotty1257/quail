import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { type Config, DEFAULTS } from '../src/config';
import { listModelChoices, offeredModels, PICKER_CATALOGUE_MAX_AGE_MS } from '../src/interaction/modellist';
import { filterModels, modelHint } from '../src/interaction/models';
import { DEFAULT_PROVIDERS, localProvider, setProviders } from '../src/llm/providers';
import { EMPTY_FILTER, pickerRows } from '../web/src/modelpicker';
import { FakeOllama } from './fake-ollama';
import { FakeOpenAI } from './fake-openai';

const ollama = new FakeOllama();
const router = new FakeOpenAI('llama');

beforeAll(async () => {
  router.routerModels = [
    { id: 'qwen3-coder', status: 'loaded' },
    { id: 'ornith', status: 'unloaded' },
  ];
  await Promise.all([ollama.start(), router.start()]);
});
afterAll(() => {
  ollama.close();
  router.close();
});

beforeEach(() => {
  // A key exported in the shell must not add a provider, and the catalogue cache must not be the developer's.
  for (const key of ['OPENROUTER_API_KEY', 'NVIDIA_API_KEY', 'NOUS_API_KEY']) vi.stubEnv(key, '');
  vi.stubEnv('QUAIL_DATA_DIR', mkdtempSync(join(tmpdir(), 'quail-modellist-data-')));
});
afterEach(() => setProviders(DEFAULT_PROVIDERS));

/** A models folder holding one GGUF per id. */
function modelsFolder(files: Record<string, string>): string {
  const folder = mkdtempSync(join(tmpdir(), 'quail-modellist-'));
  for (const [id, file] of Object.entries(files)) {
    mkdirSync(join(folder, id));
    writeFileSync(join(folder, id, file), 'x');
  }
  return folder;
}

/** The Mac: quail's llama-server with two models, and Ollama. */
function macConfig(): Config {
  const config = structuredClone(DEFAULTS);
  const port = Number(new URL(router.base).port);
  config.host = ollama.host;
  config.local = {
    ...config.local,
    port,
    models: modelsFolder({ 'qwen3-coder': 'Qwen3-Coder-Q4_K_M.gguf', ornith: 'Ornith-1.5-Q4_K_M.gguf' }),
    start: false,
  };
  config.providers = { ...config.providers, local: localProvider(port) };
  setProviders(config.providers);
  return config;
}

/** The cloud engine: no models folder, nothing on the local port, no Ollama. */
function cloudConfig(): Config {
  const config = structuredClone(DEFAULTS);
  config.host = 'http://127.0.0.1:1';
  config.local = { ...config.local, port: 1, models: join(tmpdir(), 'quail-no-such-models-folder'), start: false };
  config.providers = { ...config.providers, local: localProvider(1) };
  setProviders(config.providers);
  return config;
}

const CATALOGUE = {
  data: [
    {
      id: 'anthropic/claude-sonnet-5',
      context_length: 200_000,
      pricing: { prompt: '0.000003', completion: '0.000015' },
      supported_parameters: ['tools'],
      architecture: { input_modalities: ['text', 'image'] },
    },
    {
      id: 'qwen/qwen3-coder:free',
      context_length: 262_000,
      pricing: { prompt: '0', completion: '0' },
      supported_parameters: ['tools'],
    },
    { id: 'nousresearch/hermes-4-405b', pricing: { prompt: '0.000001', completion: '0.000003' } },
  ],
};

/** Answers OpenRouter's catalogue and nothing else, recording what was asked. */
function catalogueFetch() {
  const asked: string[] = [];
  const fetchImpl = (async (url: string | URL | Request) => {
    asked.push(String(url));
    return new Response(JSON.stringify(CATALOGUE), { status: 200 });
  }) as typeof fetch;
  return { asked, fetchImpl };
}

describe('listModelChoices', () => {
  it('lists the folder and Ollama models on the Mac as local and free, with the lab from the name', async () => {
    const { models, local, warnings } = await listModelChoices(macConfig());
    expect(warnings).toEqual([]);
    expect(local.map((m) => m.id)).toEqual(['qwen3-coder', 'ornith']);
    expect(models.slice(0, 2)).toEqual([
      {
        id: 'local/qwen3-coder',
        label: 'local/qwen3-coder',
        lab: 'qwen',
        location: 'local',
        cost: 'free',
        detail: 'loaded',
      },
      { id: 'local/ornith', label: 'local/ornith', lab: 'ornith', location: 'local', cost: 'free' },
    ]);
    const small = models.find((m) => m.id === 'small');
    expect(small).toMatchObject({ lab: 'unknown', location: 'local', cost: 'free' });
    // No key is set, so no hosted provider is listed.
    expect(filterModels(models, { location: 'remote' })).toEqual([]);
  });

  it('lists a model that Ollama runs in its cloud as remote, whatever it is called', async () => {
    ollama.cloud = ['gpt-oss:120b-cloud', 'eyes:latest'];
    const { models } = await listModelChoices(macConfig());
    expect(filterModels(models, { location: 'remote' }).map((m) => [m.id, m.cost])).toEqual([
      ['gpt-oss:120b-cloud', 'unknown'],
      ['eyes:latest', 'unknown'],
    ]);
    ollama.cloud = [];
  });

  it('lists the models of an Ollama on another computer as remote, with their size and no word of a price', async () => {
    const studio = 'http://studio.test:11434';
    const real = globalThis.fetch;
    vi.stubGlobal('fetch', (input: string | URL | Request, init?: RequestInit) =>
      real(String(input instanceof Request ? input.url : input).replace(studio, ollama.host), init),
    );
    const { models } = await listModelChoices({ ...macConfig(), host: studio });
    vi.unstubAllGlobals();
    const big = models.filter((m) => m.id === 'big');
    expect(big).toMatchObject([{ location: 'remote', cost: 'unknown' }]);
    // The terminal's row, then the page's.
    expect(modelHint(big[0])).toBe('remote · 0.0 GB');
    expect(pickerRows(big, EMPTY_FILTER).rows[0].hint).toBe('remote · 0.0 GB');
    // quail's own llama-server is still on this Mac.
    expect(filterModels(models, { location: 'local' }).map((m) => m.id)).toEqual(['local/qwen3-coder', 'local/ornith']);
  });

  it('adds the hosted catalogue once a key is set, with its prices, and the Mac lists both', async () => {
    vi.stubEnv('OPENROUTER_API_KEY', 'sk-test');
    const { asked, fetchImpl } = catalogueFetch();
    const { models, warnings } = await listModelChoices(macConfig(), { fetchImpl });
    expect(warnings).toEqual([]);
    expect(asked).toEqual(['https://openrouter.ai/api/v1/models']);
    expect(models.find((m) => m.id === 'openrouter/anthropic/claude-sonnet-5')).toEqual({
      id: 'openrouter/anthropic/claude-sonnet-5',
      label: 'openrouter/anthropic/claude-sonnet-5',
      lab: 'anthropic',
      location: 'remote',
      cost: { prompt: 3, completion: 15 },
      detail: '200k ctx · vision',
    });
    expect(models.find((m) => m.id === 'openrouter/qwen/qwen3-coder:free')).toMatchObject({
      lab: 'qwen',
      cost: 'free',
    });
    // The configured openrouter model is in the catalogue, so it is listed once, with the catalogue's price.
    const hermes = models.filter((m) => m.id === 'openrouter/nousresearch/hermes-4-405b');
    expect(hermes).toHaveLength(1);
    expect(hermes[0].cost).toEqual({ prompt: 1, completion: 3 });
    expect(filterModels(models, { location: 'local' }).length).toBeGreaterThan(0);
    expect(filterModels(models, { location: 'remote' })).toHaveLength(3);
  });

  it("passes on a catalogue's own name for a model, and none when the catalogue gives only the id", async () => {
    vi.stubEnv('OPENROUTER_API_KEY', 'sk-test');
    const named = { data: [{ ...CATALOGUE.data[0], name: 'Anthropic: Claude Sonnet 5' }, CATALOGUE.data[1]] };
    const fetchImpl = (async () => new Response(JSON.stringify(named), { status: 200 })) as typeof fetch;
    const { models } = await listModelChoices(cloudConfig(), { fetchImpl });
    expect(models.find((m) => m.id === 'openrouter/anthropic/claude-sonnet-5')?.name).toBe(
      'Anthropic: Claude Sonnet 5',
    );
    expect(models.find((m) => m.id === 'openrouter/qwen/qwen3-coder:free')).not.toHaveProperty('name');
  });

  it('lists only remote models on an engine with no folder and no Ollama (the cloud one)', async () => {
    vi.stubEnv('OPENROUTER_API_KEY', 'sk-test');
    const { models, local } = await listModelChoices(cloudConfig(), { fetchImpl: catalogueFetch().fetchImpl });
    expect(local).toEqual([]);
    expect(models).toHaveLength(3);
    expect(models.every((m) => m.location === 'remote')).toBe(true);
  });

  it('keeps the configured models, at an unknown price, and says so when the catalogue cannot be read', async () => {
    vi.stubEnv('OPENROUTER_API_KEY', 'sk-test');
    const fetchImpl = (async () => new Response('no', { status: 503 })) as typeof fetch;
    const { models, warnings } = await listModelChoices(cloudConfig(), { fetchImpl });
    expect(models).toEqual([
      {
        id: 'openrouter/nousresearch/hermes-4-405b',
        label: 'openrouter/nousresearch/hermes-4-405b',
        lab: 'nousresearch',
        location: 'remote',
        cost: 'unknown',
      },
    ]);
    expect(warnings).toEqual([
      "Couldn't load OpenRouter's model list: HTTP 503 — showing the configured OpenRouter models only",
    ]);
  });

  it('says whether a catalogue is missing from the list', async () => {
    vi.stubEnv('OPENROUTER_API_KEY', 'sk-test');
    const failing = (async () => new Response('no', { status: 503 })) as typeof fetch;
    expect((await listModelChoices(cloudConfig(), { fetchImpl: failing })).incomplete).toBe(true);
    expect((await listModelChoices(cloudConfig(), { fetchImpl: catalogueFetch().fetchImpl })).incomplete).toBe(false);
  });

  it('reads both catalogues at once', async () => {
    vi.stubEnv('OPENROUTER_API_KEY', 'sk-test');
    vi.stubEnv('NVIDIA_API_KEY', 'nv-test');
    let open = 0;
    let most = 0;
    const fetchImpl = (async () => {
      most = Math.max(most, ++open);
      await new Promise((r) => setTimeout(r, 20));
      open -= 1;
      return new Response(JSON.stringify(CATALOGUE), { status: 200 });
    }) as typeof fetch;
    const { models } = await listModelChoices(cloudConfig(), { fetchImpl });
    expect(most).toBe(2);
    // OpenRouter's rows still come before NVIDIA's.
    const ids = models.map((m) => m.id);
    expect(ids.indexOf('openrouter/qwen/qwen3-coder:free')).toBeGreaterThan(-1);
    expect(ids.indexOf('openrouter/qwen/qwen3-coder:free')).toBeLessThan(ids.indexOf('nvidia/qwen/qwen3-coder:free'));
  });

  it('refetches an hour-old catalogue for the picker, and leaves it alone otherwise', async () => {
    vi.stubEnv('OPENROUTER_API_KEY', 'sk-test');
    await listModelChoices(cloudConfig(), { fetchImpl: catalogueFetch().fetchImpl });
    const hourAgo = (Date.now() - 3_600_000) / 1000;
    utimesSync(join(process.env.QUAIL_DATA_DIR!, 'openrouter-models.json'), hourAgo, hourAgo);
    const plain = catalogueFetch();
    await listModelChoices(cloudConfig(), { fetchImpl: plain.fetchImpl });
    expect(plain.asked).toEqual([]);
    const picker = catalogueFetch();
    await listModelChoices(cloudConfig(), {
      fetchImpl: picker.fetchImpl,
      catalogueMaxAgeMs: PICKER_CATALOGUE_MAX_AGE_MS,
    });
    expect(picker.asked).toEqual(['https://openrouter.ai/api/v1/models']);
  });
});

describe('offeredModels', () => {
  it('answers from this machine and the configured models without asking a catalogue', async () => {
    vi.stubEnv('OPENROUTER_API_KEY', 'sk-test');
    const { asked, fetchImpl } = catalogueFetch();
    const onMac = await offeredModels(macConfig(), ['local/ornith'], { fetchImpl });
    expect(onMac.ids).toEqual(
      expect.arrayContaining(['local/ornith', 'small', 'openrouter/nousresearch/hermes-4-405b']),
    );
    expect(onMac.incomplete).toBe(false);
    await offeredModels(cloudConfig(), ['openrouter/nousresearch/hermes-4-405b'], { fetchImpl });
    expect(asked).toEqual([]);
  });

  it('asks the catalogues for any other model, and says when one could not be read', async () => {
    vi.stubEnv('OPENROUTER_API_KEY', 'sk-test');
    const { asked, fetchImpl } = catalogueFetch();
    const offered = await offeredModels(cloudConfig(), ['openrouter/anthropic/claude-sonnet-5'], { fetchImpl });
    expect(asked).toHaveLength(1);
    expect(offered.ids).toContain('openrouter/anthropic/claude-sonnet-5');
    expect(offered.incomplete).toBe(false);
    vi.stubEnv('QUAIL_DATA_DIR', mkdtempSync(join(tmpdir(), 'quail-modellist-data-')));
    const failing = (async () => new Response('no', { status: 503 })) as typeof fetch;
    const partial = await offeredModels(cloudConfig(), ['openrouter/anthropic/claude-sonnet-5'], {
      fetchImpl: failing,
    });
    expect(partial.ids).not.toContain('openrouter/anthropic/claude-sonnet-5');
    expect(partial.incomplete).toBe(true);
  });

  it('keeps the session model of a hosted provider in the list when the configured models leave it out', async () => {
    vi.stubEnv('NOUS_API_KEY', 'sk-test');
    const { models } = await listModelChoices(cloudConfig(), { current: 'nous/Hermes-5' });
    expect(models.map((m) => m.id)).toEqual(['nous/Hermes-4-405B', 'nous/Hermes-4-70B', 'nous/Hermes-5']);
  });

  // quail knows a server it started by the path `ps` gives, and the `ps` of Linux gives just the name.
  it.runIf(process.platform === 'darwin')(
    'says that the model of a server quail started is loaded while the server runs, and of no other server',
    async () => {
      const server = spawn('/bin/sleep', ['60'], { stdio: 'ignore' });
      try {
        const config = macConfig();
        const own = (models: string[]) => ({ kind: 'llama-server' as const, baseUrl: 'http://127.0.0.1:9/v1', models });
        config.providers = { ...config.providers, quokka: own(['big']), numbat: own(['big']) };
        setProviders(config.providers);
        const details = async () => {
          const { models } = await listModelChoices(config);
          return ['quokka/big', 'numbat/big'].map((id) => models.find((m) => m.id === id)?.detail);
        };
        expect(await details()).toEqual([undefined, undefined]);
        const started = { quokka: { pid: server.pid, bin: '/bin/sleep' } };
        writeFileSync(join(process.env.QUAIL_DATA_DIR ?? '', 'provider-servers.json'), JSON.stringify(started));
        expect(await details()).toEqual(['loaded', undefined]);
      } finally {
        server.kill();
      }
    },
  );
});
