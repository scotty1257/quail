import { lookup } from 'node:dns/promises';
import { request as httpRequest, type IncomingMessage } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { isIP } from 'node:net';
import { Readable } from 'node:stream';
import { createBrotliDecompress, createGunzip, createInflate } from 'node:zlib';
import { unlessStopped } from '../util/within';

/**
 * Keeps fetch_url from reaching this machine or the local network without the user's OK. Network tools run without
 * asking by default, so a prompt-injected page could otherwise have the model read a local dev server, cloud metadata
 * at 169.254.169.254 or a LAN admin page, and the response would flow back into the model.
 *
 * - A URL whose host is local or private asks, in every mode (fetch_url's alwaysAsk uses isPrivateHost).
 * - At fetch time, a public-looking name that resolves to a private address is refused, and redirects are followed
 *   by hand so that a public page can't bounce the fetch into private space.
 */

/** The approval reason fetch_url gives for a local or private target. */
export const PRIVATE_TARGET = 'reaches a local or private network address';

/**
 * Thrown when the guard turns a fetch down (a private target, a redirect into private space, a name that resolves to a
 * private address, a non-http URL), so callers can tell a refusal from a network error without reading the message.
 */
export class FetchRefused extends Error {}

/** Redirects followed before giving up (fetch's own limit is 20). */
const MAX_REDIRECTS = 5;

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

/** IPv4 ranges that reach this machine or a private network, as [base, prefix length]. */
const PRIVATE_V4: [string, number][] = [
  ['0.0.0.0', 8], // "this network": connecting to 0.0.0.0 reaches this machine on Linux and macOS
  ['10.0.0.0', 8],
  ['100.64.0.0', 10], // carrier-grade NAT, also Tailscale's address space
  ['127.0.0.0', 8],
  ['169.254.0.0', 16], // link-local, where cloud metadata services listen
  ['172.16.0.0', 12],
  ['192.168.0.0', 16],
];

/** Name suffixes that only resolve locally: RFC 6761 localhost and .test, mDNS .local, and the private-use TLDs. */
const PRIVATE_SUFFIXES = ['localhost', 'local', 'internal', 'home.arpa', 'test'];

const v4ToInt = (ip: string) => ip.split('.').reduce((n, octet) => n * 256 + Number(octet), 0);

function isPrivateV4(ip: string): boolean {
  const n = v4ToInt(ip);
  return PRIVATE_V4.some(([base, bits]) => {
    const size = 2 ** (32 - bits);
    return Math.floor(n / size) === Math.floor(v4ToInt(base) / size);
  });
}

/** The eight 16-bit groups of a valid IPv6 address, with any zone id dropped and a trailing dotted IPv4 expanded. */
function v6Groups(ip: string): number[] {
  const groups = (part: string) =>
    part
      ? part.split(':').flatMap((g) => {
          if (!g.includes('.')) return [Number.parseInt(g, 16)];
          const n = v4ToInt(g);
          return [Math.floor(n / 65536), n % 65536];
        })
      : [];
  const [head, tail] = ip.replace(/%.*$/, '').split('::');
  const h = groups(head);
  if (tail === undefined) return h;
  const t = groups(tail);
  return [...h, ...new Array(8 - h.length - t.length).fill(0), ...t];
}

function isPrivateV6(ip: string): boolean {
  const g = v6Groups(ip);
  const zero = (from: number, to: number) => g.slice(from, to).every((x) => x === 0);
  // IPv4-mapped (::ffff:a.b.c.d), IPv4-compatible (::a.b.c.d, which covers :: and ::1, since both land in 0.0.0.0/8)
  // and NAT64 (64:ff9b::a.b.c.d) addresses carry an IPv4 address in their last 32 bits: judge that one.
  const embedsV4 = (zero(0, 5) && (g[5] === 0xffff || g[5] === 0)) || (g[0] === 0x64 && g[1] === 0xff9b && zero(2, 6));
  const v4 = (hi: number, lo: number) => [hi >> 8, hi & 255, lo >> 8, lo & 255].join('.');
  if (embedsV4) return isPrivateV4(v4(g[6], g[7]));
  // 6to4 (2002:AABB:CCDD::/48) routes to the IPv4 address AA.BB.CC.DD; Teredo (2001:0::/32) to its client's address,
  // stored inverted in the last 32 bits. Either can reach a private address through a relay.
  if (g[0] === 0x2002) return isPrivateV4(v4(g[1], g[2]));
  if (g[0] === 0x2001 && g[1] === 0) return isPrivateV4(v4(g[6] ^ 0xffff, g[7] ^ 0xffff));
  return (
    (g[0] & 0xffc0) === 0xfe80 || // link-local fe80::/10
    (g[0] & 0xffc0) === 0xfec0 || // deprecated site-local fec0::/10, still routed on some LANs
    (g[0] & 0xfe00) === 0xfc00 // unique-local fc00::/7
  );
}

/**
 * True when an IP address is on this machine or a private network. Takes resolved addresses (a zone id such as
 * `%en0` is fine) and URL hosts (`[::1]`). Anything that isn't an address counts as private, so a caller that passes
 * garbage asks rather than lets it through.
 */
export function isPrivateAddress(ip: string): boolean {
  const bare = ip.replace(/^\[|\]$/g, '');
  const version = isIP(bare);
  if (version === 4) return isPrivateV4(bare);
  if (version === 6) return isPrivateV6(bare);
  return true;
}

/**
 * True when a URL host names this machine or a private network: localhost, a private IP literal, a single-label name
 * such as `intranet`, or a name under .local and the other local-only suffixes. Pass `new URL(…).hostname`: WHATWG
 * parsing has already turned 2130706433, 0x7f.1 and 0177.0.0.1 into 127.0.0.1 and written IPv4-mapped IPv6 in hex.
 * A public-looking name can still resolve to a private address; guardedFetch checks that when it connects.
 */
export function isPrivateHost(hostname: string): boolean {
  let host = hostname
    .toLowerCase()
    .replace(/^\[|\]$/g, '')
    .replace(/\.$/, '');
  // A caller that skipped URL parsing may pass a raw spelling such as 0x7f.1; normalise it the way fetch would. One
  // the parser rejects (999.1.1.1) can't be fetched anyway, so it fails closed.
  if (!isIP(host) && /^[0-9a-fx.]+$/.test(host)) {
    try {
      host = new URL(`http://${host}/`).hostname;
    } catch {
      return true;
    }
  }
  if (isIP(host)) return isPrivateAddress(host);
  if (!host.includes('.')) return true;
  return PRIVATE_SUFFIXES.some((suffix) => host === suffix || host.endsWith(`.${suffix}`));
}

/** The verdict on one hop of a fetch: allowed (and whether the chain is still in approved private space), or why not. */
export type HopVerdict = { ok: true; inPrivate: boolean } | { ok: false; error: string };

/** Whether a URL hostname is this machine itself: localhost, ::1 or 127.x. */
function isLoopbackHost(host: string): boolean {
  const h = host.toLowerCase().replace(/^\[|\]$/g, '');
  return h === 'localhost' || h.endsWith('.localhost') || h === '::1' || (isIP(h) === 4 && h.startsWith('127.'));
}

/** Whether a redirect target is the place the user approved: the same host, or this machine under another name. */
const sameApprovedPlace = (to: URL, approved: URL) =>
  to.hostname === approved.hostname || (isLoopbackHost(to.hostname) && isLoopbackHost(approved.hostname));

/**
 * Judge the next URL of a fetch: the first one, or where a redirect from `from` points. `inPrivate` says whether the
 * chain so far is inside local or private space the user approved, and `approved` is the URL they approved. A private
 * target is allowed only then, and only on the approved host (or, from this machine, another name for it): the user
 * approved localhost:3000, not whatever it redirects to, such as a cloud metadata service at 169.254.169.254 or a
 * router at 10.0.0.1. A public target leaves private space, so a later redirect back into it is refused like a
 * redirect from any public page.
 */
export function checkHop(to: URL, inPrivate: boolean, from?: URL, approved?: URL): HopVerdict {
  if (to.protocol !== 'http:' && to.protocol !== 'https:')
    return {
      ok: false,
      error: from
        ? `Refused: ${from.host} redirected to ${to.href}, which isn't an http or https URL.`
        : `Refused: only http and https URLs can be fetched, not ${to.protocol}`,
    };
  const isPrivate = isPrivateHost(to.hostname);
  if (isPrivate && !inPrivate)
    return {
      ok: false,
      error: from
        ? `Refused: ${from.host} redirected to ${to.host}, a local or private network address. If the user wants that page, fetch ${to.href} directly so they can approve it.`
        : `Refused: ${to.host} is a local or private network address, and fetching it needs the user's approval.`,
    };
  if (isPrivate && from && approved && !sameApprovedPlace(to, approved))
    return {
      ok: false,
      error: `Refused: ${from.host} redirected to ${to.host}, another local or private address than the ${approved.host} the user approved. If the user wants that page, fetch ${to.href} directly so they can approve it.`,
    };
  return { ok: true, inPrivate: isPrivate && inPrivate };
}

/** The parts of fetching that touch the network, so tests can stub them. */
export interface Net {
  /** Every address a hostname resolves to. */
  resolve: (host: string) => Promise<string[]>;
  /**
   * One HTTP request that doesn't follow redirects. `pinned`, when set, is the address the connection must go to. It
   * is the address guardedFetch checked, so the name is not resolved again: a DNS answer that changed between the
   * check and the connection (DNS rebinding, TTL 0) could otherwise send the request to a private address. The Host
   * header and the TLS name still come from the URL.
   */
  request: (url: URL, init: RequestInit, pinned?: string) => Promise<Response>;
}

/** The real network: the system resolver (the one fetch uses, /etc/hosts included) and fetch or a pinned connection. */
export const systemNet: Net = {
  resolve: async (host) => (await lookup(host, { all: true })).map((a) => a.address),
  request: (url, init, pinned) =>
    pinned === undefined ? fetch(url, { ...init, redirect: 'manual' }) : pinnedRequest(url, init, pinned),
};

type PinnedLookupCallback = (
  err: Error | null,
  address: string | { address: string; family: number }[],
  family?: number,
) => void;

/** Status codes whose responses have no body, which the Response constructor insists on. */
const NULL_BODY_STATUSES = new Set([204, 304]);

/**
 * One request over node:http(s) that connects to `pinned` whatever DNS says. Its `lookup` answers with the pinned
 * address for the hostname, so the Host header and TLS SNI and certificate check still use the name. Redirects are not
 * followed here; guardedFetch does that. The abort signal rejects the request with its reason, as fetch does.
 */
function pinnedRequest(url: URL, init: RequestInit, pinned: string): Promise<Response> {
  const family = isIP(pinned);
  if (family === 0) return Promise.reject(new Error(`Can't connect to ${pinned}: not an IP address`));
  const method = init.method ?? 'GET';
  const body = init.body;
  if (body != null && typeof body !== 'string' && !(body instanceof Uint8Array))
    return Promise.reject(new Error('A pinned request can send only a string or byte body'));
  const { signal } = init;

  return new Promise<Response>((resolve, reject) => {
    // Node's lookup callback takes an array when options.all is set and a single address otherwise.
    const lookupPinned = (_host: string, options: { all?: boolean }, callback: PinnedLookupCallback) => {
      if (options.all) callback(null, [{ address: pinned, family }]);
      else callback(null, pinned, family);
    };
    const send = url.protocol === 'https:' ? httpsRequest : httpRequest;
    const req = send(
      url,
      { method, headers: Object.fromEntries(new Headers(init.headers)), lookup: lookupPinned },
      (res) => resolve(toResponse(res, method)),
    );
    req.on('error', reject);
    if (signal) {
      const abort = () => req.destroy(signal.reason);
      if (signal.aborted) abort();
      else signal.addEventListener('abort', abort, { once: true });
    }
    req.end(body);
  });
}

/** Wraps a node response as a web Response, so callers read it the way they read fetch's. */
function toResponse(res: IncomingMessage, method: string): Response {
  const status = res.statusCode ?? 502;
  const headers = new Headers();
  for (const [name, value] of Object.entries(res.headers)) {
    if (value !== undefined) headers.set(name, Array.isArray(value) ? value.join(', ') : value);
  }
  const noBody = method === 'HEAD' || NULL_BODY_STATUSES.has(status);
  if (noBody) res.resume();
  const decoded = noBody ? undefined : decodedBody(res, headers);
  return new Response(decoded ? (Readable.toWeb(decoded) as unknown as BodyInit) : null, {
    status,
    statusText: res.statusMessage ?? '',
    headers,
  });
}

/**
 * The body as fetch would hand it over: node:http doesn't undo Content-Encoding, and some servers compress whether
 * or not the request asked, so gzip, deflate and br are decoded here (and the headers that described the encoded
 * bytes dropped). Anything else is passed through as sent.
 */
function decodedBody(res: IncomingMessage, headers: Headers): Readable {
  const encoding = headers.get('content-encoding')?.trim().toLowerCase();
  const decoder =
    encoding === 'gzip' || encoding === 'x-gzip'
      ? createGunzip()
      : encoding === 'deflate'
        ? createInflate()
        : encoding === 'br'
          ? createBrotliDecompress()
          : undefined;
  if (!decoder) return res;
  headers.delete('content-encoding');
  headers.delete('content-length');
  res.on('error', (e) => decoder.destroy(e));
  return res.pipe(decoder);
}

/**
 * Throws when a public-looking hostname resolves to a private address, naming the address the user could ask for.
 * Otherwise returns the first address, which is the one the connection is pinned to; undefined for an IP literal.
 */
async function refusePrivateResolution(url: URL, net: Net): Promise<string | undefined> {
  const host = url.hostname.replace(/^\[|\]$/g, '');
  if (isIP(host)) return undefined; // a literal was already judged by checkHop
  let addresses: string[];
  try {
    addresses = await net.resolve(host);
  } catch (e) {
    // Fail closed: if this lookup fails, fetch's own lookup must not be the one that decides where we connect.
    throw new Error(`Couldn't look up ${host}: ${(e as Error).message}`);
  }
  const hit = addresses.find(isPrivateAddress);
  if (hit === undefined) {
    if (addresses.length === 0) throw new Error(`Couldn't look up ${host}: no address`);
    // The first address is the one the connection goes to (see Net.request), so it is the one returned as checked.
    return addresses[0].replace(/%.*$/, '');
  }
  const literal = new URL(url);
  const bare = hit.replace(/%.*$/, '');
  literal.hostname = isIP(bare) === 6 ? `[${bare}]` : bare;
  throw new FetchRefused(
    `Refused: ${host} resolves to ${hit}, a local or private network address. If the user wants this page, they can ask for ${literal.href} by its address, which asks for their approval.`,
  );
}

/**
 * fetch() for untrusted URLs. Redirects are followed by hand (at most MAX_REDIRECTS), and each hop is judged by
 * checkHop and, outside approved private space, by what its hostname resolves to. `privateApproved` says the user
 * approved the first URL if it is local or private (fetch_url's alwaysAsk asked them), so it may redirect within
 * local space. Other callers, such as grounding fetching search results, pass false.
 */
export async function guardedFetch(
  url: string,
  init: RequestInit,
  opts: { privateApproved: boolean; net?: Net },
): Promise<Response> {
  const net = opts.net ?? systemNet;
  let to = new URL(url);
  const approved = to;
  let from: URL | undefined;
  let inPrivate = opts.privateApproved;
  for (let redirects = 0; ; redirects++) {
    const hop = checkHop(to, inPrivate, from, approved);
    if (!hop.ok) throw new FetchRefused(hop.error);
    inPrivate = hop.inPrivate;
    // Outside approved private space the connection goes to the address checked here, not one resolved later.
    // The system's lookup can't be cancelled, so the wait for it is: by Stop, and by the caller's time limit.
    const stop = init.signal ?? undefined;
    const pinned = inPrivate ? undefined : await unlessStopped(stop, refusePrivateResolution(to, net));
    const r = await net.request(to, { ...init, redirect: 'manual' }, pinned);
    const location = REDIRECT_STATUSES.has(r.status) ? r.headers.get('location') : null;
    if (!location) return r;
    await r.body?.cancel();
    if (redirects === MAX_REDIRECTS) throw new Error(`Too many redirects (more than ${MAX_REDIRECTS}) from ${url}.`);
    from = to;
    to = new URL(location, from);
  }
}
