import { spawn } from 'node:child_process';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { z } from 'zod';
import { defineTool, truncate } from './registry';
import {
  RUNS_LATER_NAMES,
  realRoot,
  realTarget,
  runsLaterReason,
  searchSecretReason,
  secretLocations,
  secretPathReason,
  sensitiveTextReason,
  within,
} from './sensitive';
import { type Command, parseShellLine, type Redirect, type ShellLine } from './shellwords';

// ── read-only commands ──────────────────────────────────────────────────────

/** Checks a program's arguments (everything after its name). */
type ArgCheck = (args: string[]) => boolean;

const anyArgs: ArgCheck = () => true;

/** Exactly one argument, one of these (`node -v`). */
const oneOf =
  (...allowed: string[]): ArgCheck =>
  (args) =>
    args.length === 1 && allowed.includes(args[0]);

/** Passes unless some argument is one of the forbidden options (see isOption). */
const noneOf =
  (...forbidden: string[]): ArgCheck =>
  (args) =>
    !args.some((arg) => forbidden.some((option) => isOption(arg, option)));

/**
 * Whether `arg` is `option`: written out, with a value (`--output=x`), abbreviated (git and getopt accept any
 * unambiguous prefix, so `--out` is `--output`), or for a one-letter option, inside a cluster (`-ao` has `-o`).
 */
function isOption(arg: string, option: string): boolean {
  if (arg === option || arg.startsWith(`${option}=`)) return true;
  if (option.startsWith('--')) {
    const name = arg.split('=')[0];
    return name.length > 2 && name.startsWith('--') && option.startsWith(name);
  }
  if (/^-[a-zA-Z]$/.test(option)) return /^-[^-]/.test(arg) && arg.includes(option[1]);
  return false;
}

/**
 * `date` that only prints: `+FORMAT`, and options that pick the zone, the format or the moment shown (`-r 0`). A
 * plain argument (`date 0101`) sets the clock, and so does `-s`; anything else is left to the human.
 */
function dateOnlyPrints(args: string[]): boolean {
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg.startsWith('+') || ['-u', '-R', '-j', '--utc', '--universal', '--rfc-email'].includes(arg)) continue;
    if (/^(-I|--iso-8601|--rfc-3339)/.test(arg)) continue;
    if (['-r', '-v', '-d', '--date', '--reference'].includes(arg) && args[i + 1] !== undefined) {
      i++;
      continue;
    }
    return false;
  }
  return true;
}

/** `git branch` options that only list. A name, `-m`, `-d` or `--edit-description` changes branches. */
const BRANCH_LISTING = new Set([
  ...['-a', '-r', '-v', '-vv', '-l', '--list', '--all', '--remotes', '--verbose', '--show-current'],
  ...['--merged', '--no-merged', '--contains', '--no-contains', '--color', '--no-color'],
]);

/** git subcommands that only read. Options before the subcommand (`git -c core.pager=…`) are never safe. */
const GIT_READ_ONLY = new Map<string, ArgCheck>([
  ['status', anyArgs],
  ['diff', noneOf('--output')], // --output writes the patch to a file
  ['log', noneOf('--output')],
  ['show', noneOf('--output')],
  ['branch', (args) => args.every((a) => BRANCH_LISTING.has(a) || /^--(no-)?(merged|contains)=/.test(a))],
  ['remote', (args) => args.length === 0 || oneOf('-v', '--verbose')(args)],
  ['rev-parse', anyArgs],
  ['ls-files', anyArgs],
  ['blame', anyArgs],
]);

/**
 * Programs that only read, so they run without asking, each with a check for the options that would run
 * code or write files. `env` and `printenv` are left out on purpose: they print API keys into the model's
 * context.
 */
const READ_ONLY = new Map<string, ArgCheck>([
  ...['cat', 'df', 'du', 'echo', 'grep', 'head', 'ls', 'pwd', 'stat', 'tail', 'uname', 'wc', 'which', 'whoami'].map(
    (program): [string, ArgCheck] => [program, anyArgs],
  ),
  ['date', dateOnlyPrints],
  ['file', noneOf('-C', '--compile')], // writes a compiled magic file
  ['tree', noneOf('-o', '-R')], // -o writes its output to a file; -R writes 00Tree.html in every directory
  ['rg', noneOf('--pre', '--hostname-bin')], // both run a program: on every file, or to find the host name
  ['find', noneOf('-exec', '-execdir', '-ok', '-okdir', '-delete', '-fprint', '-fprint0', '-fprintf', '-fls')],
  ['git', ([subcommand, ...args]) => GIT_READ_ONLY.get(subcommand)?.(args) ?? false],
  ['node', oneOf('-v', '--version')],
  [
    'npm',
    ([sub, ...args]) =>
      sub === 'ls' ||
      (sub === 'view' && noneOf('--registry', '--userconfig')(args)) || // a registry of the model's choosing
      (!args.length && (sub === '-v' || sub === '--version')),
  ],
  ['python', oneOf('--version')],
  ['python3', oneOf('--version')],
  ['uv', oneOf('--version')],
  ['ollama', ([sub]) => sub === 'list' || sub === 'ps' || sub === 'show'],
]);

const isReadOnly = ([program, ...args]: string[]) => READ_ONLY.get(program)?.(args) ?? false;

/** Patterns that always need a human, even in auto mode. */
const DANGEROUS: [RegExp, string][] = [
  // Options may come after the files (`rm x -rf`), but not past the end of the command.
  [/\brm\s(?:[^;&|\n]*\s)?-(?:-recursive|-force|\w*[rRf])/, 'recursive/forced delete'],
  [/\b(sudo|doas)\b/, 'sudo'],
  [
    /\bgit\s+(push|reset\s+--hard|clean\s+-\w*f|checkout\s+--\s|branch\s+-D|rebase)/,
    'destructive or outward git command',
  ],
  [/\b(curl|wget)\b[^|]*\|\s*(ba|z)?sh\b/, 'pipes a download into a shell'],
  [/\b(mkfs|dd\s+if=|shutdown|reboot|launchctl|diskutil)\b/, 'system-level command'],
  [/\bchmod\s+-R\b|\bchown\b/, 'permission change'],
  [/\b(npm|pnpm|yarn)\s+publish\b/, 'publishes a package'],
  [/>\s*\/(etc|usr|System|Library)\//, 'writes to a system path'],
  [/\bkill(all)?\b/, 'kills processes'],
];

/** The programs DANGEROUS is about: with a variable among their words, quail can't rule a pattern out. */
const DANGER_PROGRAMS = new Set([
  ...['rm', 'sudo', 'doas', 'git', 'curl', 'wget', 'mkfs', 'dd', 'shutdown', 'reboot', 'launchctl', 'diskutil'],
  ...['chmod', 'chown', 'npm', 'pnpm', 'yarn', 'kill', 'killall'],
]);

/** Why a command with a variable in it may be dangerous: the variable could be the program, or the flag. */
function unresolvedDanger(line: ShellLine): string | undefined {
  for (const { argv, unresolved } of line.commands) {
    if (!unresolved) continue;
    if (/[$`]/.test(argv[0])) return `runs a program named by a variable (${argv[0]}), so quail can't tell what runs`;
    if (DANGER_PROGRAMS.has(argv[0]))
      return `runs ${argv[0]} with a variable in it, so quail can't rule out a dangerous form`;
  }
  if (line.redirects.some((r) => r.unresolved && r.operator.includes('>')))
    return "writes to a file named by a variable, so quail can't tell where it goes";
}

/** Programs that run whatever comes in on their input when they are given no script. */
const SHELL_PROGRAMS = new Set(['sh', 'bash', 'zsh', 'dash', 'ksh', 'ash', 'fish', 'csh', 'tcsh']);
const INTERPRETERS = new Set(['python', 'python3', 'node', 'perl', 'ruby']);

/** `… | sh`, `… | bash -s`, `… | python3`: a command that runs its input as code. */
function runsItsInput([program, ...args]: string[]): boolean {
  if (!SHELL_PROGRAMS.has(program) && !INTERPRETERS.has(program)) return false;
  // A script or a file. For a shell `-e`, `-v` and `-x` are only errexit, verbose and trace: it still reads its input.
  const scriptFlags = SHELL_PROGRAMS.has(program) ? ['-c'] : ['-c', '-e'];
  if (args.some((a) => !a.startsWith('-') || scriptFlags.includes(a))) return false;
  const versionQuery = SHELL_PROGRAMS.has(program) ? /^--(version|help)$/ : /^(--version|--help|-[vVh])$/;
  return !(args.length === 1 && versionQuery.test(args[0]));
}

/**
 * Text on an opaque line that can hide a path or a command from the reader: substitutions, `$IFS` tricks, `~` in any
 * form (`~user`, `~+`), `eval`, changing folder before a relative path, and here-strings. Ordinary redirects and pipes
 * (`npm test 2>&1 | tail -20`) have none of these.
 */
const HIDING: [RegExp, string][] = [
  [/\$\(|`|\$\{|\$IFS\b/, 'uses a substitution, so quail cannot see what it runs or touches'],
  [/(^|[\s=:<>|;&(])~/, 'uses ~ in a redirection or substitution, so quail cannot see which file it touches'],
  [/(^|[\s;&|(){}])(eval|cd|pushd|popd)(?=$|[\s;&|(){}])/, 'changes folder or builds code, so quail cannot follow it'],
  [/\bgit\b[^;&|\n]*\s-C(\s|$)/, 'runs git in another folder, so quail cannot follow it'],
  [/<<</, 'feeds a here-string to a command'],
];

/**
 * Whether a command may run without asking (`safe`), and why it needs a human even in auto mode (`danger`).
 * Safe means exactly one statement, on a line the reader can see through (not opaque), whose program is in
 * READ_ONLY and passes its check.
 *
 * Danger is checked in layers, each failing closed:
 * - the DANGEROUS patterns, on the whole line and on every command in it (nested, unwrapped and brace-expanded), and
 *   any command among DANGER_PROGRAMS with a variable in it;
 * - with `cwd`, the paths its words name (commandPathReason);
 * - a textual backstop: the line names a secret or a file that runs later (sensitiveTextReason), a command runs its
 *   input as code (`| sh`), or an opaque line has something in it that can hide a path or a command (HIDING).
 */
export function classifyCommand(cmd: string, cwd?: string): { safe: boolean; danger?: string } {
  const line = parseShellLine(cmd);
  const danger =
    DANGEROUS.find(([pattern]) => line.texts.some((text) => pattern.test(text)))?.[1] ??
    unresolvedDanger(line) ??
    (cwd === undefined ? undefined : commandPathReason(line, cwd)) ??
    sensitiveTextReason(cmd) ??
    (line.commands.some((c) => runsItsInput(c.argv)) ? 'runs its input as code' : undefined) ??
    (line.opaque ? HIDING.find(([pattern]) => pattern.test(cmd))?.[1] : undefined);
  if (danger) return { safe: false, danger };
  return { safe: !line.opaque && line.statements.length === 1 && isReadOnly(line.statements[0].argv) };
}

// ── paths a command touches ─────────────────────────────────────────────────

/** Where a word could point, relative to cwd, with `~` and `$HOME` expanded. */
interface WordPath {
  path: string;
  /** Only the start is known: the word goes on with a glob or an expansion (`~/.s*`, `~/$X`). */
  partial: boolean;
}

/** Characters after which the shell may put anything in a word. */
const UNKNOWN_FROM = /[*?[{$`]/;

/**
 * The paths a word could name: itself, the value in `--opt=value` or `NAME=value`, and either one without a leading
 * `@` (curl's `-d @file` and `-F key=@file` upload the file).
 */
function wordPaths(word: string, cwd: string): WordPath[] {
  const eq = word.indexOf('=');
  const words = eq > 0 ? [word, word.slice(eq + 1)] : [word];
  const candidates = words.flatMap((w) => (w.startsWith('@') ? [w, w.slice(1)] : [w]));
  const found: WordPath[] = [];
  for (const candidate of candidates) {
    const expanded = candidate.replace(/^(~(?=\/|$)|\$HOME\b|\$\{HOME\})/, homedir());
    const unknown = expanded.search(UNKNOWN_FROM);
    const known = unknown < 0 ? expanded : expanded.slice(0, unknown);
    if (!known) continue; // `$X/…`: can't say where it leads
    found.push({ path: resolve(cwd, known), partial: unknown >= 0 });
  }
  return found;
}

/** A partly known path that could still turn into one of these (`~/.s*` could be `~/.ssh`). */
const couldBe = (prefix: string, paths: string[]) =>
  paths.some((p) => p.toLowerCase().startsWith(prefix.toLowerCase()) || within(p.toLowerCase(), prefix.toLowerCase()));

/** Programs that read every file under a folder they are given (grep only when told to recurse). */
const RECURSIVE_READERS = new Set(['rg', 'ag', 'ack', 'find', 'tar', 'zip', 'rsync', 'scp']);
const GREPS = new Set(['grep', 'egrep', 'fgrep', 'zgrep']);

/** grep's ways to recurse: `-r`, `-R`, `-rn`, `--recursive`, `-d recurse`, `-drecurse`, `--directories=recurse`. */
function grepRecurses(args: string[]): boolean {
  return args.some(
    (a, i) =>
      /^-[a-zA-Z]*[rR]/.test(a) ||
      /^--(dereference-)?recursive$|^--directories=recurse$/.test(a) ||
      ((a === '-d' || a === '--directories') && args[i + 1] === 'recurse'),
  );
}

function readsRecursively([program, ...args]: string[]): boolean {
  if (RECURSIVE_READERS.has(program)) return true;
  if (GREPS.has(program)) return grepRecurses(args);
  if (program === 'cp') return args.some((a) => /^-[a-zA-Z]*[rRa]/.test(a) || a === '--recursive' || a === '--archive');
  return false;
}

/** Redirections that write their file. `>&` and `<&` with a number only copy a file descriptor. */
const writesTo = ({ operator, target }: Redirect) =>
  operator.includes('>') && !((operator === '>&' || operator === '<&') && /^(\d+|-)$/.test(target));

/** `git config KEY VALUE` and the like, which write git's config (hooksPath, aliases, filters run programs). */
function writesGitConfig([program, ...args]: string[]): boolean {
  if (program !== 'git') return false;
  let i = 0;
  while (i < args.length && args[i].startsWith('-')) i += /^-[cC]$/.test(args[i]) ? 2 : 1;
  if (args[i] !== 'config') return false;
  const rest = args.slice(i + 1);
  const reads = ['--get', '--get-all', '--get-regexp', '--get-urlmatch', '--list', '-l', 'get', 'list'];
  if (rest.some((a) => reads.includes(a))) return false;
  return (
    rest.filter((a) => !a.startsWith('-')).length > 1 ||
    rest.some((a) => /^--(unset|add|replace|rename|remove|edit)|^-e$/.test(a))
  );
}

/** Why writing `abs` runs later, judged on its real path relative to the project, or as it is when outside. */
function writeRunsLaterReason(abs: string, cwd: string): string | undefined {
  const root = realRoot(cwd);
  for (const form of new Set([abs, realTarget(abs) ?? abs])) {
    const reason = runsLaterReason(within(root, form) ? relative(root, form) : form);
    if (reason) return reason;
  }
}

/**
 * Why a command needs a human in every mode because of the paths it names: it reads a secret location
 * (`cat ~/.ssh/id_rsa`, `grep -r . ~/.ssh`, `rg key ~`), or it writes a file that runs later outside the sandbox
 * (`echo x > .git/hooks/pre-commit`, `cp x .husky/`, `git config core.hooksPath x`). Every word of every command
 * counts for secrets, nested and unwrapped ones included. For writes it is every redirection's file, and every
 * word of a command that isn't read-only, since quail can't know which of its arguments it writes. The lists and
 * the path rules are the file tools' own, from sensitive.ts.
 */
export function commandPathReason(line: ShellLine, cwd: string): string | undefined {
  const secrets = secretLocations().flatMap((l) => [l.path, l.real]);
  const projectFiles = RUNS_LATER_NAMES.map((name) => join(resolve(cwd), name));
  const words = [...line.commands.flatMap((c) => c.argv), ...line.redirects.map((r) => r.target)];
  for (const word of words)
    for (const { path, partial } of wordPaths(word, cwd)) {
      const reason = partial
        ? couldBe(path, secrets) && `may read a secret location (${word})`
        : secretPathReason(path, cwd);
      if (reason) return reason;
    }

  for (const command of line.commands.filter(({ argv }) => readsRecursively(argv))) {
    const folders = command.argv.slice(1).flatMap((w) => wordPaths(w, cwd));
    for (const { path, partial } of [...folders, { path: resolve(cwd), partial: false }]) {
      const reason = partial ? undefined : searchSecretReason(path, cwd);
      if (reason) return reason;
    }
  }

  const writeReason = (word: string) => {
    for (const { path, partial } of wordPaths(word, cwd)) {
      const reason = partial
        ? couldBe(path, projectFiles) && `may write a file that runs later (${word})`
        : writeRunsLaterReason(path, cwd);
      if (reason) return reason;
    }
  };
  for (const redirect of line.redirects.filter(writesTo)) {
    const reason = writeReason(redirect.target);
    if (reason) return reason;
  }
  for (const forms of invocations(line.commands)) {
    const program = forms[forms.length - 1];
    if (writesGitConfig(program)) return "changes git's config, which can make git run programs (hooksPath, aliases)";
    if (isReadOnly(program)) continue;
    for (const word of forms.flat()) {
      const reason = writeReason(word);
      if (reason) return reason;
    }
  }
}

/** The forms of each invocation, outermost first (`sudo rm x`, then `rm x`). */
function invocations(commands: Command[]): string[][][] {
  const groups = new Map<number, string[][]>();
  for (const { invocation, argv } of commands) groups.set(invocation, [...(groups.get(invocation) ?? []), argv]);
  return [...groups.values()];
}

/** Where a path really is (see realTarget), or the path itself when that can't be worked out. */
const realish = (p: string) => realTarget(resolve(p)) ?? resolve(p);

/** Folders under home that sandboxed commands may write: package-manager caches and toolchain stores. */
const CACHE_DIRS = [
  ...['.npm', '.cache', '.pnpm-store', 'Library/Caches', 'Library/pnpm', '.bun', '.cargo/registry', '.cargo/git'],
  ...['go/pkg', '.gradle', '.m2', '.yarn', '.local/share/pnpm', '.local/share/uv', '.rustup', '.node-gyp', '.deno'],
  ...['.pyenv', '.config/yarn'],
];

/** Whether `p` is inside (or is) `root`, ignoring case as the macOS disk does. */
const inside = (root: string, p: string) => within(root.toLowerCase(), p.toLowerCase());

/**
 * The PATH folders a sandboxed command must not write, by real path: every absolute PATH entry inside an area the
 * sandbox lets it write, since a program planted there would later run outside the sandbox whenever its name is
 * typed. A missing entry counts too (the command could create it). The project's own package-manager folders
 * (`node_modules/.bin`, an activated `.venv/bin` or `venv/bin`) stay writable: installs fill them, and they only run in
 * that project, from code the model can already edit. Folders that outlive the project (`~/.bun/bin`) and a plain
 * `bin/` stay protected. Relative entries are
 * skipped: they name a different folder in every directory, so no rule can cover them.
 */
/** Package-manager bin folders inside the project that installs must be able to write (see protectedPathDirs). */
const PROJECT_TOOL_BINS = /\/(?:node_modules\/\.bin|\.?venv\/bin)$/;

export function protectedPathDirs(writable: string[], project: string): string[] {
  const entries = (process.env.PATH ?? '').split(':').filter((entry) => entry.startsWith('/'));
  const dirs = new Set<string>();
  for (const dir of entries.map(realish)) {
    if (!writable.some((area) => inside(area, dir))) continue;
    if (inside(project, dir) && PROJECT_TOOL_BINS.test(dir)) continue;
    dirs.add(dir);
  }
  return [...dirs];
}

/**
 * The folders above each protected PATH folder that the sandbox lets a command write. They are denied as literals:
 * files can still be made inside them, but they can't be renamed or replaced, which would swap in a new PATH folder.
 */
function writableAncestors(dirs: string[], writable: string[]): string[] {
  const found = new Set<string>();
  for (const dir of dirs)
    for (let up = dirname(dir); ; up = dirname(up)) {
      if (writable.some((area) => inside(area, up))) found.add(up);
      if (up === dirname(up)) break;
    }
  return [...found];
}

/**
 * macOS Seatbelt profile: everything is allowed except file writes outside the project, temp directories and common
 * package-manager caches, and writes to PATH folders inside those (protectedPathDirs). Network stays on (installs
 * need it). Seatbelt applies the last rule that matches, so the PATH denials come after the allow list.
 */
export function sandboxProfile(cwd: string): string {
  const project = realish(cwd);
  const writable = [
    project,
    realish(tmpdir()),
    '/private/tmp',
    '/private/var/folders',
    ...CACHE_DIRS.map((d) => realish(join(homedir(), d))),
  ];
  const q = (p: string) => JSON.stringify(p);
  const pathDirs = protectedPathDirs(writable, project);
  const denied = [
    ...pathDirs.map((p) => `(subpath ${q(p)})`),
    ...writableAncestors(pathDirs, writable).map((p) => `(literal ${q(p)})`),
  ];
  const denyPath = denied.length ? `\n(deny file-write*\n  ${denied.join('\n  ')})` : '';
  return `(version 1)
(allow default)
(deny file-write*)
(allow file-write*
  ${writable.map((p) => `(subpath ${q(p)})`).join('\n  ')}
  (literal "/dev/null") (literal "/dev/zero") (literal "/dev/dtracehelper")
  (regex #"^/dev/tty") (regex #"^/dev/fd/"))${denyPath}`;
}

/**
 * Why a folder can't be the project for sandboxed auto mode: the sandbox lets commands write anywhere in the project,
 * so with home (or a folder holding it, `/`, or a top-level folder such as /Users) that is nearly everything. It
 * refuses the folders checkpoints refuse to snapshot, compared by real path too. Undefined for a project folder.
 */
export function sandboxRootProblem(cwd: string): string | undefined {
  const home = realish(homedir());
  const forms = [resolve(cwd), realish(cwd)];
  const tooBroad = (p: string) => p === '/' || p.split('/').length <= 2 || inside(p, home);
  if (!forms.some(tooBroad)) return;
  const where = forms.some((p) => p.toLowerCase() === home.toLowerCase())
    ? 'your home folder'
    : `${resolve(cwd)}, a folder above your projects`;
  return `Auto mode won't run commands unasked in ${where}: the sandbox lets commands write anywhere in the project folder, so here they could change almost anything. Run quail in a project folder (cd into it first), or approve each command yourself.`;
}

export const canSandbox = process.platform === 'darwin';

// ── stopping commands ───────────────────────────────────────────────────────

/** How long a stopped command gets to exit after SIGTERM before its whole process group gets SIGKILL. */
export const KILL_GRACE_MS = 2000;

/** Process groups sent SIGTERM whose SIGKILL is still to come, so quail's exit can hand them to a reaper. */
const pendingKills = new Map<number, NodeJS.Timeout>();
/** Groups already handed to an exit reaper. */
const reaped = new Set<number>();
/** Process groups of foreground run_command calls still running. */
const foregroundGroups = new Set<number>();

function signalGroup(pgid: number, signal: NodeJS.Signals): boolean {
  try {
    process.kill(-pgid, signal);
    return true;
  } catch {
    return false;
  }
}

/**
 * Stop a command's whole process group: SIGTERM now, then SIGKILL after the grace period, so a child that traps or
 * ignores SIGTERM can't outlive the stop. The timer is unref'd, so it never keeps quail running; if quail exits first,
 * killAllJobs hands the group to a reaper. False when the group is already gone.
 */
export function stopProcessGroup(pgid: number, graceMs = KILL_GRACE_MS): boolean {
  if (!signalGroup(pgid, 'SIGTERM')) return false;
  if (pendingKills.has(pgid)) return true;
  const timer = setTimeout(() => {
    pendingKills.delete(pgid);
    signalGroup(pgid, 'SIGKILL');
  }, graceMs);
  timer.unref();
  pendingKills.set(pgid, timer);
  return true;
}

/**
 * A detached `sh` that outlives quail and SIGKILLs these process groups after the grace period. Spawning is
 * synchronous, so this works from an `exit` handler, where timers and promises no longer run.
 */
function spawnReaper(pgids: number[], graceMs = KILL_GRACE_MS) {
  const targets = pgids.map((pgid) => `-${pgid}`).join(' ');
  try {
    spawn('/bin/sh', ['-c', `sleep ${graceMs / 1000}; kill -s KILL -- ${targets} 2>/dev/null`], {
      detached: true,
      stdio: 'ignore',
    }).unref();
  } catch {
    // No shell to reap with: kill now rather than leave the groups running.
    for (const pgid of pgids) signalGroup(pgid, 'SIGKILL');
  }
}

/** Start a shell command in its own process group (so the whole tree can be killed). */
function spawnShell(command: string, cwd: string, sandboxed: boolean) {
  const shell = process.env.SHELL || '/bin/bash';
  const [bin, args] = sandboxed
    ? ['/usr/bin/sandbox-exec', ['-p', sandboxProfile(cwd), shell, '-c', command]]
    : [shell, ['-c', command]];
  return spawn(bin, args, {
    cwd,
    detached: true,
    env: { ...process.env, CI: '1', FORCE_COLOR: '0', NO_COLOR: '1', PAGER: 'cat', GIT_PAGER: 'cat' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

const SANDBOX_HINT =
  '\n[sandbox: auto mode only allows writes inside the project, temp and cache folders. Ask the user to run this, or turn off auto mode.]';

// ── background jobs ─────────────────────────────────────────────────────────

export interface Job {
  id: number;
  command: string;
  cwd: string;
  pid?: number;
  out: string;
  /** Output already returned to the model by `jobs output`. */
  readTo: number;
  started: number;
  exitCode?: number | null;
  /** The model has been told that the job ended. */
  reported: boolean;
  sandboxed: boolean;
}

const jobs = new Map<number, Job>();
let nextJobId = 1;

export const listJobs = () => [...jobs.values()];
export const runningJobs = () => listJobs().filter((j) => j.exitCode === undefined);

export function startJob(command: string, cwd: string, sandboxed: boolean): Job {
  const child = spawnShell(command, cwd, sandboxed);
  const job: Job = {
    id: nextJobId++,
    command,
    cwd,
    pid: child.pid,
    out: '',
    readTo: 0,
    started: Date.now(),
    reported: false,
    sandboxed,
  };
  const onData = (d: Buffer) => {
    job.out += d.toString();
    if (job.out.length > 400_000) {
      const cut = job.out.length - 200_000;
      job.out = job.out.slice(cut);
      job.readTo = Math.max(0, job.readTo - cut);
    }
  };
  child.stdout.on('data', onData);
  child.stderr.on('data', onData);
  child.on('error', (e) => {
    job.out += `\nFailed to start: ${e.message}`;
    job.exitCode = 127;
  });
  child.on('close', (code, sig) => {
    job.exitCode = code ?? (sig ? 128 : 1);
  });
  jobs.set(job.id, job);
  return job;
}

export function killJob(id: number): boolean {
  const j = jobs.get(id);
  if (!j || j.exitCode !== undefined || !j.pid) return false;
  return stopProcessGroup(j.pid);
}

/**
 * Stop every running job and foreground command because quail is leaving. Safe to call from an `exit` handler: the
 * SIGKILL that follows the grace period comes from a detached reaper, since quail's own timers never fire once it
 * exits. Calling it twice doesn't start a second reaper for the same groups.
 */
export function killAllJobs() {
  const groups = new Set<number>(pendingKills.keys());
  for (const timer of pendingKills.values()) clearTimeout(timer);
  pendingKills.clear();
  const live = [...runningJobs().map((j) => j.pid), ...foregroundGroups];
  for (const pgid of live)
    if (pgid && !reaped.has(pgid) && signalGroup(pgid, 'SIGTERM')) {
      reaped.add(pgid);
      groups.add(pgid);
    }
  if (groups.size) spawnReaper([...groups]);
}
process.once('exit', killAllJobs);

/** Jobs that finished since the model last heard about them (marks them reported). */
export function takeJobNotices(): string[] {
  const out: string[] = [];
  for (const j of jobs.values()) {
    if (j.exitCode === undefined || j.reported) continue;
    j.reported = true;
    out.push(
      `Background job #${j.id} (\`${j.command}\`) exited with code ${j.exitCode}. Use jobs output ${j.id} to see its output.`,
    );
  }
  return out;
}

const jobLine = (j: Job) =>
  `#${j.id} ${j.exitCode === undefined ? 'running' : `exited ${j.exitCode}`} · ${Math.round((Date.now() - j.started) / 1000)}s · ${j.command}`;

export const jobsTool = defineTool({
  name: 'jobs',
  description:
    'Manage background commands started with run_command background=true: list them, read new output, or kill one.',
  schema: z.object({
    action: z.enum(['list', 'output', 'kill']).describe('list | output | kill'),
    id: z.number().optional().describe('Job number (for output and kill)'),
  }),
  risk: 'safe',
  label: (a) => `${a.action}${a.id ? ` #${a.id}` : ''}`,
  async run({ action, id }) {
    if (action === 'list') {
      const all = listJobs();
      return {
        output: all.length ? all.map(jobLine).join('\n') : 'No background jobs.',
        summary: `${runningJobs().length} running`,
      };
    }
    const j = id !== undefined ? jobs.get(id) : runningJobs().at(-1);
    if (!j)
      return {
        output: `No job ${id ?? ''}. Jobs: ${
          listJobs()
            .map((x) => `#${x.id}`)
            .join(', ') || 'none'
        }`,
        isError: true,
        summary: 'no such job',
      };
    if (action === 'kill') {
      const ok = killJob(j.id);
      return {
        output: ok ? `Stopped job #${j.id}.` : `Job #${j.id} is not running.`,
        summary: ok ? 'stopped' : 'not running',
      };
    }
    const fresh = j.out.slice(j.readTo);
    j.readTo = j.out.length;
    if (j.exitCode !== undefined) j.reported = true;
    let body = truncate(fresh.trim(), 12000) || '(no new output)';
    if (j.sandboxed && /Operation not permitted|Read-only file system/.test(fresh)) body += SANDBOX_HINT;
    return {
      output: `${body}\n[${jobLine(j)}]`,
      summary: `${fresh.trim() ? fresh.trim().split('\n').length : 0} new lines · ${j.exitCode === undefined ? 'running' : `exit ${j.exitCode}`}`,
    };
  },
});

export const runCommandTool = defineTool({
  name: 'run_command',
  description:
    'Run a shell command in the working directory and return its output. Use for tests, builds, git, and installing deps. Set background=true for servers and watchers that keep running; then use the jobs tool to read their output.',
  schema: z.object({
    command: z.string().describe('The shell command'),
    timeout_sec: z.number().optional().describe('Timeout in seconds (default 120)'),
    background: z.boolean().optional().describe('Keep running in the background (dev servers, watchers)'),
  }),
  risk: (a) => (classifyCommand(a.command).safe ? 'safe' : 'exec'),
  alwaysAsk: (a, ctx) => classifyCommand(a.command, ctx.cwd).danger,
  label: (a) => (a.background ? `${a.command} &` : a.command),
  async run({ command, timeout_sec = 120, background }, ctx) {
    const sandboxed = !!ctx.sandbox && canSandbox;
    // Fails closed: approvalFor already asks in such a folder, so this only catches a caller that skipped it.
    const rootProblem = sandboxed ? sandboxRootProblem(ctx.cwd) : undefined;
    if (rootProblem) return { output: rootProblem, isError: true, summary: 'not run: not a project folder' };
    if (background) {
      const job = startJob(command, ctx.cwd, sandboxed);
      // Give it a moment so the model sees startup errors or the "listening on" line.
      const until = Date.now() + 3000;
      while (
        Date.now() < until &&
        job.exitCode === undefined &&
        !/listening|ready|started|localhost:\d+|http:\/\//i.test(job.out)
      )
        await new Promise((r) => setTimeout(r, 100));
      const first = job.out.trim();
      job.readTo = job.out.length;
      const state = job.exitCode === undefined ? 'running' : `exited with code ${job.exitCode}`;
      if (job.exitCode !== undefined) job.reported = true;
      return {
        output: `Started background job #${job.id} (${state}).${first ? `\nOutput so far:\n${truncate(first, 4000)}` : ''}\nRead more with jobs action=output id=${job.id}; stop it with action=kill.`,
        isError: job.exitCode !== undefined && job.exitCode !== 0,
        summary: `job #${job.id} · ${state}${sandboxed ? ' · sandboxed' : ''}`,
        display: first ? first.split('\n').slice(-6).join('\n') : undefined,
      };
    }
    return new Promise((resolve) => {
      const child = spawnShell(command, ctx.cwd, sandboxed);
      let out = '';
      let killedFor = '';
      let lastProgress = 0;
      const onData = (d: Buffer) => {
        out += d.toString();
        if (out.length > 2_000_000) out = out.slice(-1_000_000);
        // Show the latest output line while it runs (at most a few times a second).
        const now = Date.now();
        if (ctx.progress && now - lastProgress > 200) {
          // eslint-disable-next-line no-control-regex
          const line = out
            .slice(-2000)
            .replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '')
            .split(/[\r\n]+/)
            .map((l) => l.trim())
            .filter(Boolean)
            .at(-1);
          if (line) {
            lastProgress = now;
            ctx.progress(line.slice(0, 200));
          }
        }
      };
      child.stdout.on('data', onData);
      child.stderr.on('data', onData);
      const pgid = child.pid;
      if (pgid) foregroundGroups.add(pgid);
      const kill = (why: string) => {
        killedFor = why;
        if (pgid) stopProcessGroup(pgid);
      };
      const timer = setTimeout(() => kill(`timed out after ${timeout_sec}s`), timeout_sec * 1000);
      const onAbort = () => kill('interrupted');
      ctx.signal.addEventListener('abort', onAbort, { once: true });
      child.on('error', (e) => {
        clearTimeout(timer);
        if (pgid) foregroundGroups.delete(pgid);
        ctx.signal.removeEventListener('abort', onAbort);
        resolve({ output: `Failed to start: ${e.message}`, isError: true });
      });
      child.on('close', (code) => {
        clearTimeout(timer);
        if (pgid) foregroundGroups.delete(pgid);
        ctx.signal.removeEventListener('abort', onAbort);
        // No truncation here: the session caps every tool result and keeps the full output in a scratch file.
        let body = out.trim() || '(no output)';
        if (sandboxed && code !== 0 && /Operation not permitted|Read-only file system/.test(out)) body += SANDBOX_HINT;
        const status = killedFor ? `[${killedFor}]` : `[exit ${code}]`;
        const lines = out.trim() ? out.trim().split('\n').length : 0;
        resolve({
          output: `${body}\n${status}`,
          isError: !!killedFor || code !== 0,
          summary: `${killedFor || `exit ${code}`} · ${lines} lines${sandboxed ? ' · sandboxed' : ''}`,
          display: out.trim() ? out.trim().split('\n').slice(-8).join('\n') : undefined,
        });
      });
    });
  },
});
