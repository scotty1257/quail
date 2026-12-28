import { setTimeout as wait } from 'node:timers/promises';
import { isPrivateAddress } from '../tools/netguard';
import { plainLine } from '../util/text';
import { BrowserError } from './errors';
import type { Focus, InPageCall } from './inpage';
import type { CdpEvent, CdpPipe, EventParams, FrameInfo } from './pipe';
import { type Site, siteOf } from './site';

/** One frame of a page: the page itself (no parent), or a document inside it, which may run in another process. */
export interface Frame {
  id: string;
  parent?: string;
  /** The session its commands go to: its own process's. */
  session: string;
  url: string;
  /** quail's own world in the document it shows now: gone with the document, so a call never reaches the next one. */
  world?: { context: string; origin: string };
  /** The number of the frame's element in its parent's world (see inpage.ts), once known. */
  element?: number;
  /** A document on its way that the network rules let through. */
  coming?: boolean;
  /** When a public page made way for one of this Mac in this frame. */
  wasPublicAt?: number;
}

/** What the page did that the model must hear of, as sentences; kept until the next answer. */
const MAX_NOTES = 8;
const MAX_CONSOLE = 200;
/** A request older than this doesn't keep the page from counting as settled: a poll or a stream never ends. */
const LONG_REQUEST_MS = 2500;
const QUIET_MS = 300;
const PAGE_WORDS_CHARS = 300;

/** A page's words inside a sentence of quail's: one line, quoted, so they can't pass for the sentence. */
export const pageWords = (text: string, max = PAGE_WORDS_CHARS): string => {
  const line = plainLine(text);
  return JSON.stringify(line.length > max ? `${line.slice(0, max)}…` : line);
};

/** An address as quail shows it: one line without unseen characters, cut when it is long. */
export const shownAddress = (url: string): string => {
  const line = plainLine(url);
  return line.length > PAGE_WORDS_CHARS ? `${line.slice(0, PAGE_WORDS_CHARS)}…` : line;
};

/**
 * One page in quail's browser window: its frames as they are now, what it does on the way (loading, dialogs, errors),
 * and calls into quail's world in each frame. Chrome's events keep it up to date (`on`).
 */
export class Tab {
  readonly frames = new Map<string, Frame>();
  /** What happened that the model hasn't been told yet. */
  notes: string[] = [];
  /** Errors, warnings and failed requests since the model last read them. */
  console: string[] = [];
  /** Entries of `console` dropped for want of room. */
  consoleDropped = 0;
  /** How many documents the page itself has shown: another number is another page. */
  visits = 0;
  gone = false;
  /** quail is doing something in the page, so a dialog that opens is its doing and is dismissed at once. */
  acting = false;
  /** quail is leaving the page, so its question whether to is answered with yes. */
  leaving = false;
  private dialog?: { session: string };
  private loading = new Set<string>();
  private requests = new Map<string, { since: number; url: string }>();
  private lastSign = Date.now();

  constructor(
    private pipe: CdpPipe,
    /** The id of the page's target, which is that of its top frame too. */
    readonly target: string,
    readonly session: string,
  ) {
    this.frames.set(target, { id: target, session, url: 'about:blank' });
  }

  get top(): Frame {
    return this.frames.get(this.target) as Frame;
  }

  /** The frame and those around it, from the inside out. */
  chain(frame: Frame): Frame[] {
    const chain = [frame];
    for (let at = frame.parent; at !== undefined; at = chain.at(-1)?.parent) {
      const parent = this.frames.get(at);
      if (!parent || chain.includes(parent)) break;
      chain.push(parent);
    }
    return chain;
  }

  /**
   * Whose words and fields a frame's are: the origin its document runs as, which for a blank or written-in frame is
   * the page's that made it. A frame without one (a sandboxed one) is its address's.
   */
  siteOf(frame: Frame): Site | undefined {
    return siteOf(frame.world?.origin ?? '') ?? siteOf(frame.url);
  }

  addressOf(frame: Frame): string {
    return siteOf(frame.url) ? frame.url : (frame.world?.origin ?? frame.url);
  }

  note(sentence: string): void {
    if (this.notes.length < MAX_NOTES && !this.notes.includes(sentence)) this.notes.push(sentence);
  }

  log(entry: string): void {
    this.console.push(entry);
    if (this.console.length <= MAX_CONSOLE) return;
    this.console.shift();
    this.consoleDropped++;
  }

  /** Calls quail's script in a frame. Rejects with `gone` once the frame shows another document than it did. */
  async call<T>(frame: Frame, name: string, arg?: Parameters<InPageCall>[1], ms?: number): Promise<T> {
    const answer = await this.evaluate<{ result: { value: T } }>(frame, name, arg, true, ms);
    return answer.result.value;
  }

  private async evaluate<T>(frame: Frame, name: string, arg: unknown, byValue: boolean, ms?: number): Promise<T> {
    if (!frame.world) throw new BrowserError('The page is still loading, or it is gone.', 'gone');
    const answer = await this.pipe.send<T & { exceptionDetails?: { text: string } }>(
      'Runtime.evaluate',
      {
        expression: `quail(${JSON.stringify(name)}, ${JSON.stringify(arg) ?? 'undefined'})`,
        uniqueContextId: frame.world.context,
        returnByValue: byValue,
      },
      { session: frame.session, ms },
    );
    if (answer.exceptionDetails) throw new BrowserError("The page's content couldn't be read.", 'gone');
    return answer;
  }

  /** The frame that element `id` of `parent` holds. */
  async frameIn(parent: Frame, id: number): Promise<Frame | undefined> {
    for (const f of this.frames.values()) if (f.parent === parent.id && f.element === id) return f;
    const node = await this.describe(parent, id);
    const frame = node?.frameId === undefined ? undefined : this.frames.get(node.frameId);
    if (frame) frame.element = id;
    return frame;
  }

  /** Whether an element hides what is inside it from every script, quail's too (a closed shadow root). */
  async hidesInside(frame: Frame, id: number): Promise<boolean> {
    const node = await this.describe(frame, id);
    return !node || !!node.shadowRoots?.some((root) => root.shadowRootType === 'closed');
  }

  private async describe(frame: Frame, id: number) {
    const found = await this.evaluate<{ result: { objectId?: string } }>(frame, 'element', id, false);
    const { objectId } = found.result;
    if (!objectId) return;
    const { node } = await this.pipe.send<{
      node: { frameId?: string; shadowRoots?: { shadowRootType?: string }[] };
    }>('DOM.describeNode', { objectId, pierce: true }, { session: frame.session });
    return node;
  }

  /** The frame the keyboard's focus is in, and what has it there. */
  async focus(): Promise<{ frame: Frame; focus: Focus }> {
    let frame = this.top;
    for (;;) {
      const focus = await this.call<Focus>(frame, 'focused');
      const next = focus.frame === undefined ? undefined : await this.frameIn(frame, focus.frame);
      if (focus.frame !== undefined && !next)
        throw new BrowserError("quail can't tell which frame of the page has the focus. Click a field first.", 'gone');
      if (!next) return { frame, focus };
      frame = next;
    }
  }

  /** Answers an open dialog with no (the page asking whether to leave it with yes, when quail is leaving). */
  async dismissDialog(): Promise<void> {
    const { dialog } = this;
    if (!dialog) return;
    this.dialog = undefined;
    const params = { accept: this.leaving };
    await this.pipe.send('Page.handleJavaScriptDialog', params, { session: dialog.session }).catch(() => {});
  }

  /** Waits until the page has been still for a moment, or `ms` are over: a page that never rests is taken as it is. */
  async settle(ms: number, signal: AbortSignal): Promise<void> {
    const end = Date.now() + ms;
    this.lastSign = Date.now();
    while (!this.gone && Date.now() < end) {
      await wait(50, undefined, { signal });
      const waited = Date.now();
      const busy = [...this.requests.values()].some((r) => waited - r.since < LONG_REQUEST_MS);
      if (!busy && !this.loading.size && this.top.world && waited - this.lastSign >= QUIET_MS) return;
    }
  }

  /** Waits for a document on its way in a frame to arrive, so that a request is judged by the page that made it. */
  async arrival(frame: Frame): Promise<void> {
    for (let i = 0; i < 50 && frame.coming && !this.gone; i++) await wait(20);
  }

  /** Applies one event of Chrome's to what is known of the page. */
  on({ method, params: p, sessionId }: CdpEvent): void {
    const handle = HANDLERS[method];
    if (handle && sessionId) handle.call(this, p, sessionId);
  }

  frameAttached(p: EventParams, session: string): void {
    if (p.frameId) this.frames.set(p.frameId, { id: p.frameId, parent: p.parentFrameId, session, url: 'about:blank' });
  }

  frameNavigated(p: EventParams, session: string): void {
    const info = p.frame as FrameInfo;
    const frame = this.frames.get(info.id) ?? { id: info.id, parent: info.parentId, session, url: 'about:blank' };
    const url = info.url + (info.urlFragment ?? '');
    const was = this.siteOf(frame);
    if (was && !was.local && siteOf(url)?.local) frame.wasPublicAt = Date.now();
    // Frames inside went with the old document; they are told of again when the new one has them.
    for (const f of [...this.frames.values()]) if (f.parent === info.id) this.dropFrame(f.id);
    if (frame.session !== session) frame.world = undefined;
    Object.assign(frame, { session, url, coming: false });
    this.frames.set(info.id, frame);
    if (info.id === this.target) this.visits++;
    this.sign();
  }

  dropFrame(id: string): void {
    for (const f of [...this.frames.values()]) if (f.parent === id) this.dropFrame(f.id);
    if (id !== this.target) this.frames.delete(id);
    this.loading.delete(id);
  }

  /** A frame moved to a process of its own: its commands go there from now on. */
  frameSession(id: string, session: string): void {
    const frame = this.frames.get(id);
    if (frame) Object.assign(frame, { session, world: undefined });
  }

  worldMade({ context }: EventParams, session: string): void {
    const frame = context?.auxData?.frameId === undefined ? undefined : this.frames.get(context.auxData.frameId);
    if (!frame || !context || context.name !== WORLD) return;
    Object.assign(frame, { session, world: { context: context.uniqueId, origin: context.origin } });
    this.sign();
  }

  worldGone(context: string | undefined, session: string): void {
    for (const f of this.frames.values())
      if (f.session === session && (context === undefined || f.world?.context === context)) f.world = undefined;
  }

  load(frame: string | undefined, on: boolean): void {
    if (frame === undefined) return;
    if (on) this.loading.add(frame);
    else this.loading.delete(frame);
    const known = this.frames.get(frame);
    if (known && !on) known.coming = false;
    this.sign();
  }

  request(p: EventParams): void {
    if (p.requestId) this.requests.set(p.requestId, { since: Date.now(), url: p.request?.url ?? '' });
    this.sign();
  }

  requestDone(p: EventParams): void {
    const known = p.requestId ? this.requests.get(p.requestId) : undefined;
    if (p.requestId) this.requests.delete(p.requestId);
    this.sign();
    // A request the page gave up itself is no failure, and one quail stopped is in the list already (Chrome.judge).
    if (!p.errorText || p.canceled || /BLOCKED_BY_CLIENT|ERR_ABORTED/.test(p.errorText)) return;
    this.log(`failed request ${pageWords(known?.url ?? '')}: ${plainLine(p.errorText)}`);
  }

  response(p: EventParams): void {
    const { response } = p;
    if (!response) return;
    // Chrome asks every site for its icon, and a page without one has no fault to mend.
    const icon = /\/favicon\.ico$/.test(response.url);
    if (response.status >= 400 && !icon) this.log(`failed request ${pageWords(response.url)}: ${response.status}`);
    // The name led to a public address when quail looked it up, and Chrome was sent to a private one: the page is one
    // of the local network's after all, so it goes before anyone reads it.
    const { remoteIPAddress: ip } = response;
    if (p.type !== 'Document' || !ip || siteOf(response.url)?.local || !isPrivateAddress(ip)) return;
    this.note(`${shownAddress(response.url)} led to the local network, so quail closed the page.`);
    this.leaving = true;
    this.pipe.send('Page.navigate', { url: 'about:blank' }, { session: this.session }).catch(() => {});
  }

  dialogOpened(p: EventParams, session: string): void {
    this.dialog = { session };
    const said = pageWords(p.message ?? '');
    if (p.type === 'beforeunload') {
      if (!this.leaving) this.note('The page asked whether to leave it, and quail stayed. Use open to leave it.');
    } else if (this.acting) this.note(`The page showed a dialog that said ${said}. quail dismissed it.`);
    else this.note(`The page has shown a dialog that said ${said}.`);
    // One the owner brought up in the window is theirs to answer, until quail does something in the page.
    if (this.acting) void this.dismissDialog();
  }

  dialogClosed(): void {
    this.dialog = undefined;
  }

  crashed(): void {
    this.note('The page crashed. Use open to load it again.');
    this.worldGone(undefined, this.session);
  }

  /** Something happened, so the page isn't still. */
  private sign(): void {
    this.lastSign = Date.now();
  }
}

/** The name of quail's own world in every document. */
export const WORLD = 'quail';

const describeArgs = (p: EventParams) =>
  (p.args ?? []).map((a) => (a.value === undefined ? (a.description ?? a.type) : String(a.value))).join(' ');

/** What each event of a page's session changes. */
const HANDLERS: Record<string, (this: Tab, p: EventParams, session: string) => void> = {
  'Page.frameAttached': Tab.prototype.frameAttached,
  'Page.frameNavigated': Tab.prototype.frameNavigated,
  'Page.navigatedWithinDocument'(p) {
    const frame = p.frameId ? this.frames.get(p.frameId) : undefined;
    if (frame && p.url) frame.url = p.url;
  },
  'Page.frameDetached'(p) {
    if (p.frameId && p.reason !== 'swap') this.dropFrame(p.frameId);
  },
  'Page.frameStartedLoading'(p) {
    this.load(p.frameId, true);
  },
  'Page.frameStoppedLoading'(p) {
    this.load(p.frameId, false);
  },
  'Page.javascriptDialogOpening': Tab.prototype.dialogOpened,
  'Page.javascriptDialogClosed': Tab.prototype.dialogClosed,
  'Page.fileChooserOpened'() {
    this.note("The page asked for a file. quail doesn't choose files: tell the user to do it in the browser window.");
  },
  'Runtime.executionContextCreated': Tab.prototype.worldMade,
  'Runtime.executionContextDestroyed'(p, session) {
    this.worldGone(p.executionContextUniqueId, session);
  },
  'Runtime.executionContextsCleared'(_, session) {
    this.worldGone(undefined, session);
  },
  'Runtime.consoleAPICalled'(p) {
    if (p.type === 'error' || p.type === 'warning' || p.type === 'assert')
      this.log(`${p.type === 'warning' ? 'warning' : 'error'} ${pageWords(describeArgs(p))}`);
  },
  'Runtime.exceptionThrown'(p) {
    const e = p.exceptionDetails;
    if (e) this.log(`error ${pageWords(e.exception?.description ?? e.text)}`);
  },
  'Log.entryAdded'(p) {
    const { entry } = p;
    // Failed requests come as events of their own, with their address.
    if (entry && entry.source !== 'network' && (entry.level === 'error' || entry.level === 'warning'))
      this.log(`${entry.level} ${pageWords(entry.text)}`);
  },
  'Network.requestWillBeSent': Tab.prototype.request,
  'Network.loadingFinished': Tab.prototype.requestDone,
  'Network.loadingFailed': Tab.prototype.requestDone,
  'Network.responseReceived': Tab.prototype.response,
  'Inspector.targetCrashed': Tab.prototype.crashed,
};
