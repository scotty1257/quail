import type { IncomingMessage, ServerResponse } from 'node:http';
import {
  generateAuthenticationOptions,
  generateRegistrationOptions,
  verifyAuthenticationResponse,
  verifyRegistrationResponse,
} from '@simplewebauthn/server';
import {
  deviceForToken,
  endSession,
  enrolmentLive,
  hashSecret,
  listPasskeys,
  newSecret,
  noteFresh,
  type Passkey,
  passkeyById,
  passkeyUsed,
  revokeDevice,
  revokePasskey,
  SESSION_DAYS,
  saveEnrolment,
  savePasskey,
  sessionDevice,
  sessionPasskey,
  signedInDevices,
  spendEnrolment,
  startSession,
} from './passkeys';
import { dropSignIn } from './push';

export interface AuthOptions {
  /** The page's origin, exactly as the browser sends it: https://quail.example. */
  origin: string;
  /** The WebAuthn relying party: the origin's host name. */
  rpId: string;
  /** The tests move the clock. */
  now?: () => number;
  /** The client's address for the rate limit. Default: the socket's peer (Fly's proxy sets Fly-Client-IP; see web.ts). */
  addressOf?: (req: IncomingMessage) => string;
}

/** The session cookie. `__Host-` makes the browser refuse it unless it is Secure, host-only and Path=/. */
export const COOKIE = '__Host-quail';

/** How long an enrolment link printed by `quail web enroll` works. */
const ENROL_MS = 10 * 60_000;
/** How long the browser has to answer a challenge. */
const CHALLENGE_MS = 5 * 60_000;
/** Auth requests allowed per address per minute. One sign-in is two requests. */
const ATTEMPTS_PER_MINUTE = 10;
/** A request body larger than this is refused unread: a WebAuthn response is a few kilobytes. */
const MAX_BODY_BYTES = 64 * 1024;
const DID_NOT_WORK = 'That passkey did not sign in. Try again.';
const NOT_SIGNED_IN = { error: 'Sign in with your passkey to do that.' };
/** The shape of every secret quail issues (newSecret): a cookie, bearer or enrolment token that isn't this is nobody. */
export const SECRET_SHAPE = /^[\w-]{20,100}$/;

/** A challenge handed to a browser, single use: the first verify that names it consumes it, pass or fail. */
interface Challenge {
  /** `fresh`: a check that the owner, who is signed in, is there. It signs nobody in. */
  kind: 'register' | 'login' | 'fresh';
  expires: number;
  /** For a registration: the enrolment token it was issued under, hashed, and the device name to save. */
  enrolment?: string;
  device?: string;
  /** For a check: the sign-in it was given to (signInOf), the only one it is good for. */
  signIn?: string;
}

const challenges = new Map<string, Challenge>();
const attempts = new WeakMap<AuthOptions, Map<string, number[]>>();

/**
 * A one-time link that lets a new device register a passkey for the next ten minutes. Registration is closed
 * otherwise, so the first passkey and every later device need someone at the server's command line. The token is in
 * the fragment so it never reaches a server log or a Referer header; the page sends it in the request body.
 */
export function enrolmentLink(o: AuthOptions): string {
  const token = newSecret();
  saveEnrolment(token, clock(o) + ENROL_MS);
  return `${o.origin}/enroll#${token}`;
}

/**
 * Serves /auth/*: passkey registration (with an enrolment token), sign-in and sign-out, and the check that somebody who
 * is signed in is the owner (fresh). True when the request was an auth route and has been answered. Every route checks
 * the Origin header against `o.origin` and counts toward the per-address limit; every failure answers with a status and
 * a sentence, never a partial sign-in.
 */
export async function handleAuth(req: IncomingMessage, res: ServerResponse, o: AuthOptions): Promise<boolean> {
  const path = (req.url ?? '').split('?')[0];
  if (!path.startsWith('/auth/')) return false;
  // Who am I: a same-origin GET (browsers send no Origin on it), answered from the cookie and nothing else. Both
  // answers are a 200 so a signed-out visit logs no failed request in the console; a missing, forged or unreadable
  // cookie is signedIn: false, and nothing else is served on the strength of this answer.
  if (path === '/auth/me' && req.method === 'GET') {
    const who = passkeyPrincipal(req, o);
    return answer(res, 200, who ? { signedIn: true, device: who.device } : { signedIn: false });
  }
  if (path === '/auth/devices' && req.method === 'GET') {
    const who = passkeyPrincipal(req, o);
    if (!who) return answer(res, 401, { error: 'Not signed in.' });
    const devices = signedInDevices(clock(o)).map((d) => ({ ...d, current: d.device === who.device }));
    return answer(res, 200, { passkeys: listPasskeys(), devices });
  }
  if (req.method !== 'POST') return answer(res, 405, { error: 'Use POST.' });
  if (req.headers.origin !== o.origin) return answer(res, 403, { error: 'This request came from another site.' });
  if (overLimitFor(req, o)) {
    return answer(res, 429, { error: 'Too many sign-in attempts. Wait a minute and try again.' });
  }
  const body = await readJson(req);
  if (body === undefined) return answer(res, 400, { error: 'The request body is not JSON.' });
  try {
    switch (path) {
      case '/auth/register/options':
        return await registerOptions(res, o, body);
      case '/auth/register/verify':
        return await registerVerify(res, o, body);
      case '/auth/login/options':
        return await loginOptions(res, o);
      case '/auth/login/verify':
        return await loginVerify(res, o, body);
      case '/auth/fresh/options':
        return await freshOptions(req, res, o);
      case '/auth/fresh/verify':
        return await freshVerify(req, res, o, body);
      case '/auth/logout':
        return logout(req, res);
      case '/auth/revoke':
        return revoke(req, res, o, body);
      default:
        return answer(res, 404, { error: 'No such sign-in step.' });
    }
  } catch {
    // The WebAuthn library throws on any check that fails (origin, challenge, signature, counter). All of them mean
    // the same thing to the person: it didn't work.
    return answer(res, 401, { error: DID_NOT_WORK });
  }
}

/**
 * Signs a device out everywhere (`{device}`) or removes a passkey and signs out what it signed in (`{passkey}`), for
 * someone signed in. The last passkey is refused, so the owner can't lock themselves out from a browser.
 */
function revoke(req: IncomingMessage, res: ServerResponse, o: AuthOptions, body: Record<string, unknown>) {
  if (!passkeyPrincipal(req, o)) return answer(res, 401, NOT_SIGNED_IN);
  if (typeof body.device === 'string' && body.device) {
    return answer(res, 200, { ended: revokeDevice(body.device) });
  }
  if (typeof body.passkey === 'string' && body.passkey) {
    const done = revokePasskey(body.passkey);
    if (done === 'unknown') return answer(res, 404, { error: 'No passkey has that id. Reload the page.' });
    if (done === 'last') {
      return answer(res, 409, {
        error: 'That is the last passkey. Enrol another device with quail web enroll first.',
      });
    }
    return answer(res, 200, { revoked: true });
  }
  return answer(res, 400, { error: 'Say which device or passkey to revoke.' });
}

/**
 * Who is making the request: the device of a live session cookie, else of a device bearer token. Undefined means
 * nobody, and the caller refuses. A malformed cookie or header is nobody, never an error.
 */
export function principalOf(req: IncomingMessage, o?: Pick<AuthOptions, 'now'>): Principal | undefined {
  const now = o?.now?.() ?? Date.now();
  const cookie = cookieValue(req.headers.cookie, COOKIE);
  if (cookie && SECRET_SHAPE.test(cookie)) {
    const device = sessionDevice(cookie, now);
    if (device) return { device, via: 'passkey' };
  }
  const bearer = /^Bearer ([\w-]+)$/.exec(req.headers.authorization ?? '')?.[1];
  if (bearer && SECRET_SHAPE.test(bearer)) {
    const device = deviceForToken(bearer);
    if (device) return { device, via: 'token' };
  }
  return undefined;
}

/**
 * Someone signed in. `passkey`: a browser with a session cookie, which may do anything. `token`: a device token from
 * quail remote login or quail web token, which may only sync memory (the /api/memory routes).
 */
export interface Principal {
  device: string;
  via: 'passkey' | 'token';
}

/** Signed in with a passkey: what running the engine, approving a device or revoking one takes. */
export function passkeyPrincipal(req: IncomingMessage, o?: Pick<AuthOptions, 'now'>): Principal | undefined {
  const who = principalOf(req, o);
  return who?.via === 'passkey' ? who : undefined;
}

/** A name for the sign-in behind a passkey principal's request, the same for each of its sockets: its cookie's hash. */
export function signInOf(req: IncomingMessage): string {
  return hashSecret(cookieValue(req.headers.cookie, COOKIE) ?? '');
}

async function registerOptions(res: ServerResponse, o: AuthOptions, body: Record<string, unknown>) {
  const token = typeof body.token === 'string' ? body.token : '';
  if (!enrolmentLive(token, clock(o))) return answer(res, 403, enrolmentRefused());
  const options = await generateRegistrationOptions({
    rpName: 'quail',
    rpID: o.rpId,
    userName: 'owner',
    userID: new TextEncoder().encode('quail-owner'),
    attestationType: 'none',
    authenticatorSelection: { residentKey: 'required', userVerification: 'required' },
  });
  challenges.set(options.challenge, {
    kind: 'register',
    expires: clock(o) + CHALLENGE_MS,
    enrolment: hashSecret(token),
    device: deviceName(body.device),
  });
  return answer(res, 200, options as unknown as Record<string, unknown>);
}

async function registerVerify(res: ServerResponse, o: AuthOptions, body: Record<string, unknown>) {
  const token = typeof body.token === 'string' ? body.token : '';
  if (!enrolmentLive(token, clock(o))) return answer(res, 403, enrolmentRefused());
  let issued: Challenge | undefined;
  const verified = await verifyRegistrationResponse({
    response: body.response as never,
    expectedChallenge: (c) => {
      issued = consume(c, 'register', o);
      return issued?.enrolment === hashSecret(token);
    },
    expectedOrigin: o.origin,
    expectedRPID: o.rpId,
    requireUserVerification: true,
  });
  if (!verified.verified || !issued) return answer(res, 401, { error: 'That passkey could not be registered.' });
  // Spent only now, by the one request that registered: a failed attempt leaves the link usable for a retry.
  if (!spendEnrolment(token, clock(o))) return answer(res, 403, enrolmentRefused());
  const { credential } = verified.registrationInfo;
  const device = issued.device ?? 'passkey';
  savePasskey(
    {
      id: credential.id,
      publicKey: credential.publicKey,
      counter: credential.counter,
      transports: credential.transports ?? [],
      device,
    },
    clock(o),
  );
  return signedIn(res, { id: credential.id, device }, o);
}

async function loginOptions(res: ServerResponse, o: AuthOptions) {
  // No allowCredentials: the passkey is discoverable, so the browser offers the owner's own without quail naming it.
  const options = await generateAuthenticationOptions({ rpID: o.rpId, userVerification: 'required' });
  challenges.set(options.challenge, { kind: 'login', expires: clock(o) + CHALLENGE_MS });
  return answer(res, 200, options as unknown as Record<string, unknown>);
}

async function loginVerify(res: ServerResponse, o: AuthOptions, body: Record<string, unknown>) {
  const passkey = await passkeyThatSigned(body, o, { kind: 'login' });
  if (typeof passkey === 'string') return answer(res, 401, { error: passkey });
  return signedIn(res, passkey, o);
}

/**
 * A challenge that shows the owner is there, for a browser that is signed in: a cookie is a thing that can be stolen,
 * and what lets data leave needs more than that (NEEDS_STRONG in src/engine/data.ts).
 */
async function freshOptions(req: IncomingMessage, res: ServerResponse, o: AuthOptions) {
  if (!passkeyPrincipal(req, o)) return answer(res, 401, NOT_SIGNED_IN);
  if (!sessionPasskey(cookieValue(req.headers.cookie, COOKIE) ?? '', clock(o))) {
    return answer(res, 409, { error: 'Add a passkey to this device first.' });
  }
  const options = await generateAuthenticationOptions({ rpID: o.rpId, userVerification: 'required' });
  challenges.set(options.challenge, { kind: 'fresh', expires: clock(o) + CHALLENGE_MS, signIn: signInOf(req) });
  return answer(res, 200, options as unknown as Record<string, unknown>);
}

/** Notes that the owner confirmed. It starts no sign-in and sets no cookie: the one they have counts for more now. */
async function freshVerify(req: IncomingMessage, res: ServerResponse, o: AuthOptions, body: Record<string, unknown>) {
  if (!passkeyPrincipal(req, o)) return answer(res, 401, NOT_SIGNED_IN);
  const signIn = signInOf(req);
  const passkey = await passkeyThatSigned(body, o, { kind: 'fresh', signIn });
  if (typeof passkey === 'string') return answer(res, 401, { error: passkey });
  noteFresh(signIn, passkey.id, clock(o));
  return answer(res, 200, { confirmed: true });
}

/**
 * The registered passkey that signed the challenge quail gave out for this, or the sentence that says why it is none.
 * Throws, as the library does, when a check of the signature fails.
 */
async function passkeyThatSigned(
  body: Record<string, unknown>,
  o: AuthOptions,
  given: Pick<Challenge, 'kind' | 'signIn'>,
): Promise<Passkey | string> {
  const response = body.response as { id?: unknown } | undefined;
  const passkey = typeof response?.id === 'string' ? passkeyById(response.id) : undefined;
  if (!passkey) return 'That passkey is not registered here.';
  // The library refuses a counter that didn't go up (a cloned authenticator) unless both are zero, as synced
  // passkeys report; the single-use challenge is what stops a replay of those.
  const verified = await verifyAuthenticationResponse({
    response: body.response as never,
    expectedChallenge: (c) => {
      const issued = consume(c, given.kind, o);
      return issued !== undefined && issued.signIn === given.signIn;
    },
    expectedOrigin: o.origin,
    expectedRPID: o.rpId,
    credential: { id: passkey.id, publicKey: passkey.publicKey as never, counter: passkey.counter },
    requireUserVerification: true,
  });
  // Looked up again: it may have been removed while the signature was being checked.
  if (!verified.verified || !passkeyById(passkey.id)) return DID_NOT_WORK;
  passkeyUsed(passkey.id, verified.authenticationInfo.newCounter, clock(o));
  return passkey;
}

/** Ends this sign-in, and with it the push subscriptions it made: a phone signed out is rung no more. */
function logout(req: IncomingMessage, res: ServerResponse) {
  const cookie = cookieValue(req.headers.cookie, COOKIE);
  if (cookie && SECRET_SHAPE.test(cookie)) {
    endSession(cookie);
    dropSignIn(hashSecret(cookie));
  }
  res.setHeader('Set-Cookie', `${COOKIE}=; HttpOnly; Secure; SameSite=Strict; Path=/; Max-Age=0`);
  return answer(res, 200, { signedOut: true });
}

function signedIn(res: ServerResponse, passkey: { id: string; device: string }, o: AuthOptions) {
  const id = startSession(passkey.device, clock(o), passkey.id);
  const maxAge = SESSION_DAYS * 24 * 60 * 60;
  res.setHeader('Set-Cookie', `${COOKIE}=${id}; HttpOnly; Secure; SameSite=Strict; Path=/; Max-Age=${maxAge}`);
  return answer(res, 200, { device: passkey.device });
}

/** Takes a challenge out of the table: it is good once, for its kind, before it expires. */
function consume(challenge: string, kind: Challenge['kind'], o: AuthOptions): Challenge | undefined {
  const found = challenges.get(challenge);
  challenges.delete(challenge);
  for (const [c, v] of challenges) if (v.expires <= clock(o)) challenges.delete(c);
  if (!found || found.kind !== kind || found.expires <= clock(o)) return undefined;
  return found;
}

/**
 * Counts a request against its address, sharing the /auth/* allowance; true when the address has used up its minute.
 * For the sign-in step that lives under /api (the iPhone app's redeem), so it can't be used to guess without limit.
 */
export function overLimitFor(req: IncomingMessage, o: AuthOptions): boolean {
  return overLimit(o, addressOf(req, o));
}

/** Counts this request against its address; true when the address has used up its minute. */
function overLimit(o: AuthOptions, address: string): boolean {
  let byAddress = attempts.get(o);
  if (!byAddress) {
    byAddress = new Map();
    attempts.set(o, byAddress);
  }
  const now = clock(o);
  const recent = (byAddress.get(address) ?? []).filter((t) => now - t < 60_000);
  if (recent.length >= ATTEMPTS_PER_MINUTE) {
    byAddress.set(address, recent);
    return true;
  }
  recent.push(now);
  byAddress.set(address, recent);
  return false;
}

function addressOf(req: IncomingMessage, o: AuthOptions): string {
  return o.addressOf?.(req) ?? req.socket.remoteAddress ?? 'unknown';
}

/**
 * The body as a JSON object, or undefined when it is too big, cut off before its end (the client went away), not
 * JSON, or not an object. An empty body is {}. It never rejects.
 */
export async function readJson(
  req: IncomingMessage,
  maxBytes = MAX_BODY_BYTES,
): Promise<Record<string, unknown> | undefined> {
  const chunks: Buffer[] = [];
  let size = 0;
  try {
    for await (const chunk of req) {
      size += (chunk as Buffer).length;
      if (size > maxBytes) return undefined;
      chunks.push(chunk as Buffer);
    }
  } catch {
    return undefined;
  }
  const text = Buffer.concat(chunks).toString('utf8');
  if (text.trim() === '') return {};
  try {
    const json = JSON.parse(text);
    return typeof json === 'object' && json !== null && !Array.isArray(json) ? json : undefined;
  } catch {
    return undefined;
  }
}

export function cookieValue(header: string | undefined, name: string): string | undefined {
  for (const part of (header ?? '').split(';')) {
    const eq = part.indexOf('=');
    if (eq > 0 && part.slice(0, eq).trim() === name) return part.slice(eq + 1).trim();
  }
  return undefined;
}

/** A short device label from the enrolment page ("iPhone"), or a plain default. */
function deviceName(value: unknown): string {
  const name =
    typeof value === 'string'
      ? value
          .replace(/[^\p{L}\p{N} ._'-]/gu, '')
          .trim()
          .slice(0, 40)
      : '';
  return name || 'passkey';
}

function enrolmentRefused() {
  return {
    error: 'This enrolment link is missing, used or expired. Run quail web enroll on the server for a new one.',
  };
}

function clock(o: AuthOptions): number {
  return o.now?.() ?? Date.now();
}

/** Answers with JSON that nothing may cache, since it can hold a secret. */
export function answer(res: ServerResponse, status: number, body: Record<string, unknown>): true {
  res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }).end(JSON.stringify(body));
  return true;
}
