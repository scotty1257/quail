import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  advice,
  connectAdvice,
  installHeavyAdvice,
  missingKeyAdvice,
  missingProfileAdvice,
  refusedKeyAdvice,
  remoteLoginAdvice,
  unsharedMemoryAdvice,
  WORDS,
} from '../src/advice';
import { applyProfile, DEFAULTS } from '../src/config';
import { cmdConfig } from '../src/interaction/slash/session';
import { chatStream } from '../src/llm/client';
import { DEFAULT_PROVIDERS, remoteModel, setProviders } from '../src/llm/providers';
import { syncSummary } from '../src/memory/sync';
import { ensureLlamaServer } from '../src/models/llamastart';
import { createSession } from '../src/modes';
import { screenPerms } from '../src/screen';
import { perfReport } from '../src/telemetry/perf';
import { imageGenTool } from '../src/tools/imagegen';
import { search } from '../src/tools/web';
import type { Surface } from '../src/util/surface';
import { FakeOllama } from './fake-ollama';
import { tempDir, toolCtx } from './helpers';

/*
 * What quail says to do next, by where it is read. The terminal's words are pinned as they were; the app and quail web
 * have no `quail` command to type, so theirs name Settings, config.toml, the terminal beside a conversation or a
 * secret on the server.
 */

const at = vi.hoisted(() => ({ surface: 'terminal' as string }));
vi.mock('../src/util/surface', () => ({ surface: () => at.surface, servesBrowsers: () => {} }));
const on = (surface: Surface) => {
  at.surface = surface;
};

const PANE = "in a conversation's terminal (View ▸ Terminal)";

beforeEach(() => {
  on('terminal');
  vi.stubEnv('QUAIL_CONFIG_DIR', tempDir('advice-config'));
  vi.stubEnv('QUAIL_DATA_DIR', tempDir('advice-data'));
  for (const key of ['OPENROUTER_API_KEY', 'TINYFISH_API_KEY', 'OLLAMA_API_KEY', 'BRAVE_API_KEY', 'FIRECRAWL_API_KEY'])
    vi.stubEnv(key, '');
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  setProviders(DEFAULT_PROVIDERS);
});

describe('the words by surface', () => {
  const router = () => {
    const r = remoteModel('openrouter/x/y');
    if (!r) throw new Error('no provider');
    return r;
  };

  it.each<[Surface, string, string, string]>([
    [
      'terminal',
      'Set one with `quail setup openrouter (or export OPENROUTER_API_KEY=…)` (see quail models).',
      'check your openrouter key (quail setup openrouter (or export OPENROUTER_API_KEY=…))',
      'Run quail setup openrouter',
    ],
    [
      'app',
      'Set OPENROUTER_API_KEY in Settings ▸ Keys.',
      'check your openrouter key: set OPENROUTER_API_KEY in Settings ▸ Keys',
      'Set OPENROUTER_API_KEY in Settings ▸ Keys',
    ],
    [
      'web',
      'Set OPENROUTER_API_KEY on the server with `fly secrets set OPENROUTER_API_KEY=…`.',
      'check your openrouter key: set OPENROUTER_API_KEY on the server with `fly secrets set OPENROUTER_API_KEY=…`',
      'Set OPENROUTER_API_KEY on the server with `fly secrets set OPENROUTER_API_KEY=…`',
    ],
  ])('says in the %s how to give a provider its key', (surface, missing, refused, connect) => {
    on(surface);
    expect(missingKeyAdvice(router())).toBe(missing);
    expect(refusedKeyAdvice(router())).toBe(refused);
    expect(connectAdvice('openrouter')).toBe(connect);
  });

  it('names config.toml for a provider of your own that has no key variable', () => {
    setProviders({ mine: { baseUrl: 'https://mine.example/v1' } });
    on('app');
    expect(connectAdvice('mine')).toBe('Set apiKey under [providers.mine] in config.toml (Settings ▸ Engine)');
    on('web');
    expect(connectAdvice('mine')).toBe('Set apiKey under [providers.mine] in config.toml on the server');
  });

  it.each<[Surface, string]>([
    ['terminal', 'Run ollama pull big'],
    ['app', `Run \`ollama pull big\` ${PANE}`],
    ['web', 'Choose another heavy model in Settings ▸ Models'],
  ])('says in the %s how to get a heavy model that is not installed', (surface, words) => {
    on(surface);
    expect(installHeavyAdvice('big')).toBe(words);
  });

  it.each<[Surface, string]>([
    ['terminal', 'List them with `quail profile list`, or remove profile = "p" from /c/config.toml.'],
    ['app', 'Remove profile = "p" from /c/config.toml.'],
    ['web', 'Remove profile = "p" from /c/config.toml.'],
  ])('says in the %s what to do about a missing profile', (surface, words) => {
    on(surface);
    expect(missingProfileAdvice('p', '/c/config.toml')).toBe(words);
  });

  it.each<[Surface, string, string]>([
    [
      'terminal',
      'Memory stays on this Mac. Run quail remote login <address> to share it with quail web.',
      'This Mac is not signed in to https://q.example. Run quail remote login https://q.example.',
    ],
    [
      'app',
      `Memory stays on this Mac. To share it with quail web, run \`quail remote login <address>\` ${PANE}, then quit and reopen Quail.`,
      `This Mac is not signed in to https://q.example. Run \`quail remote login https://q.example\` ${PANE}.`,
    ],
    [
      'web',
      'Your Mac syncs its memory with this server, so there is nothing to sync from here.',
      'This server is not signed in to https://q.example. Remove memory.remote from config.toml on the server: your Mac syncs with it, not the other way round.',
    ],
  ])('says in the %s where memory syncs', (surface, unshared, login) => {
    on(surface);
    expect(unsharedMemoryAdvice()).toBe(unshared);
    expect(remoteLoginAdvice('https://q.example')).toBe(login);
    expect(syncSummary({ local: true }, '').text).toBe(unshared);
    expect(syncSummary({ signedOut: true }, 'https://q.example').text).toBe(login);
  });

  it('names no quail command, and no export, outside the terminal', () => {
    const topics = Object.keys(WORDS) as (keyof typeof WORDS)[];
    expect(topics.length).toBeGreaterThan(5);
    for (const topic of topics)
      for (const surface of ['app', 'web'] as const)
        expect(advice(topic, surface), `${topic} on ${surface}`).not.toMatch(/\bquail [a-z]+|\bexport\b/);
  });

  it('keeps the terminal’s words', () => {
    expect(advice('searchOff', 'terminal')).toBe(
      'Set TINYFISH_API_KEY, OLLAMA_API_KEY, BRAVE_API_KEY or FIRECRAWL_API_KEY, or web.searxngUrl in the quail config.',
    );
    expect(advice('tinyfishKey', 'terminal')).toBe('check TINYFISH_API_KEY, or run quail setup tinyfish');
    expect(advice('searchLimited', 'terminal')).toBe(
      'Try again shortly, or run `quail setup search` to configure another provider.',
    );
    expect(advice('searchSetup', 'terminal')).toBe('run `quail setup search`');
    expect(advice('imageKey', 'terminal')).toBe(
      'Set OPENROUTER_API_KEY, or run `quail setup openrouter`, then ask again.',
    );
    expect(advice('ollamaDown', 'terminal')).toBe('Start it with `ollama serve` (or open the Ollama app).');
    expect(advice('ollamaModel', 'terminal')).toBe('try `ollama pull <model>` or /model.');
    expect(advice('llamaServer', 'terminal')).toBe(
      'Install it with `brew install llama.cpp`, or set [local] start = false and run a server yourself.',
    );
    expect(advice('screenHelper', 'terminal')).toBe('run quail doctor to rebuild it');
    expect(advice('contextSize', 'terminal')).toBe(' — run quail bench context to measure');
  });
});

describe('the messages take them where they are read', () => {
  const signal = new AbortController().signal;
  const failure = (run: Promise<unknown>) =>
    run.then(
      () => 'nothing failed',
      (e: Error) => e.message,
    );
  const ask = async (model: string) => {
    for await (const _ of chatStream('http://127.0.0.1:9', {
      model,
      messages: [],
      carries: undefined,
      holdsMoney: false,
      numCtx: 1,
    }));
  };

  it('a model whose provider has no key, or a refused one', async () => {
    on('app');
    expect(await failure(ask('openrouter/x/y'))).toBe(
      'No API key for openrouter. Set OPENROUTER_API_KEY in Settings ▸ Keys.',
    );
    vi.stubEnv('OPENROUTER_API_KEY', 'bad');
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('{"error":{"message":"No auth"}}', { status: 401 })),
    );
    expect(await failure(ask('openrouter/x/y'))).toBe(
      'openrouter 401: No auth — check your openrouter key: set OPENROUTER_API_KEY in Settings ▸ Keys',
    );
  });

  it('a web search without a working key, or one that is rate-limited', async () => {
    on('web');
    const config = { ...DEFAULTS, web: { ...DEFAULTS.web, provider: 'tinyfish' as const } };
    expect(await failure(search(config, 'q', 3, signal))).toContain(
      'on the server with `fly secrets set`, or web.searxngUrl in config.toml on the server',
    );
    vi.stubEnv('TINYFISH_API_KEY', 'tf');
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('{}', { status: 401 })),
    );
    expect(await failure(search(config, 'q', 3, signal))).toBe(
      'TinyFish search: HTTP 401 (set a working TINYFISH_API_KEY on the server with `fly secrets set TINYFISH_API_KEY=…`)',
    );
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('anomaly')),
    );
    const free = { ...DEFAULTS, web: { ...DEFAULTS.web, provider: 'duckduckgo' as const } };
    expect(await failure(search(free, 'q', 3, signal))).toBe(
      'DuckDuckGo is rate-limiting this machine. Try again shortly, or set TINYFISH_API_KEY on the server with `fly secrets set TINYFISH_API_KEY=…` to search with TinyFish.',
    );
  });

  it('a llama-server that is not installed', async () => {
    on('app');
    const local = { ...DEFAULTS.local, port: 9, models: join(tempDir('advice-models'), 'none') };
    expect(await failure(ensureLlamaServer(local, { findBin: () => undefined }))).toBe(
      `llama-server isn't installed (not on PATH). Run \`brew install llama.cpp\` ${PANE}, or turn off Start llama-server if it is not running in Settings ▸ Local server and run a server yourself.`,
    );
  });

  it('Ollama when it is down, or lacks the model', async () => {
    on('app');
    const run = (host: string) =>
      failure(
        (async () => {
          for await (const _ of chatStream(host, {
            model: 'small',
            messages: [],
            carries: undefined,
            holdsMoney: false,
            numCtx: 1,
          }));
        })(),
      );
    expect(await run('http://127.0.0.1:1')).toBe(
      "Can't reach Ollama at http://127.0.0.1:1. Open the Ollama app, or choose another model with /model.",
    );
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('{"error":"model \'small\' not found"}', { status: 404 })),
    );
    // Another address: the client of the first one keeps the real fetch.
    expect(await run('http://127.0.0.1:2')).toContain(
      `— run \`ollama pull <model>\` ${PANE}, or choose another with /model.`,
    );
  });

  it('a picture asked for without a key', async () => {
    on('app');
    const hosted = { ...structuredClone(DEFAULTS), images: { ...DEFAULTS.images, local: false } };
    const result = await imageGenTool(hosted).run({ prompt: 'an egg' }, toolCtx(tempDir('advice')));
    expect(result).toMatchObject({
      output: expect.stringContaining('No OpenRouter key. Set OPENROUTER_API_KEY in Settings ▸ Keys, then ask again.'),
    });
  });

  it('a screen helper that is gone', async () => {
    on('app');
    const helper = join(tempDir('advice-helper'), 'nope');
    expect(await failure(screenPerms({ helper }))).toContain('; open Health to rebuild it');
  });

  it('an empty reply that the heavy model can’t retry, /config and /perf', async () => {
    // quail asks OpenRouter for a model's context size, key or no key; here it is out of reach.
    const { fetch } = globalThis;
    vi.stubGlobal('fetch', async (url: string | URL, init?: RequestInit) => {
      if (String(url).startsWith('https://openrouter.ai/')) throw new TypeError('fetch failed');
      return fetch(url, init);
    });
    const fake = new FakeOllama();
    await fake.start();
    try {
      on('app');
      const config = {
        ...structuredClone(DEFAULTS),
        host: fake.host,
        grounding: 'off' as const,
        checkpoints: false,
        escalateAfter: 3,
        web: { ...DEFAULTS.web, provider: 'tinyfish' as const },
        models: { ...DEFAULTS.models, chat: 'small', heavy: 'big', fast: 'small' },
      };
      const session = createSession({ config, mode: 'chat', cwd: tempDir('advice-cwd'), model: 'small' });
      const notices = async (heavy: string) => {
        config.models.heavy = heavy;
        fake.script = [{ content: '' }];
        const said: string[] = [];
        for await (const e of session.run('hi', { signal, approve: async () => 'yes' }))
          if (e.type === 'notice') said.push(e.text);
        return said.join('\n');
      };
      expect(await notices('not-pulled')).toContain(
        `couldn't retry on it. Run \`ollama pull not-pulled\` ${PANE}, or send your message again.`,
      );
      expect(await notices('openrouter/x/y')).toContain(
        "couldn't retry on it. Set OPENROUTER_API_KEY in Settings ▸ Keys, or send your message again.",
      );
      expect(perfReport(session)).toMatch(/\(num_ctx [\d,]+\) \|/);
      const say = vi.fn();
      cmdConfig({ host: { session: () => session, say } } as never);
      expect(say.mock.calls[0][0]).toContain('- Web search: not configured — set TINYFISH_API_KEY in Settings ▸ Keys');
    } finally {
      fake.close();
    }
  });

  it('a profile that is missing', () => {
    on('app');
    const config = { ...structuredClone(DEFAULTS), profile: 'nope' };
    applyProfile(config);
    expect(config.profileError).toMatch(
      /^Profile "nope" not found \(.*\)\. Remove profile = "nope" from .*config\.toml\.$/,
    );
  });
});
