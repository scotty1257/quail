import { isMode, type Mode } from './config';
import { canSandbox, sandboxRootProblem } from './sandbox';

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
  const cmd = o.mode === 'chat' ? 'quail' : `quail ${o.mode}`;
  return {
    kind: 'error',
    message: `quail's interactive UI needs a terminal, and ${which} one. To run one turn without it, pass the prompt with -p: ${cmd} -p "your request"`,
  };
}

/**
 * The mode a session starts in. A subcommand (`quail chat|code|work|ask`) decides. Otherwise a resumed session (-c,
 * --resume) keeps the mode it was saved in, and an interactive run inside a git work tree starts in code mode,
 * because someone who runs plain `quail` in a project folder usually wants it to build something, and chat mode has
 * no tools to edit files. The home folder is often a dotfiles repo, so it stays chat. Headless runs (-p, or no
 * terminal) keep chat so scripts behave as they did. `fromRepo` says the git check chose code mode, so the UI can
 * say so. The two checks are functions because they spawn git and resolve paths: they run only when they matter.
 */
export function startMode(o: {
  sub: string | undefined;
  print: boolean;
  /** stdin and stdout are both terminals. */
  terminal: boolean;
  insideGitRepo: () => boolean;
  /** The folder is home, or above it, where code mode would reach nearly everything. */
  atHome: () => boolean;
  /** The mode of the session being resumed, if any. */
  savedMode?: string;
}): { mode: Mode; fromRepo: boolean } {
  if (isMode(o.sub)) return { mode: o.sub, fromRepo: false };
  if (o.sub === 'today') return { mode: 'chat', fromRepo: false }; // the briefing is a chat answer
  if (isMode(o.savedMode)) return { mode: o.savedMode, fromRepo: false };
  const fromRepo = !o.print && o.terminal && o.insideGitRepo() && !o.atHome();
  return { mode: fromRepo ? 'code' : 'chat', fromRepo };
}

/**
 * The mode `-c` looks for the newest session in: the one named on the command line (`quail code -c`), or any mode
 * (undefined) for plain `quail -c`, since that conversation may have been switched with /code or /chat.
 */
export function continueMode(sub: string | undefined): Mode | undefined {
  return isMode(sub) ? sub : undefined;
}

/** What `-c` says when it found no conversation, of the mode it looked in; the session then starts empty. */
export const nothingToContinue = (mode: Mode | undefined): string =>
  `There is no ${mode ? `${mode} ` : ''}conversation to continue in this folder, so this is a new one.`;

/** Auto mode in the cloud: commands run without the macOS sandbox, inside the container. */
export const CONTAINER_AUTO_WARNING =
  'Auto mode runs commands without the macOS sandbox here: the container limits them to /data.';

/**
 * The warning to show when auto mode is on somewhere it can't run commands unasked (the home folder, or a folder
 * above your projects): every command would stop for approval, which looks like auto mode is broken.
 * Mirrors the check the agent loop makes before running a command (see sandboxRootProblem).
 */
export function autoModeWarning(
  s: { auto: boolean; cwd: string; config: { sandbox: boolean } },
  sandboxAvailable = canSandbox,
  platform: NodeJS.Platform = process.platform,
): string | undefined {
  // quail runs on Linux only as the cloud engine, in its container: there is no sandbox-exec, so say what limits it.
  if (s.auto && platform === 'linux') return CONTAINER_AUTO_WARNING;
  if (!s.auto || !s.config.sandbox || !sandboxAvailable) return;
  return sandboxRootProblem(s.cwd);
}
