import { resolveStatic, type StaticTarget } from '../src/web/static';
import { APP_HOST, SCHEME } from './links';

/**
 * The quail:// scheme the app's windows load the web client from. It serves dist/web by the same rules as quail web's
 * server (resolveStatic), so the desktop app opens no network port to show its pages.
 */

export { SCHEME };

/** The origin of every page the app shows. */
export const APP_ORIGIN = `${SCHEME}://${APP_HOST}`;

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
