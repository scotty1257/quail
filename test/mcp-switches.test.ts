import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { type Config, DEFAULTS, loadConfig } from '../src/config';
import { SessionHub } from '../src/engine/hub';
import type { Frame } from '../src/engine/protocol/frames';
import type { ExtensionsList } from '../src/engine/protocol/results';
import { mcpClients } from '../src/mcp';
import type { McpClient } from '../src/mcp/client';
import { createMcpHost, type McpHost } from '../src/mcp/host';
import { configPath } from '../src/paths';
import { FakeOllama } from './fake-ollama';
import { installPlugins, put } from './fake-plugins';

/*
 * The Extensions page's switches, from the desktop app's window to the model's request: the next conversation has the
 * tools of the servers that are on, and a running one keeps its tools and the servers behind them.
 */

const fakeServer = { command: process.execPath, args: [join(__dirname, 'fixtures', 'fake-mcp.mjs')] };
const temp = (prefix: string) => realpathSync(mkdtempSync(join(tmpdir(), prefix)));
const fake = new FakeOllama();
let root = '';
let mcp: McpHost;
let hub: SessionHub;
let n = 0;

beforeAll(() => fake.start());
afterAll(() => fake.close());
beforeEach(() => {
  fake.reset();
  vi.stubEnv('HOME', temp('quail-switch-home-'));
  vi.stubEnv('QUAIL_CONFIG_DIR', temp('quail-switch-config-'));
  const data = temp('quail-switch-data-');
  vi.stubEnv('QUAIL_DATA_DIR', data);
  vi.stubEnv('QUAIL_DB', join(data, 't.db'));
  root = temp('quail-switch-root-');
  const table = (name: string, extra = '') =>
    `[mcp.servers.${name}]\ncommand = ${JSON.stringify(fakeServer.command)}\nargs = ${JSON.stringify(fakeServer.args)}\n${extra}`;
  put(configPath(), ['[local]\nstart = false\n', table('alpha'), table('beta', 'enabled = false\n')].join('\n'));
  installPlugins({ pl: { mcp: { srv: fakeServer } } });
  mcp = createMcpHost(loadConfig());
  hub = new SessionHub({ config: testConfig(), roots: [root], mcp, voice: false });
});
afterEach(async () => {
  await hub.closeAll();
  mcp.stop();
  vi.unstubAllEnvs();
});

function testConfig(): Config {
  const models = Object.fromEntries(Object.keys(DEFAULTS.models).map((k) => [k, 'small'])) as Config['models'];
  const memory: Config['memory'] = { ...DEFAULTS.memory, capture: 'off', remote: '' };
  return { ...structuredClone(DEFAULTS), host: fake.host, grounding: 'off', checkpoints: false, models, memory };
}

/** The app's own window: it may change extensions. */
function appWindow() {
  const frames: Frame[] = [];
  const conn = hub.attach({ send: (f) => frames.push(f) }, { operator: true });
  async function result(method: string, params: Record<string, unknown>) {
    n += 1;
    const requestId = `r${n}`;
    await conn.handle({ kind: 'request', requestId, method, params } as Parameters<typeof conn.handle>[0]);
    const reply = frames.find((f) => f.kind === 'reply' && f.requestId === requestId);
    if (reply?.kind !== 'reply' || !reply.ok) throw new Error(`${method}: ${JSON.stringify(reply)}`);
    return reply.result as Record<string, unknown>;
  }
  const open = async () => {
    const cwd = join(root, `p${++n}`);
    mkdirSync(cwd);
    return (await result('session.open', { cwd, mode: 'chat' })).sessionId as string;
  };
  const ended = () => frames.filter((f) => f.kind === 'event' && f.controller?.kind === 'turn.ended').length;
  /** Runs a turn with these model replies, and returns the tools of its first request as the model got them. */
  async function turn(sessionId: string, ...script: typeof fake.script): Promise<string> {
    const [first, before] = [fake.requests.length, ended()];
    fake.script = script.length ? script : [{ content: 'hello' }];
    await result('turn.submit', { sessionId, text: 'hi' });
    await vi.waitFor(() => expect(ended()).toBeGreaterThan(before), { timeout: 10_000 });
    return JSON.stringify(fake.requests[first].tools);
  }
  const enable = (kind: 'server' | 'plugin' | 'skill', id: string, enabled: boolean) =>
    result('extensions.enable', { kind, id, enabled });
  const server = async (name: string) =>
    ((await result('extensions.list', {})) as unknown as ExtensionsList).servers.find((s) => s.name === name);
  return { result, open, turn, enable, server };
}

const client = (name: string) => mcpClients().find((c) => c.name === name) as McpClient;

describe('turning an MCP server off', () => {
  it('takes its tools from the next conversation, and leaves a running one its tools and the server', async () => {
    const app = appWindow();
    const running = await app.open();
    const tools = await app.turn(running);
    expect(tools).toContain('alpha_echo');
    const alpha = client('alpha');

    await app.enable('server', 'alpha', false);
    expect(await app.server('alpha')).toMatchObject({ enabled: false });
    expect((await app.server('alpha'))?.state).toBeUndefined();
    expect(await app.turn(await app.open())).not.toContain('alpha_echo');

    // The running conversation: the same tool list to the byte (the cached prefix), and the tool still works.
    const call = { function: { name: 'call_tool', arguments: { name: 'alpha_echo', arguments: { text: 'pong!' } } } };
    expect(await app.turn(running, { tool_calls: [call] }, { content: 'done' })).toBe(tools);
    const last = fake.requests.at(-1)?.messages as { role: string; content: string }[];
    expect(last.at(-1)).toMatchObject({ role: 'tool', content: 'pong!' });

    // Nobody has its tools once that conversation closes.
    expect(alpha.alive).toBe(true);
    await app.result('session.close', { sessionId: running });
    await vi.waitFor(() => expect(alpha.alive).toBe(false));
  });

  it('stops it at once when no open conversation has its tools', async () => {
    await mcp.ready;
    const alpha = client('alpha');
    await appWindow().enable('server', 'alpha', false);
    expect(alpha.alive).toBe(false);
    expect(mcp.status()).toEqual([]);
  });

  it('and on again keeps the same server, which a running conversation still uses', async () => {
    const app = appWindow();
    await app.turn(await app.open());
    const alpha = client('alpha');
    await app.enable('server', 'alpha', false);
    await app.enable('server', 'alpha', true);
    expect(client('alpha') === alpha).toBe(true);
    expect(alpha.alive).toBe(true);
    expect(await app.turn(await app.open())).toContain('alpha_echo');
  });

  it('and then Restart servers stops it for the running conversations too', async () => {
    const app = appWindow();
    await app.open();
    const alpha = client('alpha');
    await app.enable('server', 'alpha', false);
    expect(alpha.alive).toBe(true);
    await app.result('extensions.restart', {});
    expect(alpha.alive).toBe(false);
  });
});

describe('turning an MCP server or its plugin on', () => {
  it('gives the next conversation its tools, and a running one keeps the list it has', async () => {
    const app = appWindow();
    const running = await app.open();
    const tools = await app.turn(running);
    const alpha = client('alpha');
    await app.enable('server', 'beta', true);
    await app.enable('plugin', 'pl@market', true);
    expect(await app.server('beta')).toMatchObject({ enabled: true, state: 'running', tools: 2 });
    const next = await app.turn(await app.open());
    for (const name of ['alpha_echo', 'beta_echo', 'pl-srv_echo']) expect(next).toContain(name);
    expect(await app.turn(running)).toBe(tools);
    // What was already running is left alone.
    expect(client('alpha') === alpha).toBe(true);
  });

  it('holds a conversation opened straight after until the server is up', async () => {
    const app = appWindow();
    await mcp.ready;
    const switched = app.enable('server', 'beta', true);
    expect(await app.turn(await app.open())).toContain('beta_echo');
    await switched;
  });

  it('starts it with its settings as they are now, and leaves other changed ones for Restart servers', async () => {
    const app = appWindow();
    await mcp.ready;
    const alpha = client('alpha');
    const save = (name: string, env: Record<string, string>) =>
      app.result('extensions.mcp.save', { name, create: false, ...fakeServer, env, enabled: name === 'alpha' });
    await save('alpha', { FAKE_MCP_CAPS: 'tools' });
    await save('beta', { FAKE_MCP_CAPS: 'tools' });
    await app.enable('server', 'beta', true);
    expect(client('beta')).toMatchObject({ alive: true, hasPrompts: false });
    expect(client('alpha') === alpha).toBe(true);
    await app.result('extensions.restart', {});
    expect(client('alpha')).toMatchObject({ alive: true, hasPrompts: false });
    expect(alpha.alive).toBe(false);
  });
});

it('a skill’s switch leaves the servers alone', async () => {
  const app = appWindow();
  await mcp.ready;
  const alpha = client('alpha');
  writeFileSync(configPath(), '[local]\nstart = false\n');
  await app.enable('skill', 'user/mine', false);
  expect(client('alpha') === alpha).toBe(true);
  expect(alpha.alive).toBe(true);
});
