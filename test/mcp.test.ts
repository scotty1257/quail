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
    const config = {
      ...structuredClone(DEFAULTS),
      mcp: { servers: { good: fake, bad: { command: '/nonexistent/mcp-server' }, off: { ...fake, enabled: false } } },
    };
    const r = await startMcp(config, 5000);
    expect(r.started).toEqual(['good']);
    expect(r.failed.map((f) => f.name)).toEqual(['bad']);
    expect(
      mcpClients()
        .map((x) => x.name)
        .sort(),
    ).toEqual(['bad', 'good']);
    expect(mcpReport()).toMatch(/✓ \*\*good\*\* \(fake 1.0\) — 2 tools/);
    expect(mcpReport()).toMatch(/✗ \*\*bad\*\*/);
  });
});

import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';

describe('MCP over streamable HTTP', () => {
  it('initializes with a session id, lists tools from JSON and calls them over SSE', async () => {
    const seen: { method?: string; session?: string; auth?: string }[] = [];
    const server = createServer(async (req, res) => {
      if (req.method === 'DELETE') return res.writeHead(204).end();
      let body = '';
      for await (const c of req) body += c;
      const msg = JSON.parse(body);
      seen.push({
        method: msg.method,
        session: req.headers['mcp-session-id'] as string,
        auth: req.headers.authorization,
      });
      if (req.headers.authorization !== 'Bearer t0k') return res.writeHead(401).end('no');
      if (msg.id === undefined) return res.writeHead(202).end();
      const reply = (result: unknown) => JSON.stringify({ jsonrpc: '2.0', id: msg.id, result });
      if (msg.method === 'initialize')
        return res
          .writeHead(200, { 'content-type': 'application/json', 'mcp-session-id': 's-1' })
          .end(reply({ serverInfo: { name: 'httpfake' } }));
      if (msg.method === 'tools/list')
        return res
          .writeHead(200, { 'content-type': 'application/json' })
          .end(
            reply({
              tools: [
                {
                  name: 'add',
                  inputSchema: { type: 'object', properties: { a: { type: 'number' }, b: { type: 'number' } } },
                },
              ],
            }),
          );
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write(`event: message\ndata: {"jsonrpc":"2.0","method":"notifications/progress","params":{}}\n\n`);
      res.end(
        `event: message\ndata: ${reply({ content: [{ type: 'text', text: String(msg.params.arguments.a + msg.params.arguments.b) }] })}\n\n`,
      );
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    process.env.MCP_TEST_TOKEN = 't0k';
    const c = new McpClient('web', {
      url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`,
      headers: { Authorization: 'Bearer $MCP_TEST_TOKEN' },
    });
    await c.start(5000);
    expect(c.alive).toBe(true);
    expect(c.serverInfo?.name).toBe('httpfake');
    const [add] = mcpToolDefs(c);
    expect(await add.run({ a: 2, b: 3 }, ctx as never)).toMatchObject({ output: '5' });
    expect(seen.find((s) => s.method === 'tools/call')?.session).toBe('s-1');
    expect(seen.every((s) => s.auth === 'Bearer t0k')).toBe(true);
    c.stop();
    server.close();
  });

  it('reports HTTP errors', async () => {
    const server = createServer((_req, res) => res.writeHead(401).end('nope'));
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const c = new McpClient('web', { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp` });
    await expect(c.start(5000)).rejects.toThrow(/HTTP 401 \(check headers/);
    server.close();
  });
});

describe('MCP over HTTP: failures', () => {
  it('fails fast when an SSE reply ends without an answer, and names unset header variables', async () => {
    let mode = 'sse';
    const server = createServer(async (req, res) => {
      let body = '';
      for await (const c of req) body += c;
      if (mode === 'sse')
        return res
          .writeHead(200, { 'content-type': 'text/event-stream' })
          .end('event: message\ndata: {"jsonrpc":"2.0","method":"notifications/message","params":{}}\n\n');
      res.writeHead(401).end();
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`;
    const t0 = Date.now();
    await expect(new McpClient('a', { url }).start(5000)).rejects.toThrow(/closed the reply stream/);
    expect(Date.now() - t0).toBeLessThan(2000);
    mode = '401';
    await expect(
      new McpClient('b', { url, headers: { Authorization: 'Bearer $QUAIL_NEVER_SET_TOKEN' } }).start(5000),
    ).rejects.toThrow(/\$QUAIL_NEVER_SET_TOKEN not set/);
    server.close();
  });
});
