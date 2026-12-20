/**
 * Home's terminal (the Quail app only): where it opens, the folder home reports for it, and how it moves into the
 * conversation home starts.
 */

import { type Picked, projectFor } from '../pickers';
import { liveTerminals, type Owned, type TerminalRegistry } from './live';
import { setTerminalOpen } from './pane';

/** The owner key of home's terminal, in the registry and the shown-or-hidden state; session ids never take it. */
export const HOME_TERMINAL = 'home';

/**
 * The folder a terminal opened on home starts in: the picked project, else the first of the server's folders, as a
 * conversation started from home would open in (startFolder). While that isn't known yet, the sentence the pane shows.
 */
export function homeTerminalFolder(
  picked: Picked,
  roots: string[] | undefined,
  loadFailed = false,
): { cwd: string } | { waiting: string } {
  const project = projectFor(picked);
  if (project) return { cwd: project };
  if (!roots) {
    return {
      waiting: loadFailed
        ? "The page didn't finish loading, so the terminal has no folder yet. Press Retry."
        : 'Quail is still loading its folders. The terminal opens once it knows where.',
    };
  }
  const first = roots[0];
  return first ? { cwd: first } : { waiting: 'The server has no folder to work in. Check QUAIL_PROJECTS_DIR.' };
}

/**
 * Moves home's terminal into conversation `sessionId`, opened in `cwd`, and shows it there; returns whether it moved.
 * A shell in another folder is ended instead. Either way home stops showing a terminal: it went with the start.
 */
export function carryHomeTerminal(
  sessionId: string,
  cwd: string,
  registry: TerminalRegistry<Owned> = liveTerminals,
): boolean {
  if (!registry.get(HOME_TERMINAL)) return false;
  const moved = registry.hand(HOME_TERMINAL, sessionId, cwd);
  if (moved) setTerminalOpen(sessionId, true);
  setTerminalOpen(HOME_TERMINAL, false);
  return moved;
}

let folder: string | undefined;
const listeners = new Set<() => void>();

/**
 * The folder home's terminal would open in, while home shows. The window reports it as its `cwd`, which is what lets
 * the app open a terminal there and turns on View ▸ Terminal.
 */
export function homeFolder(): string | undefined {
  return folder;
}

export function setHomeFolder(next: string | undefined): void {
  if (next === folder) return;
  folder = next;
  for (const fn of [...listeners]) fn();
}

/** Calls `fn` when home's folder changes; returns the way to stop. */
export function subscribeHomeFolder(fn: () => void): () => void {
  listeners.add(fn);
  return () => void listeners.delete(fn);
}

/** How long home's pane waits for its folder to be reported before it asks anyway, and the app says why it can't. */
export const REPORT_WAIT_MS = 5000;

const reported = new Set<string>();
const reportWaiters = new Set<{ cwd: string; done: () => void }>();

/**
 * Notes that the window told the app it shows `cwd` (DesktopBridge.state). The app keeps the folders a page reported
 * until the page goes, as this module's set does, so a folder noted once stays allowed.
 */
export function noteReported(cwd: string): void {
  reported.add(cwd);
  for (const w of [...reportWaiters]) if (w.cwd === cwd) w.done();
}

/**
 * Resolves once the window has reported `cwd`, so home's terminal asks to open only where the app will let it: home
 * reports its folder a render after it knows it, and the pane would otherwise race the report. After `waitMs` it
 * resolves anyway, and the app's refusal says what went wrong.
 */
export function whenReported(cwd: string, waitMs = REPORT_WAIT_MS): Promise<void> {
  if (reported.has(cwd)) return Promise.resolve();
  return new Promise((resolve) => {
    const waiter = {
      cwd,
      done: () => {
        clearTimeout(timer);
        reportWaiters.delete(waiter);
        resolve();
      },
    };
    const timer = setTimeout(waiter.done, waitMs);
    reportWaiters.add(waiter);
  });
}
