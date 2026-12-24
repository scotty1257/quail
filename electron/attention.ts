import type { AttentionCounts } from '../src/interaction/attention';
import type { WindowState } from '../web/src/desktop';
import { parseRoute } from '../web/src/router';
import type { EngineStopped } from './engineproc';

/**
 * The main process's decisions about what needs the owner across every conversation, whether a window shows it or
 * not: the Dock badge and bounce, which conversations a notification is for, which window a click brings forward and
 * what Quit asks. Attention (src/interaction/attention.ts) keeps the counts; electron/main.ts does what these say.
 */

/** The notification for an engine that exited unexpectedly, while Quail restarts it. */
export const ENGINE_STOPPED = {
  title: 'Quail’s engine stopped',
  body: 'Quail is restarting it. Open Settings to see why it stopped.',
};

const ENGINE_GAVE_UP_BODY = "Quail couldn't restart it. Open Settings to see why it stopped.";

/** The engine-stopped notification: it says Quail is restarting the engine, unless the supervisor gave up on it. */
export function engineStoppedNotice(stopped: EngineStopped): { title: string; body: string } {
  return stopped.failure ? { title: ENGINE_STOPPED.title, body: ENGINE_GAVE_UP_BODY } : ENGINE_STOPPED;
}

/**
 * What Quit asks while a turn runs in any conversation, shown or not, or a command runs in a built-in terminal, in the
 * background or suspended too (readJobs, electron/terminal.ts); undefined when neither is so.
 */
export function quitQuestion(c: AttentionCounts, terminalBusy = false): string | undefined {
  const turns = `${c.running} conversation${c.running === 1 ? '' : 's'}`;
  if (c.running > 0 && terminalBusy)
    return `A turn is still running in ${turns}, and a command in a terminal. Quit anyway? Each conversation is saved up to where it stops, and the command ends.`;
  if (c.running > 0) return `A turn is still running in ${turns}. Quit anyway? Each one is saved up to where it stops.`;
  if (terminalBusy) return 'A command is still running in a terminal. Quit anyway? Quitting ends it.';
  return undefined;
}

/** What closing a terminal's pane or a window, or reloading a window, asks while a command runs that it would end. */
export function closeQuestion(what: 'pane' | 'window' | 'reload'): string {
  const where = what === 'pane' ? 'in this terminal' : 'in a terminal in this window';
  if (what === 'reload') return `A command is still running ${where}. Reload anyway? Reloading ends the command.`;
  return `A command is still running ${where}. Close it anyway? Closing it ends the command.`;
}

/** What a Quit does next: nothing yet, ask Quit's question first, or save everything and quit. */
export type QuitStep = { kind: 'wait' } | { kind: 'ask'; question: string } | { kind: 'shutDown' };

/**
 * The next step for a Quit. Once shutdown has begun every later Quit waits for it. While a turn or a terminal's
 * command runs Quit asks first, and a Quit made while the question is up waits for the answer. A Quit from SIGINT or
 * SIGTERM (Ctrl-C on a development run) has nobody at the dialog, so it neither asks nor waits on a question already
 * showing.
 */
export function quitStep(s: {
  shuttingDown: boolean;
  asking: boolean;
  bySignal: boolean;
  counts: AttentionCounts;
  /** Whether a built-in terminal is running a command (TerminalManager.hasBusyTerminal). */
  terminalBusy?: boolean;
}): QuitStep {
  if (s.shuttingDown) return { kind: 'wait' };
  if (s.bySignal) return { kind: 'shutDown' };
  if (s.asking) return { kind: 'wait' };
  const question = quitQuestion(s.counts, s.terminalBusy === true);
  return question ? { kind: 'ask', question } : { kind: 'shutDown' };
}

/**
 * How soon after a signal another is part of the same request: Ctrl-C on `npm run desktop` sends two at once, the
 * terminal's to every process and the one Electron's launcher passes on.
 */
export const SAME_SIGNAL_MS = 1_000;

/**
 * What a SIGINT or SIGTERM does: quit, nothing (it belongs to the last one), or end the app at once, when one before it
 * has already asked and the engine is still saving. `sinceLastMs` is undefined for the first.
 */
export function signalStep(s: { sinceLastMs?: number; shuttingDown: boolean }): 'quit' | 'ignore' | 'exit' {
  if (s.sinceLastMs === undefined) return 'quit';
  if (s.sinceLastMs < SAME_SIGNAL_MS) return 'ignore';
  return s.shuttingDown ? 'exit' : 'quit';
}

/**
 * A question asked one at a time: Quit's, or a window's about closing or reloading. `asking` is true while the dialog
 * is up and false again however it ends: a dialog that fails counts as Cancel, so quitStep can never be left waiting on
 * a question nobody can answer.
 */
export class PendingQuestion {
  asking = false;

  async ask(show: () => Promise<boolean>): Promise<boolean> {
    this.asking = true;
    try {
      return await show();
    } catch {
      return false;
    } finally {
      this.asking = false;
    }
  }
}

/**
 * Whether the owner can't see a conversation, so what it raises is worth a notification. `focused` is what the focused
 * window last said it shows, undefined when the app isn't focused: only that window showing that conversation hides
 * nothing.
 */
export function conversationHidden(sessionId: string, focused: WindowState | undefined): boolean {
  return focused?.sessionId !== sessionId;
}

/**
 * The window to bring forward for a conversation (a notification's click): `preferred` (the focused window) when it
 * shows it, else the first that does, else undefined, and the caller opens one. Windows are by webContents id.
 */
export function windowShowing(
  sessionId: string,
  windows: Iterable<[number, WindowState]>,
  preferred?: number,
): number | undefined {
  let first: number | undefined;
  for (const [id, state] of windows) {
    if (state.sessionId !== sessionId) continue;
    if (id === preferred) return id;
    first ??= id;
  }
  return first;
}

/**
 * The page that shows a conversation, or undefined for an id the app's router wouldn't read as one, so a malformed id
 * opens nothing rather than some other page.
 */
export function conversationPath(sessionId: string): string | undefined {
  const path = `/c/${sessionId}`;
  const route = parseRoute(path);
  return route.page === 'conversation' && route.id === sessionId ? path : undefined;
}

/**
 * What the Dock does when the counts are reported: a new badge only when the waiting count changed (Attention may
 * report unchanged counts), and a bounce only when more approvals wait than before while the app isn't focused.
 */
export function dockUpdate(
  before: AttentionCounts,
  after: AttentionCounts,
  appFocused: boolean,
): { badge?: number; bounce: boolean } {
  const bounce = after.waiting > before.waiting && !appFocused;
  return after.waiting === before.waiting ? { bounce } : { badge: after.waiting, bounce };
}
