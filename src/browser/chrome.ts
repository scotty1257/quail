import { type ChildProcess, execFile, spawn } from 'node:child_process';
import { existsSync, readlinkSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { Duplex } from 'node:stream';
import { setTimeout as wait } from 'node:timers/promises';
import { promisify } from 'node:util';
import { browserDir } from '../paths';
import { ensurePrivateDir } from '../privatefs';
import { systemNet } from '../tools/netguard';
import { alive } from '../util/alive';
import { serverEnv } from '../util/childenv';
import { notOwnersHome } from '../util/ownhome';
import { within } from '../util/within';
import { BrowserError } from './errors';
import { inPageScript } from './inpage';
import { type CdpEvent, CdpPipe, type EventParams } from './pipe';
import { HostReach, type PageRequest, requestRefusal } from './site';
import { type Frame, pageWords, shownAddress, Tab, WORLD } from './tab';

/** The browsers quail can drive, all built on Chrome's engine, in the order they are tried. */
const APPS = [
  'Google Chrome.app/Contents/MacOS/Google Chrome',
  'Chromium.app/Contents/MacOS/Chromium',
  'Brave Browser.app/Contents/MacOS/Brave Browser',
  'Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
];

/**
 * The browser to start: an installed one, by its full path. None with another HOME (notOwnersHome): a trial run must
 * not open windows on the owner's screen. QUAIL_CHROME_BIN is for tests, which must never start a real browser.
 */
export function chromeBin(): string | undefined {
  if (process.env.QUAIL_CHROME_BIN) return process.env.QUAIL_CHROME_BIN;
  if (notOwnersHome()) return;
  const folders = ['/Applications', join(homedir(), 'Applications')];
  return APPS.flatMap((app) => folders.map((folder) => join(folder, app))).find((path) => existsSync(path));
}

const NO_BROWSER =
  'There is no browser to use. Tell the user to install Google Chrome (https://www.google.com/chrome/); Chromium, Brave and Edge work too.';
const BUSY =
  "Another quail has the browser open, and only one can at a time. Tell the user to close that quail's browser window or that quail, then try again.";
const ENDED = 'The browser was closed. Use open to start it again.';

/** Chrome's own answer when another one has the profile: an exit code of its own, or a hand-over and a clean exit. */
const PROFILE_IN_USE = new Set([0, 21]);
const START_MS = 30_000;
const EXIT_MS = 5000;

const flags = (profile: string) => [
  '--remote-debugging-pipe',
  `--user-data-dir=${profile}`,
  '--no-first-run',
  '--no-default-browser-check',
  '--no-startup-window',
  '--hide-crash-restore-bubble',
  // The window is often behind the terminal, where Chrome would slow its timers and stop drawing.
  '--disable-backgrounding-occluded-windows',
  '--disable-renderer-backgrounding',
  '--disable-background-timer-throttling',
  // A page kept for the back button would come back without the events that tell quail of its frames.
  '--disable-features=BackForwardCache',
  // WebRTC goes around the request rules below; without UDP it can't probe the local network.
  '--force-webrtc-ip-handling-policy=disable_non_proxied_udp',
];

/** The conversation a page belongs to: it says which sites the owner allowed, and hears of pages that come and go. */
export interface TabOwner {
  allows(site: string): boolean;
  /** A page opened a window or tab of its own, or the owner did in the window. */
  opened(tab: Tab): void;
  closed(tab: Tab): void;
}

/** Only pages and frames: what a worker loads is judged with every other request, at the browser itself. */
const ATTACH = {
  autoAttach: true,
  waitForDebuggerOnStart: true,
  flatten: true,
  filter: [{ type: 'page' }, { type: 'iframe' }, { exclude: true }],
};

/** How long after a public page left a frame a request without an origin may still be that page's (requestRefusal). */
const LEFT_BEHIND_MS = 2000;

/**
 * quail's Chrome: one process for each profile folder, shared by the conversations of this quail, each with pages of
 * its own. It judges every request before it goes out, whichever page, frame or worker asks, and refuses downloads,
 * file choosers and permissions for all of them.
 */
export class Chrome {
  private static running = new Map<string, Promise<Chrome>>();

  readonly pipe: CdpPipe;
  readonly tabs = new Map<string, Tab>();
  private owners = new Map<Tab, TabOwner>();
  private sessions = new Map<string, Tab>();
  private lastOwner?: TabOwner;
  /** Windows quail asked for whose page isn't known yet: a page without an owner may be one of them. */
  private asked = 0;
  private hosts = new HostReach((host) => systemNet.resolve(host));
  private closing = false;
  private exited: Promise<void>;
  private code?: number | null;

  private constructor(private child: ChildProcess) {
    const [, , , commands, answers] = child.stdio as unknown as Duplex[];
    this.pipe = new CdpPipe(commands, answers, (e) => this.on(e));
    this.exited = new Promise((resolve) => {
      const end = (code: number | null) => {
        this.code = code;
        this.end();
        resolve();
      };
      child.once('exit', end);
      child.once('error', () => end(null));
    });
    // quail ends when it is done, open browser or not; the pipe closing then ends Chrome.
    child.unref();
    for (const end of [commands, answers]) (end as unknown as { unref?: () => void }).unref?.();
  }

  /** The Chrome of quail's profile folder, started when it isn't running; one that is closing makes way first. */
  static async start(): Promise<Chrome> {
    const profile = browserDir();
    const running = await Chrome.running.get(profile)?.catch(() => undefined);
    if (running && !running.closing) return running;
    await running?.exited;
    // Another conversation may have started it during the wait.
    const started = Chrome.running.get(profile);
    if (started) return started;
    const starting = Chrome.launch(profile);
    Chrome.running.set(profile, starting);
    const forget = () => {
      if (Chrome.running.get(profile) === starting) Chrome.running.delete(profile);
    };
    starting.then((chrome) => chrome.exited.then(forget), forget);
    return starting;
  }

  private static async launch(profile: string): Promise<Chrome> {
    const bin = chromeBin();
    if (!bin) throw new BrowserError(NO_BROWSER, 'no-browser');
    await profileFree(profile);
    ensurePrivateDir(profile);
    const child = spawn(bin, flags(profile), {
      stdio: ['ignore', 'ignore', 'ignore', 'pipe', 'pipe'],
      env: serverEnv(),
    });
    const chrome = new Chrome(child);
    try {
      await chrome.setUp();
      return chrome;
    } catch (e) {
      child.kill('SIGKILL');
      await chrome.exited;
      if (chrome.code !== undefined && chrome.code !== null && PROFILE_IN_USE.has(chrome.code))
        throw new BrowserError(BUSY, 'busy');
      if (chrome.code === null && !child.pid) throw new BrowserError(NO_BROWSER, 'no-browser');
      throw new BrowserError(`The browser didn't start (${plainReason(e)}). Tell the user.`, 'closed');
    }
  }

  /** The rules that hold for the whole browser, in place before it has a page. One that fails keeps it from starting. */
  private async setUp(): Promise<void> {
    await this.pipe.send('Browser.getVersion', {}, { ms: START_MS });
    await this.pipe.send('Fetch.enable', { patterns: [{ urlPattern: '*' }] });
    await this.pipe.send('Browser.setDownloadBehavior', { behavior: 'deny', eventsEnabled: true });
    // Granting nothing refuses everything else: camera, location, notifications, the local network, the clipboard.
    await this.pipe.send('Browser.grantPermissions', { permissions: [] });
    await this.pipe.send('Target.setAutoAttach', ATTACH);
  }

  /** A new window with an empty page, for the conversation of `owner`. */
  async openWindow(owner: TabOwner): Promise<Tab> {
    this.asked++;
    try {
      // In the background: the owner may be typing in the terminal, and those keys must not go to a page.
      const params = { url: 'about:blank', newWindow: true, background: true };
      const { targetId } = await this.pipe.send<{ targetId: string }>('Target.createTarget', params);
      for (let i = 0; i < 250 && !this.tabs.get(targetId)?.top.world; i++) await wait(20);
      const tab = this.tabs.get(targetId);
      if (!tab) throw new BrowserError(ENDED, 'closed');
      this.owners.set(tab, owner);
      this.lastOwner = owner;
      return tab;
    } finally {
      this.asked--;
      this.giveOwners();
    }
  }

  /** The conversation did something, so a page that the owner opens by hand is taken to be meant for it. */
  used(owner: TabOwner): void {
    this.lastOwner = owner;
  }

  async closeTab(tab: Tab): Promise<void> {
    tab.leaving = true;
    await this.pipe.send('Target.closeTarget', { targetId: tab.target }).catch(() => {});
    this.dropTab(tab);
  }

  /** The browser is of no more use without a page: on a Mac it would stay in the Dock without a window. */
  private async quitWhenEmpty(): Promise<void> {
    if (this.tabs.size || this.asked) return;
    this.closing = true;
    this.pipe.send('Browser.close').catch(() => {});
    const gone = this.exited.then(() => true);
    if ((await within(EXIT_MS, gone)) !== true) this.child.kill('SIGKILL');
  }

  private end(): void {
    this.pipe.end(new BrowserError(ENDED, 'closed'));
    for (const tab of [...this.tabs.values()]) this.dropTab(tab);
  }

  private dropTab(tab: Tab): void {
    if (!this.tabs.delete(tab.target)) return;
    tab.gone = true;
    for (const [session, of] of this.sessions) if (of === tab) this.sessions.delete(session);
    this.owners.get(tab)?.closed(tab);
    this.owners.delete(tab);
    if (this.code === undefined) void this.quitWhenEmpty();
  }

  private on(e: CdpEvent): void {
    const { method, params: p, sessionId } = e;
    if (method === 'Target.attachedToTarget') this.attached(p, sessionId);
    else if (method === 'Target.detachedFromTarget') this.detached(p.sessionId);
    else if (method === 'Fetch.requestPaused') void this.judge(p);
    else if (method === 'Browser.downloadWillBegin') this.download(p);
    else if (sessionId) this.sessions.get(sessionId)?.on(e);
  }

  /** A page or a frame in a process of its own came up. It waits until quail's script and rules are in place. */
  private attached(p: EventParams, parent: string | undefined): void {
    const { targetInfo: target, sessionId: session } = p;
    if (!target || !session) return;
    const opener = target.openerId === undefined ? undefined : this.tabs.get(target.openerId);
    const inTab = parent === undefined ? undefined : this.sessions.get(parent);
    if (inTab) {
      this.sessions.set(session, inTab);
      inTab.frameSession(target.targetId, session);
    } else {
      const tab = new Tab(this.pipe, target.targetId, session);
      this.tabs.set(target.targetId, tab);
      this.sessions.set(session, tab);
      const owner = opener && this.owners.get(opener);
      if (owner) this.owners.set(tab, owner);
      owner?.opened(tab);
      if (!owner) this.giveOwners();
    }
    this.prepare(session, !inTab);
  }

  /** Pages nobody has asked for are the last conversation's that used the browser: the owner opened them by hand. */
  private giveOwners(): void {
    const owner = this.lastOwner;
    if (this.asked || !owner) return;
    for (const tab of this.tabs.values()) {
      if (this.owners.has(tab)) continue;
      this.owners.set(tab, owner);
      owner.opened(tab);
    }
  }

  private prepare(session: string, page: boolean): void {
    const send = (method: string, params: object = {}) =>
      // The page can be gone again before it was ever shown; its events then say so.
      void this.pipe.send(method, params, { session }).catch(() => {});
    send('Page.enable');
    send('Page.setInterceptFileChooserDialog', { enabled: true, cancel: true });
    send('Page.addScriptToEvaluateOnNewDocument', { source: inPageScript(), worldName: WORLD, runImmediately: true });
    send('Runtime.enable');
    send('Network.enable');
    send('Log.enable');
    if (page) {
      send('Page.setPrerenderingAllowed', { isAllowed: false });
      // So that a page in a window behind others takes the focus and keys as if it were in front.
      send('Emulation.setFocusEmulationEnabled', { enabled: true });
    }
    send('Target.setAutoAttach', ATTACH);
    send('Runtime.runIfWaitingForDebugger');
  }

  private detached(session: string | undefined): void {
    const tab = session === undefined ? undefined : this.sessions.get(session);
    if (!tab || session === undefined) return;
    this.sessions.delete(session);
    if (tab.session === session) this.dropTab(tab);
    else tab.worldGone(undefined, session);
  }

  private download(p: EventParams): void {
    const tab = this.tabOf(p.frameId)?.tab ?? [...this.tabs.values()].find((t) => t.acting);
    const file = pageWords(p.suggestedFilename ?? '', 100);
    tab?.note(`The page wanted to download ${file}. quail's browser downloads nothing.`);
  }

  private tabOf(frameId: string | undefined): { tab: Tab; frame: Frame } | undefined {
    if (frameId === undefined) return;
    for (const tab of this.tabs.values()) {
      const frame = tab.frames.get(frameId);
      if (frame) return { tab, frame };
    }
  }

  /** Lets a request go out or stops it (requestRefusal). Whatever goes wrong on the way stops it. */
  private async judge(p: EventParams): Promise<void> {
    const { requestId, request } = p;
    let refusal: string | undefined = "couldn't be judged";
    try {
      refusal = request && (await this.refusalOf(p, request));
    } catch {}
    const known = this.tabOf(p.frameId);
    const document = p.resourceType === 'Document';
    if (!refusal) {
      if (document && known) known.frame.coming = true;
      return void this.pipe.send('Fetch.continueRequest', { requestId }).catch(() => {});
    }
    const told = `${shownAddress(request?.url ?? 'an address')}, which ${refusal}`;
    if (document) known?.tab.note(`quail stopped the page from going to ${told}.`);
    known?.tab.log(`blocked request ${told}`);
    // A page that is stopped leaves the one before it standing; a part of it is just missing.
    const errorReason = document ? 'Aborted' : 'BlockedByClient';
    void this.pipe.send('Fetch.failRequest', { requestId, errorReason }).catch(() => {});
  }

  private async refusalOf(p: EventParams, request: NonNullable<EventParams['request']>): Promise<string | undefined> {
    const known = this.tabOf(p.frameId);
    const reach = await this.hosts.of(request.url);
    const kind = p.resourceType !== 'Document' ? 'part' : known?.frame === known?.tab.top ? 'page' : 'frame';
    if (kind === 'part' && reach === 'local' && known) await known.tab.arrival(known.frame);
    return requestRefusal({ url: request.url, reach, kind, ...this.asker(kind, request.headers, known) });
  }

  private asker(
    kind: PageRequest['kind'],
    headers: Record<string, string>,
    known: { tab: Tab; frame: Frame } | undefined,
  ): Pick<PageRequest, 'from' | 'says' | 'wasPublic' | 'allowed'> {
    const owner = known && this.owners.get(known.tab);
    const chain = known ? known.tab.chain(known.frame) : [];
    return {
      from: chain.slice(kind === 'frame' ? 1 : 0).map((f) => (known as { tab: Tab }).tab.addressOf(f)),
      says: headers.Referer ?? headers.Origin,
      wasPublic: chain.some((f) => Date.now() - (f.wasPublicAt ?? 0) < LEFT_BEHIND_MS),
      allowed: (site) => owner?.allows(site) ?? false,
    };
  }
}

const plainReason = (e: unknown) => (e instanceof Error ? e.message.replace(/\.$/, '') : String(e));

/** How long a Chrome whose quail was killed may take to notice and end; it was seen to take 2 to 15 seconds. */
const ORPHAN_MS = 20_000;

/**
 * Throws when another quail's Chrome has the profile open, and waits for one whose quail is gone: that one is on its
 * way out. Chrome keeps a link in the profile that names its process; one left behind by a crash names a process that
 * is gone, or that is another program by now.
 */
async function profileFree(profile: string): Promise<void> {
  for (const end = Date.now() + ORPHAN_MS; ; await wait(250)) {
    const pid = lockedBy(profile);
    const parent = pid !== undefined && alive(pid) ? await parentOf(pid, profile) : undefined;
    if (parent === undefined) return;
    if (parent !== 1 || Date.now() > end) throw new BrowserError(BUSY, 'busy');
  }
}

function lockedBy(profile: string): number | undefined {
  try {
    const pid = Number(readlinkSync(join(profile, 'SingletonLock')).split('-').at(-1));
    return Number.isInteger(pid) && pid > 0 ? pid : undefined;
  } catch {
    return;
  }
}

/** The process that started the Chrome `pid` of this profile (1 once that has ended); undefined for another program. */
async function parentOf(pid: number, profile: string): Promise<number | undefined> {
  try {
    const { stdout } = await promisify(execFile)('/bin/ps', ['-ww', '-o', 'ppid=,command=', '-p', String(pid)]);
    return stdout.includes(`--user-data-dir=${profile}`) ? Number.parseInt(stdout, 10) : undefined;
  } catch {
    return;
  }
}
