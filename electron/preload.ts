import { contextBridge, type IpcRendererEvent, ipcRenderer, webUtils } from 'electron';
import {
  type Captured,
  type CaptureList,
  type DesktopBridge,
  type DesktopCommand,
  type DocumentRead,
  type DocumentSaved,
  HIDDEN_TITLE_BAR_ARG,
  type ImageFile,
  type KeySaved,
  type KeyStatus,
  LIQUID_GLASS_ARG,
  PORT_CLOSED_MESSAGE,
  PORT_MESSAGE,
  type RecentFolder,
  TERMINAL_PORT_MESSAGE,
  type TerminalOpened,
} from '../web/src/desktop';
import { IPC } from './ipc';

/**
 * The preload script of every app window. It runs sandboxed and context-isolated, and puts only DesktopBridge on the
 * page (`window.quailDesktop`): never ipcRenderer itself, so the page can reach no channel but these. The main
 * process checks every request's sender and shape again; this side only passes them along.
 */

/**
 * Where a dropped file is; '' for one a script made, and for anything that is no File, which getPathForFile throws at.
 * A path the page wrote itself is a string, so it is never one of these.
 */
function pathOf(file: unknown): string {
  try {
    return webUtils.getPathForFile(file as File);
  } catch {
    return '';
  }
}

const bridge: DesktopBridge = {
  requestPort: () => ipcRenderer.send(IPC.requestPort),
  chooseFolder: () => ipcRenderer.invoke(IPC.chooseFolder) as Promise<string | undefined>,
  recentFolders: () => ipcRenderer.invoke(IPC.recentFolders) as Promise<RecentFolder[]>,
  forgetFolder: async (path) => {
    await ipcRenderer.invoke(IPC.forgetFolder, path);
  },
  pinFolder: async (path, pinned) => {
    await ipcRenderer.invoke(IPC.pinFolder, path, pinned);
  },
  setFolderEgg: (path, egg) => ipcRenderer.invoke(IPC.setFolderEgg, path, egg),
  opened: (folder) => ipcRenderer.send(IPC.opened, folder),
  state: (s) => ipcRenderer.send(IPC.state, s),
  reveal: (path) => ipcRenderer.send(IPC.reveal, path),
  openConversation: (sessionId) => ipcRenderer.send(IPC.openConversation, sessionId),
  openSettingsFile: () => ipcRenderer.send(IPC.openSettingsFile),
  engineInfo: () => ipcRenderer.invoke(IPC.engineInfo) as ReturnType<DesktopBridge['engineInfo']>,
  startEngine: async () => {
    await ipcRenderer.invoke(IPC.startEngine);
  },
  readDocument: (path) => ipcRenderer.invoke(IPC.readDocument, path) as Promise<DocumentRead>,
  saveDocument: (o) => ipcRenderer.invoke(IPC.saveDocument, o) as Promise<DocumentSaved>,
  documentEdited: (edited) => ipcRenderer.send(IPC.documentEdited, edited === true),
  onCommand: (fn) => {
    const listener = (_event: IpcRendererEvent, command: DesktopCommand) => fn(command);
    ipcRenderer.on(IPC.command, listener);
    return () => {
      ipcRenderer.removeListener(IPC.command, listener);
    };
  },
  terminal: {
    open: (o) => ipcRenderer.invoke(IPC.terminalOpen, o) as Promise<TerminalOpened>,
    resize: (id, cols, rows) => ipcRenderer.send(IPC.terminalResize, id, cols, rows),
    close: (id) => ipcRenderer.send(IPC.terminalClose, id),
    mayClose: async (id) => (await ipcRenderer.invoke(IPC.terminalMayClose, id)) === true,
    commands: (id) => ipcRenderer.invoke(IPC.terminalCommands, id) as Promise<string[]>,
  },
  // A sandboxed preload still has the process's arguments, where the main process put this window's (titleBarFor).
  titleBarHidden: process.argv.includes(HIDDEN_TITLE_BAR_ARG),
  liquidGlass: process.argv.includes(LIQUID_GLASS_ARG),
  glass: (width) => ipcRenderer.send(IPC.glass, width),
  theme: (choice, pair) => ipcRenderer.send(IPC.theme, choice, pair),
  onAssistive: (fn) => {
    const listener = (_event: IpcRendererEvent, isOn: unknown) => fn(isOn);
    ipcRenderer.on(IPC.assistive, listener);
    ipcRenderer.send(IPC.assistive);
    return () => {
      ipcRenderer.removeListener(IPC.assistive, listener);
    };
  },
  keys: () => ipcRenderer.invoke(IPC.keys) as Promise<KeyStatus[]>,
  setKey: (name, value) => ipcRenderer.invoke(IPC.setKey, name, value) as Promise<KeySaved>,
  removeKey: (name) => ipcRenderer.invoke(IPC.removeKey, name) as Promise<KeySaved>,
  clipboardImages: () => ipcRenderer.invoke(IPC.clipboardImages) as Promise<ImageFile[]>,
  droppedPaths: (files, folder) => {
    const paths = Array.isArray(files) ? files.map(pathOf) : [];
    return ipcRenderer.invoke(IPC.droppedPaths, paths, folder) as ReturnType<Required<DesktopBridge>['droppedPaths']>;
  },
  captureSources: () => ipcRenderer.invoke(IPC.captureSources) as Promise<CaptureList>,
  capture: (id) => ipcRenderer.invoke(IPC.capture, id) as Promise<Captured>,
};

contextBridge.exposeInMainWorld('quailDesktop', bridge);

// A port can't cross contextBridge, so it reaches the page as a window message, addressed to the page's own origin.
ipcRenderer.on(IPC.port, (event) => window.postMessage(PORT_MESSAGE, location.origin, event.ports));
ipcRenderer.on(IPC.portClosed, () => window.postMessage(PORT_CLOSED_MESSAGE, location.origin));
// A terminal's port arrives the same way, tagged with the terminal's id so the pane can tell its own from another's.
ipcRenderer.on(IPC.terminalPort, (event, value: { id?: unknown } | undefined) => {
  const id = value?.id;
  if (typeof id === 'string') window.postMessage({ type: TERMINAL_PORT_MESSAGE, id }, location.origin, event.ports);
});
