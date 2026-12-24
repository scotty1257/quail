import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { createReadStream, realpathSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { Duplex } from 'node:stream';
import type WebSocket from 'ws';
import { WebSocketServer } from 'ws';
import { MAX_FRAME_BYTES } from '../engine/protocol';
import { MOCKUP_FRAME_PATH, mockupFrameHeaders, resolveStatic, SECURITY_HEADERS } from './static';

/** How long the URL's token may wait to be traded: long enough for a browser to start, short enough to go stale. */
export const TOKEN_TTL_MS = 60_000;

/** The page shell: the URL opened in the browser names it, with the token in the fragment. */
const PAGE = '/viewer.html';
/** POST the token here to get the session cookie. */
const TRADE = '/viewer/session';
/** Answers 204 while the cookie holds: the page asks after its socket closes, to tell a revoked cookie from a drop. */
const ALIVE = '/viewer/alive';
/** The WebSocket the page speaks the viewer frames over. */
const SOCKET = '/viewer/ws';

/**
 * Files served without the cookie: the shell and what it loads before it can trade (its script, its stylesheets and
 * the fonts they name). None says anything about the part or the conversation.
 */
const OPEN_FILES = new Set([PAGE, '/viewer.js', '/viewer.css', '/layer-rules.css']);

/**
 * The font files viewer.css names, by the paths it names them at: quail's vendored faces under /fonts/, the same
 * names as FONT_FILES in scripts/web-build.mjs (test/web-build.test.ts holds the two lists and the built viewer.css
 * to each other). Matched exactly, before any path is resolved, so nothing else under /fonts/ (the licence texts, a
 * stray file, a `..`) is served without the cookie.
 */
export const VIEWER_FONT_PATHS: ReadonlySet<string> = new Set(
  [
    'literata-latin-wght-normal.woff2',
    'jetbrains-mono-latin-wght-normal.woff2',
    'jetbrains-mono-latin-ext-wght-normal.woff2',
  ].map((file) => `/fonts/${file}`),
);

/** Files served only with the cookie; nothing else of the built client is reachable here. */
const COOKIE_FILES = new Set(['/viewer.js.map', '/viewer.css.map']);

/** A token is 43 base64url characters; anything much longer is not one, so the body is not read past this. */
const MAX_TRADE_BODY = 128;

/**
 * Sent on every response, refusals included, on top of quail web's SECURITY_HEADERS: no other origin may embed this
 * server's files or keep a handle on the page's window (it holds the viewer's cookie).
 */
const ISOLATION_HEADERS: Record<string, string> = {
  'Cross-Origin-Resource-Policy': 'same-origin',
  'Cross-Origin-Opener-Policy': 'same-origin',
};

export interface ViewerServerOptions {
  /** The built client (dist/web); must exist. */
  staticDir: string;
  /**
   * A page's socket, already checked (path, Host, Origin, cookie, no other page). `holds` says whether it still holds
   * the viewer: false once a fresh URL revoked its cookie or the server closed.
   */
  onPage(ws: WebSocket, holds: () => boolean): void;
}

/**
 * The terminal viewer's loopback HTTP and WebSocket server: authentication and static files, nothing else. What the
 * page's socket says is src/web/termviewer.ts's business.
 *
 * Fails closed, at every step:
 * - It listens on 127.0.0.1 only, on a port the OS picks, and answers only a Host of exactly `127.0.0.1:<port>` (a
 *   DNS-rebinding page names another host). A request line in absolute form has no path to read and is refused.
 * - The URL carries a random 32-byte token in its fragment (never sent in a GET, so never in a log). The page trades it
 *   once, by POST from this origin, for an HttpOnly, SameSite=Strict cookie holding a different random secret; the
 *   token is then dead, and dies anyway TOKEN_TTL_MS after it was made. Every comparison is constant-time.
 * - Everything but the shell, its script, styles and fonts, and the mockup frame needs that cookie; the WebSocket
 *   also needs this Origin. One page at a time: a second socket is refused, and a fresh URL revokes the cookie before it.
 * - Anything unreadable (a duplicated header, a cookie twice, a body too long, a file that can't be read) is refused:
 *   403 and no detail.
 * - Neither the server nor a page's socket keeps the process alive.
 */
export class ViewerServer {
  private token?: { value: string; at: number };
  private secret?: string;
  private socket?: WebSocket;
  private closed = false;

  private constructor(
    private readonly server: Server,
    private readonly wss: WebSocketServer,
    readonly port: number,
    private readonly root: string,
    private readonly o: ViewerServerOptions,
  ) {}

  /** Starts listening; rejects in words when the page's files are missing or the port can't be had. */
  static async start(o: ViewerServerOptions): Promise<ViewerServer> {
    let root: string;
    try {
      root = realpathSync(o.staticDir);
    } catch {
      throw new Error(`the viewer page is missing from ${o.staticDir}. Run npm run build, then type /view3d.`);
    }
    const wss = new WebSocketServer({ noServer: true, maxPayload: MAX_FRAME_BYTES * 2 });
    let self: ViewerServer | undefined;
    const server = createServer((req, res) => {
      for (const [name, value] of Object.entries({ ...SECURITY_HEADERS, ...ISOLATION_HEADERS }))
        res.setHeader(name, value);
      res.setHeader('Cache-Control', 'no-store');
      try {
        if (!self) return refuse(res);
        self.route(req, res);
      } catch {
        refuse(res);
      }
    });
    server.on('upgrade', (req, socket, head) => {
      // Node leaves an upgraded socket without an error listener, so a reset during a refusal would quit the terminal.
      socket.on('error', () => socket.destroy());
      if (!self?.mayUpgrade(req)) return refuseUpgrade(socket);
      const accepted = self;
      wss.handleUpgrade(req, socket, head, (ws) => accepted.connect(ws));
    });
    // Neither the server nor a page's socket keeps quail running once the terminal exits.
    server.on('connection', (socket) => socket.unref());
    await new Promise<void>((ok, fail) => {
      server.once('error', fail);
      server.listen(0, '127.0.0.1', () => {
        // A later error costs one connection, which could not be accepted (no file descriptors left). Unheard, it
        // would quit the terminal; printed, it would land on top of the conversation.
        server.off('error', fail);
        server.on('error', () => {});
        ok();
      });
    });
    server.unref();
    const address = server.address();
    self = new ViewerServer(server, wss, typeof address === 'object' && address ? address.port : 0, root, o);
    return self;
  }

  /** A fresh one-time URL for the page. Any page holding the viewer loses it, and any earlier URL dies. */
  mintUrl(): string {
    this.revoke();
    const value = randomBytes(32).toString('base64url');
    this.token = { value, at: Date.now() };
    return `http://127.0.0.1:${this.port}${PAGE}#${value}`;
  }

  /** Stops serving for good and frees the port. */
  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.revoke();
    this.wss.close();
    this.server.close();
    this.server.closeAllConnections();
  }

  /** The cookie and token stop working and the page's socket closes. */
  private revoke(): void {
    this.secret = undefined;
    this.token = undefined;
    this.socket?.close(1008, 'This viewer window was replaced.');
    this.socket = undefined;
  }

  private route(req: IncomingMessage, res: ServerResponse) {
    if (!this.hostOk(req)) return refuse(res);
    const path = pathOf(req);
    if (path === undefined) return refuse(res);
    if (path === TRADE) return this.trade(req, res);
    const reading = req.method === 'GET' || req.method === 'HEAD';
    if (reading && path === MOCKUP_FRAME_PATH) return serveFile(req, res, this.root, path, this.frameHeaders());
    if (reading && (OPEN_FILES.has(path) || VIEWER_FONT_PATHS.has(path))) return serveFile(req, res, this.root, path);
    if (!this.cookieOk(req)) return refuse(res);
    if (path === ALIVE && req.method === 'GET') return void res.writeHead(204).end();
    if (reading && COOKIE_FILES.has(path)) return serveFile(req, res, this.root, path);
    refuse(res);
  }

  /** POST the token, from this origin, for the cookie. The token is used up only by a trade that succeeds. */
  private trade(req: IncomingMessage, res: ServerResponse) {
    if (req.method !== 'POST' || !this.originOk(req)) return refuse(res);
    const chunks: Buffer[] = [];
    let size = 0;
    req.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_TRADE_BODY) {
        refuse(res);
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (res.headersSent) return;
      const token = this.liveToken();
      if (this.closed || !token || !sameSecret(Buffer.concat(chunks).toString('utf8'), token.value)) return refuse(res);
      this.token = undefined;
      this.secret = randomBytes(32).toString('base64url');
      res.setHeader('Set-Cookie', `${this.cookieName()}=${this.secret}; HttpOnly; SameSite=Strict; Path=/`);
      res.writeHead(204).end();
    });
    req.on('error', () => refuse(res));
  }

  /** The token, if it can still be traded. */
  private liveToken() {
    const t = this.token;
    return t && Date.now() - t.at < TOKEN_TTL_MS ? t : undefined;
  }

  /** Whether an upgrade may become the page's socket: the path, Host, Origin and cookie, and no page already. */
  private mayUpgrade(req: IncomingMessage): boolean {
    if (this.closed || this.socket) return false;
    return pathOf(req) === SOCKET && this.hostOk(req) && this.originOk(req) && this.cookieOk(req);
  }

  private connect(ws: WebSocket) {
    if (this.closed || this.socket) return ws.close(1008, 'Another page holds this viewer.');
    const secret = this.secret;
    this.socket = ws;
    ws.on('close', () => {
      if (this.socket === ws) this.socket = undefined;
    });
    this.o.onPage(ws, () => !this.closed && this.secret === secret);
  }

  /**
   * The mockup frame's headers, framed only by this server's page, plus the isolation every answer here carries. The
   * frame is an open file: it is a fixed page that holds nothing of the part or the conversation, and the HTML it shows
   * arrives by message from the page, which the cookie guards.
   */
  private frameHeaders(): Record<string, string> {
    return { ...mockupFrameHeaders(`http://127.0.0.1:${this.port}`), ...ISOLATION_HEADERS };
  }

  /** Cookies are per host, not per port: each viewer names its own, so two terminals' viewers don't clash. */
  private cookieName(): string {
    return `quail_viewer_${this.port}`;
  }

  private hostOk(req: IncomingMessage): boolean {
    return single(req, 'host') === `127.0.0.1:${this.port}`;
  }

  private originOk(req: IncomingMessage): boolean {
    return single(req, 'origin') === `http://127.0.0.1:${this.port}`;
  }

  /** Whether the request carries this viewer's cookie exactly once, with the current secret. */
  private cookieOk(req: IncomingMessage): boolean {
    const secret = this.secret;
    if (!secret) return false;
    const header = single(req, 'cookie');
    if (header === undefined) return false;
    const values = header
      .split(';')
      .map((part) => part.trim())
      .filter((part) => part.startsWith(`${this.cookieName()}=`))
      .map((part) => part.slice(this.cookieName().length + 1));
    return values.length === 1 && sameSecret(values[0], secret);
  }
}

/** A header the request carries exactly once, or undefined (missing, or sent twice: unreadable, so refused). */
function single(req: IncomingMessage, name: string): string | undefined {
  let found: string | undefined;
  for (let i = 0; i < req.rawHeaders.length; i += 2) {
    if (req.rawHeaders[i].toLowerCase() !== name) continue;
    if (found !== undefined) return undefined;
    found = req.rawHeaders[i + 1];
  }
  return found;
}

/** The request's path without its query; undefined when there is none to read (an absolute-form request line). */
function pathOf(req: IncomingMessage): string | undefined {
  const url = req.url;
  if (!url?.startsWith('/')) return undefined;
  return url.split('?')[0];
}

/** Constant-time equality of two secrets, whatever their lengths: their SHA-256 digests are compared. */
function sameSecret(given: string, secret: string): boolean {
  const digest = (text: string) => createHash('sha256').update(text).digest();
  return timingSafeEqual(digest(given), digest(secret));
}

/**
 * Streams a file once it has opened, so one that can't be read (removed by a build between resolving and reading, or
 * unreadable) is a refusal rather than an uncaught error that would end the terminal session; an error mid-stream ends
 * the response. `headers` are written over the ones every answer carries (the mockup frame's).
 */
function serveFile(
  req: IncomingMessage,
  res: ServerResponse,
  root: string,
  path: string,
  headers: Record<string, string> = {},
) {
  const target = resolveStatic(root, path);
  if (!target.ok) return refuse(res);
  const answer = { 'Content-Type': target.contentType, ...headers };
  if (req.method === 'HEAD') return void res.writeHead(200, answer).end();
  const stream = createReadStream(target.file);
  stream.on('error', () => {
    if (res.headersSent) res.destroy();
    else refuse(res);
  });
  stream.on('open', () => {
    res.writeHead(200, answer);
    stream.pipe(res);
  });
}

function refuse(res: ServerResponse): void {
  if (res.headersSent) return;
  res.writeHead(403, { 'Content-Length': '0' }).end();
}

function refuseUpgrade(socket: Duplex): void {
  const isolation = Object.entries(ISOLATION_HEADERS)
    .map(([name, value]) => `${name}: ${value}\r\n`)
    .join('');
  // Destroyed once the answer is out: end() alone leaves the connection open for as long as the client likes.
  socket.end(`HTTP/1.1 403 Forbidden\r\n${isolation}Connection: close\r\nContent-Length: 0\r\n\r\n`, () =>
    socket.destroy(),
  );
}
