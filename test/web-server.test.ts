import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { request as httpRequest, type Server } from 'node:http';
import { type AddressInfo, connect as tcpConnect } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import WebSocket from 'ws';
import { type Config, DEFAULTS } from '../src/config';
import { SessionHub } from '../src/engine/hub';
import { MAX_FRAME_BYTES, PROTOCOL } from '../src/engine/protocol';
import * as store from '../src/store/db';
import { issueDeviceToken, revokeDevice, startSession } from '../src/web/passkeys';
import { startWebServer } from '../src/web/server';
import { TileSource } from '../src/web/tiles';
import { FakeOllama } from './fake-ollama';

const ORIGIN = 'https://quail.example';
const fake = new FakeOllama();
let server: Server;
let hub: SessionHub;
let port = 0;
let root = '';
let staticDir = '';
/** The tile server stand-in: every tile request in these tests reaches it, never the real one. */
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from('street')]);
let tileAsks: string[] = [];
let tileReply: () => Response = () => new Response(PNG, { headers: { 'Content-Type': 'image/png' } });
const fakeTileFetch = (async (url: string | URL | Request) => {
  tileAsks.push(String(url));
  return tileReply();
}) as typeof fetch;

beforeAll(async () => {
  await fake.start();
});
afterAll(() => fake.close());

function testConfig(): Config {
  const models = Object.fromEntries(Object.keys(DEFAULTS.models).map((k) => [k, 'small'])) as Config['models'];
  return {
    ...structuredClone(DEFAULTS),
    host: fake.host,
    grounding: 'off',
    checkpoints: false,
    models,
    memory: { capture: 'off', remote: '' },
  };
}

beforeEach(async () => {
  const data = mkdtempSync(join(tmpdir(), 'quail-websrv-'));
  vi.stubEnv('QUAIL_DATA_DIR', data);
  vi.stubEnv('QUAIL_DB', join(data, 't.db'));
  store.closeDb();
  fake.reset();
  root = realpathSync(mkdtempSync(join(tmpdir(), 'quail-websrv-root-')));
  staticDir = join(data, 'static');
  mkdirSync(join(staticDir, 'assets'), { recursive: true });
  writeFileSync(join(staticDir, 'index.html'), '<!doctype html><title>quail</title>');
  writeFileSync(join(staticDir, 'assets', 'app.js'), 'console.log(1)');
  writeFileSync(join(data, 'config.toml'), 'secret = "do not serve"');
  hub = new SessionHub({ config: testConfig(), roots: [root] });
  tileAsks = [];
  tileReply = () => new Response(PNG, { headers: { 'Content-Type': 'image/png' } });
  const tiles = new TileSource({ fetch: fakeTileFetch, dir: () => join(data, 'tiles') });
  server = await startWebServer(testConfig(), { port: 0, origin: ORIGIN, staticDir, hub, tiles });
  port = (server.address() as AddressInfo).port;
});
afterEach(async () => {
  await hub.closeAll();
  await new Promise<void>((ok) => server.close(() => ok()));
});

/** A raw GET with the public Host header, so the path reaches the server exactly as written. */
function get(path: string, headers: Record<string, string> = {}) {
  return new Promise<{ status: number; headers: Record<string, unknown>; body: string }>((resolve, reject) => {
    const req = httpRequest(
      { host: '127.0.0.1', port, path, headers: { host: 'quail.example', ...headers } },
      (res) => {
        let body = '';
        res.on('data', (c) => (body += c));
        res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body }));
      },
    );
    req.on('error', reject);
    req.end();
  });
}

/** A raw request whose body is kept as bytes, for a tile. */
function fetchBytes(path: string, headers: Record<string, string> = {}, method = 'GET') {
  return new Promise<{ status: number; headers: Record<string, unknown>; body: Buffer }>((resolve, reject) => {
    const req = httpRequest(
      { host: '127.0.0.1', port, path, method, headers: { host: 'quail.example', ...headers } },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () =>
          resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks) }),
        );
      },
    );
    req.on('error', reject);
    req.end();
  });
}

function signedInCookie(): string {
  return `__Host-quail=${startSession('laptop', Date.now())}`;
}

/** Opens a socket; resolves with it once open, or rejects with the HTTP status of a refused upgrade. */
function connect(headers: Record<string, string>): Promise<WebSocket> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`, { headers: { host: 'quail.example', ...headers } });
    ws.on('open', () => resolve(ws));
    ws.on('unexpected-response', (_req, res) => reject(new Error(String(res.statusCode))));
    ws.on('error', reject);
  });
}

/** Collects every frame the socket receives. */
function frames(ws: WebSocket): Record<string, unknown>[] {
  const seen: Record<string, unknown>[] = [];
  ws.on('message', (data) => seen.push(JSON.parse(String(data))));
  return seen;
}

async function waitFor<T>(pick: () => T | undefined, what: string): Promise<T> {
  const deadline = Date.now() + 10_000;
  for (;;) {
    const found = pick();
    if (found !== undefined) return found;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 5));
  }
}

const hello = JSON.stringify({
  kind: 'hello',
  protocol: { major: PROTOCOL.major, minor: PROTOCOL.minor },
  client: { name: 'test', version: '1' },
  requires: ['hub'],
});

describe('quail web', () => {
  it('upgrade without a cookie is 401', async () => {
    await expect(connect({ origin: ORIGIN })).rejects.toThrow('401');
    await expect(connect({ origin: ORIGIN, cookie: '__Host-quail=not-a-real-session-id-xx' })).rejects.toThrow('401');
  });

  it('a memory-sync token cannot open the socket: running the engine takes a passkey sign-in', async () => {
    const token = issueDeviceToken('mac');
    const refused = connect({ origin: ORIGIN, authorization: `Bearer ${token}` });
    await expect(refused).rejects.toThrow('401');
    // Should it ever open, close it so the test ends either way.
    refused.then((ws) => ws.close()).catch(() => {});
  });

  it('signing a device out closes its open socket', async () => {
    const ws = await connect({ origin: ORIGIN, cookie: signedInCookie() });
    const closed = new Promise<number>((resolve) => ws.on('close', (code) => resolve(code)));
    ws.send(hello);
    revokeDevice('laptop');
    ws.send(JSON.stringify({ kind: 'request', requestId: 'x', method: 'session.live', params: {} }));
    const code = await Promise.race([closed, new Promise((r) => setTimeout(() => r('still open'), 2000))]);
    if (code === 'still open') ws.close();
    expect(code).toBe(1008);
  });

  it('upgrade from another Origin is 403', async () => {
    await expect(connect({ origin: 'https://evil.example', cookie: signedInCookie() })).rejects.toThrow('403');
    await expect(connect({ cookie: signedInCookie() })).rejects.toThrow('403');
  });

  it('a signed-in socket gets ready after hello and can open a session and run a turn', async () => {
    fake.script = [{ content: 'Hello from the fake.' }];
    const ws = await connect({ origin: ORIGIN, cookie: signedInCookie() });
    const seen = frames(ws);
    ws.send(JSON.stringify({ kind: 'request', requestId: 'early', method: 'session.live', params: {} }));
    await waitFor(() => seen.find((f) => f.requestId === 'early'), 'the early refusal');
    expect(seen[0]).toMatchObject({ ok: false, error: { code: 'invalid' } });
    ws.send(hello);
    const ready = await waitFor(() => seen.find((f) => f.kind === 'ready'), 'ready');
    expect(ready).toMatchObject({
      capabilities: expect.arrayContaining(['hub']),
      limits: { maxFrameBytes: MAX_FRAME_BYTES },
    });
    const cwd = join(root, 'p');
    mkdirSync(cwd);
    ws.send(JSON.stringify({ kind: 'request', requestId: 'o', method: 'session.open', params: { cwd, mode: 'chat' } }));
    const opened = await waitFor(() => seen.find((f) => f.requestId === 'o'), 'the open reply');
    const sessionId = (opened.result as { sessionId: string }).sessionId;
    ws.send(
      JSON.stringify({ kind: 'request', requestId: 't', method: 'turn.submit', params: { sessionId, text: 'hi' } }),
    );
    await waitFor(
      () => seen.find((f) => (f.controller as { kind?: string } | undefined)?.kind === 'turn.ended'),
      'the turn to end',
    );
    expect(
      seen.some(
        (f) =>
          (f.event as { type?: string; message?: { content?: string } } | undefined)?.message?.content ===
          'Hello from the fake.',
      ),
    ).toBe(true);
    ws.close();
  });

  it('an oversized or malformed frame gets an error reply and five close the socket', async () => {
    const ws = await connect({ origin: ORIGIN, cookie: signedInCookie() });
    const seen = frames(ws);
    ws.send(hello);
    await waitFor(() => seen.find((f) => f.kind === 'ready'), 'ready');
    const closed = new Promise<number>((resolve) => ws.on('close', (code) => resolve(code)));
    ws.send('x'.repeat(MAX_FRAME_BYTES + 10));
    await waitFor(() => seen.find((f) => f.kind === 'log' || f.kind === 'reply'), 'an error for the big frame');
    expect(JSON.stringify(seen.at(-1))).toMatch(/bytes/);
    ws.send(JSON.stringify({ kind: 'request', requestId: 'bad', method: 'session.open', params: { cwd: 'relative' } }));
    await waitFor(() => seen.find((f) => f.requestId === 'bad'), 'the invalid reply');
    expect(seen.find((f) => f.requestId === 'bad')).toMatchObject({ ok: false, error: { code: 'invalid' } });
    ws.send('not json');
    ws.send('{"kind":"nope"}');
    // The fourth invalid frame is answered and the socket stays open; only the fifth cuts it off.
    const answered = seen.length;
    await waitFor(() => (seen.length >= answered + 2 ? true : undefined), 'the fourth invalid reply');
    expect(ws.readyState).toBe(WebSocket.OPEN);
    ws.send('[]');
    const code = await Promise.race([closed, new Promise((r) => setTimeout(() => r('still open'), 2000))]);
    if (code === 'still open') ws.close();
    expect(code).toBe(1008);
  });

  it('a browser socket is never the operator: machine settings are refused however the request is made', async () => {
    const ws = await connect({ origin: ORIGIN, cookie: signedInCookie() });
    try {
      const seen = frames(ws);
      ws.send(hello);
      await waitFor(() => seen.find((f) => f.kind === 'ready'), 'ready');
      const set = {
        kind: 'request',
        requestId: 'set',
        method: 'config.set',
        params: { key: 'autoApprove', value: true },
      };
      ws.send(JSON.stringify(set));
      const reply = await waitFor(() => seen.find((f) => f.requestId === 'set'), 'the config.set reply');
      expect(reply).toMatchObject({ ok: false, error: { code: 'untrusted' } });
      ws.send(JSON.stringify({ kind: 'request', requestId: 'fields', method: 'config.fields', params: {} }));
      const fields = await waitFor(() => seen.find((f) => f.requestId === 'fields'), 'the config.fields reply');
      const autoApprove = (fields.result as { fields: { key: string; editable: boolean }[] }).fields.find(
        (f) => f.key === 'autoApprove',
      );
      expect(autoApprove?.editable).toBe(false);
    } finally {
      ws.close();
    }
  });

  it('tells what became of a delete to the browser that asked for it, over its next socket, and to no other', async () => {
    store.saveSession({ id: 's-one', mode: 'chat', model: 'm', title: null, cwd: root }, []);
    /** One request on a socket of its own, as after a dropped connection. */
    const ask = async (cookie: string, requestId: string, method: string, params: unknown) => {
      const ws = await connect({ origin: ORIGIN, cookie });
      try {
        const seen = frames(ws);
        ws.send(hello);
        ws.send(JSON.stringify({ kind: 'request', requestId, method, params }));
        return (await waitFor(() => seen.find((f) => f.requestId === requestId), `the ${method} reply`)).result;
      } finally {
        ws.close();
      }
    };
    const [laptop, phone] = [signedInCookie(), signedInCookie()];
    expect(await ask(laptop, 'page-1', 'sessions.delete', { sessionIds: ['s-one'] })).toEqual({ deleted: 1 });
    expect(await ask(phone, 'q-1', 'request.outcome', { asked: 'page-1' })).toEqual({ reply: null });
    expect(await ask(laptop, 'q-2', 'request.outcome', { asked: 'page-1' })).toEqual({
      reply: { ok: true, result: { deleted: 1 } },
    });
  });

  it('a binary frame counts as invalid, so five of them close the socket', async () => {
    const ws = await connect({ origin: ORIGIN, cookie: signedInCookie() });
    try {
      const seen = frames(ws);
      ws.send(hello);
      await waitFor(() => seen.find((f) => f.kind === 'ready'), 'ready');
      const closed = new Promise<number>((resolve) => ws.on('close', (code) => resolve(code)));
      // A binary hello is refused, not read as a second hello.
      ws.send(Buffer.from(hello), { binary: true });
      const warning = await waitFor(() => seen.find((f) => f.kind === 'log'), 'the warning for the binary frame');
      expect(warning).toMatchObject({ level: 'warn', text: expect.stringMatching(/not binary/) });
      for (let i = 0; i < 4; i++) ws.send(Buffer.from([1, 2, 3]), { binary: true });
      const code = await Promise.race([closed, new Promise((r) => setTimeout(() => r('still open'), 2000))]);
      expect(code).toBe(1008);
    } finally {
      ws.close();
    }
  });

  it('static files never serve a path outside staticDir', async () => {
    expect((await get('/assets/app.js')).body).toBe('console.log(1)');
    expect((await get('/sessions/abc')).body).toMatch(/<title>quail/);
    for (const path of [
      '/../config.toml',
      '/%2e%2e/config.toml',
      '/assets/..%2f..%2fconfig.toml',
      '/%2e%2e%2fconfig.toml',
      '/..%5cconfig.toml',
      '/assets/%00',
    ]) {
      const res = await get(path);
      expect(res.body, path).not.toMatch(/do not serve/);
      expect([400, 404], path).toContain(res.status);
    }
  });

  it('every response has the CSP header', async () => {
    const csp =
      "default-src 'self'; connect-src 'self'; img-src 'self' data: blob:; style-src 'self'; worker-src 'self'; frame-ancestors 'none'; base-uri 'none'";
    for (const res of [
      await get('/'),
      await get('/healthz'),
      await get('/missing.js'),
      await get('/', { host: 'evil.example' }),
    ]) {
      expect(res.headers['content-security-policy']).toBe(csp);
      expect(res.headers['x-content-type-options']).toBe('nosniff');
      expect(res.headers['referrer-policy']).toBe('no-referrer');
      expect(res.headers['strict-transport-security']).toMatch(/max-age=\d+/);
    }
  });

  it('serves the memory sync routes to a signed-in device only', async () => {
    expect((await get('/api/memory/events?after=0')).status).toBe(401);
    const signedIn = await get('/api/memory/events?after=0', { cookie: signedInCookie() });
    expect(signedIn.status).toBe(200);
    expect(JSON.parse(signedIn.body)).toEqual({ events: [], next: 0 });
  });

  it('counts the iPhone app redeeming its code against the sign-in limit', async () => {
    const redeem = () => fetchBytes('/api/app/redeem', {}, 'POST');
    for (let i = 0; i < 10; i++) expect((await redeem()).status).toBe(401);
    expect((await redeem()).status).toBe(429);
  });

  it('refuses a request for another Host name', async () => {
    expect((await get('/', { host: 'evil.example' })).status).toBe(403);
    expect((await get('/health', { host: 'evil.example' })).status).toBe(403);
  });

  it('serves the Health page to a browser that opens or refreshes /health', async () => {
    const res = await get('/health', { accept: 'text/html,application/xhtml+xml,*/*;q=0.8' });
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toMatch(/^text\/html/);
    expect(res.body).toMatch(/<title>quail/);
  });

  it('answers the health check fly.toml configures, on the machine address and with no Accept', async () => {
    const check = /\[\[http_service\.checks\]\][^[]*?path\s*=\s*"([^"]+)"/.exec(
      readFileSync(join(__dirname, '..', 'fly.toml'), 'utf8'),
    );
    expect(check?.[1]).toBeDefined();
    const res = await get(check?.[1] ?? '', { host: '10.0.0.5:8080' });
    expect(res.status).toBe(200);
    expect(JSON.parse(res.body)).toEqual({ ok: true });
  });
});

describe('a request that fails ends only itself', () => {
  /** What would have stopped a real `quail web`: Node exits on either unless something handles it. */
  let fatal: unknown[] = [];
  const record = (e: unknown) => fatal.push(e);
  beforeEach(() => {
    fatal = [];
    process.on('unhandledRejection', record);
    process.on('uncaughtException', record);
  });
  afterEach(() => {
    process.off('unhandledRejection', record);
    process.off('uncaughtException', record);
  });

  const settle = () => new Promise((r) => setTimeout(r, 100));

  /** The head of a POST that promises 100 bytes of body; the test decides how many of them arrive. */
  function postHead(path: string, headers: Record<string, string>): string {
    const lines = Object.entries({ Host: 'quail.example', ...headers, 'Content-Length': '100' });
    return `POST ${path} HTTP/1.1\r\n${lines.map(([k, v]) => `${k}: ${v}\r\n`).join('')}\r\n`;
  }

  /** Makes every database read and write throw, as a full or damaged volume would. */
  function breakDatabase() {
    vi.stubEnv('QUAIL_DB', root);
    store.closeDb();
  }

  it.each([
    ['/auth/login/options', (): Record<string, string> => ({ Origin: ORIGIN })],
    ['/api/device/start', (): Record<string, string> => ({})],
    ['/api/device/poll', (): Record<string, string> => ({})],
    ['/api/memory/events', (): Record<string, string> => ({ Origin: ORIGIN, Cookie: signedInCookie() })],
  ])('a body cut off part way through %s leaves the server running', async (path, headers) => {
    const socket = tcpConnect(port, '127.0.0.1');
    await new Promise<void>((ok) => socket.on('connect', () => ok()));
    socket.write(`${postHead(path, headers())}{`);
    await settle();
    socket.destroy();
    await settle();
    expect(fatal).toEqual([]);
    expect((await get('/healthz')).status).toBe(200);
  });

  it.each(['/api/memory/events', '/api/memory/episodes', '/api/device/approve'])(
    'refuses a POST to %s from nobody without waiting for its body',
    async (path) => {
      const socket = tcpConnect(port, '127.0.0.1');
      await new Promise<void>((ok) => socket.on('connect', () => ok()));
      let reply = '';
      socket.on('data', (c) => (reply += c));
      socket.write(postHead(path, {}));
      await waitFor(() => (reply ? true : undefined), 'a reply before the body');
      expect(reply).toMatch(/^HTTP\/1\.1 401 /);
      socket.destroy();
    },
  );

  it.each(['/api/device/start', '/api/device/poll'])(
    'stops reading a body sent to %s, which needs no sign-in, after a kilobyte',
    async (path) => {
      const socket = tcpConnect(port, '127.0.0.1');
      await new Promise<void>((ok) => socket.on('connect', () => ok()));
      let reply = '';
      let closed = false;
      socket.on('data', (c) => (reply += c));
      socket.on('error', () => {});
      socket.on('close', () => (closed = true));
      // Far more than the two routes need, and still short of what the head promises: the server must not wait.
      socket.write(`${postHead(path, {}).replace('Content-Length: 100', 'Content-Length: 100000')}${'x'.repeat(2000)}`);
      await waitFor(() => (reply || closed ? true : undefined), 'the server to give up on the body');
      expect(reply === '' || reply.startsWith('HTTP/1.1 400 ')).toBe(true);
      socket.destroy();
      expect((await get('/healthz')).status).toBe(200);
    },
  );

  it('closes a refused upgrade, even when the client keeps its end open', async () => {
    const socket = tcpConnect({ port, host: '127.0.0.1', allowHalfOpen: true });
    await new Promise<void>((ok) => socket.on('connect', () => ok()));
    let reply = '';
    socket.on('data', (c) => (reply += c));
    socket.on('error', () => {});
    const head = 'GET /ws HTTP/1.1\r\nHost: quail.example\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n';
    socket.write(head);
    await waitFor(() => (reply ? true : undefined), 'the refusal');
    await settle();
    const open = await new Promise<number>((ok) => server.getConnections((_e, n) => ok(n)));
    socket.destroy();
    expect(reply).toMatch(/^HTTP\/1\.1 403 /);
    expect(open).toBe(0);
  });

  it('keeps serving after the listening server reports an error', async () => {
    const failed = () => server.emit('error', new Error('accept EMFILE'));
    // Twice: the listener that reports a failed start must not be the only one, and it runs once.
    expect(failed).not.toThrow();
    expect(failed).not.toThrow();
    expect((await get('/healthz')).status).toBe(200);
  });

  it.each(['/auth/devices', '/api/memory/events', '/tiles/3/1/1.png'])(
    'answers 500 when handling %s throws, and keeps serving',
    async (path) => {
      const cookie = signedInCookie();
      breakDatabase();
      expect((await get(path, { cookie })).status).toBe(500);
      expect(fatal).toEqual([]);
      expect((await get('/healthz')).status).toBe(200);
    },
  );

  it('refuses an upgrade whose sign-in cannot be checked, and keeps serving', async () => {
    const cookie = signedInCookie();
    breakDatabase();
    await expect(connect({ origin: ORIGIN, cookie })).rejects.toThrow('401');
    expect(fatal).toEqual([]);
    expect((await get('/healthz')).status).toBe(200);
  });

  it('closes an open socket whose sign-in can no longer be checked, and keeps serving', async () => {
    const ws = await connect({ origin: ORIGIN, cookie: signedInCookie() });
    const closed = new Promise<number>((resolve) => ws.on('close', (code) => resolve(code)));
    ws.send(hello);
    breakDatabase();
    ws.send(JSON.stringify({ kind: 'request', requestId: 'x', method: 'session.live', params: {} }));
    expect(await closed).toBe(1008);
    expect(fatal).toEqual([]);
  });

  it('cuts off a file it cannot read, and keeps serving', async () => {
    chmodSync(join(staticDir, 'assets', 'app.js'), 0o000);
    await expect(get('/assets/app.js')).rejects.toThrow();
    await settle();
    expect(fatal).toEqual([]);
    expect((await get('/healthz')).status).toBe(200);
  });
});

describe('the street map tiles', () => {
  it('refuses a tile to a browser that is not signed in, and asks the tile server nothing', async () => {
    const res = await fetchBytes('/tiles/15/5241/11720.png');
    expect(res.status).toBe(401);
    const forged = await fetchBytes('/tiles/15/5241/11720.png', { cookie: '__Host-quail=not-a-real-session-id-xx' });
    expect(forged.status).toBe(401);
    expect(tileAsks).toEqual([]);
  });

  it('answers 404 for coordinates that are not a tile, and asks the tile server nothing', async () => {
    const cookie = signedInCookie();
    for (const path of ['/tiles/1/2/0.png', '/tiles/20/0/0.png', '/tiles/01/0/0.png', '/tiles/1/0/0.png/x']) {
      expect((await fetchBytes(path, { cookie })).status, path).toBe(404);
    }
    expect(tileAsks).toEqual([]);
  });

  it('serves a tile to a signed-in browser as a PNG it may keep privately, then serves it again from disk', async () => {
    const cookie = signedInCookie();
    const first = await fetchBytes('/tiles/15/5241/11720.png', { cookie });
    expect(first.status).toBe(200);
    expect(first.body.equals(PNG)).toBe(true);
    expect(first.headers['content-type']).toBe('image/png');
    expect(first.headers['cache-control']).toMatch(/^private, max-age=\d{6,}$/);
    expect(first.headers['content-security-policy']).toContain("img-src 'self' data: blob:");
    expect(first.headers['x-content-type-options']).toBe('nosniff');
    expect(tileAsks).toEqual(['https://tile.openstreetmap.org/15/5241/11720.png']);
    const second = await fetchBytes('/tiles/15/5241/11720.png', { cookie });
    expect(second.body.equals(PNG)).toBe(true);
    expect(tileAsks).toHaveLength(1);
    const head = await fetchBytes('/tiles/15/5241/11720.png', { cookie }, 'HEAD');
    expect(head.status).toBe(200);
    expect(head.body.length).toBe(0);
  });

  it('answers 502 with no tile when the tile server fails', async () => {
    tileReply = () => new Response('busy', { status: 503 });
    const res = await fetchBytes('/tiles/3/1/1.png', { cookie: signedInCookie() });
    expect(res.status).toBe(502);
    expect(res.headers['content-type']).not.toBe('image/png');
  });

  it('takes only GET and HEAD', async () => {
    const res = await fetchBytes('/tiles/3/1/1.png', { cookie: signedInCookie() }, 'POST');
    expect(res.status).toBe(405);
  });
});

describe('quail web options', () => {
  it('takes the port and origin from flags, else from [web], and refuses a bad port', async () => {
    const { webServeOptions } = await import('../src/cli/web');
    const config = testConfig();
    config.web.origin = 'https://quail.example';
    expect(webServeOptions(config, {})).toEqual({ origin: 'https://quail.example', port: 4318, host: '127.0.0.1' });
    expect(webServeOptions(config, { port: '9000', host: '0.0.0.0', origin: 'https://other.example' })).toEqual({
      origin: 'https://other.example',
      port: 9000,
      host: '0.0.0.0',
    });
    // An empty one too: read as a number it is 0, which listens on a random port.
    for (const port of ['eighty', '', '65536', '80.5'])
      expect(webServeOptions(config, { port }), port).toMatch(/Not a port: .*0 to 65535/);
    config.web.origin = '';
    expect(webServeOptions(config, {})).toMatch(/web\.origin/);
  });
});

describe('startWebServer', () => {
  it('says the client is missing instead of throwing when staticDir does not exist', async () => {
    await expect(
      startWebServer(testConfig(), { port: 0, origin: ORIGIN, staticDir: join(root, 'nope'), hub }),
    ).rejects.toThrow(/npm run build/);
  });
});
