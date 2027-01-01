// biome-ignore-all lint/suspicious/noExplicitAny: the fake Electron stands in for types this test never needs.
import { existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { glassTints } from '../electron/appearance';
import { closeQuestion } from '../electron/attention';
import { IPC } from '../electron/ipc';
import { APP_ORIGIN } from '../electron/scheme';
import type { RecentFolder } from '../web/src/desktop';
import { THEME_COLOR } from '../web/src/theme';

/*
 * Quit in the desktop app, run through electron/main.ts against a fake Electron whose quit() follows Electron's order:
 * before-quit, then every window is asked to close, and a document window with unsaved changes may refuse. Unsaved
 * documents must be asked about before anything is torn down, or Cancel leaves an app with no engine.
 */

/* A fake of Electron just big enough to run electron/main.ts: windows, IPC, the menu, Quit and the engine process. */
const fake = await vi.hoisted(async () => {
  const { EventEmitter } = await import('node:events');
  const posted: string[] = [];
  const windows: any[] = [];
  const state = {
    focused: undefined as any,
    /* The answers to "Discard your changes?", in the order asked: 0 discards, 1 (and none left) cancels. */
    discard: [] as number[],
    asked: [] as string[],
    /* The answer to Quit's running-turn question: 0 quits, 1 cancels. */
    quit: 0,
    quitAsked: 0,
    /* The questions asked with the app going on meanwhile (Quit's and closing a terminal's), in order. */
    questions: [] as string[],
    nextId: 1,
    engine: undefined as any,
    exited: false,
    /* app.exit's codes: the app ended at once, with no Quit. */
    killed: [] as number[],
    /* Whether the engine answers `shutdown`; a hung one says nothing. */
    engineHangs: false,
    /* Lets an engine that was told to exit do so. */
    engineExit: undefined as (() => void) | undefined,
    /* A Quit from macOS itself is still inside its before-quit (see quitNatively). */
    inNativeQuit: false,
    /* How many listeners each quit signal had as Electron came up, and so lost to its own handler. */
    signalsLost: [] as number[],
    /* powerSaveBlocker.start's types, in order (each id is its position from 1), and the ids stopped. */
    wakeLocks: [] as string[],
    wakeReleased: [] as number[],
    tray: undefined as any,
    /* The global shortcuts registered, by accelerator; those another app holds; whether all were let go. */
    shortcuts: new Map<string, () => void>(),
    heldElsewhere: [] as string[],
    unregisteredAll: false,
    /* app.focus({ steal: true }) calls. */
    stole: 0,
    /* The menu bar as it was last set. */
    menu: [] as any[],
    /* The right-click menus opened, in order, how each was, and what their items asked of a window or the Mac. */
    popped: [] as any[][],
    poppedAt: [] as any[],
    done: [] as unknown[][],
    /* Every menu the Dock icon was given, the last one last. */
    dockMenus: [] as any[][],
    /* Whether this is the only copy of the app running, and what holds back Electron's `ready`. */
    onlyCopy: true,
    ready: undefined as Promise<void> | undefined,
    /* How often the login shell was read, and what a read gives. */
    shellReads: 0,
    shellEnv: async (): Promise<any> => ({ env: {}, source: 'shell' }),
    /* The environment each engine was started with. */
    engineEnvs: [] as any[],
    errorBoxes: [] as string[],
    /* The Liquid Glass add-on, where a test gives the app one. */
    glass: undefined as unknown,
    schemes: [] as any[],
  };
  const nativeTheme = { themeSource: 'system', shouldUseDarkColors: false };
  const powerMonitor = new EventEmitter();
  const listeners = new Map<string, (...a: any[]) => void>();
  class Contents extends EventEmitter {
    id = state.nextId++;
    url = '';
    sent: any[] = [];
    send(channel: string, value?: unknown) {
      this.sent.push([channel, value]);
    }
    postMessage(channel: string) {
      this.sent.push([channel]);
    }
    getURL() {
      return this.url;
    }
    setWindowOpenHandler() {}
    setWebRTCIPHandlingPolicy() {}
    reloads = 0;
    reload() {
      this.reloads++;
    }
    getZoomFactor = () => 1;
    gone = false;
    isDestroyed = () => this.gone;
    replaceMisspelling = (word: string) => state.done.push(['replaceMisspelling', word]);
    showDefinitionForSelection = () => state.done.push(['showDefinitionForSelection']);
    copyImageAt = (x: number, y: number) => state.done.push(['copyImageAt', x, y]);
    cut = () => state.done.push(['cut', this.id]);
    copy = () => state.done.push(['copy', this.id]);
    paste = () => state.done.push(['paste', this.id]);
    pasteAndMatchStyle = () => state.done.push(['pasteAndMatchStyle', this.id]);
    selectAll = () => state.done.push(['selectAll', this.id]);
    session = {
      addWordToSpellCheckerDictionary: (word: string) => state.done.push(['addWordToSpellCheckerDictionary', word]),
    };
  }
  class BrowserWindow extends EventEmitter {
    webContents = new Contents();
    dirty = false;
    /* The theme macOS drew in when the window opened. */
    themeAtOpen = nativeTheme.themeSource;
    constructor(readonly options: any) {
      super();
      windows.push(this);
    }
    static getAllWindows = () => [...windows];
    static getFocusedWindow = () => state.focused ?? null;
    static fromWebContents = (c: unknown) => windows.find((w) => w.webContents === c) ?? null;
    async loadURL(url: string) {
      this.webContents.url = url;
    }
    close() {
      let prevented = false;
      this.emit('close', { preventDefault: () => (prevented = true) });
      if (prevented) return false;
      if (this.dirty) {
        let discard = false;
        this.webContents.emit('will-prevent-unload', { preventDefault: () => (discard = true) });
        if (!discard) return false;
      }
      windows.splice(windows.indexOf(this), 1);
      this.emit('closed');
      return true;
    }
    show() {}
    focus() {}
    isFocused = () => state.focused === this;
    restore() {}
    isDestroyed = () => false;
    isMinimized = () => false;
    isVisible = () => true;
    setRepresentedFilename() {}
    setDocumentEdited() {}
    getContentBounds = () => ({ x: 0, y: 0, width: 1100, height: 800 });
    getNativeWindowHandle = () => 'handle';
    getNormalBounds = () => ({ x: 0, y: 0, ...this.options });
  }
  const app: any = new EventEmitter();
  Object.assign(app, {
    isPackaged: true,
    setName() {},
    setPath() {},
    setAppLogsPath() {},
    getPath: () => process.env.HOME as string,
    requestSingleInstanceLock: () => state.onlyCopy,
    /* Electron puts its own handler for these signals in place while it comes up, over any the script has by then. */
    whenReady: async () => {
      state.signalsLost = ['SIGINT', 'SIGTERM'].map((signal) => process.listenerCount(signal));
      await state.ready;
    },
    addRecentDocument() {},
    setBadgeCount() {},
    focus(o?: { steal?: boolean }) {
      if (o?.steal) state.stole++;
    },
    exit: (code: number) => state.killed.push(code),
    dock: { bounce() {}, hide() {}, setMenu: (menu: any[]) => state.dockMenus.push(menu) },
    /* Electron's order: before-quit, then every window is asked to close, and one that refuses ends the Quit. */
    quit() {
      if (state.inNativeQuit) {
        // As in Electron: the windows close, and the exit is lost when the Quit it runs inside turns out held back.
        for (const win of [...windows]) win.close();
        return;
      }
      let prevented = false;
      app.emit('before-quit', { preventDefault: () => (prevented = true) });
      if (prevented) return;
      for (const win of [...windows]) if (!win.close()) return;
      state.exited = true;
      app.emit('will-quit');
    },
  });
  const forkChild = (_script: string, _args: string[], o: any) => {
    state.engineEnvs.push(o.env);
    const child = new EventEmitter() as any;
    child.stderr = undefined;
    child.kill = () => {};
    const hangs = state.engineHangs;
    child.postMessage = (msg: any) => {
      posted.push(msg.type);
      if (msg.type === 'shutdown' && !hangs) queueMicrotask(() => child.emit('message', { type: 'closed' }));
      if (msg.type === 'exit') state.engineExit = () => child.emit('exit', 1);
    };
    state.engine = child;
    queueMicrotask(() =>
      child.emit('message', { type: 'ready', version: '0', notify: { on: true, afterSeconds: 20 } }),
    );
    return child;
  };
  const electron = {
    app,
    BrowserWindow,
    dialog: {
      showMessageBoxSync: (_win: unknown, o: { message: string }) => {
        state.asked.push(o.message);
        return state.discard.shift() ?? 1;
      },
      showMessageBox: async (...args: any[]) => {
        state.quitAsked++;
        state.questions.push(args.at(-1).message);
        return { response: state.quit };
      },
      showErrorBox: (title: string) => state.errorBoxes.push(title),
    },
    ipcMain: {
      on: (c: string, fn: any) => listeners.set(c, fn),
      handle: (c: string, fn: any) => listeners.set(c, fn),
    },
    Menu: {
      setApplicationMenu: (menu: any[]) => (state.menu = menu),
      buildFromTemplate: (t: any[]) =>
        Object.assign([...t], {
          popup: (o: unknown) => {
            state.popped.push(t);
            state.poppedAt.push(o);
          },
        }),
    },
    /* With nothing that reads it: macOS asks the owner before an app reads what another app copied. */
    clipboard: {
      writeText: async (text: string) => state.done.push(['writeText', text]),
    },
    MessageChannelMain: class {
      port1 = { close() {} };
      port2 = { close() {} };
    },
    Notification: { isSupported: () => false },
    globalShortcut: {
      register: (accelerator: string, fn: () => void) => {
        if (state.heldElsewhere.includes(accelerator)) return false;
        state.shortcuts.set(accelerator, fn);
        return true;
      },
      unregisterAll: () => {
        state.shortcuts.clear();
        state.unregisteredAll = true;
      },
    },
    nativeTheme,
    nativeImage: {
      createFromBitmap: () => ({ addRepresentation() {}, setTemplateImage() {} }),
    },
    powerMonitor,
    powerSaveBlocker: {
      start: (type: string) => {
        state.wakeLocks.push(type);
        return state.wakeLocks.length;
      },
      stop: (id: number) => state.wakeReleased.push(id),
    },
    Tray: class {
      title = '';
      menu: any[] = [];
      menusSet = 0;
      constructor() {
        state.tray = this;
      }
      setImage() {}
      setTitle(title: string) {
        this.title = title;
      }
      setToolTip() {}
      setContextMenu(menu: any[]) {
        this.menu = menu;
        this.menusSet++;
      }
      destroy() {}
    },
    protocol: { registerSchemesAsPrivileged: (schemes: any[]) => (state.schemes = schemes), handle() {} },
    screen: { getAllDisplays: () => [{ workArea: { x: 0, y: 0, width: 1512, height: 944 } }] },
    session: { defaultSession: { setPermissionRequestHandler() {}, setPermissionCheckHandler() {} } },
    shell: { openExternal: async (url: string) => state.done.push(['openExternal', url]) },
    systemPreferences: {},
    utilityProcess: { fork: forkChild },
  };
  return { electron, app, windows, state, listeners, posted, powerMonitor, nativeTheme };
});

vi.mock('electron', () => fake.electron);
vi.mock('../electron/shellenv', () => ({
  loginShellEnv: () => {
    fake.state.shellReads++;
    return fake.state.shellEnv();
  },
  fallbackEnv: () => ({}),
}));
vi.mock('../electron/glass', async (original) => ({
  ...(await original<typeof import('../electron/glass')>()),
  loadGlass: () => fake.state.glass,
}));
vi.mock('node:fs', async (original) => {
  const fs = await original<typeof import('node:fs')>();
  const realpathSync = Object.assign((p: string) => (p.endsWith('/electron/web') ? p : fs.realpathSync(p)), {
    native: fs.realpathSync.native,
  });
  return { ...fs, realpathSync };
});

const settle = () => new Promise((r) => setTimeout(r, 30));
/* A message from a window's page, as the preload sends it. */
const fromPage = (win: any, channel: string, ...args: unknown[]) =>
  fake.listeners.get(channel)?.(
    { sender: win.webContents, senderFrame: { parent: null, url: win.webContents.url } },
    ...args,
  );

/* Each test imports main.ts afresh, so the signal handlers the last one added are taken off again. */
const SIGNALS = ['SIGINT', 'SIGTERM'] as const;
const before = new Map(SIGNALS.map((signal) => [signal, process.listeners(signal)]));
afterEach(() => {
  for (const signal of SIGNALS)
    for (const listener of process.listeners(signal))
      if (!before.get(signal)?.includes(listener)) process.off(signal, listener);
});

beforeEach(() => {
  vi.resetModules();
  fake.app.removeAllListeners();
  fake.powerMonitor.removeAllListeners();
  fake.listeners.clear();
  fake.windows.length = 0;
  fake.posted.length = 0;
  Object.assign(fake.state, {
    focused: undefined,
    discard: [],
    asked: [],
    quit: 0,
    quitAsked: 0,
    questions: [],
    exited: false,
    killed: [],
    engineHangs: false,
    engineExit: undefined,
    inNativeQuit: false,
    signalsLost: [],
    wakeLocks: [],
    wakeReleased: [],
    tray: undefined,
    shortcuts: new Map(),
    heldElsewhere: [],
    unregisteredAll: false,
    stole: 0,
    popped: [],
    poppedAt: [],
    done: [],
    dockMenus: [],
    onlyCopy: true,
    ready: undefined,
    shellReads: 0,
    shellEnv: async () => ({ env: {}, source: 'shell' }),
    engineEnvs: [],
    errorBoxes: [],
    glass: undefined,
    schemes: [],
  });
  Object.assign(fake.nativeTheme, { themeSource: 'system', shouldUseDarkColors: false });
  for (const file of ['windows.json', 'theme.json', 'engine.log', 'recent.json'])
    rmSync(join(process.env.HOME as string, file), { force: true });
});

/* The app launched, with its Home window. */
async function launchApp() {
  await import('../electron/main');
  await settle();
  const home = fake.windows[0];
  fromPage(home, IPC.state, { canStop: false, approvalWaiting: false });
  return home;
}

/* A document window on a new file, edited as its page says when it holds its unload. */
function editedDocument(name: string) {
  const md = join(mkdtempSync(join(tmpdir(), 'q-')), name);
  writeFileSync(md, '# hi\n');
  fake.app.emit('open-file', { preventDefault() {} }, md);
  const doc = fake.windows.at(-1);
  doc.dirty = true;
  fromPage(doc, IPC.documentEdited, true);
  return doc;
}

const startTurn = () =>
  fake.state.engine.emit('message', {
    type: 'attention',
    sessionId: 's1',
    cwd: '/work',
    controller: { kind: 'turn.started', turnId: 't' },
  });

async function quit() {
  fake.app.quit();
  await settle();
}

/* The app's terminals with shells that have not said they exited until `gone`; `asked` is how each wait was asked for. */
async function heldShells() {
  const { TerminalManager } = await import('../electron/terminal');
  const asked: unknown[] = [];
  let gone = () => {};
  const exits = new Promise<void>((resolve) => {
    gone = resolve;
  });
  const spy = vi.spyOn(TerminalManager.prototype, 'endAll').mockImplementation((o) => {
    asked.push(o);
    return exits;
  });
  return { asked, gone, restore: () => spy.mockRestore() };
}

const shutdowns = () => fake.posted.filter((type) => type === 'shutdown').length;

/* Whether a window can still get a port to the engine. */
function canConnect(win: any): boolean {
  win.webContents.sent.length = 0;
  fromPage(win, IPC.requestPort);
  return win.webContents.sent.some((s: unknown[]) => s[0] === IPC.port);
}

describe('closing a window or a pane whose terminal runs a command', () => {
  /* The app with a terminal in its Home window whose busy state the test sets. */
  async function withTerminal() {
    const { TerminalManager } = await import('../electron/terminal');
    const busy = { now: true };
    const ended: number[] = [];
    const closeWindow = TerminalManager.prototype.closeWindow;
    vi.spyOn(TerminalManager.prototype, 'hasBusyTerminal').mockImplementation(() => busy.now);
    vi.spyOn(TerminalManager.prototype, 'isBusy').mockImplementation(() => busy.now);
    vi.spyOn(TerminalManager.prototype, 'closeWindow').mockImplementation(function (this: any, id: number) {
      ended.push(id);
      busy.now = false;
      closeWindow.call(this, id);
    });
    const home = await launchApp();
    return { home, busy, ended };
  }
  afterEach(() => vi.restoreAllMocks());

  it('keeps the window and the command after Cancel, and closes once told to', async () => {
    const { home, ended } = await withTerminal();
    fake.state.quit = 1;
    home.close();
    // Pressing it again while the question is up asks nothing more.
    home.close();
    await settle();
    expect(fake.state.questions).toEqual([closeQuestion('window')]);
    expect(fake.windows).toEqual([home]);
    expect(ended).toEqual([]);
    fake.state.quit = 0;
    home.close();
    await settle();
    expect(fake.state.questions).toHaveLength(2);
    expect(fake.windows).toEqual([]);
    expect(ended).toContain(home.webContents.id);
  });

  it('closes a window with nothing running without a question', async () => {
    const { home, busy } = await withTerminal();
    busy.now = false;
    home.close();
    expect(fake.windows).toEqual([]);
    expect(fake.state.questions).toEqual([]);
  });

  it("asks for Quit once, not again for each window's terminal", async () => {
    await withTerminal();
    await quit();
    expect(fake.state.questions).toEqual(['A command is still running in a terminal. Quit anyway? Quitting ends it.']);
    expect(fake.state.exited).toBe(true);
  });

  /* View ▸ Reload with this window in front. */
  const pressReload = (win: any) => {
    fake.state.focused = win;
    const view = fake.state.menu.find((m: any) => m.label === 'View');
    view.submenu.find((item: any) => item.label === 'Reload').click();
  };

  it('asks before View ▸ Reload, which would end every shell in the window', async () => {
    const { home, ended } = await withTerminal();
    fake.state.quit = 1;
    pressReload(home);
    // Neither pressing it again nor closing the window asks a second question over the first.
    pressReload(home);
    home.close();
    await settle();
    expect(fake.state.questions).toEqual([closeQuestion('reload')]);
    expect([home.webContents.reloads, ended, fake.windows]).toEqual([0, [], [home]]);
    fake.state.quit = 0;
    pressReload(home);
    await settle();
    expect(fake.state.questions).toHaveLength(2);
    expect(home.webContents.reloads).toBe(1);
  });

  it('reloads at once when no command runs in the window', async () => {
    const { home, busy } = await withTerminal();
    busy.now = false;
    pressReload(home);
    expect(home.webContents.reloads).toBe(1);
    expect(fake.state.questions).toEqual([]);
  });

  it('tells a page what runs in its terminal, for the question about deleting the conversation', async () => {
    const { home } = await withTerminal();
    const { TerminalManager } = await import('../electron/terminal');
    const commands = vi.spyOn(TerminalManager.prototype, 'commands').mockReturnValue(['npm run dev']);
    expect(await fromPage(home, IPC.terminalCommands, 't1')).toEqual(['npm run dev']);
    expect(commands).toHaveBeenCalledWith(home.webContents.id, 't1');
    expect(await fromPage(home, IPC.terminalCommands, 'nonsense')).toEqual([]);
  });

  it('answers a page whether its terminal may close: at once when idle, else as the owner says', async () => {
    const { home, busy } = await withTerminal();
    fake.state.quit = 1;
    expect(await fromPage(home, IPC.terminalMayClose, 't1')).toBe(false);
    fake.state.quit = 0;
    expect(await fromPage(home, IPC.terminalMayClose, 't1')).toBe(true);
    expect(fake.state.questions).toEqual([closeQuestion('pane'), closeQuestion('pane')]);
    // Reload while a pane's question is up asks nothing more, and neither does a pane while Reload's is.
    fake.state.quit = 1;
    const answer = fromPage(home, IPC.terminalMayClose, 't1');
    pressReload(home);
    expect(await answer).toBe(false);
    pressReload(home);
    expect(await fromPage(home, IPC.terminalMayClose, 't1')).toBe(false);
    expect(fake.state.questions.splice(2)).toEqual([closeQuestion('pane'), closeQuestion('reload')]);
    busy.now = false;
    expect(await fromPage(home, IPC.terminalMayClose, 't1')).toBe(true);
    expect(fake.state.questions).toHaveLength(2);
  });
});

describe('Quit with unsaved changes in a document window', () => {
  it('names the document on one line, in the order its name is written', async () => {
    await launchApp();
    editedDocument('a\u202Efdp\n.md');
    await quit();
    expect(fake.state.asked).toEqual(['Discard your changes to a\\u202efdp\\n.md?']);
  });

  it('leaves the engine and window saving as they were after Cancel', async () => {
    const home = await launchApp();
    const doc = editedDocument('notes.md');
    await quit();
    expect(fake.state.asked).toEqual(['Discard your changes to notes.md?']);
    expect(fake.windows).toEqual([home, doc]);
    expect(shutdowns()).toBe(0);
    expect(canConnect(home)).toBe(true);
    home.emit('moved');
    await new Promise((r) => setTimeout(r, 600));
    await vi.waitFor(() => expect(existsSync(join(process.env.HOME as string, 'windows.json'))).toBe(true), 4000);
  });

  it('asks again at the next Quit, and Discard Changes saves every conversation and quits', async () => {
    await launchApp();
    editedDocument('notes.md');
    await quit();
    fake.state.discard = [0];
    await quit();
    expect(fake.state.asked).toHaveLength(2);
    expect(shutdowns()).toBe(1);
    expect(fake.state.exited).toBe(true);
  });

  it('keeps every document when a later one is cancelled, and closing the first asks again', async () => {
    await launchApp();
    const first = editedDocument('one.md');
    editedDocument('two.md');
    fake.state.discard = [0, 1];
    await quit();
    expect(shutdowns()).toBe(0);
    expect(first.close()).toBe(false);
    expect(fake.state.asked).toEqual([
      'Discard your changes to one.md?',
      'Discard your changes to two.md?',
      'Discard your changes to one.md?',
    ]);
  });

  it('asks nothing about a document saved since it was edited', async () => {
    await launchApp();
    const doc = editedDocument('notes.md');
    doc.dirty = false;
    fromPage(doc, IPC.documentEdited, false);
    await quit();
    expect(fake.state.asked).toEqual([]);
    expect(fake.state.exited).toBe(true);
  });

  it('asks about a running turn first, and Cancel on either question leaves the engine running', async () => {
    await launchApp();
    editedDocument('notes.md');
    startTurn();
    fake.state.quit = 1;
    await quit();
    expect(fake.state.asked).toEqual([]);
    expect(shutdowns()).toBe(0);

    fake.state.quit = 0;
    await quit();
    expect(fake.state.asked).toHaveLength(1);
    expect(shutdowns()).toBe(0);

    fake.state.discard = [0];
    await quit();
    expect(fake.state.quitAsked).toBe(3);
    expect(shutdowns()).toBe(1);
    expect(fake.state.exited).toBe(true);
  });

  it('still asks about a running turn after a signal quit was cancelled at the document', async () => {
    await launchApp();
    editedDocument('notes.md');
    startTurn();
    process.emit('SIGTERM');
    await settle();
    expect(shutdowns()).toBe(0);
    await quit();
    expect(fake.state.quitAsked).toBe(1);
  });
});

/* A Quit from the Dock or a signal Electron took: promises settle before Electron is out of before-quit. */
async function quitNatively() {
  let prevented = false;
  fake.app.emit('before-quit', { preventDefault: () => (prevented = true) });
  fake.state.inNativeQuit = true;
  for (let i = 0; i < 20; i++) await Promise.resolve();
  fake.state.inNativeQuit = false;
  if (!prevented) fake.state.exited = true;
  await settle();
}

describe('SIGINT and SIGTERM', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('are listened to only once Electron is up, or its own handler replaces the app', async () => {
    const [int, term] = SIGNALS.map((signal) => process.listenerCount(signal));
    await launchApp();
    expect(fake.state.signalsLost).toEqual([int, term]);
    expect(SIGNALS.map((signal) => process.listenerCount(signal))).toEqual([int + 1, term + 1]);
  });

  it.each(SIGNALS)('%s mid-turn saves every conversation and exits, with no question', async (signal) => {
    await launchApp();
    startTurn();
    process.emit(signal);
    await settle();
    expect(fake.state.quitAsked).toBe(0);
    expect(shutdowns()).toBe(1);
    expect(fake.state.exited).toBe(true);
  });

  it('count as one when they come together, as Ctrl-C on npm run desktop sends two', async () => {
    fake.state.engineHangs = true;
    await launchApp();
    process.emit('SIGINT');
    process.emit('SIGINT');
    expect(shutdowns()).toBe(1);
    expect(fake.state.killed).toEqual([]);
  });

  it('ask about an unsaved document once, however long the answer takes', async () => {
    await launchApp();
    editedDocument('notes.md');
    vi.useFakeTimers({ toFake: ['Date'] });
    const ask = vi.spyOn(fake.electron.dialog, 'showMessageBoxSync').mockImplementation((_win, o) => {
      fake.state.asked.push(o.message);
      vi.setSystemTime(Date.now() + 60_000);
      return 1;
    });
    process.emit('SIGINT');
    process.emit('SIGINT');
    ask.mockRestore();
    expect(fake.state.asked).toHaveLength(1);
    expect(shutdowns()).toBe(0);
  });

  it('end the engine and then the app the second time, when the engine is slow to save', async () => {
    fake.state.engineHangs = true;
    await launchApp();
    const shells = await heldShells();
    vi.useFakeTimers({ toFake: ['Date'] });
    process.emit('SIGINT');
    vi.setSystemTime(Date.now() + 1_500);
    process.emit('SIGINT');
    await settle();
    // The engine first: its exit handlers stop the MCP servers and background commands, and the app's end kills it.
    expect(fake.posted.at(-1)).toBe('exit');
    expect(fake.state.killed).toEqual([]);
    fake.state.engineExit?.();
    await settle();
    // Then the shells, killed at once: one that says it exited while the app goes would crash it.
    expect(shells.asked).toEqual([undefined, { hangUpMs: 0 }]);
    expect(fake.state.killed).toEqual([]);
    shells.gone();
    await settle();
    expect(fake.state.killed).toEqual([1]);
    shells.restore();
  });

  it('wait for a Quit already under way, the first time', async () => {
    fake.state.engineHangs = true;
    await launchApp();
    fake.app.quit();
    process.emit('SIGTERM');
    expect(shutdowns()).toBe(1);
    expect(fake.state.killed).toEqual([]);
  });
});

describe('Quit with a terminal open', () => {
  it('exits only once the shells it ended have said they exited, or one that does while the app goes crashes it', async () => {
    await launchApp();
    const shells = await heldShells();
    await quit();
    expect(shutdowns()).toBe(1);
    expect(shells.asked).toEqual([undefined]);
    expect(fake.state.exited).toBe(false);
    shells.gone();
    await settle();
    expect(fake.state.exited).toBe(true);
    shells.restore();
  });
});

describe('Quit with no engine running', () => {
  it('exits, though there is nothing to wait for while Electron is still in before-quit', async () => {
    await launchApp();
    fake.state.engine.emit('exit', 1);
    await quitNatively();
    expect(fake.state.exited).toBe(true);
  });
});

const endTurn = () =>
  fake.state.engine.emit('message', {
    type: 'attention',
    sessionId: 's1',
    cwd: '/work',
    controller: { kind: 'turn.ended', turnId: 't', outcome: 'done' },
  });

describe('Sleep, wake and the menu-bar icon', () => {
  it('quits without the question at a macOS logout or shut down, and asks macOS to wait for it', async () => {
    await launchApp();
    startTurn();
    const preventDefault = vi.fn();
    fake.powerMonitor.emit('shutdown', { preventDefault });
    await settle();
    expect(preventDefault).toHaveBeenCalled();
    expect(fake.state.quitAsked).toBe(0);
    expect(shutdowns()).toBe(1);
    expect(fake.state.exited).toBe(true);
  });

  it('holds the Mac awake while a turn runs and lets go when it ends', async () => {
    await launchApp();
    startTurn();
    expect(fake.state.wakeLocks).toEqual(['prevent-app-suspension']);
    endTurn();
    expect(fake.state.wakeReleased).toEqual([1]);
  });

  it('tells the engine when the Mac wakes', async () => {
    await launchApp();
    fake.posted.length = 0;
    fake.powerMonitor.emit('resume');
    expect(fake.posted).toEqual(['resumed']);
  });

  it('puts the waiting count beside the menu-bar icon and the counts in its menu', async () => {
    await launchApp();
    startTurn();
    fake.state.engine.emit('message', {
      type: 'attention',
      sessionId: 's1',
      cwd: '/work',
      controller: { kind: 'approval.requested', decisionId: 'd1' },
    });
    expect(fake.state.tray.title).toBe('1');
    expect(fake.state.tray.menu[0].label).toBe('1 running · 1 waiting');
  });
});

/* The commands a window has been sent by the menus or a shortcut. */
const commandsTo = (win: any) =>
  win.webContents.sent.filter((s: unknown[]) => s[0] === IPC.command).map((s: any) => s[1]);

describe('The menu-bar icon’s menu', () => {
  const ID = '0f8fad5b-d9cb-469f-a165-70867728950e';
  const lists = (o: { waiting?: unknown[]; running?: unknown[]; unseen?: unknown[] }) =>
    fake.state.engine.emit('message', { type: 'conversations', waiting: [], running: [], unseen: [], ...o });
  const row = { sessionId: ID, title: 'Fix the login', cwd: '/w/quail' };
  const item = (label: string) => fake.state.tray.menu.find((i: any) => i.label === label);

  it('opens a listed conversation in front: the window that shows it, or a new one on it', async () => {
    await launchApp();
    lists({ unseen: [row] });
    item('Fix the login · quail').click();
    expect(fake.state.stole).toBe(1);
    expect(fake.windows).toHaveLength(2);
    expect(fake.windows[1].webContents.url).toBe(`${APP_ORIGIN}/c/${ID}`);
    fromPage(fake.windows[1], IPC.state, { sessionId: ID, canStop: false, approvalWaiting: false });
    item('Fix the login · quail').click();
    expect(fake.windows).toHaveLength(2);
  });

  it('opens the one it names, also when that has left the lists since the menu was opened', async () => {
    const home = await launchApp();
    lists({ waiting: [row] });
    const clicked = item('Fix the login · quail');
    lists({});
    clicked.click();
    expect(fake.windows).toHaveLength(2);
    expect(fake.windows[1].webContents.url).toBe(`${APP_ORIGIN}/c/${ID}`);
    expect(commandsTo(home)).toEqual([]);
  });

  it('is replaced only when something in it changed, however often the engine speaks', async () => {
    await launchApp();
    startTurn();
    lists({ running: [row] });
    const { tray } = fake.state;
    const set = tray.menusSet;
    startTurn();
    lists({ running: [row] });
    startTurn();
    expect(tray.menusSet).toBe(set);
    // A queued message starts: the turn before it ended, and the engine's lists never said so.
    endTurn();
    startTurn();
    expect(tray.menusSet).toBe(set);
    expect(tray.menu[0].label).toBe('1 running');
    lists({ running: [{ ...row, title: 'Fix the sign-in' }] });
    expect(tray.menusSet).toBe(set + 1);
    expect(item('Fix the sign-in · quail')).toBeDefined();
  });

  it('lists nothing once the engine stopped: no turn runs there, and nothing can be answered', async () => {
    await launchApp();
    lists({ running: [row], unseen: [{ ...row, sessionId: 'b' }] });
    fake.state.engine.emit('exit', 1);
    expect(fake.state.tray.menu.map((i: any) => i.label ?? '-')).toEqual([
      ...['Nothing running', '-', 'Show Quail', 'New Conversation', '-', 'Quit Quail'],
    ]);
  });
});

describe('The Dock icon’s menu', () => {
  const labels = () => fake.state.dockMenus.at(-1)?.map((i: any) => i.label ?? '-');

  it('starts a conversation, or opens one in a folder opened lately, with Quail brought to the front', async () => {
    const folder = mkdtempSync(join(tmpdir(), 'q-'));
    const home = await launchApp();
    expect(labels()).toEqual(['New Conversation']);
    fromPage(home, IPC.opened, { path: folder, mode: 'work' });
    expect(labels()).toEqual(['New Conversation', '-', folder]);
    const [fresh, , recent] = fake.state.dockMenus.at(-1) ?? [];
    fresh.click();
    recent.click();
    expect(fake.state.stole).toBe(2);
    expect(commandsTo(home)).toEqual([{ kind: 'newConversation' }, { kind: 'openFolder', path: folder, mode: 'work' }]);
  });

  it('is replaced only when its folders changed, though the menu bar follows every page', async () => {
    const folder = mkdtempSync(join(tmpdir(), 'q-'));
    const home = await launchApp();
    fromPage(home, IPC.opened, { path: folder, mode: 'code' });
    const set = fake.state.dockMenus.length;
    fromPage(home, IPC.opened, { path: folder, mode: 'code' });
    fake.app.emit('browser-window-blur');
    fake.app.emit('browser-window-focus', {}, home);
    expect(fake.state.dockMenus).toHaveLength(set);
    fromPage(home, IPC.opened, { path: folder, mode: 'chat' });
    expect(fake.state.dockMenus).toHaveLength(set + 1);
  });
});

describe('Pinning a folder', () => {
  const recentFile = () => join(process.env.HOME as string, 'recent.json');

  /* The app with two folders opened, the second one last, and what a page is told of them. */
  async function withFolders() {
    const older = mkdtempSync(join(tmpdir(), 'q-older-'));
    const newer = mkdtempSync(join(tmpdir(), 'q-newer-'));
    const home = await launchApp();
    fromPage(home, IPC.opened, { path: older, mode: 'work' });
    fromPage(home, IPC.opened, { path: newer, mode: 'code' });
    const listed = () => fromPage(home, IPC.recentFolders) as unknown as RecentFolder[];
    const pins = () => listed().map((f) => [f.path, typeof f.pinnedAt]);
    return { home, older, newer, pins };
  }

  it('is saved in the recent list, whose order it leaves alone, until it is unpinned', async () => {
    const { home, older, newer, pins } = await withFolders();
    fromPage(home, IPC.pinFolder, older, true);
    expect(pins()).toEqual([
      [newer, 'undefined'],
      [older, 'number'],
    ]);
    fromPage(home, IPC.opened, { path: older, mode: 'code' });
    expect(pins()[0]).toEqual([older, 'number']);
    fromPage(home, IPC.pinFolder, older, false);
    expect(pins()).toEqual([
      [older, 'undefined'],
      [newer, 'undefined'],
    ]);
  });

  it('writes nothing for a folder the list does not hold, or for what is no path and choice', async () => {
    const { home, older } = await withFolders();
    // Another spacing than the app writes, so a write that changed no folder would show too.
    const untouched = `${readFileSync(recentFile(), 'utf8')}\n\n`;
    writeFileSync(recentFile(), untouched);
    const asks = [
      [tmpdir(), true],
      [`${older}/`, true],
      [older],
      [older, 'yes'],
      [older, 1],
      [[older], true],
      [],
      [{}, {}],
    ];
    for (const ask of asks) fromPage(home, IPC.pinFolder, ...ask);
    expect(readFileSync(recentFile(), 'utf8')).toBe(untouched);
  });

  it('and its egg are saved side by side, and only an egg or none is taken', async () => {
    const { home, older } = await withFolders();
    const egg = { shell: 'sky', marks: 'navy', pattern: 'bands', seed: 7 };
    const eggs = () => (fromPage(home, IPC.recentFolders) as unknown as RecentFolder[]).map((f) => f.egg);
    fromPage(home, IPC.pinFolder, older, true);
    expect(fromPage(home, IPC.setFolderEgg, older, { ...egg, more: 'x' })).toBe(true);
    expect(eggs()).toEqual([undefined, egg]);
    const untouched = `${readFileSync(recentFile(), 'utf8')}\n\n`;
    writeFileSync(recentFile(), untouched);
    const asks = [[older], [older, 'sky'], [older, { ...egg, shell: 'opal' }], [tmpdir(), egg], [[older], egg], []];
    for (const ask of asks) expect(fromPage(home, IPC.setFolderEgg, ...ask)).toBe(false);
    expect(readFileSync(recentFile(), 'utf8')).toBe(untouched);
    const elsewhere = { sender: home.webContents, senderFrame: { parent: null, url: 'https://example.com/' } };
    expect(() => fake.listeners.get(IPC.setFolderEgg)?.(elsewhere, older, null)).toThrow('only its own pages');
    fromPage(home, IPC.setFolderEgg, older, null);
    expect(eggs()).toEqual([undefined, undefined]);
  });

  it('is asked only by a page of the app', async () => {
    const { home, older, pins } = await withFolders();
    const elsewhere = { sender: home.webContents, senderFrame: { parent: null, url: 'https://example.com/' } };
    expect(() => fake.listeners.get(IPC.pinFolder)?.(elsewhere, older, true)).toThrow('only its own pages');
    expect(pins()[1]).toEqual([older, 'undefined']);
  });
});

describe('The global shortcuts', () => {
  it('registers both at launch and lets them go when the app quits', async () => {
    await launchApp();
    expect([...fake.state.shortcuts.keys()]).toEqual(['Control+Option+Space', 'Control+Option+D']);
    await quit();
    expect(fake.state.unregisteredAll).toBe(true);
  });

  it('brings the app forward and sends the front window the command', async () => {
    const home = await launchApp();
    fake.state.shortcuts.get('Control+Option+Space')?.();
    fake.state.shortcuts.get('Control+Option+D')?.();
    expect(fake.state.stole).toBe(2);
    expect(commandsTo(home)).toEqual([{ kind: 'focusComposer' }, { kind: 'toggleDictation' }]);
  });

  it('opens a window on Home when none is open, which hears the command once its page listens', async () => {
    const home = await launchApp();
    home.close();
    fake.state.shortcuts.get('Control+Option+D')?.();
    const opened = fake.windows.at(-1);
    expect(opened).not.toBe(home);
    expect(opened.webContents.url).toBe(`${APP_ORIGIN}/`);
    expect(commandsTo(opened)).toEqual([]);
    fromPage(opened, IPC.state, { canStop: false, approvalWaiting: false });
    expect(commandsTo(opened)).toEqual([{ kind: 'toggleDictation' }]);
  });

  it('skips a shortcut another app holds with a line in engine.log, and keeps the other', async () => {
    fake.state.heldElsewhere = ['Control+Option+Space'];
    await launchApp();
    expect([...fake.state.shortcuts.keys()]).toEqual(['Control+Option+D']);
    await settle();
    const log = readFileSync(join(process.env.HOME as string, 'engine.log'), 'utf8');
    expect(log).toContain('The shortcut Control+Option+Space is taken by another app');
  });
});

describe('The View and Help menus', () => {
  /* What the menu bar has now, by menu and item. */
  const item = (menu: string, label: string) =>
    fake.state.menu.find((m: any) => m.label === menu).submenu.find((i: any) => i.label === label);
  const quiet = { canStop: false, approvalWaiting: false };

  it('follow what the page in front says of its sidebar and of where it can go', async () => {
    const home = await launchApp();
    fake.state.focused = home;
    fromPage(home, IPC.state, { ...quiet, sidebarHidden: false, hasNext: true });
    expect(item('View', 'Hide Sidebar').enabled).toBe(true);
    expect(item('View', 'Back').enabled).toBe(false);
    item('View', 'Next Conversation').click();
    fromPage(home, IPC.state, { ...quiet, sidebarHidden: true, canGoBack: true });
    expect(item('View', 'Hide Sidebar')).toBeUndefined();
    expect(item('View', 'Next Conversation').enabled).toBe(false);
    item('View', 'Show Sidebar').click();
    item('View', 'Back').click();
    const kinds = commandsTo(home).map((c: any) => c.kind);
    expect(kinds).toEqual(['nextConversation', 'toggleSidebar', 'back']);
  });

  it('open the guide and what is new in the browser, on the project’s own pages', async () => {
    await launchApp();
    item('Help', 'Quail Guide').click();
    item('Help', 'What’s New').click();
    expect(fake.state.done.splice(0)).toEqual([
      ['openExternal', 'https://github.com/scotty1257/quail/blob/main/README.md'],
      ['openExternal', 'https://github.com/scotty1257/quail/blob/main/CHANGELOG.md'],
    ]);
  });

  it('list the keys in the window in front, or in a new one when none is open', async () => {
    const home = await launchApp();
    fromPage(home, IPC.state, quiet);
    fake.state.focused = home;
    item('Help', 'Keyboard Shortcuts').click();
    expect(commandsTo(home)).toEqual([{ kind: 'shortcuts' }]);
    fake.state.focused = undefined;
    home.close();
    item('Help', 'Keyboard Shortcuts').click();
    const opened = fake.windows.at(-1);
    expect(opened).not.toBe(home);
    fromPage(opened, IPC.state, quiet);
    expect(commandsTo(opened)).toEqual([{ kind: 'shortcuts', show: true }]);
  });

  it('show the keys from a document’s window, where a list already open in the window behind stays', async () => {
    const home = await launchApp();
    fromPage(home, IPC.state, quiet);
    fake.state.focused = editedDocument('notes.md');
    item('Help', 'Keyboard Shortcuts').click();
    expect(commandsTo(home)).toEqual([{ kind: 'shortcuts', show: true }]);
  });
});

describe('Where windows open', () => {
  const place = (win: any) => [win.options.x, win.options.y];
  const openDocument = (path: string) => {
    writeFileSync(path, '# hi\n');
    fake.app.emit('open-file', { preventDefault() {} }, path);
  };

  it('offsets each new window from the ones already open, and leaves the first to macOS', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'q-'));
    const home = await launchApp();
    expect(place(home)).toEqual([undefined, undefined]);
    openDocument(join(dir, 'one.md'));
    openDocument(join(dir, 'two.md'));
    expect(fake.windows.slice(1).map(place)).toEqual([
      [24, 24],
      [48, 48],
    ]);
  });

  it('puts the windows of the last Quit back where they were', async () => {
    const saved = [
      { path: '/', bounds: { x: 300, y: 120, width: 900, height: 700 } },
      { path: '/settings', bounds: { x: 300, y: 120, width: 900, height: 700 } },
    ];
    writeFileSync(join(process.env.HOME as string, 'windows.json'), JSON.stringify(saved));
    await launchApp();
    expect(fake.windows.map(place)).toEqual([
      [300, 120],
      [300, 120],
    ]);
  });

  it('shows a file opened by its symlink and by its real path in one window', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'q-'));
    await launchApp();
    openDocument(join(dir, 'real.md'));
    symlinkSync(join(dir, 'real.md'), join(dir, 'link.md'));
    const open = fake.windows.length;
    fake.app.emit('open-file', { preventDefault() {} }, join(dir, 'link.md'));
    expect(fake.windows).toHaveLength(open);
  });
});

describe('A right-click', () => {
  const PAGE_FRAME = { parent: null };
  const clicked = (o: object) => ({
    x: 12,
    y: 34,
    frame: PAGE_FRAME,
    linkURL: '',
    selectionText: '',
    misspelledWord: '',
    dictionarySuggestions: [],
    isEditable: false,
    mediaType: 'none',
    hasImageContents: false,
    ...o,
    editFlags: { canCut: true, canCopy: true, canPaste: true, canSelectAll: true },
  });
  /* Right-clicks in a window, chooses the item, and returns what that did. */
  const choose = async (win: any, params: object, label: string) => {
    win.webContents.emit('context-menu', {}, clicked(params));
    await settle();
    fake.state.popped
      .at(-1)
      ?.find((item: any) => item.label === label)
      .click();
    return fake.state.done.splice(0);
  };

  it('opens the menu for what was clicked, in an app window and in a document’s, and carries it out', async () => {
    const home = await launchApp();
    const misspelled = { isEditable: true, misspelledWord: 'wrld', dictionarySuggestions: ['world'] };
    for (const win of [home, editedDocument('notes.md')]) {
      expect(await choose(win, misspelled, 'world')).toEqual([['replaceMisspelling', 'world']]);
      expect(await choose(win, misspelled, 'Add to Dictionary')).toEqual([['addWordToSpellCheckerDictionary', 'wrld']]);
      const link = { linkURL: 'https://example.com/a' };
      expect(await choose(win, link, 'Open Link')).toEqual([['openExternal', 'https://example.com/a']]);
      expect(await choose(win, link, 'Copy Link')).toEqual([['writeText', 'https://example.com/a']]);
      const picture = { mediaType: 'image', hasImageContents: true };
      expect(await choose(win, picture, 'Copy Image')).toEqual([['copyImageAt', 12, 34]]);
    }
  });

  it('opens none with nothing to offer', async () => {
    const home = await launchApp();
    home.webContents.emit('context-menu', {}, clicked({}));
    home.webContents.emit(
      'context-menu',
      {},
      clicked({ frame: { parent: PAGE_FRAME }, linkURL: 'https://evil.example/' }),
    );
    await settle();
    expect(fake.state.popped).toEqual([]);
  });

  it('edits in the window that was clicked, with another in front', async () => {
    const home = await launchApp();
    fake.state.focused = home;
    const behind = editedDocument('notes.md');
    const at = behind.webContents.id;
    const typing = { isEditable: true };
    expect(await choose(behind, typing, 'Cut')).toEqual([['cut', at]]);
    expect(await choose(behind, typing, 'Copy')).toEqual([['copy', at]]);
    expect(await choose(behind, typing, 'Paste')).toEqual([['paste', at]]);
    expect(await choose(behind, typing, 'Select All')).toEqual([['selectAll', at]]);
    if (process.platform === 'darwin')
      expect(await choose(behind, typing, 'Paste and Match Style')).toEqual([['pasteAndMatchStyle', at]]);
  });

  it('has the page that was clicked quote its selection, where that page said it can', async () => {
    const home = await launchApp();
    const said = { sessionId: 'c1', canStop: false, approvalWaiting: false };
    const offered = () => {
      home.webContents.emit('context-menu', {}, clicked({ selectionText: 'kestrel' }));
      return fake.state.popped.at(-1)?.some((item: any) => item.label === 'Quote in Message');
    };
    fromPage(home, IPC.state, said);
    expect(offered()).toBe(false);
    fromPage(home, IPC.state, { ...said, canQuote: true });
    expect(offered()).toBe(true);
    // The words are the page's own selection: none go through the main process.
    await choose(home, { selectionText: 'kestrel' }, 'Quote in Message');
    expect(commandsTo(home)).toEqual([{ kind: 'quote' }]);
    fromPage(home, IPC.state, said);
    expect(offered()).toBe(false);
  });

  it.runIf(process.platform === 'darwin')('speaks in the window in front alone, whose words macOS reads', async () => {
    const home = await launchApp();
    fake.state.focused = home;
    const speaks = (win: any) => {
      win.webContents.emit('context-menu', {}, clicked({ selectionText: 'kestrel' }));
      return fake.state.popped.at(-1)?.some((item: any) => item.role === 'startSpeaking');
    };
    expect(speaks(home)).toBe(true);
    expect(speaks(editedDocument('notes.md'))).toBe(false);
  });

  it('opens at the pointer, and from the keyboard at the words it is about', async () => {
    const home = await launchApp();
    const openedBy = (menuSourceType: string) => {
      home.webContents.emit('context-menu', {}, clicked({ isEditable: true, menuSourceType }));
      return fake.state.poppedAt.at(-1);
    };
    expect(openedBy('mouse')).toEqual({ window: home });
    expect(openedBy('keyboard')).toEqual({ window: home, x: 12, y: 34 });
  });

  it('does nothing for a window that closed while its menu was open', async () => {
    const home = await launchApp();
    home.webContents.emit('context-menu', {}, clicked({ isEditable: true, misspelledWord: 'wrld' }));
    await settle();
    home.webContents.gone = true;
    const learn = fake.state.popped[0].find((item: any) => item.label === 'Add to Dictionary');
    expect(() => learn.click()).not.toThrow();
    expect(fake.state.done).toEqual([]);
  });
});

describe('Open in new window', () => {
  it('opens the conversation in a window of its own, though another window shows it', async () => {
    const home = await launchApp();
    fromPage(home, IPC.state, { sessionId: 'c1', canStop: false, approvalWaiting: false });
    fromPage(home, IPC.openConversation, 'c1');
    expect(fake.windows).toHaveLength(2);
    expect(fake.windows[1].webContents.url).toBe(`${APP_ORIGIN}/c/c1`);
  });

  it('opens nothing for what is no conversation of the app', async () => {
    const home = await launchApp();
    for (const id of [
      '',
      '../settings',
      'a/b',
      'c1?x=1',
      'c1#x',
      '//evil.example',
      'https://evil.example/',
      undefined,
      7,
      {},
      ['c1'],
    ])
      fromPage(home, IPC.openConversation, id);
    expect(fake.windows).toEqual([home]);
  });

  it('is asked only by a page of the app, never by a frame in one or another site', async () => {
    const home = await launchApp();
    const ask = (senderFrame: unknown) =>
      fake.listeners.get(IPC.openConversation)?.({ sender: home.webContents, senderFrame }, 'c1');
    ask({ parent: { parent: null }, url: `${APP_ORIGIN}/mockup-frame` });
    ask({ parent: null, url: 'https://evil.example/' });
    ask(null);
    expect(fake.windows).toEqual([home]);
    ask({ parent: null, url: `${APP_ORIGIN}/` });
    expect(fake.windows).toHaveLength(2);
  });
});

describe('The theme', () => {
  const themeFile = () => join(process.env.HOME as string, 'theme.json');

  it("sets macOS's theme to the page's choice and remembers it", async () => {
    const home = await launchApp();
    fromPage(home, IPC.theme, 'dark');
    expect(fake.nativeTheme.themeSource).toBe('dark');
    expect(JSON.parse(readFileSync(themeFile(), 'utf8'))).toEqual({
      theme: 'dark',
      light: 'fjord',
      dark: 'fjord',
    });
  });

  it('ignores anything but system, light or dark', async () => {
    const home = await launchApp();
    fromPage(home, IPC.theme, 'sepia');
    fromPage(home, IPC.theme, { theme: 'dark' });
    expect(fake.nativeTheme.themeSource).toBe('system');
    expect(existsSync(themeFile())).toBe(false);
  });

  it('applies the remembered choice at launch, before the first window opens', async () => {
    writeFileSync(themeFile(), JSON.stringify({ theme: 'light' }));
    const home = await launchApp();
    expect(fake.nativeTheme.themeSource).toBe('light');
    expect(home.themeAtOpen).toBe('light');
  });

  it('remembers the themes chosen, opens windows in their colours and draws the glass again', async () => {
    fake.nativeTheme.shouldUseDarkColors = true;
    const setGlass = vi.fn((_handle: unknown, _panel: unknown) => true);
    fake.state.glass = { supported: () => true, setGlass };
    const home = await launchApp();
    fromPage(home, IPC.glass, 240);
    expect(setGlass).toHaveBeenLastCalledWith('handle', expect.objectContaining(glassTints()));
    const pair = { light: 'one-light', dark: 'nord' } as const;
    fromPage(home, IPC.theme, 'system', pair);
    expect(setGlass).toHaveBeenLastCalledWith('handle', expect.objectContaining({ width: 240, ...glassTints(pair) }));
    expect(JSON.parse(readFileSync(themeFile(), 'utf8'))).toEqual({ theme: 'system', ...pair });
    setGlass.mockClear();
    fromPage(home, IPC.theme, 'system', { light: 'nord', dark: 'sepia' });
    fromPage(home, IPC.theme, 'system');
    expect(setGlass).not.toHaveBeenCalled();
    editedDocument('dark.md');
    expect(fake.windows.at(-1).options.backgroundColor).toBe('#2e3440');
  });

  it("gives a document window the page's background in the scheme drawn, and leaves app windows clear for the glass", async () => {
    const home = await launchApp();
    expect(home.options.backgroundColor).toBe('#00000000');
    fake.nativeTheme.shouldUseDarkColors = true;
    editedDocument('dark.md');
    expect(fake.windows.at(-1).options.backgroundColor).toBe(THEME_COLOR.dark);
    fake.nativeTheme.shouldUseDarkColors = false;
    editedDocument('light.md');
    expect(fake.windows.at(-1).options.backgroundColor).toBe(THEME_COLOR.light);
  });
});

describe('Starting up', () => {
  it("reads the login shell's environment while Electron comes up, and starts the engine with it", async () => {
    let ready = () => {};
    let answer = (_: unknown) => {};
    fake.state.ready = new Promise((resolve) => {
      ready = resolve;
    });
    fake.state.shellEnv = () =>
      new Promise((resolve) => {
        answer = resolve;
      });
    await import('../electron/main');
    await settle();
    expect(fake.state.shellReads).toBe(1);
    expect(fake.windows).toHaveLength(0);

    ready();
    await settle();
    expect(fake.windows).toHaveLength(1);
    expect(fake.state.engineEnvs).toEqual([]);

    answer({ env: { FROM_SHELL: '1' }, source: 'shell' });
    await settle();
    expect(fake.state.engineEnvs).toEqual([expect.objectContaining({ FROM_SHELL: '1' })]);
    expect(fake.state.shellReads).toBe(1);
  });

  it('reads no environment in a second copy, which only brings the first one forward', async () => {
    fake.state.onlyCopy = false;
    await import('../electron/main');
    await settle();
    expect(fake.state.exited).toBe(true);
    expect(fake.state.shellReads).toBe(0);
  });

  it('says it could not start when the read throws before Electron is ready', async () => {
    let ready = () => {};
    fake.state.ready = new Promise((resolve) => {
      ready = resolve;
    });
    fake.state.shellEnv = async () => Promise.reject(new Error('no shell'));
    // Vitest fails the run on a rejection nobody handles, which this would be while Electron is still coming up.
    await import('../electron/main');
    await settle();
    ready();
    await settle();
    expect(fake.state.errorBoxes).toEqual(['Quail could not start']);
    expect(fake.state.engineEnvs).toEqual([]);
  });

  it("notes in engine.log that the shell's environment could not be read, and starts the engine", async () => {
    fake.state.shellEnv = async () => ({ env: {}, source: 'fallback' });
    await launchApp();
    expect(fake.state.engineEnvs).toHaveLength(1);
    const log = readFileSync(join(process.env.HOME as string, 'engine.log'), 'utf8');
    expect(log).toContain("The login shell's environment could not be read");
  });

  it("keeps the page's compiled script between launches", async () => {
    await launchApp();
    expect(fake.state.schemes).toEqual([
      { scheme: 'quail', privileges: { standard: true, secure: true, codeCache: true } },
    ]);
  });
});
