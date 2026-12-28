import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DEFAULTS } from '../src/config';
import { mcpClients, mcpReport, startMcp, stopMcp } from '../src/mcp';
import { McpClient } from '../src/mcp/client';
import { collectMcpTools, mcpToolDefs, mcpToolName } from '../src/mcp/tools';
import { parseArgs, type ToolResult, toOllamaTool } from '../src/tools/registry';
import { jpegSize, taggedPhoto } from './fake-photo';

const fake = { command: process.execPath, args: [join(__dirname, 'fixtures', 'fake-mcp.mjs')] };
const ctx = { cwd: '.', config: DEFAULTS, signal: new AbortController().signal, ...HOLDS_NOTHING };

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

import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { HOLDS_NOTHING } from './helpers';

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
        return res.writeHead(200, { 'content-type': 'application/json' }).end(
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
      for await (const _ of req); // read the whole request before replying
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

  it('names unset header variables when the server rejects the empty value as a bad request', async () => {
    // GitHub's hosted server answers `Bearer ` (an unset $GITHUB_TOKEN) with 400, not 401.
    const server = createServer(async (req, res) => {
      for await (const _ of req);
      res.writeHead(400).end('bad request: Authorization header is badly formatted');
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`;
    await expect(
      new McpClient('c', { url, headers: { Authorization: 'Bearer $QUAIL_NEVER_SET_TOKEN' } }).start(5000),
    ).rejects.toThrow(/HTTP 400 \(\$QUAIL_NEVER_SET_TOKEN not set\)/);
    server.close();
  });
});

describe('MCP over HTTP: broken and stuck connections', () => {
  /** A JSON-RPC server whose tools/call reply is decided by `onCall`; initialize and tools/list answer normally. */
  async function serverWith(onCall: (req: IncomingMessage, res: ServerResponse) => void) {
    const calls: string[] = [];
    const server = createServer(async (req, res) => {
      if (req.method === 'DELETE') return res.writeHead(204).end();
      let body = '';
      for await (const c of req) body += c;
      const msg = JSON.parse(body);
      if (msg.id === undefined) return res.writeHead(202).end();
      const reply = (result: unknown) => JSON.stringify({ jsonrpc: '2.0', id: msg.id, result });
      if (msg.method === 'initialize')
        return res.writeHead(200, { 'content-type': 'application/json' }).end(reply({ serverInfo: { name: 'x' } }));
      if (msg.method === 'tools/list')
        return res.writeHead(200, { 'content-type': 'application/json' }).end(reply({ tools: [{ name: 't' }] }));
      calls.push(msg.method);
      onCall(req, res);
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`;
    return { server, url, calls };
  }

  it('fails the request, without crashing, when the server drops the connection mid-body', async () => {
    const { server, url } = await serverWith((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json', 'content-length': '1000' });
      res.write('{"jsonrpc":"2.0",');
      setTimeout(() => res.socket?.destroy(), 20);
    });
    const c = new McpClient('drop', { url });
    await c.start(5000);
    const t0 = Date.now();
    await expect(c.callTool('t', {}, undefined, 5000)).rejects.toThrow(/reply broke/);
    expect(Date.now() - t0).toBeLessThan(2000);
    c.stop();
    server.close();
  });

  it.each([
    {
      what: 'a web page',
      type: 'text/html',
      body: '<!doctype html><title>Sign in</title>',
      why: /a web page, not JSON/,
    },
    { what: 'an empty body', type: 'application/json', body: '', why: /empty, not JSON/ },
    { what: 'plain text', type: 'text/plain', body: 'try later', why: /not JSON: try later/ },
    { what: 'an answer to nothing', type: 'application/json', body: '{"id":null}', why: /didn't answer.*"id":null/ },
    { what: 'only a 202', status: 202, type: 'text/plain', body: '', why: /empty, not JSON/ },
  ])(
    'fails a request at once when the reply is $what, at start and in a call',
    async ({ status = 200, type, body, why }) => {
      const odd = (res: ServerResponse) => res.writeHead(status, { 'content-type': type }).end(body);
      const { server, url } = await serverWith((_req, res) => odd(res));
      const c = new McpClient('web', { url });
      await c.start(5000);
      const t0 = Date.now();
      await expect(c.callTool('t', {}, undefined, 5000)).rejects.toThrow(why);
      // One odd reply doesn't take the server down: the next call may be fine.
      expect(c.alive).toBe(true);
      c.stop();
      server.close();

      const signIn = createServer((_req, res) => odd(res));
      await new Promise<void>((r) => signIn.listen(0, '127.0.0.1', r));
      const atStart = new McpClient('web', { url: `http://127.0.0.1:${(signIn.address() as AddressInfo).port}/mcp` });
      await expect(atStart.start(5000)).rejects.toThrow(why);
      expect(Date.now() - t0).toBeLessThan(2000);
      signIn.close();
    },
  );

  it('answers a ping whose id is the same as the call in progress without failing the call', async () => {
    let callId: number | undefined;
    const server = createServer(async (req, res) => {
      if (req.method === 'DELETE') return res.writeHead(204).end();
      let body = '';
      for await (const c of req) body += c;
      const msg = JSON.parse(body);
      const reply = (result: unknown) => JSON.stringify({ jsonrpc: '2.0', id: msg.id, result });
      // The notification and the answer to the ping: 200 with nothing in it, as some servers send.
      if (msg.method === undefined || msg.id === undefined) return res.writeHead(200).end();
      if (msg.method === 'initialize') return res.writeHead(200).end(reply({ serverInfo: { name: 'x' } }));
      if (msg.method === 'tools/list') return res.writeHead(200).end(reply({ tools: [{ name: 't' }] }));
      callId = msg.id;
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write(`data: ${JSON.stringify({ jsonrpc: '2.0', id: msg.id, method: 'ping' })}\n\n`);
      setTimeout(() => res.end(`data: ${reply({ content: [{ type: 'text', text: 'done' }] })}\n\n`), 100);
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const c = new McpClient('pings', { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp` });
    await c.start(5000);
    expect(await c.callTool('t', {}, undefined, 5000)).toMatchObject({ output: 'done' });
    expect(callId).toBeTypeOf('number');
    c.stop();
    server.close();
  });

  it('closes the connection when a request times out, and stop() closes the rest', async () => {
    const closed: string[] = [];
    let n = 0;
    const { server, url } = await serverWith((req) => {
      const which = n++ === 0 ? 'timed-out' : 'stopped';
      req.socket.on('close', () => closed.push(which));
    });
    const c = new McpClient('stuck', { url });
    await c.start(5000);
    await expect(c.callTool('t', {}, undefined, 200)).rejects.toThrow(/timed out/);
    await vi.waitFor(() => expect(closed).toContain('timed-out'), { timeout: 2000 });
    void c.callTool('t', {}, undefined, 60_000).catch(() => {});
    await vi.waitFor(() => expect(n).toBe(2), { timeout: 2000 });
    c.stop();
    await vi.waitFor(() => expect(closed).toContain('stopped'), { timeout: 2000 });
    server.closeAllConnections();
    server.close();
  });

  it('closes the connection when the caller interrupts', async () => {
    let closed = false;
    const { server, url, calls } = await serverWith((req) => req.socket.on('close', () => (closed = true)));
    const c = new McpClient('abort', { url });
    await c.start(5000);
    const ac = new AbortController();
    const call = c.callTool('t', {}, ac.signal, 60_000);
    await vi.waitFor(() => expect(calls).toHaveLength(1), { timeout: 2000 });
    ac.abort();
    await expect(call).rejects.toThrow(/Interrupted/);
    await vi.waitFor(() => expect(closed).toBe(true), { timeout: 2000 });
    c.stop();
    server.closeAllConnections();
    server.close();
  });

  it('rejects at once, without sending, when the signal is already aborted', async () => {
    const { server, url, calls } = await serverWith((_req, res) => res.writeHead(200).end());
    const c = new McpClient('pre', { url });
    await c.start(5000);
    const ac = new AbortController();
    ac.abort();
    const t0 = Date.now();
    await expect(c.callTool('t', {}, ac.signal, 3000)).rejects.toThrow(/Interrupted/);
    expect(Date.now() - t0).toBeLessThan(500);
    expect(calls).toEqual([]);
    c.stop();
    server.close();
  });
});

describe('MCP image results', () => {
  const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from('rest')]);
  const GIF = Buffer.from('GIF89a-rest');
  let dir: string;
  let server: Server;
  let client: McpClient;

  /** Starts a client whose tools/call answers with `content`. */
  async function clientReplying(content: unknown[]) {
    server = createServer(async (req, res) => {
      let body = '';
      for await (const c of req) body += c;
      const msg = JSON.parse(body);
      if (msg.id === undefined) return res.writeHead(202).end();
      const result =
        msg.method === 'initialize'
          ? { serverInfo: { name: 'x' } }
          : msg.method === 'tools/list'
            ? { tools: [{ name: 't' }] }
            : { content };
      res
        .writeHead(200, { 'content-type': 'application/json' })
        .end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result }));
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    client = new McpClient('img', { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp` });
    await client.start(5000);
  }
  const part = (data: Buffer | string, mimeType = 'image/png') => ({
    type: 'image',
    mimeType,
    data: typeof data === 'string' ? data : data.toString('base64'),
  });
  const saved = () => (existsSync(join(dir, '.quail/images')) ? readdirSync(join(dir, '.quail/images')) : []);

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'quail-mcpimg-'));
  });
  afterEach(() => {
    client.stop();
    server.closeAllConnections();
    server.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it('saves an image part, shows it, and keeps it from the model unless it can see', async () => {
    await clientReplying([{ type: 'text', text: 'chart ready' }, part(PNG)]);
    const r = await client.callTool('t', {}, undefined, 5000, { cwd: dir, seesImages: false });
    expect(saved()).toHaveLength(1);
    expect(r.output).toBe(`chart ready\nImage saved to .quail/images/${saved()[0]}, but the model can't see it.`);
    expect(r.shownImages).toHaveLength(1);
    expect(r.shownImages?.[0]).toMatchObject({ mime: 'image/png' });
    expect(readFileSync(r.shownImages?.[0].path ?? '')).toEqual(PNG);
    expect(r.images).toBeUndefined();
  });

  it('also sends a png to the model when it can see images', async () => {
    await clientReplying([part(PNG)]);
    const r = await client.callTool('t', {}, undefined, 5000, { cwd: dir, seesImages: true });
    expect(r.output).toBe(`Image saved to .quail/images/${saved()[0]}`);
    expect(r.images).toEqual([PNG.toString('base64')]);
  });

  it.runIf(process.platform === 'darwin')(
    'gives the model a photo upright, and keeps the file as it came',
    async () => {
      await clientReplying([part(taggedPhoto(6), 'image/jpeg')]);
      const r = await client.callTool('t', {}, undefined, 5000, { cwd: dir, seesImages: true });
      expect(jpegSize(Buffer.from(r.images?.[0] ?? '', 'base64'))).toEqual([16, 32]);
      expect(readFileSync(r.shownImages?.[0].path ?? '')).toEqual(taggedPhoto(6));
    },
  );

  it('shows a gif but never sends it to the model', async () => {
    await clientReplying([part(GIF, 'image/gif')]);
    const r = await client.callTool('t', {}, undefined, 5000, { cwd: dir, seesImages: true });
    expect(r.shownImages).toHaveLength(1);
    expect(r.images).toBeUndefined();
    expect(r.output).toMatch(/but the model can't see it/);
  });

  it('names a part that cannot be saved, saves nothing and does not throw', async () => {
    const big = Buffer.concat([PNG, Buffer.alloc(21 * 1024 * 1024)]);
    await clientReplying([part('***not base64***'), part(Buffer.from('just some text'), 'image/png'), part(big)]);
    const r = await client.callTool('t', {}, undefined, 5000, { cwd: dir, seesImages: true });
    const lines = r.output.split('\n');
    expect(lines[0]).toBe('[image omitted: bad base64]');
    expect(lines[1]).toMatch(/^\[image omitted: .*not a png/);
    expect(lines[2]).toMatch(/^\[image omitted: .*20 MB/);
    expect(saved()).toEqual([]);
    expect(r.shownImages).toBeUndefined();
    expect(r.images).toBeUndefined();
  });

  it('refuses a huge whitespace-padded part as bad base64 without stalling', async () => {
    await clientReplying([part(`${' '.repeat(1_000_000)}!`)]);
    const started = Date.now();
    const r = await client.callTool('t', {}, undefined, 5000, { cwd: dir, seesImages: true });
    expect(Date.now() - started).toBeLessThan(200 + 100);
    expect(r.output).toBe('[image omitted: bad base64]');
  });

  it('refuses an oversized part by its length, naming the 20 MB limit', async () => {
    await clientReplying([part('A'.repeat(28 * 1024 * 1024))]);
    const r = await client.callTool('t', {}, undefined, 5000, { cwd: dir, seesImages: true });
    expect(r.output).toMatch(/^\[image omitted: .*20 MB/);
    expect(saved()).toEqual([]);
  });

  it('does not save the pictures of a failed call', async () => {
    server = createServer(async (req, res) => {
      let body = '';
      for await (const c of req) body += c;
      const msg = JSON.parse(body);
      if (msg.id === undefined) return res.writeHead(202).end();
      const result =
        msg.method === 'initialize'
          ? { serverInfo: { name: 'x' } }
          : msg.method === 'tools/list'
            ? { tools: [{ name: 't' }] }
            : { isError: true, content: [{ type: 'text', text: 'boom' }, part(PNG)] };
      res
        .writeHead(200, { 'content-type': 'application/json' })
        .end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result }));
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    client = new McpClient('img', { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp` });
    await client.start(5000);
    const r = await client.callTool('t', {}, undefined, 5000, { cwd: dir, seesImages: true });
    expect(r.isError).toBe(true);
    expect(saved()).toEqual([]);
    expect(r.shownImages).toBeUndefined();
    expect(r.output).toBe('boom\n[image image/png omitted]');
  });

  it('keeps the old omitted line without a folder', async () => {
    await clientReplying([part(PNG)]);
    const r = await client.callTool('t', {}, undefined, 5000);
    expect(r.output).toBe('[image image/png omitted]');
    expect(r.shownImages).toBeUndefined();
  });

  it('asks the session whether the model sees images only when a reply has an image', async () => {
    const canSeeImages = vi.fn(async () => true);
    await clientReplying([{ type: 'text', text: 'hi' }]);
    const [def] = mcpToolDefs(client);
    await def.run({}, { ...ctx, cwd: dir, canSeeImages });
    expect(canSeeImages).not.toHaveBeenCalled();
    client.stop();
    server.closeAllConnections();
    server.close();
    await clientReplying([part(PNG)]);
    const r = (await mcpToolDefs(client)[0].run({}, { ...ctx, cwd: dir, canSeeImages })) as ToolResult;
    expect(canSeeImages).toHaveBeenCalledTimes(1);
    expect(r.images).toEqual([PNG.toString('base64')]);
  });
});

describe('MCP stdio: stopping a server started through a wrapper', () => {
  let dir: string | undefined;
  let helperPid: number | undefined;
  const alive = (pid: number) => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };

  afterEach(() => {
    // A failing run must not leak the helper process.
    if (helperPid && alive(helperPid)) process.kill(helperPid, 'SIGKILL');
    helperPid = undefined;
    if (dir) rmSync(dir, { recursive: true, force: true });
    dir = undefined;
  });

  it('stops the server and the helper it started, not just the wrapper', async () => {
    dir = mkdtempSync(join(tmpdir(), 'quail-mcp-wrapper-'));
    const pidFile = join(dir, 'helper.pid');
    // Like npx or a shell script: starts the real server as its own child and waits for it.
    const wrapper = join(dir, 'wrapper.mjs');
    const server = join(__dirname, 'fixtures', 'fake-mcp.mjs');
    writeFileSync(
      wrapper,
      [
        "import { spawn } from 'node:child_process';",
        "import { writeFileSync } from 'node:fs';",
        "const helper = spawn('sleep', ['300'], { stdio: 'ignore' });",
        'writeFileSync(process.env.HELPER_PID_FILE, String(helper.pid));',
        `spawn(process.execPath, [${JSON.stringify(server)}], { stdio: 'inherit' });`,
      ].join('\n'),
    );
    const c = new McpClient('wrapped', {
      command: process.execPath,
      args: [wrapper],
      env: { HELPER_PID_FILE: pidFile },
    });
    await c.start(5000);
    helperPid = Number(readFileSync(pidFile, 'utf8'));
    expect(alive(helperPid)).toBe(true);
    c.stop();
    await new Promise((r) => setTimeout(r, 1500));
    expect(alive(helperPid)).toBe(false);
  });
});

describe('MCP over HTTP: a server that forgets the session', () => {
  /**
   * A JSON-RPC server that issues session ids (s1, s2, …) on each initialize and answers 404 to any request whose
   * Mcp-Session-Id isn't the current one. Setting `session` to undefined forgets it; `down` makes everything 404.
   */
  async function sessionServer() {
    const state = { session: 's1' as string | undefined, inits: 0, down: false };
    const server = createServer(async (req, res) => {
      if (req.method === 'DELETE') return res.writeHead(204).end();
      let body = '';
      for await (const c of req) body += c;
      const msg = JSON.parse(body);
      if (msg.method === 'initialize') {
        state.inits++;
        if (state.down) return res.writeHead(404).end('Session not found');
        state.session = `s${state.inits}`;
        return res
          .writeHead(200, { 'content-type': 'application/json', 'mcp-session-id': state.session })
          .end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { serverInfo: { name: 'restarts' } } }));
      }
      if (state.down || req.headers['mcp-session-id'] !== state.session)
        return res.writeHead(404).end('Session not found');
      if (msg.id === undefined) return res.writeHead(202).end();
      const result =
        msg.method === 'tools/list' ? { tools: [{ name: 'ping' }] } : { content: [{ type: 'text', text: 'pong' }] };
      res
        .writeHead(200, { 'content-type': 'application/json' })
        .end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result }));
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`;
    return { server, url, state };
  }

  it('starts a new session and retries the call when the server forgets the old one', async () => {
    const { server, url, state } = await sessionServer();
    const c = new McpClient('restarts', { url });
    await c.start(5000);
    state.session = undefined;
    const r = await c.callTool('ping', {}, undefined, 5000);
    expect(r).toMatchObject({ output: 'pong', isError: false });
    expect(state.inits).toBe(2);
    expect(c.alive).toBe(true);
    c.stop();
    server.closeAllConnections();
    server.close();
  });

  it('marks the server not alive, and names it, when the server stays down', async () => {
    const { server, url, state } = await sessionServer();
    const c = new McpClient('down', { url });
    await c.start(5000);
    state.down = true;
    await expect(c.callTool('ping', {}, undefined, 5000)).rejects.toThrow(/MCP server "down": HTTP 404/);
    expect(c.alive).toBe(false);
    expect(state.inits).toBe(2);
    c.stop();
    server.closeAllConnections();
    server.close();
  });
});

describe('MCP tool names do not clash', () => {
  /** A stand-in for a started server: only the fields the collector and the tool adapter read. */
  const server = (name: string, tools: string[]) =>
    ({
      name,
      alive: true,
      tools: tools.map((t) => ({ name: t })),
      callTool: async (tool: string) => ({ output: `ran ${tool}`, isError: false }),
    }) as never;
  const noTrust = () => false;

  it('does not let a server replace a built-in tool', () => {
    const builtins = new Set(['web_search', 'fetch_url']);
    const { defs, warnings } = collectMcpTools([server('web', ['search'])], noTrust, builtins);
    const names = [...builtins, ...defs.map((d) => d.name)];
    expect(names.filter((n) => n === 'web_search')).toHaveLength(1);
    expect(defs.map((d) => d.name)).toEqual([]);
    expect(warnings).toEqual([
      'MCP server "web": skipped its tool "search" because the name web_search is taken; rename the server in [mcp.servers.web] to use it.',
    ]);
  });

  it('keeps the first of two tools that map to one name on a server', async () => {
    const { defs, warnings } = collectMcpTools([server('fs', ['get.file', 'get_file'])], noTrust, new Set());
    expect(defs.map((d) => d.name)).toEqual(['fs_get_file']);
    expect(await defs[0].run({}, ctx as never)).toMatchObject({ output: 'ran get.file' });
    expect(warnings).toEqual([
      'MCP server "fs": skipped its tool "get_file" because it has the same name as its tool "get.file".',
    ]);
  });

  it('keeps the first server when two servers map to one name', () => {
    const { defs, warnings } = collectMcpTools([server('a.b', ['c']), server('a', ['b_c'])], noTrust, new Set());
    expect(defs.map((d) => d.name)).toEqual(['a_b_c']);
    expect(warnings).toEqual([
      'MCP server "a": skipped its tool "b_c" because the name a_b_c is taken; rename the server in [mcp.servers.a] to use it.',
    ]);
  });

  it('does not let a server take the names of the meta tools tool_search and call_tool', () => {
    // `tool` + `search` is tool_search; `call` + `tool` is call_tool.
    const { defs, warnings } = collectMcpTools(
      [server('tool', ['search', 'read']), server('call', ['tool'])],
      noTrust,
      new Set(['edit_file']),
    );
    expect(defs.map((d) => d.name)).toEqual(['tool_read']);
    expect(warnings).toEqual([
      'MCP server "tool": skipped its tool "search" because the name tool_search is taken; rename the server in [mcp.servers.tool] to use it.',
      'MCP server "call": skipped its tool "tool" because the name call_tool is taken; rename the server in [mcp.servers.call] to use it.',
    ]);
  });

  it('names a tool it skipped on one line, what can’t be seen in the name written out', () => {
    const { warnings } = collectMcpTools([server('fs', ['a_b', 'a\nb', 'a\u202eb'])], noTrust, new Set());
    expect(warnings).toHaveLength(2);
    expect(warnings[0]).toContain('skipped its tool "a\\nb" because');
    expect(warnings[1]).toContain('skipped its tool "a\\u202eb" because');
  });

  it('registers every tool and warns about nothing when no names clash', () => {
    const { defs, warnings } = collectMcpTools(
      [server('web', ['search']), server('fs', ['read'])],
      noTrust,
      new Set(['edit_file']),
    );
    expect(defs.map((d) => d.name)).toEqual(['web_search', 'fs_read']);
    expect(warnings).toEqual([]);
  });
});

describe('MCP input schemas', () => {
  const itemList = {
    type: 'object',
    properties: { items: { type: 'array', items: { $ref: '#/definitions/Item' } } },
    required: ['items'],
    definitions: { Item: { type: 'object', properties: { name: { type: 'string' } }, required: ['name'] } },
  };
  const client = (inputSchema: unknown) => ({ name: 'srv', alive: true, tools: [{ name: 't', inputSchema }] }) as never;

  it('keeps the parameters of a draft-07 schema that uses definitions', () => {
    const [def] = mcpToolDefs(client(itemList));
    const params = toOllamaTool(def).function.parameters as { properties: Record<string, unknown> };
    expect(Object.keys(params.properties)).toEqual(['items']);
  });

  it('keeps the parameters of a schema that uses $defs', () => {
    const withDefs = {
      type: 'object',
      properties: { items: { type: 'array', items: { $ref: '#/$defs/Item' } } },
      required: ['items'],
      $defs: itemList.definitions,
    };
    const [def] = mcpToolDefs(client(withDefs));
    const params = toOllamaTool(def).function.parameters as { properties: Record<string, unknown> };
    expect(Object.keys(params.properties)).toEqual(['items']);
  });

  it('warns when a schema with parameters converts to none', () => {
    const broken = { type: 'object', properties: { x: { $ref: '#/definitions/Missing' } } };
    const { defs, warnings } = collectMcpTools([client(broken)], () => false, new Set());
    expect(defs.map((d) => d.name)).toEqual(['srv_t']);
    expect(warnings).toEqual(["srv_t: its parameters couldn't be read; the model will see none"]);
  });

  it('does not warn about a schema that has no parameters to begin with', () => {
    const { warnings } = collectMcpTools([client({ type: 'object', properties: {} })], () => false, new Set());
    expect(warnings).toEqual([]);
  });
});

describe('MCP startup_timeout', () => {
  // A server whose initialize reply comes 1.5 s late, like one that downloads its package on first run.
  const slow = {
    command: process.execPath,
    args: [join(__dirname, 'fixtures', 'fake-mcp.mjs')],
    env: { FAKE_MCP_INIT_DELAY_MS: '1500' },
  };
  afterEach(() => stopMcp());

  it('gives a server its own startup_timeout, longer than the default start-up wait', async () => {
    const config = {
      ...structuredClone(DEFAULTS),
      mcp: { servers: { slowstart: { ...slow, startup_timeout: 3 } } },
    };
    const r = await startMcp(config, 500);
    expect(r.failed).toEqual([]);
    expect(r.started).toEqual(['slowstart']);
  });

  it('names startup_timeout in the error when a server misses the default wait', async () => {
    const config = { ...structuredClone(DEFAULTS), mcp: { servers: { slowstart: slow } } };
    const r = await startMcp(config, 500);
    expect(r.started).toEqual([]);
    expect(r.failed).toHaveLength(1);
    expect(r.failed[0].error).toContain('startup_timeout');
    expect(r.failed[0].error).toContain('[mcp.servers.slowstart]');
  });
});
