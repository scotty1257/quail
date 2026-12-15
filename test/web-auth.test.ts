import { createHash, generateKeyPairSync, type KeyObject, randomBytes, sign } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { createServer, request as httpRequest, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { isoCBOR } from '@simplewebauthn/server/helpers';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as store from '../src/store/db';
import { type AuthOptions, enrolmentLink, handleAuth, principalOf } from '../src/web/auth';
import { deviceForToken, issueDeviceToken, startSession } from '../src/web/passkeys';

const ORIGIN = 'https://quail.example';
const RP_ID = 'quail.example';

let clock = Date.now();
let opts: AuthOptions;
let server: Server;
let port = 0;

beforeEach(async () => {
  const data = mkdtempSync(join(tmpdir(), 'quail-auth-'));
  vi.stubEnv('QUAIL_DATA_DIR', data);
  vi.stubEnv('QUAIL_DB', join(data, 't.db'));
  store.closeDb();
  clock = Date.now();
  opts = {
    origin: ORIGIN,
    rpId: RP_ID,
    now: () => clock,
    addressOf: (req) => String(req.headers['x-test-address'] ?? 'local'),
  };
  server = createServer(async (req, res) => {
    if (await handleAuth(req, res, opts)) return;
    const who = principalOf(req, opts);
    res.writeHead(who ? 200 : 401, { 'Content-Type': 'application/json' }).end(JSON.stringify(who ?? null));
  });
  await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok));
  port = (server.address() as AddressInfo).port;
});
afterEach(() => new Promise<void>((ok) => server.close(() => ok())));

interface Reply {
  status: number;
  body: Record<string, unknown>;
  cookie?: string;
}

/** A request with the browser's Origin (or another), a JSON body and an optional cookie. */
function call(path: string, body: unknown = {}, o: { origin?: string; cookie?: string; from?: string } = {}) {
  return new Promise<Reply>((resolve, reject) => {
    const payload = JSON.stringify(body);
    const req = httpRequest(
      {
        host: '127.0.0.1',
        port,
        path,
        method: path.startsWith('/auth/') ? 'POST' : 'GET',
        headers: {
          origin: o.origin ?? ORIGIN,
          'content-type': 'application/json',
          ...(o.cookie ? { cookie: o.cookie } : {}),
          ...(o.from ? { 'x-test-address': o.from } : {}),
        },
      },
      (res) => {
        let text = '';
        res.on('data', (c) => (text += c));
        res.on('end', () => {
          const setCookie = res.headers['set-cookie']?.[0];
          resolve({ status: res.statusCode ?? 0, body: text ? JSON.parse(text) : {}, cookie: setCookie });
        });
      },
    );
    req.on('error', reject);
    req.end(path.startsWith('/auth/') ? payload : undefined);
  });
}

const b64url = (b: Uint8Array) => Buffer.from(b).toString('base64url');
const sha256 = (b: Uint8Array | string) => createHash('sha256').update(b).digest();

/** A passkey on a fake authenticator: a P-256 key, a credential id and a signature counter. */
class Authenticator {
  readonly id = randomBytes(16);
  private readonly key: KeyObject;
  private readonly publicJwk: { x: string; y: string };
  counter = 0;

  constructor() {
    const pair = generateKeyPairSync('ec', { namedCurve: 'P-256' });
    this.key = pair.privateKey;
    this.publicJwk = pair.publicKey.export({ format: 'jwk' }) as { x: string; y: string };
  }

  private authData(withCredential: boolean): Buffer {
    const flags = 0x01 | 0x04 | (withCredential ? 0x40 : 0);
    const count = Buffer.alloc(4);
    count.writeUInt32BE(this.counter);
    const head = Buffer.concat([sha256(RP_ID), Buffer.from([flags]), count]);
    if (!withCredential) return head;
    const cose = isoCBOR.encode(
      new Map<number, number | Uint8Array>([
        [1, 2],
        [3, -7],
        [-1, 1],
        [-2, Buffer.from(this.publicJwk.x, 'base64url')],
        [-3, Buffer.from(this.publicJwk.y, 'base64url')],
      ]),
    );
    const len = Buffer.alloc(2);
    len.writeUInt16BE(this.id.length);
    return Buffer.concat([head, Buffer.alloc(16), len, this.id, Buffer.from(cose)]);
  }

  register(challenge: string, origin = ORIGIN) {
    const clientData = Buffer.from(JSON.stringify({ type: 'webauthn.create', challenge, origin, crossOrigin: false }));
    const attestation = isoCBOR.encode(
      new Map<string, unknown>([
        ['fmt', 'none'],
        ['attStmt', new Map()],
        ['authData', this.authData(true)],
      ]) as never,
    );
    return {
      id: b64url(this.id),
      rawId: b64url(this.id),
      type: 'public-key',
      response: {
        clientDataJSON: b64url(clientData),
        attestationObject: b64url(attestation),
        transports: ['internal'],
      },
      clientExtensionResults: {},
    };
  }

  /** An assertion for `challenge`; the counter goes up first, as a real authenticator's does. */
  assert(challenge: string, origin = ORIGIN) {
    this.counter += 1;
    const clientData = Buffer.from(JSON.stringify({ type: 'webauthn.get', challenge, origin, crossOrigin: false }));
    const authData = this.authData(false);
    const signature = sign('sha256', Buffer.concat([authData, sha256(clientData)]), this.key);
    return {
      id: b64url(this.id),
      rawId: b64url(this.id),
      type: 'public-key',
      response: {
        clientDataJSON: b64url(clientData),
        authenticatorData: b64url(authData),
        signature: b64url(signature),
      },
      clientExtensionResults: {},
    };
  }
}

const tokenOf = (link: string) => link.slice(link.indexOf('#') + 1);

async function enrol(device: Authenticator, token = tokenOf(enrolmentLink(opts))): Promise<Reply> {
  const options = await call('/auth/register/options', { token, device: 'laptop' });
  if (options.status !== 200) return options;
  const challenge = String(options.body.challenge);
  return call('/auth/register/verify', { token, response: device.register(challenge) });
}

async function login(device: Authenticator, from?: string): Promise<Reply> {
  const options = await call('/auth/login/options', {}, { from });
  if (options.status !== 200) return options;
  return call('/auth/login/verify', { response: device.assert(String(options.body.challenge)) }, { from });
}

const cookieValue = (setCookie: string | undefined) => setCookie?.split(';')[0] ?? '';

describe('passkey sign-in', () => {
  it('registers with a live enrolment token', async () => {
    const link = enrolmentLink(opts);
    expect(link).toMatch(/^https:\/\/quail\.example\/enroll#[\w-]{20,}$/);
    const done = await enrol(new Authenticator(), tokenOf(link));
    expect(done.status).toBe(200);
    expect(done.body).toMatchObject({ device: 'laptop' });
  });

  it('refuses registration without one, with a spent one and with an expired one', async () => {
    expect((await enrol(new Authenticator(), '')).status).toBe(403);
    expect((await enrol(new Authenticator(), 'made-up-token-that-was-never-issued')).status).toBe(403);
    const token = tokenOf(enrolmentLink(opts));
    expect((await enrol(new Authenticator(), token)).status).toBe(200);
    expect((await enrol(new Authenticator(), token)).status).toBe(403);
    const late = tokenOf(enrolmentLink(opts));
    clock += 11 * 60_000;
    expect((await enrol(new Authenticator(), late)).status).toBe(403);
  });

  it('logs in and sets a __Host- cookie', async () => {
    const device = new Authenticator();
    await enrol(device);
    const done = await login(device);
    expect(done.status).toBe(200);
    expect(done.cookie).toMatch(/^__Host-quail=[\w-]{20,}; /);
    for (const attr of ['HttpOnly', 'Secure', 'SameSite=Strict', 'Path=/']) expect(done.cookie).toContain(attr);
    const me = await call('/me', {}, { cookie: cookieValue(done.cookie) });
    expect(me).toMatchObject({ status: 200, body: { device: 'laptop' } });
    const out = await call('/auth/logout', {}, { cookie: cookieValue(done.cookie) });
    expect(out.status).toBe(200);
    expect((await call('/me', {}, { cookie: cookieValue(done.cookie) })).status).toBe(401);
  });

  it('refuses a replayed assertion (counter or challenge reuse)', async () => {
    const device = new Authenticator();
    await enrol(device);
    const options = await call('/auth/login/options');
    const assertion = device.assert(String(options.body.challenge));
    expect((await call('/auth/login/verify', { response: assertion })).status).toBe(200);
    expect((await call('/auth/login/verify', { response: assertion })).status).toBe(401);
    // A fresh challenge signed with a counter that went backwards is a cloned key.
    const again = await call('/auth/login/options');
    device.counter -= 1;
    expect((await call('/auth/login/verify', { response: device.assert(String(again.body.challenge)) })).status).toBe(
      401,
    );
  });

  it('refuses a wrong origin', async () => {
    const options = await call('/auth/login/options', {}, { origin: 'https://evil.example' });
    expect(options.status).toBe(403);
    const device = new Authenticator();
    await enrol(device);
    const fresh = await call('/auth/login/options');
    const signedElsewhere = device.assert(String(fresh.body.challenge), 'https://evil.example');
    expect((await call('/auth/login/verify', { response: signedElsewhere })).status).toBe(401);
  });

  it('an expired or unknown cookie is nobody', async () => {
    const device = new Authenticator();
    await enrol(device);
    const done = await login(device);
    expect((await call('/me', {}, { cookie: '__Host-quail=not-a-session' })).status).toBe(401);
    expect((await call('/me', {}, { cookie: 'garbage' })).status).toBe(401);
    clock += 31 * 24 * 60 * 60_000;
    expect((await call('/me', {}, { cookie: cookieValue(done.cookie) })).status).toBe(401);
  });

  it('a device token signs in a machine that has no browser', async () => {
    const token = issueDeviceToken('mac');
    const who = await new Promise<number>((resolve) => {
      httpRequest({ host: '127.0.0.1', port, path: '/me', headers: { authorization: `Bearer ${token}` } }, (res) =>
        resolve(res.statusCode ?? 0),
      ).end();
    });
    expect(who).toBe(200);
  });

  it('the eleventh attempt in a minute is 429', async () => {
    for (let i = 0; i < 10; i++) expect((await call('/auth/login/options', {}, { from: '10.0.0.1' })).status).toBe(200);
    expect((await call('/auth/login/options', {}, { from: '10.0.0.1' })).status).toBe(429);
    expect((await call('/auth/login/options', {}, { from: '10.0.0.2' })).status).toBe(200);
    clock += 61_000;
    expect((await call('/auth/login/options', {}, { from: '10.0.0.1' })).status).toBe(200);
  });
});

describe('the web.origin setting', () => {
  it('takes an https origin and refuses anything else', async () => {
    const { authOptionsFor } = await import('../src/cli/web');
    expect(authOptionsFor('https://quail.example')).toEqual({ origin: 'https://quail.example', rpId: 'quail.example' });
    expect(authOptionsFor('https://quail.example/')).toEqual({
      origin: 'https://quail.example',
      rpId: 'quail.example',
    });
    for (const bad of ['', 'http://quail.example', 'https://quail.example/app', 'quail.example']) {
      expect(typeof authOptionsFor(bad), bad).toBe('string');
    }
  });

  it('takes http://localhost too, which browsers treat as secure, for trying it on the Mac', async () => {
    const { authOptionsFor } = await import('../src/cli/web');
    expect(authOptionsFor('http://localhost:4318')).toEqual({ origin: 'http://localhost:4318', rpId: 'localhost' });
    for (const bad of ['http://127.0.0.1:4318', 'http://localhost.example', 'http://quail.localhost:4318']) {
      expect(typeof authOptionsFor(bad), bad).toBe('string');
    }
  });
});

describe('/auth/me', () => {
  const get = (cookie?: string) =>
    new Promise<Reply>((resolve) => {
      httpRequest({ host: '127.0.0.1', port, path: '/auth/me', headers: cookie ? { cookie } : {} }, (res) => {
        let text = '';
        res.on('data', (c) => (text += c));
        res.on('end', () => resolve({ status: res.statusCode ?? 0, body: text ? JSON.parse(text) : {} }));
      }).end();
    });

  it('says who is signed in with a 200 either way, so a signed-out visit logs no error', async () => {
    expect(await get()).toEqual({ status: 200, body: { signedIn: false } });
    const device = new Authenticator();
    await enrol(device);
    const done = await login(device);
    expect(await get(cookieValue(done.cookie))).toEqual({ status: 200, body: { signedIn: true, device: 'laptop' } });
  });

  it('treats a cookie it cannot read as signed out', async () => {
    for (const cookie of ['quail_session=forged', 'quail_session=', 'garbage', `${'x'.repeat(5000)}=1`]) {
      expect(await get(cookie), cookie).toEqual({ status: 200, body: { signedIn: false } });
    }
  });
});

describe('passkeys and devices', () => {
  const getDevices = (cookie?: string) =>
    new Promise<Reply>((resolve) => {
      httpRequest({ host: '127.0.0.1', port, path: '/auth/devices', headers: cookie ? { cookie } : {} }, (res) => {
        let text = '';
        res.on('data', (c) => (text += c));
        res.on('end', () => resolve({ status: res.statusCode ?? 0, body: text ? JSON.parse(text) : {} }));
      }).end();
    });

  it('lists passkeys and signed-in devices to someone signed in, and no secrets', async () => {
    expect((await getDevices()).status).toBe(401);
    const device = new Authenticator();
    await enrol(device);
    const cookie = cookieValue((await login(device)).cookie);
    issueDeviceToken('mac');
    const list = await getDevices(cookie);
    expect(list.status).toBe(200);
    expect(list.body.passkeys).toEqual([expect.objectContaining({ device: 'laptop', created: expect.any(Number) })]);
    expect(list.body.devices).toEqual(
      expect.arrayContaining([
        // Registering signs the device in, and so does the login after it.
        expect.objectContaining({ device: 'laptop', sessions: 2, tokens: 0, current: true }),
        expect.objectContaining({ device: 'mac', sessions: 0, tokens: 1, current: false }),
      ]),
    );
    expect(JSON.stringify(list.body)).not.toMatch(/hash|public_?key|[0-9a-f]{64}/i);
  });

  it("revokes a device's sign-ins and a passkey, but never the last passkey", async () => {
    const a = new Authenticator();
    const b = new Authenticator();
    await enrol(a);
    await enrol(b);
    const cookie = cookieValue((await login(a)).cookie);
    const token = issueDeviceToken('mac');
    clock += 61_000; // past the sign-in rate limit's minute, which these POSTs count toward
    expect((await call('/auth/revoke', { device: 'mac' })).status).toBe(401);
    expect((await call('/auth/revoke', { device: 'mac' }, { cookie, origin: 'https://evil.example' })).status).toBe(
      403,
    );
    expect((await call('/auth/revoke', { device: 'mac' }, { cookie })).status).toBe(200);
    expect(deviceForToken(token)).toBeUndefined();

    const [first, second] = (await getDevices(cookie)).body.passkeys as { id: string }[];
    expect((await call('/auth/revoke', { passkey: second.id }, { cookie })).status).toBe(200);
    const last = await call('/auth/revoke', { passkey: first.id }, { cookie });
    expect(last.status).toBe(409);
    expect(last.body.error).toMatch(/last passkey/i);
    expect((await call('/auth/revoke', {}, { cookie })).status).toBe(400);
  });

  it('removing a passkey signs out what it signed in, and nothing else, even under the same name', async () => {
    const kept = new Authenticator();
    const lost = new Authenticator();
    // Both are enrolled as "laptop": the name cannot say which sign-in belongs to which passkey.
    const keptRegistered = cookieValue((await enrol(kept)).cookie);
    const lostRegistered = cookieValue((await enrol(lost)).cookie);
    const keptSignedIn = cookieValue((await login(kept)).cookie);
    const lostSignedIn = cookieValue((await login(lost)).cookie);
    clock += 61_000; // past the sign-in rate limit's minute
    const removed = await call('/auth/revoke', { passkey: b64url(lost.id) }, { cookie: keptSignedIn });
    expect(removed.status).toBe(200);
    for (const cookie of [lostRegistered, lostSignedIn]) {
      expect((await call('/me', {}, { cookie })).status).toBe(401);
    }
    for (const cookie of [keptRegistered, keptSignedIn]) {
      expect((await call('/me', {}, { cookie })).status).toBe(200);
    }
  });

  it('removing a passkey signs out sessions saved before sessions recorded their passkey', async () => {
    const kept = new Authenticator();
    const lost = new Authenticator();
    await enrol(kept);
    const token = tokenOf(enrolmentLink(opts));
    const options = await call('/auth/register/options', { token, device: 'phone' });
    await call('/auth/register/verify', { token, response: lost.register(String(options.body.challenge)) });
    const old = (device: string) => `__Host-quail=${startSession(device, clock)}`;
    const oldPhone = old('phone');
    const oldLaptop = old('laptop');
    const cookie = cookieValue((await login(kept)).cookie);
    expect((await call('/auth/revoke', { passkey: b64url(lost.id) }, { cookie })).status).toBe(200);
    expect((await call('/me', {}, { cookie: oldPhone })).status).toBe(401);
    expect((await call('/me', {}, { cookie: oldLaptop })).status).toBe(200);
  });
});
