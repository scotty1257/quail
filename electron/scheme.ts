import {
  MOCKUP_FRAME_PATH,
  mockupFrameHeaders,
  resolveStatic,
  SECURITY_HEADERS,
  type StaticTarget,
} from '../src/web/static';
import { parseTilePath, TILE_HEADERS, type TileSource } from '../src/web/tiles';
import { APP_HOST, SCHEME } from './links';

/**
 * The quail:// scheme the app's windows load the web client from. It serves dist/web by the same rules as quail web's
 * server (resolveStatic), so the desktop app opens no network port to show its pages.
 */

export { SCHEME };

/** The origin of every page the app shows. */
export const APP_ORIGIN = `${SCHEME}://${APP_HOST}`;

/**
 * The headers every quail://app answer carries: quail web's (SECURITY_HEADERS), with a script-src that also allows
 * WebAssembly to be compiled. The terminal pane's emulator (ghostty-web) instantiates its WASM from bytes inlined in
 * its script, which `default-src 'self'` alone refuses. Only the app's pages get it: quail web never loads the
 * terminal, so its headers stay as they are.
 */
export const APP_SECURITY_HEADERS: Record<string, string> = {
  ...SECURITY_HEADERS,
  'Content-Security-Policy': `${SECURITY_HEADERS['Content-Security-Policy']}; script-src 'self' 'wasm-unsafe-eval'`,
};

/**
 * The headers a quail://app answer for `pathname` carries: the mockup frame's own (framed only by quail://app) at
 * exactly its path, APP_SECURITY_HEADERS for everything else.
 */
export function appHeadersFor(pathname: string): Record<string, string> {
  if (pathname !== MOCKUP_FRAME_PATH) return APP_SECURITY_HEADERS;
  return { ...APP_SECURITY_HEADERS, ...mockupFrameHeaders(APP_ORIGIN) };
}

/** The one address a frame inside an app window may navigate to. */
const MOCKUP_FRAME_URL = `${APP_ORIGIN}${MOCKUP_FRAME_PATH}`;

/**
 * Whether a subframe of an app window may navigate to `url`: only the mockup frame, exactly, with no query or
 * fragment. A mockup's own script can't send its frame anywhere else (a data: page, another site), and a URL that
 * can't be read is refused.
 */
export function frameNavigationAllowed(url: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }
  return parsed.href === MOCKUP_FRAME_URL && url === MOCKUP_FRAME_URL;
}

/**
 * The file a quail:// request gets. Only the `app` host is served; any other is 404. The query is ignored, and the
 * path goes through resolveStatic, which refuses `..`, backslashes, NUL bytes and symlinks out of `staticRoot`.
 */
export function schemeTarget(staticRoot: string, url: string): StaticTarget {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return { ok: false, status: 400, error: 'That address is not valid.' };
  }
  if (parsed.protocol !== `${SCHEME}:` || parsed.host !== APP_HOST)
    return { ok: false, status: 404, error: 'Not found.' };
  return resolveStatic(staticRoot, parsed.pathname);
}

/**
 * The answer to a quail://app/tiles/… request: a street map tile the main process fetches through `tiles`, by the
 * rules quail web's server follows (src/web/tiles.ts), so the page asks only the app. Undefined for any other request,
 * which schemeTarget answers. Only the app's own pages load quail://, so there is no sign-in to check here.
 */
export async function schemeTile(url: string, method: string, tiles: TileSource): Promise<Response | undefined> {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return undefined;
  }
  if (parsed.protocol !== `${SCHEME}:` || parsed.host !== APP_HOST || !parsed.pathname.startsWith('/tiles/'))
    return undefined;
  const tile = parsed.search === '' ? parseTilePath(parsed.pathname) : undefined;
  if (!tile) return textResponse(404, 'Not found.');
  const got = await tiles.get(tile);
  if (!got.ok) return textResponse(502, 'The street map server did not answer. Try again later.');
  return new Response(method === 'HEAD' ? null : new Uint8Array(got.body), {
    status: 200,
    headers: { ...APP_SECURITY_HEADERS, ...TILE_HEADERS },
  });
}

function textResponse(status: number, text: string): Response {
  return new Response(text, {
    status,
    headers: { ...APP_SECURITY_HEADERS, 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' },
  });
}
