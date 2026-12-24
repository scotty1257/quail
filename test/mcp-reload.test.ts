import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { runWithProgress } from '../src/agent/toolcall';
import { mcpClients, mcpStatus, mcpTools, reloadMcp, startMcpServersFrom, stopMcp, switchMcp } from '../src/mcp';
import { McpClient } from '../src/mcp/client';
import { mcpToolDefs } from '../src/mcp/tools';
import type { McpServerConfig } from '../src/mcp/transport';
import type { ToolResult } from '../src/tools/registry';

const script = join(__dirname, 'fixtures', 'fake-mcp.mjs');
const fake = (env: Record<string, string> = {}): McpServerConfig => ({
  command: process.execPath,
  args: [script],
  env,
});
const ctx = { cwd: '.', signal: new AbortController().signal };

const client = (name: string) => mcpClients().find((c) => c.name === name);

/** Waits until `check` holds, for a server process to exit. */
async function until(check: () => boolean, ms = 3000) {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error('timed out waiting');
    await new Promise((r) => setTimeout(r, 20));
  }
}

/** Runs a tool def the way the agent loop does, and returns the result the model would see. */
async function runLikeTheLoop(run: () => Promise<ToolResult>, signal = new AbortController().signal) {
  const gen = runWithProgress(() => run(), 'call-1', signal);
  let step = await gen.next();
  while (!step.done) step = await gen.next();
  return step.value;
}

describe('McpClient.stop', () => {
  let c: McpClient | undefined;
  afterEach(() => c?.stop());

  it('rejects a request in flight with the reason, and later calls get an error result naming it', async () => {
    c = new McpClient('hang', fake({ FAKE_MCP_CALL: 'hang' }));
    await c.start(5000);
    const call = c.callTool('echo', { text: 'x' });
    c.stop('removed from the config');
    await expect(call).rejects.toThrow(/removed from the config/);
    const later = await c.callTool('echo', { text: 'x' });
    expect(later).toMatchObject({ isError: true });
    expect(later.output).toContain('removed from the config');
  });

  it('rejects a request in flight with a default reason when none is given', async () => {
    c = new McpClient('hang', fake({ FAKE_MCP_CALL: 'hang' }));
    await c.start(5000);
    const call = c.callTool('echo', { text: 'x' });
    c.stop();
    await expect(call).rejects.toThrow(/was stopped/);
  });

  it('ends a tool call in flight as an error result the agent loop survives', async () => {
    c = new McpClient('hang', fake({ FAKE_MCP_CALL: 'hang' }));
    await c.start(5000);
    const [echo] = mcpToolDefs(c);
    const running = runLikeTheLoop(() => echo.run({ text: 'x' }, ctx as never) as Promise<ToolResult>);
    await new Promise((r) => setTimeout(r, 50));
    c.stop('restarted with new settings; open a new conversation to use them');
    const result = await running;
    expect(result.isError).toBe(true);
    expect(result.output).toContain('restarted with new settings');
  });
});

describe('reloadMcp', () => {
  afterEach(() => stopMcp());

  it('keeps a server whose settings did not change: the same client, still running', async () => {
    await startMcpServersFrom({ a: fake() }, 5000);
    const before = client('a');
    const r = await reloadMcp({ a: fake() }, 5000);
    expect(r).toEqual({ started: [], kept: ['a'], stopped: [], failed: [] });
    expect(client('a')).toBe(before);
    expect(before?.alive).toBe(true);
  });

  it('treats the same settings in another key order as unchanged', async () => {
    await startMcpServersFrom({ a: { command: process.execPath, args: [script], env: { X: '1', Y: '2' } } }, 5000);
    const before = client('a');
    const r = await reloadMcp({ a: { env: { Y: '2', X: '1' }, args: [script], command: process.execPath } }, 5000);
    expect(r.kept).toEqual(['a']);
    expect(client('a')).toBe(before);
  });

  it('keeps a server that was switched off and on, which writes enabled = true in its settings', async () => {
    await startMcpServersFrom({ a: fake() }, 5000);
    const r = await reloadMcp({ a: { ...fake(), enabled: true } }, 5000);
    expect(r).toEqual({ started: [], kept: ['a'], stopped: [], failed: [] });
  });

  it('replaces a server whose settings changed, and the old one says why', async () => {
    await startMcpServersFrom({ a: fake() }, 5000);
    const before = client('a')!;
    const r = await reloadMcp({ a: fake({ FAKE_MCP_CAPS: 'tools' }) }, 5000);
    expect(r).toMatchObject({ started: ['a'], kept: [], stopped: ['a'], failed: [] });
    const after = client('a')!;
    expect(after).not.toBe(before);
    expect(after.alive).toBe(true);
    expect(before.alive).toBe(false);
    expect(before.error).toContain('restarted with new settings');
  });

  it('stops a removed server, and its old tool answers with an error naming why', async () => {
    await startMcpServersFrom({ a: fake(), b: fake() }, 5000);
    const echo = mcpTools().find((t) => t.name === 'b_echo')!;
    const r = await reloadMcp({ a: fake() }, 5000);
    expect(r).toEqual({ started: [], kept: ['a'], stopped: ['b'], failed: [] });
    expect(mcpClients().map((c) => c.name)).toEqual(['a']);
    const result = (await echo.run({ text: 'x' }, ctx as never)) as ToolResult;
    expect(result.isError).toBe(true);
    expect(result.output).toContain('removed from the config');
  });

  it('restarts a server that died, and starts new ones', async () => {
    await startMcpServersFrom({ a: fake({ FAKE_MCP_CALL: 'exit' }) }, 5000);
    const dead = client('a')!;
    await dead.callTool('echo', { text: 'x' }).catch(() => undefined);
    await until(() => !dead.alive);
    expect(mcpStatus()[0]).toMatchObject({ name: 'a', state: 'stopped' });
    const r = await reloadMcp({ a: fake({ FAKE_MCP_CALL: 'exit' }), b: fake() }, 5000);
    expect(r.started.sort()).toEqual(['a', 'b']);
    expect(r).toMatchObject({ kept: [], stopped: [], failed: [] });
    expect(client('a')).not.toBe(dead);
    expect(client('a')?.alive).toBe(true);
  });

  it('stops a removed server that had died without listing it as stopped', async () => {
    await startMcpServersFrom({ a: fake({ FAKE_MCP_CALL: 'exit' }) }, 5000);
    const dead = client('a')!;
    await dead.callTool('echo', { text: 'x' }).catch(() => undefined);
    await until(() => !dead.alive);
    const r = await reloadMcp({}, 5000);
    expect(r).toEqual({ started: [], kept: [], stopped: [], failed: [] });
    expect(mcpClients()).toEqual([]);
  });

  it('does not report a start that a later reload superseded as a failure, nor flag the server failed', async () => {
    // The first reload's client would miss its 500 ms start-up wait; the second reload replaces it while it waits.
    const slow = fake({ FAKE_MCP_INIT_DELAY_MS: '1500' });
    const first = reloadMcp({ a: slow }, 500);
    await new Promise((r) => setTimeout(r, 50));
    const second = await reloadMcp({ a: fake() }, 5000);
    const r1 = await first;
    expect(r1).toEqual({ started: [], kept: [], stopped: [], failed: [] });
    expect(second).toEqual({ started: ['a'], kept: [], stopped: ['a'], failed: [] });
    const now = client('a')!;
    expect(now.alive).toBe(true);
    now.stop();
    await until(() => !now.alive);
    expect(mcpStatus()[0]).toMatchObject({ name: 'a', state: 'stopped' });
  });

  it('stops the old client when the same server is started twice', async () => {
    await startMcpServersFrom({ a: fake() }, 5000);
    const first = client('a')!;
    await startMcpServersFrom({ a: fake() }, 5000);
    expect(client('a')).not.toBe(first);
    expect(first.alive).toBe(false);
    expect(client('a')?.alive).toBe(true);
  });

  it('rebuilds the trusted set: a server that loses trust asks again', async () => {
    await startMcpServersFrom({ a: { ...fake(), trust: true } }, 5000);
    expect(mcpTools().find((t) => t.name === 'a_boom')?.risk).toBe('safe');
    await reloadMcp({ a: fake() }, 5000);
    expect(mcpTools().find((t) => t.name === 'a_boom')?.risk).toBe('exec');
  });

  it('reports a server that fails to start, and leaves out disabled ones', async () => {
    const r = await reloadMcp(
      { a: fake(), bad: { command: '/nonexistent/mcp-server' }, off: { ...fake(), enabled: false } },
      5000,
    );
    expect(r.started).toEqual(['a']);
    expect(r.failed.map((f) => f.name)).toEqual(['bad']);
    expect(
      mcpClients()
        .map((c) => c.name)
        .sort(),
    ).toEqual(['a', 'bad']);
  });
});

describe('switchMcp', () => {
  afterEach(() => stopMcp());

  it('starts only what was switched on: one that failed or changed waits for Restart servers', async () => {
    const bad = { command: '/nonexistent/mcp-server' };
    await startMcpServersFrom({ a: fake(), bad }, 5000);
    const [a, failed] = [client('a'), client('bad')];
    await switchMcp({ a: fake({ FAKE_MCP_CAPS: 'tools' }), bad, b: { ...fake(), trust: true } }, [], 5000);
    expect(client('a') === a && client('bad') === failed).toBe(true);
    expect(mcpStatus().map((s) => [s.name, s.state])).toEqual([
      ['a', 'running'],
      ['bad', 'failed'],
      ['b', 'running'],
    ]);
    const risk = (name: string) => mcpTools().find((t) => t.name === name)?.risk;
    expect([risk('a_boom'), risk('b_boom')]).toEqual(['exec', 'safe']);
  });

  it('starts a server again, not the one still in use, when its settings changed while it was off', async () => {
    await startMcpServersFrom({ a: fake() }, 5000);
    const [inUse, before] = [mcpTools(), client('a')!];
    await switchMcp({}, inUse, 5000);
    expect([mcpTools(), mcpStatus()]).toEqual([[], []]);
    await switchMcp({ a: fake({ FAKE_MCP_CAPS: 'tools' }) }, inUse, 5000);
    expect(client('a') === before).toBe(false);
    expect([client('a')?.alive, before.alive]).toEqual([true, true]);
    // The next switch stops the old one when nobody has its tools any more, and not the one that took its name.
    await switchMcp({ a: fake() }, mcpTools(), 5000);
    expect([client('a')?.alive, before.alive]).toEqual([true, false]);
  });

  it('stops with the others when quail quits', async () => {
    await startMcpServersFrom({ a: fake() }, 5000);
    const [inUse, before] = [mcpTools(), client('a')!];
    await switchMcp({}, inUse, 5000);
    expect(before.alive).toBe(true);
    stopMcp();
    await until(() => !before.alive);
  });
});

describe('mcpStatus', () => {
  afterEach(() => stopMcp());

  it('counts what each server offers, and says which failed and why', async () => {
    await startMcpServersFrom({ good: fake(), bad: { command: '/nonexistent/mcp-server' } }, 5000);
    const byName = Object.fromEntries(mcpStatus().map((s) => [s.name, s]));
    expect(byName.good).toEqual({
      name: 'good',
      state: 'running',
      tools: 2,
      resources: 3,
      prompts: 2,
      warnings: [],
      server: 'fake 1.0',
    });
    expect(byName.bad).toMatchObject({ name: 'bad', state: 'failed', tools: 0 });
    expect(byName.bad.error).toBeTruthy();
  });

  it('stops reading a list after 50 pages, with a warning, so a server paging forever still starts', async () => {
    await startMcpServersFrom({ pages: fake({ FAKE_MCP_TOOLS: 'endless' }) }, 5000);
    const [s] = mcpStatus();
    expect(s).toMatchObject({ state: 'running', tools: 0 });
    expect(s.warnings).toContain('MCP server "pages": tools/list went on past 50 pages; quail kept the first 50.');
  });

  it('shows a server whose start has not finished as starting, and offers none of its tools yet', async () => {
    const start = startMcpServersFrom({ slow: fake({ FAKE_MCP_TOOLS: 'hang' }) }, 60_000);
    await until(() => client('slow')?.alive === true);
    expect(mcpStatus()).toMatchObject([{ name: 'slow', state: 'starting' }]);
    expect(mcpTools()).toEqual([]);
    stopMcp();
    await start;
  });

  it('carries a list that failed at start as a warning', async () => {
    await startMcpServersFrom({ r: fake({ FAKE_MCP_RESOURCES_FAIL: '1' }) }, 5000);
    const [s] = mcpStatus();
    expect(s.state).toBe('running');
    expect(s.warnings.join('\n')).toContain('resource index is broken');
  });
});
