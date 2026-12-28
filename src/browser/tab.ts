import { setTimeout as wait } from 'node:timers/promises';
import { isPrivateAddress } from '../tools/netguard';
import { plainLine } from '../util/text';
import { BrowserError } from './errors';
import { type Focus, type InPageCall, type Stopped, TOLD, type Told } from './inpage';
import type { CdpEvent, CdpPipe, EventParams, FrameInfo } from './pipe';
import type { SignedIn } from './signedin';
import { type PageRequest, type Site, siteOf } from './site';

/** One frame of a page: the page itself (no parent), or a document inside it, which may run in another process. */
export interface Frame {
  id: string;
  parent?: string;
  /** The session its commands go to: its own process's. */
  session: string;
  url: string;
  /** quail's own world in the document it shows now: gone with the document, so a call never reaches the next one. */
  world?: { context: string; origin: string; n?: number };
  /** The page's own world there, by which quail can ask what the page listens to (Tab.hearsFirst). */
  pageWorld?: string;
  /** The number of the frame's element in its parent's world (see inpage.ts), once known. */
  element?: number;
  /** A document on its way that the network rules let through: its request, and whether it is `led` (see below). */
  coming?: SetOff & { request?: string; url: string; led: boolean; done?: boolean };
  /** What pages asked of this frame, by Chrome's word, until the request comes (Tab.setOff). */
  words?: Word[];
  /** One of those was forgotten for want of room: when last, and whether the document it was about is still there. */
  forgot?: { at: number; here: boolean };
  /** Where Chrome said last that the frame is setting off to, and whether to another document. */
  starts?: { address: string; type?: string };
  /** A click or redirect led to the document it shows now from a site the owner used by hand (see SignedIn). */
  led?: boolean;
  /**
   * Whose input landed in that document last: where it goes next is a click's doing and no redirect's. The owner's leads
   * on from a site as a redirect does, since it may be the yes to a question that belongs to signing in.
   */
  touched?: 'quail' | 'owner';
  /** When a public page made way for one of this Mac in this frame. */
  wasPublicAt?: number;
}

/** A page's word for a trip of a frame: Chrome passes it on before the trip's request. */
interface Word {
  /** Where to (`bare`). */
  address: string;
  /** A link or a form was the reason, and no script. */
  byInput: boolean;
  at: number;
}

/** What sent a frame to a document, and what that means for the rules about signed-in pages (Browser.strays). */
export interface SetOff {
  /**
   * The `owner`, by the address bar or a bookmark; `quail`; a `page` by itself; or `input`, which is a link or a form,
   * and whatever can't be told.
   */
  by: 'owner' | 'quail' | 'page' | 'input';
  /** The owner chose the address, or was asked about it just now: its redirects may lead on to any site. */
  free: boolean;
}

/** How long after a public page left a frame a request without an origin may still be that page's (requestRefusal). */
const LEFT_BEHIND_MS = 2000;

/** Whether a public page made way in this frame only just now. */
export const wasPublic = (frame: Frame): boolean => Date.now() - (frame.wasPublicAt ?? 0) < LEFT_BEHIND_MS;

/** Stands for the site of a page that names none (Tab.readFrom), as the egress guard tells the owner of it. */
export const UNNAMED = "a site quail can't name";

const withoutHash = (address: string) => address.replace(/#.*$/s, '');
/** An address without what Chrome may change of it between a page's word and the request: `http` can become `https`. */
const bare = (address: string) => withoutHash(address).replace(/^https?:/, '');

/** How late a page's word may come after the request it belongs to. It was always seen to come before. */
const LATE_MS = 150;
/** How long a word may belong to a request for another address than its own. For its own it stands until that comes. */
const WORD_MS = 5000;
/** More than a page asks for in good faith, links within itself included: no request follows those. */
const MAX_WORDS = 100;
/** What Chrome gives as the reason for a trip when a link or a form was it. */
const BY_INPUT = /^(anchorClick|formSubmission)/;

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

/** An address as one line and one word without unseen characters, whole: to go on with. */
export const wholeAddress = (url: string): string => plainLine(url).replace(/\s/gu, '%20');

/** An address as quail shows it: as wholeAddress, but cut when it is long. */
export const shownAddress = (url: string): string => {
  const line = wholeAddress(url);
  return line.length > PAGE_WORDS_CHARS ? `${line.slice(0, PAGE_WORDS_CHARS)}…` : line;
};

/** What a page has to know of the browser it is in. */
export interface TabBrowser {
  readonly signedIn: SignedIn;
  /**
   * The Mac reaches the web through a proxy, so the address an answer comes from is the proxy's, often one of this Mac
   * or the local network, and says nothing of the page. That a name which quail looked up as public leads the proxy to
   * the local network is not noticed then.
   */
  readonly proxied: boolean;
  /** Whether every page and frame has long been one that Chrome passes on the words of (Tab.setOff). */
  hearsAll(): boolean;
}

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
  /** quail is sending input: every document that loads now stays shut, as it starts out (see braced in input.ts). */
  shut = false;
  /** The owner used the page by hand since quail last did something in one: it may lead anywhere (Browser.strays). */
  freed = false;
  /** What became of the input quail sent last, as the page's documents told it. */
  met: { landed?: boolean; stopped?: Stopped } = {};
  /** The address quail itself asked for and Chrome hasn't yet, and whether its redirects may lead on to any site. */
  asked?: { address: string; free: boolean };
  /** The page that opened this one, as it was then: where this one comes from, until it shows a site itself. */
  from: { addresses: string[]; led: boolean } = { addresses: [], led: false };
  /** A page opened it, also when that one is gone or can't reach it: nobody chose where it goes first. */
  byPage = false;
  /** It can speak to the page that opened it, as a window for signing in does to hand over who it was. */
  tellsOpener = false;
  /** The sites that were on the page as it logged something or had something noted: whose words those may be. */
  readonly spoke = { console: new Set<string>(), notes: new Set<string>() };
  /** The session whose event is being taken in: whose words a note or an entry of the log may hold. */
  private speaking?: string;
  /** The dialog that is open, and whether the note about it says already what became of it. */
  private dialog?: { session: string; told: boolean };
  private loading = new Set<string>();
  private requests = new Map<string, { since: number; url: string }>();
  private lastSign = Date.now();

  constructor(
    private pipe: CdpPipe,
    /** The id of the page's target, which is that of its top frame too. */
    readonly target: string,
    readonly session: string,
    private browser: TabBrowser,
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

  /** The address whose words a frame shows: its own, or that of the nearest one around it when it has none. */
  speaker(frame: Frame): string | undefined {
    const origin = frame.world?.origin ?? '';
    if (siteOf(origin)) return origin;
    const from = this.chain(frame).map((f) => this.addressOf(f));
    return from.find((address) => siteOf(address));
  }

  /**
   * Whose words a frame shows, for the record of what was read: an address, or UNNAMED when they may be of a site that
   * quail can't name. That is a document made up in a sandbox (`blob:null/…`), or a window without an address that the
   * page which opened it may write in. Undefined for Chrome's own error page and an empty window, which hold none.
   */
  readFrom(frame: Frame): string | undefined {
    const address = this.speaker(frame);
    if (address !== undefined || frame.url.startsWith('chrome-error:')) return address;
    return (frame.url !== '' && frame.url !== 'about:blank') || this.tellsOpener ? UNNAMED : undefined;
  }

  /** Whose words an entry of a list may hold: `by`'s, or those of every frame the event at hand can come from. */
  private speakers(into: Set<string>, by?: Frame): void {
    const all = [...this.frames.values()];
    for (const f of by ? [by] : all.filter((f) => this.speaking === undefined || f.session === this.speaking)) {
      const from = this.readFrom(f);
      // The origin only: a page's addresses can be many and long.
      if (from !== undefined) into.add(from === UNNAMED ? from : new URL(from).origin);
    }
  }

  note(sentence: string, by?: Frame): void {
    const known = this.notes.includes(sentence);
    if (!known && this.notes.length >= MAX_NOTES) return;
    if (!known) this.notes.push(sentence);
    this.speakers(this.spoke.notes, by);
  }

  log(entry: string, by?: Frame): void {
    this.console.push(entry);
    this.speakers(this.spoke.console, by);
    if (this.console.length <= MAX_CONSOLE) return;
    this.console.shift();
    this.consoleDropped++;
  }

  /**
   * Calls quail's script in a frame. Rejects with `gone` once the frame shows another document than it did; the one that
   * is meant can be named (`document`), for a call that follows from what was found in it.
   */
  async call<T>(
    frame: Frame,
    name: string,
    arg?: Parameters<InPageCall>[1],
    o: { ms?: number; document?: string } = {},
  ): Promise<T> {
    if (o.document !== undefined && frame.world?.context !== o.document)
      throw new BrowserError('The page changed just then. Look again.', 'gone');
    const answer = await this.evaluate<{ result: { value: T } }>(frame, name, arg, true, o.ms);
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
        awaitPromise: byValue,
      },
      { session: frame.session, ms },
    );
    if (answer.exceptionDetails) throw new BrowserError("The page's content couldn't be read.", 'gone');
    return answer;
  }

  /** Opens every document to the owner's hand, once quail has nothing more to send. */
  openAll(): void {
    for (const f of this.frames.values()) if (f.world) this.open(f);
  }

  private open(frame: Frame): void {
    // One that is gone needs no opening, and one that is busy does it when it gets to it.
    this.call(frame, 'unbrace').catch(() => {});
  }

  /**
   * Whether a page's own script may hear an input event before quail's guard does: it listens at the window, in a
   * document whose listeners were all removed (Braced.late). What can't be found out counts as yes.
   */
  async hearsFirst(frame: Frame): Promise<boolean> {
    const { pageWorld: uniqueContextId, session } = frame;
    if (!uniqueContextId) return true;
    try {
      const { result } = await this.pipe.send<{ result: { objectId: string } }>(
        'Runtime.evaluate',
        { expression: 'window', uniqueContextId },
        { session },
      );
      const { listeners } = await this.pipe.send<{ listeners: { type: string; useCapture: boolean }[] }>(
        'DOMDebugger.getEventListeners',
        { objectId: result.objectId },
        { session },
      );
      return listeners.some((l) => l.useCapture && HEARD_FIRST.test(l.type));
    } catch {
      return true;
    }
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

  /** The frame the keyboard's focus is in, the document it shows, and what has the focus there. */
  async focus(): Promise<{ frame: Frame; document: string; focus: Focus }> {
    let frame = this.top;
    for (;;) {
      const document = frame.world?.context ?? '';
      const focus = await this.call<Focus>(frame, 'focused');
      const next = focus.frame === undefined ? undefined : await this.frameIn(frame, focus.frame);
      if (focus.frame !== undefined && !next)
        throw new BrowserError("quail can't tell which frame of the page has the focus. Click a field first.", 'gone');
      if (!next) return { frame, document, focus };
      frame = next;
    }
  }

  /** Answers an open dialog with no (the page asking whether to leave it with yes, when quail is leaving). */
  async dismissDialog(): Promise<void> {
    const { dialog } = this;
    if (!dialog) return;
    this.dialog = undefined;
    if (!dialog.told) this.note('quail dismissed it.');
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
    for (let i = 0; i < 50 && frame.coming && !frame.coming.done && !this.gone; i++) await wait(20);
  }

  /** The rules let a document for a frame through: notes where it comes from, by its request. */
  expect(frame: Frame, { requestId: request, redirectedRequestId }: EventParams, url: string, setOff: SetOff): void {
    const { coming } = frame;
    const isHop = coming !== undefined && redirectedRequestId !== undefined && coming.request === redirectedRequestId;
    const goesOn = () => setOff.by !== 'owner' && this.isLed(frame, url);
    const led = isHop ? coming.led || this.browser.signedIn.isUsed(coming.url) : goesOn();
    if (led) this.browser.signedIn.ledTo(url);
    if (setOff.by === 'owner') this.freed = true;
    frame.coming = { ...setOff, request, url, led };
  }

  /** A page asked for a trip of this frame, in this window or in another. */
  wants(frame: Frame, { url = '', reason = '' }: EventParams): void {
    const word = { address: bare(url), byInput: BY_INPUT.test(reason), at: Date.now() };
    const words = [...(frame.words ?? []), word];
    if (words.length > MAX_WORDS) frame.forgot = { at: word.at, here: true };
    frame.words = words.slice(-MAX_WORDS);
  }

  /** What sent a frame to the document it asks for with this request. */
  async setOff(frame: Frame, { redirectedRequestId }: EventParams, url: string): Promise<SetOff> {
    const { coming } = frame;
    if (redirectedRequestId !== undefined)
      return coming?.request === redirectedRequestId
        ? { by: coming.by, free: coming.free }
        : { by: 'input', free: false };
    const isTop = frame === this.top;
    if (isTop && this.isAsked(url)) return { by: 'quail', free: !!this.asked?.free };
    // Chrome has no word for the first trip of a window that can't reach its opener.
    if (isTop && this.byPage && this.isBlank()) return { by: 'input', free: false };
    if (!this.wordsFor(frame, url).length) await wait(LATE_MS);
    const words = this.wordsFor(frame, url);
    const first = words.find((w) => w.address === bare(url));
    frame.words = frame.words?.filter((w) => w !== first);
    if (words.length) return { by: words.some((w) => w.byInput) ? 'input' : 'page', free: false };
    return isTop && this.isOwners(url) ? { by: 'owner', free: true } : { by: 'input', free: false };
  }

  /** The words that a request can go back to: those for its address, or else all of the last moments. */
  private wordsFor({ words = [] }: Frame, url: string): Word[] {
    const same = words.filter((w) => w.address === bare(url));
    return same.length ? same : words.filter((w) => Date.now() - w.at < WORD_MS);
  }

  /**
   * Whether the owner themselves set the page off to an address no page has a word for. Two more trips come without
   * one: a step back or forward, which a page can take too, and that of a page or frame so new that Chrome doesn't pass
   * its words on yet. (A service worker could take a third, and there are none: Chrome.judge.) Nor can it be told when
   * a word was forgotten, which may have been the one for this trip: a page can ask for so many just for that.
   */
  private isOwners(url: string): boolean {
    const { starts, forgot } = this.top;
    if (forgot && (forgot.here || Date.now() - forgot.at < WORD_MS)) return false;
    return starts?.type === 'differentDocument' && starts.address === bare(url) && this.browser.hearsAll();
  }

  /**
   * Whether a page that isn't the first of its frame is come to from a site that the owner used by hand, by a click or
   * by redirects after one. Not when quail opens it. The whole page is led on by itself or by a frame in it, which
   * Chrome lets only after input landed there.
   */
  private isLed(frame: Frame, url: string): boolean {
    if (this.isAsked(url)) return false;
    const leads = (f: Frame) => (f.led && f.touched !== 'quail') || this.browser.signedIn.isUsed(this.speaker(f) ?? '');
    if (frame !== this.top) return !!siteOf(frame.url) && this.chain(frame).some(leads);
    const leading = [...this.frames.values()].filter((f) => f === frame || f.touched);
    return leading.some(leads) || (this.isBlank() && this.from.led);
  }

  /** The page hasn't shown a site of its own yet: what opened it has the say. */
  isBlank(): boolean {
    return !this.siteOf(this.top);
  }

  /** Whether this is the address quail is going to right now, which it is once. */
  isAsked(url: string): boolean {
    return this.asked !== undefined && withoutHash(this.asked.address) === withoutHash(url);
  }

  /**
   * Where a request for a whole page starts, for the rules: the address that redirected to it, the page that is there
   * now, or the one that opened this window; nowhere when quail itself goes there.
   */
  origins({ redirectedRequestId }: EventParams, url: string): Pick<PageRequest, 'from' | 'wasPublic'> {
    const { coming } = this.top;
    if (redirectedRequestId !== undefined)
      return { from: [coming?.request === redirectedRequestId ? coming.url : 'an unknown address'] };
    if (this.isAsked(url)) return { from: [] };
    return { from: this.asOpener().addresses, wasPublic: wasPublic(this.top) };
  }

  /** Where this page comes from, for one it opens. */
  asOpener(): Tab['from'] {
    const { top } = this;
    return { addresses: this.isBlank() ? this.from.addresses : [this.addressOf(top)], led: this.isLed(top, '') };
  }

  /** Applies one event of Chrome's to what is known of the page. */
  on({ method, params: p, sessionId }: CdpEvent): void {
    const handle = HANDLERS[method];
    if (!handle || !sessionId) return;
    this.speaking = sessionId;
    try {
      handle.call(this, p, sessionId);
    } finally {
      this.speaking = undefined;
    }
  }

  frameAttached(p: EventParams, session: string): void {
    if (p.frameId) this.frames.set(p.frameId, { id: p.frameId, parent: p.parentFrameId, session, url: 'about:blank' });
  }

  frameNavigated(p: EventParams, session: string): void {
    const info = p.frame as FrameInfo;
    const frame = this.frames.get(info.id) ?? { id: info.id, parent: info.parentId, session, url: 'about:blank' };
    const url = info.url + (info.urlFragment ?? '');
    const was = this.siteOf(frame);
    const led = this.arrivesLed(frame, info.url);
    if (was && !was.local && siteOf(url)?.local) frame.wasPublicAt = Date.now();
    // Frames inside went with the old document; they are told of again when the new one has them.
    for (const f of [...this.frames.values()]) if (f.parent === info.id) this.dropFrame(f.id);
    if (frame.session !== session) Object.assign(frame, { world: undefined, pageWorld: undefined });
    Object.assign(frame, { session, url, coming: undefined, led, touched: undefined });
    if (frame.forgot) frame.forgot.here = false;
    this.frames.set(info.id, frame);
    if (info.id === this.target) this.visits++;
    if (info.id === this.target && siteOf(url)) this.handOver();
    if (this.isAsked(url)) this.asked = undefined;
    this.sign();
  }

  /** Whether the document that shows in a frame now is one that a site used by hand led to (Frame.led). */
  private arrivesLed(frame: Frame, url: string): boolean {
    if (frame.coming && frame.coming.url === url) return frame.coming.led;
    // One that quail wasn't asked about: written on the spot (about:blank), or from a site's own service worker.
    const led = this.isLed(frame, url);
    if (led) this.browser.signedIn.ledTo(url);
    return led;
  }

  dropFrame(id: string): void {
    for (const f of [...this.frames.values()]) if (f.parent === id) this.dropFrame(f.id);
    if (id !== this.target) this.frames.delete(id);
    this.loading.delete(id);
  }

  /** A frame moved to a process of its own: its commands go there from now on. */
  frameSession(id: string, session: string, url: string): void {
    const frame = this.frames.get(id);
    if (!frame) return;
    Object.assign(frame, { session, world: undefined, pageWorld: undefined });
    if (url !== 'about:srcdoc') return;
    // Written on the spot, it is there already, and Chrome never says that it stopped loading.
    frame.url = url;
    this.loading.delete(id);
  }

  worldMade({ context }: EventParams, session: string): void {
    const frame = context?.auxData?.frameId === undefined ? undefined : this.frames.get(context.auxData.frameId);
    if (!frame || !context) return;
    if (context.auxData?.isDefault) frame.pageWorld = context.uniqueId;
    if (context.name !== WORLD) return;
    const world = { context: context.uniqueId, origin: context.origin, n: context.id };
    Object.assign(frame, { session, world });
    if (!this.shut) this.open(frame);
    this.sign();
  }

  /** What the script in a document reports by itself (Told). */
  told(p: EventParams, session: string): void {
    if (p.name !== TOLD || !p.payload) return;
    const what = JSON.parse(p.payload) as Told;
    const frame = [...this.frames.values()].find(
      (f) => f.session === session && f.world?.n !== undefined && f.world.n === p.executionContextId,
    );
    if ('stopped' in what) this.met.stopped ??= what.stopped;
    else if (frame) frame.touched = 'hand' in what ? 'owner' : 'quail';
    if ('landed' in what) this.met.landed = true;
    if (!('hand' in what)) return;
    this.freed = true;
    if (!what.as) return;
    // By the address it was in: that document may be gone by now, and another one in its place.
    const at = siteOf(what.hand) ? what.hand : frame && this.speaker(frame);
    this.browser.signedIn.usedByHand(at ?? this.speaker(this.top) ?? '');
    // A frame for signing in signs in to the page around it.
    const around = what.as === 'signIn' ? (frame ? this.chain(frame) : [this.top]) : [];
    for (const f of around) this.browser.signedIn.usedByHand(this.speaker(f) ?? '');
    this.handOver();
  }

  /** Counts the page that opened this one as led to, once this one shows a site that the owner used by hand. */
  private handOver(): void {
    if (!this.tellsOpener || !this.browser.signedIn.isUsed(this.addressOf(this.top))) return;
    for (const address of this.from.addresses) this.browser.signedIn.ledTo(address);
  }

  worldGone(context: string | undefined, session: string): void {
    for (const f of this.frames.values()) {
      if (f.session !== session) continue;
      if (context === undefined || f.world?.context === context) f.world = undefined;
      if (context === undefined || f.pageWorld === context) f.pageWorld = undefined;
    }
  }

  load(frame: string | undefined, on: boolean): void {
    if (frame === undefined) return;
    if (on) this.loading.add(frame);
    else this.loading.delete(frame);
    const known = this.frames.get(frame);
    if (known?.coming && !on) known.coming.done = true;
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
    if (this.browser.proxied || p.type !== 'Document' || !ip || siteOf(response.url)?.local || !isPrivateAddress(ip))
      return;
    this.note(`${shownAddress(response.url)} led to the local network, so quail closed the page.`);
    this.leaving = true;
    this.pipe.send('Page.navigate', { url: 'about:blank' }, { session: this.session }).catch(() => {});
  }

  dialogOpened(p: EventParams, session: string): void {
    this.dialog = { session, told: this.acting || p.type === 'beforeunload' };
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

/** The events that quail's guard has to hear before the page does. */
const HEARD_FIRST = /^(pointer(down|up)|mouse(down|up)|(aux|dbl)?click|contextmenu|key(down|press|up)|beforeinput)$/;

/** The name of quail's own world in every document. */
export const WORLD = 'quail';

const describeArgs = (p: EventParams) =>
  (p.args ?? []).map((a) => (a.value === undefined ? (a.description ?? a.type) : String(a.value))).join(' ');

/** What each event of a page's session changes. */
const HANDLERS: Record<string, (this: Tab, p: EventParams, session: string) => void> = {
  'Page.frameAttached': Tab.prototype.frameAttached,
  'Page.frameStartedNavigating'(p) {
    const frame = p.frameId ? this.frames.get(p.frameId) : undefined;
    if (frame) frame.starts = { address: bare(p.url ?? ''), type: p.navigationType };
  },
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
  'Runtime.bindingCalled': Tab.prototype.told,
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
