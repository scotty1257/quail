import { mkdtempSync } from 'node:fs';
import { createServer, request as httpRequest, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as store from '../src/store/db';
import { type ApiOptions, handleApi } from '../src/web/api';
import { forgetAppCodes } from '../src/web/applink';
import { type AuthOptions, COOKIE, overLimitFor, principalOf, SECRET_SHAPE } from '../src/web/auth';
import {
  issueDeviceToken,
  newSecret,
  revokePasskey,
  savePasskey,
  sessionPasskey,
  startSession,
} from '../src/web/passkeys';

const ORIGIN = 'https://quail.example';
/** RFC 7636 appendix B; the Swift tests use the same pair. */
const VERIFIER = 'dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk';
const CHALLENGE = 'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM';
const PASSKEY = 'mac-passkey';

let clock = Date.now();
let opts: AuthOptions;
let api: ApiOptions;
let server: Server;
let port = 0;

beforeEach(async () => {
  const data = mkdtempSync(join(tmpdir(), 'quail-applink-'));
  vi.stubEnv('QUAIL_DATA_DIR', data);
  vi.stubEnv('QUAIL_DB', join(data, 't.db'));
  store.closeDb();
  forgetAppCodes();
  clock = Date.now();
  opts = {
    origin: ORIGIN,
    rpId: 'quail.example',
    now: () => clock,
    addressOf: (req) => String(req.headers['x-test-address'] ?? 'local'),
  };
  api = { origin: ORIGIN, now: () => clock, overLimit: (r) => overLimitFor(r, opts) };
  server = createServer(async (req, res) => {
    if (await handleApi(req, res, api)) return;
    res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(principalOf(req, opts) ?? null));
  });
  await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok));
  port = (server.address() as AddressInfo).port;
});
afterEach(() => new Promise<void>((ok) => server.close(() => ok())));

interface Reply {
  status: number;
  body: Record<string, unknown>;
}

function post(path: string, body: unknown, headers: Record<string, string> = {}): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      { host: '127.0.0.1', port, path, method: 'POST', headers: { 'content-type': 'application/json', ...headers } },
      (res) => {
        let text = '';
        res.on('data', (c) => (text += c));
        res.on('end', () => resolve({ status: res.statusCode ?? 0, body: JSON.parse(text) }));
      },
    );
    req.on('error', reject);
    req.end(JSON.stringify(body));
  });
}

/** The cookie value of a session signed in with a registered passkey. */
function signedInCookie(): string {
  savePasskey({ id: PASSKEY, publicKey: new Uint8Array([1]), counter: 0, transports: [], device: 'Mac' }, clock);
  return startSession('Mac', clock, PASSKEY);
}

/** Asks for a code as the page does: from its own origin, with the session cookie. */
const askCode = (cookie: string, challenge: unknown = CHALLENGE, origin = ORIGIN) =>
  post('/api/app/code', { challenge }, { origin, cookie: `${COOKIE}=${cookie}` });

/** Redeems as the app does: no cookie and no Origin. */
const redeem = (code: unknown, verifier: unknown = VERIFIER, address = 'phone') =>
  post('/api/app/redeem', { code, verifier }, { 'x-test-address': address });

async function freshCode(): Promise<string> {
  const reply = await askCode(signedInCookie());
  expect(reply.status).toBe(200);
  return String(reply.body.code);
}

describe('POST /api/app/code', () => {
  it('a passkey session gets a code', async () => {
    const reply = await askCode(signedInCookie());
    expect(reply.status).toBe(200);
    expect(reply.body.code).toMatch(SECRET_SHAPE);
  });

  it('no cookie gets no code', async () => {
    const reply = await post('/api/app/code', { challenge: CHALLENGE }, { origin: ORIGIN });
    expect(reply.status).toBe(401);
    expect(reply.body.code).toBeUndefined();
  });

  it('a device token gets no code', async () => {
    const authorization = `Bearer ${issueDeviceToken('Mac', clock)}`;
    const reply = await post('/api/app/code', { challenge: CHALLENGE }, { authorization });
    expect(reply).toEqual({ status: 401, body: { error: 'Sign in with your passkey to sign the app in.' } });
  });

  it('another site gets no code', async () => {
    expect((await askCode(signedInCookie(), CHALLENGE, 'https://evil.example')).status).toBe(403);
  });

  it('a challenge that is not 43 base64url characters is refused', async () => {
    const cookie = signedInCookie();
    const wrong = [
      '',
      CHALLENGE.slice(1),
      `${CHALLENGE}A`,
      'a b',
      `${CHALLENGE.slice(1)}+`,
      `${CHALLENGE}\n`,
      43,
      null,
    ];
    for (const challenge of wrong) expect((await askCode(cookie, challenge)).status).toBe(400);
  });

  it('a session with no recorded passkey is refused', async () => {
    const reply = await askCode(startSession('Mac', clock));
    expect(reply.status).toBe(409);
    expect(reply.body.error).toMatch(/sign out and sign in again/i);
  });

  it('a sixth waiting code is refused', async () => {
    const cookie = signedInCookie();
    for (let i = 0; i < 5; i++) expect((await askCode(cookie)).status).toBe(200);
    expect((await askCode(cookie)).status).toBe(429);
    clock += 60_001;
    expect((await askCode(cookie)).status).toBe(200);
  });
});

describe('POST /api/app/redeem', () => {
  it('the verifier redeems the code for an iPhone app session', async () => {
    const reply = await redeem(await freshCode());
    expect(reply.status).toBe(200);
    expect(reply.body.maxAge).toBe(30 * 86400);
    const session = String(reply.body.session);
    const who = await post('/whoami', {}, { cookie: `__Host-quail=${session}` });
    expect(who.body).toEqual({ device: 'iPhone app', via: 'passkey' });
    expect(sessionPasskey(session, clock)).toBe(PASSKEY);
  });

  it('a wrong verifier is refused and spends the code', async () => {
    const code = await freshCode();
    expect((await redeem(code, newSecret())).status).toBe(401);
    expect((await redeem(code)).status).toBe(401);
  });

  it('a code redeems once', async () => {
    const code = await freshCode();
    expect((await redeem(code)).status).toBe(200);
    expect((await redeem(code)).status).toBe(401);
  });

  it('a code older than 60 seconds is refused', async () => {
    const code = await freshCode();
    clock += 60_001;
    expect((await redeem(code)).status).toBe(401);
  });

  it('a code whose passkey was removed is refused', async () => {
    const code = await freshCode();
    // The last passkey can't be removed, so there is another.
    savePasskey({ id: 'other', publicKey: new Uint8Array([2]), counter: 0, transports: [], device: 'iPad' }, clock);
    expect(revokePasskey(PASSKEY)).toBe('revoked');
    expect((await redeem(code)).status).toBe(401);
  });

  it('a code or verifier of the wrong shape is refused', async () => {
    const code = await freshCode();
    for (const wrong of ['short', 'a'.repeat(101), 7]) {
      expect((await redeem(wrong)).status).toBe(401);
      expect((await redeem(code, wrong)).status).toBe(401);
    }
  });

  it('every redeem refusal says the same thing', async () => {
    const cookie = signedInCookie();
    const code = async () => (await askCode(cookie)).body.code;
    const spent = await code();
    await redeem(spent);
    const expired = await code();
    clock += 60_001;
    const refusals = [
      await redeem(expired),
      await redeem(spent),
      await redeem(newSecret()),
      await redeem(await code(), newSecret()),
      await redeem('short'),
      await redeem(await code(), 'short'),
    ];
    api = { ...api, overLimit: undefined };
    refusals.push(await redeem(await code()));
    const refused = { error: 'That sign-in code did not work. Start again from the Quail app.' };
    for (const reply of refusals) expect(reply).toEqual({ status: 401, body: refused });
  });

  it('the eleventh redeem in a minute from one address is refused', async () => {
    const code = await freshCode();
    for (let i = 0; i < 10; i++) expect((await redeem(newSecret())).status).toBe(401);
    expect((await redeem(code)).status).toBe(429);
    expect((await redeem(code, VERIFIER, 'elsewhere')).status).toBe(200);
  });

  it('redeem is refused when the server passes no limiter', async () => {
    const code = await freshCode();
    api = { ...api, overLimit: undefined };
    expect((await redeem(code)).status).toBe(401);
  });

  it('a redeem body over 1024 bytes is refused unread', async () => {
    const code = await freshCode();
    const reply = await post('/api/app/redeem', { code, verifier: VERIFIER, padding: 'x'.repeat(1024) });
    expect(reply.status).toBe(400);
    expect((await redeem(code)).status).toBe(200);
  });
});
