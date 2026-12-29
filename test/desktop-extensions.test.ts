import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { type Config, DEFAULTS, loadConfig } from '../src/config';
import { saveKey } from '../src/config/credentials';
import { type DataContext, serveData } from '../src/engine/data';
import { decodeFrame } from '../src/engine/protocol/frames';
import type { ExtensionServerRow, ExtensionSkillRow, ExtensionsList } from '../src/engine/protocol/results';
import { readExtensionState } from '../src/extensions/state';
import { DEFAULT_PROVIDERS, localBaseUrl, localProvider, remoteModel, setProviders } from '../src/llm/providers';
import type { McpStatus } from '../src/mcp';
import type { McpHost } from '../src/mcp/host';
import { configPath, extensionsStatePath, skillsDir } from '../src/paths';
import { installPlugins } from './fake-plugins';

/*
 * The Extensions page's data methods, served as the hub serves them: each request is decoded first, so its params
 * meet the protocol, then handed to serveData with a real DataContext over temp folders.
 */

const temp = (prefix: string) => realpathSync(mkdtempSync(join(tmpdir(), prefix)));

let home = '';
let project = '';
let ctx: DataContext;
let n = 0;

beforeEach(() => {
  home = temp('quail-ext-home-');
  vi.stubEnv('HOME', home);
  vi.stubEnv('QUAIL_CONFIG_DIR', temp('quail-ext-config-'));
  vi.stubEnv('QUAIL_DATA_DIR', temp('quail-ext-data-'));
  project = temp('quail-ext-proj-');
  ctx = {
    config: structuredClone(DEFAULTS) as Config,
    cwdOf: (id) => (id === 'live1' ? project : undefined),
    isLive: () => false,
    operator: true,
    surface: () => 'desktop',
  };
});
afterEach(() => vi.unstubAllEnvs());

async function call(method: string, params: Record<string, unknown> = {}) {
  n += 1;
  const decoded = decodeFrame(JSON.stringify({ kind: 'request', requestId: `r${n}`, method, params }));
  if (!decoded.ok) throw new Error(`${method} does not decode: ${decoded.message}`);
  return serveData(ctx, decoded.frame as Parameters<typeof serveData>[1]);
}

async function result(method: string, params: Record<string, unknown> = {}) {
  const served = await call(method, params);
  if (!served.ok) throw new Error(`${method}: ${served.error.code} ${served.error.message}`);
  return served.result as Record<string, unknown>;
}

async function refusal(method: string, params: Record<string, unknown> = {}) {
  const served = await call(method, params);
  if (served.ok) throw new Error(`${method} was not refused`);
  return served.error;
}

const list = async (params: Record<string, unknown> = {}) =>
  (await result('extensions.list', params)) as unknown as ExtensionsList;
const skillRow = (l: ExtensionsList, name: string): ExtensionSkillRow | undefined =>
  l.skills.find((s) => s.name === name);
const serverRow = (l: ExtensionsList, name: string): ExtensionServerRow | undefined =>
  l.servers.find((s) => s.name === name);

function writeSkill(root: string, name: string, description: string, body = 'Do it.') {
  mkdirSync(join(root, name), { recursive: true });
  writeFileSync(join(root, name, 'SKILL.md'), `---\nname: ${name}\ndescription: ${description}\n---\n${body}\n`);
}

function writeConfig(text: string) {
  mkdirSync(join(configPath(), '..'), { recursive: true });
  writeFileSync(configPath(), text);
}

const configText = () => (existsSync(configPath()) ? readFileSync(configPath(), 'utf8') : '');

const LOCAL_SERVER = [
  '[mcp.servers.local]',
  'command = "/usr/local/bin/srv"',
  'args = ["--api-key=SECRET-ARG"]',
  '',
  '[mcp.servers.local.env]',
  'API_KEY = "SECRET-ENV-VALUE"',
  '',
  '[mcp.servers.remote]',
  'url = "https://api.test/mcp"',
  '',
  '[mcp.servers.remote.headers]',
  'Authorization = "Bearer SECRET-HEADER-VALUE"',
  '',
].join('\n');

/** A host that runs nothing: its status is fixed, and reload says how often it was called. */
function fakeHost(status: McpStatus[]): McpHost & { reloads: number } {
  const host = {
    reloads: 0,
    ready: Promise.resolve(),
    status: () => status,
    reload: async () => {
      host.reloads += 1;
      return status;
    },
    applySwitches: async () => {},
    stopUnused: () => {},
    stop: () => {},
  };
  return host;
}

const failed = (name: string, error: string): McpStatus => ({
  name,
  state: 'failed',
  error,
  tools: 0,
  resources: 0,
  prompts: 0,
  warnings: [],
});

describe('extensions.list', () => {
  it('lists skills, servers and plugins for the desktop app, which may edit them', async () => {
    writeSkill(skillsDir(), 'mine', 'My own');
    writeSkill(join(home, '.claude', 'skills'), 'theirs', 'From Claude');
    installPlugins({ sp: { skills: { brain: '---\ndescription: Plugin brain\n---\nThink.' } } });
    writeConfig(LOCAL_SERVER);
    ctx.mcp = fakeHost([failed('local', 'exited: SECRET-STDERR')]);
    const l = await list();
    expect(l.canEdit).toBe(true);
    expect(l.mcpAvailable).toBe(true);
    expect(skillRow(l, 'mine')).toMatchObject({ origin: 'user', editable: true, active: true });
    expect(skillRow(l, 'theirs')).toMatchObject({ origin: 'claude', editable: false });
    expect(serverRow(l, 'local')).toMatchObject({
      state: 'failed',
      error: 'exited: SECRET-STDERR',
      envKeys: ['API_KEY'],
    });
    expect(serverRow(l, 'remote')).toMatchObject({ transport: 'http', headerKeys: ['Authorization'] });
    expect(l.plugins).toEqual([expect.objectContaining({ id: 'sp@market', enabled: false })]);
    // Skill bodies only come from extensions.get.
    expect(JSON.stringify(l)).not.toContain('Think.');
  });

  it('shows a browser the same lists read-only, with no secret and a generic error', async () => {
    writeConfig(LOCAL_SERVER);
    ctx.mcp = fakeHost([failed('local', 'exited: SECRET-STDERR')]);
    ctx.operator = false;
    const l = await list();
    expect(l.canEdit).toBe(false);
    expect(serverRow(l, 'local')?.error).toBe('It failed to start; details are in the desktop app.');
    expect(JSON.stringify(l)).not.toContain('SECRET');
  });

  it('says MCP is unavailable on an engine that runs no servers', async () => {
    expect((await list()).mcpAvailable).toBe(false);
  });

  it("lists a project's skills only for a conversation this client follows", async () => {
    writeSkill(join(project, '.quail', 'skills'), 'proj', 'Project skill');
    expect(skillRow(await list({ sessionId: 'live1' }), 'proj')).toMatchObject({ origin: 'project', active: false });
    expect(skillRow(await list({ sessionId: 'someone-else' }), 'proj')).toBeUndefined();
    expect(skillRow(await list(), 'proj')).toBeUndefined();
  });

  it('reads config.toml fresh, not the engine copy, so a server added by hand shows', async () => {
    writeConfig('[mcp.servers.fresh]\ncommand = "node"\n');
    expect(ctx.config.mcp.servers.fresh).toBeUndefined();
    expect(serverRow(await list(), 'fresh')).toMatchObject({ editable: true, origin: 'config' });
  });
});

describe('operator gating', () => {
  it('refuses every change from a browser and leaves the files as they were', async () => {
    writeSkill(skillsDir(), 'mine', 'My own');
    writeConfig(LOCAL_SERVER);
    installPlugins({ sp: {} });
    ctx.mcp = fakeHost([]);
    ctx.operator = false;
    const calls: [string, Record<string, unknown>][] = [
      ['extensions.skill.save', { name: 'new', description: 'd', body: 'b', create: true }],
      ['extensions.skill.save', { name: 'mine', description: 'changed', body: 'b', create: false }],
      ['extensions.skill.delete', { name: 'mine' }],
      ['extensions.mcp.save', { name: 'evil', create: true, command: 'sh' }],
      ['extensions.mcp.remove', { name: 'local' }],
      ['extensions.enable', { kind: 'skill', id: 'user/mine', enabled: false }],
      ['extensions.enable', { kind: 'server', id: 'local', enabled: false }],
      ['extensions.enable', { kind: 'plugin', id: 'sp@market', enabled: true }],
      ['extensions.restart', {}],
    ];
    const before = configText();
    const skill = readFileSync(join(skillsDir(), 'mine', 'SKILL.md'), 'utf8');
    for (const [method, params] of calls) {
      expect(await refusal(method, params), method).toEqual({
        code: 'untrusted',
        message: 'Extensions can only be changed in the desktop app.',
      });
    }
    expect(configText()).toBe(before);
    expect(readFileSync(join(skillsDir(), 'mine', 'SKILL.md'), 'utf8')).toBe(skill);
    expect(readdirSync(skillsDir())).toEqual(['mine']);
    expect(existsSync(extensionsStatePath())).toBe(false);
    expect((ctx.mcp as ReturnType<typeof fakeHost>).reloads).toBe(0);
  });

  it("treats a client the transport didn't mark as the operator as a browser", async () => {
    delete ctx.operator;
    expect((await refusal('extensions.restart')).code).toBe('untrusted');
  });

  it("shows a server's whole definition, env values included, only to the desktop app", async () => {
    writeConfig(LOCAL_SERVER);
    expect(await result('extensions.get', { kind: 'server', name: 'local' })).toEqual({
      kind: 'server',
      name: 'local',
      server: { command: '/usr/local/bin/srv', args: ['--api-key=SECRET-ARG'], env: { API_KEY: 'SECRET-ENV-VALUE' } },
    });
    expect((await refusal('extensions.get', { kind: 'server', name: 'nope' })).code).toBe('notFound');
    ctx.operator = false;
    const refused = await refusal('extensions.get', { kind: 'server', name: 'local' });
    expect(refused.code).toBe('untrusted');
    expect(refused.message).not.toContain('SECRET');
  });
});

describe('skills', () => {
  it('creates, updates and deletes a skill of your own, and the list follows', async () => {
    const draft = { name: 'notes', description: 'Write release notes', body: 'Read the changelog.' };
    expect(await result('extensions.skill.save', { ...draft, create: true })).toEqual({
      saved: true,
      file: expect.stringMatching(/skills\/notes\/SKILL\.md$/),
    });
    expect(skillRow(await list(), 'notes')).toMatchObject({ description: 'Write release notes', active: true });
    // Create refuses a skill that exists; update keeps the name and changes the text.
    expect(await refusal('extensions.skill.save', { ...draft, create: true })).toEqual({
      code: 'invalid',
      message: 'A skill named "notes" already exists; pick another name or edit that one.',
    });
    await result('extensions.skill.save', {
      ...draft,
      description: 'Notes, shorter',
      body: 'New body.',
      create: false,
    });
    expect(await result('extensions.get', { kind: 'skill', origin: 'user', name: 'notes' })).toMatchObject({
      kind: 'skill',
      description: 'Notes, shorter',
      body: 'New body.',
      editable: true,
    });
    expect(await result('extensions.skill.delete', { name: 'notes' })).toEqual({ deleted: true });
    expect(skillRow(await list(), 'notes')).toBeUndefined();
    expect((await refusal('extensions.skill.delete', { name: 'notes' })).code).toBe('invalid');
  });

  it("says why a draft can't be saved", async () => {
    const refused = await refusal('extensions.skill.save', {
      name: 'Bad Name',
      description: 'd',
      body: '',
      create: true,
    });
    expect(refused.code).toBe('invalid');
    expect(refused.message).toMatch(/skill name is 1 to 64 lowercase letters/);
    expect(
      (await refusal('extensions.skill.save', { name: 'gone', description: 'd', body: '', create: false })).code,
    ).toBe('invalid');
  });

  it("reads any skill's text by origin and name, editable only for your own skills in the desktop app", async () => {
    writeSkill(join(home, '.claude', 'skills'), 'theirs', 'From Claude', 'Claude body.');
    writeSkill(skillsDir(), 'mine', 'My own', 'My body.');
    expect(await result('extensions.get', { kind: 'skill', origin: 'claude', name: 'theirs' })).toEqual({
      kind: 'skill',
      name: 'theirs',
      description: 'From Claude',
      body: 'Claude body.',
      file: '~/.claude/skills/theirs/SKILL.md',
      editable: false,
    });
    ctx.operator = false;
    expect(await result('extensions.get', { kind: 'skill', origin: 'user', name: 'mine' })).toMatchObject({
      body: 'My body.',
      editable: false,
    });
    // An origin must match where the skill really is: the name alone finds nothing elsewhere.
    expect((await refusal('extensions.get', { kind: 'skill', origin: 'agents', name: 'theirs' })).code).toBe(
      'notFound',
    );
    expect((await refusal('extensions.get', { kind: 'skill', origin: 'user', name: '../x' })).code).toBe('invalid');
  });

  it("reads a plugin's skill and a turned-off skill too", async () => {
    installPlugins({ sp: { skills: { brain: '---\ndescription: Plugin brain\n---\nThink.' } } });
    await result('extensions.enable', { kind: 'plugin', id: 'sp@market', enabled: true });
    await result('extensions.enable', { kind: 'skill', id: 'plugin:sp@market/brain', enabled: false });
    expect(await result('extensions.get', { kind: 'skill', origin: 'plugin:sp@market', name: 'brain' })).toMatchObject({
      body: 'Think.',
      editable: false,
    });
  });
});

describe('MCP servers', () => {
  it('adds a stdio server and an http server to config.toml without starting either', async () => {
    ctx.mcp = fakeHost([]);
    expect(
      await result('extensions.mcp.save', {
        name: 'gh',
        create: true,
        command: 'npx',
        args: ['-y', 'server-github'],
        env: { GITHUB_TOKEN: '$GITHUB_TOKEN' },
        startup_timeout: 60,
      }),
    ).toEqual({ saved: true, applies: 'restart' });
    await result('extensions.mcp.save', {
      name: 'web',
      create: true,
      url: 'https://mcp.test/x',
      headers: { Authorization: 'Bearer $TOKEN' },
    });
    expect(loadConfig().mcp.servers).toEqual({
      gh: {
        command: 'npx',
        args: ['-y', 'server-github'],
        env: { GITHUB_TOKEN: '$GITHUB_TOKEN' },
        startup_timeout: 60,
      },
      web: { url: 'https://mcp.test/x', headers: { Authorization: 'Bearer $TOKEN' } },
    });
    expect((ctx.mcp as ReturnType<typeof fakeHost>).reloads).toBe(0);
  });

  it('replaces an existing server on update, and refuses a missing one', async () => {
    writeConfig(LOCAL_SERVER);
    await result('extensions.mcp.save', { name: 'local', create: false, command: 'other', trust: true });
    expect(loadConfig().mcp.servers.local).toEqual({ command: 'other', trust: true });
    expect(loadConfig().mcp.servers.remote).toBeDefined();
    expect(await refusal('extensions.mcp.save', { name: 'nope', create: false, command: 'x' })).toEqual({
      code: 'notFound',
      message: 'There is no MCP server named nope in config.toml.',
    });
  });

  it('leaves a server switched off or on as it is by then when an update says nothing of it', async () => {
    writeConfig(LOCAL_SERVER);
    await result('extensions.enable', { kind: 'server', id: 'local', enabled: false });
    await result('extensions.mcp.save', { name: 'local', create: false, command: 'other' });
    expect(loadConfig().mcp.servers.local).toEqual({ command: 'other', enabled: false });
    await result('extensions.enable', { kind: 'server', id: 'local', enabled: true });
    await result('extensions.mcp.save', { name: 'local', create: false, command: 'third' });
    expect(loadConfig().mcp.servers.local).toEqual({ command: 'third', enabled: true });
    await result('extensions.mcp.save', { name: 'local', create: false, command: 'third', enabled: false });
    expect(loadConfig().mcp.servers.local).toMatchObject({ enabled: false });
  });

  it('keeps what config.toml says a server is not kept away from, which the form does not show', async () => {
    writeConfig('[mcp.servers.browser]\ncommand = "old"\npermissions = "quail"\nsandbox = false\n');
    await result('extensions.mcp.save', { name: 'browser', create: false, command: 'new', trust: true });
    const kept = { permissions: 'quail', sandbox: false };
    expect(loadConfig().mcp.servers.browser).toEqual({ command: 'new', trust: true, ...kept });
    // A server reached by url has neither.
    await result('extensions.mcp.save', { name: 'browser', create: false, url: 'https://mcp.test/x' });
    expect(loadConfig().mcp.servers.browser).toEqual({ url: 'https://mcp.test/x' });
  });

  it('refuses a name that is taken, by config.toml or by a plugin server', async () => {
    writeConfig(LOCAL_SERVER);
    const taken = await refusal('extensions.mcp.save', { name: 'local', create: true, command: 'x' });
    expect(taken).toEqual({
      code: 'invalid',
      message: 'There is already an MCP server named local; pick another name.',
    });
    installPlugins({ sp: { mcp: { db: { command: 'node' } } } });
    await result('extensions.enable', { kind: 'plugin', id: 'sp@market', enabled: true });
    expect(await refusal('extensions.mcp.save', { name: 'sp-db', create: true, command: 'x' })).toEqual({
      code: 'invalid',
      message: 'The sp@market plugin has a server named sp-db; pick another name.',
    });
    expect(configText()).toBe(LOCAL_SERVER);
  });

  it('says what is wrong with a definition and writes nothing', async () => {
    const both = await refusal('extensions.mcp.save', { name: 'x', create: true, command: 'a', url: 'https://b.test' });
    expect(both).toEqual({
      code: 'invalid',
      message: 'Give the server either a command to run or a url to reach, not both.',
    });
    const ftp = await refusal('extensions.mcp.save', { name: 'x', create: true, url: 'ftp://b.test' });
    expect(ftp.message).toBe('The url must start with http:// or https://.');
    const bad = await refusal('extensions.mcp.save', { name: 'a.b', create: true, command: 'a' });
    expect(bad.message).toBe('Name the server with 1 to 32 letters, digits, - or _.');
    expect(existsSync(configPath())).toBe(false);
  });

  it('removes a server from config.toml', async () => {
    writeConfig(LOCAL_SERVER);
    expect(await result('extensions.mcp.remove', { name: 'local' })).toEqual({ removed: true });
    expect(Object.keys(loadConfig().mcp.servers)).toEqual(['remote']);
    expect((await refusal('extensions.mcp.remove', { name: 'local' })).code).toBe('notFound');
  });

  it('restarts the servers through the host, which re-reads the config', async () => {
    const running: McpStatus = { name: 'gh', state: 'running', tools: 3, resources: 0, prompts: 0, warnings: [] };
    const host = fakeHost([running]);
    ctx.mcp = host;
    expect(await result('extensions.restart')).toEqual({ servers: [running] });
    expect(host.reloads).toBe(1);
  });

  it('says MCP servers run in the desktop app when this engine runs none', async () => {
    expect(await refusal('extensions.restart')).toEqual({
      code: 'unavailable',
      message: 'MCP servers run in the desktop app.',
    });
  });
});

describe('extensions.enable', () => {
  it('turns your skill off in extensions.json, and the list shows it off', async () => {
    writeSkill(skillsDir(), 'mine', 'My own');
    expect(await result('extensions.enable', { kind: 'skill', id: 'user/mine', enabled: false })).toEqual({
      enabled: false,
    });
    expect(readExtensionState().disabled).toEqual(['skill:user/mine']);
    expect(skillRow(await list(), 'mine')).toMatchObject({ enabled: false, active: false });
    await result('extensions.enable', { kind: 'skill', id: 'user/mine', enabled: true });
    expect(readExtensionState().disabled).toEqual([]);
  });

  it('turns a plugin on, then its server off in extensions.json', async () => {
    installPlugins({ sp: { mcp: { db: { command: 'node' } } } });
    await result('extensions.enable', { kind: 'plugin', id: 'sp@market', enabled: true });
    expect(readExtensionState().plugins).toEqual(['sp@market']);
    expect((await list()).plugins[0]).toMatchObject({ id: 'sp@market', enabled: true });
    await result('extensions.enable', { kind: 'server', id: 'sp-db', enabled: false });
    expect(readExtensionState().disabled).toEqual(['mcp:sp-db']);
    expect(serverRow(await list(), 'sp-db')).toMatchObject({ enabled: false, origin: 'plugin:sp@market' });
  });

  it('turns a config.toml server off with its enabled key there', async () => {
    writeConfig(LOCAL_SERVER);
    await result('extensions.enable', { kind: 'server', id: 'local', enabled: false });
    expect(loadConfig().mcp.servers.local).toMatchObject({ enabled: false, command: '/usr/local/bin/srv' });
    expect(serverRow(await list(), 'local')).toMatchObject({ enabled: false, active: false });
    expect(existsSync(extensionsStatePath())).toBe(false);
  });

  it("turns a plugin's server on also where config.toml says that it is off", async () => {
    writeConfig('[mcp.servers.sp-db]\nenabled = false\nsandbox = false\n');
    installPlugins({ sp: { mcp: { db: { command: 'node' } } } });
    await result('extensions.enable', { kind: 'plugin', id: 'sp@market', enabled: true });
    expect(serverRow(await list(), 'sp-db')).toMatchObject({ enabled: false, origin: 'plugin:sp@market' });
    await result('extensions.enable', { kind: 'server', id: 'sp-db', enabled: true });
    expect(serverRow(await list(), 'sp-db')).toMatchObject({ enabled: true, active: true });
    expect(loadConfig().mcp.servers['sp-db']).toEqual({ enabled: true, sandbox: false });
    await result('extensions.enable', { kind: 'server', id: 'sp-db', enabled: false });
    expect(serverRow(await list(), 'sp-db')).toMatchObject({ enabled: false });
  });

  it("brings the servers in line once a server's or a plugin's switch is saved, and for nothing else", async () => {
    writeConfig(LOCAL_SERVER);
    installPlugins({ sp: { mcp: { db: { command: 'node' } } } });
    const seen: unknown[] = [];
    ctx.applySwitches = async () => {
      seen.push([loadConfig().mcp.servers.local.enabled, readExtensionState().plugins]);
    };
    await result('extensions.enable', { kind: 'server', id: 'local', enabled: false });
    await result('extensions.enable', { kind: 'plugin', id: 'sp@market', enabled: true });
    expect(seen).toEqual([
      [false, []],
      [false, ['sp@market']],
    ]);
    await result('extensions.enable', { kind: 'skill', id: 'user/mine', enabled: false });
    await refusal('extensions.enable', { kind: 'server', id: 'ghost', enabled: false });
    ctx.operator = false;
    await refusal('extensions.enable', { kind: 'server', id: 'local', enabled: true });
    expect(seen).toHaveLength(2);
  });

  it('refuses an id nothing knows, and saves nothing for it', async () => {
    expect((await refusal('extensions.enable', { kind: 'server', id: 'ghost', enabled: false })).code).toBe('notFound');
    expect((await refusal('extensions.enable', { kind: 'plugin', id: 'ghost@market', enabled: true })).code).toBe(
      'notFound',
    );
    for (const id of ['mine', 'elsewhere/mine', 'user/Bad Name', 'user/', '/mine']) {
      expect((await refusal('extensions.enable', { kind: 'skill', id, enabled: false })).code, id).toBe('invalid');
    }
    expect(existsSync(extensionsStatePath())).toBe(false);
  });

  it("says why when extensions.json can't be read, and leaves it as it was", async () => {
    mkdirSync(join(extensionsStatePath(), '..'), { recursive: true });
    writeFileSync(extensionsStatePath(), '{ not json');
    const refused = await refusal('extensions.enable', { kind: 'skill', id: 'user/mine', enabled: false });
    expect(refused.code).toBe('invalid');
    expect(refused.message).toMatch(/isn't valid JSON\. Fix or delete it, then try again\./);
    expect(readFileSync(extensionsStatePath(), 'utf8')).toBe('{ not json');
  });
});

describe("a config.toml that can't be read", () => {
  it.each([
    ['extensions.list', {}],
    ['extensions.enable', { kind: 'server', id: 'local', enabled: false }],
    ['extensions.mcp.save', { name: 'more', create: true, command: 'node' }],
  ])('is said by %s with the line and the setting, never the value', async (method, params) => {
    writeConfig('maxSteps = 30\nuserName = fake-pass\n');
    const { message } = await refusal(method, params);
    expect(message).toContain('(line 2, `userName = …`)');
    expect(message).not.toContain('fake-pass');
  });
});

describe('the providers requests go to', () => {
  beforeEach(() => {
    vi.stubEnv('OPENROUTER_API_KEY', '');
    setProviders({ ...DEFAULT_PROVIDERS, local: localProvider(9) });
    writeConfig(`[local]\nport = 8090\n\n${LOCAL_SERVER}`);
    installPlugins({ sp: { mcp: { db: { command: 'node' } } } });
  });
  afterEach(() => setProviders(DEFAULT_PROVIDERS));

  it.each([
    ['extensions.list', {}],
    ['extensions.get', { kind: 'server', name: 'local' }],
    ['extensions.mcp.save', { name: 'more', create: true, command: 'node' }],
    ['extensions.mcp.remove', { name: 'local' }],
    ['extensions.enable', { kind: 'server', id: 'local', enabled: false }],
    ['extensions.enable', { kind: 'plugin', id: 'sp@market', enabled: true }],
  ])('stay the ones quail started with after %s %j: a saved port waits', async (method, params) => {
    await result(method, params);
    expect(remoteModel('local/any')?.baseUrl).toBe(localBaseUrl(9));
  });

  it('take a key added since the start at once, with no reread of config.toml', async () => {
    const key = () => remoteModel('openrouter/any')?.apiKey;
    await list();
    expect(key()).toBeUndefined();
    saveKey('openrouter', 'saved-by-connect');
    expect(key()).toBe('saved-by-connect');
    // The desktop app's Keys section sets the variable in the running engine.
    vi.stubEnv('OPENROUTER_API_KEY', 'set-by-the-app');
    expect(key()).toBe('set-by-the-app');
  });
});
