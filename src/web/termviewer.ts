import { execFile } from 'node:child_process';
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { createReadStream, realpathSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { Duplex } from 'node:stream';
import { fileURLToPath } from 'node:url';
import type WebSocket from 'ws';
import { WebSocketServer } from 'ws';
import type { Session } from '../agent/session';
import type { HubClient, HubConnection, RequestFrame } from '../desktop/hub';
import { MAX_FRAME_BYTES } from '../desktop/protocol';
import type { ErrorCode } from '../desktop/protocol/errors';
import type { Frame } from '../desktop/protocol/frames';
import { SNAPSHOT_TIMEOUT_MS, ViewerBridge, type ViewerRequest } from '../desktop/viewerlink';
import type { Viewer3d } from '../model3d/viewer';
import { resolveStatic, SECURITY_HEADERS } from './static';
import { serveSocket } from './wschannel';

type Controller = NonNullable<Extract<Frame, { kind: 'event' }>['controller']>;
type MeshRequest = Extract<RequestFrame, { method: 'viewer.mesh' }>;

/**
 * The session id the viewer page and this server use in every frame. A terminal has one conversation, so the id says
 * nothing; it is not the session's own id, which the page has no need to learn. web/src/viewer-page.tsx uses the same.
 */
export const TERMINAL_VIEWER_SESSION = 'terminal';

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
const FONT_FILE = /^\/[A-Za-z0-9_-]+\.woff2$/;
/** Files served only with the cookie; nothing else of the built client is reachable here. */
const COOKIE_FILES = new Set(['/viewer.js.map', '/viewer.css.map']);

/** A token is 43 base64url characters; anything much longer is not one, so the body is not read past this. */
const MAX_TRADE_BODY = 128;

const VIEWER_METHODS = new Set<string>([
  'viewer.mesh',
  'viewer.snapshot',
  'viewer.camera',
  'viewer.clip',
  'viewer.select',
  'viewer.flag',
]);

/** What /view3d (or the model's first open) got: a page already showing, or a URL opened or to be opened by hand. */
export type ShowResult = { kind: 'connected' } | { kind: 'opened'; url: string } | { kind: 'unopened'; url: string };

export interface TermViewerOptions {
  /** The session the terminal runs now (/code, /chat and /resume replace it): deny rules are judged on it. */
  session(): Session | undefined;
  /** The built client (dist/web); by default the folder beside the running script, as `quail web` finds it. */
  staticDir?: string;
  /**
   * Opens a URL in the owner's browser; true when it did. The terminal passes openInBrowser. Required, so nothing
   * (a test least of all) opens a real browser without saying so.
   */
  open(url: string): Promise<boolean>;
}

/**
 * The terminal's 3D viewer window: a loopback HTTP and WebSocket server that serves the viewer page alone and speaks
 * only the viewer frames, and opens that page in the browser. One per interactive terminal; it follows whichever
 * Viewer3d the terminal's session has, through the hub's own ViewerBridge, so a page here is told exactly what a hub
 * client is told and its answers are checked exactly as the hub checks them.
 *
 * Fails closed, at every step:
 * - It listens on 127.0.0.1 only, on a port the OS picks, and answers only a Host of exactly `127.0.0.1:<port>` (a
 *   DNS-rebinding page names another host).
 * - The URL carries a random 32-byte token in its fragment (never sent in a GET, so never in a log). The page trades it
 *   once, by POST from this origin, for an HttpOnly, SameSite=Strict cookie holding a different random secret; the
 *   token is then dead, and dies anyway TOKEN_TTL_MS after it was made. Every comparison is constant-time.
 * - Everything but the shell, its script, styles and fonts needs that cookie; the WebSocket also needs this Origin.
 *   One page at a time: a second socket is refused, and a fresh URL revokes the cookie before it.
 * - Anything unreadable (a duplicated header, a cookie twice, a body too long) is refused: 403 and no detail.
 */
export class TermViewer {
  private readonly bridge: ViewerBridge;
  private viewer?: Viewer3d;
  /** True once the followed viewer's restore has settled: scenes before that are a resumed part, not a new open. */
  private armed = false;
  /** Parts (by mesh id) a browser was opened for, or that were open when followed: each opens a browser once. */
  private readonly shownFor = new Set<string>();
  private server?: Server;
  private starting?: Promise<void>;
  private wss?: WebSocketServer;
  private port = 0;
  /** The token in the last URL, while it may still be traded. */
  private token?: { value: string; at: number; url: string; opened: boolean };
  /** The cookie's secret, once a page has traded; undefined after a fresh URL revokes it. */
  private secret?: string;
  /** The page's socket and its frame client, while one is connected. */
  private socket?: WebSocket;
  private client?: HubClient;
  private seq = 0;
  /** Snapshot requests made while no page was connected; sent to the next one that connects, if still wanted. */
  private held: { controller: Controller; at: number }[] = [];
  private showing?: Promise<ShowResult>;
  private closed = false;

  constructor(private readonly o: TermViewerOptions) {
    this.bridge = new ViewerBridge({
      emit: (c) => this.emit(c),
      session: () => o.session(),
      // While the server runs a page is expected (the browser takes a moment), so a snapshot waits for one.
      viewers: () => (this.server || this.starting ? 1 : 0),
    });
  }

  /**
   * Links the viewer to the session's Viewer3d: called with the first session and whenever the terminal's session
   * changes. A different viewer (/resume, /clear) is linked and the old one unlinked, and a connected page is told
   * the new scene. A part the new viewer had open, or is opening again from its save, opens no browser.
   */
  follow(viewer: Viewer3d | undefined): void {
    if (this.closed) return;
    const changed = viewer !== this.viewer;
    this.viewer = viewer;
    if (changed) this.armed = false;
    this.bridge.follow(viewer);
    if (!changed || !viewer) return;
    void viewer.settled().then(() => {
      if (this.viewer !== viewer) return;
      const meshId = this.bridge.state().meshId;
      if (meshId) this.shownFor.add(meshId);
      this.armed = true;
    });
  }

  /**
   * Shows the viewer: nothing to do when a page is connected; the URL already on its way while its token is fresh
   * and untraded; otherwise a fresh URL (revoking the old cookie) opened in the browser. Starts the server first.
   */
  show(): Promise<ShowResult> {
    this.showing ??= this.showOnce().finally(() => {
      this.showing = undefined;
    });
    return this.showing;
  }

  /** A fresh one-time URL for the viewer page, starting the server if needed. Any page holding the viewer loses it. */
  async url(): Promise<string> {
    await this.start();
    if (this.closed) throw new Error('The 3D viewer window has closed.');
    this.revoke();
    const value = randomBytes(32).toString('base64url');
    const url = `http://127.0.0.1:${this.port}${PAGE}#${value}`;
    this.token = { value, at: Date.now(), url, opened: false };
    return url;
  }

  /** Stops serving for good: the page is disconnected, the port freed, the viewer unlinked and its snapshots failed. */
  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.revoke();
    this.held = [];
    this.bridge.close();
    this.viewer = undefined;
    this.wss?.close();
    this.server?.close();
    this.server?.closeAllConnections();
  }

  private async showOnce(): Promise<ShowResult> {
    await this.start();
    if (this.client) return { kind: 'connected' };
    const waiting = this.token && this.liveToken();
    if (waiting) return waiting.opened ? { kind: 'opened', url: waiting.url } : { kind: 'unopened', url: waiting.url };
    const url = await this.url();
    const opened = await this.o.open(url).catch(() => false);
    if (this.token?.url === url) this.token.opened = opened;
    return opened ? { kind: 'opened', url } : { kind: 'unopened', url };
  }

  /** The token, if it can still be traded. */
  private liveToken() {
    const t = this.token;
    return t && Date.now() - t.at < TOKEN_TTL_MS ? t : undefined;
  }

  /** The cookie and token stop working and the page's socket closes. */
  private revoke(): void {
    this.secret = undefined;
    this.token = undefined;
    this.socket?.close(1008, 'This viewer window was replaced.');
    this.socket = undefined;
    this.client = undefined;
  }

  private start(): Promise<void> {
    if (this.server) return Promise.resolve();
    this.starting ??= this.listen().finally(() => {
      this.starting = undefined;
    });
    return this.starting;
  }

  private async listen(): Promise<void> {
    const dir = this.o.staticDir ?? fileURLToPath(new URL('./web', import.meta.url));
    let root: string;
    try {
      root = realpathSync(dir);
    } catch {
      throw new Error(`The 3D viewer page is missing from ${dir}. Run npm run build.`);
    }
    const wss = new WebSocketServer({ noServer: true, maxPayload: MAX_FRAME_BYTES * 2 });
    const server = createServer((req, res) => {
      for (const [name, value] of Object.entries(SECURITY_HEADERS)) res.setHeader(name, value);
      res.setHeader('Cache-Control', 'no-store');
      try {
        this.route(req, res, root);
      } catch {
        refuse(res);
      }
    });
    server.on('upgrade', (req, socket, head) => {
      if (!this.mayUpgrade(req)) return refuseUpgrade(socket);
      wss.handleUpgrade(req, socket, head, (ws) => this.connect(ws));
    });
    // Neither the server nor a page's socket keeps quail running once the terminal exits.
    server.on('connection', (socket) => socket.unref());
    await new Promise<void>((ok, fail) => {
      server.once('error', fail);
      server.listen(0, '127.0.0.1', () => ok());
    });
    server.unref();
    if (this.closed) {
      server.close();
      return;
    }
    this.server = server;
    this.wss = wss;
    const address = server.address();
    this.port = typeof address === 'object' && address ? address.port : 0;
  }

  private route(req: IncomingMessage, res: ServerResponse, root: string) {
    if (!this.hostOk(req)) return refuse(res);
    const path = pathOf(req);
    if (path === undefined) return refuse(res);
    if (path === TRADE) return this.trade(req, res);
    const reading = req.method === 'GET' || req.method === 'HEAD';
    if (reading && (OPEN_FILES.has(path) || FONT_FILE.test(path))) return serveFile(req, res, root, path);
    if (!this.cookieOk(req)) return refuse(res);
    if (path === ALIVE && req.method === 'GET') return void res.writeHead(204).end();
    if (reading && COOKIE_FILES.has(path)) return serveFile(req, res, root, path);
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

  /** Whether an upgrade may become the page's socket: the path, Host, Origin and cookie, and no page already. */
  private mayUpgrade(req: IncomingMessage): boolean {
    if (this.closed || this.socket) return false;
    return pathOf(req) === SOCKET && this.hostOk(req) && this.originOk(req) && this.cookieOk(req);
  }

  /** The page's socket: served as a hub client of a hub that knows only the viewer (see attach). */
  private connect(ws: WebSocket) {
    if (this.closed || this.socket) return ws.close(1008, 'Another page holds this viewer.');
    const secret = this.secret;
    this.socket = ws;
    ws.on('close', () => {
      if (this.socket !== ws) return;
      this.socket = undefined;
      this.client = undefined;
    });
    serveSocket(ws, { attach: (out) => this.attach(out) }, () => !this.closed && this.secret === secret);
  }

  /** The page's frame client: told the scene now and any snapshot still waiting, then served viewer methods only. */
  private attach(out: HubClient): HubConnection {
    this.client = out;
    this.sendEvent(out, { kind: 'viewer.scene', ...this.bridge.state() });
    const wanted = this.held.filter((h) => Date.now() - h.at < SNAPSHOT_TIMEOUT_MS);
    this.held = [];
    for (const h of wanted) this.sendEvent(out, h.controller);
    return {
      handle: async (frame) => this.handle(out, frame),
      detach: () => {
        if (this.client === out) this.client = undefined;
      },
    };
  }

  /** Serves one request from the page. Always one reply; anything that isn't a viewer method is refused. */
  private handle(out: HubClient, frame: RequestFrame) {
    const reply = (served: { ok: true; result: Record<string, unknown> } | { ok: false; error: Problem }) =>
      send(out, { kind: 'reply', requestId: frame.requestId, ...served });
    if (!isViewerRequest(frame))
      return reply(problem('invalid', 'This window shows only the 3D viewer. Use the terminal for everything else.'));
    if (frame.params.sessionId !== TERMINAL_VIEWER_SESSION)
      return reply(problem('notFound', "This window shows only the terminal's 3D viewer."));
    try {
      if (frame.method !== 'viewer.mesh') return reply(this.bridge.handle(frame));
      const mesh = this.bridge.mesh(out.maxBinaryBytes);
      if (!mesh.ok) return reply(mesh);
      reply({ ok: true, result: { meshId: mesh.meshId, bytes: mesh.bytes.byteLength } });
      out.sendBinary?.(mesh.bytes);
    } catch {
      reply(problem('invalid', 'The viewer could not do that. Reload the page, then try again.'));
    }
  }

  /** The bridge's events: to the page when one is connected; a snapshot request is held for the next one if not. */
  private emit(controller: Controller) {
    if (controller.kind === 'viewer.scene') this.partShown(controller.meshId);
    if (this.client) return this.sendEvent(this.client, controller);
    if (controller.kind !== 'viewer.snapshot.requested') return;
    this.held = this.held.filter((h) => Date.now() - h.at < SNAPSHOT_TIMEOUT_MS);
    this.held.push({ controller, at: Date.now() });
  }

  /** A part the clients may see: the first time, once the viewer is armed and no page shows it, opens the browser. */
  private partShown(meshId: string | null): void {
    if (!meshId || this.shownFor.has(meshId)) return;
    this.shownFor.add(meshId);
    if (!this.armed || this.client || this.closed) return;
    void this.show().catch(() => {});
  }

  private sendEvent(out: HubClient, controller: Controller): void {
    this.seq += 1;
    send(out, { kind: 'event', sessionId: TERMINAL_VIEWER_SESSION, seq: this.seq, controller });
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

/**
 * Starts the terminal's viewer server for a viewer and returns a fresh one-time URL for its page, without opening a
 * browser; `close` stops it. The terminal itself keeps a TermViewer, which also follows session changes and opens
 * the browser; this is the server on its own.
 */
export async function startTermViewer(viewer: Viewer3d, o: TermViewerOptions): Promise<{ url: string; close(): void }> {
  const viewerWindow = new TermViewer(o);
  viewerWindow.follow(viewer);
  try {
    return { url: await viewerWindow.url(), close: () => viewerWindow.close() };
  } catch (e) {
    viewerWindow.close();
    throw e;
  }
}

let current: TermViewer | undefined;

/** The terminal's viewer window, set by the interactive terminal only: headless runs and the hub never have one. */
export function termViewer(): TermViewer | undefined {
  return current;
}

export function setTermViewer(viewer: TermViewer | undefined): void {
  current = viewer;
}

/**
 * Opens a URL in the default browser with macOS `open`, the URL as an argument (no shell); false when that failed, so
 * the caller prints the URL instead. `open` is found on PATH, as the owner's shell finds it.
 */
export function openInBrowser(url: string): Promise<boolean> {
  if (process.platform !== 'darwin') return Promise.resolve(false);
  return new Promise((resolve) => {
    execFile('open', [url], { timeout: 10_000 }, (error) => resolve(!error));
  });
}

type Problem = { code: ErrorCode; message: string };

const problem = (code: ErrorCode, message: string) => ({ ok: false as const, error: { code, message } });

function isViewerRequest(frame: RequestFrame): frame is ViewerRequest | MeshRequest {
  return VIEWER_METHODS.has(frame.method);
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

/** The request's path without its query; undefined when there is none to read. */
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

function serveFile(req: IncomingMessage, res: ServerResponse, root: string, path: string) {
  const target = resolveStatic(root, path);
  if (!target.ok) return refuse(res);
  res.writeHead(200, { 'Content-Type': target.contentType });
  if (req.method === 'HEAD') return void res.end();
  createReadStream(target.file).pipe(res);
}

function refuse(res: ServerResponse): void {
  if (res.headersSent) return;
  res.writeHead(403, { 'Content-Length': '0' }).end();
}

function refuseUpgrade(socket: Duplex): void {
  socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
}

function send(out: HubClient, frame: Frame): void {
  try {
    out.send(frame);
  } catch {
    // A page that can't take a frame has gone; its socket's close clears it.
  }
}
