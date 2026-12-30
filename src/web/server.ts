import { createReadStream, realpathSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { type Duplex, pipeline } from 'node:stream';
import { WebSocketServer } from 'ws';
import { note } from '../cli/print';
import type { Config } from '../config';
import type { SessionHub } from '../engine/hub';
import { MAX_FRAME_BYTES } from '../engine/protocol';
import { handleApi } from './api';
import { type AuthOptions, handleAuth, overLimitFor, passkeyPrincipal, signInOf } from './auth';
import { Doorbell, type DoorbellOptions, handleDoorbell } from './doorbell';
import { isFresh } from './passkeys';
import { MOCKUP_FRAME_PATH, mockupFrameHeaders, resolveStatic, SECURITY_HEADERS } from './static';
import { parseTilePath, TILE_HEADERS, TileSource } from './tiles';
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
  /** Where street map tiles come from; tests pass one with a fake tile server. */
  tiles?: TileSource;
  /** How the doorbell rings and waits; tests pass a fake push service and short waits. */
  doorbell?: Omit<DoorbellOptions, 'origin'>;
}

/**
 * The path of the machine health check in fly.toml. Not /health: that is the browser's Health page, and opening or
 * refreshing it must get the app rather than this JSON.
 */
const HEALTH_CHECK_PATH = '/healthz';

/**
 * `quail web`'s HTTP server: the browser client's files, passkey sign-in, and the protocol over a WebSocket at /ws
 * for a signed-in browser. It fails closed at every step: a request for another Host name, an upgrade from another
 * Origin or without a session, and a static path that could leave staticDir are all refused. A request that fails ends
 * only itself: nothing thrown while serving one reaches Node, which would stop every conversation with the process.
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
  const tiles = o.tiles ?? new TileSource();
  // The doorbell's list lives here, in this process alone: a restart empties it (src/web/doorbell.ts).
  const bell = new Doorbell({ ...o.doorbell, origin: url.origin });
  const wss = new WebSocketServer({ noServer: true, maxPayload: MAX_FRAME_BYTES * 2 });

  const server = createServer((req, res) => {
    for (const [name, value] of Object.entries(SECURITY_HEADERS)) res.setHeader(name, value);
    route(req, res, { host: url.host, auth, staticRoot, tiles, bell }).catch((e) => abandon(res, e));
  });
  server.on('upgrade', (req, socket, head) => {
    // Node leaves an upgraded socket without an error listener, so a reset during a refusal would end the process.
    socket.on('error', () => socket.destroy());
    const refusal = upgradeRefusal(req, url, auth);
    if (refusal) return refuseUpgrade(socket, refusal);
    // The sign-in is checked again while the socket is open: signing a device out, or its session expiring, ends it.
    wss.handleUpgrade(req, socket, head, (ws) =>
      serveSocket(
        ws,
        o.hub,
        () => signedIn(req, auth),
        signInOf(req),
        () => hasConfirmed(req, auth),
      ),
    );
  });
  server.on('close', () => {
    wss.close();
    bell.stop();
  });
  return new Promise((ok, fail) => {
    server.once('error', fail);
    server.listen(o.port ?? 0, o.host ?? '127.0.0.1', () => {
      // A later error (no file descriptors left to accept with) is logged: unheard, it would end the process.
      server.off('error', fail);
      server.on('error', (e) => note(`quail web: the server reported an error: ${e.message}`));
      ok(server);
    });
  });
}

/** What `route` needs from the server it answers for. */
interface RouteContext {
  host: string;
  auth: AuthOptions;
  staticRoot: string;
  tiles: TileSource;
  bell: Doorbell;
}

async function route(req: IncomingMessage, res: ServerResponse, { host, auth, staticRoot, tiles, bell }: RouteContext) {
  const path = (req.url ?? '/').split('?')[0];
  // The health check is answered on any Host: Fly's checker calls the machine's own address, and it says nothing.
  if (path === HEALTH_CHECK_PATH) return json(res, 200, { ok: true });
  if (req.headers.host?.toLowerCase() !== host) {
    return json(res, 403, { error: `This server answers only at ${host}.` });
  }
  if (await handleAuth(req, res, auth)) return;
  // Before handleApi: the Mac puts its list with PUT, which the other /api routes refuse.
  if (await handleDoorbell(req, res, bell)) return;
  if (await handleApi(req, res, { origin: auth.origin, overLimit: (r) => overLimitFor(r, auth) })) return;
  if (req.method !== 'GET' && req.method !== 'HEAD') return json(res, 405, { error: 'Use GET.' });
  if (path.startsWith('/tiles/')) return serveTile(req, res, path, auth, tiles);
  serveStatic(req, res, path, staticRoot, auth.origin);
}

/** The answer to a request whose handling threw: a 500, or the connection closed if an answer had already begun. */
function abandon(res: ServerResponse, error: unknown) {
  note(`quail web: a request failed: ${error instanceof Error ? error.message : String(error)}`);
  if (res.headersSent) res.destroy();
  else json(res, 500, { error: 'The server could not finish that. Try again, and check the server log.' });
}

/**
 * Streams the file `resolveStatic` picks for the path, or answers with why there is none. The mockup frame, at exactly
 * its path, gets its own headers over the page's, framed only by this server's `origin`.
 */
function serveStatic(req: IncomingMessage, res: ServerResponse, rawPath: string, staticRoot: string, origin: string) {
  const target = resolveStatic(staticRoot, rawPath);
  if (!target.ok) return json(res, target.status, { error: target.error });
  const frame = rawPath === MOCKUP_FRAME_PATH ? mockupFrameHeaders(origin) : {};
  res.writeHead(200, { 'Content-Type': target.contentType, 'Cache-Control': target.cacheControl, ...frame });
  if (req.method === 'HEAD') return res.end();
  // pipeline, not pipe: a file that can't be read (gone since it was resolved) cuts off this response, where pipe
  // leaves the stream's error uncaught. It also closes the file when the browser goes away. Nothing is left to do.
  pipeline(createReadStream(target.file), res, () => {});
}

/**
 * A street map tile, for a browser signed in with a passkey only (the same check as the /ws upgrade): the tiles a
 * browser asks for say where its owner is looking, and fetching them spends the tile server's goodwill. Not signed in
 * is 401 before the path is read; a path that is not a tile is 404; a tile the server could not get is 502.
 */
async function serveTile(
  req: IncomingMessage,
  res: ServerResponse,
  path: string,
  auth: AuthOptions,
  tiles: TileSource,
) {
  if (!passkeyPrincipal(req, auth)) return json(res, 401, { error: 'Sign in to see the street map.' });
  const tile = parseTilePath(path);
  if (!tile) return json(res, 404, { error: 'Not found.' });
  const got = await tiles.get(tile);
  if (!got.ok) return json(res, 502, { error: 'The street map server did not answer. Try again later.' });
  res.writeHead(200, { ...TILE_HEADERS, 'Content-Length': String(got.body.length) });
  res.end(req.method === 'HEAD' ? undefined : got.body);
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
  if (!signedIn(req, auth)) return { status: 401, text: 'Unauthorized' };
  return undefined;
}

/**
 * Whether the request behind a socket is still signed in. The upgrade and the socket's rechecks run in listeners and
 * timers, where a throw would end the process, so a sign-in that can't be read (a database error) counts as none.
 */
function signedIn(req: IncomingMessage, auth: AuthOptions): boolean {
  try {
    return !!passkeyPrincipal(req, auth);
  } catch {
    return false;
  }
}

/** Whether the owner behind a socket confirmed lately that it is them. As in signedIn, what can't be read is a no. */
function hasConfirmed(req: IncomingMessage, auth: AuthOptions): boolean {
  try {
    return isFresh(signInOf(req), auth.now?.() ?? Date.now());
  } catch {
    return false;
  }
}

function refuseUpgrade(socket: Duplex, refusal: { status: number; text: string }) {
  // Destroyed once the answer is out: end() alone leaves the connection open for as long as the client likes.
  socket.end(`HTTP/1.1 ${refusal.status} ${refusal.text}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`, () =>
    socket.destroy(),
  );
}

function clientAddress(req: IncomingMessage, trustProxy: boolean): string {
  const forwarded = req.headers['fly-client-ip'];
  if (trustProxy && typeof forwarded === 'string' && forwarded) return forwarded;
  return req.socket.remoteAddress ?? 'unknown';
}

function json(res: ServerResponse, status: number, body: Record<string, unknown>) {
  res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }).end(JSON.stringify(body));
}
