import { createDecipheriv, createECDH, createPublicKey, hkdfSync, randomBytes, verify } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as store from '../src/store/db';
import { hashSecret, startSession } from '../src/web/passkeys';
import {
  dropSignIn,
  MAX_SUBSCRIPTIONS,
  phonesReached,
  pushEndpointAllowed,
  pushPayload,
  pushToAll,
  seal,
  subscribe,
  vapidAuthorization,
  vapidKey,
} from '../src/web/push';

/*
 * Web push with node:crypto alone (src/web/push.ts): the encryption of RFC 8291 against its own example, VAPID's
 * signature (RFC 8292), the push services the server may call, and what is kept of a subscription and for how long.
 * No push leaves the test: every send goes to a fake fetch.
 */

const b = (s: string) => Buffer.from(s, 'base64url');

/** RFC 8291 appendix A, the example message. */
const RFC = {
  text: 'When I grow up, I want to be a watermelon',
  uaPublic: 'BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4',
  uaPrivate: 'q1dXpw3UpT5VOmu_cf_v6ih07Aems3njxI-JWgLcM94',
  auth: 'BTBZMqHH6r4Tts7J_aSIgg',
  salt: 'DGv6ra1nlYgDCS1FRnbzlw',
  asPrivate: 'yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw',
  body: 'DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A_yl95bQpu6cVPTpK4Mqgkf1CXztLVBSt2Ks3oZwbuwXPXLWyouBWLVWGNWQexSgSxsj_Qulcy4a-fN',
};

/** The browser's side of RFC 8291: opens a sealed push with the receiver's private key and auth secret. */
function open(body: Buffer, receiverPrivate: Buffer, auth: Buffer): string {
  const me = createECDH('prime256v1');
  me.setPrivateKey(receiverPrivate);
  const salt = body.subarray(0, 16);
  const idLength = body[20];
  const sender = body.subarray(21, 21 + idLength);
  const sealed = body.subarray(21 + idLength);
  const info = Buffer.concat([Buffer.from('WebPush: info\0'), me.getPublicKey(), sender]);
  const ikm = Buffer.from(hkdfSync('sha256', me.computeSecret(sender), auth, info, 32));
  const key = Buffer.from(hkdfSync('sha256', ikm, salt, 'Content-Encoding: aes128gcm\0', 16));
  const nonce = Buffer.from(hkdfSync('sha256', ikm, salt, 'Content-Encoding: nonce\0', 12));
  const decipher = createDecipheriv('aes-128-gcm', key, nonce);
  decipher.setAuthTag(sealed.subarray(-16));
  const plain = Buffer.concat([decipher.update(sealed.subarray(0, -16)), decipher.final()]);
  expect(plain.at(-1)).toBe(2);
  return plain.subarray(0, -1).toString();
}

describe('RFC 8291', () => {
  it('seals the example of appendix A byte for byte', () => {
    const body = seal(RFC.text, { p256dh: b(RFC.uaPublic), auth: b(RFC.auth) }, b(RFC.salt), b(RFC.asPrivate));
    expect(body.toString('base64url')).toBe(RFC.body);
  });

  it('a push sealed with a random salt and key opens with the receiver keys of the example', () => {
    const body = seal('{"web_push":8030}', { p256dh: b(RFC.uaPublic), auth: b(RFC.auth) });
    expect(body.subarray(0, 16).equals(b(RFC.salt))).toBe(false);
    expect(open(body, b(RFC.uaPrivate), b(RFC.auth))).toBe('{"web_push":8030}');
  });
});

let data = '';
const NOW = Date.UTC(2026, 11, 30, 9, 0);
const ORIGIN = 'https://quail.example';

beforeEach(() => {
  data = mkdtempSync(join(tmpdir(), 'quail-push-'));
  vi.stubEnv('QUAIL_DATA_DIR', data);
  vi.stubEnv('QUAIL_DB', join(data, 't.db'));
  store.closeDb();
});
afterEach(() => store.closeDb());

describe('VAPID', () => {
  it('signs an ES256 token for the push service, checked by the public key the browser was given', () => {
    const key = vapidKey(NOW);
    const header = vapidAuthorization('https://web.push.apple.com/QGuQyavXutnMH', key, ORIGIN, NOW);
    const [, token, k] = /^vapid t=([^,]+), k=(.+)$/.exec(header) ?? [];
    expect(k).toBe(key.publicKey);
    const [head, claims, signature] = token.split('.');
    expect(JSON.parse(b(head).toString())).toEqual({ typ: 'JWT', alg: 'ES256' });
    expect(JSON.parse(b(claims).toString())).toEqual({
      aud: 'https://web.push.apple.com',
      exp: NOW / 1000 + 12 * 3600,
      sub: ORIGIN,
    });
    const point = b(key.publicKey);
    const publicKey = createPublicKey({
      key: {
        kty: 'EC',
        crv: 'P-256',
        x: point.subarray(1, 33).toString('base64url'),
        y: point.subarray(33).toString('base64url'),
      },
      format: 'jwk',
    });
    const ok = verify(
      'sha256',
      Buffer.from(`${head}.${claims}`),
      { key: publicKey, dsaEncoding: 'ieee-p1363' },
      b(signature),
    );
    expect(ok).toBe(true);
  });

  it('makes the key once and keeps it in web_push, so every phone that subscribed stays reachable', () => {
    const first = vapidKey(NOW).publicKey;
    store.closeDb();
    expect(vapidKey(NOW + 1000).publicKey).toBe(first);
    expect(b(first)).toHaveLength(65);
    const tables = store
      .getDb()
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'web_push%'")
      .all();
    expect(tables).toEqual([{ name: 'web_push' }]);
  });
});

describe('the push services the server may call', () => {
  it.each([
    'https://web.push.apple.com/QGuQyavXutnMH',
    'https://api.push.apple.com/abc',
    'https://fcm.googleapis.com/fcm/send/abc',
    'https://updates.push.services.mozilla.com/wpush/v2/abc',
  ])('takes %s', (endpoint) => expect(pushEndpointAllowed(endpoint)).toBe(true));

  it.each([
    'http://web.push.apple.com/abc',
    'https://push.apple.com.example.com/abc',
    'https://evilpush.apple.com/abc',
    'https://push.apple.com/abc',
    'https://web.push.apple.com:8443/abc',
    'https://owner:pw@web.push.apple.com/abc',
    'https://fcm.googleapis.com.example.com/abc',
    'https://169.254.169.254/latest',
    'https://localhost/abc',
    'https://quail.example/api/doorbell/cards',
    'not a url',
    '',
    `https://web.push.apple.com/${'a'.repeat(1000)}`,
  ])('refuses %s', (endpoint) => expect(pushEndpointAllowed(endpoint)).toBe(false));

  it('refuses what is not a string', () => {
    for (const endpoint of [undefined, null, 42, { href: 'https://web.push.apple.com/x' }]) {
      expect(pushEndpointAllowed(endpoint)).toBe(false);
    }
  });
});

/** A browser's subscription: its own key pair and auth secret, at an endpoint of Apple's. */
function browser(name = 'phone') {
  const ecdh = createECDH('prime256v1');
  ecdh.generateKeys();
  const auth = randomBytes(16);
  return {
    ecdh,
    auth,
    sub: {
      endpoint: `https://web.push.apple.com/${name}`,
      keys: { p256dh: ecdh.getPublicKey().toString('base64url'), auth: auth.toString('base64url') },
    },
  };
}

/** A push service that answers each call with `status`, and keeps what it was sent. */
function pushService(status: (endpoint: string) => number = () => 201) {
  const sent: { endpoint: string; init: RequestInit }[] = [];
  const fetch = (async (endpoint: string, init: RequestInit) => {
    sent.push({ endpoint, init });
    return new Response(null, { status: status(endpoint) });
  }) as unknown as typeof globalThis.fetch;
  return { sent, fetch };
}

const signedIn = () => hashSecret(startSession('iPhone', NOW));
const rows = () => store.getDb().prepare("SELECT endpoint, ok FROM web_push WHERE endpoint <> 'vapid'").all();

describe('a subscription', () => {
  it('is refused for a push service quail does not use, or keys it cannot seal for', () => {
    const signIn = signedIn();
    const { sub } = browser();
    expect(subscribe({ ...sub, endpoint: 'https://example.com/push' }, signIn, NOW)).toMatch(
      /service quail does not use/,
    );
    expect(subscribe({ ...sub, keys: { ...sub.keys, auth: 'short' } }, signIn, NOW)).toMatch(/keys quail cannot use/);
    const offCurve = Buffer.alloc(65, 1);
    offCurve[0] = 4;
    expect(subscribe({ ...sub, keys: { ...sub.keys, p256dh: offCurve.toString('base64url') } }, signIn, NOW)).toMatch(
      /keys quail cannot use/,
    );
    expect(subscribe(undefined, signIn, NOW)).toBeDefined();
    expect(rows()).toEqual([]);
  });

  it('gets a push it can open: the declarative form, with two lines and the Assistant page, and no buttons', async () => {
    const phone = browser();
    expect(subscribe(phone.sub, signedIn(), NOW)).toBeUndefined();
    const service = pushService();
    const n = { title: 'Quail is waiting for you', body: 'An action needs your answer.' };
    expect(await pushToAll(n, { origin: ORIGIN, fetch: service.fetch, now: () => NOW })).toBe(1);
    const [{ endpoint, init }] = service.sent;
    expect(endpoint).toBe(phone.sub.endpoint);
    expect(init.redirect).toBe('error');
    const headers = init.headers as Record<string, string>;
    expect(headers['Content-Encoding']).toBe('aes128gcm');
    expect(headers.Authorization).toMatch(/^vapid t=.+, k=.+$/);
    const text = open(Buffer.from(init.body as Uint8Array), phone.ecdh.getPrivateKey(), phone.auth);
    expect(JSON.parse(text)).toEqual({
      web_push: 8030,
      notification: { ...n, navigate: `${ORIGIN}/assistant` },
    });
    expect(text).toBe(pushPayload(n, ORIGIN));
    expect(rows()).toEqual([{ endpoint: phone.sub.endpoint, ok: NOW }]);
    expect(phonesReached(NOW)).toEqual([{ passkey: null, reached: NOW }]);
    expect(phonesReached(NOW + 15 * 24 * 3600_000)).toEqual([]);
  });

  it.each([404, 410])('is dropped when the push service answers %i', async (status) => {
    subscribe(browser().sub, signedIn(), NOW);
    const service = pushService(() => status);
    expect(await pushToAll({ title: 't', body: 'b' }, { origin: ORIGIN, fetch: service.fetch, now: () => NOW })).toBe(
      0,
    );
    expect(rows()).toEqual([]);
  });

  it('is kept, and not marked reached, when the push service fails for a while', async () => {
    const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    const phone = browser('secret-phone-token');
    subscribe(phone.sub, signedIn(), NOW);
    const service = pushService(() => 503);
    await pushToAll(
      { title: 'Quail is waiting for you', body: 'b' },
      { origin: ORIGIN, fetch: service.fetch, now: () => NOW },
    );
    expect(rows()).toEqual([{ endpoint: phone.sub.endpoint, ok: null }]);
    const logged = stderr.mock.calls.map(([line]) => String(line)).join('');
    expect(logged).toContain('web.push.apple.com answered 503');
    expect(logged).not.toContain('secret-phone-token');
    expect(logged).not.toContain('Quail is waiting');
    stderr.mockRestore();
  });

  it('goes with its sign-in: signed out, or the session ended, it is never rung again', async () => {
    const first = signedIn();
    const second = signedIn();
    subscribe(browser('one').sub, first, NOW);
    subscribe(browser('two').sub, second, NOW);
    dropSignIn(first);
    store.getDb().prepare('DELETE FROM web_sessions WHERE hash = ?').run(second);
    const service = pushService();
    expect(await pushToAll({ title: 't', body: 'b' }, { origin: ORIGIN, fetch: service.fetch, now: () => NOW })).toBe(
      0,
    );
    expect(service.sent).toEqual([]);
    expect(rows()).toEqual([]);
  });

  it(`is refused past ${MAX_SUBSCRIPTIONS} devices, and one subscribing again replaces itself`, () => {
    const signIn = signedIn();
    for (let i = 0; i < MAX_SUBSCRIPTIONS; i++) expect(subscribe(browser(`p${i}`).sub, signIn, NOW)).toBeUndefined();
    expect(subscribe(browser('p0').sub, signIn, NOW)).toBeUndefined();
    expect(subscribe(browser('one-more').sub, signIn, NOW)).toMatch(/devices get quail's notifications already/);
    expect(rows()).toHaveLength(MAX_SUBSCRIPTIONS);
  });

  it('a row whose endpoint is no longer one quail calls is dropped, never called', async () => {
    const signIn = signedIn();
    subscribe(browser().sub, signIn, NOW);
    store.getDb().prepare("UPDATE web_push SET endpoint = 'https://example.com/x' WHERE endpoint <> 'vapid'").run();
    const service = pushService();
    await pushToAll({ title: 't', body: 'b' }, { origin: ORIGIN, fetch: service.fetch, now: () => NOW });
    expect(service.sent).toEqual([]);
    expect(rows()).toEqual([]);
  });
});
