import { execFile } from 'node:child_process';
import {
  createWriteStream,
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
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
  dialog,
  type IpcMainEvent,
  type IpcMainInvokeEvent,
  ipcMain,
  MessageChannelMain,
  type MessagePortMain,
  type OpenDialogOptions,
  protocol,
  screen,
  session,
  shell,
  utilityProcess,
  type WebContents,
} from 'electron';
import { configPath } from '../src/paths';
import { QUAIL_VERSION } from '../src/version';
import { SECURITY_HEADERS } from '../src/web/static';
import type { WindowState } from '../web/src/desktop';
import { type EngineChild, EngineSupervisor } from './engineproc';
import { IPC } from './ipc';
import { linkAction } from './links';
import { asOpenedFolder, recentFrom, withOpened, withoutFolder } from './recent';
import { APP_ORIGIN, SCHEME, schemeTarget } from './scheme';
import { loginShellEnv } from './shellenv';
import { asWindowState, pagePath, restorable, visibleBounds, type WindowRecord } from './windows';

/**
 * The desktop app's main process: the quail:// scheme, the windows, the bridge each window's preload talks to, and the
 * one engine (a utility process) every window shares. It holds no conversation. The logic worth testing lives in the
 * modules beside it (scheme, links, windows, recent, engineproc); this file wires them to Electron and is checked by
 * running the app.
 */

/** The bundles and the built web client sit together in dist/ (scripts/desktop-build.mjs). */
const DIST = dirname(fileURLToPath(import.meta.url));
const PRELOAD = join(DIST, 'desktop-preload.cjs');
const ENGINE = join(DIST, 'desktop-engine.mjs');
const STATIC_DIR = join(DIST, 'web');

/** The one permission a page may have: writing to the clipboard, for the copy buttons. */
const PAGE_PERMISSIONS = new Set(['clipboard-sanitized-write']);

/** How long window moves and navigations settle before windows.json is written. */
const SAVE_WINDOWS_DELAY_MS = 500;

// Run from the checkout (`electron dist/desktop-main.mjs`), Electron would call the app "Electron" and keep its files
// under that name, so it is named before anything reads a path.
app.setName('Quail');
app.setPath('userData', join(app.getPath('appData'), 'Quail'));
app.setAppLogsPath();

// Standard, so the client's history routes (/c/<id>) and same-origin module scripts work; secure, so the page is a
// secure context (clipboard). Must happen before `ready`.
protocol.registerSchemesAsPrivileged([{ scheme: SCHEME, privileges: { standard: true, secure: true } }]);

const windowsFile = () => join(app.getPath('userData'), 'windows.json');
const recentFile = () => join(app.getPath('userData'), 'recent.json');
const engineLogFile = () => join(app.getPath('logs'), 'engine.log');

/** What each window's page last said it shows, by webContents id, for the Conversation menu and notifications. */
const windowStates = new Map<number, WindowState>();

/** The login shell's environment, read once at launch before the engine first starts. */
let engineEnv: Record<string, string> = {};

const engine = new EngineSupervisor<MessagePortMain>({
  fork: () => forkEngine(engineEnv),
  onLog: appendEngineLog,
  onStopped: tellWindowsPortsClosed,
  closePort: (port) => port.close(),
});

let quitting = false;
let engineClosed = false;
let saveTimer: ReturnType<typeof setTimeout> | undefined;
let engineLog: WriteStream | undefined;

// Two copies of the app would run two engines on one database and the same conversations, each overwriting the
// other's saves, so a second launch only brings this one forward.
if (app.requestSingleInstanceLock()) {
  app.on('before-quit', (event) => {
    if (engineClosed) return;
    event.preventDefault();
    if (quitting) return;
    quitting = true;
    saveWindows();
    void engine.shutdown().finally(() => {
      engineClosed = true;
      app.quit();
    });
  });
  app.on('window-all-closed', () => {
    // Closing a window never stops work; on macOS the app also stays open with no window, as Mac apps do.
    if (process.platform !== 'darwin') app.quit();
  });
  // Ctrl-C on `npm run desktop` quits as Quit does, so the engine saves its conversations first.
  for (const signal of ['SIGINT', 'SIGTERM'] as const) process.on(signal, () => app.quit());
  // Not a top-level await: Electron fires `ready` only after an ES-module main script finishes evaluating.
  app
    .whenReady()
    .then(launch)
    .catch((e: unknown) => {
      dialog.showErrorBox('Quail could not start', e instanceof Error ? e.message : String(e));
      app.exit(1);
    });
} else {
  app.quit();
}

async function launch(): Promise<void> {
  const staticRoot = builtClient();
  if (!staticRoot) return;
  protocol.handle(SCHEME, (request) => serve(staticRoot, request));
  session.defaultSession.setPermissionRequestHandler((_contents, permission, callback) =>
    callback(PAGE_PERMISSIONS.has(permission)),
  );
  listenToPages();
  restoreWindows();
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow('/');
  });
  app.on('second-instance', bringForward);

  const shellEnv = await loginShellEnv({
    shell: process.env.SHELL,
    execPath: process.execPath,
    home: homedir(),
    base: process.env,
  });
  if (shellEnv.source === 'fallback') {
    appendEngineLog(
      `--- ${new Date().toISOString()} The login shell's environment could not be read, so the engine has the ` +
        "app's own with the usual folders on PATH. Keys exported in ~/.zshrc are missing.\n",
    );
  }
  engineEnv = shellEnv.env;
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
async function serve(staticRoot: string, request: Request): Promise<Response> {
  if (request.method !== 'GET' && request.method !== 'HEAD') return plainResponse(405, 'Use GET.');
  const target = schemeTarget(staticRoot, request.url);
  if (!target.ok) return plainResponse(target.status, target.error);
  let body: Buffer;
  try {
    body = await readFile(target.file);
  } catch {
    return plainResponse(404, 'Not found.');
  }
  return new Response(request.method === 'HEAD' ? null : new Uint8Array(body), {
    status: 200,
    headers: { ...SECURITY_HEADERS, 'Content-Type': target.contentType, 'Cache-Control': target.cacheControl },
  });
}

function plainResponse(status: number, text: string): Response {
  return new Response(text, {
    status,
    headers: { ...SECURITY_HEADERS, 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' },
  });
}

/** Opens the windows open at the last Quit, or one Home window when there were none. */
function restoreWindows(): void {
  const records = restorable(readJson(windowsFile()));
  if (records.length === 0) createWindow('/');
  for (const record of records) createWindow(record.path, record.bounds);
}

function bringForward(): void {
  const win = BrowserWindow.getAllWindows()[0];
  if (!win) {
    createWindow('/');
    return;
  }
  if (win.isMinimized()) win.restore();
  win.focus();
}

/**
 * A window on one of the app's pages. The page runs sandboxed and context-isolated with no Node, reaches the main
 * process only through the preload's bridge, and can't navigate anywhere but the app's own pages.
 */
function createWindow(path: string, bounds?: WindowRecord['bounds']): BrowserWindow {
  const placed = bounds
    ? visibleBounds(
        bounds,
        screen.getAllDisplays().map((d) => d.workArea),
      )
    : {};
  const win = new BrowserWindow({
    width: 1100,
    height: 760,
    minWidth: 420,
    minHeight: 320,
    ...placed,
    title: 'Quail',
    show: false,
    webPreferences: {
      preload: PRELOAD,
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      webviewTag: false,
    },
  });
  const contents = win.webContents;
  const id = contents.id;
  guardNavigation(contents);
  win.once('ready-to-show', () => win.show());
  contents.on('did-navigate', scheduleSaveWindows);
  contents.on('did-navigate-in-page', scheduleSaveWindows);
  win.on('moved', scheduleSaveWindows);
  win.on('resized', scheduleSaveWindows);
  win.on('closed', () => {
    windowStates.delete(id);
    scheduleSaveWindows();
  });
  void win.loadURL(`${APP_ORIGIN}${path}`);
  return win;
}

/**
 * Links in a window go through linkAction: http, https and mailto open in the default browser, the app's own pages
 * load in place, and nothing else goes anywhere. No page opens a window of its own.
 */
function guardNavigation(contents: WebContents): void {
  contents.setWindowOpenHandler(({ url }) => {
    openOutside(url);
    return { action: 'deny' };
  });
  contents.on('will-navigate', (event) => {
    if (linkAction(event.url) === 'internal') return;
    event.preventDefault();
    openOutside(event.url);
  });
}

function openOutside(url: string): void {
  if (linkAction(url) === 'external') void shell.openExternal(url);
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
  listen(IPC.opened, (_event, value) => {
    const folder = asOpenedFolder(value);
    if (folder) writeJson(recentFile(), withOpened(recentFolders(), folder, Date.now()));
  });
  listen(IPC.state, (event, value) => {
    const state = asWindowState(value);
    if (state) windowStates.set(event.sender.id, state);
  });
  listen(IPC.reveal, (_event, path) => {
    if (typeof path === 'string' && isAbsolute(path)) shell.showItemInFolder(path);
  });
  listen(IPC.openSettingsFile, () => openSettingsFile());
  answer(IPC.chooseFolder, (event) => chooseFolder(event.sender));
  answer(IPC.recentFolders, () => recentFolders().filter((f) => existsSync(f.path)));
  answer(IPC.forgetFolder, (_event, path) => {
    if (typeof path === 'string') writeJson(recentFile(), withoutFolder(recentFolders(), path));
  });
  answer(IPC.engineInfo, () => ({ appVersion: QUAIL_VERSION, ...engine.info() }));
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

async function chooseFolder(contents: WebContents): Promise<string | undefined> {
  const options: OpenDialogOptions = { properties: ['openDirectory', 'createDirectory'], buttonLabel: 'Open' };
  const win = BrowserWindow.fromWebContents(contents);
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
