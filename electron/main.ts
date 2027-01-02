import { execFile } from 'node:child_process';
import {
  createWriteStream,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  statSync,
  type WriteStream,
  writeFileSync,
} from 'node:fs';
import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  app,
  BrowserWindow,
  clipboard,
  desktopCapturer,
  dialog,
  globalShortcut,
  type IpcMainEvent,
  type IpcMainInvokeEvent,
  ipcMain,
  Menu,
  type MessageBoxOptions,
  MessageChannelMain,
  type MessagePortMain,
  type NativeImage,
  Notification,
  nativeImage,
  nativeTheme,
  type OpenDialogOptions,
  powerMonitor,
  powerSaveBlocker,
  protocol,
  type Rectangle,
  safeStorage,
  screen,
  session,
  shell,
  systemPreferences,
  Tray,
  utilityProcess,
  type WebContents,
} from 'electron';
import { asEggLook } from '../src/art/egglook';
import { DEFAULT_PAIR, type ThemePair } from '../src/art/pagethemes';
import { Attention } from '../src/interaction/attention';
import { configPath } from '../src/paths';
import { appBundleOf, setOpenAtLogin } from '../src/util/openatlogin';
import { nameInOneLine } from '../src/util/text';
import { QUAIL_VERSION, REPOSITORY_URL } from '../src/version';
import { TileSource } from '../src/web/tiles';
import type { DesktopCommand, EngineInfo, KeySaved, TerminalOpened, WindowState } from '../web/src/desktop';
import { parseRoute } from '../web/src/router';
import { glassTints, pairStep, storedPair, storedTheme, themeStep, windowBackground } from './appearance';
import { AssistiveWatch, LOOK_MS } from './assistive';
import {
  closeQuestion,
  conversationHidden,
  conversationPath,
  dockUpdate,
  engineStoppedNotice,
  PendingQuestion,
  quitStep,
  signalStep,
  windowShowing,
} from './attention';
import { readClipboardImages, ScreenCapture } from './capture';
import { onlyChanges } from './changes';
import { type ContextDeed, contextMenuTemplate } from './contextmenu';
import { asSaveRequest, DocumentGrants, documentPagePath, isMarkdownFile } from './documents';
import { asDroppedPaths, pathsToMention } from './droppaths';
import { type EngineChild, type EngineStopped, EngineSupervisor } from './engineproc';
import { glassPanel, loadGlass } from './glass';
import { GLYPH_POINTS, glyphPixels, type TrayGlyph } from './glyphs';
import { ignoreHeldAllow } from './heldallow';
import { IPC } from './ipc';
import { engineEnvWith, type KeyChange, keySaved, StoredKeys } from './keys';
import { droppedFolder, linkAction } from './links';
import { type DockCommand, dockFolders, dockMenu, isForDocuments, type MenuCommand, menuTemplate } from './menu';
import {
  type AssistantSaid,
  DEFAULT_NOTIFY,
  type EngineToMain,
  NO_ASSISTANT,
  NO_CONVERSATIONS,
  type NoticeSaid,
} from './messages';
import { allowPermission, microphoneCheck, microphoneGrant } from './permissions';
import {
  type AssistantNotification,
  assistantItem,
  assistantNotification,
  type DoneEvent,
  doneStep,
  menuStatus,
  noticePressed,
  OwnerWhereabouts,
  STOP_FAILED,
  suspendNote,
  type TrayCommand,
  type TrayMenuState,
  trayMenu,
  trayState,
  wakeLockStep,
} from './presence';
import { asOpenedFolder, folderCommand, recentFrom, withEgg, withOpened, withoutFolder, withPinned } from './recent';
import {
  APP_ORIGIN,
  APP_SECURITY_HEADERS,
  appHeadersFor,
  frameNavigationAllowed,
  SCHEME,
  schemeTarget,
  schemeTile,
} from './scheme';
import { fallbackEnv, loginShellEnv } from './shellenv';
import { registerShortcuts, type ShortcutCommand } from './shortcuts';
import { type SmokeResult, smokeLine, smokePortFrom, smokeTerminal, smokeTurn } from './smoke';
import {
  asTerminalId,
  asTerminalOpenRequest,
  asTerminalSize,
  loadNodePty,
  type SpawnPty,
  TerminalManager,
  terminalPortFrom,
} from './terminal';
import {
  asWindowState,
  CommandInbox,
  cascadedSpot,
  pagePath,
  restorable,
  settingsOpening,
  titleBarFor,
  visibleBounds,
  type WindowRecord,
} from './windows';

/**
 * The desktop app's main process: the quail:// scheme, the windows, the bridge each window's preload talks to, the
 * one engine (a utility process) every window shares, and the menus, Dock and notifications that cover every
 * conversation, including those no window shows. It holds no conversation. The logic worth testing lives in the
 * modules beside it (scheme, links, windows, recent, engineproc, attention, menu); this file wires them to Electron
 * and is checked by running the app.
 */

/** The bundles and the built web client sit together in dist/ (scripts/desktop-build.mjs). */
const DIST = dirname(fileURLToPath(import.meta.url));
const PRELOAD = join(DIST, 'desktop-preload.cjs');
const ENGINE = join(DIST, 'desktop-engine.mjs');
const STATIC_DIR = join(DIST, 'web');

/** The sidebar's Liquid Glass (electron/glass.ts): undefined when the add-on is missing or the Mac predates macOS 26. */
const GLASS = loadGlass(join(DIST, 'desktop-glass.node'));

/** The light and the dark theme chosen, for what the Mac's side draws in their colours. */
let themes: ThemePair = DEFAULT_PAIR;

/** The sidebar width each window's page last reported, so its glass can be drawn again in another theme. */
const glassWidths = new WeakMap<BrowserWindow, unknown>();

/** How long window moves and navigations settle before windows.json is written. */
const SAVE_WINDOWS_DELAY_MS = 500;

/**
 * QUAIL_DESKTOP_SMOKE=1: run one chat turn headless and quit (electron/smoke.ts). scripts/desktop-smoke.mjs sets it,
 * with a temp HOME.
 */
const SMOKE = process.env.QUAIL_DESKTOP_SMOKE === '1';

// Run from the checkout (`electron dist/desktop-main.mjs`), Electron would call the app "Electron" and keep its files
// under that name, so it is named before anything reads a path. A smoke run keeps its files under its own HOME, so it
// never shares the real app's windows, recent folders or single-instance lock.
app.setName('Quail');
app.setPath(
  'userData',
  SMOKE ? join(homedir(), 'Library', 'Application Support', 'Quail') : join(app.getPath('appData'), 'Quail'),
);
app.setAppLogsPath(SMOKE ? join(homedir(), 'Library', 'Logs', 'Quail') : undefined);

// Standard, so the client's history routes (/c/<id>) and same-origin module scripts work; secure, so the page is a
// secure context (clipboard). Must happen before `ready`.
//
// codeCache keeps V8's compiled form of the page's 3.4 MB script between launches (in userData, `Code Cache`), as
// Chromium does for a site. It writes one the second time it runs a script, if that is within 72 hours of the first,
// and uses it from then on. app.js keeps its name across builds, and that is safe: for a scheme like this one Chromium
// matches the cache against a hash of the script's text, so a rebuilt one, even of the same length, is compiled afresh.
protocol.registerSchemesAsPrivileged([
  { scheme: SCHEME, privileges: { standard: true, secure: true, codeCache: true } },
]);

const windowsFile = () => join(app.getPath('userData'), 'windows.json');
const recentFile = () => join(app.getPath('userData'), 'recent.json');
const keysFile = () => join(app.getPath('userData'), 'keys.json');
const themeFile = () => join(app.getPath('userData'), 'theme.json');
const engineLogFile = () => join(app.getPath('logs'), 'engine.log');

/**
 * What each window's page last said it shows, by webContents id, for the Conversation menu and notifications. A window
 * loading a page has no entry until the new page says.
 */
const windowStates = new Map<number, WindowState>();

/** Menu commands and opened folders for windows, held until each window's page listens. */
const inbox = new CommandInbox<DesktopCommand>((id, command) =>
  windowWithContents(id)?.webContents.send(IPC.command, command),
);

/** The login shell's environment, read once at launch before the engine first starts. */
let engineEnv: Record<string, string> = {};

/**
 * The keys stored in the Keychain from Settings (electron/keys.ts). The engine starts with them over the shell's
 * environment; one set or removed while it runs reaches it as an `env` message. The built-in terminals keep the
 * shell's environment alone.
 */
const storedKeys = new StoredKeys({ file: keysFile, safe: () => safeStorage });

/** ui.notify and ui.notifyAfter as the engine's latest `ready` said; no attention arrives before the first one. */
let notifySettings: Extract<EngineToMain, { type: 'ready' }>['notify'] = DEFAULT_NOTIFY;

/** The counts the Dock last showed, so the badge changes only when the waiting count does. */
let dockCounts = { waiting: 0, running: 0 };

/** The powerSaveBlocker id that holds the Mac awake while a turn runs (wakeLockStep); undefined when none is held. */
let wakeLock: number | undefined;

/** The menu-bar icon, made at launch (never in a smoke run), and its images by glyph, drawn on first use. */
let tray: Tray | undefined;
const trayImages = new Map<TrayGlyph, NativeImage>();

/** Whether a reply was ready while Quail was in the background, until the app is focused (doneStep). */
let replyReady = false;

/** The conversations that wait, run or have a new reply, as the engine last said, for the menu-bar icon's menu. */
let conversations: TrayMenuState['conversations'] = NO_CONVERSATIONS;

/** How the assistant stands, as the engine last said: Pause or Resume in the menu, and the glyph while it records. */
let assistantSaid: Readonly<AssistantSaid> = NO_ASSISTANT;

/** Where the owner is, as the engine was last told: nothing while the assistant is off, which needs none. */
const whereabouts = new OwnerWhereabouts();

/** Gives the menu-bar icon its menu when what it says changed: an open menu closes when another takes its place. */
const showTrayMenu = onlyChanges((state: TrayMenuState) =>
  tray?.setContextMenu(Menu.buildFromTemplate(trayMenu(state, homedir(), runTrayCommand))),
);

/** Gives the Dock icon its menu, on macOS alone, when its folders changed. */
const showDockMenu = onlyChanges((folders: ReturnType<typeof dockFolders>) =>
  app.dock?.setMenu(Menu.buildFromTemplate(dockMenu(folders, homedir(), runDockCommand))),
);

/**
 * What needs the owner in every conversation, fed by the engine's attention messages whether or not a window shows
 * the conversation: the Dock badge, notifications and Quit's question all come from it.
 */
const attention = new Attention({
  hidden: (sessionId) => conversationHidden(sessionId, focusedState()),
  now: () => Date.now(),
  notify: ({ title, body, sessionId }) => {
    markReply({ kind: 'notice', title, appFocused: BrowserWindow.getFocusedWindow() !== null });
    present({ title, body }, () => showConversation(sessionId));
  },
  onCounts: updateDock,
  notifyAfterMs: () => notifySettings.afterSeconds * 1000,
  wants: () => notifySettings.on,
});

const engine = new EngineSupervisor<MessagePortMain>({
  fork: () => forkEngine(engineEnvWith(engineEnv, storedKeys.values())),
  onMessage: engineSaid,
  onLog: appendEngineLog,
  onStopped: engineStopped,
  closePort: (port) => port.close(),
});

/**
 * Notifications still on screen. Electron drops a notification's click once its object is garbage-collected, so each
 * is held until it is clicked or closed.
 */
const notifications = new Set<Notification>();

/** The last engine-stopped notification, replaced by the next so a backing-off engine shows one, not six. */
let engineNotice: Notification | undefined;

/** The Markdown documents each window may read and save: only those the app opened in it. */
const documents = new DocumentGrants();

/** The path of each document window whose page says it has unsaved changes, by webContents id. */
const unsaved = new Map<number, string>();

/** Windows whose changes the owner chose to discard at Quit, so closing them doesn't ask a second time. */
const discarding = new Set<number>();

/** node-pty's spawn, loaded when the first terminal opens; the sentence that says why when it can't be. */
let nodePty: SpawnPty | string | undefined;

/**
 * The built-in terminals (electron/terminal.ts). Their shells get the login shell's environment; one opened in the
 * moment before it has been read gets the app's own with the usual folders on PATH.
 */
const terminals = new TerminalManager({
  spawn: () => {
    nodePty ??= loadNodePty();
    return nodePty;
  },
  env: () => (Object.keys(engineEnv).length > 0 ? engineEnv : fallbackEnv(process.env, homedir())),
});

/**
 * The folders each window's page has said it shows, by webContents id: those it opened and each conversation's cwd. A
 * terminal opens only in one of these (or inside one). A new page starts with none until it says.
 */
const terminalFolders = new Map<number, Set<string>>();

/** Folders and documents handed to the app (dropped on the Dock icon, Open With) before its windows could take them. */
const handedFolders: string[] = [];
let launched = false;

/** The app window (not a document) focused last, which takes a dropped folder when the app itself isn't focused. */
let lastFocusedId: number | undefined;

let quitting = false;
const quitQuestion = new PendingQuestion();
/** Each window's question about ending what runs in its terminals: a pane's, Close and Reload never ask at once. */
const endQuestions = new WeakMap<BrowserWindow, PendingQuestion>();
let quitBySignal = false;
let lastSignalAt: number | undefined;
let engineClosed = false;
let saveTimer: ReturnType<typeof setTimeout> | undefined;
let engineLog: WriteStream | undefined;

// Two copies of the app would run two engines on one database and the same conversations, each overwriting the
// other's saves, so a second launch only brings this one forward. A smoke run has a HOME of its own, so it takes no
// lock and can run beside the real app.
if (SMOKE) {
  startSmokeRun();
} else if (app.requestSingleInstanceLock()) {
  app.on('before-quit', (event) => {
    if (engineClosed) return;
    event.preventDefault();
    // A turn may be running in a conversation no window shows, so the question counts every conversation.
    const step = quitStep({
      shuttingDown: quitting,
      asking: quitQuestion.asking,
      bySignal: quitBySignal,
      counts: attention.counts(),
      terminalBusy: terminals.hasBusyTerminal(),
    });
    if (step.kind === 'shutDown') quitUnlessKept();
    if (step.kind !== 'ask') return;
    void quitQuestion
      .ask(() => askToQuit(step.question))
      .then((yes) => {
        if (yes) quitUnlessKept();
      });
  });
  // Whatever way the app ends, no shell outlives it, and nothing holds the Mac awake or stays in the menu bar.
  app.on('will-quit', () => {
    terminals.closeAll();
    terminals.killRemaining();
    if (wakeLock !== undefined) powerSaveBlocker.stop(wakeLock);
    wakeLock = undefined;
    tray?.destroy();
    tray = undefined;
    globalShortcut.unregisterAll();
  });
  app.on('window-all-closed', () => {
    // Closing a window never stops work; on macOS the app also stays open with no window, as Mac apps do.
    if (process.platform !== 'darwin') app.quit();
  });
  // Registered before `ready`: a folder dropped on the Dock icon of an app that isn't running arrives during launch.
  app.on('open-file', (event, path) => {
    event.preventDefault();
    if (launched) openHandedFolder(path);
    else handedFolders.push(path);
  });
  // The login shell takes half a second or more, and the engine waits for it, so it is read while Electron comes up.
  const reading = readShellEnv();
  // launch awaits it, and the catch below says why it failed. Until then it must not count as one nobody handles.
  reading.catch(() => {});
  // Not a top-level await: Electron fires `ready` only after an ES-module main script finishes evaluating.
  app
    .whenReady()
    .then(() => launch(reading))
    .catch((e: unknown) => {
      dialog.showErrorBox('Quail could not start', e instanceof Error ? e.message : String(e));
      app.exit(1);
    });
} else {
  app.quit();
}

/** Ctrl-C on `npm run desktop`, or a plain `kill`: quits as Quit does, so the engine saves its conversations first. */
function quitOnSignal(): void {
  const sinceLastMs = lastSignalAt === undefined ? undefined : Date.now() - lastSignalAt;
  const step = signalStep({ sinceLastMs, shuttingDown: quitting });
  lastSignalAt = Date.now();
  if (step === 'exit')
    void engine
      .exitNow()
      .finally(() => terminals.endAll({ hangUpMs: 0 }))
      .finally(() => app.exit(1));
  if (step !== 'quit') return;
  quitBySignal = true;
  app.quit();
  // Counted from here: an unsaved document's question holds up the second signal of one Ctrl-C until it is answered.
  lastSignalAt = Date.now();
}

/** The login shell's environment, for the engine and the terminals. It needs only Node, so not Electron's `ready`. */
function readShellEnv(): ReturnType<typeof loginShellEnv> {
  return loginShellEnv({
    shell: process.env.SHELL,
    execPath: process.execPath,
    home: homedir(),
    base: process.env,
  });
}

/** Opens the app once Electron is ready. The engine starts when `reading`, begun before that, has the environment. */
async function launch(reading: ReturnType<typeof readShellEnv>): Promise<void> {
  // Not before `ready`: while Electron comes up it puts its own handler for these in place of any set earlier. That
  // one quits as ⌘Q does, question and all, and lets the next signal kill the app.
  for (const signal of ['SIGINT', 'SIGTERM'] as const) process.on(signal, quitOnSignal);
  const staticRoot = builtClient();
  if (!staticRoot) return;
  // Before any window: a new window's background and its title bar follow the theme it opens in.
  applyStoredTheme();
  const tiles = new TileSource();
  protocol.handle(SCHEME, (request) => serve(staticRoot, tiles, request));
  // Pages get the clipboard, and the app's own pages the microphone alone (electron/permissions.ts). The first
  // microphone request asks macOS; once the user says no there, the page gets NotAllowedError.
  session.defaultSession.setPermissionRequestHandler((_contents, permission, callback, details) => {
    const origin = 'securityOrigin' in details ? details.securityOrigin : undefined;
    if (!allowPermission(permission, details, origin)) return callback(false);
    if (permission !== 'media') return callback(true);
    microphoneGrant(microphoneStatus(), () => systemPreferences.askForMediaAccess('microphone')).then(callback, () =>
      callback(false),
    );
  });
  session.defaultSession.setPermissionCheckHandler(
    (_contents, permission, requestingOrigin, details) =>
      allowPermission(permission, details, requestingOrigin) &&
      (permission !== 'media' || microphoneCheck(microphoneStatus())),
  );
  listenToPages();
  updateMenu();
  app.on('browser-window-focus', (_event, win) => {
    if (!isDocumentWindow(win)) lastFocusedId = win.webContents.id;
    updateMenu();
    markReply({ kind: 'focus' });
  });
  app.on('browser-window-blur', updateMenu);
  watchAssistive();
  // A file or folder opened from Finder to launch the app gets its own window, so no empty Home window is added.
  restoreWindows(handedFolders.length > 0);
  launched = true;
  for (const path of handedFolders.splice(0)) openHandedFolder(path);
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow('/');
  });
  app.on('second-instance', bringForward);
  createTray();
  watchPower();
  watchPresence();
  registerGlobalShortcuts();

  const shellEnv = await reading;
  if (shellEnv.source === 'fallback') {
    appendEngineLog(
      `--- ${new Date().toISOString()} The login shell's environment could not be read, so the engine has the ` +
        "app's own with the usual folders on PATH. Keys exported in ~/.zshrc are missing.\n",
    );
  }
  engineEnv = shellEnv.env;
  storedKeys.load();
  engine.start();
}

/** The real path of dist/web, or undefined after telling the owner it is missing and quitting. */
function builtClient(): string | undefined {
  try {
    return realpathSync(STATIC_DIR);
  } catch {
    dialog.showErrorBox(
      "Quail can't find its pages",
      `There is no built web client at ${STATIC_DIR}. Run npm run desktop:build, then open Quail again.`,
    );
    app.exit(1);
    return undefined;
  }
}

/** Answers a quail:// request by the rules quail web's server follows, with the same security headers. */
async function serve(staticRoot: string, tiles: TileSource, request: Request): Promise<Response> {
  if (request.method !== 'GET' && request.method !== 'HEAD') return plainResponse(405, 'Use GET.');
  const tile = await schemeTile(request.url, request.method, tiles);
  if (tile) return tile;
  const target = schemeTarget(staticRoot, request.url);
  if (!target.ok) return plainResponse(target.status, target.error);
  let body: Buffer;
  try {
    body = await readFile(target.file);
  } catch {
    return plainResponse(404, 'Not found.');
  }
  // schemeTarget has read the URL, so it parses here; the mockup frame's headers replace the page's at its path.
  const headers = appHeadersFor(new URL(request.url).pathname);
  return new Response(request.method === 'HEAD' ? null : new Uint8Array(body), {
    status: 200,
    headers: { 'Content-Type': target.contentType, 'Cache-Control': target.cacheControl, ...headers },
  });
}

function plainResponse(status: number, text: string): Response {
  return new Response(text, {
    status,
    headers: { ...APP_SECURITY_HEADERS, 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' },
  });
}

/** Opens the windows open at the last Quit, or one Home window when there were none and nothing else will open. */
function restoreWindows(opening: boolean): void {
  const records = restorable(readJson(windowsFile()));
  if (records.length === 0 && !opening) createWindow('/');
  for (const record of records) createWindow(record.path, record.bounds);
}

function bringForward(): void {
  const win = BrowserWindow.getAllWindows()[0];
  if (win) bringToFront(win);
  else createWindow('/');
}

function bringToFront(win: BrowserWindow): void {
  if (win.isMinimized()) win.restore();
  // A window still loading its first page shows itself, focused, when it is ready; showing it now would flash it blank.
  else if (!win.isVisible()) return;
  win.focus();
}

/** Brings a page's window in front of every app's. */
function comeForward(contents: WebContents): void {
  const win = BrowserWindow.fromWebContents(contents);
  if (!win) return;
  app.focus({ steal: true });
  bringToFront(win);
}

function windowWithContents(id: number): BrowserWindow | undefined {
  return BrowserWindow.getAllWindows().find((win) => !win.isDestroyed() && win.webContents.id === id);
}

/**
 * Whether a window shows a Markdown document. Such a window takes only ⌘S: it has no conversation, composer or
 * Settings page, so a command or folder sent to it would be delivered and dropped.
 */
function isDocumentWindow(win: BrowserWindow): boolean {
  const path = pagePath(win.webContents.getURL());
  return path !== undefined && parseRoute(path).page === 'document';
}

/**
 * The app window (one that isn't a document) to carry out a command: the focused one, else the one focused last, else
 * any. A document window in front hands over to the last app window; undefined when only documents are open.
 */
function frontWindow(): BrowserWindow | undefined {
  const focused = BrowserWindow.getFocusedWindow();
  if (focused && !isDocumentWindow(focused)) return focused;
  const last = lastFocusedId === undefined ? undefined : windowWithContents(lastFocusedId);
  if (last && !isDocumentWindow(last)) return last;
  return BrowserWindow.getAllWindows().find((win) => !win.isDestroyed() && !isDocumentWindow(win));
}

/** What the focused window last said it shows; undefined when the app isn't focused. */
function focusedState(): WindowState | undefined {
  const win = BrowserWindow.getFocusedWindow();
  return win ? windowStates.get(win.webContents.id) : undefined;
}

/**
 * A window on one of the app's pages. The page runs sandboxed and context-isolated with no Node, reaches the main
 * process only through the preload's bridge, and can't navigate anywhere but the app's own pages.
 */
function createWindow(path: string, bounds?: WindowRecord['bounds']): BrowserWindow {
  const placed = windowPlace(bounds);
  const route = parseRoute(path);
  const titleBar = titleBarFor(route, GLASS !== undefined);
  const win = new BrowserWindow({
    ...placed,
    minWidth: 420,
    minHeight: 320,
    // The page's colour until it paints. An app window's title bar options replace it with a clear background, which
    // the vibrancy and the sidebar's glass draw through; an opaque one would hide them.
    backgroundColor: windowBackground(nativeTheme.shouldUseDarkColors, themes),
    ...titleBar.window,
    title: 'Quail',
    show: false,
    webPreferences: {
      preload: PRELOAD,
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      webviewTag: false,
      // Without this Electron ignores what the page doesn't take of a drop, and guardNavigation never hears of a folder
      // dropped on the window (docs/desktop/app.md). A file the page leaves still goes nowhere.
      navigateOnDragDrop: true,
      additionalArguments: titleBar.args,
    },
  });
  const contents = win.webContents;
  const id = contents.id;
  endQuestions.set(win, new PendingQuestion());
  // WebRTC is outside every page policy, the mockup frame's included: with no UDP that does not go through a proxy,
  // a mockup's script can't reach a STUN or TURN server to carry data out. Nothing in the app uses WebRTC.
  contents.setWebRTCIPHandlingPolicy('disable_non_proxied_udp');
  guardNavigation(contents);
  offerContextMenu(contents);
  ignoreHeldAllow(contents);
  if (route.page === 'document') showsDocument(win, route.path);
  win.once('ready-to-show', () => win.show());
  // A new page (a reload, Settings from the menu) shows nothing and hears no command until it says what it shows.
  contents.on('did-navigate', () => {
    windowStates.delete(id);
    unsaved.delete(id);
    inbox.reloading(id);
    if (win.isFocused()) updateMenu();
    scheduleSaveWindows();
  });
  // A reload or a new page drops the old page's terminals: nobody could see or type into them any more.
  // A drop navigates to the dropped file's address, and this fires before will-navigate cancels it, so only a page
  // of the app replaces the page; the terminals of a window whose drop was refused go on.
  contents.on('did-start-navigation', (details) => {
    if (details.isMainFrame && !details.isSameDocument && linkAction(details.url) === 'internal') endTerminals(id);
  });
  contents.on('render-process-gone', () => endTerminals(id));
  contents.on('did-navigate-in-page', scheduleSaveWindows);
  win.on('moved', scheduleSaveWindows);
  win.on('resized', scheduleSaveWindows);
  win.on('close', (event) => {
    if (quitting || !terminals.hasBusyTerminal(id)) return;
    event.preventDefault();
    askThen(win, 'window', () => {
      terminals.closeWindow(id);
      win.close();
    });
  });
  win.on('closed', () => {
    documents.closed(id);
    unsaved.delete(id);
    endTerminals(id);
    windowStates.delete(id);
    inbox.closed(id);
    scheduleSaveWindows();
  });
  void win.loadURL(`${APP_ORIGIN}${path}`);
  return win;
}

/** Asks whether what runs in the window's terminals may end, and does `go` on a yes. One question at a time. */
function askThen(win: BrowserWindow, what: 'window' | 'reload', go: () => void): void {
  const question = endQuestions.get(win);
  if (!question || question.asking) return;
  void question
    .ask(() => askToEnd(win, what === 'reload' ? 'Reload' : 'Close', closeQuestion(what)))
    .then((yes) => {
      if (yes && !win.isDestroyed()) go();
    });
}

/** View ▸ Reload in the focused window. The new page starts with no terminal, so it asks first while a command runs. */
function reloadFocusedWindow(): void {
  const win = BrowserWindow.getFocusedWindow();
  if (!win) return;
  const { webContents } = win;
  if (terminals.hasBusyTerminal(webContents.id)) askThen(win, 'reload', () => webContents.reload());
  else webContents.reload();
}

/** A window's size when it has none saved. */
const WINDOW_SIZE = { width: 1100, height: 760 };

/** Where a window opens and how big: as it was saved, else a step from the window in front, never on top of it. */
function windowPlace(saved?: WindowRecord['bounds']): Partial<Rectangle> {
  const workAreas = screen.getAllDisplays().map((d) => d.workArea);
  const placed = saved ? visibleBounds(saved, workAreas) : WINDOW_SIZE;
  if (placed === saved) return placed;
  const front = BrowserWindow.getFocusedWindow() ?? frontWindow();
  const open = [...(front ? [front] : []), ...BrowserWindow.getAllWindows()].filter((win) => !win.isDestroyed());
  return {
    ...placed,
    ...cascadedSpot(
      placed,
      open.map((win) => win.getNormalBounds()),
      workAreas,
    ),
  };
}

/** Ends a window's terminals and forgets the folders its page reported, which the next page must report again. */
function endTerminals(id: number): void {
  terminals.closeWindow(id);
  terminalFolders.delete(id);
}

/** Records a folder a window's page says it shows, so a terminal may open there. */
function allowTerminalFolder(id: number, folder: string): void {
  if (!isAbsolute(folder)) return;
  const folders = terminalFolders.get(id) ?? new Set<string>();
  folders.add(folder);
  terminalFolders.set(id, folders);
}

/**
 * Lets a window read and save a document, and gives it the Mac's document-window touches: the file's icon in the
 * title bar (⌘-click it for the folders above) and a question before closing with unsaved changes, which the page
 * asks for by holding its unload while edited.
 */
function showsDocument(win: BrowserWindow, path: string): void {
  documents.grant(win.webContents.id, path);
  if (process.platform === 'darwin') win.setRepresentedFilename(path);
  const id = win.webContents.id;
  win.webContents.on('will-prevent-unload', (event) => {
    // preventDefault here lets the unload go ahead.
    if (discarding.has(id) || askToDiscard(win, path)) event.preventDefault();
  });
}

/** Asks whether to throw away a document's unsaved changes: true for Discard Changes. */
function askToDiscard(win: BrowserWindow, path: string): boolean {
  const name = nameInOneLine(path.slice(path.lastIndexOf('/') + 1));
  const choice = dialog.showMessageBoxSync(win, {
    type: 'warning',
    message: `Discard your changes to ${name}?`,
    detail: 'They have not been saved.',
    buttons: ['Discard Changes', 'Cancel'],
    defaultId: 1,
    cancelId: 1,
  });
  return choice === 0;
}

/** Opens a Markdown document: brings forward the window already showing it, or opens a window on it. */
function openDocument(path: string): void {
  const id = documents.windowShowing(path);
  const win = id === undefined ? undefined : windowWithContents(id);
  if (win) bringToFront(win);
  else createWindow(documentPagePath(path));
  app.addRecentDocument(path);
}

/**
 * Links in a window go through linkAction: http, https, mailto and phone numbers open in the default app, the app's own
 * pages load in place, and nothing else goes anywhere. A folder dropped on the window (droppedFolder) opens there, as ⌘O
 * would. No page opens a window of its own.
 */
function guardNavigation(contents: WebContents): void {
  contents.setWindowOpenHandler(({ url }) => {
    // Chromium opens what is dropped on a page as a new tab would, so a folder comes here and not to will-navigate. No
    // link or script gets this far with a file: address: Chromium refuses one to a page that is no file itself.
    if (!openDroppedFolder(contents, url)) openOutside(url);
    return { action: 'deny' };
  });
  // A frame in the page (the mockup frame) may only ever load the mockup frame: a mockup's script can't send its
  // frame to another page. The main frame's navigations are will-navigate's business, below.
  contents.on('will-frame-navigate', (event) => {
    if (event.isMainFrame || frameNavigationAllowed(event.url)) return;
    event.preventDefault();
  });
  contents.on('will-navigate', (event) => {
    if (linkAction(event.url) === 'internal') return;
    event.preventDefault();
    if (!openDroppedFolder(contents, event.url)) openOutside(event.url);
  });
}

/** Starts a conversation in the folder dropped on a window; false when `url` is not one's. */
function openDroppedFolder(contents: WebContents, url: string): boolean {
  const folder = droppedFolder(url, isFolder);
  if (!folder) return false;
  // A document window can't start a conversation, so a folder dropped on one opens in an app window.
  const win = BrowserWindow.fromWebContents(contents);
  if (win && !isDocumentWindow(win)) inbox.send(contents.id, folderCommand(recentFolders(), folder));
  else openInFrontWindow(folderCommand(recentFolders(), folder));
  return true;
}

function openOutside(url: string): void {
  if (linkAction(url) === 'external') void shell.openExternal(url);
}

/**
 * Opens the menu for a right-click in a window (electron/contextmenu.ts), at the pointer; none when it has no items.
 * One asked for with the keyboard opens where Chromium says the selection or the caret is, since the pointer can be
 * anywhere.
 */
function offerContextMenu(contents: WebContents): void {
  contents.on('context-menu', (_event, params) => {
    const win = BrowserWindow.fromWebContents(contents);
    if (!win) return;
    const template = contextMenuTemplate(params, {
      platform: process.platform,
      focused: win.isFocused(),
      canQuote: windowStates.get(contents.id)?.canQuote === true,
      act: (deed) => {
        // The menu stays up when the window under it closes.
        if (!contents.isDestroyed()) runContextDeed(contents, deed);
      },
    });
    if (template.length === 0) return;
    const place = params.menuSourceType === 'keyboard' ? { x: params.x, y: params.y } : {};
    Menu.buildFromTemplate(template).popup({ window: win, ...place });
  });
}

/** Carries out a right-click menu's item in the page that was clicked, whichever window is in front by then. */
function runContextDeed(contents: WebContents, deed: ContextDeed): void {
  if (deed.kind === 'edit') contents[deed.command]();
  else if (deed.kind === 'replace') contents.replaceMisspelling(deed.word);
  else if (deed.kind === 'learn') contents.session.addWordToSpellCheckerDictionary(deed.word);
  else if (deed.kind === 'lookUp') contents.showDefinitionForSelection();
  else if (deed.kind === 'openLink') openOutside(deed.url);
  else if (deed.kind === 'copyLink') void clipboard.writeText(deed.url);
  else if (deed.kind === 'quote') inbox.send(contents.id, { kind: 'quote' });
  else contents.copyImageAt(deed.x, deed.y);
}

function scheduleSaveWindows(): void {
  if (quitting) return;
  clearTimeout(saveTimer);
  saveTimer = setTimeout(saveWindows, SAVE_WINDOWS_DELAY_MS);
}

/** Writes the open windows to windows.json, so the next launch reopens them. */
function saveWindows(): void {
  clearTimeout(saveTimer);
  saveTimer = undefined;
  const records = BrowserWindow.getAllWindows().flatMap((win): WindowRecord[] => {
    if (win.isDestroyed()) return [];
    const path = pagePath(win.webContents.getURL());
    return path ? [{ path, bounds: win.getNormalBounds() }] : [];
  });
  writeJson(windowsFile(), records);
}

/**
 * The bridge's main-process side. Every message is checked to come from the top frame of one of the app's own pages
 * (an invoke from anywhere else is refused), and every argument is read by shape before it is used.
 */
function listenToPages(): void {
  listen(IPC.requestPort, (event) => connectWindow(event.sender));
  listen(IPC.opened, (event, value) => {
    const folder = asOpenedFolder(value);
    if (!folder) return;
    allowTerminalFolder(event.sender.id, folder.path);
    writeJson(recentFile(), withOpened(recentFolders(), folder, Date.now()));
    updateMenu();
  });
  listen(IPC.state, (event, value) => {
    const state = asWindowState(value);
    if (!state) return;
    const id = event.sender.id;
    windowStates.set(id, state);
    if (state.cwd !== undefined) allowTerminalFolder(id, state.cwd);
    // Its page has said what it shows, so it listens for commands: what it was sent while loading goes now.
    inbox.listening(id);
    if (BrowserWindow.getFocusedWindow()?.webContents.id === id) updateMenu();
  });
  listen(IPC.reveal, (_event, path) => {
    if (typeof path === 'string' && isAbsolute(path)) shell.showItemInFolder(path);
  });
  listen(IPC.openConversation, (_event, id) => {
    const path = typeof id === 'string' ? conversationPath(id) : undefined;
    if (path) createWindow(path);
  });
  listen(IPC.openSettingsFile, () => openSettingsFile());
  listen(IPC.documentEdited, (event, edited) => {
    const id = event.sender.id;
    const path = pagePath(event.sender.getURL());
    const route = path === undefined ? undefined : parseRoute(path);
    if (edited === true && route?.page === 'document') unsaved.set(id, route.path);
    else unsaved.delete(id);
    BrowserWindow.fromWebContents(event.sender)?.setDocumentEdited(edited === true);
  });
  answer(IPC.readDocument, (event, path) => {
    if (typeof path !== 'string' || !documents.allows(event.sender.id, path))
      return { ok: false, error: 'This window may only open the document it was opened on.' };
    return documents.read(event.sender.id, path);
  });
  answer(IPC.saveDocument, (event, value) => {
    const save = asSaveRequest(value);
    if (!save || !documents.allows(event.sender.id, save.path))
      return { ok: false, error: 'This window may only save the document it was opened on.' };
    return documents.save(event.sender.id, save);
  });
  answer(IPC.chooseFolder, (event) => chooseFolder(event.sender));
  answer(IPC.droppedPaths, (event, files, folder) => {
    const paths = asDroppedPaths(files);
    if (!paths) return [];
    // They came from another app, and the owner goes on writing here.
    if (paths.some(Boolean)) comeForward(event.sender);
    return pathsToMention(paths, { folder: typeof folder === 'string' ? folder : undefined, home: homedir() });
  });
  answer(IPC.recentFolders, () => recentFolders().filter((f) => existsSync(f.path)));
  answer(IPC.forgetFolder, (_event, path) => {
    if (typeof path !== 'string') return;
    writeJson(recentFile(), withoutFolder(recentFolders(), path));
    updateMenu();
  });
  answer(IPC.pinFolder, (_event, path, pinned) => {
    if (typeof path !== 'string' || typeof pinned !== 'boolean') return;
    const list = recentFolders();
    const changed = withPinned(list, path, pinned, Date.now());
    if (changed === list) return;
    writeJson(recentFile(), changed);
    updateMenu();
  });
  answer(IPC.setFolderEgg, (_event, path, value): boolean => {
    const egg = asEggLook(value);
    // null is the automatic egg; anything else that is no egg changes nothing.
    if (typeof path !== 'string' || (!egg && value !== null)) return false;
    const list = recentFolders();
    const changed = withEgg(list, path, egg);
    if (changed === list) return false;
    writeJson(recentFile(), changed);
    return true;
  });
  answer(IPC.terminalOpen, (event, value): TerminalOpened => {
    const request = asTerminalOpenRequest(value);
    if (!request) return { ok: false, error: 'The terminal was asked to open without a folder and a size.' };
    const contents = event.sender;
    return terminals.open(contents.id, request, terminalFolders.get(contents.id) ?? [], (id) => {
      const { port1, port2 } = new MessageChannelMain();
      contents.postMessage(IPC.terminalPort, { id }, [port2]);
      return terminalPortFrom(port1);
    });
  });
  listen(IPC.terminalResize, (event, id, cols, rows) => {
    const terminal = asTerminalId(id);
    const size = asTerminalSize(cols, rows);
    if (terminal && size) terminals.resize(event.sender.id, terminal, size.cols, size.rows);
  });
  listen(IPC.terminalClose, (event, id) => {
    const terminal = asTerminalId(id);
    if (terminal) terminals.close(event.sender.id, terminal);
  });
  answer(IPC.terminalMayClose, (event, id) => {
    const terminal = asTerminalId(id);
    if (!terminal || !terminals.isBusy(event.sender.id, terminal)) return true;
    const win = BrowserWindow.fromWebContents(event.sender);
    const question = win && endQuestions.get(win);
    if (!question || question.asking) return false;
    return question.ask(() => askToEnd(win, 'Close', closeQuestion('pane')));
  });
  answer(IPC.terminalCommands, (event, id) => {
    const terminal = asTerminalId(id);
    return terminal ? terminals.commands(event.sender.id, terminal) : [];
  });
  listen(IPC.glass, (event, width) => {
    const win = BrowserWindow.fromWebContents(event.sender);
    if (!win) return;
    glassWidths.set(win, width);
    drawGlass(win);
  });
  listen(IPC.theme, (_event, choice, pair) => setTheme(choice, pair));
  listen(IPC.assistive, (event) => event.sender.send(IPC.assistive, assistive.answer()));
  answer(IPC.engineInfo, (): EngineInfo => ({ appVersion: QUAIL_VERSION, configPath: configPath(), ...engine.info() }));
  answer(IPC.startEngine, () => engine.startAgain());
  answer(IPC.keys, () => storedKeys.statuses(engineEnv));
  answer(IPC.setKey, (_event, name, value) => changeKey(storedKeys.set(name, value)));
  answer(IPC.removeKey, (_event, name) => changeKey(storedKeys.remove(name, engineEnv)));
  answerImages();
}

/**
 * Screenshot…'s windows and screens (electron/capture.ts). Each page may capture only from the latest list it was
 * given, which is dropped when the page goes.
 */
const screenCapture = new ScreenCapture({
  status: () => (process.platform === 'darwin' ? systemPreferences.getMediaAccessStatus('screen') : 'unknown'),
  getSources: (o) => desktopCapturer.getSources(o),
  ownSourceIds: () => BrowserWindow.getAllWindows().flatMap((w) => (w.isDestroyed() ? [] : [w.getMediaSourceId()])),
  displays: () => screen.getAllDisplays(),
});

/**
 * The composer's images from the main process: the clipboard's, for a paste the page can't read an image from, and
 * Screenshot…'s list and capture. None of these takes a path from the page.
 */
function answerImages(): void {
  answer(IPC.clipboardImages, () =>
    readClipboardImages({
      clipboard,
      lstat: (path) => lstatSync(path),
      imageFromPath: (path) => nativeImage.createFromPath(path),
      imageFromBytes: (bytes) => nativeImage.createFromBuffer(Buffer.from(bytes)),
    }),
  );
  answer(IPC.captureSources, (event) => {
    const contents = event.sender;
    if (!capturingPages.has(contents.id)) {
      capturingPages.add(contents.id);
      contents.once('destroyed', () => {
        capturingPages.delete(contents.id);
        screenCapture.forget(contents.id);
      });
    }
    return screenCapture.sources(contents.id);
  });
  answer(IPC.capture, (event, id) => screenCapture.capture(event.sender.id, id));
}

/** The pages Screenshot… has listed sources for, so each forgets its list once when it goes. */
const capturingPages = new Set<number>();

/** Hands a stored or removed key to the running engine, and tells the page only whether it worked. */
function changeKey(change: KeyChange): KeySaved {
  if (change.ok) engine.setEnv(change.vars);
  return keySaved(change);
}

function listen(channel: string, fn: (event: IpcMainEvent, ...args: unknown[]) => void): void {
  ipcMain.on(channel, (event, ...args: unknown[]) => {
    if (fromAppPage(event)) fn(event, ...args);
  });
}

function answer(channel: string, fn: (event: IpcMainInvokeEvent, ...args: unknown[]) => unknown): void {
  ipcMain.handle(channel, (event, ...args: unknown[]) => {
    if (!fromAppPage(event)) throw new Error('Quail answers only its own pages.');
    return fn(event, ...args);
  });
}

/** Whether an IPC message came from the top frame of an app window showing one of the app's own pages. */
function fromAppPage(event: IpcMainEvent | IpcMainInvokeEvent): boolean {
  const frame = event.senderFrame;
  if (!frame || frame.parent !== null) return false;
  return linkAction(frame.url) === 'internal' && BrowserWindow.fromWebContents(event.sender) !== null;
}

/**
 * Gives a window a channel to the engine: one end to the engine (now, or when it is next ready), the other to the
 * window, whose preload hands it to the page. When the engine has stopped for good the window is told its port closed
 * instead, so the page can say why rather than wait; while quitting it gets nothing, since it is about to close.
 */
function connectWindow(contents: WebContents): void {
  const { port1, port2 } = new MessageChannelMain();
  if (engine.connect(port1)) {
    contents.postMessage(IPC.port, null, [port2]);
    return;
  }
  port2.close();
  if (engine.info().failure) contents.send(IPC.portClosed);
}

/** The engine exited: every window's port is dead, so each page is told to ask for a new one. */
function tellWindowsPortsClosed(): void {
  for (const win of BrowserWindow.getAllWindows()) if (!win.isDestroyed()) win.webContents.send(IPC.portClosed);
}

/**
 * The engine's `ready` carries the notification settings; its attention messages feed the counts. The supervisor
 * passes on only messages asEngineToMain has read field by field, so nothing here can throw on a malformed one.
 */
function engineSaid(msg: EngineToMain): void {
  if (msg.type === 'ready') engineReady(msg);
  if (msg.type === 'attention') attention.onFrame({ sessionId: msg.sessionId, controller: msg.controller }, msg.cwd);
  if (msg.type === 'conversations') listConversations(msg);
  if (msg.type === 'assistant') assistantChanged(msg);
  if (msg.type === 'notice') presentNotice(msg);
  if (msg.type === 'stopFailed') presentNotice(STOP_FAILED);
}

/**
 * A new engine takes the owner for locked until it is told where they are. What an earlier engine was told may be old
 * by now, so this one gets a fresh reading, at the next look.
 */
function engineReady(msg: Extract<EngineToMain, { type: 'ready' }>): void {
  notifySettings = msg.notify;
  openAtLogin(msg.openAtLogin === true);
  whereabouts.forget(Date.now());
}

/** The menu bar shows how the assistant stands; where the owner is matters to it only while it is on. */
function assistantChanged({ type: _, ...said }: Extract<EngineToMain, { type: 'assistant' }>): void {
  assistantSaid = said;
  openAtLogin(said.openAtLogin);
  updateTray();
}

/**
 * Writes or takes away the launch agent that opens the app at login, when that changed. Only the installed app does:
 * a run from the checkout has no bundle to open. One that can't be written is a line in engine.log.
 */
const openAtLogin = onlyChanges((on: boolean) => {
  const bundle = app.isPackaged ? appBundleOf(app.getPath('exe')) : undefined;
  if (!bundle) return;
  try {
    setOpenAtLogin(on, bundle);
  } catch (e) {
    const why = e instanceof Error ? e.message : String(e);
    appendEngineLog(`--- ${new Date().toISOString()} Quail could not change whether it opens at login: ${why}\n`);
  }
});

/**
 * Shows a notification of the assistant's, with its buttons (core 16.7). Stop takes back the one act it names, Later
 * and Not this kind quieten the one nudge it names, Open and a click bring Quail forward: none of them allows anything.
 * A nudge's has a name of its own, so the one that comes back after Later takes its place. macOS shows the buttons
 * because Info.plist asks for alerts (scripts/desktop-package.mjs). The engine is told whether macOS showed one of the
 * gate's (`show`, `failed`): one it didn't was no interruption. ui.notify = false turns these off as it does the
 * others.
 */
function presentNotice(said: NoticeSaid | AssistantNotification): void {
  const shown = 'notice' in said ? assistantNotification(said) : said;
  const noticed = (ok: boolean) => {
    if (shown.row !== undefined) engine.tell({ type: 'noticed', row: shown.row, ok });
  };
  if (!Notification.isSupported() || (shown.row !== undefined && !notifySettings.on)) {
    noticed(false);
    return;
  }
  const notification = new Notification({
    ...(shown.id && { id: shown.id }),
    title: shown.title,
    body: shown.body,
    silent: shown.silent,
    actions: shown.buttons.map((text) => ({ type: 'button' as const, text })),
  });
  notifications.add(notification);
  const pressed = (button: number | 'click') => {
    notifications.delete(notification);
    answerNotice(shown, button);
  };
  notification.on('click', () => pressed('click'));
  notification.on('action', (_event, index) => pressed(index));
  notification.on('close', () => notifications.delete(notification));
  notification.on('show', () => noticed(true));
  notification.on('failed', () => noticed(false));
  notification.show();
}

/**
 * Carries out a press on an assistant notification (noticePressed). A Stop no engine was there to hear stopped
 * nothing, and the owner is told so. Later and Not this kind wait for an engine that is starting
 * (EngineSupervisor.tell).
 */
function answerNotice(shown: AssistantNotification, button: number | 'click'): void {
  const answer = noticePressed(shown, button);
  if (answer === 'open') runTrayCommand('show');
  else if (answer && !engine.tell(answer.tell) && answer.tell.do === 'takeBack') presentNotice(STOP_FAILED);
}

/** Lists the conversations in the menu-bar icon's menu. */
function listConversations({ waiting, running, unseen }: TrayMenuState['conversations']): void {
  conversations = { waiting, running, unseen };
  updateTray();
}

/**
 * The engine exited unexpectedly: no approval it held can be answered and no turn it ran will end, so the counts
 * and the menu's lists clear, every window is told its port closed, and a notification says so (clicked, it opens
 * Settings, which shows why). The next engine says again which replies nobody has seen.
 */
function engineStopped(stopped: EngineStopped): void {
  attention.reset();
  assistantSaid = NO_ASSISTANT;
  whereabouts.forget(Date.now());
  listConversations(NO_CONVERSATIONS);
  tellWindowsPortsClosed();
  engineNotice?.close();
  engineNotice = present(engineStoppedNotice(stopped), showSettings);
}

/**
 * Shows a notification, held until it is clicked or closed so its click still arrives. What it says comes from
 * notificationFor or engineStoppedNotice, which name the folder at most.
 */
function present(content: { title: string; body: string }, onClick: () => void): Notification | undefined {
  if (!Notification.isSupported()) return undefined;
  const notification = new Notification(content);
  notifications.add(notification);
  notification.on('click', () => {
    notifications.delete(notification);
    onClick();
  });
  notification.on('close', () => notifications.delete(notification));
  notification.show();
  return notification;
}

/**
 * The badge counts approvals waiting in every conversation; the Dock bounces when one more waits while you're away.
 * The same counts hold the Mac awake while a turn runs and set the menu-bar icon. Only the app's own engine reports
 * counts, so a smoke run never takes the wake lock.
 */
function updateDock(counts: { waiting: number; running: number }): void {
  const change = dockUpdate(dockCounts, counts, BrowserWindow.getFocusedWindow() !== null);
  dockCounts = counts;
  if (change.badge !== undefined) app.setBadgeCount(change.badge);
  if (change.bounce && process.platform === 'darwin') app.dock?.bounce('informational');
  const step = wakeLockStep(wakeLock !== undefined, counts.running);
  if (step === 'start') wakeLock = powerSaveBlocker.start('prevent-app-suspension');
  if (step === 'stop' && wakeLock !== undefined) {
    powerSaveBlocker.stop(wakeLock);
    wakeLock = undefined;
  }
  updateTray();
}

/** The menu-bar icon, created once at launch. A Mac with no room in the menu bar still gets one; it just isn't seen. */
function createTray(): void {
  tray = new Tray(trayImage(trayState(dockCounts, replyReady, isRecording()).glyph));
  updateTray();
}

/** Whether the assistant records anything now, which the menu-bar icon shows above all. */
const isRecording = (): boolean => assistantSaid.recording.length > 0;

/** Sets the menu-bar icon's glyph, count, tooltip and menu from the counts, a reply being ready and the lists. */
function updateTray(): void {
  if (!tray) return;
  const state = trayState(dockCounts, replyReady, isRecording());
  tray.setImage(trayImage(state.glyph));
  tray.setTitle(state.title);
  tray.setToolTip(state.tooltip);
  const assistant = assistantItem(assistantSaid.state);
  const { going } = assistantSaid;
  showTrayMenu({
    ...{ status: menuStatus(state.status, conversations), conversations },
    ...(assistant && { assistant }),
    ...(going.length && { going }),
  });
}

/**
 * A glyph as a template image, so macOS tints it for a light or dark menu bar: the 16-point bitmap with its @2x
 * representation added, drawn once per glyph.
 */
function trayImage(glyph: TrayGlyph): NativeImage {
  const cached = trayImages.get(glyph);
  if (cached) return cached;
  const image = nativeImage.createFromBitmap(glyphPixels(glyph, GLYPH_POINTS), {
    width: GLYPH_POINTS,
    height: GLYPH_POINTS,
    scaleFactor: 1,
  });
  const double = GLYPH_POINTS * 2;
  image.addRepresentation({ scaleFactor: 2, width: double, height: double, buffer: glyphPixels(glyph, double) });
  image.setTemplateImage(true);
  trayImages.set(glyph, image);
  return image;
}

/** Marks or clears the menu-bar icon's reply-ready dot (doneStep) and redraws it when that changed. */
function markReply(event: DoneEvent): void {
  const next = doneStep(replyReady, event);
  if (next === replyReady) return;
  replyReady = next;
  updateTray();
}

/**
 * Carries out a menu-bar menu item. The app is in the background when its menu is used, so it is brought to the
 * front first; New Conversation goes to the front app window, or opens one. A conversation always opens, also when it
 * has left the lists since the menu was opened (it finished, or its reply was read on the phone). The page of one that
 * was deleted says so and offers a new one.
 */
function runTrayCommand(command: TrayCommand): void {
  if (command === 'quit') {
    app.quit();
    return;
  }
  // The engine says when it has paused or resumed, and the menu changes then; nothing comes to the front for it.
  if (command === 'pauseAssistant' || command === 'resumeAssistant') {
    engine.tell({ type: 'assistant', do: command === 'pauseAssistant' ? 'pause' : 'resume' });
    return;
  }
  // As Stop in a notification: a Stop no engine was there to hear stopped nothing, and the owner is told so.
  if (typeof command === 'object' && command.kind === 'stopHeld') {
    if (!engine.tell({ type: 'assistant', do: 'takeBack', id: command.effect })) presentNotice(STOP_FAILED);
    return;
  }
  app.focus({ steal: true });
  if (typeof command === 'object') {
    showConversation(command.sessionId);
    return;
  }
  const front = frontWindow();
  if (!front) {
    createWindow('/');
    return;
  }
  bringToFront(front);
  if (command !== 'show') inbox.send(front.webContents.id, { kind: 'newConversation' });
}

/**
 * The global shortcuts (electron/shortcuts.ts), which work while another app is in front. One another app holds is
 * skipped with a line in engine.log; the app goes on without it.
 */
function registerGlobalShortcuts(): void {
  const notes = registerShortcuts((accelerator, fn) => globalShortcut.register(accelerator, fn), summon, new Date());
  for (const note of notes) appendEngineLog(note);
}

/**
 * A global shortcut: brings the app forward, with the front app window (or a new one on Home), and sends it the
 * command. A new window's page hears it once it listens (CommandInbox); the page carries it to its message box.
 */
function summon(command: ShortcutCommand): void {
  app.focus({ steal: true });
  const front = frontWindow();
  if (front) bringToFront(front);
  inbox.send((front ?? createWindow('/')).webContents.id, { kind: command });
}

/** Whether a screen reader is on, told to every window as it changes; a page asks for it as it starts. */
const assistive = new AssistiveWatch(
  () => app.getAccessibilitySupportFeatures(),
  (isOn) => {
    for (const win of BrowserWindow.getAllWindows()) if (!win.isDestroyed()) win.webContents.send(IPC.assistive, isOn);
  },
);

/** Looks for a screen reader on Electron's event and, since VoiceOver comes without one, every second. */
function watchAssistive(): void {
  app.on('accessibility-support-changed', () => assistive.look());
  setInterval(() => assistive.look(), LOOK_MS);
}

/** The theme theme.json remembers, in force before the first window opens. */
function applyStoredTheme(): void {
  const saved = readJson(themeFile());
  nativeTheme.themeSource = storedTheme(saved);
  themes = storedPair(saved);
}

/** Puts the glass on a window's sidebar column, at the width its page reported and in the themes chosen. */
function drawGlass(win: BrowserWindow): void {
  if (!GLASS || !glassWidths.has(win)) return;
  const zoom = win.webContents.getZoomFactor();
  const panel = glassPanel(glassWidths.get(win), win.getContentBounds().width, zoom, glassTints(themes));
  GLASS.setGlass(win.getNativeWindowHandle(), panel);
}

/**
 * A page's theme choice (Settings): macOS draws title bars, menus, dialogs, the glass and the menu-bar icon's menu in
 * it, and theme.json remembers it, with the light and the dark theme chosen, which the glass and new windows take.
 * Anything but system, light or dark is ignored, and so is a theme this app doesn't know.
 */
function setTheme(value: unknown, pairValue?: unknown): void {
  const choice = themeStep(nativeTheme.themeSource, value);
  const pair = pairStep(themes, pairValue);
  if (!choice && !pair) return;
  if (choice) nativeTheme.themeSource = choice;
  if (pair) {
    themes = pair;
    for (const win of BrowserWindow.getAllWindows()) drawGlass(win);
  }
  writeJson(themeFile(), { theme: nativeTheme.themeSource, ...themes });
}

/**
 * Sleep, wake and shutdown. A logout or shut down quits as a signal does: without Quit's question, so every
 * conversation is saved and the logout isn't held up (a document with unsaved changes still asks). Waking tells the
 * engine, which logs it, and sleeping while a turn runs is logged here, so a turn that stopped over sleep can be
 * explained. Running on battery changes nothing: the wake lock still holds while a turn runs.
 */
function watchPower(): void {
  // Electron's types give the listener no arguments, but it gets an event whose preventDefault asks macOS to wait for
  // the app's own quit, which saves every conversation first.
  powerMonitor.on('shutdown', (...args: unknown[]) => {
    const event = args[0] as { preventDefault?: () => void } | undefined;
    if (typeof event?.preventDefault === 'function') event.preventDefault();
    quitBySignal = true;
    app.quit();
  });
  powerMonitor.on('suspend', () => {
    tellPresence(whereabouts.locked(isAssistantOn(), Date.now()));
    const note = suspendNote(attention.counts().running, new Date());
    if (note) appendEngineLog(note);
  });
  // Where the owner is first: the keeper looks at once when it hears that the Mac woke.
  powerMonitor.on('resume', () => {
    lookWhereOwnerIs();
    engine.tell({ type: 'resumed' });
  });
}

/**
 * Tells the engine where the owner is, each time that changed, by how long no key or mouse was used and whether the
 * screen is locked: a hold of the assistant's runs out only while they could stop it. Looked at every second while the
 * assistant is on, and not at all while it is off. The screen locking is told at once, not at the next look.
 */
function watchPresence(): void {
  setInterval(lookWhereOwnerIs, LOOK_MS);
  powerMonitor.on('lock-screen', () => tellPresence(whereabouts.locked(isAssistantOn(), Date.now())));
  powerMonitor.on('unlock-screen', lookWhereOwnerIs);
}

const isAssistantOn = (): boolean => assistantSaid.state !== 'off';

/** Reads where the owner is, and tells it when that changed. While the assistant is off macOS isn't asked. */
function lookWhereOwnerIs(): void {
  if (!isAssistantOn()) {
    whereabouts.forget(Date.now());
    return;
  }
  const reading = { state: powerMonitor.getSystemIdleState(1), seconds: powerMonitor.getSystemIdleTime() };
  tellPresence(whereabouts.look(true, reading, Date.now()));
}

/** Tells a ready engine where the owner is. One that isn't ready keeps them locked, and hears a fresh reading. */
function tellPresence(presence: ReturnType<OwnerWhereabouts['look']>): void {
  if (presence && !engine.tell({ type: 'presence', ...presence })) whereabouts.forget(Date.now());
}

/** Brings forward a window showing the conversation (the focused one first), or opens one on it. */
function showConversation(sessionId: string): void {
  const focusedId = BrowserWindow.getFocusedWindow()?.webContents.id;
  const id = windowShowing(sessionId, windowStates, focusedId);
  const win = id === undefined ? undefined : windowWithContents(id);
  if (win) {
    bringToFront(win);
    return;
  }
  const path = conversationPath(sessionId);
  if (path) createWindow(path);
}

/** Carries out an item of the Dock icon's menu, which is used with the app in the background, as the menu bar's is. */
function runDockCommand(command: DockCommand): void {
  if (command === 'newConversation') {
    runTrayCommand(command);
    return;
  }
  app.focus({ steal: true });
  openInFrontWindow(command);
}

/** Quit's question in a dialog: true for Quit, false for Cancel. */
function askToQuit(question: string): Promise<boolean> {
  const win = BrowserWindow.getFocusedWindow();
  // Quit from the Dock's menu leaves the app in the background, where the question would go unseen.
  if (!win) app.focus({ steal: true });
  return askToEnd(win, 'Quit', question);
}

/** Asks, on `win` when there is one, whether to end what still runs: true for `button`, false for Cancel. */
async function askToEnd(
  win: BrowserWindow | null,
  button: 'Quit' | 'Close' | 'Reload',
  question: string,
): Promise<boolean> {
  const options: MessageBoxOptions = {
    type: 'warning',
    message: question,
    buttons: [button, 'Cancel'],
    defaultId: 0,
    cancelId: 1,
  };
  const { response } = win ? await dialog.showMessageBox(win, options) : await dialog.showMessageBox(options);
  return response === 0;
}

/**
 * Asks about every document with unsaved changes, then shuts down and quits unless one is kept. It comes before
 * anything is torn down: Electron only asks a window to close once Quit is under way, after the engine has gone, and
 * a Cancel there would leave the app running without one.
 */
function quitUnlessKept(): void {
  for (const [id, path] of unsaved) {
    const win = windowWithContents(id);
    if (!win) continue;
    bringToFront(win);
    if (!askToDiscard(win, path)) {
      // The app stays, so a later Quit asks everything again, even if this one came from a signal.
      quitBySignal = false;
      return;
    }
  }
  for (const id of unsaved.keys()) discarding.add(id);
  shutDownAndQuit();
}

/**
 * Saves the windows, asks the engine to save every conversation and close and ends every terminal, then quits for real
 * once both are done: a shell that exits any later can crash the app (TerminalManager.endAll).
 */
function shutDownAndQuit(): void {
  if (quitting) return;
  quitting = true;
  const shellsEnded = terminals.endAll();
  saveWindows();
  // On the next turn of the event loop: with no engine to wait for, this would run while Electron is still inside the
  // Quit that before-quit held back, and Electron then closes the windows but never exits.
  void Promise.allSettled([engine.shutdown(), shellsEnded]).then(() =>
    setImmediate(() => {
      engineClosed = true;
      app.quit();
    }),
  );
}

/** Rebuilds the menu bar from the focused window's state and the recent folders, which the Dock's menu has too. */
function updateMenu(): void {
  const recent = recentFolders().filter((f) => existsSync(f.path));
  showDockMenu(dockFolders(recent));
  const template = menuTemplate(
    {
      recent,
      focused: focusedState(),
      home: homedir(),
      development: !app.isPackaged,
    },
    process.platform,
    runMenuCommand,
  );
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

/**
 * Carries out a menu item. The main process handles windows, Settings, the folder dialog and Help's pages itself; a
 * page's command goes to the focused window, except that a folder and the list of keys go to the front window or a new
 * one, and New Conversation with no window focused opens one.
 */
function runMenuCommand(command: MenuCommand): void {
  if (command === 'newWindow') createWindow('/');
  else if (command === 'settings') showSettings();
  else if (command === 'openFolderDialog') void openFolderFromDialog();
  else if (command === 'openFileDialog') void openFileFromDialog();
  else if (command === 'reload') reloadFocusedWindow();
  else if (command === 'guide') openOutside(`${REPOSITORY_URL}/blob/main/README.md`);
  else if (command === 'whatsNew') openOutside(`${REPOSITORY_URL}/blob/main/CHANGELOG.md`);
  else if (command.kind === 'openFolder') openInFrontWindow(command);
  else if (command.kind === 'shortcuts') openShortcuts();
  else if (command.kind === 'openConversation') showConversation(command.sessionId);
  else sendToFocusedWindow(command);
}

/**
 * A page's command goes to the focused window; only Save and Find are for a document window, so with one in front
 * any other goes to the app window focused last (brought forward), or opens one when only documents are open.
 */
function sendToFocusedWindow(command: DesktopCommand): void {
  const focused = BrowserWindow.getFocusedWindow();
  if (focused && (isForDocuments(command) || !isDocumentWindow(focused))) {
    inbox.send(focused.webContents.id, command);
    return;
  }
  if (isForDocuments(command)) return;
  const win = focused ? frontWindow() : undefined;
  if (win) {
    bringToFront(win);
    inbox.send(win.webContents.id, command);
  } else if (command.kind === 'newConversation') createWindow('/');
}

async function openFolderFromDialog(): Promise<void> {
  const path = await pickFolder(BrowserWindow.getFocusedWindow() ?? undefined);
  if (path) openInFrontWindow(folderCommand(recentFolders(), path));
}

/** File ▸ Open File…: the native file dialog, for Markdown files, each chosen one in a window of its own. */
async function openFileFromDialog(): Promise<void> {
  const options: OpenDialogOptions = {
    properties: ['openFile', 'multiSelections'],
    filters: [{ name: 'Markdown', extensions: ['md', 'markdown', 'mdown', 'mkd'] }],
  };
  const win = BrowserWindow.getFocusedWindow();
  const result = win ? await dialog.showOpenDialog(win, options) : await dialog.showOpenDialog(options);
  for (const path of result.filePaths) if (isMarkdownFile(path)) openDocument(path);
}

/** The Settings page in the focused window, without reloading its page when it can route there (settingsOpening). */
function showSettings(): void {
  const focused = BrowserWindow.getFocusedWindow();
  // A document window has no Settings page to route to; the last app window shows it, or a new one.
  const win = focused && isDocumentWindow(focused) ? frontWindow() : focused;
  if (win && win !== focused) bringToFront(win);
  const way = settingsOpening(win?.webContents.id, (id) => inbox.listens(id));
  if (win && way === 'command') inbox.send(win.webContents.id, { kind: 'settings' });
  else if (win && way === 'load') void win.loadURL(`${APP_ORIGIN}/settings`);
  else createWindow('/settings');
}

/**
 * The list of keys in the front window, or in a new one: ⌘/ closes it again there. From another window, a document's,
 * it only ever shows, since a list open in the window behind is not one the owner means to close.
 */
function openShortcuts(): void {
  const focused = BrowserWindow.getFocusedWindow();
  const isHere = focused !== null && focused === frontWindow();
  openInFrontWindow(isHere ? { kind: 'shortcuts' } : { kind: 'shortcuts', show: true });
}

/** Sends a folder to start a conversation in, or the ask for the list of keys, to the front window, or to a new one. */
function openInFrontWindow(command: Extract<DesktopCommand, { kind: 'openFolder' | 'shortcuts' }>): void {
  const front = frontWindow();
  if (front) bringToFront(front);
  inbox.send((front ?? createWindow('/')).webContents.id, command);
}

/**
 * A path dropped on the Dock icon or opened with Quail (Finder, `open`): a folder starts a conversation, a Markdown
 * file opens in a document window, and anything else is ignored.
 */
function openHandedFolder(path: string): void {
  if (isFolder(path)) openInFrontWindow(folderCommand(recentFolders(), path));
  else if (isMarkdownFile(path)) openDocument(path);
}

function isFolder(path: string): boolean {
  try {
    return isAbsolute(path) && statSync(path).isDirectory();
  } catch {
    return false;
  }
}

function chooseFolder(contents: WebContents): Promise<string | undefined> {
  return pickFolder(BrowserWindow.fromWebContents(contents) ?? undefined);
}

/** The native folder dialog, as a sheet on `win` when there is one: the chosen folder, or undefined on Cancel. */
async function pickFolder(win: BrowserWindow | undefined): Promise<string | undefined> {
  const options: OpenDialogOptions = { properties: ['openDirectory', 'createDirectory'], buttonLabel: 'Open' };
  const result = win ? await dialog.showOpenDialog(win, options) : await dialog.showOpenDialog(options);
  return result.canceled ? undefined : result.filePaths[0];
}

function recentFolders() {
  return recentFrom(readJson(recentFile()));
}

/** Opens config.toml in a text editor, or shows its folder when there is no file yet. */
function openSettingsFile(): void {
  const file = configPath();
  if (!existsSync(file)) {
    shell.showItemInFolder(dirname(file));
    return;
  }
  // .toml has no default app on a stock Mac, so it opens in the default text editor there, as the Mac app did.
  if (process.platform === 'darwin') execFile('/usr/bin/open', ['-t', file], () => {});
  else void shell.openPath(file);
}

/** Smoke mode: no window and no Dock icon; the run starts once Electron is ready. */
function startSmokeRun(): void {
  app.dock?.hide();
  app
    .whenReady()
    .then(runSmoke)
    .then((result) => {
      console.log(smokeLine(result));
      app.exit(result.ok ? 0 : 1);
    })
    .catch((e: unknown) => {
      console.log(smokeLine({ ok: false, reason: e instanceof Error ? e.message : String(e) }));
      app.exit(1);
    });
}

/**
 * Starts the engine as the app does, with the login shell's environment, takes one port to it the way a window does
 * and runs one chat turn in the home folder; then opens a terminal there and sees an `echo` come back
 * (smokeTerminal), which proves node-pty and its spawn-helper load in the packaged app. The engine's output goes to
 * stderr. A login shell that can't be read fails the run, since the app would then start without the owner's keys and
 * PATH; in a packaged app the likely cause is Electron's runAsNode fuse turned off, which shellenv.ts needs. The
 * engine is shut down as Quit does before the terminal step.
 */
async function runSmoke(): Promise<SmokeResult> {
  const shellEnv = await readShellEnv();
  if (shellEnv.source === 'fallback') return { ok: false, reason: "the login shell's environment could not be read" };
  let stopped: (stop: EngineStopped) => void = () => {};
  const engineStops = new Promise<SmokeResult>((resolve) => {
    stopped = ({ code }) => resolve({ ok: false, reason: `the engine exited with code ${code}` });
  });
  const supervisor = new EngineSupervisor<MessagePortMain>({
    fork: () => forkEngine(shellEnv.env),
    onLog: (text) => process.stderr.write(text),
    onStopped: (stop) => stopped(stop),
    closePort: (port) => port.close(),
  });
  supervisor.start();
  const { port1, port2 } = new MessageChannelMain();
  supervisor.connect(port1);
  const turn = smokeTurn(smokePortFrom(port2), { cwd: homedir(), version: QUAIL_VERSION });
  const result = await Promise.race([turn, engineStops]);
  port2.close();
  await supervisor.shutdown();
  if (!result.ok) return result;
  return smokeTerminal(new TerminalManager({ spawn: loadNodePty, env: () => shellEnv.env }), homedir(), () => {
    const { port1: main, port2: page } = new MessageChannelMain();
    return { main: terminalPortFrom(main), page: terminalPortFrom(page) };
  });
}

/**
 * Starts the engine as a utility process with the login shell's environment. Its stderr goes to engine.log and the
 * tail engineInfo shows; its stdout goes to the app's own, where only a development run sees it.
 */
function forkEngine(env: Record<string, string>): EngineChild<MessagePortMain> {
  const child = utilityProcess.fork(ENGINE, [], {
    env,
    cwd: homedir(),
    stdio: ['ignore', 'inherit', 'pipe'],
    serviceName: 'Quail engine',
  });
  child.stderr?.setEncoding('utf8');
  return {
    postMessage: (msg, ports) => child.postMessage(msg, ports),
    onMessage: (fn) => {
      child.on('message', fn);
    },
    onExit: (fn) => {
      child.on('exit', fn);
    },
    onStderr: (fn) => {
      child.stderr?.on('data', (chunk: string | Buffer) => fn(String(chunk)));
    },
    kill: () => {
      child.kill();
    },
  };
}

/** Appends to engine.log in the app's logs folder. A log that can't be written never stops the app. */
function appendEngineLog(text: string): void {
  if (!engineLog) {
    try {
      mkdirSync(dirname(engineLogFile()), { recursive: true });
    } catch {}
    engineLog = createWriteStream(engineLogFile(), { flags: 'a' });
    engineLog.on('error', () => {});
  }
  engineLog.write(text);
}

function readJson(file: string): unknown {
  try {
    return JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    return undefined;
  }
}

/** Writes through a temporary file, so a crash mid-write leaves the old file rather than half of the new one. */
function writeJson(file: string, value: unknown): void {
  try {
    mkdirSync(dirname(file), { recursive: true });
    const temp = `${file}.tmp`;
    writeFileSync(temp, `${JSON.stringify(value, null, 2)}\n`);
    renameSync(temp, file);
  } catch (e) {
    console.error(`Quail could not save ${file}: ${e instanceof Error ? e.message : String(e)}`);
  }
}

/**
 * macOS's microphone access for the app. The app is built for macOS only; elsewhere there is no answer to read, so
 * the status is unknown and the microphone refused.
 */
function microphoneStatus(): string {
  return process.platform === 'darwin' ? systemPreferences.getMediaAccessStatus('microphone') : 'unknown';
}
