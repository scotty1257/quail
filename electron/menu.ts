import type { MenuItemConstructorOptions } from 'electron';
import type { DesktopCommand, RecentFolder, WindowState } from '../web/src/desktop';
import { asLabel } from './contextmenu';
import { MAX_RECENT } from './recent';

/**
 * The app's menu bar, as a template built from what the focused window says it shows and the recent folders. Rebuilt
 * whenever either changes, so the Conversation items are enabled only when the page says they apply. It uses
 * Electron's roles where one exists; the Quail menu exists only on macOS, and elsewhere Settings and Quit sit in File.
 */

/** What a menu item asks for: a command for a window's page, or one the main process carries out itself. */
export type MenuCommand =
  | DesktopCommand
  | ('openFolderDialog' | 'openFileDialog' | 'newWindow' | 'settings' | 'reload' | 'guide' | 'whatsNew');

export interface MenuState {
  recent: RecentFolder[];
  /** What the focused window last said it shows; undefined when no window is focused or it hasn't said. */
  focused?: WindowState;
  /** The owner's home folder, written `~` in Open Recent. */
  home?: string;
  /** A run from the checkout rather than a packaged app: only then does View offer the developer tools. */
  development?: boolean;
}

const separator: MenuItemConstructorOptions = { type: 'separator' };

export function menuTemplate(
  s: MenuState,
  platform: NodeJS.Platform,
  send: (c: MenuCommand) => void,
): MenuItemConstructorOptions[] {
  const mac = platform === 'darwin';
  const settings: MenuItemConstructorOptions = {
    label: 'Settings…',
    accelerator: 'CmdOrCtrl+,',
    click: () => send('settings'),
  };
  const appMenu: MenuItemConstructorOptions = {
    label: 'Quail',
    submenu: [
      { role: 'about' },
      separator,
      settings,
      separator,
      { role: 'services' },
      separator,
      { role: 'hide' },
      { role: 'hideOthers' },
      { role: 'unhide' },
      separator,
      { role: 'quit' },
    ],
  };
  const file: MenuItemConstructorOptions = {
    label: 'File',
    submenu: [
      { label: 'New Conversation', accelerator: 'CmdOrCtrl+N', click: () => send({ kind: 'newConversation' }) },
      { label: 'New Window', accelerator: 'CmdOrCtrl+Shift+N', click: () => send('newWindow') },
      separator,
      { label: 'Open Folder…', accelerator: 'CmdOrCtrl+O', click: () => send('openFolderDialog') },
      { label: 'Open File…', accelerator: 'CmdOrCtrl+Alt+O', click: () => send('openFileDialog') },
      { label: 'Open Recent', submenu: openRecent(s.recent, s.home, send) },
      separator,
      ...exportItems(s.focused, send),
      separator,
      { role: 'close' },
      { label: 'Save', accelerator: 'CmdOrCtrl+S', click: () => send({ kind: 'save' }) },
      ...(mac ? [] : [separator, settings, separator, { role: 'quit' } as const]),
    ],
  };
  return [
    ...(mac ? [appMenu] : []),
    file,
    editMenu(mac, send),
    conversationMenu(s.focused, mac, send),
    viewMenu(s.focused, mac, s.development === true, send),
    { role: 'windowMenu', label: 'Window' },
    helpMenu(send),
  ];
}

/**
 * Export as Markdown… and Export as HTML…: the open conversation as a file, by the `/export` the composer would
 * run. Enabled only when the focused window shows a conversation.
 */
function exportItems(focused: WindowState | undefined, send: (c: MenuCommand) => void): MenuItemConstructorOptions[] {
  const enabled = focused?.sessionId !== undefined;
  return [
    { label: 'Export as Markdown…', enabled, click: () => send({ kind: 'export', format: 'markdown' }) },
    { label: 'Export as HTML…', enabled, click: () => send({ kind: 'export', format: 'html' }) },
  ];
}

/**
 * Edit: what Electron's own editMenu role holds, written out because a role takes no items of ours, then Find…, Find
 * Next and Find Previous, which the page's find bar answers (web/src/views/Find.tsx).
 */
function editMenu(mac: boolean, send: (c: MenuCommand) => void): MenuItemConstructorOptions {
  const substitutions: MenuItemConstructorOptions[] = [
    { role: 'showSubstitutions' },
    separator,
    { role: 'toggleSmartQuotes' },
    { role: 'toggleSmartDashes' },
    { role: 'toggleTextReplacement' },
  ];
  return {
    label: 'Edit',
    submenu: [
      { role: 'undo' },
      { role: 'redo' },
      separator,
      { role: 'cut' },
      { role: 'copy' },
      { role: 'paste' },
      ...(mac ? [{ role: 'pasteAndMatchStyle' } as const] : []),
      { role: 'delete' },
      { role: 'selectAll' },
      separator,
      { label: 'Find…', accelerator: 'CmdOrCtrl+F', click: () => send({ kind: 'find' }) },
      { label: 'Find Next', accelerator: 'CmdOrCtrl+G', click: () => send({ kind: 'findNext' }) },
      { label: 'Find Previous', accelerator: 'CmdOrCtrl+Shift+G', click: () => send({ kind: 'findPrevious' }) },
      ...(mac
        ? [
            separator,
            { label: 'Substitutions', submenu: substitutions },
            { label: 'Speech', submenu: [{ role: 'startSpeaking' } as const, { role: 'stopSpeaking' } as const] },
          ]
        : []),
    ],
  };
}

/** The commands a document window answers itself; any other goes to an app window (sendToFocusedWindow in main.ts). */
const DOCUMENT_COMMANDS = new Set<DesktopCommand['kind']>(['save', 'find', 'findNext', 'findPrevious']);

export const isForDocuments = (command: DesktopCommand): boolean => DOCUMENT_COMMANDS.has(command.kind);

/**
 * Stop, Allow Once, Decline and Reveal, each enabled only when the focused window's page says it applies. While a
 * question waits, Allow Once is off, so neither the item nor its ⌘↩ can answer one, or allow an approval waiting
 * behind it (WindowState.questionWaiting); Decline skips a question.
 */
function conversationMenu(
  focused: WindowState | undefined,
  mac: boolean,
  send: (c: MenuCommand) => void,
): MenuItemConstructorOptions {
  const approval = focused?.approvalWaiting === true;
  return {
    label: 'Conversation',
    submenu: [
      {
        label: 'Stop',
        accelerator: 'CmdOrCtrl+.',
        enabled: focused?.canStop === true,
        click: () => send({ kind: 'stop' }),
      },
      separator,
      {
        label: 'Allow Once',
        accelerator: 'CmdOrCtrl+Return',
        enabled: approval && focused?.allowHeld !== true && focused?.questionWaiting !== true,
        // With the time: a page that stands still hears of it late, and of a held key's repeats all at once.
        click: () => send({ kind: 'allowOnce', at: Date.now() }),
      },
      { label: 'Decline', enabled: approval, click: () => send({ kind: 'decline' }) },
      separator,
      {
        label: mac ? 'Reveal in Finder' : 'Show in Folder',
        accelerator: 'CmdOrCtrl+Shift+R',
        enabled: focused?.sessionId !== undefined && focused.cwd !== undefined,
        click: () => send({ kind: 'reveal' }),
      },
    ],
  };
}

/**
 * View: Find Action… (⌘P) opens the page's action search. It is an item of the menu, not a key of the page's own, so
 * that it works while the terminal pane has the keyboard, and so are the ones that move about (moveItems). Terminal
 * (⌃`, as VS Code's) shows or hides the terminal pane, enabled when the focused window shows a folder (a
 * conversation's, or on home the one its terminal opens in), and Changes (⌃⇧G, as VS Code's Source Control) the Changes
 * pane, enabled only for a conversation in a folder. Then reload, zoom and full screen. Reload is not Electron's role,
 * which would end the window's shells without asking.
 */
function viewMenu(
  focused: WindowState | undefined,
  mac: boolean,
  development: boolean,
  send: (c: MenuCommand) => void,
): MenuItemConstructorOptions {
  return {
    label: 'View',
    submenu: [
      { label: 'Find Action…', accelerator: 'CmdOrCtrl+P', click: () => send({ kind: 'findAction' }) },
      separator,
      ...moveItems(focused, mac, send),
      separator,
      {
        label: 'Terminal',
        accelerator: 'Ctrl+`',
        enabled: focused?.cwd !== undefined,
        click: () => send({ kind: 'toggleTerminal' }),
      },
      {
        label: 'Changes',
        accelerator: 'Ctrl+Shift+G',
        enabled: focused?.sessionId !== undefined && focused.cwd !== undefined,
        click: () => send({ kind: 'toggleDiff' }),
      },
      separator,
      { label: 'Reload', accelerator: 'CmdOrCtrl+R', click: () => send('reload') },
      ...(development ? [{ role: 'toggleDevTools' } as const] : []),
      separator,
      { role: 'resetZoom' },
      { role: 'zoomIn' },
      { role: 'zoomOut' },
      separator,
      { role: 'togglefullscreen' },
    ],
  };
}

/**
 * View's items that hide the sidebar and move through the pages and the sidebar's conversations. Each is enabled only
 * when the page in front says it would do something, so none works in a document's window, which has neither.
 */
function moveItems(
  focused: WindowState | undefined,
  mac: boolean,
  send: (c: MenuCommand) => void,
): MenuItemConstructorOptions[] {
  return [
    {
      label: focused?.sidebarHidden ? 'Show Sidebar' : 'Hide Sidebar',
      ...(mac ? { accelerator: 'Ctrl+Cmd+S' } : {}),
      enabled: focused?.sidebarHidden !== undefined,
      click: () => send({ kind: 'toggleSidebar' }),
    },
    separator,
    {
      label: 'Back',
      accelerator: 'CmdOrCtrl+[',
      enabled: focused?.canGoBack === true,
      click: () => send({ kind: 'back' }),
    },
    {
      label: 'Forward',
      accelerator: 'CmdOrCtrl+]',
      enabled: focused?.canGoForward === true,
      click: () => send({ kind: 'forward' }),
    },
    {
      label: 'Previous Conversation',
      accelerator: 'CmdOrCtrl+Alt+Up',
      enabled: focused?.hasPrevious === true,
      click: () => send({ kind: 'previousConversation' }),
    },
    {
      label: 'Next Conversation',
      accelerator: 'CmdOrCtrl+Alt+Down',
      enabled: focused?.hasNext === true,
      click: () => send({ kind: 'nextConversation' }),
    },
  ];
}

/** Help: macOS puts its search of the menus first. The guide and what is new are the project's pages, in the browser. */
function helpMenu(send: (c: MenuCommand) => void): MenuItemConstructorOptions {
  return {
    role: 'help',
    label: 'Help',
    submenu: [
      { label: 'Keyboard Shortcuts', accelerator: 'CmdOrCtrl+/', click: () => send({ kind: 'shortcuts' }) },
      separator,
      { label: 'Quail Guide', click: () => send('guide') },
      { label: 'What’s New', click: () => send('whatsNew') },
    ],
  };
}

/**
 * The recent folders, newest first, each reopening in the mode it was last opened in. Only the newest MAX_RECENT: the
 * saved list also keeps every pinned folder, however old, and the menu stays as long as it was without them.
 */
function openRecent(
  recent: RecentFolder[],
  home: string | undefined,
  send: (c: MenuCommand) => void,
): MenuItemConstructorOptions[] {
  if (recent.length === 0) return [{ label: 'No recent folders', enabled: false }];
  return folderItems(recent.slice(0, MAX_RECENT), home, send);
}

function folderItems(
  folders: DockFolder[],
  home: string | undefined,
  send: (c: Extract<DesktopCommand, { kind: 'openFolder' }>) => void,
): MenuItemConstructorOptions[] {
  return folders.map(({ path, mode }) => ({
    label: asLabel(withTilde(path, home)),
    click: () => send({ kind: 'openFolder', path, mode }),
  }));
}

/** What an item in the Dock icon's menu asks for. */
export type DockCommand = 'newConversation' | Extract<DesktopCommand, { kind: 'openFolder' }>;

/** A recent folder without when it was opened, which the Dock's menu does not show. */
type DockFolder = Pick<RecentFolder, 'path' | 'mode'>;

/** How many recent folders the Dock icon's menu has: macOS puts the open windows and its own items in it too. */
const DOCK_FOLDERS = 5;

/** The folders the Dock icon's menu shows, and so all that a new menu is built for. */
export const dockFolders = (recent: RecentFolder[]): DockFolder[] =>
  recent.slice(0, DOCK_FOLDERS).map(({ path, mode }) => ({ path, mode }));

/** The Dock icon's menu: New Conversation, then the newest folders under the names Open Recent gives them. */
export function dockMenu(
  folders: DockFolder[],
  home: string | undefined,
  send: (c: DockCommand) => void,
): MenuItemConstructorOptions[] {
  return [
    { label: 'New Conversation', click: () => send('newConversation') },
    ...(folders.length > 0 ? [separator, ...folderItems(folders, home, send)] : []),
  ];
}

/** A path with the home folder written `~`, as a Mac shows it, so folders with the same name tell apart. */
function withTilde(path: string, home: string | undefined): string {
  if (!home || home === '/') return path;
  if (path === home) return '~';
  return path.startsWith(`${home}/`) ? `~${path.slice(home.length)}` : path;
}
