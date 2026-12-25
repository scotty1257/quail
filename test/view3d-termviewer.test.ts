import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { request as httpRequest, type Server } from 'node:http';
import { connect, createServer, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import WebSocket from 'ws';
import type { Session } from '../src/agent/session';
import { type Config, DEFAULTS } from '../src/config';
import { MAX_INVALID_FRAMES } from '../src/engine/channel';
import { PROTOCOL } from '../src/engine/protocol';
import type { Frame } from '../src/engine/protocol/frames';
import { NO_ANSWER } from '../src/engine/viewerlink';
import { type CommandHost, runCommand } from '../src/interaction/slash';
import type { Viewer3d } from '../src/model3d/viewer';
import { decodePart } from '../src/model3d/wire';
import { NO_VIEWER, VIEW3D_TOOL } from '../src/tools/view3d';
import { startTermViewer, TERMINAL_VIEWER_SESSION, TermViewer, type TermViewerOptions } from '../src/web/termviewer';
import { VIEWER_FONT_PATHS, ViewerServer } from '../src/web/viewerserver';
import { FakeOllama } from './fake-ollama';
import { SNAPSHOT_PNG } from './fake-viewer';

type ReplyFrame = Extract<Frame, { kind: 'reply' }>;
type EventFrame = Extract<Frame, { kind: 'event' }>;

const fake = new FakeOllama();
const temp = (prefix: string) => realpathSync(mkdtempSync(join(tmpdir(), prefix)));
const cube = join(__dirname, 'fixtures', 'model3d', 'cube.stl');
const plate = join(__dirname, 'fixtures', 'model3d', 'plate-hole.stl');
let project = '';
let staticDir = '';
const cleanups: (() => void)[] = [];

beforeAll(() => fake.start());
afterAll(() => fake.close());
beforeEach(() => {
  fake.reset();
  vi.stubEnv('QUAIL_CONFIG_DIR', temp('quail-tv-config-'));
  const data = temp('quail-tv-data-');
  vi.stubEnv('QUAIL_DATA_DIR', data);
  vi.stubEnv('QUAIL_DB', join(data, 't.db'));
  project = temp('quail-tv-proj-');
  copyFileSync(cube, join(project, 'cube.stl'));
  copyFileSync(plate, join(project, 'plate.stl'));
  staticDir = temp('quail-tv-static-');
  for (const [name, text] of Object.entries({
    'viewer.html': '<!doctype html><title>viewer</title>',
    'viewer.js': 'console.log("viewer")',
    'viewer.js.map': '{}',
    'viewer.css': 'body{}',
    'layer-rules.css': '@position-try --x {}',
    // A font file left at the root by an older build, and the fonts folder's licence and a face viewer.css doesn't
    // name: none is the page's, so none is served without the cookie.
    'figtree-latin-400-normal-PORFSHKN.woff2': 'font',
    'fonts/OFL-literata.txt': 'licence',
    'fonts/other-face.woff2': 'font',
    ...Object.fromEntries([...VIEWER_FONT_PATHS].map((path) => [path.slice(1), 'font'])),
    'app.js': 'console.log("the whole app")',
    'index.html': '<!doctype html><title>app</title>',
  })) {
    mkdirSync(dirname(join(staticDir, name)), { recursive: true });
    writeFileSync(join(staticDir, name), text);
  }
});
afterEach(() => {
  for (const c of cleanups.splice(0)) c();
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

function config(deny: string[] = []): Config {
  return {
    ...structuredClone(DEFAULTS),
    host: fake.host,
    grounding: 'off',
    checkpoints: false,
    escalateAfter: 0,
    memory: { capture: 'off', remote: '' },
    permissions: { ...DEFAULTS.permissions, deny },
    checks: { ...DEFAULTS.checks, auto: 'off', lspDiagnostics: false },
    models: { ...DEFAULTS.models, code: 'small', chat: 'small', ask: 'small', fast: 'small', agent: 'small' },
  };
}

async function session(deny: string[] = []): Promise<Session> {
  const { createSession } = await import('../src/modes');
  return createSession({ config: config(deny), mode: 'chat', cwd: project, model: 'small' });
}

/** A session with the cube open, and the terminal's viewer serving it; nothing is opened in a browser. */
async function served(o: { deny?: string[]; path?: string } = {}) {
  const s = await session(o.deny);
  const viewer = s.viewer3d as Viewer3d;
  await viewer.open(o.path ?? join(project, 'cube.stl'));
  const started = await startTermViewer(
    { viewer3d: viewer },
    { session: () => s, staticDir, open: noBrowser, notify: () => {} },
  );
  cleanups.push(() => started.close());
  const url = new URL(started.url);
  return { s, viewer, url: started.url, port: Number(url.port), token: url.hash.slice(1), close: started.close };
}

/** An HTTP request with exactly these headers (fetch can't set Host), answered as status, headers and body text. */
function raw(
  port: number,
  o: { method?: string; path: string; headers?: Record<string, string> | string[]; body?: string },
): Promise<{ status: number; headers: Record<string, string | string[] | undefined>; body: string }> {
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      { host: '127.0.0.1', port, method: o.method ?? 'GET', path: o.path, headers: o.headers, setHost: false },
      (res) => {
        let body = '';
        res.on('data', (c) => {
          body += c;
        });
        res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body }));
      },
    );
    req.on('error', reject);
    req.end(o.body);
  });
}

/** Every TermViewer here gets an opener: no test may open a real browser. */
const noBrowser = async () => true;

const hostOf = (port: number) => `127.0.0.1:${port}`;
const originOf = (port: number) => `http://127.0.0.1:${port}`;

/** Trades the URL's token for the session cookie, as the page does; the cookie, or undefined when refused. */
async function trade(port: number, token: string, origin = originOf(port)) {
  const res = await raw(port, {
    method: 'POST',
    path: '/viewer/session',
    headers: { host: hostOf(port), origin, 'content-type': 'text/plain' },
    body: token,
  });
  const set = res.headers['set-cookie']?.[0];
  return { status: res.status, cookie: set?.split(';')[0], setCookie: set };
}

/** The status a WebSocket upgrade gets: 101 when it opens. */
function upgradeStatus(port: number, headers: Record<string, string>): Promise<number> {
  return new Promise((resolve) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/viewer/ws`, { headers });
    ws.on('open', () => {
      ws.close();
      resolve(101);
    });
    ws.on('unexpected-response', (_req, res) => resolve(res.statusCode ?? 0));
    ws.on('error', () => resolve(0));
  });
}

/** A connection that has just asked for the page's socket from another site; it keeps its own end open when refused. */
async function refusedUpgrade(port: number): Promise<Socket> {
  const socket = connect({ port, host: '127.0.0.1', allowHalfOpen: true });
  cleanups.push(() => socket.destroy());
  socket.on('error', () => {});
  await new Promise<void>((ok) => socket.on('connect', () => ok()));
  const lines = ['GET /viewer/ws HTTP/1.1', `Host: ${hostOf(port)}`, 'Origin: https://evil.example'];
  socket.write([...lines, 'Connection: Upgrade', 'Upgrade: websocket', '\r\n'].join('\r\n'));
  return socket;
}

/** A viewer page as the browser runs it: one socket, hello first, requests matched to replies, binary recorded. */
class FakePage {
  readonly frames: Frame[] = [];
  readonly binaries: Uint8Array[] = [];
  private next = 0;
  private constructor(readonly ws: WebSocket) {
    ws.on('message', (data, isBinary) => {
      if (isBinary) this.binaries.push(new Uint8Array(data as Buffer));
      else this.frames.push(JSON.parse(String(data)) as Frame);
    });
  }

  /** Connects; says hello at once unless `hello` is false (then call hello()). */
  static open(port: number, cookie: string, o: { hello?: boolean } = {}): Promise<FakePage> {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(`ws://127.0.0.1:${port}/viewer/ws`, { headers: { origin: originOf(port), cookie } });
      const page = new FakePage(ws);
      ws.on('open', () => {
        if (o.hello !== false) page.hello();
        cleanups.push(() => ws.terminate());
        resolve(page);
      });
      ws.on('unexpected-response', (_req, res) => reject(new Error(String(res.statusCode))));
      ws.on('error', reject);
    });
  }

  hello(): void {
    this.ws.send(
      JSON.stringify({
        kind: 'hello',
        protocol: { major: PROTOCOL.major, minor: PROTOCOL.minor },
        client: { name: 'test page', version: '1' },
        requires: ['viewer3d'],
      }),
    );
  }

  events(): EventFrame[] {
    return this.frames.filter((f): f is EventFrame => f.kind === 'event');
  }

  scenes() {
    return this.events().flatMap((e) => (e.controller?.kind === 'viewer.scene' ? [e.controller] : []));
  }

  async request(method: string, params: Record<string, unknown>): Promise<ReplyFrame> {
    this.next += 1;
    const requestId = `p${this.next}`;
    this.ws.send(JSON.stringify({ kind: 'request', requestId, method, params }));
    return waitFor(
      () => this.frames.find((f): f is ReplyFrame => f.kind === 'reply' && f.requestId === requestId),
      `the reply to ${method}`,
    );
  }

  closed(): Promise<number> {
    return new Promise((resolve) => {
      if (this.ws.readyState === this.ws.CLOSED) return resolve(0);
      this.ws.on('close', (code) => resolve(code));
    });
  }
}

/** A page that has traded the URL's token and connected. */
async function page(port: number, token: string): Promise<{ page: FakePage; cookie: string }> {
  const { cookie } = await trade(port, token);
  if (!cookie) throw new Error('the trade was refused');
  return { page: await FakePage.open(port, cookie), cookie };
}

async function waitFor<T>(pick: () => T | undefined | false, what: string): Promise<T> {
  const deadline = Date.now() + 5_000;
  for (;;) {
    const found = pick();
    if (found !== undefined && found !== false) return found;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 5));
  }
}

/** Whether something can listen on this loopback port now. */
function portFree(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const probe = createServer();
    probe.once('error', () => resolve(false));
    probe.listen(port, '127.0.0.1', () => probe.close(() => resolve(true)));
  });
}

describe('the terminal viewer server', () => {
  it('listens on 127.0.0.1 and hands out a URL whose 32-byte token rides in the fragment', async () => {
    const { url, token } = await served();
    expect(url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/viewer\.html#[A-Za-z0-9_-]{43}$/);
    expect(Buffer.from(token, 'base64url')).toHaveLength(32);
  });

  it('serves the page shell, its script, its styles and their fonts without the cookie, with the security headers', async () => {
    const { port } = await served();
    expect(VIEWER_FONT_PATHS.size).toBeGreaterThan(0);
    for (const path of ['/viewer.html', '/viewer.js', '/viewer.css', '/layer-rules.css', ...VIEWER_FONT_PATHS]) {
      const res = await raw(port, { path, headers: { host: hostOf(port) } });
      expect(res.status, path).toBe(200);
      expect(res.headers['content-security-policy'], path).toContain("default-src 'self'");
      expect(res.headers['x-content-type-options'], path).toBe('nosniff');
    }
  });

  it('refuses everything else without the cookie: 403 and no detail', async () => {
    const { port } = await served();
    for (const path of [
      '/viewer/alive',
      '/viewer.js.map',
      '/app.js',
      '/index.html',
      '/',
      '/sessions/x',
      '/../x',
      // Only the fonts viewer.css names, at exactly the paths it names them: matched before any path is resolved.
      '/figtree-latin-400-normal-PORFSHKN.woff2',
      '/literata-latin-wght-normal.woff2',
      '/fonts/',
      '/fonts/OFL-literata.txt',
      '/fonts/other-face.woff2',
      '/fonts/missing.woff2',
      '/fonts//literata-latin-wght-normal.woff2',
      '/fonts/./literata-latin-wght-normal.woff2',
      '/fonts/../viewer.js.map',
      '/fonts/%2e%2e/viewer.js.map',
      '/fonts/literata-latin-wght-normal.woff2/',
      '/FONTS/literata-latin-wght-normal.woff2',
    ]) {
      const res = await raw(port, { path, headers: { host: hostOf(port) } });
      expect(res.status, path).toBe(403);
      expect(res.body, path).toBe('');
    }
    expect(await upgradeStatus(port, { origin: originOf(port) })).toBe(403);
  });

  it('with the cookie, serves the viewer and still nothing of the app', async () => {
    const { port, token } = await served();
    const { cookie } = await trade(port, token);
    const headers = { host: hostOf(port), cookie: cookie as string };
    expect((await raw(port, { path: '/viewer/alive', headers })).status).toBe(204);
    expect((await raw(port, { path: '/viewer.js.map', headers })).status).toBe(200);
    for (const path of ['/app.js', '/index.html', '/', '/ws'])
      expect((await raw(port, { path, headers })).status, path).toBe(403);
  });

  it('refuses a header it cannot read one way: Host or Origin twice, or its cookie twice', async () => {
    const { port, token } = await served();
    const twoHosts = await raw(port, { path: '/viewer.html', headers: ['host', hostOf(port), 'host', hostOf(port)] });
    expect([400, 403]).toContain(twoHosts.status);
    const twoOrigins = await raw(port, {
      method: 'POST',
      path: '/viewer/session',
      headers: ['host', hostOf(port), 'origin', originOf(port), 'origin', originOf(port)],
      body: token,
    });
    expect(twoOrigins.status).toBe(403);
    const { cookie } = await trade(port, token);
    const twice = await raw(port, {
      path: '/viewer/alive',
      headers: { host: hostOf(port), cookie: `${cookie}; ${cookie}` },
    });
    expect(twice.status).toBe(403);
  });

  it('refuses a request whose Host is not 127.0.0.1:<port> exactly (the DNS-rebinding guard)', async () => {
    const { port, token } = await served();
    for (const host of [`localhost:${port}`, 'evil.example', `127.0.0.1:${port + 1}`, '127.0.0.1', ''])
      expect((await raw(port, { path: '/viewer.html', headers: { host } })).status, host).toBe(403);
    const res = await raw(port, {
      method: 'POST',
      path: '/viewer/session',
      headers: { host: `localhost:${port}`, origin: originOf(port) },
      body: token,
    });
    expect(res.status).toBe(403);
    // The refused trade did not use the token up.
    expect((await trade(port, token)).status).toBe(204);
  });

  it('refuses a trade and an upgrade from another Origin, or with none', async () => {
    const { port, token } = await served();
    for (const origin of ['http://evil.example', `http://localhost:${port}`, 'null'])
      expect((await trade(port, token, origin)).status, origin).toBe(403);
    const none = await raw(port, {
      method: 'POST',
      path: '/viewer/session',
      headers: { host: hostOf(port) },
      body: token,
    });
    expect(none.status).toBe(403);
    const { cookie } = await trade(port, token);
    expect(await upgradeStatus(port, { origin: 'http://evil.example', cookie: cookie as string })).toBe(403);
    expect(await upgradeStatus(port, { cookie: cookie as string })).toBe(403);
    expect(await upgradeStatus(port, { origin: originOf(port), cookie: 'quail_viewer=nope' })).toBe(403);
    expect(await upgradeStatus(port, { origin: originOf(port), cookie: cookie as string })).toBe(101);
  });

  it('trades the token once for an HttpOnly, SameSite=Strict cookie that is not the token', async () => {
    const { port, token } = await served();
    const first = await trade(port, token);
    expect(first.status).toBe(204);
    expect(first.setCookie).toMatch(/HttpOnly/);
    expect(first.setCookie).toMatch(/SameSite=Strict/);
    expect(first.setCookie).toMatch(/Path=\//);
    expect(first.cookie).toBeDefined();
    expect(first.setCookie).not.toContain(token);
    // A second page holding the same URL is refused: the token is dead.
    expect((await trade(port, token)).status).toBe(403);
    expect((await trade(port, 'x'.repeat(43))).status).toBe(403);
  });

  it('lets the token die 60 seconds after it was made', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const { port, token } = await served();
    vi.setSystemTime(Date.now() + 60_001);
    expect((await trade(port, token)).status).toBe(403);
  });

  it('refuses a second page while one holds the viewer', async () => {
    const { port, token } = await served();
    const { cookie } = await page(port, token);
    expect(await upgradeStatus(port, { origin: originOf(port), cookie })).toBe(403);
  });

  it('a fresh URL revokes the cookie of the page before it', async () => {
    const { tv } = await termViewer();
    const first = new URL(await tv.url());
    const { cookie, page: p } = await page(Number(first.port), first.hash.slice(1));
    const second = new URL(await tv.url());
    expect(second.hash).not.toBe(first.hash);
    await p.closed();
    const port = Number(first.port);
    expect((await raw(port, { path: '/viewer/alive', headers: { host: hostOf(port), cookie } })).status).toBe(403);
    expect(await upgradeStatus(port, { origin: originOf(port), cookie })).toBe(403);
    expect((await trade(port, second.hash.slice(1))).status).toBe(204);
  });

  it('sends the page the scene and, when it asks, the part as one binary message', async () => {
    const { port, token, viewer } = await served();
    const { page: p } = await page(port, token);
    const scene = await waitFor(() => p.scenes()[0], 'the scene');
    expect(scene.scene?.file.path).toBe(viewer.scene?.file.path);
    expect(p.events()[0].sessionId).toBe(TERMINAL_VIEWER_SESSION);
    const reply = await p.request('viewer.mesh', { sessionId: TERMINAL_VIEWER_SESSION });
    expect(reply.ok).toBe(true);
    const bytes = await waitFor(() => p.binaries[0], 'the part');
    expect(reply.ok && reply.result.bytes).toBe(bytes.byteLength);
    const part = decodePart(bytes);
    expect(part.meshId).toBe(scene.meshId);
    expect(part.faces).toHaveLength(6);
  });

  it('tells the page each scene change, and takes its camera before replying', async () => {
    const { port, token, viewer } = await served();
    const { page: p } = await page(port, token);
    await waitFor(() => p.scenes()[0], 'the scene');
    const camera = { ...(viewer.scene?.camera as NonNullable<typeof viewer.scene>['camera']), azimuth: 10 };
    const reply = await p.request('viewer.camera', { sessionId: TERMINAL_VIEWER_SESSION, camera });
    expect(reply.ok).toBe(true);
    expect(viewer.scene?.camera.azimuth).toBe(10);
    await waitFor(() => p.scenes().find((s) => s.scene?.camera.azimuth === 10), 'the echo');
    const bad = await p.request('viewer.select', { sessionId: TERMINAL_VIEWER_SESSION, selection: ['f999'] });
    expect(bad.ok).toBe(false);
    expect(viewer.scene?.selection).toEqual([]);
  });

  it('refuses binary from the page and counts it, closing after five', async () => {
    const { port, token } = await served();
    const { page: p } = await page(port, token);
    const closed = p.closed();
    for (let i = 0; i < MAX_INVALID_FRAMES; i++) p.ws.send(Buffer.from([1, 2, 3]));
    expect(await closed).toBe(1008);
    expect(p.frames.some((f) => f.kind === 'log' && /not binary/.test(f.text))).toBe(true);
  });

  it('serves no method but the viewer: turns, sessions, settings and todos are refused', async () => {
    const { port, token } = await served();
    const { page: p } = await page(port, token);
    const asks: [string, Record<string, unknown>][] = [
      ['turn.submit', { sessionId: TERMINAL_VIEWER_SESSION, text: 'hi' }],
      ['session.open', { mode: 'chat', cwd: project }],
      ['config.set', { key: 'model', value: 'x' }],
      ['sessions.list', {}],
      ['todos.set', { id: 1, done: true }],
    ];
    for (const [method, params] of asks) {
      const reply = await p.request(method, params);
      expect(reply.ok, method).toBe(false);
    }
    const other = await p.request('viewer.mesh', { sessionId: 'another' });
    expect(other.ok).toBe(false);
    expect(p.binaries).toHaveLength(0);
  });

  it('round-trips a snapshot through the page, checked as the hub checks it', async () => {
    const { port, token, viewer } = await served();
    const { page: p } = await page(port, token);
    const asked = viewer.link?.snapshot('faces', new AbortController().signal);
    asked?.catch(() => {});
    const request = await waitFor(
      () => p.events().find((e) => e.controller?.kind === 'viewer.snapshot.requested')?.controller,
      'the snapshot request',
    );
    if (request.kind !== 'viewer.snapshot.requested') throw new Error('not a request');
    expect(request.numbers).toBe('faces');
    const reply = await p.request('viewer.snapshot', {
      sessionId: TERMINAL_VIEWER_SESSION,
      snapshotId: request.snapshotId,
      png: SNAPSHOT_PNG,
      visible: [{ name: 'f1', share: 0.5 }],
      hiddenFlags: [],
    });
    expect(reply.ok).toBe(true);
    await expect(asked).resolves.toEqual({ png: SNAPSHOT_PNG, visible: [{ name: 'f1', share: 0.5 }], hiddenFlags: [] });

    // A piece the part doesn't have fails the whole answer, as it does through the hub.
    const second = viewer.link?.snapshot('none', new AbortController().signal);
    const secondFails = expect(second).rejects.toThrow(/couldn't read/);
    const again = await waitFor(
      () =>
        p
          .events()
          .map((e) => e.controller)
          .filter((c) => c?.kind === 'viewer.snapshot.requested')[1],
      'the second request',
    );
    if (again?.kind !== 'viewer.snapshot.requested') throw new Error('not a request');
    const bad = await p.request('viewer.snapshot', {
      sessionId: TERMINAL_VIEWER_SESSION,
      snapshotId: again.snapshotId,
      png: SNAPSHOT_PNG,
      visible: [{ name: 'f999', share: 0.5 }],
      hiddenFlags: [],
    });
    expect(bad.ok).toBe(false);
    await secondFails;
  });

  it('holds a snapshot asked before any page connected, and asks the page once it does', async () => {
    const { port, token, viewer } = await served();
    const asked = viewer.link?.snapshot('none', new AbortController().signal);
    const { page: p } = await page(port, token);
    const request = await waitFor(
      () => p.events().find((e) => e.controller?.kind === 'viewer.snapshot.requested')?.controller,
      'the held request',
    );
    if (request.kind !== 'viewer.snapshot.requested') throw new Error('not a request');
    await p.request('viewer.snapshot', {
      sessionId: TERMINAL_VIEWER_SESSION,
      snapshotId: request.snapshotId,
      png: SNAPSHOT_PNG,
      visible: [],
      hiddenFlags: [],
    });
    await expect(asked).resolves.toMatchObject({ png: SNAPSHOT_PNG });
  });

  it('answers "did not answer" when no page connects within the timeout', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const { viewer } = await served();
    const asked = viewer.link?.snapshot('none', new AbortController().signal);
    const check = expect(asked).rejects.toThrow(NO_ANSWER);
    await vi.advanceTimersByTimeAsync(15_001);
    await check;
  });

  it('sends nothing about a part a deny rule covers', async () => {
    mkdirSync(join(project, 'secret'));
    copyFileSync(cube, join(project, 'secret', 'cube.stl'));
    const { port, token } = await served({
      deny: ['read_file(secret/**)'],
      path: join(project, 'secret', 'cube.stl'),
    });
    const { page: p } = await page(port, token);
    const scene = await waitFor(() => p.scenes()[0], 'the scene');
    expect(scene).toEqual({ kind: 'viewer.scene', scene: null, meshId: null });
    const reply = await p.request('viewer.mesh', { sessionId: TERMINAL_VIEWER_SESSION });
    expect(reply.ok === false && reply.error.code).toBe('untrusted');
    expect(p.binaries).toHaveLength(0);
    expect(JSON.stringify(p.frames)).not.toContain('secret');
  });

  it("follows the session's new viewer: the link moves, and the page is told the new scene", async () => {
    const first = await session();
    const second = await session();
    const s = { current: first };
    const opened: string[] = [];
    const window = new TermViewer({
      session: () => s.current,
      staticDir,
      open: async (url) => {
        opened.push(url);
        return true;
      },
      notify: () => {},
    });
    cleanups.push(() => window.close());
    window.follow({ viewer3d: first.viewer3d });
    await (first.viewer3d as Viewer3d).open(join(project, 'cube.stl'));
    const at = new URL(await waitFor(() => opened[0], 'the browser'));
    const { page: p } = await page(Number(at.port), at.hash.slice(1));
    await waitFor(() => p.scenes()[0], 'the first scene');
    s.current = second;
    window.follow({ viewer3d: second.viewer3d });
    expect(first.viewer3d?.link).toBeUndefined();
    expect(second.viewer3d?.link).toBeDefined();
    await waitFor(() => p.scenes().find((x) => x.scene === null), 'the empty scene of the new conversation');
    await (second.viewer3d as Viewer3d).open(join(project, 'plate.stl'));
    await waitFor(() => p.scenes().find((x) => x.scene?.file.path.endsWith('plate.stl')), 'the new part');
  });

  it('sends cross-origin isolation headers on every response, served or refused', async () => {
    const { port } = await served();
    const ok = await raw(port, { path: '/viewer.html', headers: { host: hostOf(port) } });
    const refused = await raw(port, { path: '/viewer/alive', headers: { host: hostOf(port) } });
    expect([ok.status, refused.status]).toEqual([200, 403]);
    for (const res of [ok, refused]) {
      expect(res.headers['cross-origin-resource-policy']).toBe('same-origin');
      expect(res.headers['cross-origin-opener-policy']).toBe('same-origin');
    }
  });

  it('refuses a request line in absolute form', async () => {
    const { port } = await served();
    const answer = await new Promise<string>((resolve, reject) => {
      const socket = connect(port, '127.0.0.1', () =>
        socket.write(
          `GET http://127.0.0.1:${port}/viewer.html HTTP/1.1\r\nHost: ${hostOf(port)}\r\nConnection: close\r\n\r\n`,
        ),
      );
      let text = '';
      socket.on('data', (c) => {
        text += c;
      });
      socket.on('end', () => resolve(text));
      socket.on('error', reject);
    });
    expect(answer).toMatch(/^HTTP\/1\.1 403 /);
  });

  it('refuses an encoded path, even one that decodes to a file it serves', async () => {
    const { port, token } = await served();
    const { cookie } = await trade(port, token);
    for (const path of ['/viewer%2Ejs', '/viewer%2ehtml', '/%76iewer.css'])
      expect((await raw(port, { path, headers: { host: hostOf(port), cookie: cookie as string } })).status, path).toBe(
        403,
      );
  });

  it('gives the cookie to exactly one of two trades that race', async () => {
    const { port, token } = await served();
    const statuses = (await Promise.all([trade(port, token), trade(port, token)])).map((t) => t.status).sort();
    expect(statuses).toEqual([204, 403]);
  });

  it('refuses a trade whose body is longer than any token, and keeps the token', async () => {
    const { port, token } = await served();
    const long = await raw(port, {
      method: 'POST',
      path: '/viewer/session',
      headers: { host: hostOf(port), origin: originOf(port) },
      body: token + 'x'.repeat(4096),
    }).catch(() => ({ status: 403 }));
    expect(long.status).toBe(403);
    expect((await trade(port, token)).status).toBe(204);
  });

  it('refuses a file it cannot read instead of failing the terminal', async () => {
    const { port } = await served();
    chmodSync(join(staticDir, 'viewer.css'), 0o000);
    try {
      const res = await raw(port, { path: '/viewer.css', headers: { host: hostOf(port) } });
      expect(res.status).toBe(403);
      // The server still answers.
      expect((await raw(port, { path: '/viewer.js', headers: { host: hostOf(port) } })).status).toBe(200);
    } finally {
      chmodSync(join(staticDir, 'viewer.css'), 0o644);
    }
  });

  it('keeps nothing alive: neither the server nor the page socket holds the event loop', async () => {
    const counted = () =>
      process.getActiveResourcesInfo().filter((r) => r === 'TCPServerWrap' || r === 'TCPSocketWrap').length;
    const before = counted();
    const { port, token } = await served();
    const { page: p } = await page(port, token);
    await waitFor(() => p.scenes()[0], 'the scene');
    // The test's own end of the socket is the browser's: it is not the server's to let go.
    (p.ws as unknown as { _socket: Socket })._socket.unref();
    expect(counted()).toBe(before);
  });

  it('drops a refused upgrade whose client resets the connection, and nothing reaches the terminal', async () => {
    const { port, token } = await served();
    // An uncaught error is what ends the terminal session (src/shutdown.ts).
    const fatal: unknown[] = [];
    const record = (e: unknown) => fatal.push(e);
    process.on('uncaughtException', record);
    try {
      for (const wait of [0, 1, 0, 3, 0, 10]) {
        const socket = await refusedUpgrade(port);
        await new Promise((r) => setTimeout(r, wait));
        socket.resetAndDestroy();
        await new Promise((r) => setTimeout(r, 20));
      }
    } finally {
      process.off('uncaughtException', record);
    }
    expect(fatal).toEqual([]);
    // A page that holds the cookie still connects.
    expect((await page(port, token)).cookie).toBeTruthy();
  });

  it('closes a refused upgrade, even when the client keeps its end open', async () => {
    const { port } = await served();
    const socket = await refusedUpgrade(port);
    let reply = '';
    socket.on('data', (c) => {
      reply += c;
    });
    await new Promise((ended) => socket.on('end', ended));
    expect(reply).toMatch(/^HTTP\/1\.1 403 /);
    // Only a connection the server has let go of answers what is written to it with an error.
    let dropped = false;
    socket.on('error', () => {
      dropped = true;
    });
    await waitFor(() => {
      if (!dropped) socket.write('x');
      return dropped;
    }, 'the server to let go of the connection');
  });

  it('keeps serving after the listening server reports an error', async () => {
    const viewer = await ViewerServer.start({ staticDir, onPage: () => {} });
    cleanups.push(() => viewer.close());
    const { server } = viewer as unknown as { server: Server };
    const failed = () => server.emit('error', new Error('accept EMFILE'));
    // Twice: the listener that reports a failed start must not be the only one, and it runs once.
    expect(failed).not.toThrow();
    expect(failed).not.toThrow();
    const res = await raw(viewer.port, { path: '/viewer.html', headers: { host: hostOf(viewer.port) } });
    expect(res.status).toBe(200);
  });

  it('tells the page nothing before its hello: ready comes first, then the scene', async () => {
    const { port, token } = await served();
    const { cookie } = await trade(port, token);
    const p = await FakePage.open(port, cookie as string, { hello: false });
    await new Promise((r) => setTimeout(r, 50));
    expect(p.frames).toEqual([]);
    p.hello();
    await waitFor(() => p.scenes()[0], 'the scene');
    expect(p.frames.map((f) => f.kind).slice(0, 2)).toEqual(['ready', 'event']);
  });

  it('drops the snapshot requests of a viewer it no longer follows', async () => {
    const { tv, s } = await termViewer();
    await tv.url();
    const asked = s.viewer3d?.link?.snapshot('none', new AbortController().signal);
    asked?.catch(() => {});
    const next = await session();
    tv.follow({ viewer3d: next.viewer3d });
    const at = new URL(await tv.url());
    const { page: p } = await page(Number(at.port), at.hash.slice(1));
    await waitFor(() => p.scenes()[0], 'the scene');
    await new Promise((r) => setTimeout(r, 30));
    expect(p.events().some((e) => e.controller?.kind === 'viewer.snapshot.requested')).toBe(false);
  });

  it('close() frees the port, unlinks the viewer and ends the page', async () => {
    const { port, token, viewer, close } = await served();
    const { page: p } = await page(port, token);
    const closed = p.closed();
    close();
    await closed;
    expect(viewer.link).toBeUndefined();
    expect(await portFree(port)).toBe(true);
  });
});

describe('the terminal viewer in a session', () => {
  /** A window over the session, recording what it opened and what it told the owner on its own. */
  async function termWindow(s: Session, o: Partial<TermViewerOptions> = {}) {
    const opened: string[] = [];
    const notices: { text: string; tone: string }[] = [];
    const tv = new TermViewer({
      session: () => s,
      staticDir,
      open: async (url) => {
        opened.push(url);
        return true;
      },
      notify: (text, tone) => notices.push({ text, tone }),
      ...o,
    });
    cleanups.push(() => tv.close());
    tv.follow({ viewer3d: s.viewer3d });
    // Armed once the viewer's (absent) restore has settled, as after start-up.
    await (s.viewer3d as Viewer3d).settled();
    await Promise.resolve();
    return { tv, opened, notices };
  }

  const said = () => {
    const lines: string[] = [];
    return { lines, say: (md: string) => lines.push(md) };
  };

  it("the model's first open of a part opens the browser, once per part", async () => {
    const s = await session();
    const { opened, notices } = await termWindow(s);
    await (s.viewer3d as Viewer3d).open(join(project, 'cube.stl'));
    await waitFor(() => opened[0], 'the browser');
    await (s.viewer3d as Viewer3d).open(join(project, 'cube.stl'));
    await new Promise((r) => setTimeout(r, 20));
    expect(opened).toHaveLength(1);
    expect(opened[0]).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/viewer\.html#/);
    expect(notices).toEqual([]);
  });

  it("tells the owner the URL when the model's open can't open the browser", async () => {
    const s = await session();
    const { notices } = await termWindow(s, { open: async () => false });
    await (s.viewer3d as Viewer3d).open(join(project, 'cube.stl'));
    const notice = await waitFor(() => notices[0], 'the notice');
    expect(notice.tone).toBe('info');
    expect(notice.text).toMatch(/^Open the 3D viewer at http:\/\/127\.0\.0\.1:\d+\/viewer\.html#[A-Za-z0-9_-]{43}$/);
  });

  it("tells the owner what failed when the model's open can't start the window", async () => {
    const s = await session();
    const { notices, opened } = await termWindow(s, { staticDir: join(project, 'no-such-build') });
    await (s.viewer3d as Viewer3d).open(join(project, 'cube.stl'));
    const notice = await waitFor(() => notices[0], 'the notice');
    expect(notice.tone).toBe('error');
    expect(notice.text).toMatch(
      /^The 3D viewer couldn't start: the viewer page is missing from .*no-such-build\. Run npm run build, then type \/view3d\.$/,
    );
    expect(opened).toEqual([]);
  });

  it('/view3d <path> opens the part and the viewer, and says so in one line, with no notice besides', async () => {
    const s = await session();
    const { tv, opened, notices } = await termWindow(s);
    const out = said();
    const host = { ...commandHost(() => s), say: out.say, showViewer: () => tv.show() };
    expect(await runCommand(host, '/view3d cube.stl')).toBe('ran');
    expect(out.lines.at(-1)).toMatch(/Opened `cube\.stl`/);
    expect(out.lines.at(-1)).toMatch(/The 3D viewer opened in your browser\./);
    expect(opened).toHaveLength(1);
    expect(notices).toEqual([]);
  });

  it('/view3d prints the URL when the browser cannot be opened, once, with no notice besides', async () => {
    const s = await session();
    const { tv, notices } = await termWindow(s, { open: async () => false });
    const out = said();
    const host = { ...commandHost(() => s), say: out.say, showViewer: () => tv.show() };
    await runCommand(host, '/view3d cube.stl');
    expect(out.lines.at(-1)).toMatch(/Open the 3D viewer at http:\/\/127\.0\.0\.1:\d+\/viewer\.html#/);
    await new Promise((r) => setTimeout(r, 20));
    expect(notices).toEqual([]);
  });

  it('a second /view3d before the first page traded opens the browser again with a fresh URL, and the old one dies', async () => {
    const s = await session();
    const { tv, opened } = await termWindow(s);
    await (s.viewer3d as Viewer3d).open(join(project, 'cube.stl'));
    await waitFor(() => opened[0], 'the first open');
    const out = said();
    const host = { ...commandHost(() => s), say: out.say, showViewer: () => tv.show() };
    await runCommand(host, '/view3d');
    expect(out.lines.at(-1)).toMatch(/The 3D viewer opened in your browser\./);
    expect(opened).toHaveLength(2);
    expect(opened[1]).not.toBe(opened[0]);
    const first = new URL(opened[0]);
    const second = new URL(opened[1]);
    expect((await trade(Number(first.port), first.hash.slice(1))).status).toBe(403);
    expect((await trade(Number(second.port), second.hash.slice(1))).status).toBe(204);
  });

  it('/view3d says the viewer is open when a page shows it, and opens nothing', async () => {
    const s = await session();
    const { tv, opened } = await termWindow(s);
    await (s.viewer3d as Viewer3d).open(join(project, 'cube.stl'));
    const at = new URL(await waitFor(() => opened[0], 'the browser'));
    const { page: p } = await page(Number(at.port), at.hash.slice(1));
    await waitFor(() => p.scenes()[0], 'the scene');
    const out = said();
    await runCommand({ ...commandHost(() => s), say: out.say, showViewer: () => tv.show() }, '/view3d');
    expect(out.lines.at(-1)).toMatch(/The 3D viewer is open in your browser\./);
    expect(opened).toHaveLength(1);
  });

  it('a headless session has no terminal viewer: /view3d opens no browser and snapshot says no viewer is open', async () => {
    const s = await session();
    const out = said();
    const host = { ...commandHost(() => s), say: out.say };
    expect(await runCommand(host, '/view3d cube.stl')).toBe('ran');
    expect(out.lines.at(-1)).toMatch(/Opened `cube\.stl`/);
    expect(out.lines.at(-1)).not.toMatch(/browser|http:/);
    expect(s.viewer3d?.link).toBeUndefined();
    fake.script = [
      { tool_calls: [{ function: { name: VIEW3D_TOOL, arguments: { action: 'snapshot' } } }] },
      { content: 'done' },
    ];
    for await (const _ of s.run('look', { signal: new AbortController().signal, approve: async () => 'yes' })) {
      // drain
    }
    const result = fake.requests.at(-1)?.messages.find((m) => m.role === 'tool' && m.tool_name === VIEW3D_TOOL);
    expect(result?.content).toContain(NO_VIEWER);
  });
});

/** A terminal viewer with the cube open, for the tests that only need the server. */
async function termViewer() {
  const s = await session();
  await (s.viewer3d as Viewer3d).open(join(project, 'cube.stl'));
  const tv = new TermViewer({ session: () => s, staticDir, open: noBrowser, notify: () => {} });
  cleanups.push(() => tv.close());
  tv.follow({ viewer3d: s.viewer3d });
  return { tv, s };
}

/** A front end for slash commands that does nothing but hold the session. */
function commandHost(session: () => Session): CommandHost {
  const none = () => {};
  return {
    session,
    busy: () => false,
    commands: () => [],
    say: none,
    notice: none,
    pick: async () => undefined,
    confirm: async () => undefined,
    open: none,
    replaceSession: none,
    clearConversation: async () => {},
    resetTranscript: async () => {},
    refresh: none,
    submit: async () => {},
    setAuto: none,
    setPlanMode: none,
    copy: () => true,
    save: none,
    diff: none,
    working: async (_phase, run) => run(new AbortController().signal),
    leave: async () => {},
  };
}
