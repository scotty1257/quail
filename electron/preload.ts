import { contextBridge, type IpcRendererEvent, ipcRenderer } from 'electron';
import {
  type DesktopBridge,
  type DesktopCommand,
  type DocumentRead,
  type DocumentSaved,
  PORT_CLOSED_MESSAGE,
  PORT_MESSAGE,
  type RecentFolder,
} from '../web/src/desktop';
import { IPC } from './ipc';

/**
 * The preload script of every app window. It runs sandboxed and context-isolated, and puts only DesktopBridge on the
 * page (`window.quailDesktop`): never ipcRenderer itself, so the page can reach no channel but these. The main
 * process checks every request's sender and shape again; this side only passes them along.
 */

const bridge: DesktopBridge = {
  requestPort: () => ipcRenderer.send(IPC.requestPort),
  chooseFolder: () => ipcRenderer.invoke(IPC.chooseFolder) as Promise<string | undefined>,
  recentFolders: () => ipcRenderer.invoke(IPC.recentFolders) as Promise<RecentFolder[]>,
  forgetFolder: async (path) => {
    await ipcRenderer.invoke(IPC.forgetFolder, path);
  },
  opened: (folder) => ipcRenderer.send(IPC.opened, folder),
  state: (s) => ipcRenderer.send(IPC.state, s),
  reveal: (path) => ipcRenderer.send(IPC.reveal, path),
  openSettingsFile: () => ipcRenderer.send(IPC.openSettingsFile),
  engineInfo: () => ipcRenderer.invoke(IPC.engineInfo) as ReturnType<DesktopBridge['engineInfo']>,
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
};

contextBridge.exposeInMainWorld('quailDesktop', bridge);

// A port can't cross contextBridge, so it reaches the page as a window message, addressed to the page's own origin.
ipcRenderer.on(IPC.port, (event) => window.postMessage(PORT_MESSAGE, location.origin, event.ports));
ipcRenderer.on(IPC.portClosed, () => window.postMessage(PORT_CLOSED_MESSAGE, location.origin));
