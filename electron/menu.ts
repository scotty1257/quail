import type { MenuItemConstructorOptions } from 'electron';
import type { DesktopCommand, RecentFolder, WindowState } from '../web/src/desktop';

/**
 * The app's menu bar, as a template built from what the focused window says it shows and the recent folders. Rebuilt
 * whenever either changes, so the Conversation items are enabled only when the page says they apply. It uses
 * Electron's roles where one exists; the Quail menu exists only on macOS, and elsewhere Settings and Quit sit in File.
 */

/** What a menu item asks for: a command for a window's page, or one the main process carries out itself. */
export type MenuCommand = DesktopCommand | 'openFolderDialog' | 'openFileDialog' | 'newWindow' | 'settings';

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
    { role: 'editMenu', label: 'Edit' },
    conversationMenu(s.focused, mac, send),
    viewMenu(s.focused, s.development === true, send),
    { role: 'windowMenu', label: 'Window' },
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
        click: () => send({ kind: 'allowOnce' }),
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
 * View: Terminal (⌃`, as VS Code's) shows or hides the terminal pane, enabled when the focused window shows a folder
 * (a conversation's, or on home the one its terminal opens in), and Changes (⌃⇧G, as VS Code's Source Control) the
 * Changes pane, enabled only for a conversation in a folder. Then reload, zoom and full screen.
 */
function viewMenu(
  focused: WindowState | undefined,
  development: boolean,
  send: (c: MenuCommand) => void,
): MenuItemConstructorOptions {
  return {
    label: 'View',
    submenu: [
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
      { role: 'reload' },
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

/** The recent folders, newest first, each reopening in the mode it was last opened in. */
function openRecent(
  recent: RecentFolder[],
  home: string | undefined,
  send: (c: MenuCommand) => void,
): MenuItemConstructorOptions[] {
  if (recent.length === 0) return [{ label: 'No recent folders', enabled: false }];
  return recent.map((f) => ({
    label: withTilde(f.path, home),
    click: () => send({ kind: 'openFolder', path: f.path, mode: f.mode }),
  }));
}

/** A path with the home folder written `~`, as a Mac shows it, so folders with the same name tell apart. */
function withTilde(path: string, home: string | undefined): string {
  if (!home || home === '/') return path;
  if (path === home) return '~';
  return path.startsWith(`${home}/`) ? `~${path.slice(home.length)}` : path;
}
