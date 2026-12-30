import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { request as httpRequest, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import WebSocket from 'ws';
import { type Config, DEFAULTS } from '../src/config';
import { SessionHub } from '../src/engine/hub';
import { PROTOCOL } from '../src/engine/protocol';
import { configPath } from '../src/paths';
import * as store from '../src/store/db';
import {
  FRESH_MS,
  issueDeviceToken,
  revokePasskey,
  savePasskey,
  signedInDevices,
  startSession,
} from '../src/web/passkeys';
import { startWebServer } from '../src/web/server';
import { Connection, RequestError, type WebSocketLike } from '../web/src/connection';
import { confirmWithPasskey } from '../web/src/webauthn';
import { Authenticator, b64url, ORIGIN } from './fakes/authenticator';
import { NO_LOCAL_SERVER } from './helpers';

/*
 * The passkey check from quail on the web, for what may let the owner's data out: a cookie alone is not enough, since
 * whoever has it isn't the owner. src/web/auth.ts gives and checks the challenge, the socket asks whether there was one
 * lately, and the page has the owner confirm and asks again.
 */

const CONFIRM = 'Confirm it is you, to change what quail may do.';

let server: Server;
let hub: SessionHub;
let port = 0;
/** How far the clock has been moved. */
let shifted = 0;

function testConfig(): Config {
  const models = Object.fromEntries(Object.keys(DEFAULTS.models).map((k) => [k, 'small'])) as Config['models'];
  const own = { grounding: 'off', checkpoints: false, local: NO_LOCAL_SERVER } as const;
  return { ...structuredClone(DEFAULTS), ...own, models, memory: { capture: 'off', remote: '' } };
}

beforeEach(async () => {
  const data = mkdtempSync(join(tmpdir(), 'quail-fresh-'));
  vi.stubEnv('QUAIL_DATA_DIR', data);
  vi.stubEnv('QUAIL_CONFIG_DIR', join(data, 'config'));
  vi.stubEnv('QUAIL_DB', join(data, 't.db'));
  store.closeDb();
  shifted = 0;
  const real = Date.now;
  vi.spyOn(Date, 'now').mockImplementation(() => real() + shifted);
  const staticDir = join(data, 'static');
  mkdirSync(staticDir, { recursive: true });
  writeFileSync(join(staticDir, 'index.html'), '<!doctype html><title>quail</title>');
  hub = new SessionHub({ config: testConfig(), roots: [data], voice: false });
  server = await startWebServer(testConfig(), { port: 0, origin: ORIGIN, staticDir, hub, trustProxy: true });
  port = (server.address() as AddressInfo).port;
});
afterEach(async () => {
  await hub.closeAll();
  await new Promise<void>((ok) => server.close(() => ok()));
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  store.closeDb();
});

interface Reply {
  status: number;
  body: Record<string, unknown>;
  cookie?: string;
}

let callers = 0;
/** A POST to one of the sign-in routes. Each comes from an address of its own, so the limit on them stays out of it. */
function post(path: string, body: unknown, headers: Record<string, string> = {}): Promise<Reply> {
  callers += 1;
  const own = { host: 'quail.example', origin: ORIGIN, 'content-type': 'application/json' };
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      {
        ...{ host: '127.0.0.1', port, path, method: 'POST' },
        headers: { ...own, 'fly-client-ip': `10.0.${callers >> 8}.${callers & 255}`, ...headers },
      },
      (res) => {
        let text = '';
        res.on('data', (c) => (text += c));
        res.on('end', () =>
          resolve({ status: res.statusCode ?? 0, body: JSON.parse(text), cookie: res.headers['set-cookie']?.[0] }),
        );
      },
    );
    req.on('error', reject);
    req.end(JSON.stringify(body));
  });
}

/** Registers a passkey, past the page that would do it. */
function registered(device = 'laptop'): Authenticator {
  const passkey = new Authenticator();
  savePasskey(
    { id: b64url(passkey.id), publicKey: passkey.publicKey(), counter: 0, transports: ['internal'], device },
    Date.now(),
  );
  return passkey;
}

/** A sign-in with that passkey: the cookie of it. */
const signedInWith = (passkey: Authenticator | undefined, device = 'laptop') =>
  `__Host-quail=${startSession(device, Date.now(), passkey && b64url(passkey.id))}`;

const options = (cookie: string) => post('/auth/fresh/options', {}, { cookie });
const verify = (cookie: string, response: unknown) => post('/auth/fresh/verify', { response }, { cookie });

/** The whole check, as a page does it. */
async function check(cookie: string, passkey: Authenticator): Promise<Reply> {
  const { body } = await options(cookie);
  return verify(cookie, passkey.assert(String(body.challenge)));
}

const sessions = () => signedInDevices(Date.now()).reduce((n, d) => n + d.sessions, 0);

/** A signed-in browser's socket, which asks and gets its replies. */
async function browser(cookie: string) {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`, { headers: { host: 'quail.example', origin: ORIGIN, cookie } });
  const waiting = new Map<string, (frame: Record<string, unknown>) => void>();
  ws.on('message', (data) => {
    const frame = JSON.parse(String(data));
    waiting.get(frame.kind === 'ready' ? 'ready' : frame.requestId)?.(frame);
  });
  await new Promise<void>((ok, fail) => ws.on('open', ok).on('error', fail));
  const heard = (id: string, frame: unknown) =>
    new Promise<Record<string, unknown>>((resolve) => {
      waiting.set(id, resolve);
      ws.send(JSON.stringify(frame));
    });
  const { major, minor } = PROTOCOL;
  const client = { name: 'test', version: '1' };
  await heard('ready', { kind: 'hello', protocol: { major, minor }, client, requires: ['hub'] });
  let asked = 0;
  return {
    ask(method: string, params: unknown) {
      asked += 1;
      return heard(`r${asked}`, { kind: 'request', requestId: `r${asked}`, method, params });
    },
    close: () => ws.close(),
  };
}

const SHARE = { key: 'share.calendar', value: true };

describe('a passkey check of a browser that is signed in', () => {
  it('lets the owner share a source for five minutes, where the cookie alone does not', async () => {
    const passkey = registered();
    const cookie = signedInWith(passkey);
    const page = await browser(cookie);
    const refused = { ok: false, error: { code: 'needsPasskey', message: CONFIRM } };
    expect(await page.ask('config.set', SHARE)).toMatchObject(refused);

    expect(await check(cookie, passkey)).toMatchObject({ status: 200 });
    expect(await page.ask('config.set', SHARE)).toMatchObject({ ok: true });
    expect(readFileSync(configPath(), 'utf8')).toContain('calendar = true');

    shifted += FRESH_MS - 5_000;
    expect(await page.ask('config.set', { ...SHARE, key: 'share.mail' })).toMatchObject({ ok: true });
    shifted += 5_001;
    expect(await page.ask('config.set', SHARE)).toMatchObject(refused);
    page.close();
  });

  it('counts for the sign-in that made it, and for no other', async () => {
    const passkey = registered();
    const [mine, theirs] = [signedInWith(passkey), signedInWith(passkey)];
    await check(mine, passkey);
    const other = await browser(theirs);
    expect(await other.ask('config.set', SHARE)).toMatchObject({ error: { code: 'needsPasskey' } });
    other.close();
  });

  it('ends with the sign-in, and starts none', async () => {
    const passkey = registered();
    const cookie = signedInWith(passkey);
    const before = sessions();
    const done = await check(cookie, passkey);
    expect(done).toMatchObject({ status: 200, cookie: undefined });
    expect(sessions()).toBe(before);

    await post('/auth/logout', {}, { cookie });
    expect((await options(cookie)).status).toBe(401);
  });

  it('counts no more once that passkey is taken away', async () => {
    const [lost, kept] = [registered('phone'), registered()];
    const cookie = signedInWith(kept);
    await check(cookie, lost);
    const page = await browser(cookie);
    expect(await page.ask('config.set', SHARE)).toMatchObject({ ok: true });
    expect(revokePasskey(b64url(lost.id))).toBe('revoked');
    expect(await page.ask('config.set', SHARE)).toMatchObject({ error: { code: 'needsPasskey' } });
    page.close();
  });

  it('is no check when the clock was set back since', async () => {
    const passkey = registered();
    const cookie = signedInWith(passkey);
    await check(cookie, passkey);
    shifted -= 60_000;
    const page = await browser(cookie);
    expect(await page.ask('config.set', SHARE)).toMatchObject({ error: { code: 'needsPasskey' } });
    page.close();
  });

  it('counts for nothing while the passkeys can not be read', async () => {
    const passkey = registered();
    const cookie = signedInWith(passkey);
    await check(cookie, passkey);
    const page = await browser(cookie);
    store.getDb().exec('ALTER TABLE web_passkeys RENAME TO gone');
    expect(await page.ask('config.set', SHARE)).toMatchObject({ error: { code: 'needsPasskey' } });
    store.getDb().exec('ALTER TABLE gone RENAME TO web_passkeys');
    expect(await page.ask('config.set', SHARE)).toMatchObject({ ok: true });
    page.close();
  });

  it('is not what signing in is: a sign-in just now does not count as one', async () => {
    const passkey = registered();
    const { body } = await post('/auth/login/options', {});
    const done = await post('/auth/login/verify', { response: passkey.assert(String(body.challenge)) });
    const page = await browser(String(done.cookie).split(';')[0]);
    expect(await page.ask('config.set', SHARE)).toMatchObject({ error: { code: 'needsPasskey' } });
    page.close();
  });
});

describe('the challenge of a check', () => {
  it('is good for the sign-in it was given to', async () => {
    const passkey = registered();
    const [mine, theirs] = [signedInWith(passkey), signedInWith(passkey)];
    const { body } = await options(mine);
    const response = passkey.assert(String(body.challenge));
    expect((await verify(theirs, response)).status).toBe(401);
    // And it was spent by that.
    expect((await verify(mine, response)).status).toBe(401);
  });

  it('is good once, and for five minutes', async () => {
    const passkey = registered();
    const cookie = signedInWith(passkey);
    const { body } = await options(cookie);
    const response = passkey.assert(String(body.challenge));
    expect((await verify(cookie, response)).status).toBe(200);
    expect((await verify(cookie, response)).status).toBe(401);

    const late = await options(cookie);
    shifted += 5 * 60_000;
    const refused = await verify(cookie, passkey.assert(String(late.body.challenge)));
    expect(refused).toMatchObject({ status: 401, body: { error: expect.stringContaining('Try again') } });
  });

  it('is no challenge to sign in with, nor the other way round', async () => {
    const passkey = registered();
    const cookie = signedInWith(passkey);
    const fresh = await options(cookie);
    const signIn = await post('/auth/login/verify', { response: passkey.assert(String(fresh.body.challenge)) });
    expect(signIn).toMatchObject({ status: 401, cookie: undefined });
    const login = await post('/auth/login/options', {});
    expect((await verify(cookie, passkey.assert(String(login.body.challenge)))).status).toBe(401);
  });

  it('has to be signed by a passkey of the owner, on this site, by a person who was there', async () => {
    const passkey = registered();
    const cookie = signedInWith(passkey);
    const signedBy = async (sign: (challenge: string) => unknown) =>
      (await verify(cookie, sign(String((await options(cookie)).body.challenge)))).status;
    expect(await signedBy((c) => new Authenticator().assert(c))).toBe(401);
    expect(await signedBy((c) => passkey.assert(c, 'https://evil.example'))).toBe(401);
    expect(await signedBy((c) => passkey.assert(c, ORIGIN, { verified: false }))).toBe(401);
    expect(await signedBy(() => undefined)).toBe(401);
    expect(await signedBy((c) => passkey.assert(c))).toBe(200);
  });

  it('is given to nobody who is not signed in, nor from another site', async () => {
    registered();
    expect((await post('/auth/fresh/options', {})).status).toBe(401);
    expect((await options('__Host-quail=made-up-and-never-given-out')).status).toBe(401);
    // A machine's token may sync memory, and has no person beside it.
    const token = { authorization: `Bearer ${issueDeviceToken('mac')}` };
    expect((await post('/auth/fresh/options', {}, token)).status).toBe(401);
    const cookie = signedInWith(registered());
    expect((await post('/auth/fresh/options', {}, { cookie, origin: 'https://evil.example' })).status).toBe(403);
  });

  it('is not given to a sign-in without a passkey, which is told to add one', async () => {
    registered();
    const said = { status: 409, body: { error: 'Add a passkey to this device first.' } };
    expect(await options(signedInWith(undefined, 'old phone'))).toMatchObject(said);
  });
});

describe('the page that is asked for a passkey', () => {
  type Asked = { requestId: string; method: string; params: unknown };

  /** A page and an engine that answers `needsPasskey` until `isFresh`. */
  function connected(confirm: () => Promise<void>, isFresh: () => boolean) {
    const asked: Asked[] = [];
    let socket: WebSocketLike | undefined;
    const answer = (frame: unknown) => queueMicrotask(() => socket?.onmessage?.({ data: JSON.stringify(frame) }));
    const connection = new Connection({
      url: 'wss://quail.example/ws',
      confirm,
      socket: () => {
        const opened: WebSocketLike = {
          ...{ onopen: null, onmessage: null, onclose: null, onerror: null, close() {} },
          send(text) {
            const frame = JSON.parse(text);
            if (frame.kind === 'hello')
              return answer({ kind: 'ready', engine: { version: '1' }, capabilities: ['hub'], limits: {} });
            asked.push(frame);
            const { requestId } = frame;
            if (isFresh()) answer({ kind: 'reply', requestId, ok: true, result: { saved: true, applies: 'now' } });
            else answer({ kind: 'reply', requestId, ok: false, error: { code: 'needsPasskey', message: CONFIRM } });
          },
        };
        socket = opened;
        queueMicrotask(() => opened.onopen?.());
        return opened;
      },
      schedule: () => {},
    });
    connection.connect();
    return { connection, asked };
  }

  it('has the owner confirm, and asks the same again under another id', async () => {
    let isFresh = false;
    const confirm = vi.fn(async () => void (isFresh = true));
    const { connection, asked } = connected(confirm, () => isFresh);
    await expect(connection.request('config.set', SHARE)).resolves.toMatchObject({ saved: true });
    expect(confirm).toHaveBeenCalledOnce();
    expect(asked.map(({ method, params }) => ({ method, params }))).toEqual([
      { method: 'config.set', params: SHARE },
      { method: 'config.set', params: SHARE },
    ]);
    expect(new Set(asked.map((a) => a.requestId)).size).toBe(2);
  });

  it('asks the owner once for what was pressed together', async () => {
    let isFresh = false;
    const confirm = vi.fn(async () => {
      await new Promise((r) => setTimeout(r, 5));
      isFresh = true;
    });
    const { connection } = connected(confirm, () => isFresh);
    await Promise.all([
      connection.request('config.set', SHARE),
      connection.request('config.set', { ...SHARE, key: 'share.mail' }),
    ]);
    expect(confirm).toHaveBeenCalledOnce();
  });

  it('changes nothing when they do not, and says what was needed', async () => {
    const gaveUp = async () => {
      throw new DOMException('The operation either timed out or was not allowed.', 'NotAllowedError');
    };
    const { connection, asked } = connected(gaveUp, () => false);
    await expect(connection.request('config.set', SHARE)).rejects.toMatchObject({
      code: 'needsPasskey',
      message: CONFIRM,
    });
    expect(asked).toHaveLength(1);
  });

  it('says in its own words why there could be no check', async () => {
    const without = async () => {
      throw new Error('Add a passkey to this device first.');
    };
    const { connection } = connected(without, () => false);
    const said = connection.request('config.set', SHARE);
    await expect(said).rejects.toBeInstanceOf(RequestError);
    await expect(said).rejects.toMatchObject({ message: 'Add a passkey to this device first.' });
  });

  it('gives up when the engine still wants one after the check, rather than ask for ever', async () => {
    const confirm = vi.fn(async () => {});
    const { connection, asked } = connected(confirm, () => false);
    await expect(connection.request('config.set', SHARE)).rejects.toMatchObject({ code: 'needsPasskey' });
    expect(confirm).toHaveBeenCalledOnce();
    expect(asked).toHaveLength(2);
  });

  it('asks nothing again for whoever signed in after the owner signed out', async () => {
    const nextOwner = async () => {
      connection.signedOut();
      connection.connect();
    };
    const { connection, asked } = connected(nextOwner, () => asked.length > 1);
    await expect(connection.request('config.set', SHARE)).rejects.toMatchObject({ code: 'signedOut' });
    // The new sign-in is heard, and what the one before it wanted is not among what it asks.
    await connection.request('session.live', {});
    expect(asked.map((a) => a.method)).toEqual(['config.set', 'session.live']);
  });
});

describe('the check in a browser', () => {
  it('has the passkey sign what the server gave, and hands that back', async () => {
    const passkey = registered();
    const cookie = signedInWith(passkey);
    vi.stubGlobal('fetch', async (path: string, init: RequestInit) => {
      const { status, body } = await post(path, JSON.parse(String(init.body)), { cookie });
      return new Response(JSON.stringify(body), { status });
    });
    const get = vi.fn(async ({ publicKey }: { publicKey: PublicKeyCredentialRequestOptions }) => {
      expect(publicKey.userVerification).toBe('required');
      return passkey.credential(b64url(new Uint8Array(publicKey.challenge as ArrayBuffer)));
    });
    vi.stubGlobal('navigator', { credentials: { get } });
    await confirmWithPasskey();
    const page = await browser(cookie);
    expect(await page.ask('config.set', SHARE)).toMatchObject({ ok: true });
    page.close();
  });

  it('says where to do it when the page runs in the iPhone app, which has no passkeys', async () => {
    vi.stubGlobal('webkit', { messageHandlers: { quailApp: { postMessage() {} } } });
    vi.stubGlobal('fetch', vi.fn());
    await expect(confirmWithPasskey()).rejects.toThrow(/Safari/);
    expect(fetch).not.toHaveBeenCalled();
  });

  it('says so when the browser has no passkeys', async () => {
    vi.stubGlobal('navigator', {});
    vi.stubGlobal('fetch', vi.fn());
    await expect(confirmWithPasskey()).rejects.toThrow(/passkey/);
    expect(fetch).not.toHaveBeenCalled();
  });
});
