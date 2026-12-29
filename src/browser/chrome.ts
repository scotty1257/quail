import { type ChildProcess, execFile, spawn } from 'node:child_process';
import { existsSync, readFileSync, readlinkSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { Duplex } from 'node:stream';
import { setTimeout as wait } from 'node:timers/promises';
import { promisify } from 'node:util';
import { browserDir } from '../paths';
import { ensurePrivateDir, writePrivateFile } from '../privatefs';
import { systemNet } from '../tools/netguard';
import { alive } from '../util/alive';
import { serverEnv } from '../util/childenv';
import { notOwnersHome } from '../util/ownhome';
import { within } from '../util/within';
import { BrowserError } from './errors';
import { inPageScript, TOLD } from './inpage';
import { type CdpEvent, CdpPipe, type EventParams } from './pipe';
import { systemProxy, usesProxy } from './proxy';
import { type Cookie, SignedIn } from './signedin';
import { HostReach, type PageRequest, requestRefusal, USE_OPEN } from './site';
import {
  type Frame,
  pageWords,
  type SetOff,
  shownAddress,
  Tab,
  type TabBrowser,
  WORLD,
  wasPublic,
  wholeAddress,
} from './tab';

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

/** The folder of Chrome's own profile inside quail's, which Chrome would name so by itself. */
const PROFILE = 'Default';

const flags = (profile: string) => [
  '--remote-debugging-pipe',
  `--user-data-dir=${profile}`,
  // The one whose preferences quail writes (loadNothingAhead), should the owner have made another in the window.
  `--profile-directory=${PROFILE}`,
  '--no-first-run',
  '--no-default-browser-check',
  '--no-startup-window',
  '--hide-crash-restore-bubble',
  // The window is often behind the terminal, where Chrome would slow its timers and stop drawing.
  '--disable-backgrounding-occluded-windows',
  '--disable-renderer-backgrounding',
  '--disable-background-timer-throttling',
  // A page kept for the back button would come back without the events that tell quail of its frames. FedCM is Chrome's
  // own dialog for signing in, which no page's event would tell of (see SignedIn); pages have another way without it.
  '--disable-features=BackForwardCache,FedCm',
  // WebRTC goes around the request rules below. No UDP, which leaves TCP through a relay the page names: Chrome's own
  // check stops that one from an address of the local network, but not from a name that leads there. So the pages of
  // the internet don't get WebRTC at all (WITHOUT_WEBRTC).
  '--webrtc-ip-handling-policy=disable_non_proxied_udp',
  '--enable-features=LocalNetworkAccessChecksWebRTC',
];

/**
 * Keeps Chrome from loading ahead of time what a page names for that in its speculation rules, or its server in a
 * header. Such requests reach a server without a word to quail (no Fetch.requestPaused), also with
 * Page.setPrerenderingAllowed off. What stops them is this setting, which Chrome reads as it starts. What else it keeps
 * in that file stays.
 */
function loadNothingAhead(profile: string): void {
  const file = join(profile, PROFILE, 'Preferences');
  const kept = readSettings(file);
  const never = 2; // Chrome's name for it: NetworkPredictionOptions::kDisabled.
  const net = { ...settingsIn(kept.net), network_prediction_options: never };
  writePrivateFile(file, JSON.stringify({ ...kept, net }));
}

const settingsIn = (value: unknown): Record<string, unknown> =>
  value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {};

/** Chrome starts afresh from a file it can't read, and so does quail. */
function readSettings(file: string): Record<string, unknown> {
  try {
    return settingsIn(JSON.parse(readFileSync(file, 'utf8')));
  } catch {
    return {};
  }
}

/**
 * Takes WebRTC away from the pages of the internet, before their own scripts run: with it, one could connect to the
 * local network by a name that leads there (see flags). Pages of this Mac keep it, since the owner may be building
 * something with it. A hurdle and no wall: it runs among the page's own scripts, and one that finds a fresh copy of the
 * constructor somewhere has it back.
 */
const WITHOUT_WEBRTC = [
  'if (!/^(localhost|127[.]0[.]0[.]1|\\[::1\\]|.+[.]localhost)$/.test((URL.parse(self.origin) ?? {}).hostname))',
  "  for (const name of ['RTCPeerConnection', 'webkitRTCPeerConnection']) delete self[name];",
].join('\n');

/** The conversation a page belongs to: it says which sites the owner allowed, and hears of pages that come and go. */
export interface TabOwner {
  allows(site: string): boolean;
  /** Why a page may not go to an address after what quail did, though the rules let it, as a phrase like theirs. */
  strays(tab: Tab, url: string): string | undefined;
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

/** How long a trip may be under way that a page started before Chrome passed its words on (Tab.setOff). */
const UNHEARD_MS = 1000;

/**
 * quail's Chrome: one process for each profile folder, shared by the conversations of this quail, each with pages of
 * its own. It judges every request before it goes out, whichever page, frame or worker asks, and refuses downloads,
 * file choosers and permissions for all of them.
 */
export class Chrome implements TabBrowser {
  private static running = new Map<string, Promise<Chrome>>();

  readonly pipe: CdpPipe;
  readonly tabs = new Map<string, Tab>();
  private owners = new Map<Tab, TabOwner>();
  private sessions = new Map<string, Tab>();
  private lastOwner?: TabOwner;
  /** Windows quail asked for whose page isn't known yet: a page without an owner may be one of them. */
  private asked = 0;
  private hosts = new HostReach((host) => systemNet.resolve(host));
  /** The sessions whose words Chrome doesn't pass on yet, and when there was one last. */
  private deaf = new Set<string>();
  private deafAt = 0;
  private closing = false;
  private exited: Promise<void>;
  private code?: number | null;
  proxied = false;

  private constructor(
    private child: ChildProcess,
    readonly signedIn: SignedIn,
  ) {
    const [, , , commands, answers] = child.stdio as unknown as Duplex[];
    const broken = (why: BrowserError) => {
      this.closing = true;
      this.pipe.end(why);
      child.kill('SIGKILL');
    };
    this.pipe = new CdpPipe(commands, answers, (e) => this.on(e), broken);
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
    if (running && !running.closing) {
      await running.lookForProxy();
      return running;
    }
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
    const signedIn = new SignedIn(profile, async () => {
      const { cookies } = await chrome.pipe.send<{ cookies: Cookie[] }>('Storage.getCookies');
      return cookies;
    });
    loadNothingAhead(profile);
    const child = spawn(bin, flags(profile), {
      stdio: ['ignore', 'ignore', 'ignore', 'pipe', 'pipe'],
      env: serverEnv(),
    });
    const chrome = new Chrome(child, signedIn);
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

  /** The network settings can change while the browser runs, so each page that is opened looks at them anew. */
  private async lookForProxy(): Promise<void> {
    this.proxied = usesProxy(await systemProxy.settings());
  }

  /** The rules that hold for the whole browser, in place before it has a page. One that fails keeps it from starting. */
  private async setUp(): Promise<void> {
    await this.pipe.send('Browser.getVersion', {}, { ms: START_MS });
    await this.lookForProxy();
    await this.pipe.send('Fetch.enable', { patterns: [{ urlPattern: '*' }] });
    await this.pipe.send('Browser.setDownloadBehavior', { behavior: 'deny', eventsEnabled: true });
    // Granting nothing refuses everything else: camera, location, notifications, the local network, the clipboard.
    await this.pipe.send('Browser.grantPermissions', { permissions: [] });
    await this.signedIn.readCookies();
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
    for (const [session, of] of this.sessions) if (of === tab) this.dropSession(session);
    this.owners.get(tab)?.closed(tab);
    this.owners.delete(tab);
    if (this.code === undefined) void this.quitWhenEmpty();
  }

  private dropSession(session: string): void {
    this.sessions.delete(session);
    this.hears(session);
  }

  /** Chrome passes on the words of a session from now on, or there is nobody left there to have any. */
  private hears(session: string): void {
    if (this.deaf.delete(session)) this.deafAt = Date.now();
  }

  hearsAll(): boolean {
    return !this.deaf.size && Date.now() - this.deafAt > UNHEARD_MS;
  }

  private on(e: CdpEvent): void {
    const { method, params: p, sessionId } = e;
    if (method === 'Target.attachedToTarget') this.attached(p, sessionId);
    else if (method === 'Target.detachedFromTarget') this.detached(p.sessionId);
    else if (method === 'Page.frameRequestedNavigation') this.wanted(p);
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
      inTab.frameSession(target.targetId, session, target.url);
    } else {
      const tab = new Tab(this.pipe, target.targetId, session, this);
      tab.byPage = target.openerId !== undefined;
      if (opener) {
        const { freed } = opener;
        const tellsOpener = target.canAccessOpener !== false;
        Object.assign(tab, { from: opener.asOpener(), freed, tellsOpener });
      }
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

  /** A page asked for a trip of a frame, which can be another window's: the word comes from the page that asked. */
  private wanted(p: EventParams): void {
    const known = this.tabOf(p.frameId);
    known?.tab.wants(known.frame, p);
  }

  private prepare(session: string, page: boolean): void {
    const send = (method: string, params: object = {}) =>
      // The page can be gone again before it was ever shown; its events then say so.
      this.pipe.send(method, params, { session }).catch(() => {});
    this.deaf.add(session);
    void send('Page.enable').then(() => this.hears(session));
    send('Page.setInterceptFileChooserDialog', { enabled: true, cancel: true });
    send('Page.addScriptToEvaluateOnNewDocument', { source: inPageScript(), worldName: WORLD, runImmediately: true });
    send('Page.addScriptToEvaluateOnNewDocument', { source: WITHOUT_WEBRTC, runImmediately: true });
    send('Runtime.enable');
    // Only quail's own world has it, so no page can speak for the script. After Runtime.enable: a window that shares its
    // opener's process has its first document already, and a binding made before that is one Chrome never tells of.
    send('Runtime.addBinding', { name: TOLD, executionContextName: WORLD });
    // Without what the pages send, which quail has no use for.
    send('Network.enable', { maxPostDataSize: 1 });
    send('Log.enable');
    // A worker of an earlier visit would answer a page itself and send on what it likes, without a request that quail
    // could judge. None is let in either (judge), so an app's own service worker doesn't run in this browser.
    send('Network.setBypassServiceWorker', { bypass: true });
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
    this.dropSession(session);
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
    const document = p.resourceType === 'Document';
    let refusal: string | undefined = "couldn't be judged";
    let setOff: SetOff = { by: 'input', free: false };
    try {
      const at = document ? this.tabOf(p.frameId) : undefined;
      if (at && request) setOff = await at.tab.setOff(at.frame, p, request.url);
      // One without its request was too large to be read (CdpPipe): nobody knows where it goes.
      if (request) refusal = await this.refusalOf(p, request, setOff);
    } catch {}
    const known = this.tabOf(p.frameId);
    if (!refusal) {
      if (document && known && request) known.tab.expect(known.frame, p, request.url, setOff);
      return void this.pipe.send('Fetch.continueRequest', { requestId }).catch(() => {});
    }
    const url = request?.url ?? '';
    const address = refusal.includes(USE_OPEN) ? wholeAddress(url) : shownAddress(url);
    if (document) known?.tab.note(`quail stopped the page from going to ${address}, which ${refusal}.`, known.frame);
    known?.tab.log(`blocked request ${shownAddress(url)}, which ${refusal}`, known.frame);
    // A page that is stopped leaves the one before it standing; a part of it is just missing.
    const errorReason = document ? 'Aborted' : 'BlockedByClient';
    void this.pipe.send('Fetch.failRequest', { requestId, errorReason }).catch(() => {});
  }

  private async refusalOf(
    p: EventParams,
    request: NonNullable<EventParams['request']>,
    setOff: SetOff,
  ): Promise<string | undefined> {
    // Even one that answers nothing can send the pages of its site elsewhere (`client.navigate`), without a word for it.
    if (Object.keys(request.headers).some((name) => name.toLowerCase() === 'service-worker')) return SERVICE_WORKER;
    const known = this.tabOf(p.frameId);
    const reach = await this.hosts.of(request.url);
    const kind = p.resourceType !== 'Document' ? 'part' : known?.frame === known?.tab.top ? 'page' : 'frame';
    if (kind === 'part' && reach === 'local' && known) await known.tab.arrival(known.frame);
    const says = [request.headers.Origin, request.headers.Referer].filter((name) => name !== undefined);
    const allowed = (site: string) => (known && this.owners.get(known.tab)?.allows(site)) ?? false;
    const from = kind === 'page' && known ? known.tab.origins(p, request.url) : this.asker(kind, known);
    // Where the owner goes by themselves is up to them, but for what isn't this Mac's nor the internet's.
    if (setOff.by === 'owner' && p.redirectedRequestId === undefined && (reach === 'public' || reach === 'local'))
      return;
    const refusal = requestRefusal({ url: request.url, reach, kind, says, allowed, ...from });
    if (refusal || kind === 'part' || !known) return refusal;
    // What a page has in a frame it can send anywhere by itself; what was typed there goes by a link or a form.
    const isFree = setOff.free || (kind === 'frame' && setOff.by === 'page');
    if (isFree || (setOff.by === 'quail' && p.redirectedRequestId === undefined)) return;
    return this.owners.get(known.tab)?.strays(known.tab, request.url);
  }

  /** Who asks for a frame's page or a part of one: the frame and those around it. */
  private asker(
    kind: PageRequest['kind'],
    known: { tab: Tab; frame: Frame } | undefined,
  ): Pick<PageRequest, 'from' | 'wasPublic'> {
    if (!known) return { from: [] };
    const { tab, frame } = known;
    const around = tab.chain(frame);
    return {
      from: around.slice(kind === 'frame' ? 1 : 0).map((f) => tab.addressOf(f)),
      wasPublic: around.some(wasPublic),
    };
  }
}

const SERVICE_WORKER = "is a service worker, and those don't run in this browser";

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
