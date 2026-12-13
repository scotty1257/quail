/**
 * Where a link may go from one of the app's windows. The windows run a page with a port to an engine that has shell and
 * screen access, so the rule is an allow-list: the app's own pages stay in the window, the web and mail go to the
 * default browser, and nothing else (file:, javascript:, data:, another quail:// host) navigates anything.
 */

/** The app's scheme and the one host it serves. electron/scheme.ts serves it; links.ts decides what stays inside. */
export const SCHEME = 'quail';
export const APP_HOST = 'app';

const EXTERNAL = new Set(['http:', 'https:', 'mailto:']);

/**
 * `internal` for a page of the app (quail://app/…), `external` for http, https and mailto, `deny` for everything
 * else, including an address that doesn't parse and quail://app with a user name in it.
 */
export function linkAction(url: string): 'internal' | 'external' | 'deny' {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return 'deny';
  }
  if (parsed.protocol === `${SCHEME}:`) {
    const plainHost = parsed.host === APP_HOST && parsed.username === '' && parsed.password === '';
    return plainHost ? 'internal' : 'deny';
  }
  return EXTERNAL.has(parsed.protocol) ? 'external' : 'deny';
}
