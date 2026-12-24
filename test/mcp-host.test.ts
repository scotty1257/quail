import { appendFileSync, mkdirSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { loadConfig } from '../src/config';
import { DEFAULT_PROVIDERS, localBaseUrl, localProvider, remoteModel, setProviders } from '../src/llm/providers';
import { mcpClients } from '../src/mcp';
import { createMcpHost, type McpHost } from '../src/mcp/host';
import { configPath } from '../src/paths';

const script = join(__dirname, 'fixtures', 'fake-mcp.mjs');
const temp = (prefix: string) => realpathSync(mkdtempSync(join(tmpdir(), prefix)));

/** A config.toml running the fake MCP server under each name. */
function writeServers(...names: string[]) {
  const blocks = names.map((name) =>
    [
      `[mcp.servers.${name}]`,
      `command = ${JSON.stringify(process.execPath)}`,
      `args = [${JSON.stringify(script)}]`,
    ].join('\n'),
  );
  mkdirSync(join(configPath(), '..'), { recursive: true });
  writeFileSync(configPath(), `${blocks.join('\n\n')}\n`);
}

let host: McpHost | undefined;
beforeEach(() => {
  vi.stubEnv('HOME', temp('quail-mcphost-home-'));
  vi.stubEnv('QUAIL_CONFIG_DIR', temp('quail-mcphost-config-'));
  vi.stubEnv('QUAIL_DATA_DIR', temp('quail-mcphost-data-'));
});
afterEach(() => {
  host?.stop();
  host = undefined;
  setProviders(DEFAULT_PROVIDERS);
  vi.unstubAllEnvs();
});

/** Waits until `check` holds, for a server still starting after the cap. */
async function until(check: () => boolean, ms = 5000) {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error('timed out waiting');
    await new Promise((r) => setTimeout(r, 20));
  }
}

const states = (h: McpHost) => Object.fromEntries(h.status().map((s) => [s.name, s.state]));

describe('createMcpHost', () => {
  it('starts the configured servers, and is ready even when one fails', async () => {
    writeServers('one');
    const config = loadConfig();
    config.mcp.servers.broken = { command: join(tmpdir(), 'no-such-mcp-server') };
    host = createMcpHost(config);
    await host.ready;
    expect(states(host)).toEqual({ one: 'running', broken: 'failed' });
  });

  it('reloads from config.toml on disk, not the config it started with', async () => {
    writeServers('one');
    host = createMcpHost(loadConfig());
    await host.ready;
    writeServers('one', 'two');
    const one = mcpClients().find((c) => c.name === 'one');
    expect(Object.fromEntries((await host.reload()).map((s) => [s.name, s.state]))).toEqual({
      one: 'running',
      two: 'running',
    });
    // The unchanged server is the same client, so open conversations keep using it.
    expect(mcpClients().find((c) => c.name === 'one')).toBe(one);
  });

  it('restarts the servers without moving requests to a port that waits for a restart of quail', async () => {
    host = createMcpHost(loadConfig());
    setProviders({ local: localProvider(9) });
    writeServers('one');
    appendFileSync(configPath(), '\n[local]\nport = 8090\n');
    expect((await host.reload()).map((s) => s.name)).toEqual(['one']);
    expect(remoteModel('local/any')?.baseUrl).toBe(localBaseUrl(9));
  });

  it('runs two reloads one after the other, after the first start, and both end on the file as it is', async () => {
    writeServers('one');
    host = createMcpHost(loadConfig());
    const first = host.reload();
    const second = host.reload();
    writeServers('two');
    await first;
    expect((await second).map((s) => s.name)).toEqual(['two']);
    expect(states(host)).toEqual({ two: 'running' });
  });

  it('is ready after the cap when a server never finishes starting, which keeps starting in the background', async () => {
    const config = loadConfig();
    config.mcp.servers.stuck = {
      command: process.execPath,
      args: [script],
      env: { FAKE_MCP_TOOLS: 'hang' },
      startup_timeout: 600,
    };
    host = createMcpHost(config, 100);
    const begun = Date.now();
    await host.ready;
    expect(Date.now() - begun).toBeLessThan(2000);
    expect(states(host)).toEqual({ stuck: 'starting' });
  });

  it('answers a restart within the cap when a server hangs, and the next restart is not held behind it', async () => {
    const hang = [`env = { FAKE_MCP_TOOLS = "hang" }`, 'startup_timeout = 600'].join('\n');
    mkdirSync(join(configPath(), '..'), { recursive: true });
    const stuck = (name: string) =>
      [
        `[mcp.servers.${name}]`,
        `command = ${JSON.stringify(process.execPath)}`,
        `args = [${JSON.stringify(script)}]`,
        hang,
      ].join('\n');
    writeFileSync(configPath(), `${stuck('stuck')}\n`);
    host = createMcpHost(loadConfig(), 100);
    const begun = Date.now();
    expect((await host.reload()).map((s) => s.state)).toEqual(['starting']);
    writeServers('one');
    expect((await host.reload()).map((s) => s.name)).toEqual(['one']);
    expect(Date.now() - begun).toBeLessThan(5000);
    // On a slow machine its start may outlast the small cap; it still comes up.
    const h = host;
    await until(() => states(h).one === 'running');
  });

  it('stops every server', async () => {
    writeServers('one');
    host = createMcpHost(loadConfig());
    await host.ready;
    host.stop();
    expect(host.status()).toEqual([]);
  });
});
