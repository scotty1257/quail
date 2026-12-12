import { accessSync, constants, existsSync, realpathSync, statSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { basename, dirname, join, relative, resolve, sep } from 'node:path';
import { z } from 'zod';
import { realRoot, realTarget, within } from '../pathutil';
import {
  canSandbox,
  type Offline,
  sandboxBlocksWrite,
  sandboxRootProblem,
  signalGroup,
  spawnReaper,
  spawnSandboxed,
  stopProcessGroup,
  takePendingKills,
} from '../sandbox';
import { defineTool, truncate } from './registry';
import { type SandboxBlock, sandboxDenial, sandboxHint } from './sandboxdenial';
import {
  RUNS_LATER_NAMES,
  readTaintReason,
  runsLaterReason,
  searchSecretReason,
  secretLocations,
  secretPathReason,
  secretTextReason,
  sensitiveTextReason,
} from './sensitive';
import { cdHint, hasBackgroundAmpersand, serverHint, setupHints } from './setuphints';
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

/** Whether one command's words only read (`tail -8`, `grep x`): what the session's rerun prefixes let through. */
export const isReadOnlyCommand = (argv: string[]) => isReadOnly(argv);

/**
 * `rm` with a recursive or forced option. Options may come after the files (`rm x -rf`), but not past the end of the
 * command. recoverableDelete can explain it away for files quail can restore.
 */
const RM_FORCED = /\brm\s(?:[^;&|\n]*\s)?-(?:-recursive|-force|\w*[rRf])/;

/** Patterns that always need a human, even in auto mode. */
const DANGEROUS: [RegExp, string][] = [
  [RM_FORCED, 'recursive/forced delete'],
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

/**
 * git's global options that take their value in the next word (`git -C dir push`, `git --git-dir x push`). Any other
 * global option is one word (`--no-pager`, `--git-dir=x`, `-P`), so the word after it is the subcommand.
 */
const GIT_VALUE_OPTIONS = new Set(['-C', '-c', '--git-dir', '--work-tree', '--namespace', '--super-prefix']);

/**
 * The subcommand of a git command and the words after it, skipping git's global options. The DANGEROUS patterns need
 * the subcommand right after `git`, so `git --no-pager push` slipped past them; this reads the words instead.
 */
function gitSubcommand(argv: string[]): { subcommand: string; args: string[] } | undefined {
  if (argv[0] !== 'git') return;
  let i = 1;
  while (i < argv.length && argv[i].startsWith('-')) i += GIT_VALUE_OPTIONS.has(argv[i]) ? 2 : 1;
  if (i >= argv.length) return;
  return { subcommand: argv[i], args: argv.slice(i + 1) };
}

/** `git checkout` options that take their value in the next word: `-b x` names a new branch, so `x` is not a path. */
const CHECKOUT_VALUE_OPTIONS = new Set(['-b', '-B', '--orphan']);

/** The non-option words of a git command's args, up to a `--`, skipping the value of each option in `valueOptions`. */
function positionalWords(args: string[], valueOptions: Set<string>): string[] {
  const words: string[] = [];
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--') break;
    if (valueOptions.has(args[i])) i++;
    else if (!args[i].startsWith('-')) words.push(args[i]);
  }
  return words;
}

/** A word that names a file rather than a branch: `./a`, `../a`, or one ending in an extension (`src/a.ts`). */
const looksLikePath = (word: string) => /^\.\.?\//.test(word) || /\.[A-Za-z0-9]{1,8}$/.test(word);

/**
 * Whether `git checkout` throws away uncommitted work: it forces past local changes, or it takes paths (a `--` with a
 * word after it, a `.`, two words, or one that looks like a file). `git checkout main` and `git checkout -b x` only
 * switch or create a branch, so they stay as they are.
 */
function checkoutDiscards(args: string[]): boolean {
  // `-p` picks hunks to discard; the rest force past local changes or name every path.
  if (args.some((a) => ['-f', '--force', '-p', '--patch', '.'].includes(a))) return true;
  const dashes = args.indexOf('--');
  if (dashes !== -1 && dashes < args.length - 1) return true;
  const words = positionalWords(args, CHECKOUT_VALUE_OPTIONS);
  return words.length > 1 || (words.length === 1 && looksLikePath(words[0]));
}

/**
 * Whether `git restore` can discard uncommitted work. Only `--staged` without `--worktree` is safe: it unstages and
 * leaves the files as they are.
 */
const restoreDiscards = (args: string[]) =>
  !(args.some((a) => a === '--staged' || a === '-S') && !args.some((a) => a === '--worktree' || a === '-W'));

/** Whether a git command is one of the DANGEROUS git subcommands, with the same flags, however its global options sit. */
function isDestructiveGit(argv: string[]): boolean {
  const git = gitSubcommand(argv);
  if (!git) return false;
  const { subcommand, args } = git;
  switch (subcommand) {
    case 'push':
    case 'rebase':
      return true;
    case 'reset':
      return args.includes('--hard') || args.includes('--merge');
    case 'clean':
      return args.some((a) => /^-\w*f/.test(a) || a === '--force');
    case 'checkout':
      return checkoutDiscards(args);
    case 'restore':
      return restoreDiscards(args);
    case 'stash':
      return args[0] === 'clear' || args[0] === 'drop';
    case 'switch':
      return args.some((a) => ['-f', '--force', '--discard-changes'].includes(a));
    case 'branch':
      return args.includes('-D');
    default:
      return false;
  }
}

/** The hint for a foreground command that timed out with a `&` in it: the backgrounded part holds the output open. */
const AMPERSAND_HINT =
  'A command ending in & keeps running and holds the output open, so quail waited for the timeout. Run it with background=true and read it with the jobs tool.';

/** The package managers whose `publish` uploads a package, whatever options come before it. */
const PACKAGE_MANAGERS = new Set(['npm', 'pnpm', 'yarn']);

/**
 * The danger of a command the DANGEROUS patterns can't see: a git subcommand behind global options, and `find -delete`
 * (the same as `rm -rf`, but nothing in its words says `rm`). Reads each command's words, so the regexes stay a backstop.
 */
function argvDanger(line: ShellLine): string | undefined {
  for (const { argv } of line.commands) {
    if (isDestructiveGit(argv)) return 'destructive or outward git command';
    if (argv[0] === 'find' && argv.includes('-delete')) return 'recursive/forced delete';
    // Any word, not only the one after the program: `npm -w pkg publish` publishes too.
    if (PACKAGE_MANAGERS.has(argv[0]) && argv.includes('publish')) return 'publishes a package';
  }
}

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

/**
 * How a program that runs code reads its command line. Given no script and no option that names the code or a runner,
 * it runs whatever comes in on its input. `code` matches such an option: the code is in the argument, where the other
 * checks read it (`-c`, `node -e`, `perl -ne`), or the program runs something it names (`python -m pytest`,
 * `node --test`). `takesValue` lists options whose next word is their value, not a script (`bash -o pipefail`,
 * `node -r dotenv/config`).
 */
interface CodeRunner {
  code: RegExp;
  takesValue: string[];
  /** The only argument when all it does is print its version or help. */
  versionQuery: RegExp;
}

const SHELL: CodeRunner = {
  code: /^-[a-zA-Z]*c[a-zA-Z]*$/, // `-c`, and clusters such as `-ec` or `-lc`
  takesValue: ['-o', '+o', '-O', '+O', '--rcfile', '--init-file'],
  versionQuery: /^--(version|help)$/,
};
const versionQuery = /^(--version|--help|-[vVh])$/;

const CODE_RUNNERS = new Map<string, CodeRunner>([
  ...['sh', 'bash', 'zsh', 'dash', 'ksh', 'ash', 'fish', 'csh', 'tcsh'].map((s): [string, CodeRunner] => [s, SHELL]),
  ...['python', 'python3'].map((p): [string, CodeRunner] => [
    p,
    { code: /^-[cm]/, takesValue: ['-W', '-X', '-Q'], versionQuery },
  ]),
  [
    'node',
    {
      code: /^(-[ecp]+|--(eval|print|check|test|run)(=.*)?)$/,
      takesValue: ['-r', '--require', '--import', '--loader', '--experimental-loader', '-C', '--conditions'],
      versionQuery,
    },
  ],
  ['perl', { code: /^-[a-zA-Z]*[eE]$/, takesValue: ['-I', '-M', '-m'], versionQuery }],
  ['ruby', { code: /^-[a-zA-Z]*e$/, takesValue: ['-I', '-r'], versionQuery }],
]);

/**
 * `… | sh`, `… | bash -s`, `node < x.js`: a program that runs its input as code, because it was given no script.
 * Only a line that feeds the command input can give it code this way (ShellLine.feedsInput), since run_command starts
 * every command with no input of its own.
 */
function runsItsInput([program, ...args]: string[]): boolean {
  const runner = CODE_RUNNERS.get(program);
  if (!runner) return false;
  if (args.length === 1 && runner.versionQuery.test(args[0])) return false;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (runner.code.test(arg)) return false;
    if (runner.takesValue.includes(arg)) i++;
    else if (!/^[-+]/.test(arg)) return false; // a script or a file
  }
  return true;
}

/** Builtins that change the shell's folder, after which quail can't tell where a relative path leads. */
const FOLDER_CHANGERS = new Set(['cd', 'pushd', 'popd', 'chdir']);

/**
 * A leading `cd DIR &&` or `cd DIR;` written plainly: no quotes, `~`, `$`, globs or options, and one folder. Small
 * models put `cd <project> &&` in front of most commands.
 */
const LEADING_CD = /^[ \t]*cd[ \t]+([\w./@%+,:=][\w./@%+,:=-]*)[ \t]*(?:&&|;)(?![;&|])/;

/**
 * Where the rest of the line runs when it starts with a plain `cd` into the project: the folder's real path, and the
 * line after the `cd`. Undefined when there is no such `cd`, or it leads anywhere else: outside the project (by real
 * path, so a symlink out doesn't count), or to a folder that doesn't exist.
 */
function leadingCd(cmd: string, root: string): { cwd: string; rest: string } | undefined {
  const match = LEADING_CD.exec(cmd);
  if (!match) return;
  const target = resolve(root, match[1]);
  let real: string;
  try {
    if (!statSync(target).isDirectory()) return;
    real = realpathSync.native(target);
  } catch {
    return;
  }
  if (!within(realRoot(root), real)) return;
  return { cwd: real, rest: cmd.slice(match[0].length) };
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
 * The inner command of a line that is exactly `sh -c '<inner>'` or `bash -c '<inner>'`, else undefined. Single quotes
 * pass `<inner>` to the shell unchanged, so the wrapper runs exactly what `<inner>` says. Only that plain shape is
 * trusted: double quotes, a backslash, a newline or a control character could change the text before it runs, and
 * anything before `sh` or after the closing quote means the line is more than one command.
 */
export function shellWrapped(cmd: string): string | undefined {
  return SHELL_WRAPPED.exec(cmd)?.[1];
}

const SHELL_WRAPPED = /^[ \t]*(?:sh|bash)[ \t]+-c[ \t]+'([^'\\\n\x00-\x1f\x7f]*)'[ \t]*$/;

/**
 * Whether a command may run without asking (`safe`), and why it needs a human even in auto mode (`danger`).
 * Safe means a line the reader can see through (not opaque for a reason a quiet redirect can't explain), whose
 * statements are all in READ_ONLY and are joined only by pipes: `git log --oneline | head -5` and
 * `ls -la 2>/dev/null` are safe, while `ls; cat a` and `cat a > b` are not.
 *
 * Danger is checked in layers, each failing closed:
 * - the DANGEROUS patterns, on the whole line and on every command in it (nested, unwrapped and brace-expanded), and
 *   any command among DANGER_PROGRAMS with a variable in it;
 * - with `cwd`, the paths its words name (commandPathReason);
 * - a textual backstop: the line names a secret or a file that runs later (sensitiveTextReason), a command runs its
 *   input as code (`| sh`, `node < x.js`), a command changes folder, or an opaque line has something in it that can
 *   hide a path or a command (HIDING).
 *
 * With `cwd`, a leading plain `cd` into the project (`cd sub && npm test`) is read as where the rest runs, and the
 * rest goes through every layer from that folder, with path rules still judged against the project at `cwd`.
 */
export function classifyCommand(cmd: string, cwd?: string, o: DeleteOptions = {}): { safe: boolean; danger?: string } {
  const inner = cwd === undefined ? undefined : shellWrapped(cmd);
  if (inner !== undefined && cwd !== undefined && leadingCd(inner, cwd)) return classifyCommand(inner, cwd, o);
  const start = cwd === undefined ? undefined : leadingCd(cmd, cwd);
  return start ? classifyLine(start.rest, start.cwd, cwd, o) : classifyLine(cmd, cwd, cwd, o);
}

/** What classifyCommand needs to know about checkpoints: whether a delete can be undone (see ToolContext). */
export interface DeleteOptions {
  deleteRecoverable?: (paths: string[]) => boolean;
}

/** Names that are never deleted automatically, whatever the checkpoints say: git's history and quail's own state. */
const PROTECTED_NAMES = new Set(['.git', '.quail']);

/** The words an rm command deletes: its arguments that aren't options, and everything after a literal `--`. */
function rmOperands(args: string[]): string[] {
  const dashes = args.indexOf('--');
  const options = dashes === -1 ? args : args.slice(0, dashes);
  const after = dashes === -1 ? [] : args.slice(dashes + 1);
  return [...options.filter((a) => !a.startsWith('-')), ...after];
}

/** Plain operand characters: no glob, `~`, `$`, quote, space or backslash, so quail knows exactly which path it names. */
const PLAIN_OPERAND = /^[A-Za-z0-9._/@%+,:=-]+$/;

/**
 * The real path an rm operand (relative to `cwd`) deletes, inside the project at `root`, or undefined when it can't be
 * worked out, names the project itself, or is a folder `.git`/`.quail`. A symlink is followed, so one that leads out
 * of the project is refused. A name that doesn't exist yet resolves through its parent folder.
 */
function deletedPath(operand: string, cwd: string, root: string): string | undefined {
  if (!PLAIN_OPERAND.test(operand) || operand.split('/').includes('..')) return;
  const abs = resolve(cwd, operand);
  const real = existsSync(abs) ? realTarget(abs) : parentRealPath(abs);
  if (real === undefined) return;
  const top = realRoot(root);
  if (!within(top, real) || real === top) return;
  if (
    relative(top, real)
      .split(sep)
      .some((name) => PROTECTED_NAMES.has(name))
  )
    return;
  return real;
}

/** The real path of a path that doesn't exist: its parent's real path, then its own name. */
function parentRealPath(abs: string): string | undefined {
  const parent = realTarget(dirname(abs));
  return parent === undefined ? undefined : join(parent, basename(abs));
}

/**
 * Whether every `rm` in the line deletes only project files that `recoverable` says can be undone, so its RM_FORCED
 * danger can be left out. It must be a plain `rm` the line states itself: a wrapper (`sh -c`, `xargs`, `sudo`,
 * `find -exec`, `command`) that holds an `rm -rf` keeps the danger, and so does a line quail can't read in full,
 * a glob, a variable, or a path that leads outside the project through a symlink or `..`.
 */
function recoverableDelete(
  line: ShellLine,
  cwd: string,
  root: string,
  recoverable: (paths: string[]) => boolean,
): boolean {
  if (line.opaqueOther) return false;
  const forced = line.commands.filter((c) => RM_FORCED.test(c.raw) || RM_FORCED.test(c.argv.join(' ')));
  if (!forced.length || forced.some((c) => c.argv[0] !== 'rm')) return false;
  const paths: string[] = [];
  for (const { argv, unresolved } of line.commands) {
    if (argv[0] !== 'rm') continue;
    const operands = rmOperands(argv.slice(1));
    if (unresolved || !operands.length) return false;
    for (const operand of operands) {
      const real = deletedPath(operand, cwd, root);
      if (real === undefined) return false;
      paths.push(real);
    }
  }
  return recoverable(paths);
}

/** classifyCommand for `cmd` run in `cwd`, inside the project at `root`. */
function classifyLine(cmd: string, cwd: string | undefined, root: string | undefined, o: DeleteOptions) {
  const line = parseShellLine(cmd);
  // Only the RM_FORCED pattern is skipped, and only when every rm in the line is a recoverable project delete.
  const rmExplained =
    !!o.deleteRecoverable &&
    cwd !== undefined &&
    root !== undefined &&
    recoverableDelete(line, cwd, root, o.deleteRecoverable);
  const danger =
    DANGEROUS.find(
      ([pattern]) => !(rmExplained && pattern === RM_FORCED) && line.texts.some((text) => pattern.test(text)),
    )?.[1] ??
    argvDanger(line) ??
    unresolvedDanger(line) ??
    (cwd === undefined ? undefined : commandPathReason(line, cwd, root)) ??
    sensitiveTextReason(cmd) ??
    (line.feedsInput && line.commands.some((c) => runsItsInput(c.argv)) ? 'runs its input as code' : undefined) ??
    (line.commands.some((c) => FOLDER_CHANGERS.has(c.argv[0]))
      ? 'changes folder, so quail cannot follow the paths after it (cd into the project is fine)'
      : undefined) ??
    (line.opaque ? HIDING.find(([pattern]) => pattern.test(cmd))?.[1] : undefined);
  if (danger) return { safe: false, danger };
  // Every stage must only read, and the line may join them with `|` alone. A redirection only counts against the
  // line when it isn't one of the quiet forms (opaqueOther is false for `2>&1` and `>/dev/null`).
  return {
    safe:
      !line.opaqueOther &&
      // `~` names a home path the reader can't check without a cwd, so a pipeline that uses one still asks.
      !/(^|[\s=:<>|;&(])~/.test(cmd) &&
      line.statements.length > 0 &&
      line.connectors.every((c) => c === '|') &&
      line.statements.every((s) => isReadOnly(s.argv)),
  };
}

// ── paths a command touches ─────────────────────────────────────────────────

/** Where a word could point, relative to cwd, with `~` and `$HOME` expanded. */
interface WordPath {
  path: string;
  /** Only the start is known: the word goes on with a glob or an expansion (`~/.s*`, `~/$X`). */
  partial: boolean;
  /** The known part as written, `~` expanded but `..` kept (see physicalPath). */
  known: string;
}

/**
 * Where `known` leads from `cwd` as the kernel walks it: each `..` goes up from where the symlinks before it really
 * lead, so `node_modules/pkg/../../x` ends beside the package's real folder, not in the project. resolve() would
 * cancel the `..` by name.
 */
function physicalPath(cwd: string, known: string): string {
  let p = known.startsWith('/') ? '/' : (realTarget(resolve(cwd)) ?? resolve(cwd));
  for (const part of known.split('/')) {
    if (!part || part === '.') continue;
    p = part === '..' ? dirname(realTarget(p) ?? p) : join(p, part);
  }
  return p;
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
    found.push({ path: resolve(cwd, known), partial: unknown >= 0, known });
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
 * the path rules are the file tools' own, from sensitive.ts. Words resolve against `cwd`; the project they are
 * judged against (a `.env` outside it, a hook inside it) is `root`, which differs after a leading `cd`.
 */
function commandPathReason(line: ShellLine, cwd: string, root = cwd): string | undefined {
  const secret = commandSecretReason(line, cwd, root);
  if (secret) return secret;
  const projectFiles = [...new Set([cwd, root])].flatMap((dir) =>
    RUNS_LATER_NAMES.map((name) => join(resolve(dir), name)),
  );

  const writeReason = (word: string) => {
    for (const { path, partial } of wordPaths(word, cwd)) {
      const reason = partial
        ? couldBe(path, projectFiles) && `may write a file that runs later (${word})`
        : writeRunsLaterReason(path, root);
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

/**
 * Why a command reads a secret location through the paths its words name: any word of any command or redirection
 * (`cat ~/.ssh/id_rsa`, `~/.s*`), or a folder a recursive reader walks that holds one (`grep -r . ~`).
 */
function commandSecretReason(line: ShellLine, cwd: string, root: string): string | undefined {
  const secrets = secretLocations().flatMap((l) => [l.path, l.real]);
  const words = [...line.commands.flatMap((c) => c.argv), ...line.redirects.map((r) => r.target)];
  for (const word of words)
    for (const { path, partial } of wordPaths(word, cwd)) {
      const reason = partial
        ? couldBe(path, secrets) && `may read a secret location (${word})`
        : secretPathReason(path, root);
      if (reason) return reason;
    }

  for (const command of line.commands.filter(({ argv }) => readsRecursively(argv))) {
    const folders = command.argv.slice(1).flatMap((w) => wordPaths(w, cwd));
    for (const { path, partial } of [...folders, { path: resolve(cwd), partial: false }]) {
      const reason = partial ? undefined : searchSecretReason(path, root);
      if (reason) return reason;
    }
  }
}

/** Names of environment variables that usually hold a secret (`$OPENAI_API_KEY`, `${GH_TOKEN}`). */
const SECRET_VARIABLE = /\$\{?([A-Za-z_][A-Za-z0-9_]*)/g;
const SECRET_NAME = /KEY|TOKEN|SECRET|PASS|CRED|AUTH/i;
/** How inline code reads the environment, in the languages INLINE_CODE runs. */
const CODE_READS_ENV = /process\.env|os\.environ|getenv|ENV\[|Deno\.env/;

/** Whether one command prints the environment: `printenv`, `env` with nothing to run, `set`, `export -p`, `declare`. */
function printsEnvironment([program, ...args]: string[]): boolean {
  const options = args.every((a) => a.startsWith('-'));
  if (program === 'printenv') return true;
  if (program === 'env') return args.every((a) => a.startsWith('-') || /^[A-Za-z_][A-Za-z0-9_]*=/.test(a));
  if (program === 'set') return args.length === 0;
  if (program === 'export' || program === 'declare' || program === 'typeset') return options;
  return false;
}

/** Why a command line shows the model environment variables, where API keys often are, or undefined. */
function environmentTaint(line: ShellLine, cmd: string): string | undefined {
  const printer = line.commands.find((c) => printsEnvironment(c.argv));
  if (printer) return `${printer.argv[0]}, which prints environment variables`;
  for (const m of cmd.matchAll(SECRET_VARIABLE)) if (SECRET_NAME.test(m[1])) return `$${m[1]}`;
  if (line.commands.some((c) => runsInlineCode(c.argv)) && CODE_READS_ENV.test(cmd))
    return 'inline code that reads environment variables';
}

/**
 * What a command line put in front of the model that it should not send out, for the egress guard: it reads a
 * secret (the same path checks and text backstop classifyCommand asks about), it shows environment variables
 * (environmentTaint), or a word names a file or folder outside the project, a `.env` file, or a path quail can't
 * follow (readTaintReason). Every argument of every command counts, nested and unwrapped ones included, and so does
 * every redirection that reads; a word whose end is a glob or an expansion counts by the part that is known
 * (`cat ~/notes/*`). Program names and `/dev/…` don't count. A leading `cd` into the project is followed as
 * classifyCommand does. `scratch` is this session's scratch folder (see readTaintReason). A word that is exactly the
 * file the line first writes with a here-doc (heredocScript), or a file `owns` says this conversation wrote, doesn't
 * count as outside the project; a secret or an environment file still does. A log that the line's first command writes
 * with `>` and a later statement reads back counts as the line's own too (outputLog).
 */
export function commandReadTaint(
  cmd: string,
  cwd: string,
  scratch?: string,
  owns?: (real: string) => boolean,
): string | undefined {
  const start = leadingCd(cmd, cwd);
  const here = start?.cwd ?? cwd;
  const rest = start?.rest ?? cmd;
  const line = parseShellLine(rest);
  const secret = commandSecretReason(line, here, cwd) ?? secretTextReason(cmd);
  if (secret) return `ran a command that reads secrets (${secret})`;
  const env = environmentTaint(line, cmd);
  if (env) return `ran a command that reads environment variables (${env}), where API keys often are`;
  // Matched on the whole line: a leading `cd … &&` would make the write conditional.
  const script = heredocScript(cmd);
  if (!script) {
    // A log the line's own first command writes with `>` is that command's output (outputLog). A leading `cd` makes
    // the line's writer and reader depend on the folder, so only a line without one may count it.
    const log = start ? undefined : outputLog(line);
    if (!log) return wordsReadTaint(line, here, cwd, { scratch, owns });
    return wordsReadTaint(line, here, cwd, {
      scratch,
      owns,
      script: { word: log, mine: (real) => ownsScript(real, log, here) },
    });
  }
  // The first line and the body run before or while the file is written (an unquoted body's `$(cat PATH)` sees the
  // old file), and even a quoted body is the script that runs next (`sh /tmp/x.sh` after `cat /etc/hosts` in it), so
  // their words get the full check and only the lines after the terminator may count the script as the line's own.
  const writing = parseShellLine(`${script.head}\n${script.body}`);
  const mine = (real: string) => ownsScript(real, script.path, cwd);
  return (
    wordsReadTaint(writing, here, cwd, { scratch, owns }) ??
    wordsReadTaint(parseShellLine(script.after), here, cwd, { scratch, owns, script: { word: script.path, mine } })
  );
}

/**
 * The file a line's first statement writes its output to with a plain `>` or `&>`, when a later statement runs after
 * it (`npm run dev > /tmp/vite.log 2>&1 & sleep 3; cat /tmp/vite.log`), or undefined. Such a log holds only what that
 * line's own command printed, so reading it back doesn't reach outside the project. Anything that could make the
 * writer something else gives undefined: a second writer or an append, a read of the file on the line, a pipe, a
 * writer nested in another command (`sh -c '… > x'`), a folder change or a variable that moves folders, a file name
 * quail can't read exactly, or a line it can't parse.
 */
function outputLog(line: ShellLine): string | undefined {
  if (line.statements.length < 2) return;
  // A pipe starts the reader alongside the writer, so it can read the old file before the `>` empties it.
  if (line.connectors.includes('|')) return;
  if (line.texts.some((text) => FOLDER_VARIABLE.test(text))) return;
  if (line.commands.some((c) => FOLDER_CHANGERS.has(programName(c.argv[0] ?? '')))) return;
  // One command per statement: a writer nested in another command isn't the statement's own output.
  if (new Set(line.commands.map((c) => c.invocation)).size !== line.statements.length) return;
  if (line.redirects.some((r) => r.operator === '>>' || r.operator === '&>>')) return;
  const writers = line.redirects.filter((r) => (r.operator === '>' && (r.fd ?? '1') === '1') || r.operator === '&>');
  if (writers.length !== 1) return;
  const [writer] = writers;
  const { target, unresolved } = writer;
  if (unresolved || !/^[A-Za-z0-9._/-]+$/.test(target)) return;
  if (line.redirects.some((r) => r.operator === '<' && r.target === target)) return;
  if (!line.statements[0].raw.includes('>')) return;
  // The quiet forms that a later statement may keep: `2>&1` and `>/dev/null`.
  const writesLater = line.statements.slice(1).some((s) => s.raw.replace(/2>&1|>\/dev\/null/g, '').includes('>'));
  if (writesLater) return;
  // Every plain `>` to a file makes the parser call the line opaque, so that flag can't tell the writer from a real
  // opaque part (a substitution, a group). Take the writer out of the whole line and parse what is left.
  const operator = writer.operator === '&>' ? '&>' : '>';
  const escaped = target.replace(/\./g, '\\.');
  // texts[0] is the whole line as written. The target must end at a blank or a separator: a stray `\r` ends a word for
  // quail but not for the shell, so there the writer stays in and the line stays opaque.
  const writerAt = new RegExp(`(^|[^0-9&])(${operator})[ \\t]*${escaped}(?=[ \\t\\n;&|]|$)`);
  const bare = line.texts[0].replace(writerAt, '$1 ');
  return parseShellLine(bare).opaqueOther ? undefined : target;
}

/** What wordsReadTaint needs besides the line. */
interface WordsTaintOptions {
  scratch?: string;
  owns?: (real: string) => boolean;
  /** A word spelled exactly `word` whose real path passes `mine` doesn't count (see heredocScript). */
  script?: { word: string; mine: (real: string) => boolean };
}

/**
 * The read taint of a parsed line's words: every argument of every command and every redirection that reads, as
 * commandReadTaint describes. Undefined when every word stays in the project, or names a file the conversation owns.
 */
function wordsReadTaint(line: ShellLine, here: string, cwd: string, o: WordsTaintOptions): string | undefined {
  const { scratch, owns, script } = o;
  const words = [
    ...line.commands.flatMap((c) => c.argv.slice(1).map((w) => ({ w, search: readsRecursively(c.argv) }))),
    ...line.redirects.filter((r) => !writesTo(r)).map((r) => ({ w: r.target, search: false })),
  ];
  for (const { w, search } of words) {
    const isScript = script !== undefined && w === script.word;
    const owned = (real: string) => (isScript && script.mine(real)) || !!owns?.(real);
    for (const word of wordPaths(w, here)) {
      const { partial } = word;
      const lexical = !/(^|\/)\.\.(\/|$)/.test(word.known);
      const path = lexical ? word.path : physicalPath(here, word.known);
      if (path === '/dev' || path.startsWith('/dev/')) continue;
      if (!partial && !existsSync(path)) continue;
      const read = readTaintReason(path, cwd, { search: search || partial, scratch, lexical, owns: owned });
      if (read) return `ran a command that reads ${read}`;
    }
  }
}

// ── a script the line writes itself ─────────────────────────────────────────

/**
 * The one shape of line that writes a file before running it which quail trusts, the one small models use to debug:
 * `cat > PATH <<DELIM` (or `cat >PATH`, `<< 'DELIM'`, `<<"DELIM"`, `cat <<DELIM > PATH`) as the very first thing on
 * the line, ending its first line. PATH is a plain word: no quotes, `~`, `$`, backslash, glob or space.
 */
const HEREDOC_WRITE =
  /^cat (?:> ?([A-Za-z0-9._/-]+) << ?(?:'([A-Za-z_]\w*)'|"([A-Za-z_]\w*)"|([A-Za-z_]\w*))|<< ?(?:'([A-Za-z_]\w*)'|"([A-Za-z_]\w*)"|([A-Za-z_]\w*)) > ?([A-Za-z0-9._/-]+))\n/;

/** Control characters other than a newline: a `\r` or a tab can end a word or a line for quail but not the shell. */
const CONTROL = /[\x00-\x09\x0b-\x1f\x7f]/;

/** A line of the shape heredocScript trusts, split where the shell runs it. */
interface HeredocScript {
  /** The file the first line writes, as written. */
  path: string;
  /** The first line, without its newline. */
  head: string;
  /** The body and the terminator line. */
  body: string;
  /** The lines after the terminator. */
  after: string;
}

/**
 * The file `cmd` writes with a here-doc before anything else runs, when the line has exactly the trusted shape
 * (HEREDOC_WRITE, then the body, then a line that is the delimiter byte for byte, then any other lines), and
 * nothing outside the body holds a control character. Later words that are this PATH byte for byte read only what
 * the line itself wrote (`node /tmp/debug.mjs` after `cat > /tmp/debug.mjs <<'EOF' … EOF`), however old the file
 * was. Anything else is undefined: deciding from the text what a general line does was too easy to fool (quoted
 * `set -C`, a quoted `~`, an alias defined earlier, a stray `\r`), so this matcher recognises one shape and nothing
 * more. The body isn't looked at here; commandReadTaint checks its words fully, with no ownership.
 */
function heredocScript(cmd: string): HeredocScript | undefined {
  const m = HEREDOC_WRITE.exec(cmd);
  if (!m) return;
  const path = m[1] ?? m[8];
  const delimiter = m[2] ?? m[3] ?? m[4] ?? m[5] ?? m[6] ?? m[7];
  const lines = cmd.slice(m[0].length).split('\n');
  const end = lines.indexOf(delimiter);
  if (end < 0) return;
  const after = lines.slice(end + 1).join('\n');
  if (CONTROL.test(m[0]) || CONTROL.test(after) || FOLDER_VARIABLE.test(cmd)) return;
  // A later `cd` (bare, it goes home) would make the same PATH word name another file.
  if (parseShellLine(after).commands.some((c) => FOLDER_CHANGERS.has(programName(c.argv[0] ?? '')))) return;
  return { path, head: m[0].slice(0, -1), body: lines.slice(0, end + 1).join('\n'), after };
}

/** Assignments that change where a path or a `cd` leads. */
const FOLDER_VARIABLE = /\b(CDPATH|HOME|PWD|OLDPWD)\+?=/;

/**
 * The system temp folders, by real path: where small models put throwaway scripts, and the folders the sandbox lets
 * a command write (sandbox.ts), so a `>` there isn't silently denied and the old file left behind. Read when called,
 * since TMPDIR can change.
 */
function tempRoots(): string[] {
  return [...new Set([tmpdir(), '/tmp', '/private/tmp', '/var/tmp'].map((p) => realTarget(p) ?? p))];
}

/**
 * Whether `real` is the real path of the file heredocScript found (`path`, from `cwd`), and a file the `>` surely
 * emptied and wrote:
 * - inside a system temp folder (tempRoots), where the sandbox allows the write; anywhere else outside the project a
 *   denied write would leave the old file (project files never taint anyway);
 * - a regular file this process owns and may write, with no other hard link that could show it. A file another user
 *   planted in a sticky temp folder can make `>` fail (Linux's fs.protected_regular).
 * What this can't see is the user's own shell setup: noclobber or a `cat` function from ~/.zshenv or an exported
 * BASH_FUNC, or a $SHELL that isn't POSIX-like. Those come only from the user's own environment.
 */
function ownsScript(real: string, path: string, cwd: string): boolean {
  if ((realTarget(resolve(cwd, path)) ?? '') !== real) return false;
  if (!tempRoots().some((root) => within(root, real))) return false;
  try {
    const st = statSync(real);
    if (!st.isFile() || st.nlink !== 1 || st.uid !== process.getuid?.()) return false;
    accessSync(real, constants.W_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * Programs that reach the network whatever their arguments: transfer tools, remote shells, DNS lookups (a name can
 * carry data out), URL openers, cloud and sync CLIs, and `npx`-style runners that download what they run.
 */
const NETWORK_PROGRAMS = new Set([
  ...['curl', 'wget', 'nc', 'ncat', 'netcat', 'socat', 'telnet', 'ftp', 'tftp', 'lftp', 'aria2c', 'http', 'https'],
  ...['xh', 'ssh', 'scp', 'sftp', 'mosh', 'dig', 'nslookup', 'host', 'ping', 'ping6', 'traceroute', 'whois'],
  ...['gh', 'aws', 'gcloud', 'gsutil', 'az', 'kubectl', 'heroku', 'vercel', 'netlify', 'fly', 'flyctl', 'firebase'],
  ...['npx', 'bunx', 'pnpx', 'mail', 'sendmail', 'mutt', 'osascript', 'open', 'xdg-open', 'lynx', 'w3m', 'links'],
  ...['elinks', 'rclone', 's3cmd', 'terraform', 'pulumi', 'tailscale'],
]);

/** Subcommands per program, from rows of (programs, subcommands) that may name a program more than once. */
function subcommandMap(rows: [string[], string[]][]): Map<string, Set<string>> {
  const map = new Map<string, Set<string>>();
  for (const [programs, subs] of rows) for (const p of programs) map.set(p, new Set([...(map.get(p) ?? []), ...subs]));
  return map;
}

/** Programs that reach the network only for some subcommands: any of their non-option words is one of these. */
const NETWORK_SUBCOMMANDS = subcommandMap([
  [['git'], ['push', 'fetch', 'pull', 'clone', 'ls-remote', 'remote', 'submodule', 'send-email', 'archive']],
  [
    ['npm', 'pnpm', 'yarn', 'bun'],
    ['install', 'i', 'ci', 'add', 'update', 'up', 'upgrade', 'publish', 'login'],
  ],
  [
    ['npm', 'pnpm', 'yarn', 'bun'],
    ['adduser', 'dlx', 'exec', 'x', 'view', 'info', 'show', 'search', 'outdated'],
  ],
  [
    ['npm', 'pnpm', 'yarn', 'bun'],
    ['audit', 'whoami', 'ping'],
  ],
  [
    ['pip', 'pip3', 'pipx', 'uv', 'poetry'],
    ['install', 'download', 'add', 'sync', 'lock', 'update', 'publish'],
  ],
  [
    ['pip', 'pip3', 'pipx', 'uv', 'poetry'],
    ['search', 'index', 'run', 'tool'],
  ],
  [['cargo'], ['install', 'publish', 'fetch', 'update', 'add', 'search', 'login']],
  [['go'], ['get', 'install', 'mod']],
  [
    ['gem', 'bundle'],
    ['install', 'push', 'fetch', 'update'],
  ],
  [
    ['brew', 'apt', 'apt-get', 'port'],
    ['install', 'upgrade', 'update', 'tap', 'fetch'],
  ],
  [
    ['docker', 'podman'],
    ['push', 'pull', 'login', 'run', 'build'],
  ],
  [['openssl'], ['s_client']],
]);

/** Programs that run inline code (`python -c`, `node -e`), which can open a connection as easily as curl. */
const INLINE_CODE = new Set(['python', 'python3', 'node', 'perl', 'ruby', 'deno', 'bun', 'php']);

/** A program's name without its folder (`/usr/bin/curl` is curl). */
const programName = (path: string) => path.split('/').pop() ?? path;

/** Whether one command runs code given on its command line (`python -c`, `node -e`, `perl -e`). */
function runsInlineCode([path, ...args]: string[]): boolean {
  const program = programName(path);
  const runner = CODE_RUNNERS.get(program);
  return INLINE_CODE.has(program) && args.some((a) => runner?.code.test(a) || /^-[ep]$|^--eval/.test(a));
}

/** Why one command (its words, program first) can send data off this machine, or undefined. */
function commandNetworkUse(argv: string[]): string | undefined {
  const [path, ...args] = argv;
  const program = programName(path);
  if (/[$`]/.test(program)) return `runs a program named by a variable (${path})`;
  if (NETWORK_PROGRAMS.has(program)) return `${program} reaches the network`;
  if (program === 'rsync' && args.some((a) => a.includes(':'))) return 'rsync to a remote host';
  if (program === 'yarn' && !args.some((a) => !a.startsWith('-'))) return 'yarn installs packages';
  const pipModule = (program === 'python' || program === 'python3') && args[0] === '-m' && args[1]?.startsWith('pip');
  const words = pipModule ? args.slice(2) : args;
  const subs = NETWORK_SUBCOMMANDS.get(pipModule ? 'pip' : program);
  const sub = subs && words.find((a) => !a.startsWith('-') && subs.has(a));
  if (sub) return `${pipModule ? 'pip' : program} ${sub} reaches the network`;
  if (runsInlineCode(argv)) return `${program} runs inline code, which can reach the network`;
}

/**
 * Why a run_command line can send data off this machine, for the egress guard: a command anywhere on the line (nested
 * and unwrapped ones included, so `xargs curl` and `sh -c 'curl …'` count) is a network program, a network
 * subcommand (`git push`, `npm install`, `pip install`), inline code, or a program named by a variable; or the line
 * names bash's `/dev/tcp/` or `/dev/udp/` sockets. A line the reader finds no command in counts too (fails closed).
 * Scripts the line runs (`node server.js`) are commandRunsCode's job.
 */
export function commandNetworkReason(cmd: string): string | undefined {
  if (/\/dev\/(tcp|udp)\//.test(cmd)) return "opens a network connection through the shell's /dev/tcp or /dev/udp";
  const line = parseShellLine(cmd);
  if (!line.commands.length && cmd.trim()) return "quail can't read this command line";
  for (const c of line.commands) {
    const why = commandNetworkUse(c.argv);
    if (why) return why;
  }
}

/** Programs that run code quail can't see: build tools, test runners and script runners. */
const CODE_PROGRAMS = new Set([
  ...['deno', 'bun', 'php', 'make', 'gmake', 'just', 'rake', 'gradle', 'gradlew', 'mvn', 'ant', 'pytest', 'tox'],
  ...['nox', 'jest', 'vitest', 'mocha', 'tsx', 'ts-node', 'dotnet', 'swift', 'cmake', 'ctest', 'java', 'Rscript'],
]);

/** Subcommands that run the project's own code or scripts. */
const CODE_SUBCOMMANDS = subcommandMap([
  [
    ['npm', 'pnpm', 'yarn', 'bun'],
    ['run', 'run-script', 'test', 't', 'start', 'restart', 'exec', 'x', 'dlx'],
  ],
  [['go'], ['run', 'test', 'generate', 'build', 'vet']],
  [['cargo'], ['run', 'test', 'build', 'bench', 'check']],
  [['uv', 'poetry', 'pipenv', 'pdm', 'hatch'], ['run']],
]);

/** Why one command runs code whose effects quail can't read off the command line, or undefined. */
function codeRunUse([path, ...args]: string[]): string | undefined {
  const program = programName(path);
  if (path.includes('/')) return `runs ${path}`;
  const runner = CODE_RUNNERS.get(program);
  if (runner) {
    if (args.length === 1 && runner.versionQuery.test(args[0])) return;
    // A shell given -c runs commands the line reader already looked into: they are on the line as well.
    if (runner === SHELL && args.some((a) => runner.code.test(a))) return;
    return `${program} runs a script or code`;
  }
  if (CODE_PROGRAMS.has(program)) return `${program} runs the project's code`;
  const subs = CODE_SUBCOMMANDS.get(program);
  const sub = subs && args.find((a) => !a.startsWith('-') && subs.has(a));
  if (sub) return `${program} ${sub} runs the project's code`;
}

/**
 * Why a run_command line runs code that could reach the network without the line saying so: an interpreter or a
 * script (`node x.js`, `python x.py`, `bash x.sh`, `./x`), a build or test tool (`make`, `pytest`), or a script runner
 * (`npm run x`, `go run`, `cargo test`). After a taint the egress guard asks about these too, except the project's own
 * test and build commands where the sandbox can cut the network off (see src/agent/egress.ts).
 */
export function commandRunsCode(cmd: string): string | undefined {
  for (const c of parseShellLine(cmd).commands) {
    const why = codeRunUse(c.argv);
    if (why) return why;
  }
}

/** The forms of each invocation, outermost first (`sudo rm x`, then `rm x`). */
function invocations(commands: Command[]): string[][][] {
  const groups = new Map<number, string[][]>();
  for (const { invocation, argv } of commands) groups.set(invocation, [...(groups.get(invocation) ?? []), argv]);
  return [...groups.values()];
}

// ── stopping commands ───────────────────────────────────────────────────────

/** Groups already handed to an exit reaper. */
const reaped = new Set<number>();
/** Process groups of foreground run_command calls still running. */
const foregroundGroups = new Set<number>();

/**
 * The environment every run_command and background job gets: no colour, no pager, CI mode. CDPATH is cleared because
 * it would send a relative `cd` somewhere other than the folder classifyCommand resolved it to. The editors are set to
 * `false` because a command has no terminal: an editor (vi, say, for `git commit` without -m) waits forever on the
 * pipe and the call only ends at its timeout. With `false` git fails at once, and its message says to use -m.
 */
const COMMAND_ENV = {
  CI: '1',
  FORCE_COLOR: '0',
  NO_COLOR: '1',
  PAGER: 'cat',
  GIT_PAGER: 'cat',
  CDPATH: '',
  GIT_EDITOR: 'false',
  VISUAL: 'false',
  EDITOR: 'false',
};

/** Whether a sandboxed command's output shows quail's sandbox blocked a write (see sandboxDenial). */
const sandboxBlockIn = (out: string, cwd: string, offline: boolean) =>
  sandboxDenial(out, (p) => sandboxBlocksWrite(cwd, p), { offline });

/**
 * What a sandboxed command's output gets after a block: the hint, or for a run cut off from the network the offline
 * note (which says why and how to let it out). `offlineNote` is added separately for any failed offline run, so it is
 * left out here when that will happen.
 */
function blockNote(block: SandboxBlock, offlineNote: string | undefined, failed: boolean): string {
  if (block.offline && offlineNote) return failed ? '' : offlineNote;
  return sandboxHint(block);
}

/** The setup hints for a command's output (see setupHints); Homebrew lines only on macOS. */
const hintsFor = (out: string) => setupHints(out, { brew: process.platform === 'darwin' }).join('');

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
  /** The job's process group was seen empty once: its pgid may be reused by an unrelated process, so never look again. */
  groupGone?: boolean;
  sandboxed: boolean;
  /** Ran with the network off after a taint: the note a failed job's output gets. */
  offline?: string;
}

const jobs = new Map<number, Job>();
let nextJobId = 1;

export const listJobs = () => [...jobs.values()];

/**
 * Whether a process group still has a live process. EPERM means one exists that quail may not signal, so it is alive
 * too; ESRCH means the group is empty.
 */
function groupAlive(pgid: number): boolean {
  try {
    process.kill(-pgid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/**
 * A job runs until its process group is gone, not until its shell exits: `server > log 2>&1 &` closes the job's pipes
 * at once, and the close event (exitCode) fires while the server keeps running. Spawned detached, so the group is the
 * job's own.
 */
function isRunning(j: Job): boolean {
  if (j.exitCode === undefined) return true;
  if (!j.pid || j.groupGone) return false;
  if (groupAlive(j.pid)) return true;
  j.groupGone = true;
  return false;
}
export const runningJobs = () => listJobs().filter(isRunning);

/** Start a background job; `offline` (set after a taint) runs a sandboxed one with the network off. */
export function startJob(command: string, cwd: string, sandboxed: boolean, offline?: Offline): Job {
  const cutOff = sandboxed ? offline : undefined;
  const { child } = spawnSandboxed(command, { cwd, sandbox: sandboxed, offline: cutOff, env: COMMAND_ENV });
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
    offline: cutOff?.note,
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

/** Stop a running job's whole process group; false when the job is not running (see isRunning). */
export function killJob(id: number): boolean {
  const j = jobs.get(id);
  if (!j || !isRunning(j) || !j.pid) return false;
  return stopProcessGroup(j.pid);
}

/**
 * Stop the background jobs started in `cwd` and drop them from the list, for a session that is done with its folder.
 * A running job's pipes keep the process alive, and its output means nothing to a later session elsewhere.
 */
export function killJobsIn(cwd: string) {
  for (const j of listJobs())
    if (j.cwd === cwd) {
      if (isRunning(j) && j.pid) stopProcessGroup(j.pid);
      jobs.delete(j.id);
    }
}

/**
 * Stop every running job and foreground command because quail is leaving. Safe to call from an `exit` handler: the
 * SIGKILL that follows the grace period comes from a detached reaper, since quail's own timers never fire once it
 * exits. Calling it twice doesn't start a second reaper for the same groups.
 */
export function killAllJobs() {
  const groups = new Set<number>(takePendingKills());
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
    if (isRunning(j) || j.reported) continue;
    j.reported = true;
    out.push(
      `Background job #${j.id} (\`${j.command}\`) exited with code ${j.exitCode}. Use jobs output ${j.id} to see its output.`,
    );
  }
  return out;
}

const jobState = (j: Job) => (isRunning(j) ? 'running' : `exited ${j.exitCode}`);

const jobLine = (j: Job) => `#${j.id} ${jobState(j)} · ${Math.round((Date.now() - j.started) / 1000)}s · ${j.command}`;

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
    const running = isRunning(j);
    if (!running) j.reported = true;
    let body = truncate(fresh.trim(), 12000) || '(no new output)';
    const blocked = j.sandboxed ? sandboxBlockIn(fresh, j.cwd, !!j.offline) : undefined;
    const failed = !running && j.exitCode !== 0;
    if (blocked) body += blockNote(blocked, j.offline, failed);
    body += hintsFor(fresh);
    if (j.offline && failed) body += j.offline;
    return {
      output: `${body}\n[${jobLine(j)}]`,
      summary: `${fresh.trim() ? fresh.trim().split('\n').length : 0} new lines · ${running ? 'running' : `exit ${j.exitCode}`}`,
    };
  },
});

/** Told to the model when a command ended with a process it started still running, which quail then stopped. */
const LEFTOVER_NOTE =
  'quail stopped a process this command left running in the background. To keep a server running, call run_command again with background=true';

export const runCommandTool = defineTool({
  name: 'run_command',
  description:
    'Run a shell command in the working directory and return its output. Use for tests, builds, git, and installing deps. Set background=true for servers and watchers that keep running; then use the jobs tool to read their output.',
  schema: z.object({
    command: z.string().describe('The shell command'),
    timeout_sec: z.number().optional().describe('Timeout in seconds (default 120)'),
    background: z.boolean().optional().describe('Keep running in the background (dev servers, watchers)'),
  }),
  // A replay has no tool context (src/ui/transcript.ts), so fall back to judging the words alone.
  risk: (a, ctx) => (classifyCommand(a.command, ctx?.cwd).safe ? 'safe' : 'exec'),
  alwaysAsk: (a, ctx) => classifyCommand(a.command, ctx.cwd, { deleteRecoverable: ctx.deleteRecoverable }).danger,
  label: (a) => (a.background ? `${a.command} &` : a.command),
  async run({ command, timeout_sec = 120, background }, ctx) {
    const sandboxed = !!ctx.sandbox && canSandbox;
    // Fails closed: approvalFor already asks in such a folder, so this only catches a caller that skipped it.
    const rootProblem = sandboxed ? sandboxRootProblem(ctx.cwd) : undefined;
    if (rootProblem) return { output: rootProblem, isError: true, summary: 'not run: not a project folder' };
    if (background) {
      const job = startJob(command, ctx.cwd, sandboxed, ctx.offline);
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
      // The start window ends early when the shell exits, so a job whose group still lives is running, not exited.
      const running = isRunning(job);
      const state = running ? 'running' : `exited with code ${job.exitCode}`;
      if (!running) job.reported = true;
      return {
        output: `Started background job #${job.id} (${state}).${first ? `\nOutput so far:\n${truncate(first, 4000)}` : ''}\nRead more with jobs action=output id=${job.id}; stop it with action=kill.`,
        isError: !running && job.exitCode !== 0,
        summary: `job #${job.id} · ${state}${sandboxed ? ' · sandboxed' : ''}`,
        display: first ? first.split('\n').slice(-6).join('\n') : undefined,
      };
    }
    return new Promise((resolve) => {
      const run = spawnSandboxed(command, {
        cwd: ctx.cwd,
        sandbox: sandboxed,
        offline: sandboxed ? ctx.offline : undefined,
        env: COMMAND_ENV,
        signal: ctx.signal,
        timeoutMs: timeout_sec * 1000,
      });
      const { child } = run;
      const stopLabel = { timeout: `timed out after ${timeout_sec}s`, abort: 'interrupted' };
      let out = '';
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
      child.on('error', (e) => {
        if (pgid) foregroundGroups.delete(pgid);
        resolve({ output: `Failed to start: ${e.message}`, isError: true });
      });
      child.on('close', (code) => {
        if (pgid) foregroundGroups.delete(pgid);
        // A process the script started with `&` partway through is still in the command's group: stop it, or it
        // outlives the command and quail, holding a port the next turn's server needs (#109). A real server belongs
        // in background=true, which runs as a job instead.
        const leftover = !run.stoppedFor && !!pgid && stopProcessGroup(pgid);
        const stopped = run.stoppedFor ? stopLabel[run.stoppedFor] : '';
        // No truncation here: the session caps every tool result and keeps the full output in a scratch file.
        let body = out.trim() || '(no output)';
        if (leftover) body += `\n[note: ${LEFTOVER_NOTE}]`;
        // Checked whatever the exit code: a pipe (`npm i -g x 2>&1 | tail`) hides a blocked command's failure.
        const offlineNote = sandboxed ? ctx.offline?.note : undefined;
        const blocked = sandboxed ? sandboxBlockIn(out, ctx.cwd, !!offlineNote) : undefined;
        if (blocked) body += blockNote(blocked, offlineNote, code !== 0);
        body += hintsFor(out);
        const server = run.stoppedFor === 'timeout' ? serverHint(out) : undefined;
        if (server) body += `\n[hint: ${server}]`;
        // The command's own `&` kept the output pipe open, so the wait was for the timeout, not for the command.
        if (run.stoppedFor === 'timeout' && hasBackgroundAmpersand(command)) body += `\n[hint: ${AMPERSAND_HINT}]`;
        const cd = code === 0 && !stopped ? cdHint(command) : undefined;
        if (cd) body += `\n[hint: ${cd}]`;
        if (offlineNote && code !== 0) body += offlineNote;
        const status = stopped ? `[${stopped}]` : `[exit ${code}]`;
        const lines = out.trim() ? out.trim().split('\n').length : 0;
        resolve({
          output: `${body}\n${status}`,
          isError: !!stopped || code !== 0 || !!blocked,
          summary: `${stopped || `exit ${code}`} · ${lines} lines${sandboxed ? ' · sandboxed' : ''}`,
          display: out.trim() ? out.trim().split('\n').slice(-8).join('\n') : undefined,
          sandboxBlocked: blocked,
        });
      });
    });
  },
});
