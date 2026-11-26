import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { DEFAULTS } from '../src/config';
import { McpClient, mcpClients, mcpReport, mcpToolDefs, mcpToolName, startMcp, stopMcp } from '../src/mcp';
import { parseArgs } from '../src/tools/registry';

const fake = { command: process.execPath, args: [join(__dirname, 'fixtures', 'fake-mcp.mjs')] };
const ctx = { cwd: '.', config: DEFAULTS, signal: new AbortController().signal };

describe('MCP client', () => {
  const c = new McpClient('fake', fake);
  afterAll(() => {
    c.stop();
    stopMcp();
  });

  it('initializes and lists tools across pages, skipping stdout noise', async () => {
    await c.start();
    expect(c.serverInfo?.name).toBe('fake');
    expect(c.tools.map((t) => t.name)).toEqual(['echo', 'boom']);
  });

  it('turns tools into quail tools with schemas, risk and results', async () => {
    const [echo, boom] = mcpToolDefs(c);
    expect(echo.name).toBe('fake_echo');
    expect(echo.tier).toBe('extra');
    expect(echo.risk).toBe('safe');
    expect(boom.risk).toBe('exec');
    const parsed = parseArgs(echo, { text: 'ab', times: '2' });
    expect(parsed.ok).toBe(true);
    const r = await echo.run((parsed as { args: Record<string, unknown> }).args, ctx as never);
    expect(r).toMatchObject({ output: 'abab', isError: false });
    expect(await boom.run({}, ctx as never)).toMatchObject({ output: 'it broke', isError: true });
    expect(parseArgs(echo, {}).ok).toBe(false);
  });

  it('names tools safely', () => {
    expect(mcpToolName('my server', 'get.thing')).toBe('my_server_get_thing');
  });

  it('starts configured servers and reports ones that fail', async () => {
    const config = { ...structuredClone(DEFAULTS), mcp: { servers: { good: fake, bad: { command: '/nonexistent/mcp-server' }, off: { ...fake, enabled: false } } } };
    const r = await startMcp(config, 5000);
    expect(r.started).toEqual(['good']);
    expect(r.failed.map((f) => f.name)).toEqual(['bad']);
    expect(mcpClients().map((x) => x.name).sort()).toEqual(['bad', 'good']);
    expect(mcpReport()).toMatch(/✓ \*\*good\*\* \(fake 1.0\) — 2 tools/);
    expect(mcpReport()).toMatch(/✗ \*\*bad\*\*/);
  });
});
