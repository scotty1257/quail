/**
 * The IPC channels between the preload script and the main process, in one place so the two can't drift. The page
 * never sees these: it talks to the preload's DesktopBridge and receives its port as a window message.
 */
export const IPC = {
  requestPort: 'quail:request-port',
  port: 'quail:port',
  portClosed: 'quail:port-closed',
  chooseFolder: 'quail:choose-folder',
  recentFolders: 'quail:recent-folders',
  forgetFolder: 'quail:forget-folder',
  opened: 'quail:opened',
  state: 'quail:state',
  reveal: 'quail:reveal',
  openSettingsFile: 'quail:open-settings-file',
  engineInfo: 'quail:engine-info',
  command: 'quail:command',
  readDocument: 'quail:read-document',
  saveDocument: 'quail:save-document',
  documentEdited: 'quail:document-edited',
  terminalOpen: 'quail:terminal-open',
  terminalResize: 'quail:terminal-resize',
  terminalClose: 'quail:terminal-close',
  terminalMayClose: 'quail:terminal-may-close',
  terminalPort: 'quail:terminal-port',
  glass: 'quail:glass',
  theme: 'quail:theme',
  keys: 'quail:keys',
  setKey: 'quail:set-key',
  removeKey: 'quail:remove-key',
  clipboardImages: 'quail:clipboard-images',
  captureSources: 'quail:capture-sources',
  capture: 'quail:capture',
} as const;
