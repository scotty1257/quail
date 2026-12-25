import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { localServicePorts } from '../src/agent/egress';
import { type Config, currentIssues, DEFAULTS, loadConfig } from '../src/config';
import { knownTools, noteServerTools } from '../src/config/namedtools';
import { flagProblem } from '../src/config/rules';
import { configChecks } from '../src/doctor/setup';
import { SessionHub } from '../src/engine/hub';
import type { Frame } from '../src/engine/protocol/frames';
import { createMcpHost, type McpHost } from '../src/mcp/host';
import { takesPath } from '../src/mcp/tools';
import { createSession } from '../src/modes';
import { configPath } from '../src/paths';
import { startupNotices } from '../src/ui/transcript';
import { FakeOllama } from './fake-ollama';
import { installPlugins, put } from './fake-plugins';
import { realTempDir } from './helpers';

/*
 * Rules and hooks for the tools of MCP servers (#523). Which servers there are changes while the app runs, on the
 * Extensions page, and what a tool takes is known once its server has run.
 */

const fake = new FakeOllama();
let mcp: McpHost;
let hub: SessionHub;
let config: Config;
let root = '';
let n = 0;

beforeAll(() => fake.start());
afterAll(() => fake.close());
beforeEach(() => {
  vi.stubEnv('HOME', realTempDir('server-rules-home'));
  vi.stubEnv('QUAIL_CONFIG_DIR', realTempDir('server-rules-config'));
  const data = realTempDir('server-rules-data');
  vi.stubEnv('QUAIL_DATA_DIR', data);
  vi.stubEnv('QUAIL_DB', join(data, 't.db'));
  vi.stubEnv('OLLAMA_HOST', fake.host);
  root = realTempDir('server-rules-root');
});
afterEach(async () => {
  await hub?.closeAll();
  mcp?.stop();
  vi.unstubAllEnvs();
});

const FAKE_SERVER = { command: process.execPath, args: [join(import.meta.dirname, 'fixtures', 'fake-mcp.mjs')] };

/** Starts the app's engine on a config.toml with `text` in it. No model but the fake one is in it. */
function start(...text: string[]) {
  const models = Object.keys(DEFAULTS.models).map((role) => `${role} = "small"`);
  const safe = ['[models]', ...models, '[local]', 'start = false', '[memory]', 'capture = "off"'];
  put(configPath(), `${['grounding = "off"', 'checkpoints = false', ...safe, ...text].join('\n')}\n`);
  config = loadConfig();
  mcp = createMcpHost(config);
  hub = new SessionHub({ config, roots: [root], mcp, voice: false });
}

/** The fake server's table; its tools are <name>_echo, which takes text, and <name>_boom, which takes nothing. */
const table = (name: string, ...more: string[]) => [
  `[mcp.servers.${name}]`,
  `command = ${JSON.stringify(FAKE_SERVER.command)}`,
  `args = ${JSON.stringify(FAKE_SERVER.args)}`,
  ...more,
];

/** A project folder; its settings.toml has `text`. */
function project(...text: string[]): string {
  const cwd = join(root, `p${++n}`);
  mkdirSync(join(cwd, '.quail'), { recursive: true });
  writeFileSync(join(cwd, '.quail', 'settings.toml'), `${text.join('\n')}\n`);
  return cwd;
}

/** The app's own window: it may change extensions. */
function appWindow() {
  const frames: Frame[] = [];
  const conn = hub.attach({ send: (f) => frames.push(f) }, { operator: true });
  async function result(method: string, params: Record<string, unknown>) {
    const requestId = `r${++n}`;
    await conn.handle({ kind: 'request', requestId, method, params } as Parameters<typeof conn.handle>[0]);
    const reply = frames.find((f) => f.kind === 'reply' && f.requestId === requestId);
    if (reply?.kind !== 'reply' || !reply.ok) throw new Error(`${method}: ${JSON.stringify(reply)}`);
    return reply.result as Record<string, unknown>;
  }
  /** What a conversation opened now in `cwd` says of the settings. */
  async function notices(cwd = project()): Promise<string[]> {
    const { sessionId } = await result('session.open', { cwd, mode: 'chat' });
    return frames.flatMap((f) =>
      f.kind === 'event' && f.sessionId === sessionId && f.event?.type === 'notice' ? [f.event.text] : [],
    );
  }
  const save = (name: string, create = true) => result('extensions.mcp.save', { name, create, ...FAKE_SERVER });
  return { result, notices, save };
}

const UNKNOWN = "names a tool quail doesn't have";

describe('a rule for a tool of a server added on the Extensions page', () => {
  const RULES = ['[permissions]', 'deny = ["gamma_echo"]'];
  const HOOK = ['[[hooks]]', 'event = "PreToolUse"', 'match = "gamma_.*"', 'command = "true"'];

  it('is no mistake from the save on, in config.toml and in a project, for a hook too', async () => {
    start(...RULES, ...HOOK);
    const app = appWindow();
    const cwd = project(...RULES);
    const before = await app.notices(cwd);
    expect(before).toEqual([
      expect.stringContaining(`permissions.deny ${UNKNOWN}`),
      expect.stringContaining(`permissions.deny ${UNKNOWN}`),
    ]);
    expect(before[0]).toContain('hooks[0].match (line');

    await app.save('gamma');
    expect(await app.notices(cwd)).toEqual([]);
    expect(currentIssues(config)).toEqual([]);
    await app.result('extensions.restart', {});
    expect(await app.notices(cwd)).toEqual([]);

    await app.result('extensions.enable', { kind: 'server', id: 'gamma', enabled: false });
    expect(await app.notices(cwd)).toEqual([]);
  });

  it('is one again once the server is gone or has another name, as the rule guards nothing then', async () => {
    start(...RULES);
    const app = appWindow();
    await app.save('gamma');
    expect(await app.notices()).toEqual([]);
    await app.result('extensions.mcp.remove', { name: 'gamma' });
    await app.save('gamma2');
    expect(await app.notices()).toEqual([expect.stringContaining(`permissions.deny ${UNKNOWN} (line `)]);
  });

  it('is right after a server was renamed in the file by hand and restarted', async () => {
    start(...RULES, ...table('beta'));
    const app = appWindow();
    expect(await app.notices()).toHaveLength(1);
    writeFileSync(configPath(), readFileSync(configPath(), 'utf8').replace('mcp.servers.beta', 'mcp.servers.gamma'));
    await app.result('extensions.restart', {});
    expect(await app.notices()).toEqual([]);
  });

  it('still says what else is wrong in the file as it was read', async () => {
    start('[permissions]', 'deny = ["gamma_echo", "fake rule"]', '[ui]', 'fake = 1');
    const app = appWindow();
    const issues = config.configIssues ?? [];
    expect(issues).toHaveLength(3);
    await app.save('gamma');
    expect(currentIssues(config)).toEqual(issues.filter((i) => !i.message.startsWith(UNKNOWN)));
    expect(await app.notices()).toEqual([expect.stringContaining("has a rule quail can't use")]);
  });
});

it('a server on this machine is out of reach of an offline command once it is saved, and stays so when removed', async () => {
  start();
  const app = appWindow();
  expect(localServicePorts(config)).not.toContain(7431);
  await app.result('extensions.mcp.save', { name: 'web', create: true, url: 'http://localhost:7431/mcp' });
  expect(localServicePorts(config)).toContain(7431);
  await app.result('extensions.mcp.remove', { name: 'web' });
  expect(localServicePorts(config)).toContain(7431);
});

describe('the port of a plugin’s server on this machine stays out of reach of an offline command', () => {
  /** Turns on a plugin whose server, plug-web, is at `port`. Nothing answers there. */
  async function pluginOn(port: number) {
    installPlugins({ plug: { mcp: { web: { type: 'http', url: `http://localhost:${port}/mcp` } } } });
    start();
    const app = appWindow();
    await app.result('extensions.enable', { kind: 'plugin', id: 'plug@market', enabled: true });
    expect(localServicePorts(config)).toContain(port);
    return app;
  }

  it('when the plugin is turned off, as an open conversation may still use the server', async () => {
    const app = await pluginOn(7432);
    await app.result('extensions.enable', { kind: 'plugin', id: 'plug@market', enabled: false });
    expect(localServicePorts(config)).toContain(7432);
  });

  it('when a server in config.toml takes its name', async () => {
    const app = await pluginOn(7433);
    const own = '[mcp.servers.plug-web]\nurl = "http://localhost:7434/mcp"\n';
    writeFileSync(configPath(), `${readFileSync(configPath(), 'utf8')}${own}`);
    await app.result('extensions.restart', {});
    expect(localServicePorts(config)).toEqual(expect.arrayContaining([7433, 7434]));
  });
});

describe('a pattern on a tool of a server that takes no path', () => {
  const NOTHING = 'has a pattern on a tool with nothing to match it with';

  it('is said once the server has run, on each surface', async () => {
    start('[permissions]', 'deny = ["alpha_echo(fake*)", "alpha_boom"]', ...table('alpha'));
    expect(config.configIssues).toBeUndefined();
    const app = appWindow();
    const cwd = project('[permissions]', 'ask = ["alpha_boom(fake)"]');
    const said = await app.notices(cwd);
    expect(said).toEqual([
      expect.stringMatching(new RegExp(`config\\.toml, permissions\\.deny ${NOTHING} \\(line \\d+; rule 1\\)`)),
      expect.stringMatching(new RegExp(`settings\\.toml, permissions\\.ask ${NOTHING} \\(line 2; rule 1\\)`)),
    ]);
    expect(said.join()).not.toContain('fake');

    const rules = { allow: ['alpha_echo(fake)'], deny: [] };
    const s = createSession({ config, mode: 'chat', cwd, model: 'small', skills: false, rules });
    const notices = startupNotices(s, { mcp: [] }).map(([text]) => text);
    for (const start of ['config.toml: permissions.deny', 'In ', '--allow'])
      expect(notices.filter((text) => text.startsWith(start) && text.includes(NOTHING))).toHaveLength(1);
    expect(configChecks(config, 'terminal')[0]).toMatchObject({
      status: 'warn',
      detail: expect.stringContaining(NOTHING),
    });
  });

  it('is not said of a tool that takes one, or of a rule for every call', async () => {
    vi.stubEnv('FAKE_MCP_PATH', '1');
    const env = ['[mcp.servers.alpha.env]', 'FAKE_MCP_PATH = "1"'];
    start('[permissions]', 'deny = ["alpha_echo(secrets/**)", "alpha_boom(*)"]', ...table('alpha'), ...env);
    expect(await appWindow().notices()).toEqual([]);
  });

  it.each([
    ['a parameter', { properties: { path: { type: 'string' } } }],
    ['no list of parameters', {}],
    ['any other parameter', { properties: { id: {} }, additionalProperties: true }],
    ['one from a definition', { properties: { id: {} }, $ref: '#/$defs/File' }],
    ['one from a part', { properties: { id: {} }, allOf: [{ $ref: '#/$defs/File' }] }],
    ['one of two forms', { properties: {}, anyOf: [{ properties: { path: {} } }, { properties: { url: {} } }] }],
  ])('counts as taking one for %s', (_, schema) => {
    expect(takesPath({ name: 'fake', inputSchema: { type: 'object', ...schema } })).toBe(true);
  });

  it('counts as taking none when every parameter is listed, also for a path inside another one', () => {
    const target = { type: 'object', properties: { path: { type: 'string' } } };
    for (const more of [{}, { additionalProperties: false }])
      expect(takesPath({ name: 'fake', inputSchema: { type: 'object', properties: { target }, ...more } })).toBe(false);
  });

  it('is not said of a name that two servers give a tool, when one of the tools takes a path', () => {
    noteServerTools('two', new Map([['two_a_b', false]]));
    expect(knownTools().takesPattern('two_a_b')).toBe(false);
    noteServerTools('two_a', new Map([['two_a_b', true]]));
    expect(knownTools().takesPattern('two_a_b')).toBe(true);
  });

  it('is not said as well of a rule whose server is gone', () => {
    noteServerTools('past', new Map([['past_do', false]]));
    const servers = { past: { command: 'fake' } };
    expect(flagProblem('--allow', ['past_do(fake)'], { mcp: { servers } })).toContain(NOTHING);
    expect(flagProblem('--allow', ['past_do(fake)'], {})).toMatch(/^--allow names a tool quail doesn't have, /);
    expect(flagProblem('--allow', ['past_do(fake)'], {})).not.toContain(NOTHING);
  });
});
