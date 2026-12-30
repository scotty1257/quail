import {
  createCipheriv,
  createECDH,
  createPrivateKey,
  generateKeyPairSync,
  hkdfSync,
  type KeyObject,
  randomBytes,
  sign,
} from 'node:crypto';
import { note } from '../cli/print';
import { getDb } from '../store/db';
import { liveSignIn } from './passkeys';

/**
 * Web push from quail web to the owner's phone: RFC 8291 (the message's encryption) and RFC 8292 (VAPID, who sends it),
 * with node:crypto alone. Security-sensitive: the server calls the address a browser gave it, so only the push services
 * of Apple, Google and Mozilla are taken, and a push only opens the Assistant page. It carries no card, no button and
 * nothing the owner could allow from the lock screen.
 *
 * What is kept is the table `web_push` (src/store/db.ts): each subscription with the sign-in that made it, and in the
 * row whose endpoint is `vapid` the server's own key pair. A subscription goes when the push service says it is gone
 * (404, 410) and when its sign-in ends.
 */

/** What a push says: its two lines. Never a card's own words, which would stand on a locked phone. */
export interface PushNote {
  title: string;
  body: string;
}

/** A subscription as the browser's PushSubscription.toJSON() gives it: keys in base64url. */
export interface PushSubscriptionJson {
  endpoint: string;
  keys: { p256dh: string; auth: string };
}

/** The row of `web_push` that holds the VAPID key pair: no push service's endpoint looks like this. */
const VAPID_ROW = 'vapid';
/** The record size every push is sealed with (RFC 8188): one record holds the whole of it. */
const RECORD_SIZE = 4096;
/** How long a push service keeps a push for a phone that is off, in seconds: past this the card is old news. */
const PUSH_TTL_SECONDS = 60 * 60;
/** A push service that hasn't answered in this long is given up on for this push. */
const SEND_TIMEOUT_MS = 10_000;
/** How long a VAPID token is good for. RFC 8292 allows up to a day. */
const VAPID_TOKEN_SECONDS = 12 * 60 * 60;
/** The subscriptions kept at once: the owner's phones and browsers. More is refused, never added unbounded. */
export const MAX_SUBSCRIPTIONS = 10;
/** The longest endpoint taken. Apple's, Google's and Mozilla's are a few hundred characters. */
const MAX_ENDPOINT = 1000;

/** The marker of Apple's declarative web push (WebKit): the system shows the notification without a service worker. */
const DECLARATIVE = 8030;

/**
 * Whether a push may be sent to this address: https, on the default port, without a name or password, at a push
 * service of Apple (`*.push.apple.com`), Google (`fcm.googleapis.com`) or Mozilla (`updates.push.services.mozilla.com`).
 * So nobody who signed in, or took a cookie, can have the server call another address. Anything that can't be read as
 * such a URL is refused.
 */
export function pushEndpointAllowed(endpoint: unknown): endpoint is string {
  if (typeof endpoint !== 'string' || endpoint.length > MAX_ENDPOINT) return false;
  let url: URL;
  try {
    url = new URL(endpoint);
  } catch {
    return false;
  }
  if (url.protocol !== 'https:' || url.port !== '' || url.username !== '' || url.password !== '') return false;
  const host = url.hostname;
  return (
    /^[a-z0-9-]+(\.[a-z0-9-]+)*\.push\.apple\.com$/.test(host) ||
    host === 'fcm.googleapis.com' ||
    host === 'updates.push.services.mozilla.com'
  );
}

/**
 * The browser's keys, decoded, when they are what RFC 8291 needs: an uncompressed P-256 point on the curve, and a
 * 16-byte secret. Undefined for anything else.
 */
function clientKeys(keys: { p256dh: string; auth: string }): { p256dh: Buffer; auth: Buffer } | undefined {
  const p256dh = Buffer.from(keys.p256dh, 'base64url');
  const auth = Buffer.from(keys.auth, 'base64url');
  if (p256dh.length !== 65 || p256dh[0] !== 0x04 || auth.length !== 16) return undefined;
  try {
    // Throws for a point that is not on the curve.
    const probe = createECDH('prime256v1');
    probe.generateKeys();
    probe.computeSecret(p256dh);
  } catch {
    return undefined;
  }
  return { p256dh, auth };
}

/**
 * Seals `text` for one browser (RFC 8291 section 3.4, in the aes128gcm coding of RFC 8188): a header with the salt, the
 * record size and the sender's public key, then the text with its padding delimiter, encrypted. `salt` and
 * `senderPrivate` are random for each push; the tests pass those of RFC 8291 appendix A. AES-128-GCM and P-256 are
 * what the RFC fixes, and what every push service decrypts: another cipher or curve would reach no phone.
 */
export function seal(
  text: string,
  to: { p256dh: Buffer; auth: Buffer },
  salt: Buffer = randomBytes(16),
  senderPrivate?: Buffer,
): Buffer {
  const me = createECDH('prime256v1');
  if (senderPrivate) me.setPrivateKey(senderPrivate);
  else me.generateKeys();
  const sender = me.getPublicKey();
  const keyInfo = Buffer.concat([Buffer.from('WebPush: info\0'), to.p256dh, sender]);
  const ikm = Buffer.from(hkdfSync('sha256', me.computeSecret(to.p256dh), to.auth, keyInfo, 32));
  const key = Buffer.from(hkdfSync('sha256', ikm, salt, 'Content-Encoding: aes128gcm\0', 16));
  const nonce = Buffer.from(hkdfSync('sha256', ikm, salt, 'Content-Encoding: nonce\0', 12));
  const cipher = createCipheriv('aes-128-gcm', key, nonce);
  const size = Buffer.alloc(4);
  size.writeUInt32BE(RECORD_SIZE);
  // 0x02: the delimiter of the last (and only) record, with no padding after it.
  const sealed = Buffer.concat([cipher.update(Buffer.concat([Buffer.from(text), Buffer.from([2])])), cipher.final()]);
  return Buffer.concat([salt, size, Buffer.from([sender.length]), sender, sealed, cipher.getAuthTag()]);
}

/** The server's VAPID key pair: the public key as the browser's applicationServerKey wants it, and the private one. */
export interface VapidKey {
  /** The uncompressed P-256 point, base64url. */
  publicKey: string;
  privateKey: KeyObject;
}

/** The server's VAPID key, made the first time it is asked for and kept in `web_push` from then on. */
export function vapidKey(now = Date.now()): VapidKey {
  const db = getDb();
  const row = db.prepare('SELECT p256dh, auth FROM web_push WHERE endpoint = ?').get(VAPID_ROW) as
    | { p256dh: string; auth: string }
    | undefined;
  if (row) return keyOf(row.p256dh, row.auth);
  const { privateKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const jwk = privateKey.export({ format: 'jwk' }) as { x: string; y: string; d: string };
  const publicKey = Buffer.concat([
    Buffer.from([4]),
    Buffer.from(jwk.x, 'base64url'),
    Buffer.from(jwk.y, 'base64url'),
  ]).toString('base64url');
  // OR IGNORE: two first requests at once keep the key the first one wrote, and both read that one back.
  db.prepare("INSERT OR IGNORE INTO web_push (endpoint, p256dh, auth, sign_in, made) VALUES (?, ?, ?, '', ?)").run(
    VAPID_ROW,
    publicKey,
    jwk.d,
    now,
  );
  return vapidKey(now);
}

function keyOf(publicKey: string, d: string): VapidKey {
  const point = Buffer.from(publicKey, 'base64url');
  const privateKey = createPrivateKey({
    key: {
      kty: 'EC',
      crv: 'P-256',
      x: point.subarray(1, 33).toString('base64url'),
      y: point.subarray(33).toString('base64url'),
      d,
    },
    format: 'jwk',
  });
  return { publicKey, privateKey };
}

/**
 * The Authorization header of RFC 8292 for a push to `endpoint`: a JWT signed with ES256 for the push service's origin,
 * and the public key it is checked with. `subject` is how the push service can reach whoever sends: the server's own
 * address.
 */
export function vapidAuthorization(endpoint: string, key: VapidKey, subject: string, now = Date.now()): string {
  const part = (o: Record<string, unknown>) => Buffer.from(JSON.stringify(o)).toString('base64url');
  const claims = { aud: new URL(endpoint).origin, exp: Math.floor(now / 1000) + VAPID_TOKEN_SECONDS, sub: subject };
  const unsigned = `${part({ typ: 'JWT', alg: 'ES256' })}.${part(claims)}`;
  const signature = sign('sha256', Buffer.from(unsigned), { key: key.privateKey, dsaEncoding: 'ieee-p1363' });
  return `vapid t=${unsigned}.${signature.toString('base64url')}, k=${key.publicKey}`;
}

/** The text of a push, in Apple's declarative form: the system shows it, and a tap opens `navigate`, nothing else. */
export function pushPayload(n: PushNote, origin: string): string {
  return JSON.stringify({
    web_push: DECLARATIVE,
    notification: { title: n.title, body: n.body, navigate: `${origin}/assistant` },
  });
}

/** Why a subscription is refused, ready to show; undefined when it was kept. */
export function subscribe(sub: unknown, signIn: string, now = Date.now()): string | undefined {
  const s = sub as Partial<PushSubscriptionJson> | undefined;
  if (!pushEndpointAllowed(s?.endpoint))
    return 'This browser asked for notifications through a service quail does not use.';
  const keys = s.keys;
  if (typeof keys?.p256dh !== 'string' || typeof keys.auth !== 'string' || !clientKeys(keys)) {
    return 'This browser sent keys quail cannot use. Turn notifications off and on again.';
  }
  dropEnded(now);
  const db = getDb();
  const others = db
    .prepare('SELECT COUNT(*) AS n FROM web_push WHERE endpoint <> ? AND endpoint <> ?')
    .get(VAPID_ROW, s.endpoint) as { n: number };
  if (others.n >= MAX_SUBSCRIPTIONS) {
    return `${MAX_SUBSCRIPTIONS} devices get quail's notifications already. Sign out on one you no longer use.`;
  }
  db.prepare(
    `INSERT INTO web_push (endpoint, p256dh, auth, sign_in, made) VALUES (?, ?, ?, ?, ?)
     ON CONFLICT (endpoint) DO UPDATE SET p256dh = excluded.p256dh, auth = excluded.auth, sign_in = excluded.sign_in,
       made = excluded.made, ok = NULL`,
  ).run(s.endpoint, keys.p256dh, keys.auth, signIn, now);
  return undefined;
}

/** Forgets a subscription, by its endpoint. It only takes away, so the owner's sign-in alone may. */
export function unsubscribe(endpoint: unknown): void {
  if (typeof endpoint !== 'string' || endpoint === VAPID_ROW) return;
  getDb().prepare('DELETE FROM web_push WHERE endpoint = ?').run(endpoint);
}

/** Forgets the subscriptions a sign-in made, as it signs out. */
export function dropSignIn(signIn: string): void {
  getDb().prepare('DELETE FROM web_push WHERE endpoint <> ? AND sign_in = ?').run(VAPID_ROW, signIn);
}

interface Subscription {
  endpoint: string;
  p256dh: string;
  auth: string;
  sign_in: string;
  ok: number | null;
  /** The passkey the sign-in that made it was made with; null when that wasn't recorded. */
  passkey: string | null;
}

/** Forgets every subscription whose sign-in ended (signed out, revoked, expired), and returns the rest. */
function dropEnded(now: number): Subscription[] {
  const db = getDb();
  const rows = db
    .prepare('SELECT endpoint, p256dh, auth, sign_in, ok FROM web_push WHERE endpoint <> ?')
    .all(VAPID_ROW) as unknown as Omit<Subscription, 'passkey'>[];
  const live: Subscription[] = [];
  for (const row of rows) {
    const signIn = liveSignIn(row.sign_in, now);
    if (signIn) live.push({ ...row, passkey: signIn.passkey });
    else db.prepare('DELETE FROM web_push WHERE endpoint = ?').run(row.endpoint);
  }
  return live;
}

/** How long ago a push that a service took still counts as a phone that can be rung (Doorbell.reaches). */
export const REACHED_MS = 14 * 24 * 60 * 60_000;

/** A phone that can be rung: the passkey its sign-in was made with (null when not recorded), and when it last took one. */
export interface PhoneReached {
  passkey: string | null;
  reached: number;
}

/**
 * The phones of live sign-ins that took a push in the last 14 days. The Mac reads them for `Doorbell.reaches`, and
 * counts only those whose passkey it believes (phone_keys): with none, Stop is not in the owner's pocket.
 */
export function phonesReached(now = Date.now()): PhoneReached[] {
  return dropEnded(now).flatMap(({ passkey, ok }) =>
    ok !== null && ok > now - REACHED_MS ? [{ passkey, reached: ok }] : [],
  );
}

/** How push sends, for the tests: `fetch`, and the clock. */
export interface PushOptions {
  /** The server's own address, the VAPID subject and where a tap leads. */
  origin: string;
  fetch?: typeof fetch;
  now?: () => number;
}

/**
 * Sends one push to every subscription of a live sign-in, each on its own: one service that fails stops no other.
 * Returns how many push services took it. A 404 or 410 drops that subscription; a redirect is not followed. The log
 * gets the service's host and status only, never the endpoint (an address of the owner's phone) or the text.
 */
export async function pushToAll(n: PushNote, o: PushOptions): Promise<number> {
  const now = o.now?.() ?? Date.now();
  const sent = await Promise.all(dropEnded(now).map((sub) => sendOne(sub, n, o, now)));
  return sent.filter(Boolean).length;
}

/** Sends one push to the subscription at `endpoint` alone, as pushToAll does; false when it has none or it failed. */
export async function pushToOne(endpoint: string, n: PushNote, o: PushOptions): Promise<boolean> {
  const now = o.now?.() ?? Date.now();
  const sub = dropEnded(now).find((s) => s.endpoint === endpoint);
  return sub ? sendOne(sub, n, o, now) : false;
}

async function sendOne(sub: Subscription, n: PushNote, o: PushOptions, now: number): Promise<boolean> {
  // Asked again at the moment of sending: a row from before the list of services was narrowed is never called.
  const keys = clientKeys(sub);
  if (!pushEndpointAllowed(sub.endpoint) || !keys) {
    unsubscribe(sub.endpoint);
    return false;
  }
  const host = new URL(sub.endpoint).host;
  try {
    const res = await (o.fetch ?? fetch)(sub.endpoint, {
      method: 'POST',
      headers: {
        TTL: String(PUSH_TTL_SECONDS),
        Urgency: 'high',
        'Content-Encoding': 'aes128gcm',
        'Content-Type': 'application/octet-stream',
        Authorization: vapidAuthorization(sub.endpoint, vapidKey(now), o.origin, now),
      },
      body: new Uint8Array(seal(pushPayload(n, o.origin), keys)),
      redirect: 'error',
      signal: AbortSignal.timeout(SEND_TIMEOUT_MS),
    });
    if (res.status === 404 || res.status === 410) {
      unsubscribe(sub.endpoint);
      return false;
    }
    if (res.ok) {
      getDb().prepare('UPDATE web_push SET ok = ? WHERE endpoint = ?').run(now, sub.endpoint);
      return true;
    }
    note(`quail web: the push service at ${host} answered ${res.status}.`);
    return false;
  } catch {
    note(`quail web: the push service at ${host} could not be reached.`);
    return false;
  }
}
