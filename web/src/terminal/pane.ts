/**
 * The terminal pane's logic that needs no emulator and no React: which conversations show it, what a key does in it,
 * and where the emulator's module is. The Quail app alone has a terminal (desktopBridge().terminal); quail web never
 * shows the pane and never loads the module.
 */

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

/** Shows or hides a conversation's terminal (View ▸ Terminal, the toolbar button) and returns whether it is shown. */
export function toggleTerminal(sessionId: string): boolean {
  setTerminalOpen(sessionId, !open.has(sessionId));
  return open.has(sessionId);
}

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

/** What a key pressed in the pane does, when it is the pane's and not the shell's. */
export type TerminalKeyAction = 'copy' | 'clear' | 'attach';

/** The parts of a KeyboardEvent the pane reads. */
type Key = Pick<KeyboardEvent, 'type' | 'key' | 'metaKey' | 'ctrlKey' | 'altKey' | 'shiftKey'>;

/**
 * The pane's own action for a key, or undefined to give it to the shell. ⌘C copies only with a selection (without
 * one it does nothing, as in Terminal.app); ⌘V is left to the Edit menu's paste, which the emulator takes as a paste.
 */
export function terminalKeyAction(e: Key, hasSelection: boolean): TerminalKeyAction | undefined {
  if (e.type !== 'keydown' || !e.metaKey || e.ctrlKey || e.altKey) return undefined;
  const key = e.key.toLowerCase();
  if (key === 'a' && e.shiftKey) return 'attach';
  if (e.shiftKey) return undefined;
  if (key === 'c' && hasSelection) return 'copy';
  if (key === 'k') return 'clear';
  return undefined;
}

/** The side panes a conversation shows, in the order they stack in their column. */
export type SidePane = 'viewer' | 'terminal';

/**
 * The panes beside the transcript. With both, the 3D viewer sits above the terminal in one column: the transcript
 * keeps its width, and the part keeps the larger share since it is what the conversation is about.
 */
export function sidePanes(o: { viewer: boolean; terminal: boolean }): SidePane[] {
  return [...(o.viewer ? (['viewer'] as const) : []), ...(o.terminal ? (['terminal'] as const) : [])];
}

/** The line the emulator shows when the shell ends, as Terminal.app writes it. */
export function exitLine(code: number): string {
  return `[Process exited with code ${code}]`;
}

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
