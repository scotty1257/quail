import { mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { request, type Server } from 'node:http';
import { type AddressInfo, connect } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { type Config, DEFAULTS } from '../src/config';
import { lspFor } from '../src/lsp';
import { FakeOllama } from './fake-ollama';

const TOKEN = 'limits-token';
const headers = { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' };
const fake = new FakeOllama();
let config: Config;
let server: typeof import('../src/serve');
const started: Server[] = [];

const baseOf = (s: Server) => `http://127.0.0.1:${(s.address() as AddressInfo).port}`;

async function start(opts: { sessionIdleMs?: number; maxSessions?: number; root?: string } = {}) {
  // Its own empty root: a code session in the shared temp folder would scan every other test's leftovers.
  const s = await server.startServer(config, {
    port: 0,
    token: TOKEN,
    root: mkdtempSync(join(tmpdir(), 'quail-srv-root-')),
    ...opts,
  });
  started.push(s);
  return s;
}

const create = (s: Server) => fetch(`${baseOf(s)}/sessions`, { method: 'POST', headers, body: '{"mode":"chat"}' });

/** POST a raw body of `bytes` through node:http and resolve with the status, or 'reset' if the socket closed first. */
function postBody(s: Server, body: Buffer): Promise<number | 'reset'> {
  return new Promise((resolve) => {
    const req = request(
      {
        host: '127.0.0.1',
        port: (s.address() as AddressInfo).port,
        path: '/sessions',
        method: 'POST',
        headers: { ...headers, 'Content-Length': String(body.length) },
      },
      (res) => {
        res.resume();
        resolve(res.statusCode ?? 0);
      },
    );
    req.on('error', () => resolve('reset'));
    req.end(body);
  });
}

beforeAll(async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'quail-srv-limits-'));
  vi.stubEnv('QUAIL_DATA_DIR', dataDir);
  vi.stubEnv('QUAIL_DB', join(dataDir, 't.db'));
  await fake.start();
  server = await import('../src/serve');
  config = {
    ...structuredClone(DEFAULTS),
    host: fake.host,
    grounding: 'off',
    checkpoints: false,
    models: { ...DEFAULTS.models, code: 'small', chat: 'small', fast: 'small' },
  };
});
afterAll(() => {
  for (const s of started) {
    s.closeAllConnections();
    s.close();
  }
  fake.close();
  vi.unstubAllEnvs();
});

describe('quail serve: body size', () => {
  it('answers 413 for a body over 5 MB', async () => {
    const s = await start();
    const big = Buffer.from(`{"mode":"chat","pad":"${'a'.repeat(6_000_000)}"}`);
    expect(await postBody(s, big)).toBe(413);
  });

  it('counts bytes, not characters', async () => {
    const s = await start();
    // 2.6 million two-byte characters: under 5 million characters, over 5 MB.
    const wide = Buffer.from(`{"mode":"chat","pad":"${'é'.repeat(2_600_000)}"}`);
    expect(await postBody(s, wide)).toBe(413);
  });
});

describe('quail serve: session limits', () => {
  it('refuses a new session with 429 once the cap is reached, and says what to do', async () => {
    const s = await start({ maxSessions: 2 });
    expect((await create(s)).status).toBe(201);
    const second = await create(s).then((r) => r.json());
    const third = await create(s);
    expect(third.status).toBe(429);
    expect((await third.json()).error).toMatch(/DELETE \/sessions\/:id/);
    await fetch(`${baseOf(s)}/sessions/${second.id}`, { method: 'DELETE', headers });
    expect((await create(s)).status).toBe(201);
  });

  // The server's clock and its sweep, moved on by hand: a real limit short enough to wait for ran out on a busy Mac
  // while the session was still being set up (#345).
  const IDLE_MS = 60_000;
  const holdTime = () => vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval'] });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('forgets a session left idle past the TTL', async () => {
    holdTime();
    const s = await start({ sessionIdleMs: IDLE_MS });
    const { id } = await create(s).then((r) => r.json());
    vi.advanceTimersByTime(IDLE_MS - 1);
    // This request is a use, so the time left starts again.
    expect((await fetch(`${baseOf(s)}/sessions/${id}`, { headers })).status).toBe(200);
    vi.advanceTimersByTime(IDLE_MS - 1);
    expect((await fetch(`${baseOf(s)}/sessions/${id}`, { headers })).status).toBe(200);
    vi.advanceTimersByTime(2 * IDLE_MS);
    expect((await fetch(`${baseOf(s)}/sessions/${id}`, { headers })).status).toBe(404);
  });

  it("aborts an expired session's running turn", async () => {
    holdTime();
    const s = await start({ sessionIdleMs: IDLE_MS });
    const { id } = await create(s).then((r) => r.json());
    fake.script = [{ hang: true }];
    const before = fake.aborted;
    const asked = fake.requests.length;
    const turn = fetch(`${baseOf(s)}/sessions/${id}/messages`, {
      method: 'POST',
      headers,
      body: '{"input":"hi"}',
    })
      .then((r) => r.text())
      .catch(() => '');
    await vi.waitFor(() => expect(fake.requests.length).toBeGreaterThan(asked), { timeout: 3000 });
    vi.advanceTimersByTime(2 * IDLE_MS);
    await vi.waitFor(() => expect(fake.aborted).toBeGreaterThan(before), { timeout: 3000 });
    await turn;
    expect((await fetch(`${baseOf(s)}/sessions/${id}`, { headers })).status).toBe(404);
  });
});

describe('quail serve: what a session started', () => {
  const alive = (pid: number) => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };

  it("stops a folder's language server once the last session in that folder is deleted", async () => {
    const cwd = realpathSync(mkdtempSync(join(tmpdir(), 'quail-srv-lsp-')));
    const s = await start({ root: cwd });
    writeFileSync(join(cwd, 'a.py'), 'x = 1\n');
    const pids = join(cwd, 'pids');
    const fakeLsp = fileURLToPath(new URL('./fixtures/fake-lsp.mjs', import.meta.url));
    const body = JSON.stringify({ mode: 'code', cwd });
    const open = () => fetch(`${baseOf(s)}/sessions`, { method: 'POST', headers, body }).then((r) => r.json());
    const first = await open();
    const second = await open();
    // A session's code_nav or edit check would start this; the server keeps one per folder.
    await lspFor(cwd, join(cwd, 'a.py'), { py: `${process.execPath} ${fakeLsp} - ${pids}` });
    const pid = Number(readFileSync(pids, 'utf8').trim());

    await fetch(`${baseOf(s)}/sessions/${first.id}`, { method: 'DELETE', headers });
    expect(alive(pid)).toBe(true);
    await fetch(`${baseOf(s)}/sessions/${second.id}`, { method: 'DELETE', headers });
    await vi.waitFor(() => expect(alive(pid)).toBe(false), { timeout: 2000 });
  });
});

describe('the body of POST /sessions', () => {
  const post = async (body: string) => {
    const s = await start();
    const r = await fetch(`${baseOf(s)}/sessions`, { method: 'POST', headers, body });
    return { status: r.status, body: (await r.json()) as { error?: string; mode?: string } };
  };

  it('refuses a mode it does not know instead of making a code session', async () => {
    const r = await post('{"mode":"Ask"}');
    expect(r.status).toBe(400);
    expect(r.body.error).toMatch(/ask.*chat.*code/);
    expect((await post('{"mode":"ask"}')).body.mode).toBe('ask');
    expect((await post('{}')).body.mode).toBe('code');
  });

  it('refuses a body that is not a JSON object', async () => {
    for (const body of ['null', '[1,2]', '"hello"', '5']) {
      const r = await post(body);
      expect(r.status, body).toBe(400);
      expect(r.body.error, body).toMatch(/JSON object/);
    }
  });

  it('refuses a cwd or model of the wrong type', async () => {
    expect((await post('{"mode":"chat","cwd":5}')).status).toBe(400);
    expect((await post('{"mode":"chat","model":7}')).status).toBe(400);
  });
});

describe('GET /health', () => {
  it('answers without a token, with the version and nothing else', async () => {
    const s = await start();
    const r = await fetch(`${baseOf(s)}/health`);
    expect(r.status).toBe(200);
    const body = await r.json();
    expect(body).toEqual({ status: 'ok', version: expect.stringMatching(/^\d+\.\d+\.\d+/) });
  });

  it('leaves every other route behind the token', async () => {
    const s = await start();
    expect((await fetch(`${baseOf(s)}/sessions`, { method: 'POST', body: '{}' })).status).toBe(401);
    expect((await fetch(`${baseOf(s)}/health`, { method: 'POST' })).status).toBe(401);
  });

  it('still refuses a browser', async () => {
    const s = await start();
    expect((await fetch(`${baseOf(s)}/health`, { headers: { Origin: 'https://evil.example' } })).status).toBe(403);
  });
});

describe('a request that fails ends only itself', () => {
  /** What would have stopped a real `quail serve`: Node exits on either unless something handles it. */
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
  const portOf = (s: Server) => (s.address() as AddressInfo).port;

  /** The head of a request exactly as written, which fetch and node:http would tidy or refuse to send. */
  const head = (port: number, target: string, extra: Record<string, string> = {}) =>
    [
      `GET ${target} HTTP/1.1`,
      `Host: 127.0.0.1:${port}`,
      'Connection: close',
      ...Object.entries(extra).map(([name, value]) => `${name}: ${value}`),
      '\r\n',
    ].join('\r\n');

  /** The status of the answer to `request`, or undefined when the server hangs up (or says nothing for a second). */
  function statusOf(port: number, request: string): Promise<number | undefined> {
    return new Promise((resolve) => {
      let reply = '';
      const socket = connect(port, '127.0.0.1', () => socket.write(request));
      socket.setTimeout(1000, () => socket.destroy());
      socket.on('data', (c) => (reply += c));
      socket.on('error', () => {});
      socket.on('close', () => resolve(Number(/^HTTP\/1\.1 (\d+)/.exec(reply)?.[1]) || undefined));
    });
  }

  // Each of these reaches the server as written, and new URL() throws on it.
  it.each(['//', '///', '/\\', '//[', '//x:99999/health', 'http://', 'http://[/health'])(
    'answers a target it cannot read (%s) with an error, and keeps serving',
    async (target) => {
      const s = await start();
      expect(await statusOf(portOf(s), head(portOf(s), target))).toBe(401);
      expect(await statusOf(portOf(s), head(portOf(s), target, { Authorization: `Bearer ${TOKEN}` }))).toBe(400);
      expect(fatal).toEqual([]);
      expect((await fetch(`${baseOf(s)}/health`)).status).toBe(200);
    },
  );

  it('opens nothing but /health itself without the token', async () => {
    const s = await start();
    for (const target of ['//', '//x/health', '/health/', '/sessions/../health', '*'])
      expect(await statusOf(portOf(s), head(portOf(s), target)), target).toBe(401);
    expect(await statusOf(portOf(s), head(portOf(s), '/health?from=launchd'))).toBe(200);
  });

  it('answers a request that finishes arriving while the server is closing', async () => {
    const s = await start();
    const port = portOf(s);
    const request = head(port, '/health');
    const socket = connect(port, '127.0.0.1');
    socket.on('error', () => {});
    let reply = '';
    socket.on('data', (c) => (reply += c));
    socket.write(request.slice(0, 20));
    await settle();
    s.close();
    socket.write(request.slice(20));
    await settle();
    socket.destroy();
    expect(fatal).toEqual([]);
    expect(reply).toMatch(/^HTTP\/1\.1 /);
  });

  it('keeps serving after the listening server reports an error', async () => {
    const s = await start();
    const failed = () => s.emit('error', new Error('accept EMFILE'));
    // Twice: the listener that reports a failed start must not be the only one, and it runs once.
    expect(failed).not.toThrow();
    expect(failed).not.toThrow();
    expect((await fetch(`${baseOf(s)}/health`)).status).toBe(200);
  });
});
