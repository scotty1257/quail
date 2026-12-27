// biome-ignore-all lint/suspicious/noExplicitAny: a fake of Electron and a page script, typed loosely like test/desktop-quit.test.ts
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { IPC } from '../electron/ipc';

/* A fake of Electron just big enough to run electron/main.ts: windows, IPC, the menu, Quit and the engine process. */
const fake = await vi.hoisted(async () => {
  const { EventEmitter } = await import('node:events');
  const posted: string[] = [];
  const windows: any[] = [];
  const state = { focused: undefined as any, dialogChoice: 1, template: [] as any[], nextId: 1 };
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
  }
  class BrowserWindow extends EventEmitter {
    webContents = new Contents();
    dirty = false;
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
    restore() {}
    isDestroyed = () => false;
    isMinimized = () => false;
    isVisible = () => true;
    setRepresentedFilename() {}
    setDocumentEdited() {}
    getNormalBounds = () => ({ x: 0, y: 0, width: 800, height: 600 });
  }
  const app: any = new EventEmitter();
  Object.assign(app, {
    isPackaged: true,
    setName() {},
    setPath() {},
    setAppLogsPath() {},
    getPath: () => process.env.HOME as string,
    requestSingleInstanceLock: () => true,
    whenReady: () => Promise.resolve(),
    addRecentDocument() {},
    setBadgeCount() {},
    focus() {},
    exit() {},
    dock: { bounce() {}, hide() {}, setMenu() {} },
    /* Electron's order: before-quit, then every window is asked to close, and one that refuses ends the Quit. */
    quit() {
      let prevented = false;
      app.emit('before-quit', { preventDefault: () => (prevented = true) });
      if (prevented) return;
      for (const win of [...windows]) if (!win.close()) return;
      app.emit('will-quit');
    },
  });
  const forkChild = () => {
    const child = new EventEmitter() as any;
    child.stderr = undefined;
    child.kill = () => {};
    child.postMessage = (msg: any) => {
      posted.push(msg.type);
      if (msg.type === 'shutdown') queueMicrotask(() => child.emit('message', { type: 'closed' }));
    };
    queueMicrotask(() =>
      child.emit('message', { type: 'ready', version: '0', notify: { on: true, afterSeconds: 20 } }),
    );
    return child;
  };
  const electron = {
    app,
    BrowserWindow,
    dialog: { showMessageBoxSync: () => state.dialogChoice, showErrorBox() {} },
    ipcMain: {
      on: (c: string, fn: any) => listeners.set(c, fn),
      handle: (c: string, fn: any) => listeners.set(c, fn),
    },
    Menu: { setApplicationMenu() {}, buildFromTemplate: (t: any[]) => (state.template = t) },
    MessageChannelMain: class {
      port1 = { close() {} };
      port2 = { close() {} };
    },
    Notification: { isSupported: () => false },
    globalShortcut: { register: () => true, unregisterAll() {} },
    nativeTheme: { themeSource: 'system', shouldUseDarkColors: false },
    protocol: { registerSchemesAsPrivileged() {}, handle() {} },
    screen: { getAllDisplays: () => [] },
    session: { defaultSession: { setPermissionRequestHandler() {}, setPermissionCheckHandler() {} } },
    shell: {},
    systemPreferences: {},
    utilityProcess: { fork: forkChild },
  };
  return { electron, app, windows, state, listeners, posted };
});

vi.mock('electron', () => fake.electron);
vi.mock('../electron/shellenv', () => ({
  loginShellEnv: async () => ({ env: {}, source: 'shell' }),
  fallbackEnv: () => ({}),
}));
vi.mock('node:fs', async (original) => {
  const fs = await original<typeof import('node:fs')>();
  const realpathSync = (p: string) => (p.endsWith('/electron/web') ? p : fs.realpathSync(p));
  return { ...fs, realpathSync };
});

const settle = () => new Promise((r) => setTimeout(r, 30));
/* A message from a window's page, as the preload sends it. */
const fromPage = (win: any, channel: string, ...args: unknown[]) =>
  fake.listeners.get(channel)?.(
    { sender: win.webContents, senderFrame: { parent: null, url: win.webContents.url } },
    ...args,
  );
async function launchApp() {
  await import('../electron/main');
  await settle();
  const home = fake.windows[0];
  fromPage(home, IPC.state, { canStop: false, approvalWaiting: false });
  return home;
}

const commandsTo = (win: any) =>
  win.webContents.sent.filter((s: unknown[]) => s[0] === IPC.command).map((s: any) => s[1].kind);
const menuItem = (label: string) =>
  fake.state.template
    .flatMap((m: any) => (Array.isArray(m.submenu) ? m.submenu : []))
    .find((i: any) => i.label === label);
const newFolder = () => {
  const folder = mkdtempSync(join(tmpdir(), 'proj-'));
  mkdirSync(join(folder, 'x'));
  return folder;
};
/** Opens a Markdown document in its own window, focused, and says its state as DocumentPage does on mount. */
function focusedDocument() {
  const md = join(mkdtempSync(join(tmpdir(), 'q-')), 'notes.md');
  writeFileSync(md, '# hi\n');
  fake.app.emit('open-file', { preventDefault() {} }, md);
  const doc = fake.windows.at(-1);
  fromPage(doc, IPC.state, { canStop: false, approvalWaiting: false });
  fake.state.focused = doc;
  fake.app.emit('browser-window-focus', {}, doc);
  doc.webContents.sent.length = 0;
  return doc;
}

describe('a folder dropped on a window', () => {
  it('is turned into a navigation the app can catch (Electron does not navigate on a drop unless asked)', async () => {
    const home = await launchApp();
    expect(home.options.webPreferences.navigateOnDragDrop).toBe(true);
  });

  it('starts a conversation there; a dropped file goes nowhere', async () => {
    const home = await launchApp();
    home.webContents.sent.length = 0;
    const folder = newFolder();
    const file = join(folder, 'x', 'a.txt');
    writeFileSync(file, 'hi');
    const drop = (path: string) => {
      let prevented = false;
      home.webContents.emit('will-navigate', { url: `file://${path}`, preventDefault: () => (prevented = true) });
      return prevented;
    };
    expect(drop(file)).toBe(true);
    expect(commandsTo(home)).toEqual([]);
    expect(drop(folder)).toBe(true);
    expect(commandsTo(home)).toEqual(['openFolder']);
  });

  it('opens in an app window when it is dropped on a document window', async () => {
    const home = await launchApp();
    const doc = focusedDocument();
    home.webContents.sent.length = 0;
    doc.webContents.emit('will-navigate', { url: `file://${newFolder()}`, preventDefault() {} });
    expect(commandsTo(doc)).toEqual([]);
    expect(commandsTo(home)).toEqual(['openFolder']);
  });
});

describe('menu commands while a Markdown document window is in front', () => {
  it('are carried out in the app window focused last, not sent to the document', async () => {
    const home = await launchApp();
    fake.state.focused = home;
    fake.app.emit('browser-window-focus', {}, home);
    const doc = focusedDocument();
    home.webContents.sent.length = 0;

    menuItem('New Conversation').click();
    menuItem('Settings…').click();
    fake.app.emit('open-file', { preventDefault() {} }, newFolder()); // Dock drop, Open With

    expect(commandsTo(doc)).toEqual([]);
    expect(commandsTo(home)).toEqual(['newConversation', 'settings', 'openFolder']);
  });

  it('still send ⌘S to the document', async () => {
    await launchApp();
    const doc = focusedDocument();
    menuItem('Save').click();
    expect(commandsTo(doc)).toEqual(['save']);
  });

  it('open an app window when only documents are open', async () => {
    const home = await launchApp();
    const doc = focusedDocument();
    home.close();
    const before = fake.windows.length;
    menuItem('New Conversation').click();
    expect(fake.windows.length).toBe(before + 1);
    expect(commandsTo(doc)).toEqual([]);
  });
});
