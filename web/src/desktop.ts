/**
 * The desktop app's bridge: what its preload script (electron/preload.ts) puts on `window.quailDesktop`, typed here so
 * the preload and the page share one definition. Its presence is how the page knows it runs in the app. Nothing on it
 * runs a command or reaches the engine: conversations go over the MessagePort, under the hub's rules. It reads and
 * saves only the Markdown documents the main process opened in the asking window (electron/documents.ts).
 */

import type { EggLook } from '../../src/art/egglook';
import type { ThemePair } from '../../src/art/pagethemes';
import type { MenuAsk } from './composerask';
import type { Connection } from './connection';
import { stopWorks } from './phase';
import type { Mode } from './pickers';
import type { Route } from './router';
import { type StopTarget, sendStop } from './stop';
import type { ThemeChoice } from './themecolor';

/** A folder opened in the app, with the mode it was opened in: Home and Projects offer these, newest first. */
export interface RecentFolder {
  path: string;
  mode: Mode;
  openedAt: number;
  /** When it was pinned, for one that is. The list keeps its order, and never drops the folder. */
  pinnedAt?: number;
  /** The egg its owner chose for it; without one its card draws the egg of its path. */
  egg?: EggLook;
}

/** What a page says of a folder it opened; the app adds when, and keeps the pin and the egg. */
export type OpenedFolder = Pick<RecentFolder, 'path' | 'mode'>;

/** What the app's menus ask the focused window to do. */
export type DesktopCommand =
  | { kind: 'stop' }
  /** Conversation ▸ Allow Once. `at` is when it was chosen, by the Mac's clock (menuPressTime). */
  | { kind: 'allowOnce'; at?: number }
  | { kind: 'decline' }
  | { kind: 'reveal' }
  | { kind: 'newConversation' }
  | { kind: 'openFolder'; path: string; mode?: RecentFolder['mode'] }
  | { kind: 'openConversation'; sessionId: string }
  | { kind: 'settings' }
  /** File ▸ Export as Markdown… and Export as HTML…: save the open conversation, as `/export` does. */
  | { kind: 'export'; format: 'markdown' | 'html' }
  | { kind: 'save' }
  /** View ▸ Terminal: show or hide the conversation's terminal pane. */
  | { kind: 'toggleTerminal' }
  /** View ▸ Changes: show or hide the conversation's Changes pane. */
  | { kind: 'toggleDiff' }
  /** Edit ▸ Find…, Find Next and Find Previous: the find bar over the page (views/Find.tsx), in any window. */
  | { kind: 'find' }
  | { kind: 'findNext' }
  | { kind: 'findPrevious' }
  /** View ▸ Find Action…: open the action search, or close it (views/ActionSearch.tsx). */
  | { kind: 'findAction' }
  /** View ▸ Hide Sidebar, or Show Sidebar once it is hidden. */
  | { kind: 'toggleSidebar' }
  /** View ▸ Back and Forward: through the pages the window has shown, as the buttons over a conversation do. */
  | { kind: 'back' }
  | { kind: 'forward' }
  /** View ▸ Previous Conversation and Next Conversation: the one above or below in the sidebar (neighbours). */
  | { kind: 'previousConversation' }
  | { kind: 'nextConversation' }
  /**
   * Help ▸ Keyboard Shortcuts: open the list of keys, or close it (views/Shortcuts.tsx). With `show`, asked from another
   * window, it only opens.
   */
  | { kind: 'shortcuts'; show?: true }
  /** A right-click's Quote in Message: the page quotes what is selected in it (quote.ts), so no words are sent here. */
  | { kind: 'quote' }
  /** Control+Option+Space, from anywhere on the Mac: put the keyboard in the message box (composerask.ts). */
  | { kind: 'focusComposer' }
  /** Control+Option+D, from anywhere on the Mac: start or stop dictation in the message box, as the mic button does. */
  | { kind: 'toggleDictation' };

/** What a window shows, so the main process can enable the Conversation menu and skip a notification it's showing. */
export interface WindowState {
  sessionId?: string;
  cwd?: string;
  canStop: boolean;
  approvalWaiting: boolean;
  /** A card's Edit or note form is open, so Allow Once, which would run the command as asked, is off. */
  allowHeld?: boolean;
  /**
   * A waiting decision is a question from ask_user, not a call to allow: Allow Once is off, since nothing meant for
   * an approval may answer a question. That holds for any waiting question, not only the oldest decision, which is
   * the one the menu answers: the page gives its keys to the newest card, and when that is a question it takes none,
   * so Cmd/Ctrl+Enter reaches the menu, where it would allow an older approval the owner was not answering. Decline
   * still answers the oldest decision, and skips it when it is a question.
   */
  questionWaiting?: boolean;
  /** Whether the sidebar is hidden, which names View's item; a window that has none, a document's, leaves it out. */
  sidebarHidden?: boolean;
  /** Whether View's Back, Forward, Previous Conversation and Next Conversation have somewhere to go. */
  canGoBack?: boolean;
  canGoForward?: boolean;
  hasPrevious?: boolean;
  hasNext?: boolean;
  /**
   * What is selected where the owner right-clicked can be quoted, so the menu has Quote in Message. Said only as the
   * page hears a right-click, which is before Chromium reports it to the app (StateTeller.canQuote).
   */
  canQuote?: boolean;
}

/** Tells the app what the window shows, and what a right-click there finds. */
export interface StateTeller {
  say(state: WindowState): void;
  /** Whether what is selected can be quoted, as a right-click is heard. Told only when the app has another answer. */
  canQuote(now: boolean): void;
}

/** A StateTeller that tells the app through `tell` (DesktopBridge.state). */
export function stateTeller(tell: (state: WindowState) => void): StateTeller {
  let said: WindowState | undefined;
  const say = (state: WindowState) => {
    said = state;
    tell(state);
  };
  return {
    say,
    canQuote(now) {
      if (said && now !== (said.canQuote === true)) say({ ...said, canQuote: now });
    },
  };
}

/** A waiting decision as the menu commands read it. A `question`, whatever it holds, makes it a question. */
export interface PendingView {
  decisionId: string;
  choices: string[];
  question?: unknown;
}

/** A document's text and when it last changed on disk, or the sentence that says why it couldn't be read. */
export type DocumentRead = { ok: true; text: string; mtimeMs: number } | { ok: false; error: string };

/**
 * What the owner must say yes to before a save: replacing a file another app changed since it was read, or a read-only
 * one. `mtimeMs` is the modification time of the version on disk that was asked about: saving with it replaces that
 * version, and one written since is a new question.
 */
export interface SaveQuestion {
  kind: 'changed' | 'readOnly';
  mtimeMs: number;
  /** The file the document's path leads to now, when that is another one than was opened: a yes names it (overFile). */
  file?: string;
}

/** The outcome of a save. When it isn't `ok` nothing was written, and `ask` says a yes would let it through. */
export type DocumentSaved = { ok: true; mtimeMs: number } | { ok: false; error: string; ask?: SaveQuestion };

/** What the main process says about the engine, for Settings and the offline line. */
export interface EngineInfo {
  appVersion: string;
  /** config.toml's path: the file Open config.toml opens. */
  configPath: string;
  /** The engine's recent output, kept across restarts. */
  log: string;
  /** Why the app stopped restarting the engine, once it has. */
  failure?: string;
  /** The engine's latest unexpected exit since the app started, whether or not it came back: its code and when. */
  lastExit?: { code: number; at: number };
}

export interface DesktopBridge {
  /** Asks for a port to the engine. It arrives as a `PORT_MESSAGE` window message, the port in `ports[0]`. */
  requestPort(): void;
  /** The native folder dialog: the chosen folder, or undefined when the owner cancels. */
  chooseFolder(): Promise<string | undefined>;
  recentFolders(): Promise<RecentFolder[]>;
  forgetFolder(path: string): Promise<void>;
  /** Pins a folder of the recent list, or unpins it. One the list does not hold is left alone. */
  pinFolder?(path: string, pinned: boolean): Promise<void>;
  /** Gives a folder of the recent list this egg, or with null the one of its path. Whether the list holds it. */
  setFolderEgg?(path: string, egg: EggLook | null): Promise<boolean>;
  /** Records that a conversation started in a folder, for the recent list. */
  opened(folder: OpenedFolder): void;
  state(s: WindowState): void;
  /** Reveal in Finder (Show in Folder elsewhere). */
  reveal(path: string): void;
  /** Opens a conversation in a new window, though another window shows it. */
  openConversation(sessionId: string): void;
  /** Opens config.toml in a text editor. */
  openSettingsFile(): void;
  /** The app's version, config.toml's path, the engine's recent output, and why it stopped, if it did. */
  engineInfo(): Promise<EngineInfo>;
  /** A document this window was opened on: its text and modification time, or why it can't be read. */
  readDocument(path: string): Promise<DocumentRead>;
  /**
   * Saves a document this window was opened on. Refused with a question when the file on disk is not the version of
   * `mtimeMs`, or is read-only, unless `overReadOnly`; or when the path leads to another file than was opened, unless
   * that is `overFile`. The document then takes the link's place, and the other file keeps its text.
   */
  saveDocument(o: {
    path: string;
    text: string;
    mtimeMs?: number;
    overReadOnly?: boolean;
    overFile?: string;
  }): Promise<DocumentSaved>;
  /** Tells the window whether its document has unsaved changes: the close button's dot, and a question on close. */
  documentEdited(edited: boolean): void;
  /** Listens for menu commands; the returned function stops listening. */
  onCommand(fn: (c: DesktopCommand) => void): () => void;
  /** The built-in terminal (electron/terminal.ts). Its absence is how the page knows it can't offer one. */
  terminal?: TerminalBridge;
  /**
   * The window has no title bar: the page reaches the top edge and the window's buttons sit on it (markTitleBar). A
   * document window keeps its title bar, so this is false there.
   */
  titleBarHidden?: boolean;
  /**
   * The window draws macOS 26's Liquid Glass behind the sidebar (electron/glass.ts): the page marks itself
   * (markTitleBar) and reports the sidebar's width with `glass`.
   */
  liquidGlass?: boolean;
  /** Puts the window's glass panel on the sidebar column, `width` CSS pixels wide, or takes it away (null). */
  glass?(width: number | null): void;
  /**
   * Settings' theme choice, so macOS draws the window's title bar, menus, dialogs and glass in the same scheme, and
   * the light and dark themes chosen, whose colours the glass and a new window take. The page sends them when it
   * starts and whenever one changes (web/src/theme.ts).
   */
  theme?(choice: ThemeChoice, pair: ThemePair): void;
  /**
   * Hears whether a screen reader uses the app (electron/assistive.ts): now, and at every change. The page
   * asks as it starts: a window's arguments, where the facts above come from, stay as they were when it opened, so
   * after a reload they could say that one turned on since is off. Anything but `false` is read as on
   * (followAssistive in resting.ts).
   */
  onAssistive?(fn: (isOn: unknown) => void): () => void;
  /**
   * The key variables quail reads and where each one's value comes from (electron/keys.ts). Never a value: a key goes
   * from the page to the Keychain, and no further back than this.
   */
  keys?(): Promise<KeyStatus[]>;
  /** Stores a key in the Keychain and gives it to the running engine, or says why it didn't. */
  setKey?(name: string, value: string): Promise<KeySaved>;
  /** Takes a key out of the Keychain; the engine falls back to the shell's value, if it has one. */
  removeKey?(name: string): Promise<KeySaved>;
  /**
   * The images on the clipboard as the main process reads it (electron/capture.ts): image files copied in Finder, or
   * the clipboard's image, as PNGs. For a paste whose event carries no image the page can read.
   */
  clipboardImages?(): Promise<ImageFile[]>;
  /**
   * Files dropped on the page, at most MAX_MENTIONED_FILES: how a message names each one (electron/droppaths.ts), from
   * `folder`, the conversation's, when the file is in it; undefined for one that is not on the disk. It takes the File
   * objects of a drop and never a path, so the page can learn of no file but those it was given. The window comes
   * forward, since the drop came from another app.
   */
  droppedPaths?(files: File[], folder?: string): Promise<(string | undefined)[]>;
  /** The windows and screens Screenshot… offers, with small thumbnails, or why it can't (Screen Recording is off). */
  captureSources?(): Promise<CaptureList>;
  /** A full-size screenshot of a source from this page's latest `captureSources` list. */
  capture?(id: string): Promise<Captured>;
}

/**
 * Where a key's value comes from: the Keychain (which wins), the login shell's environment, nowhere, or a Keychain
 * entry that can't be decrypted, which is skipped until it is set again.
 */
export type KeySource = 'keychain' | 'shell' | 'none' | 'unreadable';

/** A key variable in Settings' Keys section: its name and where its value comes from. */
export interface KeyStatus {
  name: string;
  source: KeySource;
}

/** The outcome of setting or removing a key: done, or the sentence that says why not. */
export type KeySaved = { ok: true } | { ok: false; error: string };

/** How many files one drop mentions. The engine attaches 60,000 characters in all, so more would mostly be left out. */
export const MAX_MENTIONED_FILES = 20;

/**
 * The usual endings of a package: a folder that Finder shows as one file. The file system calls it a folder, so without
 * this a letter dropped on the window would open a conversation inside it.
 */
const PACKAGE =
  /.\.(?:app|band|bundle|fcpbundle|imovielibrary|key|logicx|mpkg|numbers|pages|photoslibrary|pkg|playground|plugin|prefpane|rtfd|saver|scptd|sparsebundle|workflow|xcodeproj|xcworkspace)$/i;

/** Whether a folder by this name is a package. */
export const isPackage = (name: string): boolean => PACKAGE.test(name);

/** An image file from the main process: its name, MIME type and bytes (a Uint8Array crosses the bridge as itself). */
export interface ImageFile {
  name: string;
  type: string;
  bytes: Uint8Array;
}

/** A window or screen Screenshot… offers: its desktopCapturer id, name, kind and a small PNG as a data URL. */
export interface CaptureSource {
  id: string;
  name: string;
  kind: 'window' | 'screen';
  /** Empty when macOS gave no picture of it. */
  thumbnail: string;
}

/** The sources to pick from, or the sentence that says why there are none. */
export type CaptureList = { ok: true; sources: CaptureSource[] } | { ok: false; error: string };

/** A screenshot taken, or the sentence that says why not. */
export type Captured = { ok: true; file: ImageFile } | { ok: false; error: string };

/**
 * A terminal's id once it started, or why it couldn't, in a sentence for the pane. `full` means the window has as many
 * as it may: only the page knows which conversations they are in, and adds that.
 */
export type TerminalOpened = { ok: true; id: string } | { ok: false; error: string; full?: true };

/**
 * The built-in terminal's controls. A shell runs in the main process (node-pty), never in the engine; the page only
 * draws it (ghostty-web). Bytes go over the terminal's own MessagePort, which arrives as a `TERMINAL_PORT_MESSAGE`
 * window message whose data is `{ type: TERMINAL_PORT_MESSAGE, id }`, the port in `ports[0]`. On that port the page
 * posts typed input as strings; the main process posts output as strings and, once, `{ exit: code }`.
 */
export interface TerminalBridge {
  /** Starts a login shell in `cwd`, which must be a folder this window opened, sized `cols` × `rows`. */
  open(o: { cwd: string; cols: number; rows: number }): Promise<TerminalOpened>;
  resize(id: string, cols: number, rows: number): void;
  /** Whether the shell may be ended: true when nothing runs in it, else what the owner answers the app's question. */
  mayClose(id: string): Promise<boolean>;
  /** The commands that run in the shell, in the background and suspended ones too, for a question that names them. */
  commands(id: string): Promise<string[]>;
  /** Ends the shell (SIGHUP) and closes its port. Closing an id that is already gone does nothing. */
  close(id: string): void;
}

/** The window message type that carries a terminal's port. */
export const TERMINAL_PORT_MESSAGE = 'quail:terminal-port';

/** The window message that carries a port to the engine in `ports[0]`. */
export const PORT_MESSAGE = 'quail:port';

/**
 * The window message that says the engine exited, so the page's port is dead and it should ask for another. A
 * renderer's MessagePort can't be relied on to report that its far end died, so the main process says so.
 */
export const PORT_CLOSED_MESSAGE = 'quail:port-closed';

/**
 * The command-line argument the main process gives the page of a window whose title bar it hid (electron/windows.ts),
 * which the preload reads into DesktopBridge.titleBarHidden.
 */
export const HIDDEN_TITLE_BAR_ARG = '--quail-hidden-title-bar';

/**
 * The command-line argument the main process gives the page of a window that draws Liquid Glass behind its sidebar,
 * which the preload reads into DesktopBridge.liquidGlass.
 */
export const LIQUID_GLASS_ARG = '--quail-liquid-glass';

/**
 * Marks the page of a window with no title bar (`data-title-bar="hidden"` on the root), so app.css moves the sidebar's
 * heading and the top row clear of the window's buttons and lets the top band move the window. A window that also
 * draws Liquid Glass behind its sidebar is marked `data-glass="native"`, so app.css leaves the sidebar clear over it.
 */
export function markTitleBar(
  root: Pick<HTMLElement, 'dataset'>,
  bridge: Pick<DesktopBridge, 'titleBarHidden' | 'liquidGlass'> | undefined,
): void {
  if (!bridge?.titleBarHidden) return;
  root.dataset.titleBar = 'hidden';
  if (bridge.liquidGlass) root.dataset.glass = 'native';
}

/** The bridge when the page runs in the desktop app, undefined in a browser. */
export function desktopBridge(): DesktopBridge | undefined {
  return (globalThis as { quailDesktop?: DesktopBridge }).quailDesktop;
}

/**
 * What the open conversation looks like to a menu command: its approval or question, if one waits, and the answers
 * it offers.
 */
export interface CommandView {
  /** The Stop for what the open conversation is doing, read when the command arrives. */
  stop?: StopTarget;
  /** The page the window shows: only home and a conversation have a message box. */
  page?: Route['page'];
  sessionId?: string;
  cwd?: string;
  pending?: PendingView;
  /** As WindowState.allowHeld, read when the command arrives, since the menu may not have heard of it yet. */
  allowHeld?: boolean;
  /** As WindowState.questionWaiting, read when the command arrives, for the same reason. */
  questionWaiting?: boolean;
  /** Whether Allow Once came from a key still held down, or before the call could be read (allowFromMenu). */
  tooSoon?: boolean;
  /** Whether a dialog is open that going to another page would close with what is in it, read as a command arrives. */
  dialogHolds?: boolean;
  /** The conversations above and below this one in the sidebar, by id, read when the command arrives. */
  previous?: string;
  next?: string;
}

/** What a command does to the window itself, which takes neither the engine nor another page. */
export type WindowDeed =
  | Extract<DesktopCommand['kind'], 'back' | 'forward' | 'toggleSidebar' | 'shortcuts' | 'quote'>
  | 'showShortcuts';

/** The commands with a key that leave the page, which wait while a dialog holds something (CommandView.dialogHolds). */
const LEAVE_PAGE = new Set<DesktopCommand['kind']>([
  'back',
  'forward',
  'previousConversation',
  'nextConversation',
  'newConversation',
  'settings',
]);

/**
 * What the page does for a command: a request to send, a page to go to, a folder to reveal or one to open, or what to
 * ask of the message box.
 */
export interface CommandAction {
  stop?: StopTarget;
  request?: [method: string, params: Record<string, unknown>];
  go?: Route;
  reveal?: string;
  open?: { cwd: string; mode: string };
  composer?: MenuAsk;
  deed?: WindowDeed;
}

/**
 * When the menu's Allow Once was chosen, on the page's own clock (performance.now), from the time its command carries.
 * The page may have stood still since, so when it hears the command says little. `clock` is both clocks as it does. A
 * command with no time counts from then, the only time there is. One that can't be right (no number, a time still to
 * come, or from before the page was opened) gives undefined, which allows nothing (allowFromMenu).
 */
export function menuPressTime(at: unknown, clock: { page: number; wall: number }): number | undefined {
  if (at === undefined) return clock.page;
  if (typeof at !== 'number' || !Number.isFinite(at) || at > clock.wall) return undefined;
  const pressed = clock.page - (clock.wall - at);
  return pressed >= 0 ? pressed : undefined;
}

/**
 * The page's response to a menu command, or undefined when there is nothing to do (no open conversation, no waiting
 * approval, or an approval that doesn't offer "yes", so the menu can't grant what the buttons wouldn't). Allow Once
 * never answers a question, whatever its frame offers, and answers nothing while any question waits
 * (WindowState.questionWaiting) or when it came too soon (CommandView.tooSoon); Decline skips a question, as the card's
 * Skip does.
 */
export function commandAction(c: DesktopCommand, view: CommandView): CommandAction | undefined {
  if (view.dialogHolds && LEAVE_PAGE.has(c.kind)) return undefined;
  switch (c.kind) {
    case 'stop':
      // As the Stop button does: a stopped turn starts nothing after it, a message that waits for its pictures neither.
      return view.stop && { stop: view.stop, composer: 'stopSending' };
    case 'allowOnce':
      return view.allowHeld || view.tooSoon || asksQuestion(view) ? undefined : answerAction(view, 'yes');
    case 'decline':
      return answerAction(view, 'no');
    case 'reveal':
      return view.cwd ? { reveal: view.cwd } : undefined;
    case 'newConversation':
      return { go: { page: 'home' } };
    case 'openFolder':
      return { open: { cwd: c.path, mode: c.mode ?? 'code' } };
    case 'openConversation':
      return { go: { page: 'conversation', id: c.sessionId } };
    case 'settings':
      return { go: { page: 'settings' } };
    case 'export':
      // The command the composer would send: the engine builds the file and the page saves it (a `save` effect).
      return view.sessionId
        ? { request: ['command.invoke', { sessionId: view.sessionId, line: EXPORT_LINE[c.format] }] }
        : undefined;
    case 'save':
      // A document page handles Save itself; nothing else has anything to save.
      return undefined;
    case 'find':
    case 'findNext':
    case 'findPrevious':
      // The find bar listens for these itself.
      return undefined;
    case 'findAction':
      // The action search listens for it itself.
      return undefined;
    case 'toggleTerminal':
    case 'toggleDiff':
      // The conversation view toggles its pane itself; there is no request to send.
      return undefined;
    case 'back':
    case 'forward':
    case 'toggleSidebar':
    case 'quote':
      return { deed: c.kind };
    case 'shortcuts':
      return { deed: c.show ? 'showShortcuts' : 'shortcuts' };
    case 'previousConversation':
      return conversationAction(view.previous);
    case 'nextConversation':
      return conversationAction(view.next);
    case 'focusComposer':
      return composerAction('focus', view.page);
    case 'toggleDictation':
      return composerAction('dictate', view.page);
  }
}

const conversationAction = (id: string | undefined): CommandAction | undefined =>
  id === undefined ? undefined : { go: { page: 'conversation', id } };

/** The pages with a message box. */
const COMPOSER_PAGES = new Set<Route['page']>(['home', 'conversation']);

/**
 * A global shortcut's ask of the message box. A page without one (Settings, Projects…) goes home first, where the box
 * takes the ask once it mounts: the shortcut means "let me write to Quail", which is what Home is for.
 */
function composerAction(ask: MenuAsk, page: Route['page'] | undefined): CommandAction {
  return page && COMPOSER_PAGES.has(page) ? { composer: ask } : { go: { page: 'home' }, composer: ask };
}

/** What carrying out a menu command needs from the page. */
export interface CommandHandlers {
  request(method: string, params: Record<string, unknown>): Promise<unknown>;
  go(route: Route): void;
  reveal(path: string): void;
  open(o: { cwd: string; mode: string }): Promise<void>;
  /** Hands an ask to the page's message box, or keeps it for the next one to mount (composerask.ts). */
  composer(ask: MenuAsk): void;
  /** Does what only the window can: its history, its sidebar and the list of its keys. */
  deed(deed: WindowDeed): void;
  /** Shows an error on the page. */
  fail(message: string): void;
  /** What a Stop pressed now would be for (sendStop). */
  stopNow?(): StopTarget | undefined;
}

/**
 * Carries out a menu command. What the engine refuses is shown through `fail` rather than dropped: the hub's refusal
 * of a folder outside the home folder (another volume, or /tmp, which is /private/tmp) names the folders quail may
 * use, as Home and Projects already show it, and a Stop or an answer that failed says why.
 */
export function runCommand(c: DesktopCommand, view: CommandView, h: CommandHandlers): void {
  const action = commandAction(c, view);
  if (!action) return;
  const failed = (e: unknown) => h.fail(e instanceof Error ? e.message : String(e));
  if (action.request) h.request(...action.request).catch(failed);
  if (action.stop) sendStop(h.request as Connection['request'], action.stop, h.stopNow).catch(failed);
  if (action.go) h.go(action.go);
  // After `go`: on its way home the page has no box yet, so the ask is kept for the one home mounts.
  if (action.composer) h.composer(action.composer);
  if (action.deed) h.deed(action.deed);
  if (action.reveal) h.reveal(action.reveal);
  if (action.open) h.open(action.open).catch(failed);
}

/** Whether a question waits in the view: the page said so, or the decision the menu would answer is one itself. */
function asksQuestion(view: CommandView): boolean {
  return view.questionWaiting === true || view.pending?.question !== undefined;
}

/** The slash command each Export menu item runs. */
const EXPORT_LINE = { markdown: '/export', html: '/export html' } as const;

function answerAction(view: CommandView, answer: 'yes' | 'no'): CommandAction | undefined {
  const { sessionId, pending } = view;
  if (!sessionId || !pending?.choices.includes(answer)) return undefined;
  return { request: ['decision.answer', { sessionId, decisionId: pending.decisionId, answer }] };
}

const OFFLINE_TEXT = 'Offline. Reconnecting…';

/** The status line when the connection is offline: why the app stopped the engine, when it says so, else the usual. */
export function offlineText(info: { failure?: string } | undefined): string {
  return info?.failure || OFFLINE_TEXT;
}

/** The part of a conversation the window's state is made from, so a streamed frame that changes none of it is no news. */
interface ConversationLike {
  status: { cwd?: string; busy: boolean; canStop?: boolean };
  pending: PendingView[];
}

/**
 * What a window shows, from the open conversation: the state for the app and the oldest waiting approval for the menu
 * commands. The approval is the store's own object, so it is the same reference until approvals change, and every other
 * field is a primitive: a page that selects these re-renders on a real change, not on every streamed frame. The state
 * says a question waits when any waiting decision is one (WindowState.questionWaiting says why).
 */
export function windowView(
  sessionId: string | undefined,
  conversation: ConversationLike | undefined,
): { state: WindowState; pending?: CommandView['pending'] } {
  const pending = conversation?.pending[0];
  return {
    state: {
      ...(sessionId ? { sessionId } : {}),
      ...(conversation?.status.cwd ? { cwd: conversation.status.cwd } : {}),
      canStop: conversation !== undefined && stopWorks(conversation.status),
      approvalWaiting: pending !== undefined,
      ...(conversation?.pending.some((p) => p.question !== undefined) ? { questionWaiting: true } : {}),
    },
    pending,
  };
}

/**
 * Whether a conversation's folder goes on the recent list: only a folder the owner chose. A chat started from Home
 * with no project falls back to the engine's root (the home folder), which nobody picked.
 */
export function recordsFolder(o: { fromRoot?: boolean }): boolean {
  return !o.fromRoot;
}

/**
 * The folder a window reports as its `cwd` (DesktopBridge.state): a conversation's own, home's terminal folder on
 * home, and none on any other page. The app opens a terminal only in a folder its window reported.
 */
export function windowCwd(
  page: Route['page'],
  conversationCwd: string | undefined,
  homeCwd: string | undefined,
): string | undefined {
  if (page === 'conversation') return conversationCwd;
  return page === 'home' ? homeCwd : undefined;
}
