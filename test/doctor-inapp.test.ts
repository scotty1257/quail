import { chmodSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DESKTOP_KEY_NAMES } from '../electron/messages';
import { type Config, DEFAULTS } from '../src/config';
import { CONFIG_FIELDS } from '../src/config/fields';
import { runDoctor } from '../src/doctor';
import type { Check } from '../src/doctor/check';
import { desktopEnvCheck } from '../src/doctor/desktop';
import { localChecks } from '../src/doctor/local';
import { mcpChecks } from '../src/doctor/mcp';
import { modelChecks } from '../src/doctor/models';
import { nvidiaCheck, openRouterCheck } from '../src/doctor/providers';
import { configChecks, dataDirCheck } from '../src/doctor/setup';
import { skillsCheck } from '../src/doctor/skills';
import { gitCheck, webSearchCheck } from '../src/doctor/system';
import { voiceCheck, voiceOutputCheck } from '../src/doctor/voice';
import { setProviders } from '../src/llm/providers';
import { configPath } from '../src/paths';
import { FakeOpenAI } from './fake-openai';

/*
 * What Health advises in the desktop app, beside what `quail doctor` advises in a terminal. The app has no `quail`
 * command and no terminal on that page, so its advice names Settings, the Extensions page or the terminal beside a
 * conversation; the terminal's own words stay as they are.
 */

const PANE = "in a conversation's terminal (View ▸ Terminal)";

beforeEach(() => {
  for (const name of [...DESKTOP_KEY_NAMES, 'OTHER_API_KEY']) vi.stubEnv(name, '');
  vi.stubEnv('QUAIL_DESKTOP_ENV', '');
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => {
      throw new Error('offline');
    }),
  );
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  setProviders(DEFAULTS.providers);
});

const temp = (name: string) => mkdtempSync(join(tmpdir(), `quail-health-${name}-`));

/** The defaults with every server on port 9, where nothing listens. */
function offline(change: (c: Config) => void = () => {}): Config {
  const config = { ...structuredClone(DEFAULTS), host: 'http://127.0.0.1:9', configIssues: [] };
  config.local.port = 9;
  config.providers.local = { kind: 'llama-server', baseUrl: 'http://127.0.0.1:9/v1' };
  change(config);
  setProviders(config.providers);
  return config;
}

const setRoles = (config: Config, model: string) => {
  for (const role of ['ask', 'chat', 'code', 'work', 'heavy', 'fast'] as const) config.models[role] = model;
};

const named = (checks: Check[], name: string) => checks.find((c) => c.name === name);

describe('the keys of hosted providers', () => {
  it('are set in Settings ▸ Keys in the app, and with quail setup in a terminal', async () => {
    expect((await openRouterCheck(false)).detail).toBe(
      'not connected (optional) — quail setup openrouter to use hosted models',
    );
    expect((await openRouterCheck(true)).detail).toBe(
      'not connected (optional) — set OPENROUTER_API_KEY in Settings ▸ Keys to use hosted models',
    );
    expect((await nvidiaCheck(false)).detail).toBe(
      'not connected (optional) — quail setup nvidia to use hosted models',
    );
    expect((await nvidiaCheck(true)).detail).toBe(
      'not connected (optional) — set NVIDIA_API_KEY in Settings ▸ Keys to use hosted models',
    );
  });

  it('are replaced there when the provider refuses them', async () => {
    vi.stubEnv('OPENROUTER_API_KEY', 'bad');
    vi.stubEnv('NVIDIA_API_KEY', 'bad');
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('{}', { status: 401 })),
    );
    expect((await openRouterCheck(false)).fix).toBe('quail setup openrouter (paste a new key)');
    expect((await openRouterCheck(true)).fix).toBe('Set a new OPENROUTER_API_KEY in Settings ▸ Keys');
    expect((await nvidiaCheck(false)).fix).toBe('quail setup nvidia (paste a new key)');
    expect((await nvidiaCheck(true)).fix).toBe('Set a new NVIDIA_API_KEY in Settings ▸ Keys');
  });

  it('are asked for where the app reads that provider’s key', async () => {
    const config = offline((c) => {
      setRoles(c, '');
      c.models.code = 'nous/Hermes-4-70B';
      c.models.heavy = 'other/big';
      c.models.fast = 'keyless/small';
      c.providers.other = { baseUrl: 'https://other.example/v1', apiKeyEnv: 'OTHER_API_KEY' };
      c.providers.keyless = { baseUrl: 'https://keyless.example/v1' };
    });
    const fixes = async (inApp: boolean) => (await modelChecks(config, inApp)).map((c) => c.fix);
    expect(await fixes(false)).toEqual([
      'quail setup nous (or export NOUS_API_KEY=…)',
      'quail setup other (or export OTHER_API_KEY=…)',
      'quail setup keyless',
    ]);
    expect(await fixes(true)).toEqual([
      'Set NOUS_API_KEY in Settings ▸ Keys',
      'Export OTHER_API_KEY in ~/.zshrc, then quit and reopen Quail',
      'Set apiKey under [providers.keyless] in config.toml (Settings ▸ Engine)',
    ]);
  });
});

describe('Ollama', () => {
  it('is started from its own app, and its address is in config.toml', async () => {
    const config = offline((c) => setRoles(c, 'qwen3.5:4b'));
    const fix = async (inApp: boolean) => named(await modelChecks(config, inApp), 'Ollama')?.fix;
    expect(await fix(false)).toBe('Start it with `ollama serve` (or open the Ollama app), or set host in the config');
    expect(await fix(true)).toBe('Open the Ollama app, or set host in config.toml (Settings ▸ Engine)');
  });

  it('is given a missing model in a conversation’s terminal, or the role another one in Settings', async () => {
    vi.unstubAllGlobals();
    const server = createServer((_req, res) => res.end('{"models":[],"version":"0"}'));
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const config = offline((c) => {
      setRoles(c, '');
      c.host = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      c.models.code = 'qwen3.5:4b';
      c.models.embed = 'nomic';
    });
    const fix = async (model: string, inApp: boolean) => named(await modelChecks(config, inApp), `Model ${model}`)?.fix;
    try {
      expect(await fix('qwen3.5:4b', false)).toBe('`ollama pull qwen3.5:4b`, or set models.code in the config');
      expect(await fix('qwen3.5:4b', true)).toBe(
        `Run \`ollama pull qwen3.5:4b\` ${PANE}, or choose another model in Settings ▸ Models`,
      );
      // Settings has no field for the embedding model.
      expect(await fix('nomic', true)).toBe(
        `Run \`ollama pull nomic\` ${PANE}, or set models.embed in config.toml (Settings ▸ Engine)`,
      );
    } finally {
      server.close();
    }
  });
});

describe('the local server', () => {
  const missing = { findBin: () => undefined };
  const found = { findBin: () => '/opt/bin/llama-server' };

  it('is installed from a conversation’s terminal, and its folder and start are in Settings', async () => {
    const config = offline((c) => {
      c.local.models = join(temp('gone'), 'models');
    });
    const stopped = offline((c) => {
      c.local.start = false;
    });
    const fix = async (name: string, inApp: boolean) =>
      named(await localChecks(config, { ...missing, inApp }), name)?.fix;
    expect(await fix('llama-server', false)).toBe(
      'brew install llama.cpp, or set [local] start = false and run a server yourself',
    );
    expect(await fix('llama-server', true)).toBe(`Run \`brew install llama.cpp\` ${PANE}`);
    expect(await fix('Local models', false)).toBe(
      'Put your GGUF models there, or set [local] models in the config to the folder that has them',
    );
    expect(await fix('Local models', true)).toBe(
      'Put your GGUF models there, or set Models folder in Settings ▸ Local server to the folder that has them',
    );
    expect(named(await localChecks(stopped, { inApp: false }), 'Local server')?.fix).toBe(
      'Start llama-server on that port, or set [local] start = true to let quail start it',
    );
    expect(named(await localChecks(stopped, { inApp: true }), 'Local server')?.fix).toBe(
      'Turn on Start llama-server if it is not running in Settings ▸ Local server',
    );
  });

  it('is given another of its models in Settings', async () => {
    const config = offline((c) => {
      c.local.models = temp('gguf');
      writeFileSync(join(c.local.models, 'Other-9B.gguf'), 'x');
    });
    const fix = async (inApp: boolean) => named(await localChecks(config, { ...found, inApp }), 'Local models')?.fix;
    expect(await fix(false)).toBe(`Use one of Other-9B (local/<name>), or put the GGUF in ${config.local.models}`);
    expect(await fix(true)).toBe(
      `Choose one of Other-9B in Settings ▸ Models, or put the GGUF in ${config.local.models}`,
    );
  });

  it('is stopped from a conversation’s terminal when it serves the wrong models or missed one’s projector', async () => {
    vi.unstubAllGlobals();
    const f = new FakeOpenAI('llama');
    f.routerModels = [{ id: 'ornith-35b-gguf', status: 'loaded' }];
    await f.start();
    try {
      const config = offline((c) => {
        c.local.port = Number(new URL(f.base).port);
        c.local.models = temp('gguf');
        c.providers.local = { kind: 'llama-server', baseUrl: `http://127.0.0.1:${c.local.port}/v1` };
        const folder = join(c.local.models, 'ornith-35b-gguf');
        mkdirSync(folder);
        writeFileSync(join(folder, 'Ornith.gguf'), 'x');
        writeFileSync(join(folder, 'mmproj-F16.gguf'), 'x');
      });
      const fix = async (name: string, inApp: boolean) =>
        named(await localChecks(config, { ...found, inApp }), name)?.fix;
      const unseen = "ornith-35b-gguf has a vision projector the running server didn't load";
      expect(await fix('Local models', false)).toBe(
        `${unseen}: restart llama-server (pkill llama-server; quail starts it again) so it can see images`,
      );
      expect(await fix('Local models', true)).toBe(
        `${unseen}. Run \`pkill llama-server\` ${PANE}: Quail starts it again, and then it can see images`,
      );
      f.singleModel = '/models/Ornith.gguf';
      expect(await fix('Local server', false)).toBe(
        'Stop it (pkill llama-server) so quail starts one that serves every model.',
      );
      expect(await fix('Local server', true)).toBe(
        `Run \`pkill llama-server\` ${PANE} so Quail starts one that serves every model, or set another Port in Settings ▸ Local server`,
      );
    } finally {
      f.close();
    }
  });
});

describe('the rest of Health', () => {
  it('names the pages and settings that hold what the terminal’s commands change', async () => {
    mkdirSync(dirname(configPath()), { recursive: true });
    writeFileSync(configPath(), '');
    const config = offline((c) => {
      c.profile = 'ornith';
      c.configIssues = [{ path: 'maxSteps', message: 'must be a number' }];
      c.mcp.servers.broken = { command: '/nonexistent-quail-mcp' };
    });
    expect(configChecks(config, false)).toMatchObject([
      { name: 'Config', fix: expect.stringMatching(/^Edit \/.*config\.toml$/) },
      { name: 'Profile', detail: 'ornith (`quail profile check` compares it with the server)' },
    ]);
    expect(configChecks(config, true)).toMatchObject([
      { name: 'Config', fix: 'Correct it in config.toml (Settings ▸ Engine)' },
      { name: 'Profile', detail: 'ornith' },
    ]);
    expect(dataDirCheck(false).fix).toBe(
      'quail sessions prune <days> removes old sessions; lower checkpointDays / telemetryDays to keep less',
    );
    expect(dataDirCheck(true).fix).toBe(
      'Delete conversations you no longer need on the Conversations page, or keep checkpoints and the log for fewer days in Settings ▸ Housekeeping',
    );
    expect((await mcpChecks(config, false))[0].fix).toBe('Check [mcp.servers.broken] command and args');
    expect((await mcpChecks(config, true))[0].fix).toBe('Check its command and arguments on the Extensions page');
    expect(webSearchCheck(config, false).detail).toBe(
      'duckduckgo (no key needed; `quail setup search` for better results)',
    );
    expect(webSearchCheck(config, true).detail).toBe(
      'duckduckgo (no key needed; a search key in Settings ▸ Keys gives better results)',
    );
  });

  it('asks for /trust, without the command for a shell', () => {
    const cwd = temp('project');
    mkdirSync(join(cwd, '.quail', 'skills', 'deploy'), { recursive: true });
    writeFileSync(
      join(cwd, '.quail', 'skills', 'deploy', 'SKILL.md'),
      '---\nname: deploy\ndescription: Deploys\n---\n',
    );
    expect(skillsCheck(cwd, false).fix).toBe('Read it, then run /trust (or `quail trust`) to load project skills');
    expect(skillsCheck(cwd, true).fix).toBe('Read it, then run /trust in a conversation there to load project skills');
  });

  it('sends commands that install something to a conversation’s terminal', async () => {
    vi.stubEnv('PATH', temp('bin'));
    expect(gitCheck(false).fix).toBe('Install git (`xcode-select --install`)');
    expect(gitCheck(true).fix).toBe(`Install git: run \`xcode-select --install\` ${PANE}`);
    vi.stubEnv('QUAIL_DESKTOP_ENV', 'fallback');
    expect(desktopEnvCheck()?.fix).toBe(
      `Run \`zsh -ilc env\` ${PANE}: it must finish within 5 seconds. Then quit and reopen Quail.`,
    );
  });

  it('says where voice’s commands and settings go, and asks for no recorder, which the app has no use for', () => {
    vi.stubEnv('PATH', temp('bin'));
    const { voice } = DEFAULTS;
    const where = `Run commands ${PANE}; [voice] settings are in Settings ▸ Voice or config.toml (Settings ▸ Engine).`;
    expect(voiceCheck({ voice }, false).detail).not.toContain('View ▸ Terminal');
    expect(voiceCheck({ voice }, true).detail).toMatch(/^not set up — Voice input needs whisper\.cpp: /);
    expect(voiceCheck({ voice }, true).detail).toContain(where);
    expect(voiceCheck({ voice: { ...voice, input: false } }, true).detail).toBe(
      'off — turn on Voice input in Settings ▸ Voice',
    );
    expect(voiceOutputCheck({ voice }, false).detail).not.toContain('View ▸ Terminal');
    expect(voiceOutputCheck({ voice }, true).detail).toContain('The Kokoro voice is not installed');
    expect(voiceOutputCheck({ voice }, true).detail).toContain(where);
  });

  it('says that the app’s voice needs Kokoro, where a terminal has macOS say', () => {
    const { voice } = DEFAULTS;
    const needs = 'the mic button, Talk and Read answers aloud need the Kokoro voice';
    const say = { voice: { ...voice, engine: 'say' as const } };
    expect(voiceOutputCheck(say, false).detail).toBe('macOS say ([voice] engine = "say")');
    expect(voiceOutputCheck(say, true)).toEqual({
      name: 'Voice output',
      status: 'ok',
      detail: `off in the app — ${needs}, and Speech engine is say, which speaks only in a terminal. Choose kokoro in Settings ▸ Voice, then quit and reopen Quail.`,
    });
    expect(voiceOutputCheck({ voice }, true).detail).toMatch(
      new RegExp(`^not set up — ${needs}\\. The Kokoro voice is not installed`),
    );
    const broken = voiceOutputCheck({ voice: { ...voice, ttsModel: '/nowhere' } }, true);
    expect(broken).toMatchObject({
      status: 'warn',
      detail: expect.stringContaining(`off — ${needs}. [voice] ttsModel`),
    });
  });

  it.runIf(process.platform === 'darwin')('says where to run the command that installs swiftc', async () => {
    vi.stubEnv('QUAIL_SCREEN_HELPER', '');
    vi.doMock('../src/screen', async (original) => {
      const real = await original<typeof import('../src/screen')>();
      const ensureHelper = async () => {
        throw new real.ScreenError("quail can't build its screen helper without swiftc", 'no-swiftc');
      };
      return { ...real, ensureHelper };
    });
    vi.resetModules();
    try {
      const { screenCheck } = await import('../src/doctor/screen');
      expect((await screenCheck('darwin', undefined, false)).fix).toBe('Run `xcode-select --install`');
      expect((await screenCheck('darwin', undefined, true)).fix).toBe(`Run \`xcode-select --install\` ${PANE}`);
    } finally {
      vi.doUnmock('../src/screen');
      vi.resetModules();
    }
  });
});

describe('the whole report in the app', () => {
  /** Every check, with as much as possible wrong. */
  const report = async (inApp: boolean) => {
    vi.stubEnv('PATH', temp('bin'));
    // A screen helper that has neither permission.
    const helper = join(temp('helper'), 'helper');
    writeFileSync(helper, `#!/bin/sh\necho '{"accessibility":false,"screenRecording":false}'\n`);
    chmodSync(helper, 0o755);
    vi.stubEnv('QUAIL_SCREEN_HELPER', helper);
    const config = offline((c) => {
      c.models.fast = 'qwen3.5:4b';
      c.models.heavy = 'openrouter/big';
      c.profile = 'ornith';
      c.local.models = join(temp('gone'), 'models');
      c.mcp.servers.broken = { command: '/nonexistent-quail-mcp' };
    });
    return runDoctor(config, { tty: { isTTY: false }, cwd: temp('project'), inApp });
  };

  it('has no line about the terminal it is not in', async () => {
    expect(named(await report(false), 'Terminal')?.detail).toBe(
      'stdout is not a terminal — the interactive app needs one (scripts can use -p)',
    );
    expect(named(await report(true), 'Terminal')).toBeUndefined();
  });

  it('names no quail command, and only settings sections there are', async () => {
    const lines = (await report(true)).flatMap((c) => [c.detail, c.fix ?? '']);
    expect(lines.filter((l) => /\bquail (setup|config|sessions|profile|trust|doctor|models)\b/.test(l))).toEqual([]);
    const sections = new Set(['Keys', 'Engine', ...CONFIG_FIELDS.map((f) => f.section)]);
    const mentioned = lines.flatMap((l) => [...l.matchAll(/Settings ▸ (Local server|\w+)/g)].map((m) => m[1]));
    expect(mentioned.length).toBeGreaterThan(5);
    expect(mentioned.filter((s) => !sections.has(s))).toEqual([]);
  });
});
