import type { Mode } from './config';
import { canSandbox, sandboxRootProblem } from './tools/shell';

/** How a run talks to the person: Ink's UI, headless (like -p), or not at all (with the reason). */
export type FrontEnd = { kind: 'ui' } | { kind: 'headless' } | { kind: 'error'; message: string };

/**
 * Pick the front end from the flags and whether stdin and stdout are terminals. The interactive UI needs both: Ink
 * reads keys in raw mode, which a pipe or file can't do, and redraws frames, which a log can't show. A run that
 * can't have it falls back to headless when it has a prompt, and otherwise says to use -p.
 */
export function chooseFrontEnd(o: {
  mode: Mode;
  /** `quail today`: one answer, like ask mode. */
  today: boolean;
  /** -p was given. */
  print: boolean;
  prompt: string;
  stdinTTY: boolean;
  stdoutTTY: boolean;
}): FrontEnd {
  if (o.print) return { kind: 'headless' };
  // One answer and no keys to read: the UI only needs a terminal to draw on.
  if (o.mode === 'ask' || o.today) return { kind: o.stdoutTTY ? 'ui' : 'headless' };
  if (o.stdinTTY && o.stdoutTTY) return { kind: 'ui' };
  if (o.prompt) return { kind: 'headless' };
  const which = !o.stdinTTY && !o.stdoutTTY ? "stdin and stdout aren't" : !o.stdinTTY ? "stdin isn't" : "stdout isn't";
  const cmd = o.mode === 'code' ? 'quail code' : 'quail';
  return {
    kind: 'error',
    message: `quail's interactive UI needs a terminal, and ${which} one. To run one turn without it, pass the prompt with -p: ${cmd} -p "your request"`,
  };
}

/**
 * The warning to show when auto mode is on somewhere it can't run commands unasked (the home folder, or a folder
 * above your projects): every command would stop for approval, which looks like auto mode is broken.
 * Mirrors the check the agent loop makes before running a command (see sandboxRootProblem).
 */
export function autoModeWarning(
  s: { auto: boolean; cwd: string; config: { sandbox: boolean } },
  sandboxAvailable = canSandbox,
): string | undefined {
  if (!s.auto || !s.config.sandbox || !sandboxAvailable) return;
  return sandboxRootProblem(s.cwd);
}
