import { createReadStream, realpathSync, statSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { extname, isAbsolute, join, relative, resolve } from 'node:path';
import type { Duplex } from 'node:stream';
import { WebSocketServer } from 'ws';
import type { Config } from '../config';
import type { SessionHub } from '../desktop/hub';
import { MAX_FRAME_BYTES } from '../desktop/protocol';
import { handleApi } from './api';
import { type AuthOptions, handleAuth, passkeyPrincipal } from './auth';
import { serveSocket } from './wschannel';

export interface WebOptions {
  port?: number;
  /** Default 127.0.0.1; 0.0.0.0 only in the container, behind Fly's proxy. */
  host?: string;
  /** The address the browser uses, https://host: the only Origin and Host the server answers. */
  origin: string;
  /** The built browser client (dist/web). */
  staticDir: string;
  hub: SessionHub;
  /** Behind Fly's proxy, the client's address is the Fly-Client-IP header (the proxy overwrites any it is sent). */
  trustProxy?: boolean;
}

/** The page may load only its own scripts, styles and connections, and nothing may frame it. */
const SECURITY_HEADERS: Record<string, string> = {
  'Content-Security-Policy':
    "default-src 'self'; connect-src 'self'; img-src 'self' data: blob:; style-src 'self'; frame-ancestors 'none'; base-uri 'none'",
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'Strict-Transport-Security': 'max-age=31536000',
};

/**
 * The path of the machine health check in fly.toml. Not /health: that is the browser's Health page, and opening or
 * refreshing it must get the app rather than this JSON.
 */
const HEALTH_CHECK_PATH = '/healthz';

const CONTENT_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json',
  '.webmanifest': 'application/manifest+json',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.map': 'application/json',
};

/**
 * `quail web`'s HTTP server: the browser client's files, passkey sign-in, and the protocol over a WebSocket at /ws
 * for a signed-in browser. It fails closed at every step: a request for another Host name, an upgrade from another
 * Origin or without a session, and a static path that could leave staticDir are all refused.
 */
export async function startWebServer(_config: Config, o: WebOptions): Promise<Server> {
  const url = new URL(o.origin);
  const auth: AuthOptions = {
    origin: url.origin,
    rpId: url.hostname,
    addressOf: (req) => clientAddress(req, o.trustProxy === true),
  };
  let staticRoot: string;
  try {
    staticRoot = realpathSync(o.staticDir);
  } catch {
    throw new Error(`the browser client is missing from ${o.staticDir}. Run npm run build.`);
  }
  const wss = new WebSocketServer({ noServer: true, maxPayload: MAX_FRAME_BYTES * 2 });

  const server = createServer((req, res) => {
    for (const [name, value] of Object.entries(SECURITY_HEADERS)) res.setHeader(name, value);
    void route(req, res, url.host, auth, staticRoot);
  });
  server.on('upgrade', (req, socket, head) => {
    const refusal = upgradeRefusal(req, url, auth);
    if (refusal) return refuseUpgrade(socket, refusal);
    // The sign-in is checked again while the socket is open: signing a device out, or its session expiring, ends it.
    wss.handleUpgrade(req, socket, head, (ws) => serveSocket(ws, o.hub, () => !!passkeyPrincipal(req, auth)));
  });
  server.on('close', () => wss.close());
  return new Promise((ok, fail) => {
    server.once('error', fail);
    server.listen(o.port ?? 0, o.host ?? '127.0.0.1', () => ok(server));
  });
}

async function route(req: IncomingMessage, res: ServerResponse, host: string, auth: AuthOptions, staticRoot: string) {
  const path = (req.url ?? '/').split('?')[0];
  // The health check is answered on any Host: Fly's checker calls the machine's own address, and it says nothing.
  if (path === HEALTH_CHECK_PATH) return json(res, 200, { ok: true });
  if (req.headers.host?.toLowerCase() !== host) {
    return json(res, 403, { error: `This server answers only at ${host}.` });
  }
  if (await handleAuth(req, res, auth)) return;
  if (await handleApi(req, res, { origin: auth.origin })) return;
  if (req.method !== 'GET' && req.method !== 'HEAD') return json(res, 405, { error: 'Use GET.' });
  serveStatic(req, res, path, staticRoot);
}

/**
 * Serves a file from the built client. Paths are decoded once, and anything that could step outside (a `..`
 * segment, a backslash, a NUL, or a path that resolves outside after symlinks) is refused rather than normalised.
 * A path without an extension is a page of the app (/sessions/abc), so it gets index.html.
 */
function serveStatic(req: IncomingMessage, res: ServerResponse, rawPath: string, staticRoot: string) {
  let path: string;
  try {
    path = decodeURIComponent(rawPath);
  } catch {
    return json(res, 400, { error: 'That path is not valid.' });
  }
  if (path.includes('\0') || path.includes('\\') || path.split('/').includes('..')) {
    return json(res, 400, { error: 'That path is not valid.' });
  }
  const wanted = resolve(staticRoot, `.${path}`);
  if (!inside(staticRoot, wanted)) return json(res, 400, { error: 'That path is not valid.' });
  const file = existingFile(wanted, staticRoot) ?? (extname(path) === '' ? join(staticRoot, 'index.html') : undefined);
  if (!file) return json(res, 404, { error: 'Not found.' });
  const isIndex = file.endsWith('index.html');
  res.writeHead(200, {
    'Content-Type': CONTENT_TYPES[extname(file)] ?? 'application/octet-stream',
    'Cache-Control': isIndex ? 'no-cache' : 'public, max-age=300',
  });
  if (req.method === 'HEAD') return res.end();
  createReadStream(file).pipe(res);
}

/** The file at `path` when it is a regular file whose real path is inside the root; undefined otherwise. */
function existingFile(path: string, root: string): string | undefined {
  try {
    const real = realpathSync(path);
    return inside(root, real) && statSync(real).isFile() ? real : undefined;
  } catch {
    return undefined;
  }
}

function inside(root: string, path: string): boolean {
  const rel = relative(root, path);
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
}

/** Why an upgrade to /ws is refused, or undefined to accept it. Order: path, Host, Origin, then who it is. */
function upgradeRefusal(
  req: IncomingMessage,
  url: URL,
  auth: AuthOptions,
): { status: number; text: string } | undefined {
  if ((req.url ?? '').split('?')[0] !== '/ws') return { status: 404, text: 'Not Found' };
  if (req.headers.host?.toLowerCase() !== url.host) return { status: 403, text: 'Forbidden' };
  if (req.headers.origin !== url.origin) return { status: 403, text: 'Forbidden' };
  if (!passkeyPrincipal(req, auth)) return { status: 401, text: 'Unauthorized' };
  return undefined;
}

function refuseUpgrade(socket: Duplex, refusal: { status: number; text: string }) {
  socket.end(`HTTP/1.1 ${refusal.status} ${refusal.text}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
}

function clientAddress(req: IncomingMessage, trustProxy: boolean): string {
  const forwarded = req.headers['fly-client-ip'];
  if (trustProxy && typeof forwarded === 'string' && forwarded) return forwarded;
  return req.socket.remoteAddress ?? 'unknown';
}

function json(res: ServerResponse, status: number, body: Record<string, unknown>) {
  res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }).end(JSON.stringify(body));
}
