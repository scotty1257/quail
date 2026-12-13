/**
 * The desktop app's bridge: what its preload script (electron/preload.ts) puts on `window.quailDesktop`, typed here so
 * the preload and the page share one definition. Its presence is how the page knows it runs in the app. Nothing on it
 * runs a command, reads a file or reaches the engine: conversations go over the MessagePort, under the hub's rules.
 */

/** A folder opened in the app, with the mode it was opened in: Home and Projects offer these, newest first. */
export interface RecentFolder {
  path: string;
  mode: 'code' | 'chat' | 'ask';
  openedAt: number;
}

/** What the app's menus ask the focused window to do. */
export type DesktopCommand =
  | { kind: 'stop' }
  | { kind: 'allowOnce' }
  | { kind: 'decline' }
  | { kind: 'reveal' }
  | { kind: 'newConversation' }
  | { kind: 'openFolder'; path: string; mode?: RecentFolder['mode'] }
  | { kind: 'openConversation'; sessionId: string };

/** What a window shows, so the main process can enable the Conversation menu and skip a notification it's showing. */
export interface WindowState {
  sessionId?: string;
  cwd?: string;
  canStop: boolean;
  approvalWaiting: boolean;
}

export interface DesktopBridge {
  /** Asks for a port to the engine. It arrives as a `PORT_MESSAGE` window message, the port in `ports[0]`. */
  requestPort(): void;
  /** The native folder dialog: the chosen folder, or undefined when the owner cancels. */
  chooseFolder(): Promise<string | undefined>;
  recentFolders(): Promise<RecentFolder[]>;
  forgetFolder(path: string): Promise<void>;
  /** Records that a conversation started in a folder, for the recent list. */
  opened(folder: Omit<RecentFolder, 'openedAt'>): void;
  state(s: WindowState): void;
  /** Reveal in Finder (Show in Folder elsewhere). */
  reveal(path: string): void;
  /** Opens config.toml in a text editor. */
  openSettingsFile(): void;
  /** The app's version, the engine's recent output, and why the app stopped restarting it, if it did. */
  engineInfo(): Promise<{ appVersion: string; log: string; failure?: string }>;
  /** Listens for menu commands; the returned function stops listening. */
  onCommand(fn: (c: DesktopCommand) => void): () => void;
}

/** The window message that carries a port to the engine in `ports[0]`. */
export const PORT_MESSAGE = 'quail:port';

/**
 * The window message that says the engine exited, so the page's port is dead and it should ask for another. A
 * renderer's MessagePort can't be relied on to report that its far end died, so the main process says so.
 */
export const PORT_CLOSED_MESSAGE = 'quail:port-closed';

/** The bridge when the page runs in the desktop app, undefined in a browser. */
export function desktopBridge(): DesktopBridge | undefined {
  return (globalThis as { quailDesktop?: DesktopBridge }).quailDesktop;
}
