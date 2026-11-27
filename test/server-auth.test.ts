import { mkdirSync, mkdtempSync, symlinkSync } from 'node:fs';
import { request, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { type Config, DEFAULTS } from '../src/config';
import { FakeOllama } from './fake-ollama';

const TOKEN = 'test-token-0123456789';
const fake = new FakeOllama();
/** The directory both servers were "started in": sessions may only work here or below. */
let root = '';
let plain: Server; // started without --auto
let auto: Server; // started with --auto
let server: typeof import('../src/server');

const baseOf = (s: Server) => `http://127.0.0.1:${(s.address() as AddressInfo).port}`;
const auth = { Authorization: `Bearer ${TOKEN}` };
const jsonAuth = { ...auth, 'Content-Type': 'application/json' };

/** POST /sessions with the token and a JSON body. */
const createSession = (s: Server, body: Record<string, unknown>) =>
  fetch(`${baseOf(s)}/sessions`, { method: 'POST', headers: jsonAuth, body: JSON.stringify(body) });

/** A request through node:http, which (unlike fetch) lets the test choose the Host header. */
function raw(s: Server, headers: Record<string, string>): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = request(
      { host: '127.0.0.1', port: (s.address() as AddressInfo).port, path: '/sessions', method: 'POST', headers },
      (res) => {
        let body = '';
        res.on('data', (c) => (body += c));
        res.on('end', () => resolve({ status: res.statusCode ?? 0, body }));
      },
    );
    req.on('error', reject);
    req.end('{"mode":"chat"}');
  });
}

beforeAll(async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'quail-srv-auth-'));
  vi.stubEnv('QUAIL_DATA_DIR', dataDir);
  vi.stubEnv('QUAIL_DB', join(dataDir, 't.db'));
  root = mkdtempSync(join(tmpdir(), 'quail-srv-root-'));
  await fake.start();
  server = await import('../src/server');
  const config: Config = {
    ...structuredClone(DEFAULTS),
    host: fake.host,
    grounding: 'off',
    checkpoints: false,
    models: { ...DEFAULTS.models, code: 'small', chat: 'small', fast: 'small' },
  };
  plain = await server.startServer(config, { port: 0, token: TOKEN, root });
  auto = await server.startServer(config, { port: 0, token: TOKEN, root, allowAuto: true });
});
afterAll(() => {
  plain.close();
  auto.close();
  fake.close();
  vi.unstubAllEnvs();
});

describe('quail serve: bearer token', () => {
  it('answers 401 without a token, and says how to send one', async () => {
    const res = await fetch(`${baseOf(plain)}/sessions/nope`);
    expect(res.status).toBe(401);
    expect(res.headers.get('www-authenticate')).toBe('Bearer');
    expect((await res.json()).error).toMatch(/Authorization: Bearer/);
  });

  it('answers 401 for a wrong token, of the same length or not', async () => {
    for (const wrong of ['nope', 'x'.repeat(TOKEN.length), `${TOKEN}x`, TOKEN.slice(0, -1)]) {
      const res = await fetch(`${baseOf(plain)}/sessions/nope`, { headers: { Authorization: `Bearer ${wrong}` } });
      expect(res.status, wrong).toBe(401);
    }
    const basic = await fetch(`${baseOf(plain)}/sessions/nope`, { headers: { Authorization: `Basic ${TOKEN}` } });
    expect(basic.status).toBe(401);
  });

  it('refuses to start without a token', async () => {
    await expect(server.startServer(structuredClone(DEFAULTS), { port: 0, token: '', root })).rejects.toThrow(/token/);
  });
});

describe('quail serve: Host and Origin', () => {
  it('answers 403 for a Host that is not a loopback name, even with the token', async () => {
    const port = (plain.address() as AddressInfo).port;
    for (const host of ['evil.example', `evil.example:${port}`, `127.0.0.1:${port + 1}`, `localhost.evil:${port}`]) {
      const res = await raw(plain, { ...jsonAuth, Host: host });
      expect(res.status, host).toBe(403);
      expect(JSON.parse(res.body).error).toMatch(/Host/);
    }
  });

  it('accepts 127.0.0.1, localhost and [::1] on its own port', async () => {
    const port = (plain.address() as AddressInfo).port;
    for (const host of [`127.0.0.1:${port}`, `localhost:${port}`, `LOCALHOST:${port}`, `[::1]:${port}`]) {
      expect((await raw(plain, { ...jsonAuth, Host: host })).status, host).toBe(201);
    }
  });

  it('answers 403 for any request that carries an Origin, even a local one', async () => {
    for (const origin of ['https://evil.example', baseOf(plain), 'null']) {
      const res = await fetch(`${baseOf(plain)}/sessions`, {
        method: 'POST',
        headers: { ...jsonAuth, Origin: origin },
        body: '{"mode":"chat"}',
      });
      expect(res.status, origin).toBe(403);
      expect((await res.json()).error).toMatch(/browser/);
    }
  });
});

describe('quail serve: content type', () => {
  it('answers 415 for a body that is not declared as JSON', async () => {
    const textPlain = await fetch(`${baseOf(plain)}/sessions`, {
      method: 'POST',
      headers: { ...auth, 'Content-Type': 'text/plain' },
      body: '{"mode":"chat"}',
    });
    expect(textPlain.status).toBe(415);
    expect((await textPlain.json()).error).toMatch(/Content-Type: application\/json/);
    // fetch's default for a string body is text/plain;charset=UTF-8
    expect((await fetch(`${baseOf(plain)}/sessions`, { method: 'POST', headers: auth, body: '{}' })).status).toBe(415);
    const lookalike = await fetch(`${baseOf(plain)}/sessions`, {
      method: 'POST',
      headers: { ...auth, 'Content-Type': 'application/jsonx' },
      body: '{}',
    });
    expect(lookalike.status).toBe(415);
  });

  it('accepts application/json with parameters, and a POST with no body', async () => {
    const res = await fetch(`${baseOf(plain)}/sessions`, {
      method: 'POST',
      headers: { ...auth, 'Content-Type': 'Application/JSON; charset=utf-8' },
      body: '{"mode":"chat"}',
    });
    expect(res.status).toBe(201);
    expect((await fetch(`${baseOf(plain)}/sessions`, { method: 'POST', headers: auth })).status).toBe(201);
  });
});

describe('quail serve: auto mode', () => {
  it('answers 403 for auto: true unless the server was started with --auto', async () => {
    const res = await createSession(plain, { mode: 'code', auto: true });
    expect(res.status).toBe(403);
    expect((await res.json()).error).toMatch(/quail serve --auto/);
  });

  it('creates an auto session when the server was started with --auto', async () => {
    const res = await createSession(auto, { mode: 'code', auto: true });
    expect(res.status).toBe(201);
    expect((await res.json()).auto).toBe(true);
  });

  it('still creates ordinary sessions on either server', async () => {
    for (const s of [plain, auto]) {
      const res = await createSession(s, { mode: 'code', auto: false });
      expect(res.status).toBe(201);
      expect((await res.json()).auto).toBe(false);
    }
  });
});

describe('quail serve: working directory', () => {
  it('answers 403 for a cwd outside the directory the server was started in', async () => {
    const outside = mkdtempSync(join(tmpdir(), 'quail-srv-outside-'));
    for (const cwd of [outside, homedir(), '/', join(root, '..'), '..']) {
      const res = await createSession(plain, { mode: 'code', cwd });
      expect(res.status, cwd).toBe(403);
      expect((await res.json()).error).toMatch(/outside/);
    }
  });

  it('follows symlinks before comparing, so a link out of the directory is refused', async () => {
    const outside = mkdtempSync(join(tmpdir(), 'quail-srv-outside-'));
    const link = join(root, 'escape');
    symlinkSync(outside, link);
    expect((await createSession(plain, { mode: 'code', cwd: link })).status).toBe(403);
  });

  it('answers 400 for a cwd that is not a directory', async () => {
    const res = await createSession(plain, { mode: 'code', cwd: join(root, 'missing') });
    expect(res.status).toBe(400);
    expect((await res.json()).error).toMatch(/directory/);
  });

  it('accepts the directory itself and anything inside it, absolute or relative', async () => {
    const sub = join(root, 'pkg', 'app');
    mkdirSync(sub, { recursive: true });
    for (const cwd of [root, sub, 'pkg/app', '.']) {
      expect((await createSession(plain, { mode: 'code', cwd })).status, cwd).toBe(201);
    }
  });
});

describe('quail serve: happy path', () => {
  it('creates a session, streams a turn and returns the transcript with the token', async () => {
    const created = await createSession(plain, { mode: 'chat', cwd: root }).then((r) => r.json());
    expect(created.id).toBeTruthy();
    fake.script = [{ content: 'hello with a token' }];
    const res = await fetch(`${baseOf(plain)}/sessions/${created.id}/messages`, {
      method: 'POST',
      headers: jsonAuth,
      body: JSON.stringify({ input: 'hi' }),
    });
    expect(res.status).toBe(200);
    const events = (await res.text())
      .split('\n\n')
      .filter((l) => l.startsWith('data: '))
      .map((l) => JSON.parse(l.slice(6)));
    expect(events.at(-1)).toEqual({ type: 'end' });
    const state = await fetch(`${baseOf(plain)}/sessions/${created.id}`, { headers: auth }).then((r) => r.json());
    expect(state.messages.at(-1).content).toBe('hello with a token');
    expect((await fetch(`${baseOf(plain)}/sessions/${created.id}`, { method: 'DELETE', headers: auth })).status).toBe(
      200,
    );
  });
});

describe('serveToken', () => {
  it('takes --token first, then QUAIL_SERVE_TOKEN, else generates one', () => {
    vi.stubEnv('QUAIL_SERVE_TOKEN', 'from-env');
    expect(server.serveToken('from-flag')).toEqual({ token: 'from-flag', source: 'flag' });
    expect(server.serveToken(undefined)).toEqual({ token: 'from-env', source: 'env' });
    vi.stubEnv('QUAIL_SERVE_TOKEN', '');
    const a = server.serveToken(undefined);
    const b = server.serveToken(undefined);
    expect(a.source).toBe('generated');
    expect(a.token).toMatch(/^[A-Za-z0-9_-]{32}$/); // 24 random bytes, base64url
    expect(a.token).not.toBe(b.token);
  });
});
