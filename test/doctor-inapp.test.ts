import { chmodSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DESKTOP_KEY_NAMES } from '../electron/messages';
import { type Config, DEFAULTS } from '../src/config';
import { CONFIG_FIELDS } from '../src/config/fields';
import { doctorMarkdown, runDoctor } from '../src/doctor';
import type { Check } from '../src/doctor/check';
import { desktopEnvCheck } from '../src/doctor/desktop';
import { localChecks } from '../src/doctor/local';
import { mcpChecks } from '../src/doctor/mcp';
import { modelChecks } from '../src/doctor/models';
import { nvidiaCheck, openRouterCheck } from '../src/doctor/providers';
import { configChecks, dataDirCheck } from '../src/doctor/setup';
import { skillsCheck } from '../src/doctor/skills';
import { gitCheck, sandboxChecks, webSearchCheck } from '../src/doctor/system';
import { PAGE_ENGINE, voiceCheck, voiceOutputCheck } from '../src/doctor/voice';
import { setProviders } from '../src/llm/providers';
import { configPath } from '../src/paths';
import type { Surface } from '../src/util/surface';
import { FakeOpenAI } from './fake-openai';

/*
 * What Health advises in the desktop app and on quail web, beside what `quail doctor` advises in a terminal. The app
 * has no `quail` command and no terminal on that page, so its advice names Settings, the Extensions page or the
 * terminal beside a conversation. A browser can change neither the server's keys nor its machine settings, so there
 * the advice names what to set on the server. The terminal's own words stay as they are.
 */

const PANE = "in a conversation's terminal (View ▸ Terminal)";
const SERVER_CONFIG = 'config.toml on the server';
/** How a key is set on the server. */
const secret = (key: string) => `${key} on the server with \`fly secrets set ${key}=…\``;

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
    expect((await openRouterCheck('terminal')).detail).toBe(
      'not connected (optional) — quail setup openrouter to use hosted models',
    );
    expect((await openRouterCheck('app')).detail).toBe(
      'not connected (optional) — set OPENROUTER_API_KEY in Settings ▸ Keys to use hosted models',
    );
    expect((await nvidiaCheck('terminal')).detail).toBe(
      'not connected (optional) — quail setup nvidia to use hosted models',
    );
    expect((await nvidiaCheck('app')).detail).toBe(
      'not connected (optional) — set NVIDIA_API_KEY in Settings ▸ Keys to use hosted models',
    );
    expect((await openRouterCheck('web')).detail).toBe(
      `not connected (optional) — set ${secret('OPENROUTER_API_KEY')} to use hosted models`,
    );
    expect((await nvidiaCheck('web')).detail).toBe(
      `not connected (optional) — set ${secret('NVIDIA_API_KEY')} to use hosted models`,
    );
  });

  it('are replaced there when the provider refuses them', async () => {
    vi.stubEnv('OPENROUTER_API_KEY', 'bad');
    vi.stubEnv('NVIDIA_API_KEY', 'bad');
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('{}', { status: 401 })),
    );
    expect((await openRouterCheck('terminal')).fix).toBe('quail setup openrouter (paste a new key)');
    expect((await openRouterCheck('app')).fix).toBe('Set a new OPENROUTER_API_KEY in Settings ▸ Keys');
    expect((await nvidiaCheck('terminal')).fix).toBe('quail setup nvidia (paste a new key)');
    expect((await nvidiaCheck('app')).fix).toBe('Set a new NVIDIA_API_KEY in Settings ▸ Keys');
    expect((await openRouterCheck('web')).fix).toBe(`Set a new ${secret('OPENROUTER_API_KEY')}`);
    expect((await nvidiaCheck('web')).fix).toBe(`Set a new ${secret('NVIDIA_API_KEY')}`);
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
    const fixes = async (at: Surface) => (await modelChecks(config, at)).map((c) => c.fix);
    expect(await fixes('terminal')).toEqual([
      'quail setup nous (or export NOUS_API_KEY=…)',
      'quail setup other (or export OTHER_API_KEY=…)',
      'quail setup keyless',
    ]);
    expect(await fixes('app')).toEqual([
      'Set NOUS_API_KEY in Settings ▸ Keys',
      'Export OTHER_API_KEY in ~/.zshrc, then quit and reopen Quail',
      'Set apiKey under [providers.keyless] in config.toml (Settings ▸ Engine)',
    ]);
    expect(await fixes('web')).toEqual([
      `Set ${secret('NOUS_API_KEY')}`,
      `Set ${secret('OTHER_API_KEY')}`,
      `Set apiKey under [providers.keyless] in ${SERVER_CONFIG}`,
    ]);
  });
});

describe('Ollama', () => {
  it('is started from its own app, and its address is in config.toml', async () => {
    const config = offline((c) => setRoles(c, 'qwen3.5:4b'));
    const fix = async (at: Surface) => named(await modelChecks(config, at), 'Ollama')?.fix;
    expect(await fix('terminal')).toBe(
      'Start it with `ollama serve` (or open the Ollama app), or set host in the config',
    );
    expect(await fix('app')).toBe('Open the Ollama app, or set host in config.toml (Settings ▸ Engine)');
    expect(await fix('web')).toBe(
      `Set host in ${SERVER_CONFIG} and restart Quail, or choose another model in Settings ▸ Models`,
    );
  });

  it('is said to have one model, or several', async () => {
    vi.unstubAllGlobals();
    let models = [{ name: 'finch:8b', size: 5e9 }];
    const server = createServer((_req, res) => res.end(JSON.stringify({ models, version: '0' })));
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const config = offline((c) => {
      setRoles(c, 'finch:8b');
      c.host = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    });
    const detail = async () => named(await modelChecks(config, 'app'), 'Ollama')?.detail;
    try {
      expect(await detail()).toContain(' · 1 model · ');
      models = [...models, { name: 'wren:3b', size: 2e9 }];
      expect(await detail()).toContain(' · 2 models · ');
    } finally {
      server.close();
    }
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
    const fix = async (model: string, at: Surface) => named(await modelChecks(config, at), `Model ${model}`)?.fix;
    try {
      expect(await fix('qwen3.5:4b', 'terminal')).toBe('`ollama pull qwen3.5:4b`, or set models.code in the config');
      expect(await fix('qwen3.5:4b', 'app')).toBe(
        `Run \`ollama pull qwen3.5:4b\` ${PANE}, or choose another model in Settings ▸ Models`,
      );
      // Settings has no field for the embedding model.
      expect(await fix('nomic', 'app')).toBe(
        `Run \`ollama pull nomic\` ${PANE}, or set models.embed in config.toml (Settings ▸ Engine)`,
      );
      expect(await fix('qwen3.5:4b', 'web')).toBe(
        'Run `ollama pull qwen3.5:4b` on the server, or choose another model in Settings ▸ Models',
      );
      expect(await fix('nomic', 'web')).toBe(
        `Run \`ollama pull nomic\` on the server, or set models.embed in ${SERVER_CONFIG}`,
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
    const fix = async (name: string, at: Surface) => named(await localChecks(config, { ...missing, at }), name)?.fix;
    expect(await fix('llama-server', 'terminal')).toBe(
      'brew install llama.cpp, or set [local] start = false and run a server yourself',
    );
    expect(await fix('llama-server', 'app')).toBe(`Run \`brew install llama.cpp\` ${PANE}`);
    expect(await fix('Local models', 'terminal')).toBe(
      'Put your GGUF models there, or set [local] models in the config to the folder that has them',
    );
    expect(await fix('Local models', 'app')).toBe(
      'Put your GGUF models there, or set Models folder in Settings ▸ Local server to the folder that has them',
    );
    expect(named(await localChecks(stopped, { at: 'terminal' }), 'Local server')?.fix).toBe(
      'Start llama-server on that port, or set [local] start = true to let quail start it',
    );
    expect(named(await localChecks(stopped, { at: 'app' }), 'Local server')?.fix).toBe(
      'Turn on Start llama-server if it is not running in Settings ▸ Local server',
    );
    expect(await fix('llama-server', 'web')).toBe(
      `Install llama.cpp on the server, or set [local] start = false in ${SERVER_CONFIG} and run a server yourself`,
    );
    expect(await fix('Local models', 'web')).toBe(
      `Put your GGUF models there, or set [local] models in ${SERVER_CONFIG} to the folder that has them and restart Quail`,
    );
    expect(named(await localChecks(stopped, { at: 'web' }), 'Local server')?.fix).toBe(
      `Set [local] start = true in ${SERVER_CONFIG} and restart Quail`,
    );
  });

  it('is given another of its models in Settings', async () => {
    const config = offline((c) => {
      c.local.models = temp('gguf');
      writeFileSync(join(c.local.models, 'Other-9B.gguf'), 'x');
    });
    const fix = async (at: Surface) => named(await localChecks(config, { ...found, at }), 'Local models')?.fix;
    expect(await fix('terminal')).toBe(`Use one of Other-9B (local/<name>), or put the GGUF in ${config.local.models}`);
    expect(await fix('app')).toBe(
      `Choose one of Other-9B in Settings ▸ Models, or put the GGUF in ${config.local.models}`,
    );
    expect(await fix('web')).toBe(await fix('app'));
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
      const fix = async (name: string, at: Surface) => named(await localChecks(config, { ...found, at }), name)?.fix;
      const unseen = "ornith-35b-gguf has a vision projector the running server didn't load";
      expect(await fix('Local models', 'terminal')).toBe(
        `${unseen}: restart llama-server (pkill llama-server; quail starts it again) so it can see images`,
      );
      expect(await fix('Local models', 'app')).toBe(
        `${unseen}. Run \`pkill llama-server\` ${PANE}: Quail starts it again, and then it can see images`,
      );
      expect(await fix('Local models', 'web')).toBe(
        `${unseen}. Run \`pkill llama-server\` on the server: Quail starts it again, and then it can see images`,
      );
      f.singleModel = '/models/Ornith.gguf';
      expect(await fix('Local server', 'terminal')).toBe(
        'Stop it (pkill llama-server) so quail starts one that serves every model.',
      );
      expect(await fix('Local server', 'app')).toBe(
        `Run \`pkill llama-server\` ${PANE} so Quail starts one that serves every model, or set another Port in Settings ▸ Local server`,
      );
      expect(await fix('Local server', 'web')).toBe(
        `Run \`pkill llama-server\` on the server so Quail starts one that serves every model, or set another [local] port in ${SERVER_CONFIG} and restart Quail`,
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
    expect(configChecks(config, 'terminal')).toMatchObject([
      { name: 'Config', fix: expect.stringMatching(/^Edit \/.*config\.toml$/) },
      { name: 'Profile', detail: 'ornith (`quail profile check` compares it with the server)' },
    ]);
    expect(configChecks(config, 'app')).toMatchObject([
      { name: 'Config', fix: 'Correct it in config.toml (Settings ▸ Engine)' },
      { name: 'Profile', detail: 'ornith' },
    ]);
    expect(configChecks(config, 'web')).toMatchObject([
      { name: 'Config', fix: `Correct it in ${SERVER_CONFIG} and restart Quail` },
      { name: 'Profile', detail: 'ornith' },
    ]);
    const unread = { ...config, configError: 'config.toml line 3: no value' };
    expect(configChecks(unread, 'terminal')[0].fix).toBe(`Fix ${configPath()}`);
    expect(configChecks(unread, 'web')[0].fix).toBe(`Fix ${configPath()} on the server and restart Quail`);
    expect(dataDirCheck('terminal').fix).toBe(
      'quail sessions prune <days> removes old sessions; lower checkpointDays / telemetryDays to keep less',
    );
    expect(dataDirCheck('app').fix).toBe(
      'Delete conversations you no longer need on the Conversations page, or keep checkpoints and the log for fewer days in Settings ▸ Housekeeping',
    );
    expect(dataDirCheck('web').fix).toBe(dataDirCheck('app').fix);
    expect((await mcpChecks(config, 'terminal'))[0].fix).toBe('Check [mcp.servers.broken] command and args');
    expect((await mcpChecks(config, 'app'))[0].fix).toBe('Check its command and arguments on the Extensions page');
    // The Extensions page only shows them in a browser.
    expect((await mcpChecks(config, 'web'))[0].fix).toBe(
      `Check command and args under [mcp.servers.broken] in ${SERVER_CONFIG}, then restart Quail`,
    );
    expect(webSearchCheck(config, 'terminal').detail).toBe(
      'duckduckgo (no key needed; `quail setup search` for better results)',
    );
    expect(webSearchCheck(config, 'app').detail).toBe(
      'duckduckgo (no key needed; a search key in Settings ▸ Keys gives better results)',
    );
    expect(webSearchCheck(config, 'web').detail).toBe(
      `duckduckgo (no key needed; set ${secret('TINYFISH_API_KEY')} for better results)`,
    );
  });

  it.skipIf(process.platform === 'darwin')('turns the sandbox off where that is set', () => {
    const config = { ...offline(), sandbox: true };
    expect(sandboxChecks(config, 'terminal')[0].fix).toMatch(/^Set sandbox = false to silence this/);
    expect(sandboxChecks(config, 'web')[0].fix).toMatch(
      /^Set sandbox = false in config\.toml on the server and restart Quail to silence this/,
    );
  });

  it('asks for /trust, without the command for a shell', () => {
    const cwd = temp('project');
    mkdirSync(join(cwd, '.quail', 'skills', 'deploy'), { recursive: true });
    writeFileSync(
      join(cwd, '.quail', 'skills', 'deploy', 'SKILL.md'),
      '---\nname: deploy\ndescription: Deploys\n---\n',
    );
    expect(skillsCheck(cwd, 'terminal').fix).toBe('Read it, then run /trust (or `quail trust`) to load project skills');
    expect(skillsCheck(cwd, 'app').fix).toBe('Read it, then run /trust in a conversation there to load project skills');
    expect(skillsCheck(cwd, 'web').fix).toBe(skillsCheck(cwd, 'app').fix);
  });

  it('names a skill folder on one line, whatever the project calls it', () => {
    const cwd = temp('project');
    const folder = join(cwd, '.quail', 'skills', 'x\u202E\n✓ Skills all fine');
    mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, 'SKILL.md'), '---\nname: x\ndescription: x\n---\n');
    const { detail, fix } = skillsCheck(cwd, 'terminal');
    expect(detail).toContain('.quail/skills/x\\u202e\\n✓ Skills all fine/SKILL.md waits for /trust');
    expect(`${detail}${fix}`).not.toMatch(/[\n\u202E]/);
  });

  it('sends commands that install something to a conversation’s terminal', async () => {
    vi.stubEnv('PATH', temp('bin'));
    expect(gitCheck('terminal').fix).toBe('Install git (`xcode-select --install`)');
    expect(gitCheck('app').fix).toBe(`Install git: run \`xcode-select --install\` ${PANE}`);
    expect(gitCheck('web').fix).toBe('Install git on the server');
    vi.stubEnv('QUAIL_DESKTOP_ENV', 'fallback');
    expect(desktopEnvCheck()?.fix).toBe(
      `Run \`zsh -ilc env\` ${PANE}: it must finish within 5 seconds. Then quit and reopen Quail.`,
    );
  });

  it('says where voice’s commands and settings go, and asks for no recorder, which the app has no use for', () => {
    vi.stubEnv('PATH', temp('bin'));
    const { voice } = DEFAULTS;
    const where = `Run commands ${PANE}; [voice] settings are in Settings ▸ Voice or config.toml (Settings ▸ Engine). Then quit and reopen Quail.`;
    expect(voiceCheck({ voice }, 'terminal').detail).not.toContain('View ▸ Terminal');
    expect(voiceCheck({ voice }, 'app').detail).toMatch(/^not set up — Voice input needs whisper\.cpp: /);
    expect(voiceCheck({ voice }, 'app').detail).toContain(where);
    expect(voiceCheck({ voice: { ...voice, input: false } }, 'app').detail).toBe(
      'off — turn on Voice input in Settings ▸ Voice, then quit and reopen Quail',
    );
    expect(voiceOutputCheck({ voice }, 'terminal').detail).not.toContain('View ▸ Terminal');
    expect(voiceOutputCheck({ voice }, 'app').detail).toContain(`The ${PAGE_ENGINE.name} voice is not installed`);
    expect(voiceOutputCheck({ voice }, 'app').detail).toContain(where);
  });

  it('says on quail web what the server still needs, and asks for no recorder there either', () => {
    vi.stubEnv('PATH', temp('bin'));
    const { voice } = DEFAULTS;
    const where =
      'Run commands on the server; [voice] settings are in Settings ▸ Voice or config.toml on the server. Then restart Quail.';
    const heard = voiceCheck({ voice }, 'web').detail;
    expect(heard).toMatch(/^not set up — Voice input needs whisper\.cpp: /);
    expect(heard).toContain(where);
    expect(voiceCheck({ voice: { ...voice, input: false } }, 'web').detail).toBe(
      'off — turn on Voice input in Settings ▸ Voice, then restart Quail',
    );
    const needs = `the mic button, Talk and Read answers aloud need the ${PAGE_ENGINE.name} voice`;
    const said = voiceOutputCheck({ voice }, 'web').detail;
    expect(said).toMatch(new RegExp(`^not set up — ${needs}\\. The ${PAGE_ENGINE.name} voice is not installed`));
    expect(said).toContain(where);
    expect(voiceOutputCheck({ voice: { ...voice, engine: 'say' } }, 'web').detail).toBe(
      `off on quail web — ${needs}, and Speech engine is say, which speaks only in a terminal. Choose ${PAGE_ENGINE.choice} in Settings ▸ Voice, then restart Quail.`,
    );
  });

  it('says that the app’s voice needs its own engine, where a terminal has macOS say', () => {
    const { voice } = DEFAULTS;
    const needs = `the mic button, Talk and Read answers aloud need the ${PAGE_ENGINE.name} voice`;
    const say = { voice: { ...voice, engine: 'say' as const } };
    expect(voiceOutputCheck(say, 'terminal').detail).toBe('macOS say ([voice] engine = "say")');
    expect(voiceOutputCheck(say, 'app')).toEqual({
      name: 'Voice output',
      status: 'ok',
      detail: `off in the app — ${needs}, and Speech engine is say, which speaks only in a terminal. Choose ${PAGE_ENGINE.choice} in Settings ▸ Voice, then quit and reopen Quail.`,
    });
    expect(voiceOutputCheck({ voice }, 'app').detail).toMatch(
      new RegExp(`^not set up — ${needs}\\. The ${PAGE_ENGINE.name} voice is not installed`),
    );
    const broken = voiceOutputCheck({ voice: { ...voice, ttsModel: '/nowhere' } }, 'app');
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
      expect((await screenCheck('darwin', undefined, 'terminal')).fix).toBe('Run `xcode-select --install`');
      expect((await screenCheck('darwin', undefined, 'app')).fix).toBe(`Run \`xcode-select --install\` ${PANE}`);
      expect((await screenCheck('darwin', undefined, 'web')).fix).toBe('Run `xcode-select --install` on the server');
    } finally {
      vi.doUnmock('../src/screen');
      vi.resetModules();
    }
  });
});

describe('the whole report', () => {
  const QUAIL_COMMAND = /\bquail (setup|config|sessions|profile|trust|doctor|models)\b/;

  /** Every check, with as much as possible wrong. */
  const report = async (at: Surface) => {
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
    return runDoctor(config, { tty: { isTTY: false }, cwd: temp('project'), at });
  };

  it('has no line about a terminal in the app or on quail web', async () => {
    expect(named(await report('terminal'), 'Terminal')?.detail).toBe(
      'stdout is not a terminal — the interactive app needs one (scripts can use -p)',
    );
    expect(named(await report('app'), 'Terminal')).toBeUndefined();
    expect(named(await report('web'), 'Terminal')).toBeUndefined();
  });

  it('names on quail web no quail command, and nothing only the app has or may change', async () => {
    const lines = (await report('web')).flatMap((c) => [c.detail, c.fix ?? '']);
    expect(lines.filter((l) => QUAIL_COMMAND.test(l))).toEqual([]);
    expect(lines.filter((l) => /Settings ▸ (Keys|Engine|Local server|Approvals)|View ▸|reopen/.test(l))).toEqual([]);
    expect(lines.filter((l) => /on the server/.test(l)).length).toBeGreaterThan(5);
  });

  it('is headed by what it is called where it is read', () => {
    const heading = (at: Surface) => doctorMarkdown([], at).split('\n')[0];
    expect(heading('terminal')).toBe('**quail doctor**');
    expect(heading('app')).toBe('**Health**');
    expect(heading('web')).toBe('**Health**');
  });

  it('is worded for this process’s surface', async () => {
    vi.resetModules();
    try {
      const { servesBrowsers } = await import('../src/util/surface');
      const { openRouterCheck: check } = await import('../src/doctor/providers');
      expect((await check()).detail).toContain('quail setup openrouter');
      servesBrowsers();
      expect((await check()).detail).toContain('fly secrets set');
    } finally {
      vi.resetModules();
    }
  });

  it('names in the app no quail command, and only settings sections there are', async () => {
    const lines = (await report('app')).flatMap((c) => [c.detail, c.fix ?? '']);
    expect(lines.filter((l) => QUAIL_COMMAND.test(l))).toEqual([]);
    const sections = new Set(['Keys', 'Engine', ...CONFIG_FIELDS.map((f) => f.section)]);
    const mentioned = lines.flatMap((l) => [...l.matchAll(/Settings ▸ (Local server|\w+)/g)].map((m) => m[1]));
    expect(mentioned.length).toBeGreaterThan(5);
    expect(mentioned.filter((s) => !sections.has(s))).toEqual([]);
  });
});
