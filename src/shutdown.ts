import { constants } from 'node:os';
import { displayAlone } from './util/text';

/**
 * The one way out of quail. Every exit (a normal quit, SIGINT/SIGTERM/SIGHUP, an uncaught exception, a crash in
 * render) runs the same steps once: take the UI down, put the terminal back the way it was, then stop what quail
 * started (background jobs, MCP clients, language servers), save the session, finish a worktree and close the store.
 *
 * Steps run synchronously: from a signal or the `exit` event there is no later turn of the event loop to wait for.
 */

/** Terminal modes quail (or Ink for it) turns on, each undone by an escape sequence on the way out. */
export interface TerminalModes {
  /** Kitty keyboard protocol flags pushed (Ink pushes them on terminals that know it, and a box adds to them). */
  kitty: boolean;
  /** SGR mouse wheel reporting (1000 + 1006). */
  mouse: boolean;
  /** The alternate screen (fullscreen mode). */
  altScreen: boolean;
  /** The terminal's own title saved on the xterm title stack, to be popped back. */
  title: boolean;
  /** Ink is drawing, and hides the cursor while it does: a crash mid-frame can leave it hidden. */
  cursor: boolean;
}

/**
 * The escape sequence that undoes `modes` (empty when none is on). Order matters: mouse reports stop first so none
 * land on the shell, and the title comes back last, once the primary screen is showing.
 */
export function terminalRestoreSequence(modes: Partial<TerminalModes>): string {
  return [
    modes.mouse ? '\x1b[?1006l\x1b[?1000l' : '',
    modes.kitty ? '\x1b[<u' : '',
    modes.altScreen ? '\x1b[?1049l' : '',
    modes.cursor ? '\x1b[?25h' : '',
    modes.title ? '\x1b[23;0t' : '',
  ].join('');
}

/** The process events a Shutdown listens to (process itself, or a fake in tests). */
export interface ShutdownProcess {
  on(event: string, listener: (...args: unknown[]) => void): unknown;
  once(event: string, listener: (...args: unknown[]) => void): unknown;
  exit(code?: number): never | undefined;
  stderr: { write(s: string): unknown };
}

/** The terminal a Shutdown restores. */
export interface ShutdownTerminal {
  stdin: { isTTY?: boolean; isRaw?: boolean; setRawMode?(on: boolean): unknown };
  stdout: { isTTY?: boolean; write(s: string): unknown };
}

type Step = () => void;

/** Exit code for a signal, as a shell reports it (128 + the signal number): 130 for SIGINT, 143 for SIGTERM. */
export function signalExitCode(signal: NodeJS.Signals): number {
  return 128 + (constants.signals[signal] ?? 0);
}

/**
 * How soon after a signal another is part of the same request: one Ctrl-C can reach a process twice, from the terminal
 * and from the program that launched it (npm, Electron's launcher).
 */
export const SAME_SIGNAL_MS = 1_000;

/**
 * For a server: SIGINT or SIGTERM runs `stop`, which saves, and then exits. A second one while that goes on exits at
 * once. Both leave through process.exit, whose exit handlers stop what quail started; a signal nobody listens to ends
 * the process without them.
 */
export function stopOnSignals(
  stop: () => Promise<void>,
  proc: Pick<ShutdownProcess, 'on' | 'exit' | 'stderr'> = process,
  now: () => number = Date.now,
): void {
  let last: number | undefined;
  for (const signal of ['SIGINT', 'SIGTERM'] as const)
    proc.on(signal, () => {
      const since = last === undefined ? undefined : now() - last;
      last = now();
      if (since !== undefined && since >= SAME_SIGNAL_MS) proc.exit(signalExitCode(signal));
      if (since !== undefined) return;
      stop().then(
        () => proc.exit(0),
        (e: unknown) => {
          const why = e instanceof Error ? e.message : String(e);
          proc.stderr.write(displayAlone(`quail could not save everything: ${why}\n`));
          proc.exit(1);
        },
      );
    });
}

export class Shutdown {
  private readonly modes: TerminalModes = {
    kitty: false,
    mouse: false,
    altScreen: false,
    title: false,
    cursor: false,
  };
  private uiSteps: Step[] = [];
  private steps: Step[] = [];
  private done = false;

  constructor(private readonly term: ShutdownTerminal = { stdin: process.stdin, stdout: process.stdout }) {}

  /** Record that a terminal mode is on (or was turned off again), so the restore undoes only what is still on. */
  setTerminalMode(mode: keyof TerminalModes, on: boolean) {
    this.modes[mode] = on;
  }

  /** A step that takes the UI down (unmounting Ink). It runs before the terminal is restored. */
  onUiShutdown(step: Step): () => void {
    this.uiSteps.push(step);
    return () => void (this.uiSteps = this.uiSteps.filter((s) => s !== step));
  }

  /** A cleanup step, run in the order registered, after the terminal is back. Returns a function that removes it. */
  onShutdown(step: Step): () => void {
    this.steps.push(step);
    return () => void (this.steps = this.steps.filter((s) => s !== step));
  }

  /** Whether shutdown has run. */
  get finished(): boolean {
    return this.done;
  }

  /** Run every step once; later calls do nothing. A step that throws doesn't stop the others. */
  run() {
    if (this.done) return;
    this.done = true;
    for (const step of this.uiSteps) attempt(step);
    attempt(() => this.restoreTerminal());
    for (const step of this.steps) attempt(step);
  }

  private restoreTerminal() {
    const { stdin, stdout } = this.term;
    if (stdin.isTTY && stdin.isRaw) stdin.setRawMode?.(false);
    const sequence = terminalRestoreSequence(this.modes);
    if (stdout.isTTY && sequence) stdout.write(sequence);
    for (const k of Object.keys(this.modes) as (keyof TerminalModes)[]) this.modes[k] = false;
  }

  /**
   * Run shutdown on exit, on `signals` (then exit with the shell's code for the signal) and on an uncaught exception
   * (then print it and exit 1). Leave a signal out to handle it yourself, as headless runs do with SIGINT.
   */
  install(proc: ShutdownProcess = process, signals: NodeJS.Signals[] = ['SIGINT', 'SIGTERM', 'SIGHUP']) {
    proc.once('exit', () => this.run());
    for (const signal of signals)
      proc.on(signal, () => {
        this.run();
        proc.exit(signalExitCode(signal));
      });
    proc.on('uncaughtException', (e: unknown) => {
      this.run();
      const detail = e instanceof Error ? (e.stack ?? e.message) : String(e);
      // The error can hold the words of a file, a server or a model.
      proc.stderr.write(displayAlone(`✗ quail stopped on an unexpected error:\n${detail}\n`));
      proc.exit(1);
    });
  }
}

function attempt(step: Step) {
  try {
    step();
  } catch {
    // Keep going: one failed cleanup must not leave the terminal raw or the worktree behind.
  }
}

/** quail's own shutdown, for the real process and terminal. */
export const shutdown = new Shutdown();
