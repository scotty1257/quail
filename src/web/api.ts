import type { IncomingMessage, ServerResponse } from 'node:http';
import { z } from 'zod';
import { type Episode, episodesSince, storeEpisode } from '../memory/episodes';
import { storedProfile } from '../memory/profile';
import { applyEvent, eventsAfter, MAX_SYNCED_TEXT, MEMORY_KINDS, type MemoryEvent } from '../store/memory';
import { issueAppCode, redeemAppCode, refuseAppCode } from './applink';
import { COOKIE, cookieValue, passkeyPrincipal, principalOf, readJson, SECRET_SHAPE } from './auth';
import { hashSecret, issueDeviceToken, newSecret } from './passkeys';

export interface ApiOptions {
  /** The page's origin, exactly as the browser sends it. */
  origin: string;
  /**
   * Runs the part of a request that touches the database. The server runs it in place; the sync tests run it against
   * the cloud's own database file in the same process (withDatabase). It is called to check who is asking, before the
   * body is read, and again for the route itself, after it.
   */
  inDb?: <T>(fn: () => T) => T;
  /** The tests move the clock. */
  now?: () => number;
  /**
   * Counts a request against its address; true when the address has used up its minute. Without it the iPhone app's
   * redeem is refused: that route needs no sign-in, so it is never served unlimited.
   */
  overLimit?: (req: IncomingMessage) => boolean;
}

/** A push larger than this is refused unread: 500 events of a few hundred bytes each fit easily. */
const MAX_BODY_BYTES = 4 * 1024 * 1024;
/** The body of a POST that needs no sign-in is a name or a secret or two, so anyone at all is read no further. */
const MAX_OPEN_BODY_BYTES = 1024;
/** The most events or episodes one request moves, each way. The Mac pushes and pulls in pages this size. */
export const SYNC_PAGE = 500;
/** How long a device link from `quail remote login` waits for the owner to approve it. */
const DEVICE_LINK_MS = 10 * 60_000;
/** Device links waiting at once. Starting one needs no sign-in, so they are capped rather than unbounded. */
const MAX_PENDING_LINKS = 5;

const id = z.string().min(1).max(100);
const record = z.object({
  id: z.number(),
  uid: id,
  text: z.string().max(MAX_SYNCED_TEXT),
  kind: z.enum(MEMORY_KINDS as [string, ...string[]]),
  source: z.enum(['user', 'auto', 'tool', 'import']),
  sessionId: z.string().max(200).nullable(),
  sensitive: z.boolean(),
  status: z.enum(['active', 'superseded', 'deleted']),
  supersededBy: id.nullable(),
  created: z.number(),
  updated: z.number(),
  lastUsed: z.number().nullable(),
  uses: z.number(),
});
const event = z
  .object({
    seq: z.number(),
    uid: id,
    memoryUid: id,
    op: z.enum(['add', 'edit', 'supersede', 'delete', 'restore']),
    at: z.number(),
    origin: z.string().min(1).max(100),
    record,
    synced: z.boolean(),
  })
  .refine((e) => e.record.uid === e.memoryUid, 'an event must describe its own memory');
const episode = z.object({
  sessionId: id,
  title: z.string().max(500),
  summary: z.string().max(4000),
  topics: z.array(z.string().max(100)).max(20),
  mode: z.string().max(20),
  cwd: z.string().max(1000),
  at: z.number(),
  // Refused when it is too long, never cut or left out: a cut one could not be read, and without it nothing would ask.
  label: z.string().max(100_000).nullish(),
});

/** A device link from `quail remote login`, waiting for the owner. Kept in memory: a restart cancels it. */
interface DeviceLink {
  device: string;
  /** The hash of the secret the command line polls with. */
  pollHash: string;
  expires: number;
  /** Set when the owner approves; handed to the poller once, then the link is gone. */
  token?: string;
}

const links = new Map<string, DeviceLink>();

/**
 * The POSTs anyone may send: the first and last steps of a device link, from a command line with no token yet, and the
 * iPhone app trading its one-time code for a session.
 */
const OPEN_POSTS = new Set(['/api/device/start', '/api/device/poll', '/api/app/redeem']);

/**
 * Serves /api/*: the memory the Mac syncs with (events, episodes, profile), the device link that gives the Mac its
 * token, and the iPhone app's sign-in (applink.ts). True when the request was an /api route and has been answered.
 * Memory routes need a device bearer token or a session cookie, asked for before the body is read; a POST carrying a
 * cookie must also come from the page's own origin. Every refusal is a status and a sentence; a malformed body is
 * refused whole, never applied in part.
 */
export async function handleApi(req: IncomingMessage, res: ServerResponse, o: ApiOptions): Promise<boolean> {
  const path = (req.url ?? '').split('?')[0];
  if (!path.startsWith('/api/')) return false;
  if (req.method !== 'GET' && req.method !== 'POST') return answer(res, 405, { error: 'Use GET or POST.' });
  if (req.method === 'POST' && crossSite(req, o))
    return answer(res, 403, { error: 'This request came from another site.' });
  const inDb = o.inDb ?? ((fn) => fn());
  // Refused before the body is read, so nobody can make the server take in a push it will only turn away.
  const open = req.method === 'POST' && OPEN_POSTS.has(path);
  if (!open && !inDb(() => principalOf(req, o))) return notSignedIn(res);
  const body = req.method === 'POST' ? await readJson(req, open ? MAX_OPEN_BODY_BYTES : MAX_BODY_BYTES) : {};
  if (body === undefined) return answer(res, 400, { error: 'The request body is not JSON, or is too big.' });
  const query = new URL(req.url ?? '/', 'http://quail').searchParams;
  return inDb(() => route(req, res, o, path, body, query));
}

function route(
  req: IncomingMessage,
  res: ServerResponse,
  o: ApiOptions,
  path: string,
  body: Record<string, unknown>,
  query: URLSearchParams,
): true {
  const now = o.now?.() ?? Date.now();
  // The device link's first and last steps come from a command line that has no token yet.
  if (path === '/api/device/start' && req.method === 'POST') return startLink(res, o, body, now);
  if (path === '/api/device/poll' && req.method === 'POST') return pollLink(res, body, now);
  if (path === '/api/app/redeem' && req.method === 'POST') return redeem(req, res, o, body, now);
  // Asked again: the sign-in may have been ended while the body was arriving.
  if (!principalOf(req, o)) return notSignedIn(res);
  const route = `${req.method} ${path}`;
  switch (route) {
    case 'GET /api/memory/events':
      return pullEvents(res, query);
    case 'POST /api/memory/events':
      return pushEvents(res, body);
    case 'GET /api/memory/episodes':
      return answer(res, 200, { episodes: episodesSince(count(query.get('since'), 0), SYNC_PAGE) });
    case 'POST /api/memory/episodes':
      return pushEpisodes(res, body);
    case 'GET /api/memory/profile': {
      const profile = storedProfile();
      return profile ? answer(res, 200, { ...profile }) : answer(res, 404, { error: 'No profile has been built yet.' });
    }
    // A device token only syncs memory: linking another device takes the owner, signed in with a passkey.
    case 'GET /api/device/pending':
      if (!passkeyPrincipal(req, o))
        return answer(res, 401, { error: 'Sign in with your passkey to approve a device.' });
      return pendingLink(res, query.get('code') ?? '', now);
    case 'POST /api/device/approve':
      if (!passkeyPrincipal(req, o))
        return answer(res, 401, { error: 'Sign in with your passkey to approve a device.' });
      return approveLink(res, body, now);
    case 'POST /api/app/code':
      if (!passkeyPrincipal(req, o))
        return answer(res, 401, { error: 'Sign in with your passkey to sign the app in.' });
      return issueAppCode(req, res, o, body, now);
    default:
      return answer(res, 404, { error: 'No such route.' });
  }
}

/** The iPhone app's redeem, behind the sign-in rate limit; refused outright when there is no limiter to count with. */
function redeem(
  req: IncomingMessage,
  res: ServerResponse,
  o: ApiOptions,
  body: Record<string, unknown>,
  now: number,
): true {
  if (!o.overLimit) return refuseAppCode(res);
  if (o.overLimit(req)) {
    return answer(res, 429, { error: 'Too many sign-in attempts. Wait a minute and try again.' });
  }
  return redeemAppCode(res, body, now);
}

function notSignedIn(res: ServerResponse): true {
  return answer(res, 401, { error: 'Not signed in. Run quail remote login again.' });
}

/** Events after the caller's cursor, in the server's order, and the cursor to ask from next. */
function pullEvents(res: ServerResponse, query: URLSearchParams): true {
  const after = count(query.get('after'), 0);
  const limit = Math.min(count(query.get('limit'), SYNC_PAGE), SYNC_PAGE);
  const events = eventsAfter(after, limit);
  return answer(res, 200, { events, next: events.at(-1)?.seq ?? after });
}

/** Applies pushed events in the order given; the server's journal order is the order they arrive in. */
function pushEvents(res: ServerResponse, body: Record<string, unknown>): true {
  const parsed = z.array(event).max(SYNC_PAGE).safeParse(body.events);
  if (!parsed.success) return answer(res, 400, { error: 'Those events are not in the shape quail sends.' });
  const accepted: string[] = [];
  const duplicates: string[] = [];
  for (const e of parsed.data) {
    const outcome = applyEvent({ ...(e as MemoryEvent), synced: true });
    (outcome === 'applied' ? accepted : duplicates).push(e.uid);
  }
  return answer(res, 200, { accepted, duplicates });
}

function pushEpisodes(res: ServerResponse, body: Record<string, unknown>): true {
  const parsed = z.array(episode).max(SYNC_PAGE).safeParse(body.episodes);
  if (!parsed.success) return answer(res, 400, { error: 'Those episodes are not in the shape quail sends.' });
  for (const e of parsed.data) storeEpisode(e as Episode);
  return answer(res, 200, { stored: parsed.data.length });
}

/**
 * Starts a device link: the command line keeps `secret` and polls with it; the owner opens `link`, signed in, and
 * approves. `check` is printed by the command line and shown on the page, so the owner can tell it is their own.
 */
function startLink(res: ServerResponse, o: ApiOptions, body: Record<string, unknown>, now: number): true {
  for (const [code, link] of links) if (link.expires <= now) links.delete(code);
  if (links.size >= MAX_PENDING_LINKS) {
    return answer(res, 429, { error: 'Too many device links are waiting. Try again in ten minutes.' });
  }
  const device = typeof body.device === 'string' ? body.device.trim().slice(0, 40) : '';
  if (!/^[\w .'-]+$/.test(device)) return answer(res, 400, { error: 'Name the device in letters and numbers.' });
  const code = newSecret();
  const secret = newSecret();
  links.set(hashSecret(code), { device, pollHash: hashSecret(secret), expires: now + DEVICE_LINK_MS });
  return answer(res, 200, { secret, link: `${o.origin}/approve#${code}`, check: checkWord(code) });
}

/** The device a link is for, so the approval page can name it. */
function pendingLink(res: ServerResponse, code: string, now: number): true {
  const link = liveLink(code, now);
  if (!link || link.token)
    return answer(res, 404, { error: 'That link has expired or was used. Run quail remote login again.' });
  return answer(res, 200, { device: link.device, check: checkWord(code) });
}

function approveLink(res: ServerResponse, body: Record<string, unknown>, now: number): true {
  const code = typeof body.code === 'string' ? body.code : '';
  const link = liveLink(code, now);
  if (!link || link.token)
    return answer(res, 404, { error: 'That link has expired or was used. Run quail remote login again.' });
  link.token = issueDeviceToken(link.device, now);
  return answer(res, 200, { approved: link.device });
}

/** 202 while the owner hasn't approved; the token once, when they have; 410 once the link is gone. */
function pollLink(res: ServerResponse, body: Record<string, unknown>, now: number): true {
  const secret = typeof body.secret === 'string' && SECRET_SHAPE.test(body.secret) ? body.secret : '';
  const pollHash = secret && hashSecret(secret);
  for (const [code, link] of links) {
    if (!pollHash || link.pollHash !== pollHash) continue;
    if (link.expires <= now) break;
    if (!link.token) return answer(res, 202, { waiting: true });
    links.delete(code);
    return answer(res, 200, { token: link.token, device: link.device });
  }
  return answer(res, 410, { error: 'That device link expired. Run quail remote login again.' });
}

function liveLink(code: string, now: number): DeviceLink | undefined {
  if (!SECRET_SHAPE.test(code)) return undefined;
  const link = links.get(hashSecret(code));
  return link && link.expires > now ? link : undefined;
}

/** Six letters derived from the link's code, shown in the terminal and on the approval page. */
function checkWord(code: string): string {
  return hashSecret(`check:${code}`).slice(0, 6).toUpperCase();
}

/**
 * A POST the server must refuse as cross-site: one with an Origin other than the page's, or one that carries the
 * session cookie without the page's Origin. A bearer request from the command line sends no cookie and needs none.
 */
function crossSite(req: IncomingMessage, o: ApiOptions): boolean {
  const origin = req.headers.origin;
  if (origin !== undefined) return origin !== o.origin;
  return cookieValue(req.headers.cookie, COOKIE) !== undefined;
}

/** A non-negative whole number from a query string, or the fallback. */
function count(value: string | null, fallback: number): number {
  const n = Number(value);
  return value !== null && Number.isSafeInteger(n) && n >= 0 ? n : fallback;
}

function answer(res: ServerResponse, status: number, body: Record<string, unknown>): true {
  res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }).end(JSON.stringify(body));
  return true;
}
