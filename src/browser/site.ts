import { isIP } from 'node:net';
import { isPrivateAddress, isPrivateHost } from '../tools/netguard';

/**
 * The rules of quail's browser that need no browser: which site an address belongs to, which addresses it may open,
 * and which requests of a page go through. Everything here fails closed: what can't be read or looked up is refused.
 */

/** One site as the owner says yes to it: an exact host and port, `www.` apart. */
export interface Site {
  /** What the yes is kept under, and what the question names: `example.com`, `example.com:8443`, `localhost:3000`. */
  key: string;
  /** A server on this Mac: localhost, 127.0.0.1, [::1] or a name under .localhost, all one site for each port. */
  local: boolean;
}

/** Whether a host as `URL` writes it is one of the names of this Mac that the browser may open. */
const isLoopback = (host: string) =>
  host === 'localhost' || host === '127.0.0.1' || host === '[::1]' || host.endsWith('.localhost');

/** A URL's host as it is compared: without the dot that may end a full name (`example.com.` is `example.com`). */
const hostOf = (url: URL) => url.hostname.replace(/\.$/, '');

/** The site of an http or https address; undefined for any other (`about:blank`, `chrome://settings`, no address). */
export function siteOf(address: string): Site | undefined {
  if (!URL.canParse(address)) return;
  const url = new URL(address);
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return;
  const host = hostOf(url);
  if (!host) return;
  const port = url.port || (url.protocol === 'https:' ? '443' : '80');
  if (isLoopback(host)) return { key: `localhost:${port}`, local: true };
  const bare = /^www\.[^.]+\./.test(host) ? host.slice('www.'.length) : host;
  return { key: port === '443' ? bare : `${bare}:${port}`, local: false };
}

/** Why the browser never opens `address`, whatever the owner allowed, as a sentence; undefined when it may. */
export function addressRefusal(address: string): string | undefined {
  if (!URL.canParse(address)) return `${JSON.stringify(address.slice(0, 200))} is not a web address.`;
  const url = new URL(address);
  if (url.protocol !== 'http:' && url.protocol !== 'https:')
    return `The browser opens http and https addresses only, not ${url.protocol}`;
  if (url.username || url.password) return 'Leave the user name and password out of the address.';
  const host = hostOf(url);
  if (!isLoopback(host) && isPrivateHost(host))
    return `${host} is on the local network, and of that the browser opens localhost only.`;
}

/** Where a host leads: anywhere on the internet, a server on this Mac by its name, a private address, or nowhere known. */
export type Reach = 'public' | 'local' | 'private' | 'unknown';

/** Looks a name up: its addresses, or a rejection. */
export type Resolve = (host: string) => Promise<string[]>;

/** How long an answer of the name server is used again: a page asks its few hosts for a hundred files. */
const LOOKUP_MS = 30_000;

/**
 * Tells where hosts lead, remembering names for LOOKUP_MS. A public-looking name counts by the addresses it has now:
 * one private address among them makes it private (Chrome picks one itself), and a name without any is unknown.
 */
export class HostReach {
  private known = new Map<string, { until: number; reach: Promise<Reach> }>();

  constructor(private resolve: Resolve) {}

  of(address: string): Promise<Reach> {
    if (!URL.canParse(address)) return Promise.resolve('unknown');
    const host = hostOf(new URL(address));
    if (isLoopback(host)) return Promise.resolve('local');
    if (!host || isPrivateHost(host)) return Promise.resolve('private');
    if (isIP(host.replace(/^\[|\]$/g, ''))) return Promise.resolve('public');
    const found = this.known.get(host);
    if (found && found.until > Date.now()) return found.reach;
    const reach = this.lookUp(host);
    this.known.set(host, { until: Date.now() + LOOKUP_MS, reach });
    return reach;
  }

  private async lookUp(host: string): Promise<Reach> {
    const addresses = await this.resolve(host).catch(() => []);
    if (!addresses.length) return 'unknown';
    return addresses.some(isPrivateAddress) ? 'private' : 'public';
  }
}

/** A request of a page, as far as the rules look at it. */
export interface PageRequest {
  url: string;
  reach: Reach;
  /** A page or a frame itself is asked for ('page' in the window, 'frame' inside one), not something it loads. */
  kind: 'page' | 'frame' | 'part';
  /**
   * The addresses of the document that asks and of every frame around it; for a frame's own page, of those around it;
   * for a whole page, of the one it starts from, or the address that redirected to it. Empty when quail can't tell who
   * asks (a service worker), and for a page that quail itself opens.
   */
  from: readonly string[];
  /** The addresses the request itself names as its origin (its Origin and Referer headers, which no page can forge). */
  says?: readonly string[];
  /** The asking frame showed a public page a moment ago, so the request may still be that one's. */
  wasPublic?: boolean;
  /** Whether the owner allowed a site, by its key. */
  allowed: (key: string) => boolean;
}

const isLocal = (address: string) => siteOf(address)?.local === true;

/** Why a request doesn't go out, as a phrase after the address and "which"; undefined when it may. */
export function requestRefusal(r: PageRequest): string | undefined {
  const site = siteOf(r.url);
  if (!site) return 'is not an http or https address';
  if (r.reach === 'private') return 'is on the local network';
  if (r.reach === 'unknown') return "couldn't be looked up";
  if (r.reach === 'public') return;
  const named = r.says?.length ? r.says : undefined;
  if (r.kind === 'page') {
    const byPublic = (named ? !named.every(isLocal) : r.wasPublic) || !r.from.every(isLocal);
    // It is there with a yes, or because the owner went there: its own links lead them on.
    const goesOn = r.from.length > 0 && r.from.every((from) => siteOf(from)?.key === site.key);
    if (!r.allowed(site.key) && (byPublic || !goesOn)) return NEEDS_YES;
    // The yes was for quail and its owner: a page from the internet could send that server a form of its own making.
    return byPublic ? OPENED_FROM_PUBLIC : undefined;
  }
  const known = r.from.length > 0 && r.from.every(isLocal);
  if (named ? !named.every(isLocal) : !known || r.wasPublic) return LOCAL_FROM_PUBLIC;
  if (r.from.length > 0 && !known) return LOCAL_FROM_PUBLIC;
}

/** What a refusal says when the address in it is one to go on with, which then has to be there as a whole. */
export const USE_OPEN = 'use open with that address';

const NEEDS_YES = `is a server on this Mac that the user hasn't allowed yet: ${USE_OPEN} to ask them`;
const OPENED_FROM_PUBLIC = `is a server on this Mac, and a page from the internet can't lead there: ${USE_OPEN}`;
const LOCAL_FROM_PUBLIC = "is a server on this Mac, and a page from the internet can't use those";
