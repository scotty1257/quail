import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import type WebSocket from 'ws';
import type { Session } from '../agent/session';
import type { HubClient, HubConnection, RequestFrame } from '../engine/hub';
import { MockupBridge, type MockupRequest, PICTURE_TIMEOUT_MS } from '../engine/mockuplink';
import { decodeFrame } from '../engine/protocol';
import type { ErrorCode } from '../engine/protocol/errors';
import type { Frame } from '../engine/protocol/frames';
import { SNAPSHOT_TIMEOUT_MS, ViewerBridge, type ViewerRequest } from '../engine/viewerlink';
import type { ViewerShown } from '../interaction/slash/host';
import type { Mockups } from '../mockup/mockups';
import type { MockupSummary } from '../mockup/store';
import type { Viewer3d } from '../model3d/viewer';
import { ViewerServer } from './viewerserver';
import { serveSocket } from './wschannel';

export { TOKEN_TTL_MS } from './viewerserver';

type Controller = NonNullable<Extract<Frame, { kind: 'event' }>['controller']>;
type MeshRequest = Extract<RequestFrame, { method: 'viewer.mesh' }>;

/**
 * The session id the viewer page and this window use in every frame. A terminal has one conversation, so the id says
 * nothing; it is not the session's own id, which the page has no need to learn. web/src/viewer-page.tsx uses the same.
 */
export const TERMINAL_VIEWER_SESSION = 'terminal';

/** The window's one client for the bridges: one page at a time, and its next connection is the same page. */
const PAGE = 1;

const VIEWER_METHODS = new Set<string>([
  'viewer.mesh',
  'viewer.snapshot',
  'viewer.camera',
  'viewer.clip',
  'viewer.select',
  'viewer.flag',
]);

const MOCKUP_METHODS = new Set<string>([
  'mockup.html',
  'mockup.picture',
  'mockup.open',
  'mockup.pick',
  'mockup.point',
  'mockup.keep',
]);

/** What the window shows of a session: its 3D viewer and its mockups. A Session is one. */
export interface Followed {
  viewer3d?: Viewer3d;
  mockups?: Mockups;
}

/** Which of the two the model showed, for the words the window says on its own. */
type Shown = 'viewer' | 'mockups';

/** What the owner is told to open, and what couldn't start, for each. */
const WORDS: Record<Shown, { open: string; window: string }> = {
  viewer: { open: 'the 3D viewer', window: 'The 3D viewer' },
  mockups: { open: 'the mockups', window: 'The mockups window' },
};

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
  /**
   * Tells the owner something the window did on its own, when the model's open started it: the URL to open by hand
   * when the browser could not be opened, or why the window could not start. /view3d says these itself.
   */
  notify(text: string, tone: 'info' | 'error'): void;
}

/**
 * The terminal's viewer window: the page served by a ViewerServer (src/web/viewerserver.ts, which does the
 * authentication), opened in the browser, and spoken to in the viewer and mockup frames only. The server allows one
 * page at a time, so that one page carries both the 3D viewer and the Mockups pane over its one socket: a /view3d and
 * a /mockup share the window rather than cutting each other off. One per interactive terminal; it follows whichever
 * Viewer3d and Mockups the terminal's session has, through the hub's own ViewerBridge and MockupBridge, so a page here
 * is told exactly what a hub client is told and its answers are checked exactly as the hub checks them. The page's
 * socket is served by serveSocket, so the hello, the frame cap and the binary refusal are the hub's too.
 */
export class TermViewer {
  private readonly bridge: ViewerBridge;
  private readonly mockupBridge: MockupBridge;
  private viewer?: Viewer3d;
  private mockups?: Mockups;
  /**
   * The followed mockups' sets as they were when followed (name to their versions' letters and change times): a
   * resumed conversation's sets are not news, and open nothing until the model changes them.
   */
  private mockupsAtFollow = new Map<string, string>();
  /** Sets (by name, as findSet matches them) a browser was opened for in this conversation: each opens one once. */
  private readonly setsShownFor = new Set<string>();
  /** True once the followed viewer's restore has settled: scenes before that are a resumed part, not a new open. */
  private armed = false;
  /** Parts (by mesh id) a browser was opened for, or that were open when followed: each opens a browser once. */
  private readonly shownFor = new Set<string>();
  private server?: ViewerServer;
  private starting?: Promise<ViewerServer>;
  /** The page's frame client from the moment its socket is served; `greeted` once its hello was answered. */
  private page?: { out: HubClient; greeted: boolean };
  private seq = 0;
  /**
   * Snapshot and picture requests made while no page could be told; sent to the next one that says hello, if still
   * wanted.
   */
  private held: { controller: Controller; at: number }[] = [];
  /** The show in progress; `claimed` once /view3d or /mockup waits on it too, so it, not a notice, tells the owner. */
  private showing?: { promise: Promise<ViewerShown>; claimed: boolean };
  private closed = false;

  constructor(private readonly o: TermViewerOptions) {
    // While the server runs a page is expected (the browser takes a moment), so a snapshot or a picture waits for one.
    const viewers = () => (this.server || this.starting ? [PAGE] : []);
    this.bridge = new ViewerBridge({ emit: (c) => this.emit(c), session: () => o.session(), viewers });
    // Keep saves into the folder of the session the terminal runs now, by its rules, and /undo there reverts it.
    this.mockupBridge = new MockupBridge({ emit: (c) => this.emit(c), viewers, session: () => o.session() });
  }

  /**
   * Links the window to the session's Viewer3d and Mockups: called with the first session and whenever the terminal's
   * session changes. A different viewer or Mockups (/resume, /clear) is linked and the old one unlinked, its waiting
   * snapshot or picture requests dropped, and a connected page told the new scene or summary. A part the new viewer
   * had open, or is opening again from its save, and the sets the new Mockups came with, open no browser.
   */
  follow(s: Followed | undefined): void {
    if (this.closed) return;
    this.followMockups(s?.mockups);
    this.followViewer(s?.viewer3d);
  }

  private followMockups(mockups: Mockups | undefined): void {
    if (mockups !== this.mockups) {
      this.mockups = mockups;
      this.held = this.held.filter((h) => h.controller.kind !== 'mockup.picture.requested');
      // Another conversation: a set named as one before (/clear, /resume) is a new set, and opens the browser again.
      this.setsShownFor.clear();
      this.mockupsAtFollow = new Map((mockups?.store.sets ?? []).map((set) => [setKey(set.name), versionsOf(set)]));
    }
    this.mockupBridge.follow(mockups);
  }

  private followViewer(viewer: Viewer3d | undefined): void {
    const changed = viewer !== this.viewer;
    this.viewer = viewer;
    if (changed) {
      this.armed = false;
      this.held = this.held.filter((h) => h.controller.kind !== 'viewer.snapshot.requested');
    }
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
   * Shows the viewer (/view3d): nothing to do when a page is connected; otherwise a fresh URL (revoking any earlier
   * one and its cookie) opened in the browser. Starts the server first. A show already under way is shared.
   */
  show(): Promise<ViewerShown> {
    const showing = this.showing ?? this.begin();
    showing.claimed = true;
    return showing.promise;
  }

  /** A fresh one-time URL for the viewer page, starting the server if needed. Any page holding the viewer loses it. */
  async url(): Promise<string> {
    const server = await this.start();
    if (this.closed) throw new Error('The viewer window has closed.');
    return server.mintUrl();
  }

  /**
   * Stops serving for good: the page is disconnected, the port freed, the viewer and mockups unlinked and their
   * snapshots and pictures failed.
   */
  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.held = [];
    this.page = undefined;
    this.bridge.close();
    this.mockupBridge.close();
    this.viewer = undefined;
    this.mockups = undefined;
    this.server?.close();
  }

  private begin(): { promise: Promise<ViewerShown>; claimed: boolean } {
    const showing = {
      claimed: false,
      promise: this.showOnce().finally(() => {
        if (this.showing === showing) this.showing = undefined;
      }),
    };
    this.showing = showing;
    return showing;
  }

  private async showOnce(): Promise<ViewerShown> {
    await this.start();
    if (this.page) return { kind: 'connected' };
    const url = await this.url();
    const opened = await this.o.open(url).catch(() => false);
    return opened ? { kind: 'opened' } : { kind: 'unopened', url };
  }

  /**
   * The model opened a part, or showed a set of mockups, the owner hasn't seen here: show it. Nobody waits on this
   * show unless /view3d or /mockup claims it, so a URL the browser couldn't take, or a window that couldn't start, is
   * told to the owner as a notice. The server starts before this returns, so a picture asked for next waits for the
   * page (it is held) instead of failing for want of one.
   */
  private showForModel(what: Shown): void {
    if (this.showing) return;
    const showing = this.begin();
    showing.promise.then(
      (shown) => {
        if (!showing.claimed && shown.kind === 'unopened')
          this.o.notify(`Open ${WORDS[what].open} at ${shown.url}`, 'info');
      },
      (e: Error) => {
        if (!showing.claimed) this.o.notify(`${WORDS[what].window} couldn't start: ${e.message}`, 'error');
      },
    );
  }

  private start(): Promise<ViewerServer> {
    if (this.server) return Promise.resolve(this.server);
    this.starting ??= ViewerServer.start({
      staticDir: this.o.staticDir ?? fileURLToPath(new URL('./web', import.meta.url)),
      onPage: (ws, holds) => this.serve(ws, holds),
    })
      .then((server) => {
        if (this.closed) server.close();
        else this.server = server;
        return server;
      })
      .finally(() => {
        this.starting = undefined;
      });
    return this.starting;
  }

  /**
   * The page's socket, which the server has authenticated. It is served as a hub client of a hub that knows only the
   * viewer and the mockups (see handle); the scene, the mockups' summary and any held snapshot or picture request go
   * to it once its hello has been answered, so the protocol's hello-first order holds.
   */
  private serve(ws: WebSocket, holds: () => boolean): void {
    let page: { out: HubClient; greeted: boolean } | undefined;
    serveSocket(
      ws,
      {
        attach: (out): HubConnection => {
          page = { out, greeted: false };
          this.page = page;
          return {
            handle: async (frame) => this.handle(out, frame),
            detach: () => {
              if (this.page === page) this.page = undefined;
            },
          };
        },
      },
      holds,
    );
    // Registered after serveSocket's own listener, so the ready frame has gone out when this runs.
    const hello = (data: unknown, isBinary: boolean) => {
      if (isBinary) return;
      const decoded = decodeFrame(String(data));
      if (!decoded.ok || decoded.frame.kind !== 'hello') return;
      ws.off('message', hello);
      if (page && this.page === page) this.greet(page);
    };
    ws.on('message', hello);
  }

  /**
   * The page said hello: tell it the scene and the mockups now (the summary before any picture of it is asked for),
   * and any snapshot or picture request still worth answering.
   */
  private greet(page: { out: HubClient; greeted: boolean }): void {
    page.greeted = true;
    this.sendEvent(page.out, { kind: 'viewer.scene', ...this.bridge.state() });
    this.sendEvent(page.out, { kind: 'mockups.changed', mockups: this.mockupBridge.state() });
    const wanted = this.held.filter(stillWanted);
    this.held = [];
    for (const h of wanted) this.sendEvent(page.out, h.controller);
  }

  /** Serves one request from the page. Always one reply; anything that isn't a viewer or mockup method is refused. */
  private async handle(out: HubClient, frame: RequestFrame) {
    const reply = (served: { ok: true; result: Record<string, unknown> } | { ok: false; error: Problem }) =>
      send(out, { kind: 'reply', requestId: frame.requestId, ...served });
    if (isMockupRequest(frame)) {
      if (frame.params.sessionId !== TERMINAL_VIEWER_SESSION)
        return reply(problem('notFound', "This window shows only the terminal's mockups."));
      try {
        return reply(await this.mockupBridge.handle(frame, PAGE));
      } catch {
        return reply(problem('invalid', 'The mockups could not do that. Reload the page, then try again.'));
      }
    }
    if (!isViewerRequest(frame))
      return reply(
        problem(
          'invalid',
          'This window shows only the 3D viewer and the mockups. Use the terminal for everything else.',
        ),
      );
    if (frame.params.sessionId !== TERMINAL_VIEWER_SESSION)
      return reply(problem('notFound', "This window shows only the terminal's 3D viewer."));
    try {
      if (frame.method !== 'viewer.mesh') return reply(this.bridge.handle(frame, PAGE));
      const mesh = this.bridge.mesh(out.maxBinaryBytes);
      if (!mesh.ok) return reply(mesh);
      reply({ ok: true, result: { meshId: mesh.meshId, bytes: mesh.bytes.byteLength } });
      out.sendBinary?.(mesh.bytes);
    } catch {
      reply(problem('invalid', 'The viewer could not do that. Reload the page, then try again.'));
    }
  }

  /**
   * The bridges' events: to a greeted page; a snapshot or picture request is held for the next one if there is none.
   * A summary is never held: the page is told the one there is then when it says hello.
   */
  private emit(controller: Controller) {
    if (controller.kind === 'viewer.scene') this.partShown(controller.meshId);
    if (controller.kind === 'mockups.changed') this.setsShown(controller.mockups);
    if (this.page?.greeted) return this.sendEvent(this.page.out, controller);
    if (controller.kind !== 'viewer.snapshot.requested' && controller.kind !== 'mockup.picture.requested') return;
    this.held = this.held.filter(stillWanted);
    if (controller.kind === 'mockup.picture.requested') this.pictureWithoutPage();
    this.held.push({ controller, at: Date.now() });
  }

  /**
   * A picture is asked for and no page is attached: the owner closed the window, or none was ever opened. Open it
   * again, so the held request is answered by the new page rather than waiting out its timeout. Once per burst: not
   * while a show is under way, nor while an earlier picture is already held for the page that opening brings.
   */
  private pictureWithoutPage(): void {
    if (this.page || this.closed || this.showing) return;
    if (this.held.some((h) => h.controller.kind === 'mockup.picture.requested')) return;
    this.showForModel('mockups');
  }

  /** A part the clients may see: the first time, once the viewer is armed and no page shows it, opens the browser. */
  private partShown(meshId: string | null): void {
    if (!meshId || this.shownFor.has(meshId)) return;
    this.shownFor.add(meshId);
    if (!this.armed || this.page || this.closed) return;
    this.showForModel('viewer');
  }

  /**
   * The mockups changed: a set that is new since they were followed, or one whose versions the model has changed
   * since, opens the browser the first time, when no page shows the window. The owner's own picks and opens change no
   * version, so they open nothing.
   */
  private setsShown(summary: MockupSummary): void {
    let fresh = false;
    for (const set of summary.sets) {
      const key = setKey(set.name);
      if (this.setsShownFor.has(key) || this.mockupsAtFollow.get(key) === versionsOf(set)) continue;
      this.setsShownFor.add(key);
      fresh = true;
    }
    if (!fresh || this.page || this.closed) return;
    this.showForModel('mockups');
  }

  private sendEvent(out: HubClient, controller: Controller): void {
    this.seq += 1;
    send(out, { kind: 'event', sessionId: TERMINAL_VIEWER_SESSION, seq: this.seq, controller });
  }
}

/**
 * Starts the terminal's viewer server for a session's viewer and mockups and returns a fresh one-time URL for its
 * page, without opening a browser; `close` stops it. The terminal itself keeps a TermViewer, which also follows
 * session changes and opens the browser; this is the server on its own.
 */
export async function startTermViewer(s: Followed, o: TermViewerOptions): Promise<{ url: string; close(): void }> {
  const viewerWindow = new TermViewer(o);
  viewerWindow.follow(s);
  try {
    return { url: await viewerWindow.url(), close: () => viewerWindow.close() };
  } catch (e) {
    viewerWindow.close();
    throw e;
  }
}

/**
 * Opens a URL in the default browser with macOS `open`, by its absolute path and with the URL as an argument (no
 * shell, no PATH lookup: `npm run dev` puts node_modules/.bin first, where a dependency's `open` would get the live
 * token). False when that failed, so the caller prints the URL instead.
 */
export function openInBrowser(url: string): Promise<boolean> {
  if (process.platform !== 'darwin') return Promise.resolve(false);
  return new Promise((resolve) => {
    execFile('/usr/bin/open', [url], { timeout: 10_000 }, (error) => resolve(!error));
  });
}

type Problem = { code: ErrorCode; message: string };

const problem = (code: ErrorCode, message: string) => ({ ok: false as const, error: { code, message } });

function isViewerRequest(frame: RequestFrame): frame is ViewerRequest | MeshRequest {
  return VIEWER_METHODS.has(frame.method);
}

function isMockupRequest(frame: RequestFrame): frame is MockupRequest {
  return MOCKUP_METHODS.has(frame.method);
}

/** Whether a held request may still be answered: its bridge waits as long for it as the timeout says. */
function stillWanted(h: { controller: Controller; at: number }): boolean {
  const timeout = h.controller.kind === 'mockup.picture.requested' ? PICTURE_TIMEOUT_MS : SNAPSHOT_TIMEOUT_MS;
  return Date.now() - h.at < timeout;
}

/** A set's name as findSet matches it: trimmed, any case. */
const setKey = (name: string) => name.trim().toLowerCase();

/** A set's versions as letters and change times: what changes when the model shows a version, and nothing else. */
const versionsOf = (set: { versions: readonly { letter: string; changedAt: number }[] }) =>
  set.versions.map((v) => `${v.letter}${v.changedAt}`).join(' ');

function send(out: HubClient, frame: Frame): void {
  try {
    out.send(frame);
  } catch {
    // A page that can't take a frame has gone; its socket's close clears it.
  }
}
