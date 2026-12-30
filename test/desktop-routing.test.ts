// biome-ignore-all lint/suspicious/noExplicitAny: a fake of Electron and a page script, typed loosely like test/desktop-quit.test.ts
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { LOOK_MS } from '../electron/assistive';
import { IPC } from '../electron/ipc';

/* A fake of Electron just big enough to run electron/main.ts: windows, IPC, the menu, Quit and the engine process. */
const fake = await vi.hoisted(async () => {
  const { EventEmitter } = await import('node:events');
  const posted: string[] = [];
  const windows: any[] = [];
  const state = {
    focused: undefined as any,
    dialogChoice: 1,
    template: [] as any[],
    nextId: 1,
    /* What brought the app or a window of it forward, and what was opened outside it. */
    forward: [] as unknown[],
    outside: [] as string[],
    /* Chromium's accessibility mode, as Electron lists it. */
    features: [] as string[],
  };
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
    /* What the page asks to open: a link outside it, and what was dropped on it. */
    open: (o: { url: string; disposition?: string }) => unknown = () => {};
    setWindowOpenHandler(open: (o: { url: string; disposition?: string }) => unknown) {
      this.open = open;
    }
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
    focus() {
      state.forward.push(this.webContents.id);
    }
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
    getAccessibilitySupportFeatures: () => state.features,
    setBadgeCount() {},
    focus: (o?: { steal?: boolean }) => state.forward.push(o?.steal ? 'the app, over another' : 'the app'),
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
    shell: { openExternal: async (url: string) => state.outside.push(url) },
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

  /* Chromium opens what is dropped on a page as a new tab would, so the window's own page is never asked to leave. */
  const drop = (win: any, path: string) =>
    win.webContents.open({ url: `file://${path}`, disposition: 'foreground-tab' });

  it('starts a conversation there; a dropped file goes nowhere, and neither opens a window', async () => {
    const home = await launchApp();
    const { length } = fake.windows;
    home.webContents.sent.length = 0;
    const folder = newFolder();
    const file = join(folder, 'x', 'a.txt');
    writeFileSync(file, 'hi');
    expect(drop(home, file)).toEqual({ action: 'deny' });
    expect(commandsTo(home)).toEqual([]);
    expect(drop(home, folder)).toEqual({ action: 'deny' });
    expect(commandsTo(home)).toEqual(['openFolder']);
    expect(fake.windows).toHaveLength(length);
    expect(fake.state.outside).toEqual([]);
  });

  it('starts one there too when the drop comes as a navigation of the page', async () => {
    const home = await launchApp();
    home.webContents.sent.length = 0;
    let prevented = false;
    const event = { url: `file://${newFolder()}`, preventDefault: () => (prevented = true) };
    home.webContents.emit('will-navigate', event);
    expect(prevented).toBe(true);
    expect(commandsTo(home)).toEqual(['openFolder']);
  });

  it('opens in an app window when it is dropped on a document window', async () => {
    const home = await launchApp();
    const doc = focusedDocument();
    home.webContents.sent.length = 0;
    drop(doc, newFolder());
    expect(commandsTo(doc)).toEqual([]);
    expect(commandsTo(home)).toEqual(['openFolder']);
  });

  it('leaves a link to the web to the browser', async () => {
    const home = await launchApp();
    home.webContents.sent.length = 0;
    expect(home.webContents.open({ url: 'https://example.com/' })).toEqual({ action: 'deny' });
    expect(fake.state.outside).toEqual(['https://example.com/']);
    expect(commandsTo(home)).toEqual([]);
  });
});

describe('files dropped on a window', () => {
  /* The app with a project in the home folder, and what a page of it hears of dropped files. */
  async function dropping() {
    const win = await launchApp();
    const project = mkdtempSync(join(realpathSync(process.env.HOME as string), 'proj-'));
    const file = join(project, 'notes.md');
    writeFileSync(file, 'hi');
    fake.state.forward.length = 0;
    const ask = (...args: unknown[]) => fromPage(win, IPC.droppedPaths, ...args) as unknown;
    return { win, project, file, ask };
  }

  it('are named from the conversation’s folder or the home folder, and the window comes forward', async () => {
    const { win, project, file, ask } = await dropping();
    expect(ask([file], project)).toEqual(['notes.md']);
    expect(fake.state.forward).toEqual(['the app, over another', win.webContents.id]);
    expect(ask([file, ''], undefined)).toEqual([`~/${basename(project)}/notes.md`, undefined]);
    // A folder that is no text is none, and says nothing of the file.
    for (const folder of [7, null, { toString: () => project }, [project]])
      expect(ask([file], folder)).toEqual([`~/${basename(project)}/notes.md`]);
  });

  it('bring no window forward when none of them is on the disk', async () => {
    const { ask, project } = await dropping();
    expect(ask([''], project)).toEqual([undefined]);
    expect(ask([], project)).toEqual([]);
    expect(fake.state.forward).toEqual([]);
  });

  it('are not looked for when the page asks for anything else', async () => {
    const { ask, project } = await dropping();
    const many = Array.from({ length: 21 }, () => project);
    for (const odd of [undefined, project, ['notes.md'], ['../notes.md'], [{ path: project }], many, [project, 7]])
      expect(ask(odd, project), JSON.stringify(odd)?.slice(0, 40)).toEqual([]);
    expect(fake.state.forward).toEqual([]);
  });

  it('are a page of the app’s to ask about, never a frame’s in one or another site’s', async () => {
    const { win, project, file } = await dropping();
    const ask = (senderFrame: unknown) =>
      fake.listeners.get(IPC.droppedPaths)?.({ sender: win.webContents, senderFrame }, [file], project);
    for (const frame of [
      { parent: { parent: null }, url: 'quail://app/mockup-frame' },
      { parent: null, url: 'https://evil.example/' },
      null,
    ])
      expect(() => ask(frame)).toThrow('Quail answers only its own pages.');
    expect(fake.state.forward).toEqual([]);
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

describe('whether a screen reader is on', () => {
  const COMPLETE = ['nativeAPIs', 'webContents', 'inlineTextBoxes', 'extendedProperties'];
  const told = (win: any) =>
    win.webContents.sent.filter((s: unknown[]) => s[0] === IPC.assistive).map((s: any) => s[1]);
  const lookedAgain = () => new Promise((r) => setTimeout(r, LOOK_MS + 100));

  it('is told to a page that asks, and to every window at Electron’s event', async () => {
    const home = await launchApp();
    const doc = focusedDocument();
    fake.state.features = ['nativeAPIs', 'webContents'];
    fake.app.emit('accessibility-support-changed', {}, false);
    home.webContents.sent.length = 0;
    fromPage(home, IPC.assistive);
    expect(told(home)).toEqual([false]);
    fake.state.features = COMPLETE;
    fake.app.emit('accessibility-support-changed', {}, true);
    expect(told(home)).toEqual([false, true]);
    expect(told(doc).at(-1)).toBe(true);
  });

  it('is told without an event, and to a page that asked while it was off for less than a look', async () => {
    const home = await launchApp();
    fake.state.features = COMPLETE;
    await lookedAgain();
    expect(told(home).at(-1)).toBe(true);
    fake.state.features = [];
    fromPage(home, IPC.assistive);
    expect(told(home).at(-1)).toBe(false);
    fake.state.features = COMPLETE;
    await lookedAgain();
    expect(told(home).at(-1)).toBe(true);
  });

  it('is not told to a frame in a page or to another site', async () => {
    const home = await launchApp();
    home.webContents.sent.length = 0;
    for (const senderFrame of [
      { parent: {}, url: home.webContents.url },
      { parent: null, url: 'https://evil.example/' },
    ])
      fake.listeners.get(IPC.assistive)?.({ sender: home.webContents, senderFrame });
    expect(told(home)).toEqual([]);
  });
});
