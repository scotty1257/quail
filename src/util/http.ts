import { readFileSync } from 'node:fs';

// package.json sits next to the bundle in dist/ and two levels up from src/, so try both.
function version(): string {
  for (const p of ['../package.json', '../../package.json']) {
    try {
      return (JSON.parse(readFileSync(new URL(p, import.meta.url), 'utf8')) as { version: string }).version;
    } catch {}
  }
  return '0.0.0';
}

/** The one User-Agent quail sends; the version comes from package.json so it never drifts. */
export const USER_AGENT = `quail/${version()} (local assistant)`;

/**
 * Whether a URL or `host:port` points at this machine: localhost, any 127.x address, ::1, or 0.0.0.0 (the
 * all-interfaces bind address, which connects locally). Only such a server can be started from here, and only such
 * a server is trusted to run without an API key. Anything that can't be parsed counts as remote.
 */
export function isLocalHost(host: string): boolean {
  try {
    const { hostname } = new URL(host.includes('://') ? host : `http://${host}`);
    if (['localhost', '[::1]', '0.0.0.0'].includes(hostname)) return true;
    return /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(hostname);
  } catch {
    return false;
  }
}

/** The parts of an address, which may be written without its scheme (`gpu-box:8080`); undefined for one that can't be read. */
function partsOf(address: string): URL | undefined {
  try {
    return new URL(address.includes('://') ? address : `http://${address}`);
  } catch {
    return undefined;
  }
}

/**
 * Whether an address holds a user name or a password, which can be a key. `fetch` refuses such an address before it
 * asks, in an error that quotes it, so quail says so itself and names the place for a key (signInAddressAdvice). One
 * that can't be read has an `@` for that reason too: a `/` in the password leaves half of it where the port goes.
 */
export function holdsSignIn(address: string): boolean {
  const parts = partsOf(address);
  return parts ? parts.username !== '' || parts.password !== '' : address.includes('@');
}

/**
 * Whether an address was cut short by a `/`, `?` or `#` in its password: what reads as its host and path is the name and
 * the password then. An `@` that starts a part of the path belongs to a name (`/@owner/server`), unless a host follows.
 */
const isCut = ({ pathname, search, hash }: URL) => /[^/]@|\/@[^/]*[.:]/.test(`${pathname}${search}${hash}`);

/** What stands in for an address that can't be read: it isn't repeated, as any part of it could be a key. */
const UNREADABLE = "an address quail can't read";

/**
 * A model server's address as quail shows it: scheme, host and path. A user name, a password and a query can each be a
 * key, and an error is kept in the conversation and read on every page that has it open. Every message that names a
 * provider's `baseUrl` or Ollama's `host` goes through here.
 */
export function shownAddress(address: string): string {
  const parts = partsOf(address);
  if (!parts || isCut(parts)) return UNREADABLE;
  const scheme = address.includes('://') ? `${parts.protocol}//` : '';
  return `${scheme}${parts.host}${parts.pathname.replace(/\/+$/, '')}`;
}

/**
 * An MCP server's address as quail shows it: scheme and host, and `/…` when there is more. Unlike a model server's, its
 * path is often the key itself.
 */
export function shownHost(address: string): string {
  try {
    const u = new URL(address);
    if (isCut(u)) return UNREADABLE;
    return `${u.protocol}//${u.host}${u.pathname !== '/' || u.search || u.hash ? '/…' : ''}`;
  } catch {
    return UNREADABLE;
  }
}

/**
 * An error's text with each address in it as `shown` gives it: `fetch` and Ollama's client quote the one they got. The
 * full stop or bracket after an address is the sentence's, not its own.
 */
export const withShownAddresses = (text: string, shown = shownAddress) =>
  text.replace(/\bhttps?:\/\/[^\s"'<>]*[^\s"'<>.,;:!?)\]]/gi, (address) => shown(address));

/** A part of an address without its `%` escapes, as a server reads it. A `%` that escapes nothing stays. */
const unescaped = (part: string) =>
  part.replace(/(?:%[0-9a-f]{2})+/gi, (escapes) => {
    try {
      return decodeURIComponent(escapes);
    } catch {
      return escapes;
    }
  });

/** How long a part of an address is before it counts as a key by itself. A shorter one (`v1`, `mcp`) is a word. */
const KEY_LENGTH = 8;

/**
 * What a server replied, without the query of its own address, and for an MCP server without the path too: a "Cannot
 * POST /s/<key>/mcp" page repeats them, and either may be the key. A reply can also hold the key alone, or the address
 * with its `&` or `/` escaped, so each longer part is hidden by itself as well.
 */
export function withoutOwnKey(reply: string, address: string, hidePath = false): string {
  const url = partsOf(address);
  if (!url) return reply;
  const { pathname, search } = url;
  const whole = hidePath ? [pathname + search, search, pathname] : [search];
  // A pair without a value is a key by itself, which can end in = signs.
  const written = search
    .slice(1)
    .split('&')
    .map((pair) => (/^[^=]*=*$/.test(pair) ? pair : pair.slice(pair.indexOf('=') + 1)));
  const quoted = [...written, ...(hidePath ? pathname.split('/') : [])];
  const parts = quoted.flatMap((part) => [part, unescaped(part), unescaped(part.replaceAll('+', ' '))]);
  return [...whole.filter((key) => key.length > 1), ...parts.filter((key) => key.length >= KEY_LENGTH)]
    .sort((a, b) => b.length - a.length)
    .reduce((text, key) => text.replaceAll(key, '…'), reply);
}
