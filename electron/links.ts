import { basename, isAbsolute } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isPackage } from '../web/src/desktop';

/**
 * Where a link may go from one of the app's windows. The windows run a page with a port to an engine that has shell and
 * screen access, so the rule is an allow-list: the app's own pages stay in the window, the web, mail and
 * phone numbers go to the default app, and nothing else (file:, javascript:, data:, another quail:// host) navigates anything.
 */

/** The app's scheme and the one host it serves. electron/scheme.ts serves it; links.ts decides what stays inside. */
export const SCHEME = 'quail';
export const APP_HOST = 'app';

const EXTERNAL = new Set(['http:', 'https:', 'mailto:']);

/**
 * A phone link the app hands to macOS, which asks before it calls: digits with an optional +, as telLink writes them
 * (src/interaction/placedetails.ts). No pause, extension or service code (`*`, `#`), so a page can't dial more than a
 * plain number.
 */
const PHONE = /^tel:\+?\d{3,15}$/;

/**
 * `internal` for a page of the app (quail://app/…), `external` for http, https, mailto and a plain phone number, `deny` for everything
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
  if (parsed.protocol === 'tel:') return PHONE.test(url) ? 'external' : 'deny';
  return EXTERNAL.has(parsed.protocol) ? 'external' : 'deny';
}

/**
 * The folder a window was about to show when a folder was dropped on it, or undefined. Chromium opens what the page
 * leaves of a drop at the dropped item's file: address, which linkAction denies; an absolute path to an existing
 * directory is instead opened in that window, as ⌘O would. Anything else (a file, a package, which Finder shows as one,
 * a missing path, a file: address with a host) stays denied. This widens nothing: the page can already open any folder,
 * and the hub still refuses one outside its roots. `isDirectory` is the filesystem check, a fake in the tests.
 */
export function droppedFolder(url: string, isDirectory: (path: string) => boolean): string | undefined {
  let path: string;
  try {
    if (new URL(url).protocol !== 'file:') return undefined;
    path = fileURLToPath(url);
  } catch {
    return undefined;
  }
  const folder = path.length > 1 ? path.replace(/\/+$/, '') : path;
  return isAbsolute(folder) && !isPackage(basename(folder)) && isDirectory(folder) ? folder : undefined;
}
