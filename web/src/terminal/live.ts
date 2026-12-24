/**
 * The window's running terminals, kept apart from the panes that draw them. A pane attaches to its owner's terminal
 * when it mounts and only lets go of it when it unmounts: the shell, its port and its scrollback wait for the owner's
 * page to show again. A shell ends when its pane is closed (closeTerminal), which asks first while a command runs in
 * it. A terminal opened on home can also be handed to the conversation home starts. The registry lives as long as the
 * page, as the main process keeps a window's ptys across in-page routing and ends them with the window.
 */

import type { Emulator } from './emulator';
import { setTerminalOpen, terminalOpen } from './pane';

/** What the registry needs of a terminal: the folder its shell started in, and the way to end it. */
export interface Owned {
  readonly cwd: string;
  /** Whether the shell may end: the app asks the owner first while a command runs in it (TerminalBridge.mayClose). */
  mayEnd(): Promise<boolean>;
  /** What runs in the shell now (TerminalBridge.commands). */
  commands(): Promise<string[]>;
  readonly phase: Phase;
  /** Ends the shell and frees what draws it; a second call does nothing. */
  end(): void;
}

export interface TerminalRegistry<T extends Owned> {
  /** The owner's terminal, if it has one. */
  get(owner: string): T | undefined;
  /** Everyone who has a terminal, in the order they opened it. */
  owners(): string[];
  /**
   * The owner's terminal: the one it has, or a new one from `make`. One it has stays though its page works in another
   * folder by now: a command may be running in it, and its pane names the folder it is in.
   */
  acquire(owner: string, make: () => T): T;
  /**
   * Gives `from`'s terminal to `to` when its shell runs in `cwd`, and returns whether it moved. A terminal in another
   * folder stays `from`'s. Whatever `to` had is ended.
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
    owners: () => [...byOwner.keys()],
    acquire(owner, make) {
      const had = byOwner.get(owner);
      if (had) return had;
      const made = make();
      byOwner.set(owner, made);
      return made;
    },
    hand(from, to, cwd) {
      const terminal = byOwner.get(from);
      if (terminal?.cwd !== cwd) return false;
      byOwner.delete(from);
      if (to !== from) end(to);
      byOwner.set(to, terminal);
      return true;
    },
    end,
  };
}

/**
 * Where a pane is: drawing, running a shell, showing a shell that ended, or saying why it couldn't start. `lost` is a
 * shell that still runs with an emulator that failed, so nobody sees what it prints.
 */
export type Phase =
  | { kind: 'starting' }
  | { kind: 'running' }
  | { kind: 'lost' }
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

/**
 * What still runs in these owners' terminals, for the question about deleting the conversations, which ends it. A
 * terminal that can't be asked counts as running a command.
 */
export async function commandsRunningIn(
  owners: string[],
  registry: TerminalRegistry<Owned> = liveTerminals,
): Promise<string[]> {
  const found = owners.map(
    (owner) =>
      registry
        .get(owner)
        ?.commands()
        .catch(() => ['a command']) ?? [],
  );
  return (await Promise.all(found)).flat();
}

/** Who else in the window has a shell, shown or not, for the owner whose own could not start because of them. */
export function shellsElsewhere(owner: string, registry: TerminalRegistry<Owned> = liveTerminals): string[] {
  const hasShell = (other: string) => ['starting', 'running', 'lost'].includes(registry.get(other)?.phase.kind ?? '');
  return registry.owners().filter((other) => other !== owner && hasShell(other));
}

/** The terminals the app is asking the owner about, so a second press of Close asks nothing more. */
const asking = new Set<Owned>();

/**
 * Ends the owner's shell, unless a command runs in it and the owner says to keep it, and returns whether none is left.
 * A question that fails keeps it too.
 */
export async function endTerminal(owner: string, registry: TerminalRegistry<Owned> = liveTerminals): Promise<boolean> {
  const terminal = registry.get(owner);
  if (!terminal) return true;
  if (asking.has(terminal)) return false;
  asking.add(terminal);
  const may = await terminal.mayEnd().catch(() => false);
  asking.delete(terminal);
  // Home's may have moved to a conversation while the question was up.
  if (!may || registry.get(owner) !== terminal) return false;
  registry.end(owner);
  return true;
}

/** Closes the owner's pane and ends its shell, if it may end (endTerminal). Every way to close the pane comes here. */
export async function closeTerminal(owner: string, registry: TerminalRegistry<Owned> = liveTerminals): Promise<void> {
  if (await endTerminal(owner, registry)) setTerminalOpen(owner, false);
}

/** Shows the owner's terminal, or closes the one it shows (View ▸ Terminal, the toolbar button). */
export async function toggleTerminal(owner: string, registry: TerminalRegistry<Owned> = liveTerminals): Promise<void> {
  if (terminalOpen(owner)) await closeTerminal(owner, registry);
  else setTerminalOpen(owner, true);
}
