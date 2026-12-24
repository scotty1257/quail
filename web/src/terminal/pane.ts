/**
 * The terminal pane's logic that needs no emulator and no React: which conversations show it, what a key does in it,
 * and where the emulator's module is. The Quail app alone has a terminal (desktopBridge().terminal); quail web never
 * shows the pane and never loads the module.
 */

import { listed } from '../listed';

/**
 * Where the emulator's module is served: its own esbuild entry (scripts/web-build.mjs), loaded by path when a pane
 * first opens, so app.js carries none of ghostty-web and quail web never fetches it.
 */
export const TERMINAL_MODULE = '/terminal.js';

const open = new Set<string>();
const listeners = new Set<() => void>();

/** Whether a conversation shows its terminal. Remembered for the window's life, not across restarts. */
export function terminalOpen(sessionId: string): boolean {
  return open.has(sessionId);
}

/** Shows or hides the pane alone; closeTerminal (live.ts) also ends the shell, asking first. */
export function setTerminalOpen(sessionId: string, shown: boolean): void {
  if (shown === open.has(sessionId)) return;
  if (shown) open.add(sessionId);
  else open.delete(sessionId);
  for (const fn of [...listeners]) fn();
}

/** Calls `fn` when any conversation's terminal is shown or hidden; returns the way to stop. */
export function subscribeTerminal(fn: () => void): () => void {
  listeners.add(fn);
  return () => void listeners.delete(fn);
}

/** What a key pressed in the pane does, when it isn't the shell's: an action of the pane's, or left to the app's menu. */
export type TerminalKeyAction = 'copy' | 'clear' | 'attach' | 'app';

/** The parts of a KeyboardEvent the pane reads. */
type Key = Pick<KeyboardEvent, 'type' | 'key' | 'metaKey' | 'ctrlKey' | 'altKey' | 'shiftKey'>;

/**
 * What a key does, or undefined to give it to the shell. ⌘C copies only with a selection. Every other ⌘ key is the
 * app's, as in Terminal.app (⌘V is the Edit menu's paste, which the emulator takes as a paste), and so are the
 * menu's two ⌃ shortcuts: the emulator would type them into the shell, and the menu would never see them.
 */
export function terminalKeyAction(e: Key, hasSelection: boolean): TerminalKeyAction | undefined {
  if (e.type !== 'keydown') return undefined;
  if (!e.metaKey) return isMenuCtrlKey(e) ? 'app' : undefined;
  if (e.ctrlKey || e.altKey) return 'app';
  const key = e.key.toLowerCase();
  if (e.shiftKey) return key === 'a' ? 'attach' : 'app';
  if (key === 'c' && hasSelection) return 'copy';
  if (key === 'k') return 'clear';
  return 'app';
}

/** View ▸ Terminal (⌃`) and View ▸ Changes (⌃⇧G), the menu's shortcuts without ⌘ (viewMenu in electron/menu.ts). */
function isMenuCtrlKey(e: Key): boolean {
  if (!e.ctrlKey || e.altKey) return false;
  return e.shiftKey ? e.key.toLowerCase() === 'g' : e.key === '`';
}

/** The side panes a conversation shows, in the order they stack in their column. */
export type SidePane = 'viewer' | 'mockups' | 'diff' | 'terminal';

/**
 * The panes beside the transcript, in one column from the top: the 3D viewer, the mockups, the changes, the
 * terminal. The transcript keeps its width, and the part keeps the larger share since it is what the conversation is
 * about; the mockups come next, being what the model shows rather than what it did.
 */
export function sidePanes(o: Record<SidePane, boolean>): SidePane[] {
  return (['viewer', 'mockups', 'diff', 'terminal'] as const).filter((pane) => o[pane]);
}

/** The line the emulator shows when the shell ends, as Terminal.app writes it. */
export function exitLine(code: number): string {
  return `[Process exited with code ${code}]`;
}

/** How long the pane waits for a terminal's port after `open` answered, before it says the window never connected. */
export const PORT_WAIT_MS = 5000;

/** The parts of a window message the rendezvous reads. */
export type PortEvent = Pick<MessageEvent, 'data' | 'origin' | 'source'> & { ports: readonly MessagePort[] };

/**
 * Where a pane meets its terminal's port. The port comes as a window message, and can arrive before `open` answers
 * with the id it belongs to, so ports are kept by id until asked for. Only the preload's own message counts: from
 * this window and this origin, of the terminal-port type with a string id (as for the engine's port, portsocket.ts).
 */
export interface PortRendezvous {
  /** The window's message listener. */
  onMessage(ev: PortEvent): void;
  /** The port for `id`, or undefined if none came within `waitMs` or the rendezvous was disposed first. */
  portFor(id: string, waitMs?: number): Promise<MessagePort | undefined>;
  /** Closes every port that arrived and was never asked for, and gives up any wait. */
  dispose(): void;
}

export function portRendezvous(self: { source: unknown; origin: string; type: string }): PortRendezvous {
  const early = new Map<string, MessagePort>();
  let waiting: { id: string; take: (port: MessagePort | undefined) => void } | undefined;
  let disposed = false;
  return {
    onMessage(ev) {
      if (disposed || ev.source !== self.source || ev.origin !== self.origin) return;
      const data = ev.data as { type?: unknown; id?: unknown } | null;
      const port = ev.ports[0];
      if (data?.type !== self.type || typeof data.id !== 'string' || !port) return;
      if (waiting?.id === data.id) {
        waiting.take(port);
        waiting = undefined;
        return;
      }
      early.get(data.id)?.close();
      early.set(data.id, port);
    },
    portFor(id, waitMs = PORT_WAIT_MS) {
      const arrived = early.get(id);
      if (arrived) {
        early.delete(id);
        return Promise.resolve(arrived);
      }
      if (disposed) return Promise.resolve(undefined);
      return new Promise((resolve) => {
        const timer = setTimeout(() => {
          if (waiting?.id === id) waiting = undefined;
          resolve(undefined);
        }, waitMs);
        waiting = {
          id,
          take: (port) => {
            clearTimeout(timer);
            resolve(port);
          },
        };
      });
    },
    dispose() {
      disposed = true;
      for (const port of early.values()) port.close();
      early.clear();
      waiting?.take(undefined);
      waiting = undefined;
    },
  };
}

/** What the pane says when `open` succeeded but the port never came. */
export const PORT_NEVER_CAME = 'The terminal started but its window never connected. Close the pane and open it again.';

/**
 * What the pane says when the window has as many terminals as it may: the app's sentence, and where they are, since
 * the others' panes are out of sight.
 */
export function windowFull(error: string, names: string[]): string {
  return names.length === 0 ? error : `${error} They are in ${listed(names)}.`;
}

/** What the pane says when the emulator failed: a fault of the library's, which has no way to go on after one. */
export const TERMINAL_LOST =
  'This terminal failed on some output and can show no more. Its shell keeps running until you restart it.';

/** What the main process posts on a terminal's port: output as a string, or once, the shell's exit. */
export type PortMessage = { output: string } | { exit: number } | undefined;

/** Reads one message from a terminal's port; anything else is ignored. */
export function readPortMessage(data: unknown): PortMessage {
  if (typeof data === 'string') return { output: data };
  if (data && typeof data === 'object' && typeof (data as { exit?: unknown }).exit === 'number') {
    return { exit: (data as { exit: number }).exit };
  }
  return undefined;
}

/**
 * How often, at most, a resize reaches the shell. Dragging the side column's handle refits the emulator every frame,
 * and each new grid would otherwise be a resize message and a SIGWINCH that makes the shell and a full-screen program
 * redraw; a tenth of a second keeps the shell close behind the drag without the storm.
 */
export const RESIZE_WAIT_MS = 100;

/** A shell's grid size. */
export interface GridSize {
  cols: number;
  rows: number;
}

/**
 * Passes grid sizes on to `send` at most once every `waitMs`: the first change at once, then the latest one when the
 * wait is over, so the shell always ends on the emulator's last size. A size the shell already has is never sent, and
 * nothing is sent once disposed (the pane closed).
 */
export function coalescedResize(
  first: GridSize,
  send: (size: GridSize) => void,
  waitMs = RESIZE_WAIT_MS,
): { push(size: GridSize): void; dispose(): void } {
  let sent = first;
  let latest = first;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let disposed = false;
  // Sends the latest size if the shell doesn't have it yet, and then waits before the next.
  const flush = (): void => {
    if (disposed || (latest.cols === sent.cols && latest.rows === sent.rows)) return;
    sent = latest;
    send(latest);
    timer = setTimeout(() => {
      timer = undefined;
      flush();
    }, waitMs);
  };
  return {
    push(size) {
      latest = size;
      if (timer === undefined) flush();
    },
    dispose() {
      disposed = true;
      if (timer !== undefined) clearTimeout(timer);
      timer = undefined;
    },
  };
}

/** A refit that takes longer than this is felt in a drag, which asks for one on every frame. */
const SLOW_FIT_MS = 30;

/** How long the size must have stayed the same before a slow refit. */
export const FIT_REST_MS = 120;

/**
 * Calls `refit` at every change of size while that is quick, and once the size rests when the last one was slow: for a
 * new width, a long scrollback in many colours is written again (rewrap.ts), which can take some tenths of a second.
 */
export function pacedFit(
  refit: () => void,
  now: () => number = () => performance.now(),
): { changed(): void; dispose(): void } {
  let took = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const run = (): void => {
    const start = now();
    refit();
    took = now() - start;
  };
  return {
    changed() {
      clearTimeout(timer);
      if (took <= SLOW_FIT_MS) run();
      else timer = setTimeout(run, FIT_REST_MS);
    },
    dispose: () => clearTimeout(timer),
  };
}
