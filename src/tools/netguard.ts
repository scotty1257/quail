import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';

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
  if (embedsV4) return isPrivateV4([g[6] >> 8, g[6] & 255, g[7] >> 8, g[7] & 255].join('.'));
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

/**
 * Judge the next URL of a fetch: the first one, or where a redirect from `from` points. `inPrivate` says whether the
 * chain so far is inside local or private space the user approved. A private target is allowed only then. A public
 * target leaves that space, so a later redirect back into it is refused like a redirect from any public page.
 */
export function checkHop(to: URL, inPrivate: boolean, from?: URL): HopVerdict {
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
  return { ok: true, inPrivate: isPrivate && inPrivate };
}

/** The parts of fetching that touch the network, so tests can stub them. */
export interface Net {
  /** Every address a hostname resolves to. */
  resolve: (host: string) => Promise<string[]>;
  /** One HTTP request that doesn't follow redirects. */
  request: (url: URL, init: RequestInit) => Promise<Response>;
}

/** The real network: the system resolver (the one fetch uses, /etc/hosts included) and fetch itself. */
const systemNet: Net = {
  resolve: async (host) => (await lookup(host, { all: true })).map((a) => a.address),
  request: (url, init) => fetch(url, { ...init, redirect: 'manual' }),
};

/** Throws when a public-looking hostname resolves to a private address, naming the address the user could ask for. */
async function refusePrivateResolution(url: URL, net: Net): Promise<void> {
  const host = url.hostname.replace(/^\[|\]$/g, '');
  if (isIP(host)) return; // a literal was already judged by checkHop
  let addresses: string[];
  try {
    addresses = await net.resolve(host);
  } catch (e) {
    // Fail closed: if this lookup fails, fetch's own lookup must not be the one that decides where we connect.
    throw new Error(`Couldn't look up ${host}: ${(e as Error).message}`);
  }
  const hit = addresses.find(isPrivateAddress);
  if (hit === undefined) return;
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
  let from: URL | undefined;
  let inPrivate = opts.privateApproved;
  for (let redirects = 0; ; redirects++) {
    const hop = checkHop(to, inPrivate, from);
    if (!hop.ok) throw new FetchRefused(hop.error);
    inPrivate = hop.inPrivate;
    if (!inPrivate) await refusePrivateResolution(to, net);
    const r = await net.request(to, { ...init, redirect: 'manual' });
    const location = REDIRECT_STATUSES.has(r.status) ? r.headers.get('location') : null;
    if (!location) return r;
    await r.body?.cancel();
    if (redirects === MAX_REDIRECTS) throw new Error(`Too many redirects (more than ${MAX_REDIRECTS}) from ${url}.`);
    from = to;
    to = new URL(location, from);
  }
}
