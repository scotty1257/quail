import { realpathSync, statSync } from 'node:fs';
import { extname, isAbsolute, join, relative, resolve } from 'node:path';

/**
 * The page may load only its own scripts, styles and connections, and nothing may frame it. worker-src names the
 * microphone's AudioWorklet module (/voice-worklet.js) explicitly; speech is played by decoding its bytes into an
 * AudioContext, so no media-src (blob:) is needed. The Quail app serves the client with these same headers
 * (electron/scheme.ts).
 */
export const SECURITY_HEADERS: Record<string, string> = {
  'Content-Security-Policy':
    "default-src 'self'; connect-src 'self'; img-src 'self' data: blob:; style-src 'self'; worker-src 'self'; frame-ancestors 'none'; base-uri 'none'",
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'Strict-Transport-Security': 'max-age=31536000',
};

/**
 * The path of the page a mockup is drawn in (web/mockup-frame.html, built by scripts/web-build.mjs). Only this exact
 * path gets mockupFrameHeaders; every other file keeps the headers it has. web/src/mockup/messages.ts names it too.
 */
export const MOCKUP_FRAME_PATH = '/mockup-frame.html';

/** One plain origin: a scheme and a host, with an optional port, and nothing a policy would read as more. */
const PLAIN_ORIGIN = /^[a-z][a-z0-9+.-]*:\/\/[a-z0-9.-]+(?::\d{1,5})?$/;

/**
 * The headers of the mockup frame page, in place of the page's: the frame runs HTML the model wrote, so it gets an
 * opaque origin (the CSP's `sandbox allow-scripts`, with no allow-same-origin, forms, popups or top navigation), no
 * network at all (`default-src 'none'`, inline script and style, and data: or blob: images, fonts and media only), and
 * may be framed only by `ancestor`, the origin of the page serving it (https://quail.fly, quail://app,
 * http://127.0.0.1:<port>). The origin is named rather than `'self'`, which a sandboxed document's opaque origin makes
 * unreliable. An ancestor that is not one plain origin throws: it would otherwise be written into the policy.
 */
export function mockupFrameHeaders(ancestor: string): Record<string, string> {
  if (!PLAIN_ORIGIN.test(ancestor))
    throw new Error(`The mockup frame cannot be framed by ${JSON.stringify(ancestor)}.`);
  return {
    'Content-Security-Policy': [
      'sandbox allow-scripts',
      "default-src 'none'",
      "script-src 'unsafe-inline'",
      "style-src 'unsafe-inline'",
      'img-src data: blob:',
      'font-src data:',
      'media-src data: blob:',
      "form-action 'none'",
      "base-uri 'none'",
      `frame-ancestors ${ancestor}`,
    ].join('; '),
    'X-DNS-Prefetch-Control': 'off',
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
    'Cache-Control': 'no-cache',
  };
}

export const CONTENT_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json',
  '.webmanifest': 'application/manifest+json',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.wasm': 'application/wasm',
  '.txt': 'text/plain; charset=utf-8',
  '.map': 'application/json',
};

export type StaticTarget =
  | { ok: true; file: string; contentType: string; cacheControl: string }
  | { ok: false; status: 400 | 404; error: string };

const INVALID_PATH: StaticTarget = { ok: false, status: 400, error: 'That path is not valid.' };

/**
 * Maps a request path to a file under the built client, for `quail web`'s server and the desktop app's quail://
 * scheme alike, so both follow one set of rules. `staticRoot` must already be a real path. The path is decoded once,
 * and anything that could step outside (a `..` segment, a backslash, a NUL, or a path that resolves outside after
 * symlinks) is refused rather than normalised. A path without an extension is a page of the app (/sessions/abc), so
 * it gets index.html.
 */
export function resolveStatic(staticRoot: string, rawPath: string): StaticTarget {
  let path: string;
  try {
    path = decodeURIComponent(rawPath);
  } catch {
    return INVALID_PATH;
  }
  if (path.includes('\0') || path.includes('\\') || path.split('/').includes('..')) return INVALID_PATH;
  const wanted = resolve(staticRoot, `.${path}`);
  if (!inside(staticRoot, wanted)) return INVALID_PATH;
  const found = findFile(wanted, staticRoot);
  if (found === 'outside') return INVALID_PATH;
  const file = found ?? (extname(path) === '' ? join(staticRoot, 'index.html') : undefined);
  if (!file) return { ok: false, status: 404, error: 'Not found.' };
  return {
    ok: true,
    file,
    contentType: CONTENT_TYPES[extname(file)] ?? 'application/octet-stream',
    cacheControl: cacheControlFor(staticRoot, file),
  };
}

/**
 * How long a browser may keep `file`, a real path already found under `staticRoot`. The page is always revalidated.
 * A font directly in fonts/ is kept for a day: at five minutes the browser fetched each one again in full (there are
 * no validators) and the text reflowed as it swapped back in. Their names carry no hash, so they are not immutable.
 * Everything else keeps the short cache.
 */
function cacheControlFor(staticRoot: string, file: string): string {
  if (file.endsWith('index.html')) return 'no-cache';
  if (/^fonts\/[^/]+\.woff2$/.test(relative(staticRoot, file))) return 'public, max-age=86400';
  return 'public, max-age=300';
}

/** The real path of the regular file at `path`; 'outside' when symlinks lead out of the root; undefined if none. */
function findFile(path: string, root: string): string | 'outside' | undefined {
  try {
    const real = realpathSync(path);
    if (!inside(root, real)) return 'outside';
    return statSync(real).isFile() ? real : undefined;
  } catch {
    return undefined;
  }
}

function inside(root: string, path: string): boolean {
  const rel = relative(root, path);
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
}
