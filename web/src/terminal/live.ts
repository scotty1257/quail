/**
 * The window's running terminals, kept apart from the panes that draw them. A pane attaches to its owner's terminal
 * when it mounts and lets go when it unmounts, which ends the shell, unless the terminal was handed to another owner
 * first: that is how a terminal opened on home moves into the conversation home starts, with the same shell, port and
 * scrollback, though home's page unmounts and the conversation's mounts. The registry lives as long as the page, as
 * the main process keeps a window's ptys across in-page routing.
 */

import type { Emulator } from './emulator';

/** What the registry needs of a terminal: the folder its shell started in, and the way to end it. */
export interface Owned {
  readonly cwd: string;
  /** Ends the shell and frees what draws it; a second call does nothing. */
  end(): void;
}

export interface TerminalRegistry<T extends Owned> {
  /** The owner's terminal, if it has one. */
  get(owner: string): T | undefined;
  /**
   * The owner's terminal in `cwd`: the one it has, or a new one from `make`. A terminal it has in another folder is
   * ended first, so a pane never shows a shell somewhere its page doesn't work.
   */
  acquire(owner: string, cwd: string, make: () => T): T;
  /** Ends `terminal` if the owner still has it (its pane closed or its page left); one handed on is left running. */
  release(owner: string, terminal: T): void;
  /**
   * Gives `from`'s terminal to `to` when its shell runs in `cwd`, and returns whether it moved. A terminal in another
   * folder is ended rather than moved. Whatever `to` had is ended.
   */
  hand(from: string, to: string, cwd: string): boolean;
  /** Ends the owner's terminal, if it has one. */
  end(owner: string): void;
}

export function terminalRegistry<T extends Owned>(): TerminalRegistry<T> {
  const byOwner = new Map<string, T>();
  const end = (owner: string): void => {
    const terminal = byOwner.get(owner);
    byOwner.delete(owner);
    terminal?.end();
  };
  return {
    get: (owner) => byOwner.get(owner),
    acquire(owner, cwd, make) {
      const had = byOwner.get(owner);
      if (had && had.cwd === cwd) return had;
      end(owner);
      const made = make();
      byOwner.set(owner, made);
      return made;
    },
    release(owner, terminal) {
      if (byOwner.get(owner) === terminal) end(owner);
    },
    hand(from, to, cwd) {
      const terminal = byOwner.get(from);
      if (!terminal) return false;
      if (terminal.cwd !== cwd) {
        end(from);
        return false;
      }
      byOwner.delete(from);
      if (to !== from) end(to);
      byOwner.set(to, terminal);
      return true;
    },
    end,
  };
}

/** Where a pane is: drawing, running a shell, showing a shell that ended, or saying why it couldn't start. */
export type Phase =
  | { kind: 'starting' }
  | { kind: 'running' }
  | { kind: 'exited'; code: number }
  | { kind: 'failed'; error: string };

/** A shell and the emulator that draws it, in an element the pane showing it puts in its own box. */
export interface LiveTerminal extends Owned {
  /** What the emulator draws in; it moves from pane to pane with the terminal. */
  readonly element: HTMLElement;
  phase: Phase;
  /** Calls `fn` with the phase now and each time it changes; returns the way to stop. */
  watch(fn: (phase: Phase) => void): () => void;
  /** The emulator, once it has started. */
  emulator(): Emulator | undefined;
  /** What Attach to message (⌘⇧A) in the emulator does: the pane showing the terminal sets it. */
  onAttach: () => void;
}

/** The window's terminals, by owner: a conversation's session id, or HOME_TERMINAL. */
export const liveTerminals = terminalRegistry<LiveTerminal>();
