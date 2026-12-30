/**
 * What a shell command line does, worked out without running it: whether it is read-only, destructive, reads
 * secrets, goes online or runs code. Pure analysis with no process handling, so the safety tables can be tested on
 * their own; run_command (src/tools/shell.ts) asks here before it runs anything. Like shell.ts it fails closed: a line
 * it can't analyse is not safe.
 */
import { accessSync, constants, existsSync, lstatSync, realpathSync, statSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { basename, dirname, join, relative, resolve, sep } from 'node:path';
import { inOneLook, inTempFolder, oncePerLook, realRoot, realTarget, scratchRoots, within } from '../pathutil';
import { readSmallFile } from '../util/smallfile';
import { changesJobs, installFolders, positionals, schedulesText, showsConversations, valuesOf } from './installs';
import {
  filesNamed,
  holdsFile,
  matchesName,
  type NamedFile,
  type SecretFiles,
  THROUGH_LINKS,
  WILDCARD,
} from './namedfiles';
import { PatternWalk } from './patternwalk';
import {
  couldBeEnvFileName,
  dependencyByName,
  displayPath,
  isEnvFile,
  isNearSecret,
  isSecretFileName,
  isToolPicturePath,
  moneyTextReason,
  privateTextReason,
  quailWriteReason,
  type ReadTaintOptions,
  RUNS_LATER_NAMES,
  readTaintReason,
  runsLaterReason,
  runsLaterTextReason,
  searchSecretReason,
  secretLocations,
  secretPathReason,
  secretReadReason,
  secretsIn,
  secretTextReason,
} from './sensitive';
import {
  type Command,
  isWrapper,
  loadsFile,
  parseShellLine,
  type Redirect,
  runnableText,
  runsPackage,
  type ShellLine,
  setsVariableFirst,
  unwrapCommand,
  wrappedCommand,
} from './shellwords';
import { type FillIn, fillsIn, printsInto, SETS, STORES, STORING_BUILTINS, setsVariable } from './variables';

// ── read-only commands ──────────────────────────────────────────────────────

/** Checks a program's arguments (everything after its name). */
type ArgCheck = (args: string[]) => boolean;

const anyArgs: ArgCheck = () => true;

/** Exactly one argument, one of these (`node -v`). */
const oneOf =
  (...allowed: string[]): ArgCheck =>
  (args) =>
    args.length === 1 && allowed.includes(args[0]);

/** Whether some argument is one of these options, in any way to write it (see isOption). */
const hasOption = (args: string[], ...options: string[]) =>
  args.some((arg) => options.some((option) => isOption(arg, option)));

/** Passes unless some argument is one of the forbidden options. */
const noneOf =
  (...forbidden: string[]): ArgCheck =>
  (args) =>
    !hasOption(args, ...forbidden);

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
 * The programs of READ_ONLY that start none that the project names, whatever files it holds. These may also run outside
 * the sandbox, on a line with an install that the owner let out of it (isPlainReader).
 */
const PLAIN_READERS = new Map<string, ArgCheck>([
  ...['cat', 'df', 'echo', 'head', 'pwd', 'stat', 'tail', 'uname', 'wc', 'which', 'whoami'].map(
    (program): [string, ArgCheck] => [program, anyArgs],
  ),
  ['date', dateOnlyPrints],
  ['du', noneOf('-L')], // follows links
  ['grep', noneOf('-S')], // follows links
  ['ls', (args) => !(hasOption(args, '-L') && listsRecursively(args))], // follows links
  ['file', noneOf('-C', '--compile')], // writes a compiled magic file
  // -o writes its output to a file; -R writes 00Tree.html in every directory; -l follows links
  ['tree', noneOf('-o', '-R', '-l')],
  // The first two run a program: on every file, or to find the host name. The others follow links.
  ['rg', noneOf('--pre', '--hostname-bin', '-L', '--follow')],
  [
    'find',
    noneOf(
      ...['-exec', '-execdir', '-ok', '-okdir', '-delete', '-fprint', '-fprint0', '-fprintf', '-fls'],
      ...['-L', '-follow'], // follow links
    ),
  ],
  ['ollama', ([sub]) => sub === 'list' || sub === 'ps' || sub === 'show'],
]);

/**
 * Programs that only read, so they run without asking, each with a check for the options that would run
 * code or write files, or make it go through the links in a folder: one that the project brings can lead to what is
 * private. `env` and `printenv` are left out on purpose: they print API keys into the model's context.
 *
 * Those that are not PLAIN_READERS can start a program that the project names, and a command in the sandbox may have
 * written that there: git by its config, npm by .npmrc, and the others where they are the launcher of a version manager
 * (pyenv's .python-version, asdf's .tool-versions). They run unasked in a sandbox of their own (readingProfile in
 * src/sandbox.ts).
 */
const READ_ONLY = new Map<string, ArgCheck>([
  ...PLAIN_READERS,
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
]);

const isReadOnly = ([program, ...args]: string[]) => READ_ONLY.get(program)?.(args) ?? false;

/**
 * Whether one command's words only read and start nothing that the project names (`tail -8`, `grep x`): what may stand
 * beside an install that runs outside the sandbox (matchesRerunPrefix in src/agent/rerun.ts).
 */
export const isPlainReader = ([program, ...args]: string[]) => PLAIN_READERS.get(program)?.(args) ?? false;

/**
 * `rm` (or `grm`, GNU's by Homebrew's name) with a recursive or forced option. Options may come after the files
 * (`rm x -rf`), but not past the end of the command. explainedDelete can explain it away for scratch files and for
 * files quail can restore.
 */
const RM_FORCED = /\bg?rm\s(?:[^;&|\n]*\s)?-(?:-recursive|-force|\w*[rRf])/;

/**
 * launchctl subcommands that only print, by `man launchctl`: they change no job, setting or process. Left out on
 * purpose: `print` and `print-cache` (they show a service's environment, where a token may be), `getenv` and
 * `export` (the same), `limit` (sets a limit when given a value) and `examine` (forks launchd).
 */
const LAUNCHCTL_READS = [
  'list',
  'print-disabled',
  'blame',
  'version',
  'variant',
  'help',
  'managername',
  'manageruid',
  'managerpid',
  'error',
];

/**
 * `launchctl` anywhere in the text, unless the next word is one of LAUNCHCTL_READS written plainly and ending there.
 * Matched on the text, so a launchctl inside `sh -c '…'` or `$(…)` counts, and `launchctl` alone asks.
 */
const LAUNCHCTL_CHANGES = new RegExp(
  String.raw`\blaunchctl\b(?![ \t]+(?:${LAUNCHCTL_READS.join('|')})(?=$|[ \t;&|)\n]))`,
);

/** A plain variable, bare or in double quotes: `$PID`, `"${PID}"`. */
const PLAIN_VARIABLE = String.raw`\$(?:\w+|\{\w+\})`;

/** A word `kill -0` may be given: a pid, `--`, a plain variable (see killProbeDanger), or a quiet redirect. */
const PROBE_WORD = String.raw`(?:--|\d+|${PLAIN_VARIABLE}|"${PLAIN_VARIABLE}"|[12&]?>[ \t]*/dev/null|2>&1)`;

/**
 * `kill`, `pkill` or `killall` anywhere in the text, except `kill -0` followed only by PROBE_WORDs up to the end of
 * the command: signal 0 sends nothing, it only says whether the process is there. Every other form asks, `-s 0` and
 * a negative pid included (Linux's /bin/kill reads `-9` after `-0` as an option).
 */
const KILLS = new RegExp(
  String.raw`\b(?:pkill|killall)\b|\bkill\b(?![ \t]+-0(?:[ \t]+${PROBE_WORD})*[ \t]*(?=$|[;&|)\n]))`,
);

/** Patterns that always need a human, even in auto mode. */
const DANGEROUS: [RegExp, string][] = [
  [RM_FORCED, 'recursive/forced delete'],
  [/\b(sudo|doas)\b/, 'sudo'],
  [
    /\bgit\s+(push|reset\s+--hard|clean\s+-\w*f|checkout\s+(--\s|-B)|switch\s+-C|branch\s+-[DMCf]|update-ref|rebase)/,
    'destructive or outward git command',
  ],
  [/\b(curl|wget)\b[^|]*\|\s*(ba|z)?sh\b/, 'pipes a download into a shell'],
  [/\b(mkfs|dd\s+if=|shutdown|reboot|diskutil)\b/, 'system-level command'],
  // The sandbox lets nothing be mounted (MOUNT_RULES), nor an image be made that is mounted to fill it. hdiutil then ends
  // as if it had done it, or gives a wrong reason: only a yes gets it done.
  [/\bhdiutil\s+(?:attach|mount|unmount|create)\b/, 'system-level command'],
  [LAUNCHCTL_CHANGES, 'system-level command'],
  [/\bchmod\s+-R\b|\bchown\b/, 'permission change'],
  [/\b(npm|pnpm|yarn)\s+publish\b/, 'publishes a package'],
  // Without case: the Mac's volume finds /etc for /ETC.
  [/>\s*\/(etc|usr|System|Library)\//i, 'writes to a system path'],
  // pkill by name: `\bkill` has no word boundary inside it, and `pkill -f node` stops far more than one process.
  [KILLS, 'kills processes'],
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
export function gitSubcommand(argv: string[]): { globals: string[]; subcommand: string; args: string[] } | undefined {
  if (argv[0] !== 'git') return;
  let i = 1;
  while (i < argv.length && argv[i].startsWith('-')) i += GIT_VALUE_OPTIONS.has(argv[i]) ? 2 : 1;
  if (i >= argv.length) return;
  return { globals: argv.slice(1, i), subcommand: argv[i], args: argv.slice(i + 1) };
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

/** A version tag (`v1.2.0`, `2.0.1-rc.1`), which ends like a file name but is what you check out to look at it. */
const VERSION_TAG = /^v?\d+(\.\d+)+(-[\w.]+)?$/;

/**
 * Whether `git checkout`'s only word can be a path, whose uncommitted edits it would overwrite: a pathspec (`:/`,
 * `*.ts`), a file or folder that is there (`src`, `Makefile`), or a name that looks like a file, deleted perhaps.
 * `folder` is where git runs; without one only the look of the word is left to go on.
 */
function namesPath(word: string, folder: string | undefined): boolean {
  if (word.startsWith(':') || /[*?[]/.test(word)) return true;
  if (folder !== undefined && existsSync(resolve(folder, word))) return true;
  return looksLikePath(word) && !VERSION_TAG.test(word);
}

/** `-f` or `-p`, alone or in a cluster (`-qf`). It stops at `-b` and `-B`, whose value is the rest of the word. */
const CHECKOUT_FORCE_FLAG = /^-[^-bB]*[fp]/;

/** The same for `git switch`, where `-c` and `-C` take the value. */
const SWITCH_FORCE_FLAG = /^-[^-cC]*f/;

/** `git checkout -B x` and `git switch -C x`: a branch x that is there already is moved, as `git branch -f` does. */
const CHECKOUT_MOVES_BRANCH = /^-[^-bB]*B/;
const SWITCH_MOVES_BRANCH = /^-[^-cC]*C|^--force-c/;

/**
 * Whether `git checkout` throws away uncommitted work: it forces past local changes, or it takes paths (a `--` with a
 * word after it, a `.`, two words, or one that names a path, see namesPath). `git checkout main` and
 * `git checkout -b x` only switch or create a branch, so they stay as they are.
 */
function checkoutDiscards(args: string[], folder: string | undefined): boolean {
  // `-p` picks hunks to discard; the rest force past local changes or name every path.
  if (args.some((a) => CHECKOUT_FORCE_FLAG.test(a) || ['--force', '--patch', '.'].includes(a))) return true;
  if (args.some((a) => a.startsWith('--pathspec-from-file'))) return true;
  const dashes = args.indexOf('--');
  if (dashes !== -1 && dashes < args.length - 1) return true;
  const words = positionalWords(args, CHECKOUT_VALUE_OPTIONS);
  if (words.length !== 1) return words.length > 1;
  // The word after `-b` is the new branch, so what is left is where it starts, even if a folder has that name.
  const createsBranch = args.some((a) => CHECKOUT_VALUE_OPTIONS.has(a));
  return namesPath(words[0], createsBranch ? undefined : folder);
}

/**
 * The folder git's paths are relative to: `cwd`, moved by each `-C` and by `--work-tree`. Null when an option names a
 * folder quail can't work out (`~`, a variable).
 */
function gitFolder(globals: string[], cwd: string): string | null {
  let folder = cwd;
  for (let i = 0; i < globals.length; i++) {
    const [option, attached] = globals[i].split(/=(.*)/s);
    if (option !== '-C' && option !== '--work-tree') {
      if (GIT_VALUE_OPTIONS.has(option) && attached === undefined) i++;
      continue;
    }
    const value = attached ?? globals[++i] ?? '';
    if (/^~|[$`]/.test(value)) return null;
    folder = resolve(folder, value);
  }
  return folder;
}

/**
 * Whether `git restore` can discard uncommitted work. Only `--staged` without `--worktree` is safe: it unstages and
 * leaves the files as they are.
 */
const restoreDiscards = (args: string[]) =>
  !(args.some((a) => a === '--staged' || a === '-S') && !args.some((a) => a === '--worktree' || a === '-W'));

/**
 * Whether `git branch` can leave commits on no branch: `-D` deletes one that isn't merged, and `-f`, `-M` and `-C`
 * overwrite one that exists.
 */
const branchDropsCommits = (args: string[]) =>
  args.some((arg) => ['-D', '-M', '-C', '-f', '--force'].some((option) => isOption(arg, option)));

/** Whether a git command is one of the DANGEROUS git subcommands, with the same flags, however its global options sit. */
function isDestructiveGit(argv: string[], cwd: string | undefined): boolean {
  const git = gitSubcommand(argv);
  if (!git) return false;
  const { globals, subcommand, args } = git;
  switch (subcommand) {
    case 'push':
    case 'rebase':
    case 'update-ref': // it only moves, makes or deletes branches and tags
      return true;
    case 'reset':
      return args.includes('--hard') || args.includes('--merge');
    case 'clean':
      return args.some((a) => /^-\w*f/.test(a) || a === '--force');
    case 'checkout': {
      if (args.some((a) => CHECKOUT_MOVES_BRANCH.test(a))) return true;
      const folder = cwd === undefined ? undefined : gitFolder(globals, cwd);
      if (folder !== null) return checkoutDiscards(args, folder);
      // A folder quail can't work out: the flags still count, and any word could be a file in it.
      return checkoutDiscards(args, undefined) || positionalWords(args, CHECKOUT_VALUE_OPTIONS).length > 0;
    }
    case 'restore':
      return restoreDiscards(args);
    case 'stash':
      return args[0] === 'clear' || args[0] === 'drop';
    case 'switch':
      if (args.some((a) => SWITCH_MOVES_BRANCH.test(a))) return true;
      return args.some((a) => SWITCH_FORCE_FLAG.test(a) || ['--force', '--discard-changes'].includes(a));
    case 'worktree': // `add -B x` moves a branch as checkout does; `remove` needs -f when the tree holds uncommitted work
      if (args[0] === 'remove') return args.some((a) => /^-f+$/.test(a) || isOption(a, '--force'));
      return args[0] === 'add' && args.some((a) => CHECKOUT_MOVES_BRANCH.test(a));
    case 'branch':
      return branchDropsCommits(args);
    default:
      return false;
  }
}

/** The hint for a foreground command that timed out with a `&` in it: the backgrounded part holds the output open. */
export const AMPERSAND_HINT =
  'A command ending in & keeps running and holds the output open, so quail waited for the timeout. Run it with background=true and read it with the jobs tool.';

/** The package managers whose `publish` uploads a package, whatever options come before it. */
const PACKAGE_MANAGERS = new Set(['npm', 'pnpm', 'yarn']);

/**
 * What a command prints from the macOS keychain or a CLI's login, as a short phrase, or undefined. These read the same
 * secrets as `~/Library/Keychains` and `~/.config/gh`, which ask, but name no path: `security find-generic-password -w`
 * (and `-g`, which prints the password on stderr), `security dump-keychain -d`, `gh auth token`, `gh auth status
 * --show-token` and `git credential fill`. Without `-w` or `-g` the security commands print only attributes.
 */
function secretPrinter(argv: string[]): string | undefined {
  const program = (argv[0] ?? '').split('/').pop();
  const args = argv.slice(1);
  const flags = args.filter((a) => /^-[A-Za-z]+$/.test(a));
  if (program === 'security') {
    const sub = args.find((a) => !a.startsWith('-'));
    if ((sub === 'find-generic-password' || sub === 'find-internet-password') && flags.some((f) => /[wg]/.test(f)))
      return `security ${sub}`;
    if (sub === 'dump-keychain' && flags.some((f) => f.includes('d'))) return 'security dump-keychain -d';
    return;
  }
  if (program === 'gh') {
    const auth = args.indexOf('auth');
    if (auth < 0) return;
    const sub = args[auth + 1];
    if (sub === 'token') return 'gh auth token';
    if (sub === 'status' && args.some((a) => a === '-t' || a === '--show-token')) return 'gh auth status --show-token';
    return;
  }
  if (program === 'git' && args.includes('credential') && args.includes('fill')) return 'git credential fill';
}

/** A word that is the program `rm`, `unlink` or `shred` (by name, path or GNU name), alone or in a quoted script. */
const DELETER_WORD = /(^|[\s/;&|(])g?(rm|unlink|shred)(?=$|[\s;&|)])/;

/**
 * Whether `find -exec rm {} +`, `find | xargs rm` or the like: a delete whose files come from find or xargs, so it has
 * no `-r` or `-f` for RM_FORCED to see yet removes everything find lists, gitignored files that /rewind can't restore
 * included. Any word after the exec action (find) or after xargs that is a deleting program counts, so `sh -c 'rm "$1"'`
 * and `xargs -0 -I{} rm {}` do too; a mention in a harmless command (`xargs echo rm`) asks, which is the safe side.
 */
function deletesWhatItIsGiven(argv: string[]): boolean {
  const program = (argv[0] ?? '').split('/').pop();
  if (program === 'xargs') return argv.slice(1).some((word) => DELETER_WORD.test(word));
  if (program !== 'find') return false;
  const exec = argv.findIndex((word) => ['-exec', '-execdir', '-ok', '-okdir'].includes(word));
  return exec >= 0 && argv.slice(exec + 1).some((word) => DELETER_WORD.test(word));
}

/**
 * The danger of a command the DANGEROUS patterns can't see: a git subcommand behind global options, `find -delete`
 * (the same as `rm -rf`, but nothing in its words says `rm`), and `dd` with its files in any order. Reads each
 * command's words, so the regexes stay a backstop.
 */
function argvDanger(line: ShellLine, cwd: string | undefined): string | undefined {
  const fillIn = fillsIn(line, '.');
  for (const { argv } of line.commands) {
    if (isDestructiveGit(argv, cwd)) return 'destructive or outward git command';
    const words = argv[0] === 'find' ? argv.flatMap((word) => fillIn(word) ?? [word]) : argv; // `x=-delete; find src $x`
    if (argv[0] === 'find' && words.includes('-delete')) return 'recursive/forced delete';
    if (deletesWhatItIsGiven(words)) return 'recursive/forced delete';
    const secret = secretPrinter(argv);
    if (secret) return `${secret}, which puts a saved secret in front of the model`;
    // The `dd\s+if=` pattern needs a word character after `if=` and `if=` first: `dd if=/dev/zero of=x` passed it.
    if (argv[0] === 'dd' && argv.some((a) => /^(if|of)=/.test(a))) return 'system-level command';
    // Any word, not only the one after the program: `npm -w pkg publish` publishes too.
    if (PACKAGE_MANAGERS.has(argv[0]) && argv.includes('publish')) return 'publishes a package';
  }
}

/** The programs DANGEROUS is about: with a variable among their words, quail can't rule a pattern out. */
const DANGER_PROGRAMS = new Set([
  ...['rm', 'sudo', 'doas', 'git', 'curl', 'wget', 'mkfs', 'dd', 'shutdown', 'reboot', 'launchctl'],
  ...['diskutil', 'hdiutil', 'chmod', 'chown', 'npm', 'pnpm', 'yarn', 'kill', 'killall', 'pkill'],
]);

/**
 * `text` with the names the DANGEROUS patterns look for written in lower case wherever they stand as a word: the
 * DANGER_PROGRAMS, and the shells a download is piped into. The Mac's volume finds /bin/rm for `RM` (#193). The
 * reader lower-cases a program word it can find, but behind a wrapper it doesn't know (`arch -arm64 RM -rf src`), or
 * on a line it can't read, only the whole-line patterns are left, and they match exactly. Only the names change:
 * an option keeps its case (`git branch -D` deletes by force, `-d` does not), and so does every path.
 */
function namesInLowerCase(text: string): string {
  return text.replace(DANGER_NAME, (name) => name.toLowerCase());
}

const DANGER_NAME = new RegExp(`\\b(?:${[...DANGER_PROGRAMS, 'sh', 'bash', 'zsh'].join('|')})\\b`, 'gi');

/** Whether a DANGEROUS pattern matches `text` as typed, or with its program names in capitals read as the programs. */
const matchesDanger = (pattern: RegExp, text: string) => pattern.test(text) || pattern.test(namesInLowerCase(text));

/** The connectors that hand one statement's output to the next as its input. */
const PIPES = new Set(['|', '|&']);

/** `timeout`'s duration: a number, with a unit or without. */
const DURATION = /^\d+(\.\d+)?[smhd]?$/;

/**
 * Programs whose arguments are only mentioned: they print, list or search them and never run them (#207). Short on
 * purpose: a program earns a place only when none of its options runs a program, and each must still pass its
 * READ_ONLY check (`rg --pre` runs one, `git log --output` writes a file). Wrappers (`timeout`, `xargs`, `env`,
 * `nohup`, `ssh`, `watch`), shells, `npm run`, `find` and the rest of READ_ONLY keep every word.
 */
const ONLY_MENTION = new Set(['cat', 'echo', 'grep', 'head', 'ls', 'rg', 'tail', 'wc']);

/** The git subcommands among them, written right after `git`: `git -c core.pager=… log` runs the pager it names. */
const GIT_ONLY_MENTION = new Set(['log', 'diff', 'show']);

/**
 * Whether a command's arguments are only mentioned (see ONLY_MENTION). `printf` is not READ_ONLY (a line that runs it
 * still isn't safe to run unasked), but it only prints its arguments too, unless `-v NAME` makes it set a variable
 * (see changesWhatNamesRun).
 */
function onlyMentions(argv: string[]): boolean {
  const [program, subcommand] = argv;
  if (program === 'printf') return !setsVariable(argv);
  if (program === 'git') return GIT_ONLY_MENTION.has(subcommand) && isReadOnly(argv);
  return ONLY_MENTION.has(program) && isReadOnly(argv);
}

/**
 * Builtins after which a name may not run what it says: an alias (bash expands one defined on an earlier line once
 * `shopt -s expand_aliases` is on), a function from a sourced file, a hashed path, the shell's options, or PATH.
 * With one on the line, `echo rm -rf src` could be `rm -rf src`, so no word on it is set aside (#207). renamesPrograms
 * is the narrower check that makes a line ask.
 */
const RENAMES_PROGRAMS = new Set([
  ...['alias', 'unalias', 'hash', 'unhash', 'rehash', 'enable', 'disable', 'source', '.', 'autoload', 'zmodload'],
  ...['functions', 'unfunction', 'shopt', 'set', 'setopt', 'unsetopt', 'emulate', 'export', 'declare', 'typeset'],
  ...['local', 'readonly', 'integer', 'float', 'unset', 'let'],
  ...STORING_BUILTINS,
]);

/** `NAME=value` before a program, or as a statement of its own (`PATH=/tmp/x; cat x`). */
const ASSIGNS = /^[A-Za-z_][A-Za-z0-9_]*\+?=/;

/**
 * A word that names PATH (zsh's `path` array too) or one of zsh's tables of what a name runs (`commands[cat]=…`,
 * `functions`, `aliases`, `builtins`). The backstop for a builtin RENAMES_PROGRAMS misses: a line with such a word is
 * read whole. Case is ignored, so `cat Path.md` is read whole too, which costs at most a question.
 */
const NAMES_WHAT_RUNS = /^(?:path|commands|functions|aliases|builtins)/i;

/**
 * Whether a command can change what a name on the line runs (#207): a RENAMES_PROGRAMS builtin, an assignment,
 * `printf -v`, or any word that names PATH or zsh's tables (see NAMES_WHAT_RUNS).
 */
function changesWhatNamesRun(argv: string[]): boolean {
  if (RENAMES_PROGRAMS.has(argv[0]) || ASSIGNS.test(argv[0]) || setsVariable(argv)) return true;
  return argv.some((word) => NAMES_WHAT_RUNS.test(word));
}

/** `git commit` options that take no value and may share a cluster with `-m` (`-am`, `-qam`). */
const COMMIT_MESSAGE_CLUSTER = /^-[aqvsn]*m$/;

/**
 * `git commit …` with its messages taken out: the word after `-m` (alone or last in a cluster of options that take
 * no value) or `--message`, and the value of `--message=`. Every other word stays, so an author, a file or a path
 * is still read. Undefined unless the words are `git commit` exactly: options before the subcommand
 * (`git -c core.editor=… commit`) are never read as harmless.
 */
function commitWithoutMessages(argv: string[]): string[] | undefined {
  if (argv[0] !== 'git' || argv[1] !== 'commit') return undefined;
  const kept = ['git', 'commit'];
  for (let i = 2; i < argv.length; i++) {
    const arg = argv[i];
    if (arg.startsWith('--message=')) kept.push('--message=');
    else {
      kept.push(arg);
      if (arg === '--message' || COMMIT_MESSAGE_CLUSTER.test(arg)) i++;
    }
  }
  return kept;
}

/**
 * A command's words without the ones that only mention something (#207), for the DANGEROUS patterns:
 * - `timeout`'s own options and duration go: a signal's name (`-s KILL`) is an option's value, and the command it
 *   runs is read like any other;
 * - with `printed` (what the command writes goes nowhere but to programs that only read), the arguments of a
 *   command that only mentions them go (see onlyMentions), and so do the messages of a `git commit`.
 * The program must be written as itself: `GREP`, `/usr/bin/grep`, `FOO=1 grep` and `env grep` keep every word.
 */
function withoutMentions(argv: string[], printed: boolean): string[] {
  if (argv[0] === 'timeout') {
    const wrapped = wrappedCommand(argv);
    // The word skipped as the duration must be one, or it is the program (`timeout -s KILL kill 1`).
    if (!wrapped || !DURATION.test(wrapped.own.at(-1) ?? '')) return argv;
    return ['timeout', ...withoutMentions(wrapped.command, printed)];
  }
  if (!printed) return argv;
  if (onlyMentions(argv)) return [argv[0]];
  return commitWithoutMessages(argv) ?? argv;
}

/**
 * What the DANGEROUS patterns are matched against. They look for a program's name anywhere in a text, which is the
 * backstop for a line the reader can't see through, and on a line it can it made `grep kill log.txt`,
 * `cat src/shutdown.ts` and `git commit -m "kill the old parser"` ask (#207): every needless question teaches the
 * owner to approve without reading. So on a line the reader reads in full, each statement is matched without the
 * words that only mention (see withoutMentions), and the name still counts wherever it is a command's program.
 *
 * Fails closed to `line.texts`, every word of the line, unless all of this holds:
 * - nothing is opaque but a quiet redirection: no expansion, substitution, group, control flow, glob that could be
 *   an option, comment, here-doc, or redirection to or from a file;
 * - every command the reader found is a top-level statement: nothing nested in `sh -c`, `eval` or `find -exec`;
 * - nothing on the line can change what a name runs (see changesWhatNamesRun).
 * A statement's printed words are dropped only when every statement its output is piped on to is READ_ONLY, so
 * `echo "rm -rf src" | xargs -I{} sh -c {}` keeps them. Rules in the settings are matched against `line.texts` as
 * before. `join` makes one text of a command's words.
 */
function dangerTexts(line: ShellLine, join = joined): string[] {
  const { statements, connectors } = line;
  const forms = invocations(line.commands);
  const all = [...new Set([line.texts[0], ...line.commands.flatMap(({ raw, argv }) => [raw, join(argv)])])];
  if (line.opaqueOther || !statements.length || connectors.length !== statements.length - 1) return all;
  // With as many invocations as statements nothing is nested, and they come in the statements' order.
  if (forms.length !== statements.length || forms.some(([first], i) => !sameWords(first, statements[i].argv)))
    return all;
  if (line.commands.some((c) => c.unresolved)) return all;
  // Every form, so `builtin alias` and `ALIAS` count too.
  if (line.commands.some(({ argv }) => changesWhatNamesRun(argv))) return all;
  const printed = statements.map((_, i) => {
    for (let next = i; next < connectors.length && PIPES.has(connectors[next]); next++)
      if (!isReadOnly(statements[next + 1].argv)) return false;
    return true;
  });
  const said = statements.map((s, i) => {
    const words = withoutMentions(s.argv, printed[i]);
    return sameWords(words, s.argv) ? s.raw : join(words);
  });
  if (said.every((text, i) => text === statements[i].raw)) return all;
  const texts = new Set([said.map((text, i) => (i ? `${connectors[i - 1]} ${text}` : text)).join(' ')]);
  forms.forEach((argvs, i) => {
    for (const argv of argvs) texts.add(said[i]).add(join(withoutMentions(argv, printed[i])));
  });
  return [...texts];
}

const joined = (argv: string[]) => argv.join(' ');

/** A command's words with quotes around those that need them, so that a test's name stays apart from what follows. */
const quoted = (argv: string[]) =>
  joined(argv.map((word) => (/^$|[\s'"\\;&|()]/.test(word) ? `"${word.replace(/["\\]/g, '\\$&')}"` : word)));

const sameWords = (a: string[], b: string[]) => a.length === b.length && a.every((word, i) => word === b[i]);

/** Variables whose value is a program, or code that is loaded into one: a compiler, a shell, a library. */
const NAMES_CODE =
  /^(?:CC|CXX|CPP|LD|AR|SHELL|MAKESHELL|RUSTC|RUSTC(?:_WORKSPACE)?_WRAPPER|ENV|PYTHONSTARTUP|LD_PRELOAD|DYLD_INSERT_LIBRARIES)\+?=/;

/** The word that names what a command runs, when a variable is in it: `$X a`, or `CC=$X make`. */
function programFromVariable(argv: string[]): string | undefined {
  const program = argv.findIndex((word) => !setsVariableFirst([word]));
  const naming = program === 0 ? [argv[0]] : argv.slice(0, program < 0 ? undefined : program);
  return naming.find((word) => /[$`]/.test(word) && (program === 0 || NAMES_CODE.test(word)));
}

/** Why a command with a variable in it may be dangerous: the variable could be the program, or the flag. */
function unresolvedDanger(line: ShellLine): string | undefined {
  for (const forms of invocations(line.commands.filter(({ unresolved }) => unresolved)))
    for (const argv of forms) {
      const named = programFromVariable(argv);
      if (named) return `runs a program named by a variable (${named}), so quail can't tell what runs`;
      // `kill -0 $PID`: KILLS has read every word as a pid, and killProbeDanger judges what the variable can become.
      if (DANGER_PROGRAMS.has(argv[0]) && !isKillProbe(argv) && !variableIsInFront(forms[0]))
        return `runs ${argv[0]} with a variable in it, so quail can't rule out a dangerous form`;
    }
  if (line.redirects.some((r) => r.unresolved && r.operator.includes('>')))
    return "writes to a file named by a variable, so quail can't tell where it goes";
}

/** Whether only the variables set in front of a command need expanding: `OUT=$PWD/out npm run build` runs npm as written. */
function variableIsInFront(argv: string[]): boolean {
  const program = argv.findIndex((word) => !setsVariableFirst([word]));
  return program > 0 && !argv.slice(program).some((word) => /[$`{]/.test(word));
}

/** `kill -0` and pids, `--` or plain variables, as the reader gives its words (quotes removed). */
const isKillProbe = ([program, signal, ...rest]: string[]) =>
  program === 'kill' && signal === '-0' && rest.every((word) => /^(?:--|\d+|\$(?:\w+|\{\w+\}))$/.test(word));

/** A `kill -0` given words quail can't see: a variable among its words, or more from xargs. */
const KILL_PROBE_HIDDEN = /\bkill[ \t]+-0\b[^;&|\n]*\$|\bxargs\b[^;&|\n]*\bkill[ \t]+-0\b/i;

/**
 * Why a `kill -0` that KILLS let through may still send a signal: a variable among its words (or words from xargs)
 * could become `-s 9 -1`, and bash's kill reads options after `-0` (`kill -0 -s 9 -1` stops every process), as Linux's
 * /bin/kill does anywhere on its line. Only zsh's own kill takes the signal from the first word alone, so such a line
 * runs unasked only on a Mac whose $SHELL (what run_command runs, see sandbox.ts) is zsh, where every `kill` in the
 * text is a top-level statement zsh runs itself. A kill inside another program's text (`bash -c`, `python3 -c`,
 * `osascript`, `xargs`, `eval`, `command`) could reach a different kill, and a glob could be any program.
 */
function killProbeDanger(cmd: string, line: ShellLine): string | undefined {
  if (!KILL_PROBE_HIDDEN.test(cmd)) return;
  const zsh = programName(process.env.SHELL || '/bin/bash') === 'zsh';
  const named = cmd.match(/\bkill\b/gi)?.length ?? 0;
  const statements = line.statements.filter((s) => programName(s.argv[0] ?? '') === 'kill').length;
  if (zsh && process.platform === 'darwin' && named === statements && !/[*?[]/.test(cmd)) return;
  return "kills processes: a variable after kill -0 could name a signal, so quail can't tell it only checks";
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

/** The names a program's own input has as a file: `sh /dev/stdin` runs its input as `sh` does. */
const INPUT_FILE = /^\/dev\/(?:stdin|fd\/\d+)$/;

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
    else if (INPUT_FILE.test(arg)) return true;
    else if (!/^[-+]/.test(arg)) return false; // a script or a file
  }
  return true;
}

/** Builtins that change the shell's folder, after which quail can't tell where a relative path leads. */
const FOLDER_CHANGERS = new Set(['cd', 'pushd', 'popd', 'chdir']);

/**
 * A leading `cd DIR &&` or `cd DIR;` written plainly: no `~`, `$`, globs or options, and one folder. Small models put
 * `cd <project> &&` in front of most commands, and quote it when the name has a space (`cd "house search"`,
 * `cd house\ search`). In quotes only letters, digits, spaces and punctuation that means nothing to a shell count,
 * so the name is what is written. Read it with cdFolder.
 */
const LEADING_CD =
  /^[ \t]*cd[ \t]+(?:(["'])([\p{L}\p{N}_ ./@%+,:=()][\p{L}\p{M}\p{N}_ ./@%+,:=()-]*)\1|((?:[\w./@%+,:=]|\\ )(?:[\w./@%+,:=-]|\\ )*))[ \t]*(?:&&|;)(?![;&|])/u;

/** The folder a leading `cd` names, without its quotes or backslashes. */
const cdFolder = ([, , quoted, plain]: RegExpExecArray): string => quoted ?? plain.replaceAll('\\ ', ' ');

/** Where the rest of a line runs after its leading `cd` (leadingCd). */
interface LeadingCd {
  /** The folder's real path. */
  cwd: string;
  /** The line after the `cd`. */
  rest: string;
  /** The folder is in a system temp folder, not in the project. */
  inTemp: boolean;
}

/**
 * Where the rest of the line runs when it starts with a plain `cd` into the project, or into a system temp folder
 * (inTempFolder), where small models put throwaway scripts and downloads and the sandbox lets a command write.
 * Undefined when there is no such `cd`, or it leads anywhere else (by real path, so a symlink out of either doesn't
 * count), or to a folder that doesn't exist.
 */
function leadingCd(cmd: string, root: string): LeadingCd | undefined {
  const match = LEADING_CD.exec(cmd);
  if (!match) return;
  const folder = cdFolder(match);
  const target = resolve(root, folder);
  let real: string;
  try {
    // A `cd` that the shell refuses leaves the rest of the line in the project (`cd nope/../../tmp; rm -rf src`).
    if (!statSync(target).isDirectory() || !leavesRealFolders(root, folder)) return;
    accessSync(target, constants.X_OK);
    real = realpathSync.native(target);
  } catch {
    return;
  }
  const inTemp = !within(realRoot(root), real);
  if (inTemp && !inTempFolder(real)) return;
  return { cwd: real, rest: cmd.slice(match[0].length), inTemp };
}

/**
 * Whether each folder that a `..` in the path leaves is there. resolve() takes `nope/..` out by name, but a shell goes
 * through no folder that doesn't exist. Throws for one that can't be looked at.
 */
function leavesRealFolders(root: string, path: string): boolean {
  const names = path.split('/');
  return names.every(
    (name, i) =>
      name !== '..' ||
      statSync(resolve(root, `${names.slice(0, i).join('/')}/`.replace(/^\/$/, i ? '/' : '.'))).isDirectory(),
  );
}

/**
 * A first line that gives a program its input in a here-doc whose delimiter is quoted, so the shell passes the text on
 * as it is: `python3 - <<'EOF'`, `./venv/bin/python << "EOF" 2>&1`. Plain words only, and nothing else on the line: a
 * pipe, a second input, a variable or another command before it is not this shape.
 */
const HEREDOC_PROGRAM =
  /^[ \t]*([\w./@%+,:=-]+(?:[ \t]+[\w./@%+,:=-]+)*)[ \t]*<<[ \t]*(?:'([A-Za-z_]\w*)'|"([A-Za-z_]\w*)")((?:[ \t]+2>(?:&1|[ \t]*\/dev\/null))*)[ \t]*\n/;

/** The option that gives each program its code on the command line. A shell isn't one: its text is commands. */
const CODE_OPTION = new Map([
  ...['python', 'python3'].map((p): [string, string] => [p, '-c']),
  ...['node', 'perl', 'ruby'].map((p): [string, string] => [p, '-e']),
]);

/**
 * The line with the program it gives in a here-doc (HEREDOC_PROGRAM) written after `-c` or `-e` instead, which runs the
 * same: `python3 <<'EOF'` and its text as `python3 -c '…'`. What judges a line judges this one, so the text is held to
 * every rule that inline code is. Undefined for any other line, also when the here-doc never ends.
 */
function asInlineCode(cmd: string): string | undefined {
  const cd = LEADING_CD.exec(cmd)?.[0] ?? '';
  const head = HEREDOC_PROGRAM.exec(cmd.slice(cd.length));
  if (!head) return;
  const [program, ...args] = head[1].split(/[ \t]+/);
  const code = CODE_OPTION.get(programName(program));
  // After a lone `-` come the program's own arguments.
  const dash = args.indexOf('-');
  const options = dash < 0 ? args : args.slice(0, dash);
  if (!code || options.some((word) => INPUT_FILE.test(word)) || !runsItsInput([programName(program), ...options]))
    return;
  const lines = cmd.slice(cd.length + head[0].length).split('\n');
  const end = lines.indexOf(head[2] ?? head[3]);
  const after = lines.slice(end + 1).join('\n');
  if (end < 0 || CONTROL.test(after)) return;
  const text = lines.slice(0, end).join('\n').replaceAll("'", "'\\''");
  const given = [program, ...options, code, `'${text}'`, ...(dash < 0 ? [] : args.slice(dash + 1))].join(' ');
  return `${cd}${given}${head[4]}\n${after}`;
}

/**
 * Why a line that runs in a temp folder has to ask for a shell script it runs there (`sh x.sh`, `./x.sh`), or
 * undefined: something in the script would ask on a line of its own, or quail can't tell what it will hold. In the
 * project a script runs unasked like any other code, in the sandbox; what lies in a temp folder can come from anywhere.
 */
function tempScriptDanger(line: ShellLine, { cwd, root }: { cwd: string; root: string }): string | undefined {
  for (const command of line.commands) {
    const script = shellScript(command.argv);
    if (script === undefined) continue;
    const real = realTarget(resolve(cwd, script));
    if (real !== undefined && within(realRoot(root), real)) continue;
    const isKnown = real !== undefined && PLAIN_OPERAND.test(script) && !mayChangeFirst(line, command, real, cwd);
    const text = isKnown ? loadableText(real) : undefined;
    if (text === undefined) return `runs a script that quail can't read (${script})`;
    if (classifyLine(text, cwd, root, {}).danger) return `runs a script, and something in it needs your OK (${script})`;
  }
}

/** The shell script a command runs: the file given to a shell, or a program that is one by its name. */
function shellScript([program, ...args]: string[]): string | undefined {
  if (program.includes('/') && /\.(?:ba|z|k|da)?sh$/.test(program)) return program;
  if (CODE_RUNNERS.get(program) !== SHELL || args.some((word) => SHELL.code.test(word))) return;
  return args.find((word, i) => !/^[-+]/.test(word) && !SHELL.takesValue.includes(args[i - 1]));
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
 *   hide a path or a command (HIDING);
 * - code the line runs that is not on it as commands (unseenCodeDanger).
 *
 * With `cwd`, a leading plain `cd` into the project (`cd sub && npm test`) is read as where the rest runs, and the
 * rest goes through every layer from that folder, with path rules still judged against the project at `cwd`. So is one
 * into a system temp folder, but such a line is never safe, so it runs in the sandbox: a command there may write a
 * repository whose settings name programs that a plain `git status` runs. The shell scripts it runs are read as well
 * (tempScriptDanger).
 *
 * A program given in a here-doc (`python3 <<'EOF'`) is judged as the same text after `-c` is (asInlineCode).
 */
export function classifyCommand(
  cmd: string,
  cwd?: string,
  o: ClassifyOptions = {},
): { safe: boolean; danger?: string } {
  const inner = cwd === undefined ? undefined : shellWrapped(cmd);
  if (inner !== undefined && cwd !== undefined && leadingCd(inner, cwd)) return classifyCommand(inner, cwd, o);
  return inOneLook(() => {
    const start = cwd === undefined ? undefined : leadingCd(cmd, cwd);
    if (!start || cwd === undefined) return classifyLine(cmd, cwd, cwd, o);
    const { rest, inTemp } = start;
    const judged = classifyLine(rest, start.cwd, cwd, o);
    if (!inTemp || judged.danger) return judged;
    const danger = tempScriptDanger(parseShellLine(asInlineCode(rest) ?? rest), { cwd: start.cwd, root: cwd });
    return danger ? { safe: false, danger } : { safe: false };
  });
}

const CHANGES_NAMES = "which can change what a name runs, so quail can't tell what the line does";

/** Where a line runs (`cwd`), the project it is judged against (`root`), and its text without what never runs. */
interface Here {
  text: string;
  cwd: string | undefined;
  root: string | undefined;
}

/**
 * Why a line runs code quail can't read as commands, or undefined: commands nested past the reader's limit, a zsh glob
 * qualifier (`ls *(e:'rm x':)`), or anything that changes what a name runs, on the line (renamesPrograms) or later
 * (installedWriteReason). Comments and here-doc bodies are left out (see runnableText): a script being written is full
 * of text that looks like these.
 */
function unseenCodeDanger(cmd: string, line: ShellLine, { cwd, root, sandboxed }: LineFacts): string | undefined {
  if (line.tooDeep)
    return "nests commands too deeply, or in too many ways, for quail to read, so it can't tell what the line runs";
  const text = runnableText(cmd);
  const runs = text === cmd ? line : parseShellLine(text);
  if (runs.globRunsCode) return "runs code from a glob's qualifiers, so quail can't tell what it does";
  const renames = renamesPrograms(runs, { text, cwd, root });
  if (renames) return `${renames}, ${CHANGES_NAMES}`;
  if (mayRecurse(runs)) return "defines a function that may call itself, so quail can't tell where it ends";
  if (passesArgumentsOn(runs, text))
    return "defines a function that passes on the words it is given, so quail can't tell what it does with them";
  return (
    firstReason(runs.commands, ({ argv }) => changesJobs(argv)) ??
    firstReason(dangerTexts(runs, quoted), schedulesText) ??
    (cwd !== undefined && root !== undefined ? installedWriteReason(runs, cwd, root) : undefined) ??
    (sandboxed ? undefined : wideInstallReason(runs, cwd))
  );
}

/** The first reason `reasonFor` gives for one of these, or undefined. */
function firstReason<T>(items: T[], reasonFor: (item: T) => string | undefined): string | undefined {
  for (const item of items) {
    const reason = reasonFor(item);
    if (reason) return reason;
  }
}

/** Why a line installs or removes programs outside the project, wherever they go, or undefined. */
function wideInstallReason(line: ShellLine, cwd = '.'): string | undefined {
  const fillIn = fillsIn(line, cwd, process.env);
  // `make install DESTDIR=$X` with nothing in X names no folder, and installs for the machine.
  const isNamed = (folder: string) => !!fillIn(folder)?.every((filled) => filled !== '');
  return firstReason(invocations(line.commands), (forms) => {
    const installs = forms.find((argv) => {
      const folders = installFolders(argv, forms[0]);
      return folders && !(folders.length && folders.every(isNamed));
    });
    return installs && `uses ${installs[0]} to install or remove programs for the whole machine, not only this project`;
  });
}

// ── what a name runs ────────────────────────────────────────────────────────

/** The tables that say what a name runs: zsh's (`commands[cat]=/bin/rm`) and bash's. */
const NAME_TABLE = /^(?:(?:dis_)?(?:commands|functions|aliases|galiases|saliases|builtins)|BASH_(?:CMDS|ALIASES))$/;

/** Patterns for the variables that decide what a name runs, listed in `names`. */
const namePatterns = (names: string) => ({
  variable: new RegExp(`^(?:${names})$`),
  /** With a shell on the line that first runs a file HOME or ENV leads to (readsStartupFile). */
  startup: new RegExp(`^(?:${names}|HOME|ENV)$`),
  /**
   * One of them given a value by arithmetic, which can assign: in a subscript, a test or `((…))` (`x[PATH=1]=2`), or
   * after another assignment (`let x=PATH=1`; `((x))` also runs the text `x` holds). It starts at the last `[` or
   * `((` before the name: from each earlier one, a line of nothing but brackets takes time that grows with its square.
   */
  arithmetic: new RegExp(
    `(?:\\[[^\\][]*|\\(\\((?!\\()(?:[^()]|\\((?!\\())*|(?<![-\\w])\\w+\\s*=\\s*)(?<![\\w$])(?:${names})\\s*[-+*/%&|^<>]*=(?![=~])`,
  ),
});
type NamePatterns = ReturnType<typeof namePatterns>;

/** Where programs, functions and modules are found, and what a shell runs before or beside its script. */
const NAME_VARIABLES = 'PATH|FPATH|MODULE_PATH|BASH_ENV|ZDOTDIR|PROMPT_COMMAND|PS[0-4]';
const NAMES = namePatterns(NAME_VARIABLES);
/** In zsh and csh `path` is PATH too, and zsh does the same with the other two. */
const TIED_NAMES = namePatterns(`${NAME_VARIABLES}|path|fpath|module_path`);
const TIES_PATH = /^(?:zsh|t?csh)$/;

/** The patterns for the shells that read a line: the one run_command starts (see sandbox.ts), and any on the line. */
const namesOn = (line: ShellLine): NamePatterns =>
  TIES_PATH.test(programName(process.env.SHELL || '/bin/bash')) || line.commands.some((c) => TIES_PATH.test(c.argv[0]))
    ? TIED_NAMES
    : NAMES;

/** A word that gives a variable's name through another variable (`export $x=bin`), so quail can't tell which it is. */
const UNREAD_NAME = /^[^=]*[$`]/;

/** A function bash takes from the environment (`BASH_FUNC_cat%%=…`; Apple's bash writes `__BASH_FUNC<cat>()`). */
const EXPORTED_FUNCTION = /^(?:__)?BASH_FUNC/;

/** Builtins that declare the variables named by their words, with or without a value. */
const DECLARES = new Set(['export', 'readonly', 'declare', 'typeset', 'local', 'private', 'integer', 'float', 'let']);

/** Options of `read` whose next word is a value and not a variable's name: `read -d "$sep"`. */
const READ_VALUE = /^-\w*[diknNptu]$/;

/** Commands that give the program after them an environment of its own, by words anywhere among their options. */
const SETS_ENVIRONMENT = new Set(['env', 'arch', 'cross-env']);

/**
 * Folders only the owner's installers fill, so PATH may lead there: macOS's and Linux's own, Homebrew's and nix's.
 * /System/Volumes/Data is the whole disk under another name.
 */
const SYSTEM_FOLDER = /^\/(?:usr|bin|sbin|opt|nix|Library|Applications|System(?!\/Volumes))(?:\/|$)/;

/** NVM_DIR given the value it has anyway, as nvm's own lines for a shell's startup file do. */
const SETS_NVM_DIR = /(?<![\w'"$])NVM_DIR=("?)\$HOME\/\.nvm\1(?=[\s;&]|$)/g;

/**
 * A word that starts with `$NVM_DIR/` with the folder nvm lives in written out: every line that uses nvm loads
 * `$NVM_DIR/nvm.sh`. Left as it is when the variable could hold another folder, or quotes keep it as typed.
 */
function nvmWritten(word: string, raw: string, text: string): string {
  const set = process.env.NVM_DIR;
  if (!word.startsWith('$NVM_DIR/') || raw.includes("'") || (set && set !== join(homedir(), '.nvm'))) return word;
  if (/NVM_DIR/.test(text.replace(SETS_NVM_DIR, '').replace(/\$NVM_DIR\b/g, ''))) return word;
  return word.replace('$NVM_DIR', '$HOME/.nvm');
}

/**
 * A word with its leading `~` or `$HOME` written out, or undefined when it may not mean that: the statement has quotes
 * that could keep it as typed (`'$HOME/x'` is a folder called `$HOME`), or the line names HOME to change it.
 */
function homeWritten(word: string, raw: string, text: string): string | undefined {
  const start = /^(?:~|\$HOME|\$\{HOME\})(?=\/)/.exec(word)?.[0];
  if (start === undefined) return word;
  const quotes = start === '~' ? /['"\\]/ : /['\\]/;
  if (quotes.test(raw) || /(?<!\$|\$\{)\bHOME\b/.test(text)) return;
  return homedir() + word.slice(start.length);
}

/** Folders in the home folder that toolchains put their programs in, which ordinary lines add to PATH. */
const TOOLCHAIN_FOLDER = new RegExp(
  [
    '^(?:bin|go/bin|\\.dotnet/tools|Library/pnpm)$',
    '^\\.(?:cargo|local|bun|deno|volta|npm-global|yarn)/bin$',
    '^(?:\\.(?:nvm|pyenv|rbenv|asdf|sdkman|rustup)|Library/(?:Python|Android/sdk))/.+',
    '^(?:mini|ana)(?:conda|forge)3?/bin$',
  ].join('|'),
);

/**
 * Whether a folder is one the owner's installers fill, by real path: a system folder, or a toolchain's in the home
 * folder. quail asks before a command writes there (installedWriteReason), so naming the folder on the line hides
 * nothing. Any other folder could have been filled for this line.
 */
function ownersFolder(folder: string | undefined, root: string | undefined): boolean {
  if (!folder?.startsWith('/') || !PLAIN_OPERAND.test(folder) || folder.split('/').includes('..')) return false;
  const real = realTarget(folder);
  if (real === undefined || (root !== undefined && within(realRoot(root), real))) return false;
  if (SYSTEM_FOLDER.test(real)) return true;
  return root !== undefined && TOOLCHAIN_FOLDER.test(relative(realRoot(homedir()), real));
}

/** Whether a new PATH leads only to the owner's folders (ownersFolder) and what PATH held before. */
function pathStaysTrusted(value: string, appends: boolean, raw: string, text: string, root?: string): boolean {
  // `PATH+=x` grows the last folder's name; `PATH+=:x` adds a folder.
  if (appends && !value.startsWith(':')) return false;
  return (appends ? value.slice(1) : value).split(':').every((entry) => {
    if (entry === '$PATH' || entry === '${PATH}') return !/['\\]/.test(raw);
    return ownersFolder(homeWritten(entry, raw, text), root);
  });
}

/**
 * The scripts a toolchain writes to put itself on PATH, which developers load on every line that uses it: a Python
 * environment's `bin/activate` in the project, and cargo's and nvm's in the home folder. A line that names an
 * `activate` twice, or writes in its folder, may be writing it.
 */
function loadsToolchain({ argv, raw }: Command, line: ShellLine, { text, cwd = '/', root }: Here): boolean {
  const plain = raw.replace(/^\\(?=\.)/, ''); // `\.` is `.`, whatever alias it has
  const file = argv.length === 2 ? homeWritten(nvmWritten(argv[1], plain, text), plain, text) : undefined;
  if (!file || !PLAIN_OPERAND.test(file) || file.split('/').includes('..')) return false;
  if (mayWriteBeside(line, resolve(cwd, file), cwd)) return false;
  if (['.cargo/env', '.nvm/nvm.sh'].some((name) => file === join(homedir(), name))) return true;
  if (!file.endsWith('/bin/activate') || text.split('activate').length !== 2) return false;
  const inProject = !file.startsWith('/') || (root !== undefined && within(resolve(root), file));
  return inProject || ownersFolder(dirname(file), root);
}

/** Whether a line may write `file`, or anything in its folder or the environment around it (`cp x .venv/bin/a*`). */
function mayWriteBeside(line: ShellLine, file: string, cwd: string): boolean {
  const fillIn = fillsIn(line, cwd, process.env);
  return touchedWords(line).some((touched) => {
    if (touched.does !== 'writes') return false;
    const leads = leadsOf(touched, cwd, fillIn);
    if (!leads?.length) return true; // `$X/a`: it could be there
    return leads.some(({ path, partial }) =>
      partial ? couldBe(path, [file]) : within(dirname(file), path) || path === dirname(dirname(file)),
    );
  });
}

/** What a word that sets a variable does to the names on the line, or undefined when it does nothing to them. */
function setsNames(word: string, raw: string, names: NamePatterns, { text, root }: Here): string | undefined {
  if (EXPORTED_FUNCTION.test(word)) return 'hands a function to the program it runs';
  const [, name, key, plus, value] = SETS.exec(word) ?? [];
  if (name === undefined) return;
  // `commands="a b"` is an ordinary variable; the tables are changed by a key or an array.
  if (NAME_TABLE.test(name)) return key || !value ? `sets ${name}` : undefined;
  if (name === 'PATH' && !key && pathStaysTrusted(value, plus === '+', raw, text, root)) return;
  if (names.variable.test(name)) return `sets ${name}`;
}

const UNNAMED = "sets a variable quail can't name";

/** What `export`, `declare` and their kind do to the names on the line by a word that isn't a plain `NAME=value`. */
function declareNames([program, ...args]: string[], names: NamePatterns): string | undefined {
  const option = (letters: RegExp) => args.some((a) => /^-\w/.test(a) && letters.test(a));
  if (args.some((a) => UNREAD_NAME.test(a))) return UNNAMED;
  // `declare -n p=PATH` makes p another name for PATH. (`export -n` only stops exporting.)
  if (program !== 'export' && option(/n/)) return 'makes a variable stand for another';
  // zsh's `typeset -L3 PATH` cuts it to three characters, and -R, -Z, -l and -u change it too.
  const name = args.find((a) => names.variable.test(a));
  if (name && option(/[LRZlu]/)) return `sets ${name}`;
}

/** What a builtin that stores into variables named by its words (STORES) does to the names on the line. */
function storesNames([program, ...args]: string[], names: RegExp): string | undefined {
  const printed = printsInto([program, ...args]);
  const array = program === 'set' && args.some((a) => /^[-+][A-Za-z]*A/.test(a)); // zsh's `set -A NAME VALUES…`
  if (printed === undefined && (program === 'print' || (!STORES.has(program) && !array))) return;
  // bash's `wait -p NAME` stores a job's number; `wait $!` only waits. `wait -$x` could be either.
  if (program === 'wait' && !args.some((a) => /^-\w*[p$`]/.test(a))) return;
  const words = printed === undefined ? args : [printed];
  const isValue = (i: number) => program === 'read' && READ_VALUE.test(args[i - 1] ?? '');
  if (words.some((word, i) => /[$`]/.test(word) && !isValue(i))) return UNNAMED;
  for (const word of words) {
    // `-rPATH`, `a:=path`, `PATH?prompt`, `commands[cat]`
    const name = word.replace(/^[-+][A-Za-z]*?(?=PATH|path|[A-Z]+_|commands)|^.*=|[?[].*$/gs, '');
    if (names.test(name) || NAME_TABLE.test(name)) return `sets ${name}`;
  }
}

/** Whether a command is a shell that first runs a file HOME or ENV leads to: zsh always, another one with -i or -l. */
const readsStartupFile = ([program, ...args]: string[]) =>
  program === 'zsh' ||
  (/^(?:sh|bash|dash|ksh)$/.test(program) && args.some((a) => /^-(?:[a-zA-Z]*[il]|-login$)/.test(a)));

/** What a builtin does to the names on the line, by its words: `hash -p FILE NAME`, `alias a=b`. */
function builtinRenames({ argv }: Command, line: ShellLine): string | undefined {
  const [program, ...args] = argv;
  const defines = args.some((a) => /[=$`]/.test(a));
  const option = (letter: string) => args.some((a) => /^-[A-Za-z]/.test(a) && a.includes(letter));
  switch (program) {
    case 'hash':
      return defines || option('p') ? 'uses hash' : undefined;
    case 'alias':
      return defines ? 'defines an alias' : undefined;
    case 'enable':
      return option('f') ? 'uses enable -f' : undefined;
    case 'functions':
      return option('c') ? 'copies a function' : undefined;
    case 'autoload':
      return args.some((a) => /[/$`]/.test(a)) ? 'loads a function from a file' : undefined;
    case 'zmodload':
      // zsh/files brings its own rm under other names (`zf_rm`).
      return args.some((a) => !a.startsWith('-') && !/^zsh\/(?!files$)\w+(?:\/\w+)*$|^[bcfp]:\w+$/.test(a))
        ? 'loads a zsh module'
        : undefined;
    case 'source':
    case '.':
      // With no file it is `source <(…)`, whose words the reader takes out, or the `.` in zsh's `*(.)`. A file is
      // judged by what it holds (loadedDanger).
      return !args.length && line.feedsInput ? "loads a command's output into the shell" : undefined;
    case 'set':
    case 'bash':
    case 'sh': {
      const options = args.slice(0, args.findIndex((a) => !/^[-+]/.test(a)) >>> 0);
      if (options.some((a) => /^--(?:rcfile|init-file)/.test(a))) return 'loads a file into the shell';
      // bash then takes `PATH=x` anywhere in a command as an assignment.
      const keyword = options.some((a) => /^-[A-Za-z]*k/.test(a)) || (program === 'set' && args.includes('keyword'));
      return keyword ? 'uses set -k' : undefined;
    }
    case 'env': // on its own, or in the string -S splits
      return (wrappedCommand(argv)?.own ?? args).some((a) => /(?:^|\s|S)-\w*P/.test(a)) ? 'uses env -P' : undefined;
  }
}

/** Builtins and reserved words of every shell that are in none of quail's tables of programs. */
const BUILTINS = new Set([
  ...[':', '[', '[[', 'test', 'true', 'false', 'eval', 'exec', 'trap', 'return', 'exit', 'shift', 'break', 'continue'],
  ...['wait', 'jobs', 'fg', 'bg', 'disown', 'type', 'whence', 'where', 'umask', 'ulimit'],
  ...['cd', 'chdir', 'pushd', 'popd', 'dirs'],
  ...['if', 'then', 'else', 'elif', 'fi', 'for', 'while', 'until', 'do', 'done', 'case', 'esac', 'in'],
]);

/** Tables of programs quail judges by their name. Read when called: some are defined further down. */
const programTables = () => [
  ...[READ_ONLY, DANGER_PROGRAMS, CODE_RUNNERS, PACKAGE_MANAGERS, WRITERS, CHANGERS, RENAMES_PROGRAMS, BUILTINS],
  ...[NETWORK_PROGRAMS, NETWORK_SUBCOMMANDS, CODE_PROGRAMS],
];

/**
 * Whether a function may have this name: one quail can read, and that means nothing to it. After `cat() { … }` a `cat`
 * on the line is no longer the program quail takes it for, while `check() { npm test; }` hides nothing.
 */
const isFreeName = (name: string) =>
  /^[A-Za-z_][\w.:-]*$/.test(name) &&
  !isWrapper(name.toLowerCase()) &&
  !programTables().some((table) => table.has(name.toLowerCase()));

/** A word with a function's own arguments in it: `$1`, `$@`, zsh's `$argv`. (`${1}` asks anywhere, see HIDING.) */
const ARGUMENT = /\$[=~^]*(?:[@*\d]|argv\b|BASH_ARGV|_\b)/;

/** A loop over a function's arguments without naming them: `for a; do`. */
const LOOPS_OVER_ARGUMENTS = /\b(?:for|select)(?:\s+(?!in\b|do\b)\w+){1,8}\s*(?:[;\n{]|\bdo\b)/;

/** Commands that do the same whatever words a function hands them: they test them, or drop them. */
const TESTS_WORDS = new Set([':', '[', '[[', 'test', 'shift', 'return', 'exit']);

/**
 * Whether a function on the line gives the words it is called with to a command that could act on them. A body is read
 * as the commands in it, but in `f() { find "$@"; }; f src -delete` the danger is in the call. It may print them, test
 * them, and hand them to another function on the line.
 */
function passesArgumentsOn(line: ShellLine, text: string): boolean {
  if (!line.functions.length) return false;
  if (LOOPS_OVER_ARGUMENTS.test(text)) return true;
  const names = new Set(line.functions.map(({ name }) => name));
  return line.commands.some(({ argv, unresolved }) => {
    if (argv[0] === 'getopts') return true; // reads them without naming them
    if (!unresolved || !argv.some((word) => ARGUMENT.test(word))) return false;
    return !onlyMentions(argv) && !TESTS_WORDS.has(argv[0]) && !names.has(argv[0]);
  });
}

/**
 * Whether a function on the line may call itself, by way of others or not, and so start programs without end (`f() { f
 * | f & }; f`). Functions of one name count as one. Where quail can't tell the end of a body, any command in a group
 * before the next function is taken for part of it.
 */
function mayRecurse({ functions, commands }: ShellLine): boolean {
  const callees = new Map(functions.map(({ name }) => [name.toLowerCase(), new Set<string>()]));
  const calls = commands
    .map(({ argv, invocation, nested }) => ({ name: argv[0].toLowerCase(), invocation, nested }))
    .filter(({ name }) => callees.has(name));
  let first = 0; // both lists are in the line's order, and one body ends before the next starts
  functions.forEach(({ name, from, to }, i) => {
    let next = i + 1;
    while (to === undefined && functions[next]?.from <= from) next++;
    const end = to ?? functions[next]?.from ?? Number.POSITIVE_INFINITY;
    while (calls[first]?.invocation < from) first++;
    for (let at = first; calls[at]?.invocation < end; at++)
      if (to !== undefined || calls[at].nested) callees.get(name.toLowerCase())?.add(calls[at].name);
  });
  return hasCircle(callees);
}

/** Whether following the names from one to those it leads to can come back to it. */
function hasCircle(graph: Map<string, Set<string>>): boolean {
  const leadHere = new Map<string, string[]>([...graph.keys()].map((name) => [name, []]));
  for (const [name, next] of graph) for (const other of next) leadHere.get(other)?.push(name);
  const open = new Map([...graph].map(([name, next]) => [name, next.size]));
  // Every name whose own names are all done is done too; those in a circle never are.
  const done = [...graph.keys()].filter((name) => !open.get(name));
  for (const name of done)
    for (const before of leadHere.get(name) ?? []) {
      const left = (open.get(before) ?? 0) - 1;
      open.set(before, left);
      if (!left) done.push(before);
    }
  return done.length < graph.size;
}

/**
 * What on a line can make a name run another program than it says (#210), or undefined. `hash -p /bin/rm cat; cat -rf
 * src` runs rm with no dangerous word on it, so such a line asks whatever else is there. Each check names the forms
 * that rename: `hash node`, `alias` alone, `export NODE_ENV=x` and a PATH of the owner's own folders do not.
 */
function renamesPrograms(line: ShellLine, here: Here): string | undefined {
  if (!line.functions.every(({ name, plain }) => plain && isFreeName(name))) return 'defines a function';
  const patterns = namesOn(line);
  const startsShell = line.commands.some(({ argv }) => readsStartupFile(argv));
  const names = startsShell ? patterns.startup : patterns.variable;
  const loop = line.loopVariables.find((name) => names.test(name));
  if (loop) return `sets ${loop}`;
  // `exec {PATH}>file` stores the file's descriptor in PATH.
  if (line.redirects.some(({ fd }) => patterns.variable.test(fd?.replace(/[{}]/g, '') ?? ''))) return 'sets PATH';
  if (patterns.arithmetic.test(here.text)) return 'sets PATH';
  for (const command of line.commands) {
    const { argv, raw } = command;
    const declares = DECLARES.has(argv[0]);
    const program = argv.findIndex((word) => !SETS.test(word) && !EXPORTED_FUNCTION.test(word));
    const setting = declares || SETS_ENVIRONMENT.has(argv[0]) ? argv.slice(1) : argv.slice(0, program >>> 0);
    for (const word of setting) {
      const sets = setsNames(word, raw, patterns, here);
      if (sets) return sets;
      if (startsShell && /^(?:HOME|ENV)\+?=/.test(word)) return 'sets HOME or ENV';
    }
    const renames =
      (declares ? declareNames(argv, patterns) : undefined) ??
      storesNames(argv, names) ??
      builtinRenames(command, line);
    if (renames) return renames;
  }
}

// ── files a line loads into its shell ───────────────────────────────────────

/** The most text of loaded files quail judges with a line, and the most files. A settings file holds a few KB. */
const MAX_LOADED = 32 * 1024;
const MAX_LOADED_FILES = 8;
/** The most times one line may load a file: each time the rest of the line is checked again. */
const MAX_LOADS = 32;

/** Builtins that write no file, beside the READ_ONLY programs: they test something, or set up the shell. */
const SETS_UP_SHELL = new Set([
  ...[':', '[', '[[', 'test', 'true', 'false', 'printf', 'set', 'export', 'unset', 'local', 'declare', 'typeset'],
  ...['readonly', 'shopt', 'setopt', 'unsetopt', 'source', '.'],
]);

/** Whether a command surely changes no file by itself: what `sh -c` runs, or `source` loads, is judged on its own. */
function leavesFiles(argv: string[]): boolean {
  const words = argv.slice(argv.findIndex((word) => !SETS.test(word)) >>> 0); // none left: it only sets variables
  if (!words.length || SETS_UP_SHELL.has(words[0]) || isReadOnly(words)) return true;
  return CODE_RUNNERS.get(words[0]) === SHELL && words.some((word) => SHELL.code.test(word));
}

/**
 * Whether the line can have changed the file at `real` by the time `source` loads it: quail reads it before anything
 * runs. Every command that can run before it must leave files alone. With a loop, a function or commands side by side
 * that is every command on the line. A redirection counts wherever it is, by the file it really writes.
 */
function mayChangeFirst(line: ShellLine, source: Command, real: string, cwd: string): boolean {
  const anyOrder = line.overlaps || line.functions.length > 0 || source.repeats;
  // A line with a here-doc is read twice, and in each reading what comes after the `source` runs after it.
  const second = line.secondReading ?? 0;
  const isAfter = ({ invocation }: Command) =>
    invocation >= source.invocation || invocation >= second !== source.invocation >= second;
  const inTime = (command: Command) => leavesFiles(command.argv) || (!anyOrder && isAfter(command));
  if (!line.commands.every(inTime)) return true;
  return line.redirects.filter(writesTo).some(({ target }) => {
    const paths = wordPaths(target, cwd);
    return (
      !paths.length || paths.some(({ partial, known }) => partial || realTarget(physicalPath(cwd, known)) === real)
    );
  });
}

/**
 * HOME or NVM_DIR given another folder, by the word the shell sees: the checks on the text miss `"NVM_""DIR=x"`. Then
 * `~/x` and `$NVM_DIR/nvm.sh` are other files than quail reads.
 */
const MOVES_HOME = /^(?:HOME|NVM_DIR)\b(?!=(?:~|\$HOME)\/\.nvm$)/;

/** The project file a command loads, by its real path, or undefined when quail can't tell which file that is. */
function loadedFile({ argv, raw }: Command, text: string, cwd: string, root: string): string | undefined {
  // A word after the file is `$1` in it.
  const word = argv.length === 2 ? homeWritten(argv[1], raw, text) : undefined;
  if (!word || !PLAIN_OPERAND.test(word) || word.split('/').includes('..')) return;
  const real = realTarget(resolve(cwd, word));
  if (real === undefined || !within(realRoot(root), real)) return;
  if (word.includes('/')) return real;
  // bash looks for a bare name along PATH before it looks in the current folder.
  const named = (process.env.PATH ?? '').split(':').map((folder) => resolve(cwd, folder, word));
  return named.every((path) => !existsSync(path) || realTarget(path) === real) ? real : undefined;
}

/** Control characters but tab and newline: a `\r` ends a word for quail and not for the shell. */
const UNPLAIN = /[\x00-\x08\x0b-\x1f\x7f]/;

/**
 * The commands in the file at `real`, without its comments, or undefined when quail can't read them as the shell will:
 * it is not a regular file, is too long, has another name it could be changed by, holds a here-doc or a control
 * character, or ends inside a quote, which would swallow the line it is judged with.
 */
function loadableText(real: string): string | undefined {
  const found = readSmallFile(real, MAX_LOADED, { noFollow: true });
  if (!found || 'problem' in found || UNPLAIN.test(found.text) || lstatSync(real).nlink !== 1) return;
  const text = runnableText(found.text);
  if (text.includes('<<') || parseShellLine(`${text}\n:`).statements.at(-1)?.raw !== ':') return;
  return text;
}

/**
 * What the files a line loads into its shell hold (`source .env`), and the files those load, or undefined when quail
 * can't tell: one it can't read (loadedFile, loadableText), or that may be another by the time it is loaded
 * (mayChangeFirst). The scripts toolchains write are left out (loadsToolchain).
 */
function loadedText(typed: string, cwd: string, root: string): string | undefined {
  const files = new Map<string, string>();
  const texts = [typed];
  // `texts` grows as files are found.
  for (const text of texts) {
    const line = parseShellLine(text);
    if (line.commands.some(({ argv }) => argv.some((word) => MOVES_HOME.test(word)))) return;
    const sources = line.commands.filter(({ argv }) => loadsFile(argv));
    if (sources.length > MAX_LOADS) return;
    for (const source of sources) {
      if (loadsToolchain(source, line, { text, cwd, root })) continue;
      const real = loadedFile(source, text, cwd, root);
      if (real === undefined || mayChangeFirst(line, source, real, cwd)) return;
      if (files.has(real)) continue;
      const held = loadableText(real);
      if (held === undefined || files.size === MAX_LOADED_FILES) return;
      files.set(real, held);
      texts.push(held);
    }
    // A function a file defines may load the next file any time later.
    if (text !== typed && line.functions.length && sources.length) return;
  }
  const held = [...files.values()];
  if (held.join('\n').length > MAX_LOADED) return;
  // With HOME or NVM_DIR changed, the names of the files on the line lead elsewhere.
  if (held.some((text) => /(?<![$\w])(?:HOME|NVM_DIR)\b/.test(text))) return;
  if (held.length > 1 && !held.every(changesNoFile)) return; // one could write another
  return held.join('\n');
}

/** Whether nothing in a script changes a file. */
function changesNoFile(text: string): boolean {
  const line = parseShellLine(text);
  return line.commands.every(({ argv }) => leavesFiles(argv)) && !line.redirects.some(writesTo);
}

/**
 * Why the files a line loads into its shell have to ask (#505), or undefined. They run as if their lines stood on it,
 * so `judge` is given both as one text. The reason never says what a file holds: a `.env` holds keys, and the reason
 * is shown and saved.
 */
function loadedDanger(
  cmd: string,
  line: ShellLine,
  { cwd, root }: { cwd?: string; root?: string },
  judge: (text: string) => string | undefined,
): string | undefined {
  if (!line.commands.some(({ argv }) => loadsFile(argv))) return;
  const text = runnableText(cmd);
  if (text !== cmd && !parseShellLine(text).commands.some(({ argv }) => loadsFile(argv))) return; // in a comment
  const held = cwd === undefined || root === undefined ? undefined : loadedText(text, cwd, root);
  if (held === undefined) return `loads a file into the shell, ${CHANGES_NAMES}`;
  if (held && judge(`${held}\n${cmd}`)) return 'loads a file into the shell, and something in that file needs your OK';
}

// ── writes where programs are installed ─────────────────────────────────────

/** The files or folders a program writes, given its arguments. */
type Writes = (args: string[]) => string[];

/**
 * The words that could be a command's last operand, where it writes. In `rsync a /etc/ -e ssh` the last word is the
 * value of `-e`. quail doesn't know which options take one, so the operand before a word that follows an option counts
 * too, except the first operand: that is what is copied (`ln -s /usr/bin/x` links it here).
 */
function lastOperands(args: string[]): string[] {
  const dashes = args.indexOf('--');
  const optionAt = (i: number) => args[i].startsWith('-') && (dashes === -1 || i <= dashes);
  const operands = args.flatMap((_, i) => (optionAt(i) ? [] : [i]));
  if (operands.length < 2) return [];
  let last = operands.length - 1;
  while (last > 1 && optionAt(operands[last] - 1)) last--;
  return operands.slice(last).map((i) => args[i]);
}

/**
 * The options of sed, perl and ruby that edit files in place, and those that give the script. They can be in a cluster
 * (`-0pi`), but not after a letter that takes the rest of the word (`-Mstrict`). sed's `-I` is macOS's.
 */
const EDITORS = {
  sed: { inPlace: /^-(?:[^-ef]*[iI]|-i)/, script: /^-(?:[^-iIef]*[ef]|-e[a-z-]*|-fi[a-z-]*)/ },
  perl: { inPlace: /^-[^-eEIMmFx]*i/, script: /^-[^-eEiIMmFx]*[eE]/ },
  ruby: { inPlace: /^-[^-eECFIKrxW]*i/, script: /^-[^-eEiCFIKrxW]*e/ },
};

/**
 * The files `sed -i`, `perl -i` or `ruby -i` changes: every operand but the script, which can look like a path
 * (`/usr/d`). It is the first operand, unless an option gives it.
 */
function editedInPlace(program: keyof typeof EDITORS, args: string[]): string[] {
  const { inPlace, script } = EDITORS[program];
  if (!args.some((a) => inPlace.test(a))) return [];
  const operands = args.filter((arg, i) => {
    const before = args[i - 1] ?? '';
    // macOS's sed takes the suffix of a backup in the next word: `-i ''`, `-i .bak`.
    const isSuffix = program === 'sed' && /^-[^-ef]*[iI]$/.test(before) && /^(?:\.\w+)?$/.test(arg);
    const isScript = script.exec(before)?.[0] === before; // `-e SCRIPT`, not `-es/a/b/ FILE`
    return !arg.startsWith('-') && !isSuffix && !isScript;
  });
  return args.some((a) => script.test(a)) ? operands : operands.slice(1);
}

/** The letters of tar's options that take a value. */
const TAR_VALUES = /[bCfFgHIKLNTVX]/g;

/**
 * What tar writes: the folder it is sent to, and the archive when it makes or adds to one. When all it does is make or
 * list an archive, the folder is only read (`tar -czf a.tgz -C /etc hosts`), unless the files are then removed. Its
 * first word can be options without a `-`, whose values are the next words in the same order: `tar xCf FOLDER ARCHIVE`.
 */
function writtenByTar(args: string[]): string[] {
  const letters = /^[A-Za-z]+$/.test(args[0] ?? '') ? args[0] : '';
  const does = (inLetters: RegExp, option: RegExp) => inLetters.test(letters) || args.some((a) => option.test(a));
  const makes = does(/[cruA]/, /^-(?:[A-Za-z]*[cruA]|-(?:cr|ap|up|cat|con|de)[a-z]*$)/);
  const lists = does(/t/, /^-(?:[A-Za-z]*t|-li)/);
  const writesFolder = !(makes || lists) || does(/x/, /^-(?:[A-Za-z]*x|-(?:ex|ge|re))/); // --extract, --get, --remove-files
  const bundled = (letters.match(TAR_VALUES) ?? []).flatMap((letter, i) =>
    (letter === 'C' && writesFolder) || (letter === 'f' && makes) ? [args[i + 1] ?? ''] : [],
  );
  const folders = writesFolder ? valuesOf(args, /^(?:-[A-Za-z]*?C|--di[a-z-]*=?|--cd=?)(.*)$/) : [];
  const archives = makes ? valuesOf(args, /^(?:-[A-Za-z]*?f|--file(?:=|$))(.*)$/) : [];
  const topLevel = args.flatMap((a) => /^--one[a-z-]*=(.+)$/.exec(a)?.[1] ?? []);
  return [...bundled, ...folders, ...topLevel, ...archives];
}

/** What GNU awk edits with its `inplace` extension: every operand but the program, unless an option gives that. */
function editedByAwk(args: string[]): string[] {
  if (!valuesOf(args, /^(?:-i|--include=?)(.*)$/).includes('inplace')) return [];
  const operands = positionals(args, /^-[eEfFilov]$/);
  return args.some((a) => /^-[eEf]|^--(?:so|fi)/.test(a)) ? operands : operands.slice(1);
}

/** What `yq -i` edits: every operand but the expression, and the subcommand before it (`yq eval -i EXPRESSION FILE`). */
function editedByYq(args: string[]): string[] {
  const operands = positionals(args, /^(?:-[opIs]|--(?:output-format|input-format|indent|from-file))$/);
  const files = operands.slice(/^(?:e|eval|ea|eval-all)$/.test(operands[0]) ? 2 : 1);
  return files.length ? files : operands.slice(-1); // `yq -i --from-file EXPRESSIONS FILE`
}

/** The folder git makes for a URL when it is given none: `x` for `https://host/x.git`. */
const repositoryName = (url: string) => url.replace(/\/+$|\.git\/*$/, '').replace(/^.*[/:]/, '');

/**
 * `git clone URL DIR`, `git submodule add URL DIR`, `git init DIR` and `git worktree add DIR` make a folder. Without DIR
 * the first two take its name from the URL, and init makes `.git`.
 */
function writtenByGit(args: string[]): string[] {
  const { subcommand, args: words } = gitSubcommand(['git', ...args]) ?? { subcommand: '', args: [] };
  if (subcommand === 'clone') {
    const [url, folder] = positionals(
      words,
      /^(?:-[bocuj]|--(?:branch|origin|config|upload-pack|jobs|depth|reference|filter))$/,
    );
    return url === undefined ? [] : [folder ?? repositoryName(url)];
  }
  if (subcommand === 'init') return [positionals(words, /^(?:-b|--initial-branch)$/)[0] ?? '.git'];
  if (subcommand === 'worktree') {
    const [does, ...folders] = positionals(words, /^(?:-[bB]|--reason)$/);
    if (does === 'add') return folders.slice(0, 1);
    return /^(?:move|remove)$/.test(does ?? '') ? folders : []; // what it moves is gone from there
  }
  if (subcommand === 'submodule') {
    const [does, url, folder] = positionals(words, /^(?:-b|--(?:branch|name|reference|depth|ref-format))$/);
    return does === 'add' && url !== undefined ? [folder ?? repositoryName(url)] : [];
  }
  // `git diff --output=FILE` and its kind have no `-o` for it, and `git commit -o` is another option.
  return valuesOf(words, ['archive', 'format-patch'].includes(subcommand) ? OUTPUT : /^--out[a-z]*(?:=|$)(.*)$/);
}

const COMPRESSORS = [
  ...['gzip', 'gunzip', 'pigz', 'unpigz', 'bzip2', 'bunzip2', 'xz', 'unxz', 'zstd', 'unzstd'],
  ...['compress', 'uncompress'],
];

/** gzip and its kind replace each file they are given, unless they print, list or test it. */
const compresses: Writes = (args) =>
  args.some((a) => /^-[^-]*[clt]|^--(?:std|to-s|li|te)/.test(a)) ? [] : operandsOf(args);

/** Any program's option for the file or folder its output goes to: `-o FILE`, `-oFILE`, `-out=FILE`, `--outDir DIR`. */
const OUTPUT = /^(?:--?out[A-Za-z-]*=?|-o=?|--o(?:=|$))(.*)$/;

/**
 * Programs whose `-o` or `--out…` is something else (`grep -o PATTERN`, `ssh -o OPTION`, `[ a -o b ]`), and those whose
 * own entry in WRITERS reads it. The rest of READ_ONLY writes nothing either.
 */
const OTHER_OUTPUT = new Set([
  ...['grep', 'egrep', 'fgrep', 'zgrep', 'rg', 'ag', 'ack', 'find', 'ls', 'ps', 'top', 'pgrep', 'lsof'],
  ...['nm', 'strings', 'od', 'column'],
  ...['echo', 'printf', 'test', '[', '[[', 'set', 'shopt', 'ssh', 'scp', 'sftp', 'sshfs', 'mount', 'chown'],
  ...['unzip', 'tar', 'bsdtar', 'install', 'rsync', 'make', 'git', 'docker', 'podman', 'kubectl'],
]);

// getopt takes a long option's name cut short, so `--target-dir=x` is `--target-directory=x`. Not `-St`: a suffix `t`.
const COPIES_INTO = /^(?:-[^-SmogB]*?t|--t[a-z-]*=?)(.*)$/;

/** cp and its kind write to their last operand, unless `-t` names the folder. */
const copies: Writes = (args) => {
  const named = valuesOf(args, COPIES_INTO);
  return named.length ? named : lastOperands(args);
};

/** `docker cp FROM TO`, and the subcommands that save something here. The rest name paths in a container. */
function writtenByDocker(args: string[]): string[] {
  const [subcommand, ...words] = /^(?:image|container|buildx)$/.test(args[0]) ? args.slice(1) : args;
  if (subcommand === 'cp') return lastOperands(words);
  return ['save', 'export', 'build'].includes(subcommand) ? valuesOf(words, OUTPUT) : [];
}

/** What each program writes. An option can stand in a cluster, but not after a letter that takes the rest of the word. */
const WRITERS = new Map<string, Writes>([
  ['cp', copies],
  ['ln', copies],
  // `install -d` makes every folder it names.
  ['install', (args) => (args.some((a) => /^-(?:[^-mogSBfT]*d|-d[a-z]*$)/.test(a)) ? operandsOf : copies)(args)],
  ['mv', (args) => [...valuesOf(args, COPIES_INTO), ...operandsOf(args)]], // what it moves is gone from there
  ...['rsync', 'ditto', 'scp'].map((name): [string, Writes] => [name, lastOperands]),
  ['docker', writtenByDocker],
  ['podman', writtenByDocker],
  ['tee', operandsOf],
  ['sponge', operandsOf],
  ['openssl', (args) => valuesOf(args, /^-keyout(.*)$/)],
  ['sd', (args) => operandsOf(args).slice(2)], // after what it looks for and what it puts there
  ['yq', (args) => (args.some((a) => /^(?:-[^-opIs]*i|--in-?place)/.test(a)) ? editedByYq(args) : [])],
  ['truncate', operandsOf],
  ['patch', (args) => [...operandsOf(args), ...valuesOf(args, /^(?:-d|--dir[a-z]*=?)(.*)$/)]],
  [
    'curl',
    (args) => [
      // -D saves the headers, -c the cookies.
      ...valuesOf(args, /^(?:-[^-AbcCdDeEFhHKmoPQrtTuUwxXyYz]*[oDc]|--(?:o|du|cookie-j|std|etag-s)[a-z-]*=?)(.*)$/),
      ...valuesOf(args, /^--(?:trace(?:-ascii)?|hsts|alt-svc|libcurl)(?:=|$)(.*)$/), // `--trace-time` takes no file
    ],
  ],
  ['wget', (args) => valuesOf(args, /^(?:-[^-aABDeiIloOPQRtTUwX]*[aoOP]|--(?:o|di|a[a-z]*-)[a-z-]*=?)(.*)$/)],
  ['sort', (args) => valuesOf(args, /^(?:-[^-kStTo]*o|--o[a-z-]*=?)(.*)$/)],
  ['unzip', (args) => valuesOf(args, /^-d(.*)$/)],
  ['zip', (args) => [...positionals(args, /^-(?:b|n|P|tt?)$/).slice(0, 1), ...valuesOf(args, /^-O(.*)$/)]],
  ...COMPRESSORS.map((name): [string, Writes] => [name, compresses]),
  ['tar', writtenByTar],
  ['bsdtar', writtenByTar],
  ...(['sed', 'perl', 'ruby'] as const).map((name): [string, Writes] => [name, (args) => editedInPlace(name, args)]),
  ['awk', editedByAwk],
  ['gawk', editedByAwk],
  // It reads the key with -l, -y, -e and -B.
  ['ssh-keygen', (args) => (args.some((a) => /^-[a-zA-Z]*[lyeB]/.test(a)) ? [] : valuesOf(args, /^-[^-CNtb]*f(.*)$/))],
  ['git', writtenByGit],
]);

/** The files or folders a command writes, by its own entry in WRITERS or by the option any program has (OUTPUT). */
function writtenBy(argv: string[]): string[] {
  const [program, ...args] = argv;
  const named = WRITERS.get(program)?.(args) ?? [];
  if (OTHER_OUTPUT.has(program) || SETS.test(program) || isReadOnly(argv)) return named;
  // Of a wrapper only its own options count: in `nohup grep -o x` the `-o` is grep's, in `time -o FILE ls` it isn't ls's.
  const own = isWrapper(program) ? (wrappedCommand(argv)?.own ?? args) : args;
  return [...named, ...valuesOf(own, OUTPUT)];
}

/**
 * Programs that remove or change the files they name without writing in them. They are not WRITERS, because those also
 * decide whether a line may have written a script it goes on to source, and `mkdir -p .venv` writes no script.
 */
const CHANGERS = new Map([
  ['rm', 'removes'],
  ['unlink', 'removes'],
  ['chmod', 'changes'],
  ['mkdir', 'changes'],
  ['touch', 'changes'],
]);

/** A mode of chmod's, which comes before the files: `+x`, `u=rw,go=`, `755`. */
const CHMOD_MODE = /^(?:[ugoa]*[-+=][rwxXstugo]*(?:[-+=,].*)?|[0-7]+)$/;

/** A file or folder a line writes, removes or changes. */
interface Touched {
  word: string;
  does: string;
  /** The folder the command is told to run in, which a relative word starts from. */
  folder?: string;
}

/** What one form of a command touches. */
function touchedBy(argv: string[]): Touched[] {
  const [program, ...args] = argv;
  const written = writtenBy(argv).map((word) => ({ word, does: 'writes' }));
  const does = CHANGERS.get(program);
  if (!does) return written;
  const operands = operandsOf(args);
  const files = program === 'chmod' && CHMOD_MODE.test(operands[0] ?? '') ? operands.slice(1) : operands;
  return [...written, ...files.map((word) => ({ word, does }))];
}

/** A word quail can't tell anything about, like any that starts with a variable. */
const UNTOLD = '$';

/** Whether a word is a path of its own, wherever it is read from. */
const isWhole = (word: string) => /^[/~]/.test(word);

/** The folder a command ends up in that starts in `outer` and is told to go to `own`: git's second `-C` from its first. */
function goesTo(outer: string | undefined, own: string): string {
  if (!outer || isWhole(own)) return own;
  return /^[\w.]/.test(own) ? `${outer}/${own}` : UNTOLD; // `$X` can be a path of its own
}

/** The folder a command is told to run in: `env -C DIR cp x y`, `git -C DIR clone URL`, `go build -C DIR -o FILE`. */
function runsIn(forms: string[][]): string | undefined {
  const folders = new Set<string>(); // a command with braces is there twice, as written and with them expanded
  for (const argv of forms) {
    const [program, ...args] = argv;
    // go takes its `-C` right after the subcommand.
    const own = new Map([
      ['env', wrappedCommand(argv)?.own ?? args],
      ['git', gitSubcommand(argv)?.globals],
      ['go', args.slice(1, 3)],
    ]);
    const named = valuesOf(own.get(program) ?? [], /^(?:-[^-uSPLU]*C=?|--C=?|--chdir=?)(.*)$/);
    if (named.length) folders.add(named.reduce(goesTo));
  }
  return folders.size > 1 ? UNTOLD : [...folders][0];
}

/** The folder of each command that is told of one, by its invocation. */
type Folders = Map<number, string | undefined>;

/** Where each command runs: in the folder it names, or in that of the command whose words hold it (`inWords`). */
function foldersRunIn(commands: Command[]): { folders: Folders; inWords: Folders } {
  const folders: Folders = new Map();
  const inWords: Folders = new Map();
  const holders = new Map(commands.map(({ invocation, heldBy }) => [invocation, heldBy]));
  // In the line's order, so a command comes before those in its words.
  for (const [invocation, forms] of formsByInvocation(commands)) {
    const own = runsIn(forms);
    const outer = inWords.get(holders.get(invocation) ?? -1);
    const folder = own === undefined ? outer : goesTo(outer, own);
    folders.set(invocation, folder);
    // git runs its aliases and settings in the repository's top folder, which can be further up than `-C` says.
    const isGit = forms.some(([program]) => program === 'git');
    inWords.set(invocation, isGit && folder !== undefined ? UNTOLD : folder);
  }
  return { folders, inWords };
}

/** Stands for the words xargs adds to its command: any path the rest of the line names. No line can hold a NUL. */
const FED = `${UNTOLD}\0`;

/** The options of xargs that name a word to put them in place of, not after a letter that takes the rest of the word. */
const FED_IN_PLACE = /^-[^-adEeLlnPsRSi]*[IJ](.*)$/;
const FED_IN_BRACES = /^(?:-[^-adEeLlnPsRSIJ]*i|--rep[a-z]*)$/;

/** xargs, or GNU parallel, at the start of a command or behind another wrapper, with its own options. */
function feeder(forms: string[][]): { argv: string[]; own: string[] } | undefined {
  const argv = forms.find(([program]) => program === 'xargs' || program === 'parallel');
  return argv && { argv, own: wrappedCommand(argv)?.own ?? argv.slice(1) };
}

/** The words that stand for what xargs is given: `%` in `xargs -I % sh -c 'touch %'`, and parallel's `{}`. */
function standIns(forms: string[][]): string[] {
  const { argv, own } = feeder(forms) ?? { argv: [], own: [] };
  const braces = argv[0] === 'parallel' || own.some((a) => FED_IN_BRACES.test(a)) ? ['{}'] : [];
  return [...valuesOf(own, FED_IN_PLACE), ...braces].filter((word) => word !== '');
}

/** The forms of a command with the words xargs adds at its end: `find /etc | xargs touch` touches files in /etc. */
function fedForms(forms: string[][]): string[][] {
  const { argv, own } = feeder(forms) ?? {};
  if (!argv || !own || own.some((a) => FED_IN_PLACE.test(a) || FED_IN_BRACES.test(a))) return forms;
  const inputs = argv[0] === 'parallel' ? argv.findIndex((word) => /^:::/.test(word)) : -1; // `parallel touch ::: a b`
  const command = inputs === -1 ? argv : argv.slice(0, inputs);
  const inPlace = argv[0] === 'parallel' && command.some((word) => word.includes('{'));
  return unwrapCommand(inPlace ? command : [...command, FED]);
}

/** Every file or folder a line touches that quail can tell: what it redirects to, and what its commands write. */
function touchedWords(line: ShellLine): Touched[] {
  const commands = [...formsByInvocation(line.commands)];
  const { folders, inWords } = foldersRunIn(line.commands);
  const from = (t: Touched, folder: string | undefined): Touched => (folder === undefined ? t : { ...t, folder });
  const written = line.redirects
    .filter(writesTo)
    .map(({ target, heldBy = -1 }) => from({ word: target, does: 'writes' }, inWords.get(heldBy)));
  const touched = commands.flatMap(([invocation, forms]) =>
    fedForms(forms).flatMap((argv) => {
      const installed = (installFolders(argv, forms[0]) ?? []).map((word) => ({ word, does: 'writes' }));
      return [...touchedBy(argv), ...installed].map((t) => from(t, folders.get(invocation)));
    }),
  );
  // The command xargs runs can be a script of its own, so its stand-ins are looked for in every command.
  const fed = [...new Set(commands.flatMap(([, forms]) => standIns(forms)))];
  return [...written, ...touched].map((t) => ({
    ...t,
    word: fed.reduce((w, name) => w.replaceAll(name, FED), t.word),
  }));
}

/** A path a touched word could lead to, and the folder it starts from. */
type Lead = WordPath & { from: string };

/** The folders a command could be told to run in, or undefined when quail can't tell. */
function foldersNamed(folder: string, cwd: string, fillIn: FillIn): string[] | undefined {
  const at = fillIn(folder)?.map((word) => wordPaths(word, cwd)[0]); // none for an empty word
  if (!at?.length || at.some((path) => !path || path.partial)) return;
  return at.map(({ known }) => physicalPath(cwd, known));
}

/** Where a word a command touches could lead, with the line's variables filled in, or undefined when quail can't tell. */
function leadsOf({ word, folder }: Touched, cwd: string, fillIn: FillIn): Lead[] | undefined {
  if (word.startsWith(FED)) return;
  const words = fillIn(word);
  const starts = folder === undefined ? [cwd] : foldersNamed(folder, cwd, fillIn);
  // find's `{}` is any file it finds.
  if (!words || words.some((filled) => filled.startsWith('{')) || (!starts && !words.every(isWhole))) return;
  return words.flatMap((filled) =>
    (isWhole(filled) || !starts ? [cwd] : starts).flatMap((from) =>
      wordPaths(filled, from).map((path) => ({ ...path, from })),
    ),
  );
}

/**
 * Whether a word such as `$PWD/$f` can turn into several, of which only the first is in the folder: bash splits what
 * `read` put in `f`, and a list has many. In quotes it stays one word, except for `$@`.
 */
function mayBeSeveral(word: string, line: ShellLine): boolean {
  if (!/^\$.+\$/s.test(word)) return false;
  if (/\$\{?@/.test(word)) return true;
  const quoted = `"${word}"`;
  return !line.texts[0].includes(quoted) || line.texts[0].replaceAll(quoted, '').includes(word);
}

/** System folders and /etc, by any of macOS's names for them. The volume finds /etc for /ETC. */
const SYSTEM_FOLDERS = [
  ...['/etc', '/usr', '/bin', '/sbin', '/opt', '/nix', '/Library', '/Applications', '/System'],
  ...['/var/spool/cron', '/var/at'], // cron's jobs
];
const SYSTEM_PATH = new RegExp(`^(?:/private)?(?:${SYSTEM_FOLDERS.join('|')})(?:/|$)`, 'i');

/** Whether a real path is in a folder programs are run from by name, or is the folder around one (`~/.cargo`). */
function isProgramFolder(real: string, searched: string[]): boolean {
  const home = realRoot(homedir());
  if (real === home) return false;
  for (let at = join(real, 'bin'); at !== home && within(home, at); at = dirname(at))
    if (TOOLCHAIN_FOLDER.test(relative(home, at))) return true;
  return searched.some((folder) => within(folder, real) || real === dirname(folder));
}

/** The start of a word that names someone's folder, `~root/x`. Quoted, it is only a file's name. */
const SOMEONES_FOLDER = /^~[^/]/;

/**
 * The words of a line the shell could read as SOMEONES_FOLDER: a redirection's, and any in a command with a `~` that
 * isn't right after a quote or a `\` (but zsh reads `''~root` as `~root`). Word leaves a `~$Report.docx` beside an open
 * document.
 */
const folderWords = (line: ShellLine): Set<string> =>
  new Set([
    ...line.redirects.map(({ target }) => target),
    ...line.commands
      .filter(({ raw }) => /(?:^|[^\w'"\\$]|''|"")~/.test(raw))
      .flatMap(({ argv }) => argv.filter((word) => SOMEONES_FOLDER.test(word))),
  ]);

/** A version, which names no program: `pip install x>=2.0` without its quotes. */
const VERSION = /^=[\d.,]+$/;

/** Arithmetic with nothing in it that could quote, nest or run: `((i>=max))`. */
const ARITHMETIC = /\(\([^()'"`\\\n]*\)\)/g;

/**
 * Why a line that writes to a system path, or puts a program where names are looked up, has to ask, or undefined.
 * `echo x > /etc/hosts` asks by its text (DANGEROUS), which quotes and `cp x /etc/hosts` get past, and after
 * `cp x ~/bin/cat` every `cat` is that file (#443). Taking a file away there counts too: the name then runs another
 * program (#458). On the Mac the sandbox stops most of this, but not in the tool folders it lets commands write, such
 * as `~/.pyenv` (CACHE_DIRS in sandbox.ts); quail web has none.
 */
function installedWriteReason(line: ShellLine, cwd: string, root: string): string | undefined {
  const touched = touchedWords(line);
  if (!touched.length) return;
  const top = realRoot(root);
  // The project's own files are its business, unless the project is a folder around the home folder.
  const inProject = (path: string) => within(top, path) && !within(top, realRoot(homedir()));
  const searched = (process.env.PATH ?? '')
    .split(':')
    .filter((folder) => folder.startsWith('/'))
    .map((folder) => realTarget(folder) ?? folder)
    .filter((folder) => !inProject(folder));
  // `((i>=max))` reads as a write to `=max`. It only compares, unless the rest of the line has a `=name` too.
  const rest = line.texts[0].replace(ARITHMETIC, ' ');
  const compares = rest !== line.texts[0] && !/[\s>{,|!&]=[^=\s]/.test(rest);
  const folders = folderWords(line);
  const fillIn = fillsIn(line, cwd, process.env);
  const looked = new Set<string>();
  for (const touching of touched) {
    const { word, does, folder } = touching;
    const isFed = word.startsWith(FED);
    const shown = isFed ? 'the files xargs is given' : word;
    const system = does === 'writes' ? 'writes to a system path' : 'changes a system path';
    const installed = `${does} files where your programs are installed (${shown}), so it can change what a name runs`;
    if (/^=[^=]/.test(word) && !compares && !VERSION.test(word)) return installed; // zsh's `=cat` is the program cat
    if (SOMEONES_FOLDER.test(word) && folders.has(word))
      return `${does} ${word}, and quail can't tell which folder that is`;
    // Words quail can't follow all lead to the same places, so they are looked up once for each verb.
    const own = leadsOf(touching, cwd, fillIn);
    const isLoose = mayBeSeveral(word, line) && !!fillIn(word)?.some((filled) => /.[$`]/s.test(filled));
    const leads = own && isLoose ? [...own, ...anyPath(line, cwd, false, fillIn)] : own;
    const place = leads ? `${does} ${word} in ${folder}` : `${does} ${isFed}`;
    if (looked.has(place)) continue;
    looked.add(place);
    for (const { path, partial, known, from } of leads ?? anyPath(line, cwd, isFed, fillIn)) {
      const named = physicalPath(from, known);
      // `rm` takes away a link, not what it leads to: `.venv/bin/python` is the project's, `~/bin/cat` is not.
      const link = join(realTarget(dirname(named)) ?? dirname(named), basename(named));
      const real = does === 'removes' ? link : (realTarget(named) ?? path);
      if (inProject(real)) continue;
      if (SYSTEM_PATH.test(path) || SYSTEM_PATH.test(real) || (partial && couldBe(path, SYSTEM_FOLDERS))) return system;
      if (isProgramFolder(real, searched) || (partial && couldBe(real, searched))) return installed;
    }
  }
}

/** The options with which grep and ripgrep print the names of files, or the lines without a match. */
const PRINTS_NO_MATCH = /^(?:-[A-Za-z]*[lv]|--(?:files-with|inv)[a-z-]*$)/;

/**
 * Every path on a line: where a written word could lead that starts with something quail can't follow (`read d; cp a
 * $d/x`), or where the files come from that xargs is given (`fed`), which its own words don't say. What `grep -l` looks
 * for is no path.
 */
function anyPath(line: ShellLine, cwd: string, fed: boolean, fillIn: FillIn): Lead[] {
  const xargs = new Set(line.commands.filter(({ argv }) => argv[0] === 'xargs').map(({ invocation }) => invocation));
  // The words of `a=(/etc/hosts b)` are read as a command, whose first word is no program.
  const holdsList = line.texts[0].includes('=(');
  const words = line.commands
    .filter(({ invocation }) => !fed || !xargs.has(invocation))
    .flatMap(({ argv, nested }) => {
      const patterns = argv[0] === 'find' || argv.some((a) => PRINTS_NO_MATCH.test(a)) ? patternWords(argv) : undefined;
      return argv.filter((w, i) => (i > 0 || SETS.test(w) || (nested && holdsList)) && !patterns?.has(i));
    });
  const written = line.redirects.filter(writesTo).map(({ target }) => target);
  const filled = new Set([...words, ...written].flatMap((w) => fillIn(w) ?? [w]));
  return [...filled].flatMap((w) => wordPaths(w, cwd).map((path) => ({ ...path, from: cwd })));
}

/** What classifyCommand needs to know besides the line. */
export interface ClassifyOptions {
  /** Whether a delete can be undone (see ToolContext). */
  deleteRecoverable?: (paths: string[]) => boolean;
  /**
   * Unless quail asks, the command runs in the macOS sandbox. That stops most installs outside the project, and quail
   * then asks whether to run them again outside (src/agent/rerun.ts), so asking first would be asking twice. It lets
   * commands write the tool folders in its CACHE_DIRS, so `pip install` for a Python in `~/.pyenv` goes ahead.
   */
  sandboxed?: boolean;
}

/** Names that are never deleted automatically, whatever the checkpoints say: git's history and quail's own state. */
const PROTECTED_NAMES = new Set(['.git', '.quail']);

/** A command's words that aren't options, and everything after a literal `--`: what `rm` deletes or `cp` copies. */
function operandsOf(args: string[]): string[] {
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
 * Whether an rm operand (relative to `cwd`) names a scratch file: a plain path (PLAIN_OPERAND, no `..`, no trailing
 * `/` or `.`) whose folder is, by real path, inside a temp folder (scratchRoots) and outside the project at `top`,
 * naming a regular file or nothing at all. The operand itself is not followed, since rm removes a symlink and not what
 * it points to; but a symlink isn't a regular file, so it asks, as do a folder, a socket, a FIFO, a device, the temp
 * folder itself, and a path quail can't stat.
 */
function scratchFile(operand: string, cwd: string, top: string): boolean {
  const names = operand.split('/');
  if (!PLAIN_OPERAND.test(operand) || names.includes('..') || ['', '.'].includes(names[names.length - 1])) return false;
  const abs = resolve(cwd, operand);
  let real: string;
  try {
    real = join(realpathSync.native(dirname(abs)), basename(abs));
  } catch {
    return false;
  }
  if (within(top, real) || !scratchRoots().some((root) => within(root, real) && real !== root)) return false;
  try {
    return lstatSync(real).isFile();
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'ENOENT';
  }
}

/**
 * Whether every `rm` in the line deletes only scratch files in a temp folder (scratchFile) or project files that
 * `recoverable` says can be undone, so its RM_FORCED danger can be left out. Each path must be one or the other, and
 * `recoverable` is asked about the project files alone, and a scratch file only counts when nothing before the rm can
 * have moved something there (nothingRunsBeforeRm). It must be a plain `rm` the line states itself: a wrapper
 * (`sh -c`, `xargs`, `sudo`, `find -exec`, `command`) that holds an `rm -rf` keeps the danger, and so does a line
 * quail can't read in full, a glob, a variable, or a path that leads outside the project through a symlink or `..`.
 */
function explainedDelete(
  line: ShellLine,
  cwd: string,
  root: string,
  recoverable: ((paths: string[]) => boolean) | undefined,
): boolean {
  if (line.opaqueOther) return false;
  // In any case: `find app -execdir RM -rf src ;` is the same wrapper around the same rm, and its raw text must name
  // it, or only the unwrapped `rm -rf src` is seen and the wrapper's danger is explained away with the wrong folder.
  const forced = line.commands.filter((c) => matchesDanger(RM_FORCED, c.raw) || RM_FORCED.test(c.argv.join(' ')));
  if (!forced.length || forced.some((c) => c.argv[0].toLowerCase() !== 'rm')) return false;
  const top = realRoot(root);
  const paths: string[] = [];
  let scratch = false;
  for (const { argv, unresolved } of line.commands) {
    if (argv[0] !== 'rm') continue;
    const operands = operandsOf(argv.slice(1));
    if (unresolved || !operands.length) return false;
    for (const operand of operands) {
      if (scratchFile(operand, cwd, top)) {
        scratch = true;
        continue;
      }
      const real = deletedPath(operand, cwd, root);
      if (real === undefined) return false;
      paths.push(real);
    }
  }
  if (scratch && !nothingRunsBeforeRm(line)) return false;
  return !paths.length || (recoverable?.(paths) ?? false);
}

/**
 * Whether no statement on the line can change a scratch path before an rm deletes it. scratchFile looked at the path
 * before anything ran, so `mv ~/Documents /tmp/x; rm -rf /tmp/x` would find nothing there and delete the folder. Every
 * rm must be a top-level statement, and every statement before the last rm must only read (READ_ONLY) or be an rm,
 * which can't put anything anywhere. A `&` or a pipe runs statements side by side, so then every statement must.
 */
function nothingRunsBeforeRm({ statements, connectors, commands }: ShellLine): boolean {
  const isRm = (argv: string[]) => argv[0] === 'rm';
  if (commands.filter((c) => isRm(c.argv)).length !== statements.filter((s) => isRm(s.argv)).length) return false;
  const harmless = (argv: string[]) => isRm(argv) || isReadOnly(argv);
  if (connectors.some((c) => c === '&' || PIPES.has(c))) return statements.every((s) => harmless(s.argv));
  const lastRm = statements.findLastIndex((s) => isRm(s.argv));
  return statements.slice(0, lastRm).every((s) => harmless(s.argv));
}

/** find tests whose value is a pattern matched against paths, not a path to work on. */
const FIND_PATTERN_TESTS = new Set(['-path', '-ipath', '-wholename', '-iwholename', '-regex', '-iregex']);
/**
 * The first `-e` or `-f` in a word of short options: any other can stand before it, a digit or ripgrep's `-.` too. In
 * ripgrep `-g`, `-t`, `-T`, `-E` and `-r` take the rest of the word, whatever it says.
 */
const [GREP_PATTERN_OPTION, RG_PATTERN_OPTION] = [/^-[^-]*?[ef]/, /^-[^-gtTEr]*?[ef]/];
/** Options of grep and ripgrep whose value is a glob that filters files, whatever it says. */
const SEARCH_GLOB_OPTIONS = ['--exclude', '--exclude-dir', '--include', '--include-dir', '--glob', '--iglob', '-g'];

/** Which words of one find, grep or ripgrep command are patterns to match, not paths it touches. */
function patternWords(argv: string[]): Set<number> {
  const found = new Set<number>();
  const program = programName(argv[0] ?? '');
  if (program === 'find') {
    for (let i = 0; i + 1 < argv.length; i++) if (FIND_PATTERN_TESTS.has(argv[i])) found.add(i + 1);
    return found;
  }
  const git = gitSubcommand(argv);
  if (git?.subcommand === 'grep') {
    const at = argv.length - git.args.length - 1;
    return new Set([...patternWords(argv.slice(at))].map((i) => i + at));
  }
  if (!['grep', 'egrep', 'fgrep', 'rg'].includes(program)) return found;
  const patternOption = program === 'rg' ? RG_PATTERN_OPTION : GREP_PATTERN_OPTION;
  let patternGiven = program === 'rg' && argv.includes('--files');
  let positional: number | undefined;
  for (let i = 1; i < argv.length; i++) {
    const word = argv[i];
    if (word === '--') {
      positional ??= i + 1;
      break;
    }
    const attached = SEARCH_GLOB_OPTIONS.some((o) => o.startsWith('--') && word.startsWith(`${o}=`));
    const [options] = patternOption.exec(word) ?? [];
    if (attached) found.add(i);
    else if (/^--(?:reg|fil)[a-z]*=/.test(word)) {
      // `--regexp=PATTERN`, `--file=PATH`, also cut short; only the first is a pattern.
      patternGiven = true;
      if (word.startsWith('--reg')) found.add(i);
    } else if (SEARCH_GLOB_OPTIONS.includes(word)) found.add(++i);
    else if (/^--reg[a-z]*$/.test(word)) {
      patternGiven = true;
      found.add(++i);
    } else if (word === '--files') {
      patternGiven = true; // ripgrep lists the files of the folders it is given, and looks for nothing
    } else if (word === '--file') {
      patternGiven = true;
      i++; // patterns come from a file, which is a path
    } else if (options) {
      // `-e PATTERN`, `-ne PATTERN` or `-ePATTERN` gives the pattern by option, so no word by position is one. `-f FILE`
      // gives patterns in a file, which is a path.
      patternGiven = true;
      const pattern = options.endsWith('e');
      if (options === word) {
        i++;
        if (pattern) found.add(i);
      } else if (pattern) found.add(i);
    } else if (!word.startsWith('-') && positional === undefined) positional = i;
  }
  // Without -e or -f the first word that is not an option is the pattern. A mistake (a value of -m taken for it) can
  // only leave a path counted as a path.
  if (!patternGiven && positional !== undefined) found.add(positional);
  return found;
}

/** Whether the reader sees a line in full, and every program on it only reads and only pipes join them. */
const isPlainReading = (line: ShellLine): boolean =>
  !line.opaqueOther &&
  line.statements.length > 0 &&
  line.connectors.every((c) => c === '|') &&
  line.statements.every((s) => isReadOnly(s.argv));

/** A word that leads where the line doesn't say: by a variable or a command in it, or by `~-` or `~name`. */
const LEADS_UNSEEN = /[$`]|^~(?!\/|$)/;

/**
 * Whether a line has the name of a file with money records in it (moneyTextReason) and reads none: it looks for the
 * name in other files (`rg money.db`), or lists what the project has by it (`ls money-backups`). Where a word leads is
 * up to the look at its path, so every word has to say it. Any other line that has the name asks, as one that opens
 * `money.db` in a folder quail doesn't know, or hands the name to another program.
 */
function onlyNamesMoney(line: ShellLine, cwd: string, root: string): boolean {
  if (!isPlainReading(line) || line.redirects.some(({ target }) => moneyTextReason(target))) return false;
  let isNamed = false;
  for (const { argv } of line.commands) {
    const patterns = onlyPatterns(argv, line);
    for (const [i, word] of argv.entries()) {
      const isPattern = patterns.has(i);
      if (!isPattern && LEADS_UNSEEN.test(word)) return false;
      if (!moneyTextReason(word)) continue;
      if (!isPattern && !(argv[0] === 'ls' && isInProject(word, cwd, root))) return false;
      isNamed = true;
    }
  }
  return isNamed;
}

/** Whether a word is written out in full and leads to a place in the project, through any link on the way. */
function isInProject(word: string, cwd: string, root: string): boolean {
  const real = PLAIN_OPERAND.test(word) && !word.startsWith('-') ? realTarget(physicalPath(cwd, word)) : undefined;
  return real !== undefined && within(realRoot(root), real);
}

/** Why a line, `cmd`, that names a file with money records may read it. Without a folder that can't be told. */
const moneyReadReason = (line: ShellLine, cmd: string, cwd?: string, root?: string): string | undefined =>
  cwd !== undefined && root !== undefined && onlyNamesMoney(line, cwd, root) ? undefined : moneyTextReason(cmd);

/**
 * The text the runs-later markers are looked for in, without the tool pictures the line only reads (pictureReads). A
 * line the reader sees in full, where every program only reads and only pipes join them, gets its words with the
 * patterns taken out (`find . -not -path './.git/*'`, `grep -v '.git/'` exclude .git, they don't touch it). Any
 * other line is searched as written, less the words that are exactly such a picture.
 */
function runsLaterText(line: ShellLine, cmd: string, pictures: Set<string>): string {
  if (!isPlainReading(line))
    return pictures.size
      ? cmd
          .split(/\s+/)
          .filter((word) => !pictures.has(word))
          .join(' ')
      : cmd;
  return line.commands
    .flatMap((c) => {
      const patterns = patternWords(c.argv);
      return c.argv.filter((word, i) => !patterns.has(i) && !pictures.has(word));
    })
    .join('\n');
}

/** cp options that only change how a copy is made, the same on macOS and GNU: none links, targets or backs up. */
const CP_COPY_FLAGS = /^-[aRrpPLHfinvcXx]+$/;

/** The words a plain `cp` copies from: every operand but the last. Any other option leaves none (fails closed). */
function cpSources(argv: string[]): number[] {
  const operands: number[] = [];
  let dashes = false;
  for (let i = 1; i < argv.length; i++) {
    const word = argv[i];
    if (!dashes && word === '--') dashes = true;
    else if (!dashes && word.startsWith('-')) {
      if (!CP_COPY_FLAGS.test(word)) return [];
    } else operands.push(i);
  }
  return operands.slice(0, -1);
}

/** macOS `open` options that only choose how a file is shown. `--stdout` and the like write a file, so they don't. */
const OPEN_FLAGS = new Set(['-R', '-g', '-W', '-n', '-F']);

/** The files a plain macOS `open` shows. `-a APP` and `-b ID` name the app; any other option leaves none. */
function openFiles(argv: string[]): number[] {
  const files: number[] = [];
  for (let i = 1; i < argv.length; i++) {
    const word = argv[i];
    if (word === '-a' || word === '-b') i++;
    else if (word.startsWith('-')) {
      if (!OPEN_FLAGS.has(word)) return [];
    } else files.push(i);
  }
  return files;
}

/** Whether word `i` of a command is only read by it: any word of a READ_ONLY command, a cp source, a file open shows. */
function onlyReads(argv: string[], i: number): boolean {
  if (i === 0) return false;
  if (isReadOnly(argv)) return true;
  if (argv[0] === 'cp') return cpSources(argv).includes(i);
  if (argv[0] === 'open') return openFiles(argv).includes(i);
  return false;
}

/**
 * The words of a line that name a tool picture (isToolPicturePath) and are only read wherever they appear, so the
 * `.quail` they mention needs no human: `cp .quail/images/x.png assets/`, `open .quail/images/x.png`. Fails closed:
 * - the line must be one statement the reader sees in full, with nothing fed into it (no pipe, `<` or here-doc), so
 *   no other command can act on a name a read-only one prints (`echo .quail/images/x.png | xargs rm`);
 * - a word that any command form could write, move or delete (a wrapper's argument included), or that a redirection
 *   writes, is left out;
 * - the word must appear in the raw line no more often than in the statement's words, so a copy hidden in a code
 *   string (`python3 -c '… " .quail/images/x.png " …'`) keeps its `.quail` for the text backstop.
 */
function pictureReads(line: ShellLine, cmd: string, cwd: string, root: string): Set<string> {
  const reads = new Set<string>();
  if (line.opaqueOther || line.feedsInput || line.statements.length !== 1) return reads;
  const picture = (word: string) =>
    word.toLowerCase().includes('.quail') &&
    PLAIN_OPERAND.test(word) &&
    isToolPicturePath(physicalPath(cwd, word), root);
  const written = new Set(line.redirects.filter(writesTo).map((r) => r.target));
  for (const { argv } of line.commands)
    argv.forEach((word, i) => {
      if (!picture(word)) return;
      if (onlyReads(argv, i)) reads.add(word);
      else written.add(word);
    });
  const { argv } = line.statements[0];
  const tokens = cmd.split(/\s+/);
  const count = (words: string[], word: string) => words.filter((w) => w === word).length;
  for (const word of reads) if (written.has(word) || count(tokens, word) > count(argv, word)) reads.delete(word);
  return reads;
}

/** classifyCommand for `cmd` run in `cwd`, inside the project at `root`. */
function classifyLine(
  cmd: string,
  cwd: string | undefined,
  root: string | undefined,
  o: ClassifyOptions,
): { safe: boolean; danger?: string } {
  const inline = asInlineCode(cmd);
  if (inline !== undefined) return classifyLine(inline, cwd, root, o);
  const line = parseShellLine(cmd);
  // Only the RM_FORCED pattern is skipped, and only when every rm in the line deletes a scratch file in a temp folder
  // or a project file the checkpoints can restore.
  const rmExplained = cwd !== undefined && root !== undefined && explainedDelete(line, cwd, root, o.deleteRecoverable);
  const pictures = cwd !== undefined && root !== undefined ? pictureReads(line, cmd, cwd, root) : new Set<string>();
  const facts = { cwd, root, pictures, sandboxed: o.sandboxed };
  const danger =
    lineDanger(cmd, line, { ...facts, rmExplained }) ??
    loadedDanger(cmd, line, facts, (text) => lineDanger(text, parseShellLine(text), facts));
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

/** What classifyLine works out about a line before it looks for danger. */
interface LineFacts {
  cwd: string | undefined;
  root: string | undefined;
  sandboxed: boolean | undefined;
  /** Tool pictures the line only reads (pictureReads). */
  pictures: Set<string>;
  /** Every `rm` on the line deletes only what can come back or is scratch (explainedDelete). */
  rmExplained?: boolean;
}

/** Why `cmd` needs a human by what is written on it, or undefined. What it loads from files is loadedDanger's job. */
function lineDanger(cmd: string, line: ShellLine, facts: LineFacts): string | undefined {
  const { cwd, root, pictures, rmExplained } = facts;
  const texts = dangerTexts(line);
  return (
    DANGEROUS.find(
      ([pattern]) => !(rmExplained && pattern === RM_FORCED) && texts.some((text) => matchesDanger(pattern, text)),
    )?.[1] ??
    argvDanger(line, cwd) ??
    unresolvedDanger(line) ??
    killProbeDanger(cmd, line) ??
    (cwd === undefined ? undefined : commandPathReason(line, cwd, root, pictures)) ??
    secretTextReason(cmd) ??
    moneyReadReason(line, cmd, cwd, root) ??
    privateTextReason(cmd) ??
    runsLaterTextReason(runsLaterText(line, cmd, pictures)) ??
    (line.feedsInput && line.commands.some((c) => runsItsInput(c.argv)) ? 'runs its input as code' : undefined) ??
    (line.commands.some((c) => FOLDER_CHANGERS.has(c.argv[0]))
      ? 'changes folder, so quail cannot follow the paths after it (a cd into the project or /tmp first is fine)'
      : undefined) ??
    // opaqueOther, not opaque: a quiet redirect (`2>&1`) hides nothing, so the word `eval` or `cd` in `npm run eval 2>&1`
    // is only a word (#271).
    (line.opaqueOther ? HIDING.find(([pattern]) => pattern.test(cmd))?.[1] : undefined) ??
    unseenCodeDanger(cmd, line, facts)
  );
}

// ── paths a command touches ─────────────────────────────────────────────────

/** Where a word could point, relative to cwd, with `~` and `$HOME` expanded. */
interface WordPath {
  path: string;
  /** Only the start is known: the word goes on with a glob or an expansion (`~/.s*`, `~/$X`). */
  partial: boolean;
  /** The known part as written, `~` expanded but `..` kept (see physicalPath). */
  known: string;
  /** The folder its last name is in (see folderOf): this one for `.*`, whose known part alone would be a folder. */
  folder: string;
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
 * How a word could name a path: itself, the value in `--opt=value` or `NAME=value`, and either one without a leading
 * `@` (curl's `-d @file` and `-F key=@file` upload the file), each with the home folder written out, and `.` for `~+`.
 */
function pathForms(word: string): string[] {
  const eq = word.indexOf('=');
  const words = eq > 0 ? [word, word.slice(eq + 1)] : [word];
  const forms = words.flatMap((w) => (w.startsWith('@') ? [w, w.slice(1)] : [w]));
  return forms.map((form) => form.replace(/^(~(?=\/|$)|\$HOME\b|\$\{HOME\})/, homedir()).replace(/^~\+(?=\/|$)/, '.'));
}

/** A wildcard that also matches `..` in the Mac's bash: `.*`, `.?`, `..*`. */
const MATCHES_PARENT = /^\.(?:\*+|\?\**|\.\*+)$/;

/** The folder a word's last name is in: `base`, that of its known part, or one above it for each `.*` further on. */
function folderOf(base: string, word: string, known: string): string {
  const wildcards = word.slice(known.lastIndexOf('/') + 1).split('/');
  return wildcards.slice(0, -1).reduce((folder, name) => (MATCHES_PARENT.test(name) ? dirname(folder) : folder), base);
}

/** Where a word could lead, in each of its forms, as far as it is written out. */
function wordPaths(word: string, cwd: string): WordPath[] {
  const found: WordPath[] = [];
  for (const expanded of pathForms(word)) {
    const unknown = expanded.search(UNKNOWN_FROM);
    const known = unknown < 0 ? expanded : expanded.slice(0, unknown);
    if (!known) continue; // `$X/…`: can't say where it leads
    const folder = folderOf(resolve(cwd, known.slice(0, known.lastIndexOf('/') + 1)), expanded, known);
    found.push({ path: resolve(cwd, known), partial: unknown >= 0, known, folder });
  }
  return found;
}

/** A partly known path that could still turn into one of these (`~/.s*` could be `~/.ssh`). */
const couldBe = (prefix: string, paths: string[]) =>
  paths.some((p) => p.toLowerCase().startsWith(prefix.toLowerCase()) || within(p.toLowerCase(), prefix.toLowerCase()));

/**
 * Why a glob outside the project may read an environment file: `cat ../other/.env*` can expand to `../other/.env`,
 * which asks when named plainly. Only the last segment is judged for its name, and the folder it sits in must be
 * outside the project (a glob there that reaches a `.env` is the project's own). A folder that is itself a glob
 * (`../*\/.env`) is outside when its known start is.
 */
function envGlobReason(word: string, { folder }: WordPath, root: string): string | undefined {
  if (within(realRoot(root), realTarget(folder) ?? folder)) return;
  if (couldBeEnvFileName(word.slice(word.lastIndexOf('/') + 1)))
    return `may read an environment file outside the project (${word}), and those usually hold secrets`;
}

/** Programs that read, or name, every file under a folder they are given (grep, ls and du only when told to). */
const RECURSIVE_READERS = new Set(['rg', 'ag', 'ack', 'find', 'fd', 'tree', 'tar', 'zip', 'rsync', 'scp']);
const GREPS = new Set(['grep', 'egrep', 'fgrep', 'zgrep']);

/** grep's ways to recurse: `-r`, `-3R`, `--recu`, and `recurse` in any case after `-d`, `-nd` or `--dir`. */
function grepRecurses(args: string[]): boolean {
  if (hasOption(args, '-r', '-R', '--recursive', '--dereference-recursive')) return true;
  return args.some((arg, i) => {
    const [option, action = args[i + 1]] = arg.split('=');
    const saysHow = /^-[^-]*d$/.test(option) || isOption(option, '--directories');
    return saysHow && action?.toLowerCase() === 'recurse';
  });
}

const listsRecursively = (args: string[]) => hasOption(args, '-R', '--recursive');

/** `git diff A B` compares any two folders, in a repository or not, and prints every file in them. */
const isGitDiff = (argv: string[]) => gitSubcommand(argv)?.subcommand === 'diff';

function readsRecursively(argv: string[]): boolean {
  const [program, ...args] = argv;
  if (RECURSIVE_READERS.has(program)) return true;
  if (GREPS.has(program)) return grepRecurses(args);
  if (program === 'ls') return listsRecursively(args);
  if (program === 'du') return hasOption(args, '-a', '--all');
  if (program === 'cp') return hasOption(args, '-r', '-R', '-a', '--recursive', '--archive');
  return isGitDiff(argv);
}

/** Where the tests of a find command begin (`-name '.*'`): after its options (`-H`, `-f FOLDER`, `--`) and folders. */
function findTests(argv: string[]): number {
  let at = 1;
  while (/^-(?:[HLPEXdsx]+$|[HLPEXdsx]*f)/.test(argv[at] ?? '')) at += /^-[HLPEXdsx]*f$/.test(argv[at]) ? 2 : 1;
  if (argv[at] === '--') at++;
  const test = argv.findIndex((word, i) => i >= at && /^[-(!]/.test(word));
  return test < 0 ? argv.length : test;
}

/**
 * The words of one command that are patterns and nothing else (patternWords). For one with a wildcard the shell can
 * fill in several names (`rg *`): the first is the pattern then, and the rest are files to search.
 */
const onlyPatterns = (argv: string[], { wildcards }: ShellLine): Set<number> =>
  new Set([...patternWords(argv)].filter((i) => !wildcards.includes(argv[i])));

/** Which words of one command name what it goes through, when it reads recursively: no pattern, and no test of find's. */
function searchedWords(argv: string[], line: ShellLine): Set<number> {
  if (!readsRecursively(argv)) return new Set();
  const patterns = onlyPatterns(argv, line);
  const end = programName(argv[0]) === 'find' ? findTests(argv) : argv.length;
  return new Set([...argv.keys()].filter((i) => i > 0 && i < end && !patterns.has(i)));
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

/**
 * Why writing `abs` runs later or changes quail's settings or checkpoints, judged on its real path relative to the
 * project, or as it is when outside.
 */
function writeRunsLaterReason(abs: string, cwd: string): string | undefined {
  const root = realRoot(cwd);
  const real = realTarget(abs) ?? abs;
  return (
    firstReason([...new Set([abs, real])], (form) =>
      runsLaterReason(within(root, form) ? relative(root, form) : form),
    ) ?? quailWriteReason(real, cwd)
  );
}

/**
 * Why a command needs a human in every mode because of the paths it names: it reads a secret location
 * (`cat ~/.ssh/id_rsa`, `grep -r . ~/.ssh`, `rg key ~`), or it writes a file that runs later outside the sandbox
 * (`echo x > .git/hooks/pre-commit`, `cp x .husky/`, `git config core.hooksPath x`). Every word of every command
 * counts for secrets, nested and unwrapped ones included. For writes it is every redirection's file, and every
 * word of a command that isn't read-only, since quail can't know which of its arguments it writes. The lists and
 * the path rules are the file tools' own, from sensitive.ts. Words resolve against `cwd`; the project they are
 * judged against (a `.env` outside it, a hook inside it) is `root`, which differs after a leading `cd`. The words in
 * `pictures` are tool pictures the line only reads (pictureReads), so they are never taken for writes.
 */
function commandPathReason(line: ShellLine, cwd: string, root = cwd, pictures = new Set<string>()): string | undefined {
  const secret = commandSecretReason(line, cwd, root);
  if (secret) return secret;
  const projectFiles = [...new Set([cwd, root])].flatMap((dir) =>
    RUNS_LATER_NAMES.map((name) => join(resolve(dir), name)),
  );

  const looked = new Set(pictures); // each word is looked up on disk once
  const writeReason = (word: string) => {
    if (looked.has(word)) return;
    looked.add(word);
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
    // A package named `cat` isn't the read-only cat, and a wrapper may write a file it names (`script FILE cat x`).
    const onlyReads = isReadOnly(program) && !forms.some(runsPackage);
    const wrapperWords = forms.flatMap((form) => form.slice(0, Math.max(0, form.length - program.length)));
    for (const word of new Set(onlyReads ? wrapperWords : forms.flat())) {
      const reason = writeReason(word);
      if (reason) return reason;
    }
  }
}

/** How far a pattern can lead, to compare two: a `**` goes further than any number of other wildcards. */
const walkLength = (pattern: string): number =>
  pattern.split('/').reduce((sum, part) => sum + (part === '**' ? 1000 : WILDCARD.test(part) ? 1 : 0), 0);

/**
 * A word as a pattern to walk: from a variable or a brace on, it can be anything. Undefined when it starts with one,
 * since that can't say where it leads.
 */
function patternOf(form: string): string | undefined {
  const unwritten = form.search(/[{$`]/);
  if (!form || unwritten === 0) return;
  return unwritten < 0 ? form : `${form.slice(0, unwritten)}*`;
}

const isLn = ({ argv }: Command): boolean => /^g?ln$/.test(programName(argv[0] ?? ''));

/** The walk for the patterns of a line run in `cwd`, which knows the links that `ln` makes on it. */
function walkFor(line: ShellLine, cwd: string, root: string, fillIn: FillIn): PatternWalk {
  const isSecret = secretsIn('/', root);
  const walk = new PatternWalk({
    cwd: realTarget(cwd) ?? cwd,
    hidden: HIDDEN_MATCH.test(line.texts[0]),
    reasonFor: (path, real) => (real === undefined || isSecret(real) ? secretPathReason(path, root) : undefined),
    isNear: isNearSecret,
  });
  const patterns = (word: string) => (fillIn(word) ?? [word]).map((filled) => patternOf(pathForms(filled)[0]));
  for (const { argv } of line.commands.filter(isLn)) {
    const args = argv.slice(1);
    const isSymbolic = args.some((a) => /^-[^-]*s|^--s/.test(a));
    const places = copies(args);
    const targets = operandsOf(args).filter((operand) => !places.includes(operand));
    for (const place of places.length ? places.flatMap(patterns) : ['.'])
      if (place !== undefined) for (const target of targets.flatMap(patterns)) walk.addLink(target, place, isSymbolic);
  }
  return walk;
}

/**
 * What may be the value of a short option it stands right behind (`file -fnames`, `grep -rf../names`, ripgrep's
 * `-.f../names`), or nothing.
 */
function attachedValues(word: string): string[] {
  const letters = /^-((?:\w|\.(?=\w)){1,8})/.exec(word)?.[1] ?? '';
  return [...letters].map((_, i) => word.slice(i + 2)).filter(Boolean);
}

/** What a word of a command is judged against, for its secrets. */
interface SecretLook {
  cwd: string;
  root: string;
  /** Every secret location, by name and by real path. */
  secrets: string[];
  /** The line it stands on. */
  line: ShellLine;
  /** The line lets a wildcard match hidden files (HIDDEN_MATCH). */
  hidden: boolean;
}

/** Where a word leads by name, and as programs walk it: `link/../x` is beside what `link` leads to. */
const placesOf = ({ path, known }: WordPath, cwd: string) => [...new Set([path, physicalPath(cwd, known)])];

/** Why a word leads to a secret location or may do so, by what is written out of it. */
function writtenSecretReason(word: string, { cwd, root, secrets }: SecretLook): string | undefined {
  return firstReason(wordPaths(word, cwd), (wordPath) =>
    firstReason(placesOf(wordPath, cwd), (place) => {
      if (!wordPath.partial) return secretPathReason(place, root);
      return couldBe(place, secrets) ? `may read a secret location (${word})` : envGlobReason(word, wordPath, root);
    }),
  );
}

/**
 * Why a word's wildcard reads a secret location that its text doesn't show, looked up on disk as the shell does: with
 * nothing written out before it (a star for `Library` in the home folder), or by a link that leads there. With
 * `isSearched` the command goes through what matches, so a folder that holds one counts too.
 */
function wildcardSecretReason(word: string, look: SecretLook, isSearched = false): string | undefined {
  const { cwd, root, hidden, secrets } = look;
  // A variable that can't be told, or no wildcard.
  if (/[$`]/.test(word) || !/[*?[]/.test(word)) return;
  const judge = isSearched ? searchSecretReason : secretPathReason;
  return firstReason(pathForms(word), (form) => {
    const files = filesNamed(form, cwd, hidden);
    if (files) return firstReason(maybeSecret(files, root), ({ path }) => judge(path, root));
    // More folders than quail looks in: from a project they hold no secret location, from the home folder they do, and
    // so may those that a link leads to.
    const isAnywhere = isSearched || THROUGH_LINKS.test(form) || /(?:^|\/)\.\.(?:\/|$)/.test(form);
    return isAnywhere || couldBe(cwd, secrets) ? `may read a secret location (${word})` : undefined;
  });
}

/** Why a command that reads recursively goes through a folder that is or holds a secret location (`grep -r . ~`). */
function searchedSecretReason(argv: string[], filledIn: (word: string) => string[], look: SecretLook) {
  const { cwd, root } = look;
  // An option's value can stand right behind it: `find -f../x`.
  const words = argv.slice(1).flatMap((word) => [word, ...attachedValues(word)]);
  const named = words.flatMap(filledIn).flatMap((word) => wordPaths(word, cwd));
  // Without a folder it goes through this one, but git compares what is in the repository.
  const folders = [...named.flatMap((at) => placesOf(at, cwd)), ...(isGitDiff(argv) ? [] : [resolve(cwd)])];
  const searched = [...searchedWords(argv, look.line)].flatMap((i) => filledIn(argv[i]));
  return (
    firstReason([...new Set(folders)], (folder) => searchSecretReason(folder, root)) ??
    firstReason(searched, (word) => wildcardSecretReason(word, look, true))
  );
}

/**
 * Why a command reads a secret location through the paths its words name: any word of any command or redirection
 * (`cat ~/.ssh/id_rsa`, `~/.s*`), or a folder a recursive reader walks that holds one (`grep -r . ~`). A word counts
 * by its written path and by where the links in it lead, also those made on the line itself.
 */
function commandSecretReason(line: ShellLine, cwd: string, root: string): string | undefined {
  return inOneLook(() => secretReadBy(line, cwd, root));
}

function secretReadBy(line: ShellLine, cwd: string, root: string): string | undefined {
  const secrets = secretLocations().flatMap((l) => [l.path, l.real]);
  const look = { cwd, root, secrets, line, hidden: HIDDEN_MATCH.test(line.texts[0]) };
  // The environment isn't looked in: `echo $KUBECONFIG` prints a path.
  const fillIn = fillsIn(line, cwd);
  const filledIn = (word: string) => [word, ...(fillIn(word) ?? [])];
  // Each word once: `npx --x a b c` could run any of its words, so it is read as a command from each of them on.
  const written = new Set([...line.commands.flatMap((c) => c.argv), ...line.redirects.map((r) => r.target)]);
  const words = new Set([...written].flatMap(filledIn).flatMap((word) => [word, ...attachedValues(word)]));
  const readers = line.commands.filter(({ argv }) => readsRecursively(argv));
  return (
    firstReason([...words], (word) => writtenSecretReason(word, look)) ??
    // Before the look by names, since it says which secret a pattern leads to where that one gives up.
    walkedSecretReason(line, look, fillIn) ??
    firstReason([...words], (word) => wildcardSecretReason(word, look)) ??
    firstReason(readers, ({ argv }) => searchedSecretReason(argv, filledIn, look)) ??
    firstReason(line.commands, ({ argv }) => showsConversations(argv.flatMap((w) => fillIn(w) ?? [w])))
  );
}

/**
 * Why a line reads a secret location through a wildcard or a link, found by going through the folders on the disk as
 * the shell does (PatternWalk): also by a link that the line itself makes, and by a way up from what a wildcard matched.
 */
function walkedSecretReason(line: ShellLine, { cwd, root }: SecretLook, fillIn: FillIn): string | undefined {
  // The written path of a word without any of these is judged by where it really leads (writtenSecretReason).
  const walk = walkFor(line, cwd, root, fillIn);
  const needsWalk = (pattern: string) => walk.hasLinks || WILDCARD.test(pattern) || /\/\.\.(?:\/|$)/.test(pattern);
  const patterns = (word: string) =>
    [word, ...(fillIn(word) ?? [])]
      .flatMap((filled) => pathForms(filled).flatMap((form) => patternOf(form) ?? []))
      .filter(needsWalk)
      .flatMap((pattern) => (isGrouped(word, line.texts[0]) ? [pattern, withGroup(pattern)] : [pattern]));
  const matched = new Map<string, string[]>();
  // Making a link reads nothing, so what `ln` itself names counts only as it is written.
  const read = line.commands.filter((command) => !isLn(command)).flatMap(({ argv }) => argv);
  const byPattern = new Map(
    [...read, ...line.redirects.map((r) => r.target)].flatMap((word) => patterns(word).map((p) => [p, word] as const)),
  );
  // The short walks come first, so that a long one doesn't use up the limit before them.
  const inOrder = [...byPattern].sort(([a], [b]) => walkLength(a) - walkLength(b));
  for (const [pattern, word] of inOrder) {
    const { ends, why } = walk.walk(pattern);
    if (why) return `${why} (${word})`;
    matched.set(pattern, ends.filter(isNearSecret));
  }
  // A later command could read through the link, so making one to a secret asks by itself.
  const linked = firstReason(
    walk.madeTargets(),
    ({ ends, why }) => why ?? firstReason(ends.filter(isNearSecret), (path) => searchSecretReason(path, root)),
  );
  if (linked) return `makes a link, and ${linked}`;
  const searched = line.commands
    .flatMap(({ argv }) => [...searchedWords(argv, line)].flatMap((i) => patterns(argv[i])))
    .flatMap((pattern) => matched.get(pattern) ?? []);
  return firstReason(searched, (path) => searchSecretReason(path, root));
}

/**
 * The folder that a command runs in, which the paths it prints start from: where a plain `cd` at its start leads, also
 * in a plain `sh -c '…'`, else `cwd`.
 */
export function startFolder(cmd: string, cwd: string): string {
  const cd = LEADING_CD.exec(shellWrapped(cmd) ?? cmd);
  return resolve(cwd, cd ? cdFolder(cd) : '.');
}

/**
 * The folder that git runs in (startFolder) on a line that classifyCommand calls safe, or undefined where the line
 * starts none: `grep -r x .git` only names it. All that such a line starts is on it, and git goes by its plain name.
 */
export function gitStartFolder(cmd: string, cwd: string): string | undefined {
  const startsGit = parseShellLine(cmd).commands.some(({ argv }) => argv[0] === 'git');
  return startsGit ? startFolder(cmd, cwd) : undefined;
}

/**
 * The folders whose sizes a line adds up with `du`, by the words that name them, or the one it runs in. `du` runs
 * unasked, since it prints no more than sizes, but in the sandbox its total is without what is private in there.
 */
export function foldersAddedUp(cmd: string, cwd: string): string[] {
  const here = startFolder(cmd, cwd);
  const line = parseShellLine(cmd);
  const fillIn = fillsIn(line, here);
  return line.commands
    .filter(({ argv }) => argv[0] === 'du')
    .flatMap(({ argv }) => {
      const words = argv.slice(1).flatMap((word) => fillIn(word) ?? [word]);
      // An option and its value (`-d 1`) are the names of nothing that is there.
      const named = words
        .flatMap(pathForms)
        .flatMap((form) => filesNamed(form, here) ?? [])
        .map(({ path }) => path)
        .filter((path) => existsSync(path));
      return named.length ? named : [here];
    });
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

/** A here-doc whose delimiter isn't quoted, so the shell runs the `$(…)` in its body. */
const EXPANDS_HEREDOC = /(?<!<)<<-?\s*\w/;

/**
 * Whether a command line takes a picture of the screen, whatever the program is wrapped in (parseShellLine) and also
 * when a variable of the line names it. `command -v` only looks for it. A comment doesn't count, nor does the body of a
 * here-doc, unless the line may run it: it is a shell's input or the script that runs next, or the shell expands it.
 */
export function takesScreenPicture(cmd: string, cwd: string): boolean {
  // Nearly every line is told by its letters alone, without the quotes and backslashes that a shell takes out.
  if (!/screencapture/i.test(cmd.replace(/["'\\]/g, '')) || !runsScreencapture(cmd, cwd)) return false;
  const runnable = runnableText(cmd);
  if (runnable === cmd || runsScreencapture(runnable, cwd)) return true;
  return EXPANDS_HEREDOC.test(runnable) || commandRunsCode(runnable) !== undefined;
}

function runsScreencapture(cmd: string, cwd: string): boolean {
  const line = parseShellLine(cmd);
  const fillIn = fillsIn(line, cwd);
  const isIt = ([program = '']: string[]) =>
    (fillIn(program) ?? [program]).some((path) => programName(path) === 'screencapture');
  const looksFor = ([program, option = '']: string[]) => program === 'command' && /^-p?[vV]/.test(option);
  return invocations(line.commands).some((forms) => forms.some(isIt) && !forms.some(looksFor));
}

/** Programs that show nothing of what is in the files they name: they take them away, or only ask about them. */
const SHOWS_NO_CONTENT = new Set([
  ...['rm', '/bin/rm', 'unlink', '/bin/unlink', 'rmdir', '/bin/rmdir', 'trash'],
  ...['test', '[', '[[', 'ls'],
]);

/** Whether a line names a program that deletes: only then does commandReadTaint's `deletesAside` change anything. */
export const mayDelete = (cmd: string): boolean => /\b(?:rm|unlink|rmdir|trash)\b/.test(cmd);

/**
 * A line without the commands that show nothing of the files they name (SHOWS_NO_CONTENT). A command is judged as it is
 * written: behind a wrapper it stays, and so does every one of a line that gives a name a meaning of its own.
 */
function withoutDeletes(line: ShellLine): ShellLine {
  if (line.functions.length || line.commands.some(({ argv }) => programName(argv[0] ?? '') === 'alias')) return line;
  const showsNothing = new Set<number>();
  for (const [invocation, [argv]] of formsByInvocation(line.commands))
    if (SHOWS_NO_CONTENT.has(argv[0]) || gitSubcommand(argv)?.subcommand === 'rm') showsNothing.add(invocation);
  return { ...line, commands: line.commands.filter((c) => !showsNothing.has(c.invocation)) };
}

/**
 * What a command line put in front of the model that is more than the project, for the egress guard: it reads a
 * secret (the same path checks and text backstop classifyCommand asks about), it shows environment variables
 * (environmentTaint), or a word names a file or folder outside the project, a `.env` file, or a path quail can't
 * follow (readTaintReason). Every argument of every command counts, nested and unwrapped ones included, and so does
 * every redirection that reads; a word whose end is a glob or an expansion counts by the part that is known
 * (`cat ~/notes/*`), and by the secret files its wildcard matches (wildcardTaint). A name quail can't read off the line
 * is left to what the command prints (envValueIn). Program names and `/dev/…` don't count. A leading `cd` into the
 * project or a temp folder is followed, and a program in a here-doc read, as classifyCommand does. `scratch` is this
 * session's scratch folder (see readTaintReason). A word that is exactly the file the line first writes with a
 * here-doc (heredocScript), or a file `owns` says this conversation wrote, doesn't count as outside the project; a
 * secret or an environment file still does. A log that the line's first command writes with `>` and a later statement
 * reads back counts as the line's own too (outputLog). With `secretsOnly`, an ordinary file outside the project is
 * left out (readsOf). With `deletesAside`, so is a file that the line only deletes (withoutDeletes).
 */
export function commandReadTaint(cmd: string, cwd: string, o: CommandReadOptions = {}): string | undefined {
  return inOneLook(() => commandTaint(cmd, cwd, o));
}

function commandTaint(cmd: string, cwd: string, o: CommandReadOptions): string | undefined {
  const start = leadingCd(cmd, cwd);
  const here = start?.cwd ?? cwd;
  const rest = start?.rest ?? cmd;
  const parse = (text: string) => (o.deletesAside ? withoutDeletes(parseShellLine(text)) : parseShellLine(text));
  const line = parse(rest);
  const secret =
    commandSecretReason(line, here, cwd) ??
    secretTextReason(cmd) ??
    moneyReadReason(line, cmd, here, cwd) ??
    privateTextReason(cmd);
  if (secret) return `ran a command that reads secrets (${secret})`;
  const printed = line.commands.map((c) => secretPrinter(c.argv)).find(Boolean);
  if (printed) return `ran a command that prints a saved secret (${printed})`;
  const env = environmentTaint(line, cmd);
  if (env) return `ran a command that reads environment variables (${env}), where API keys often are`;
  const inline = asInlineCode(cmd);
  const shown = inline === undefined ? undefined : commandReadTaint(inline, cwd, o);
  if (shown) return shown;
  // Matched on the whole line: a leading `cd … &&` would make the write conditional.
  const script = heredocScript(cmd);
  if (!script) {
    // A log the line's own first command writes with `>` is that command's output (outputLog). A leading `cd` makes
    // the line's writer and reader depend on the folder, so only a line without one may count it.
    const log = start ? undefined : outputLog(line);
    const words = parse(withoutProgramBody(rest));
    if (!log) return wordsReadTaint(words, here, cwd, o);
    return wordsReadTaint(words, here, cwd, {
      ...o,
      script: { word: log, mine: (real) => ownsScript(real, log, here) },
    });
  }
  // The first line and the body run before or while the file is written (an unquoted body's `$(cat PATH)` sees the
  // old file), and even a quoted body is the script that runs next (`sh /tmp/x.sh` after `cat /etc/hosts` in it), so
  // their words get the full check and only the lines after the terminator may count the script as the line's own.
  const writing = parse(`${script.head}\n${bodyIsProgramText(script) ? script.delimiter : script.body}`);
  const mine = (real: string) => ownsScript(real, script.path, cwd);
  return (
    wordsReadTaint(writing, here, cwd, o) ??
    wordsReadTaint(parse(script.after), here, cwd, { ...o, script: { word: script.path, mine } })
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

/** What commandReadTaint can be told: what is left out as nobody's secret (see ReadTaintOptions). */
interface CommandReadOptions extends Pick<ReadTaintOptions, 'scratch' | 'owns' | 'secretsOnly'> {
  deletesAside?: boolean;
}

/** What wordsReadTaint needs besides the line. */
interface WordsTaintOptions extends CommandReadOptions {
  /** A word spelled exactly `word` whose real path passes `mine` doesn't count (see heredocScript). */
  script?: { word: string; mine: (real: string) => boolean };
}

/**
 * The read taint of a parsed line's words: every argument of every command and every redirection that reads, as
 * commandReadTaint describes. Undefined when every word stays in the project, or names a file the conversation owns.
 */
function wordsReadTaint(line: ShellLine, here: string, cwd: string, o: WordsTaintOptions): string | undefined {
  const { scratch, owns, script, secretsOnly } = o;
  const words = [
    ...line.commands.flatMap(({ argv }) => {
      const search = readsRecursively(argv);
      const searched = searchedWords(argv, line);
      const patterns = onlyPatterns(argv, line);
      return argv.slice(1).map((w, i) => ({
        w,
        search,
        isSearched: searched.has(i + 1),
        picksNone: patterns.has(i + 1) && !choosesFiles(argv, i + 1),
      }));
    }),
    ...line.redirects
      .filter((r) => !writesTo(r))
      .map((r) => ({ w: r.target, search: false, isSearched: false, picksNone: false })),
  ];
  const fillIn = fillsIn(line, here);
  for (const { w, search, isSearched, picksNone } of words) {
    const isScript = script !== undefined && w === script.word;
    const owned = (real: string) => (isScript && script.mine(real)) || !!owns?.(real);
    for (const word of (fillIn(w) ?? [w]).flatMap((filled) => wordPaths(filled, here))) {
      const { partial } = word;
      // `grep -r x .*` goes through the folder above as well.
      const above =
        isSearched &&
        MATCHES_PARENT.test(w.slice(w.lastIndexOf('/') + 1)) &&
        readTaintReason(dirname(word.folder), cwd, { search, secretsOnly });
      if (above) return `ran a command that reads ${above}`;
      const lexical = !/(^|\/)\.\.(\/|$)/.test(word.known);
      const path = lexical ? word.path : physicalPath(here, word.known);
      if (path === '/dev' || path.startsWith('/dev/')) continue;
      if (!partial && !existsSync(path)) continue;
      const read = readTaintReason(path, cwd, {
        search: search || partial,
        scratch,
        lexical,
        owns: owned,
        secretsOnly,
      });
      if (read) return `ran a command that reads ${read}`;
    }
    if (picksNone) continue;
    const read = (fillIn(w) ?? [w]).map((filled) => wildcardTaint(filled, line.texts[0], here, cwd)).find(Boolean);
    if (read) return read;
  }
  return outsideFolderTaint(line, here, cwd);
}

/** Shell options that let `*` match hidden files: bash's `dotglob` and GLOBIGNORE, zsh's `globdots`. */
const HIDDEN_MATCH = /dot_?glob|globignore|glob_?dots/i;

/**
 * Whether a word goes on with a group: `.@(env|x)`, zsh's `.e(nv)` and `*(D)`. The reader ends a word at a `(`, so the
 * group can be any text.
 */
function isGrouped(word: string, text: string): boolean {
  // Looked for in the whole text first: splitting a long here-doc for each of its words takes seconds.
  return word !== '' && text.includes(`${word}(`) && text.split(/\s/).some((written) => written.startsWith(`${word}(`));
}

/** The pattern of a word that goes on with a group. */
const withGroup = (form: string): string => `${form.replace(/[@+!*]$/, '')}*`;

/** The read taint of a word whose wildcard matches a secret file that is there now: `cat .e*` beside a `.env`. */
function wildcardTaint(word: string, text: string, here: string, cwd: string): string | undefined {
  const grouped = isGrouped(word, text);
  for (const form of pathForms(word)) {
    const pattern = grouped ? withGroup(form) : form;
    // With a variable that can't be told, only what the command prints shows what it read (envValueIn).
    if (!/[*?[]/.test(pattern) || /[$`]/.test(pattern)) continue;
    const hidden = HIDDEN_MATCH.test(text) || grouped;
    const files = filesNamed(pattern, here, hidden);
    if (!files) {
      // `src/**\/*.ts` in a large project: no environment file has such a name, and no secret location is in there.
      const [, name] = pattern.match(/^(?:[\w-]+\/)*\*\*\/([^/]+)$/) ?? [];
      if (!hidden && name && !couldBeEnvFileName(name) && !secretReadReason(here, cwd, true)) continue;
      return `ran a command whose wildcard matches in more folders than quail looks in (${word})`;
    }
    const read = secretAmong(files, cwd);
    if (read) return `ran a command that reads ${read}`;
  }
}

/**
 * Whether the pattern at `at` (see patternWords) picks files whose text or names go on, as `grep --include='.e*'` and
 * `find -path './.e*' | xargs cat` do. Not the text grep looks for, nor a pattern that only leaves files out.
 */
function choosesFiles(argv: string[], at: number): boolean {
  const [before, word, option] = [argv[at - 2], argv[at], argv[at - 1]];
  if (programName(argv[0]) === 'find') {
    if (argv[at + 1] === '-prune' && argv[at + 2] === '-o') return false;
    const isNegated = (before === '-not' || before === '!') && !['-not', '!'].includes(argv[at - 3]);
    return !isNegated || argv.some((a) => a === '-o' || a === '-or' || a === ',');
  }
  const attached = SEARCH_GLOB_OPTIONS.find((o) => word.startsWith(`${o}=`));
  if (!attached && !SEARCH_GLOB_OPTIONS.includes(option)) return false;
  const glob = attached ? word.slice(attached.length + 1) : word;
  return !(attached ?? option).startsWith('--exclude') && !glob.startsWith('!');
}

/** The first of these files that is a secret one, as secretReadReason says it, or a login file outside the project. */
const secretAmong = (files: NamedFile[], cwd: string): string | undefined =>
  firstReason(maybeSecret(files, cwd), ({ path }) => secretReadReason(path, cwd) ?? loginFileOutside(path, cwd));

/** A file of a secret's name outside the project: programs keep logins in such a file wherever it is. */
const loginFileOutside = (path: string, cwd: string): string | undefined =>
  isSecretFileName(basename(path)) && !within(realRoot(cwd), realTarget(path) ?? path)
    ? `${displayPath(cwd, path)} (a file that programs keep logins in)`
    : undefined;

/**
 * The files that have to be looked at one by one. In a folder that neither holds a secret location nor is in one, only
 * a file of a secret's name or a link can be secret, so a folder of thousands is judged once.
 */
function maybeSecret(files: NamedFile[], cwd: string): NamedFile[] {
  const holdsSecrets = new Map<string, boolean>();
  return files.filter(({ path, isLink }) => {
    const folder = dirname(path);
    if (!holdsSecrets.has(folder)) holdsSecrets.set(folder, secretReadReason(folder, cwd, true) !== undefined);
    return isLink !== false || isSecretFileName(basename(path)) || holdsSecrets.get(folder);
  });
}

// ── folders outside the project ─────────────────────────────────────────────

/**
 * What of the files outside the project a command can show in what it prints: their names alone, those files its words
 * name, all there is below a folder it is given or runs in, what git keeps of older versions, or anything, for a
 * program quail doesn't know. A command that prints names shows whole folders too when another one reads what it
 * prints, and one that prints its own words (`echo`) shows those. Only forms known to show less are taken to: an
 * option or a word that isn't known makes it the most that the program can show.
 */
type Shows = 'names' | 'named files' | 'whole folders' | 'listed folders' | 'listed words' | 'history' | 'anything';

/** Programs that print names, sizes or nothing of the files they are given. */
const SHOWS_NAMES = new Set(
  (
    '[ [[ : basename cd chdir chmod command date df dirname diskutil du echo exit export expr fd file find hash kill ls ' +
    'mdfind mdls mkdir mv open popd printf ps pushd pwd readlink realpath rm rmdir set sleep stat test touch tree true ' +
    'false type uname unset wait wc which yes'
  ).split(' '),
);

/** Those that print no name of a file, those that print only the words they are given, and those that read a list. */
const PRINTS_NO_NAMES = new Set(
  '[ [[ : chmod exit export false hash kill mkdir rm rmdir sleep test touch true'.split(' '),
);
const PRINTS_WORDS = new Set(['echo', 'printf', 'basename', 'dirname', 'realpath', 'readlink', 'yes']);
const READS_LIST = new Set(['date', 'du', 'file', 'wc']);

/** Programs that read the files they are given, or their input, and look for no others. */
const READS_NAMED = new Set(
  (
    'awk base64 bat cat cksum cmp column comm cp cut egrep exiftool ffmpeg ffprobe fgrep fmt fold gawk grep gunzip gzcat ' +
    'gzip head hexdump join jq less md5 md5sum more nl od paste pbcopy pdftotext plutil rev sed sha256sum shasum sips ' +
    'sort strings tac tail tee textutil tr uniq unzip xxd yq zcat zgrep'
  ).split(' '),
);

/** Options with which one of them reads more: the files in a list or below a folder, or what another program prints. */
const READS_MORE = /^--(?:files|comp|rec|der|direc)/;
const UNPACKS = new Set(['gzip', 'gunzip', 'gzcat', 'zcat']);

/** Those of them whose first word is a program of their own, not a file: `sed -n '$p' x`. */
const TAKES_PROGRAM = new Set(['awk', 'gawk', 'jq', 'sed', 'yq']);
/** Their options that change nothing about that; `-e` and `-f`, also in `-nep`, give the program another way. */
const PROGRAM_STILL_FIRST = /^-(?:[nrsEaScCMRjuz]+|F.*|v|-arg(?:json)?)$/;

/** All the ways in which an awk, jq or yq program can use a file it isn't given, run another or read the environment. */
const AWK_READS = /system|getline|ARG[CV]|ENVIRON|@|(?<!\|)\|(?!\|)|print[^;}\n]*>|^-[a-zA-Z]*[fiE]|^--/;
const JQ_READS = /\b(?:import|include|\w*load\w*|\w*env\w*)\b|\$ENV|^-(?:[a-zA-Z]*[fL]|-(?:from|slurpf|rawf))/;

/** One sed command that reads and writes no other file, and runs nothing: an address, then `p`, `d`, `s/a/b/g`, …. */
const SED_ADDRESS = String.raw`(?:\d+|\$|/(?:[^/\\\n]|\\.)*/I?)`;
const SED_COMMAND = new RegExp(
  ` ?(?:${SED_ADDRESS}(?:[,~]\\+?${SED_ADDRESS})?)? ?!? ?\\{? ?` +
    String.raw`(?:[pPdDgGhHxnNq=]|[sy]([/|#,:@%!])(?:(?!\1)[^\\\n]|\\.)*\1(?:(?!\1)[^\\\n]|\\.)*\1[gpiI\d]*)?` +
    ' ?\\}* ?(?:[;\\n]|$)',
  'y',
);

function isPlainSedScript(script: string): boolean {
  const text = script.replace(/[ \t]+/g, ' ');
  SED_COMMAND.lastIndex = 0;
  for (let at = 0; at < text.length; at = SED_COMMAND.lastIndex) {
    SED_COMMAND.lastIndex = at;
    if (!SED_COMMAND.test(text) || SED_COMMAND.lastIndex === at) return false;
  }
  return true;
}

/** The scripts that sed is given, or undefined when one is in a file or an option isn't known. */
function sedScripts(args: string[]): string[] | undefined {
  const given: string[] = [];
  let first: string | undefined;
  for (let i = 0; i < args.length; i++) {
    const attached = /^-[nrsEuzi]*e(.*)$/s.exec(args[i]);
    if (attached) given.push(attached[1] || (args[++i] ?? ''));
    // The Mac's `sed -i ''` takes the ending of a backup file.
    else if (/^-[nrsEuz]*i$/.test(args[i]) && args[i + 1] === '') i++;
    else if (args[i].startsWith('-') && !/^-[nrsEuzi]+$/.test(args[i])) return;
    else if (!args[i].startsWith('-')) first ??= args[i];
  }
  return given.length ? given : [first ?? ''];
}

/** Whether a program of awk, jq, sed or yq reads only the files named after it. */
function readsOnlyGiven(program: string, args: string[]): boolean {
  if (program === 'sed') return sedScripts(args)?.every(isPlainSedScript) ?? false;
  return !args.some((a) => (program.endsWith('awk') ? AWK_READS : JQ_READS).test(a));
}

/** git subcommands that print names and messages, with the options that have some of them print changes too. */
const GIT_SHOWS_NAMES = new Set(
  (
    'add am apply branch check-attr check-ignore checkout cherry-pick clean clone commit config count-objects describe ' +
    'fetch for-each-ref fsck gc hash-object init ls-files ls-remote ls-tree merge merge-base mv name-rev pull push ' +
    'rebase remote reset restore rev-parse revert rm shortlog show-ref stash status switch symbolic-ref tag version ' +
    'worktree'
  ).split(' '),
);
const GIT_CHANGES_TOO: Record<string, RegExp> = {
  add: /^(?:-[a-zA-Z]*[pie]|--(?:pa|int|ed))/,
  checkout: /^(?:-[a-zA-Z]*p|--pa)/,
  commit: /^(?:-[a-zA-Z]*[vp]|--(?:v|pa|int))/,
  rebase: /^(?:-[a-zA-Z]*x|--exe)/,
  reset: /^(?:-[a-zA-Z]*p|--pa)/,
  restore: /^(?:-[a-zA-Z]*p|--pa)/,
  stash: /^(?:-[a-zA-Z]*p|--pa)/,
  status: /^(?:-[a-zA-Z]*v|--v)/,
  // `%(raw)` is what a tag points to, a file perhaps; a new worktree has the files of an older version.
  'for-each-ref': /raw/,
  branch: /raw/,
  tag: /raw/,
  worktree: /^add$/,
};

/** Those that list commits, and their options that show no more than names of files. */
const GIT_LISTS = new Set(['log', 'reflog', 'rev-list']);
const GIT_LISTS_NAMES = new RegExp(
  '^(?:--(?:oneline|graph|all|(?:no-)?decorate|stat|name-only|name-status|numstat|shortstat|summary|compact-summary|' +
    'dirstat|pretty|format|date|relative-date|since|until|after|before|author|committer|grep|invert-grep|all-match|' +
    'follow|(?:no-)?merges|first-parent|reverse|(?:no-)?abbrev-commit|abbrev|max-count|skip|branches|tags|remotes|' +
    'no-color|color|(?:topo|date|author-date)-order|no-patch|no-renames|diff-filter|pickaxe-regex|left-right|' +
    'cherry-pick|cherry-mark|no-walk|raw|count|source|full-history|no-notes|walk-reflogs|perl-regexp|fixed-strings|' +
    'extended-regexp|regexp-ignore-case|objects)(?:=.*)?|-\\d+|-n\\d*|-[SG].*|-[isgEFPzMCR]|--)$',
);

/** Those that print what is in files, the options with which they print only names, and those that leave it at that. */
const GIT_SHOWS_FILES = new Set(['diff', 'diff-files', 'diff-index', 'diff-tree', 'show']);
const GIT_NAMES =
  /^(?:--(?:stat|name-only|name-status|numstat|shortstat|summary|compact-summary|dirstat|quiet|no-patch)(?:=.*)?|-s)$/;
const GIT_NAMES_STILL =
  /^(?:--(?:cached|staged|no-color|color|oneline|no-renames|find-renames|relative|exit-code|merge-base|abbrev-commit|abbrev|first-parent|root|pretty|format|date|diff-filter|ignore-[a-z-]+)(?:=.*)?|-[MCR]\d*%?|-[wbrz]|-\d+|-n\d*|--)$/;

function gitShows(subcommand: string, args: string[]): Shows {
  if (subcommand === 'grep' || (subcommand === 'diff' && args.includes('--no-index'))) return 'whole folders';
  const options = args.filter((a) => a.startsWith('-'));
  const [action] = args;
  if (GIT_LISTS.has(subcommand) || (subcommand === 'stash' && action === 'list'))
    return options.every((a) => GIT_LISTS_NAMES.test(a)) ? 'names' : 'history';
  if (GIT_SHOWS_FILES.has(subcommand)) {
    // `git show --stat HEAD:.env` prints the file all the same.
    const isNames =
      options.some((a) => GIT_NAMES.test(a)) &&
      options.every((a) => GIT_NAMES.test(a) || GIT_NAMES_STILL.test(a)) &&
      !args.some((a) => !a.startsWith('-') && /[:$`]/.test(a));
    return isNames ? 'names' : 'history';
  }
  const isNames = GIT_SHOWS_NAMES.has(subcommand) && !args.some((a) => GIT_CHANGES_TOO[subcommand]?.test(a));
  return isNames && !(subcommand === 'stash' && action === 'show') ? 'names' : 'history';
}

/** git subcommands whose words can limit them to some files. */
const GIT_LIMITED = new Set(['annotate', 'blame', 'cat-file', 'diff', 'log', 'show']);
/** Options with which they still show nothing but those files. */
const GIT_STILL_LIMITED = /^(?:-[pwbs]|-U\d+|--(?:patch|unified=\d+|cc|word-diff|color-words))$/;

/**
 * Whether git shows only files that are there now and are no secret, older versions of them or not: `git show
 * HEAD:a.md`, `git diff HEAD~1 -- a.md`. Without a `--`, git refuses a word that is neither a file nor a commit.
 */
function showsOrdinaryFiles(argv: string[], folder: string, cwd: string): boolean {
  const git = gitSubcommand(argv);
  if (!git || !GIT_LIMITED.has(git.subcommand)) return false;
  // The value of one of these can have a file's name: `git log -p --grep a.md`.
  if (!git.args.includes('--') && git.args.some((a) => /^(?:-[SG]|--(?:grep|author|committer))$/.test(a))) return false;
  const isKnown = (a: string) => GIT_STILL_LIMITED.test(a) || GIT_LISTS_NAMES.test(a) || GIT_NAMES_STILL.test(a);
  if (git.args.some((a) => (a.startsWith('-') ? !isKnown(a) || a === '--follow' : /[$`]/.test(a)))) return false;
  const end = git.args.indexOf('--');
  const words = (end < 0 ? git.args : git.args.slice(0, end)).filter((a) => !a.startsWith('-'));
  // `HEAD:a.md` is a file by itself; a commit beside it is shown whole.
  const named = words.flatMap((word) => /^[^:]*:(.+)$/.exec(word)?.[1] ?? []);
  if (named.length && named.length < words.length) return false;
  const isThere = (word: string) => existsSync(join(folder, word));
  const files = named.length ? named : end < 0 ? words.filter(isThere) : git.args.slice(end + 1);
  return (
    files.length > 0 &&
    files.every((file) => {
      const path = join(folder, file);
      return isThere(file) && !isFolder(path) && !isSecretFileName(basename(path)) && !secretReadReason(path, cwd);
    })
  );
}

/** git subcommands that bring what another repository keeps into this one. */
const GIT_BRINGS_IN = /^(?:clone|fetch|pull|remote|submodule|worktree)$/;

/** Whether git grep is given an older version to search (`git grep KEY HEAD~1`), not only files that are there now. */
function searchesHistory(argv: string[], folder: string): boolean {
  const git = gitSubcommand(argv);
  if (git?.subcommand !== 'grep') return false;
  const patterns = patternWords(['grep', ...git.args]);
  const end = git.args.indexOf('--');
  return git.args.some((word, i) => {
    const isPath = word.startsWith('-') || patterns.has(i + 1) || (end >= 0 && i > end);
    return !isPath && (/[$`]/.test(word) || !(/[*?[]/.test(word) || existsSync(join(folder, word))));
  });
}

/** find's and fd's options that run a program on what they find. */
const RUNS_ON_FOUND = /^(?:-exec(?:dir)?|-ok(?:dir)?|--exec(?:-batch)?|-[xX])$/;

/** Words that have a program say what it is and do nothing else. */
const ASKS_VERSION = /^(?:--version|--help|-[vVh])$/;

/** Whether `--files` is an option to ripgrep here, not another one's value or what it looks for (`-r --files`). */
function listsFiles(args: string[]): boolean {
  const at = args.indexOf('--files');
  const isOption = (a: string) => !a.startsWith('-') || /^(?:-[uU0.]+|--(?:hidden|no-ignore|null))$/.test(a);
  return at >= 0 && args.slice(0, at).every((a, i) => isOption(a) || (/^-[gtT]$/.test(a) && i < at - 1));
}

function showsOf([word = '', ...args]: string[]): Shows {
  const program = programName(word);
  const git = gitSubcommand([program, ...args]);
  if (git) return gitShows(git.subcommand, git.args);
  if (program === 'rg' && listsFiles(args)) return 'names';
  const runs = (program === 'find' || program === 'fd') && args.some((a) => RUNS_ON_FOUND.test(a));
  // What is linked to can be read by the link's name later on.
  if (runs || program === 'ln' || (UNPACKS.has(program) && args.some((a) => /^-[a-zA-Z]*r/.test(a))))
    return 'whole folders';
  const isListed = READS_LIST.has(program) && args.some((a) => /^(?:-[a-zA-Z]*[fm]|--)/.test(a));
  if (SHOWS_NAMES.has(program)) return isListed ? 'named files' : 'names';
  if (readsRecursively([program, ...args])) return 'whole folders';
  if (READS_NAMED.has(program)) {
    const isPlain = !TAKES_PROGRAM.has(program) || readsOnlyGiven(program, args);
    return isPlain && !args.some((a) => READS_MORE.test(a)) ? 'named files' : 'anything';
  }
  return args.length === 1 && ASKS_VERSION.test(args[0]) ? 'names' : 'anything';
}

/** The options of grep and ripgrep that name the files to search. */
const SEARCHED_NAMES = /^(?:--include|--i?glob|-g)(?:=?(.+))?$/;

/** find's words for "not" and "or". */
const isNot = (word: string) => word === '!' || word === '-not';
const isOr = (word: string) => word === '-o' || word === '-or' || word === ',';

/** The names that a find command goes by; none when one of its alternatives takes any name. */
function namesFound(args: string[]): string[] {
  // `-not -path x` only leaves files out. What else is negated, such as a group, may let any name in.
  const tests = args.filter((_, i) => !(isNot(args[i]) || isNot(args[i - 1] ?? '') || isNot(args[i - 2] ?? '')));
  if (args.some((a, i) => isNot(a) && !/^-(?:i?name|i?path|i?wholename|i?regex|type)$/.test(args[i + 1] ?? '')))
    return [];
  const branches: string[][] = [[]];
  for (const word of tests) {
    if (isOr(word)) branches.push([]);
    else branches[branches.length - 1].push(word);
  }
  // `-name node_modules -prune` takes nothing, unless it also does something with it.
  const takes = (branch: string[]) =>
    !branch.includes('-prune') || branch.some((word) => RUNS_ON_FOUND.test(word) || /^-(?:f?print|f?ls)/.test(word));
  const names = branches
    .filter(takes)
    .map((branch) => branch.filter((_, i) => branch[i - 1] === '-name' || branch[i - 1] === '-iname'));
  return names.every((found) => found.length) ? names.flat() : [];
}

/** The patterns of the only file names that a find, grep or ripgrep command goes by; none when it can take any name. */
function namesSearched([word = '', ...args]: string[]): string[] {
  const program = programName(word);
  if (program !== 'find' && program !== 'rg' && !GREPS.has(program)) return [];
  const globs = args.flatMap((arg, i) => {
    const option = SEARCHED_NAMES.exec(arg);
    return option ? (option[1] ?? args[i + 1] ?? []) : [];
  });
  const names =
    program === 'find'
      ? namesFound(args)
      : globs.filter((glob) => !glob.startsWith('!')).map((glob) => glob.slice(glob.lastIndexOf('/') + 1));
  return names.some((name) => /[$`]/.test(name)) ? [] : names;
}

/** Commands that take the names another one printed as words. */
const TAKES_NAMES = new Set(['xargs', 'parallel', 'read', 'mapfile', 'readarray']);
const takesNames = ({ argv }: Command) => TAKES_NAMES.has(programName(argv[0] ?? ''));

/**
 * What a line does with the names one of its commands prints: only shows them, gives them as they are to a program that
 * reads the files of those names and no others, or something that quail can't tell.
 */
type Handed = 'shown' | 'read' | 'unknown';

/** The most statements of a line to follow names through. */
const MAX_FOLLOWED = 300;

/** Text, but for what is in quotes, in which a command's output can get to one that isn't in its own pipe. */
const PASSES_ON = /[()`]|<<|\{\s|(?:^|[;&|\n!]|\btime)[ \t]*(?:for|while|until|if|case|function|select|coproc|exec)\b/;
const withoutQuoted = (text: string) => text.replace(/\\[()]|'[^']*'|"(?:[^"\\$`]|\\.|\$(?!\())*"/g, "''");

/** xargs' options that hand the names on as they are. */
const HANDS_AS_THEY_ARE = /^(?:-(?:[0rtnLP]|[nLP]?\d+)|--null|--no-run-if-empty|\d+)$/;

/** Programs that pass on some of the lines they are given, each as it was, with the options that keep it so. */
const KEEPS_LINES = new Map(
  Object.entries({
    cat: /^$/,
    egrep: /^-[viEFwx]+$/,
    fgrep: /^-[viEFwx]+$/,
    grep: /^-[viEFwx]+$/,
    head: /^-(?:n|n?\d+)$/,
    sort: /^-[urnVfzRh]+$/,
    tail: /^-(?:n|n?\d+)$/,
    uniq: /^-[ud]$/,
  }),
);
function keepsLines([word = '', ...args]: string[]): boolean {
  const program = programName(word);
  const kept = KEEPS_LINES.get(program);
  // The text grep looks for is its only word; another would be a file, whose lines come instead.
  const words = args.filter((a) => !a.startsWith('-') && !/^\d+$/.test(a)).length;
  const isOnlyInput = words <= (program.endsWith('grep') ? 1 : 0);
  return !!kept && isOnlyInput && args.every((a) => !a.startsWith('-') || kept.test(a));
}

/** Programs that can write what they are given to a file, for another command to read: `sort -o list`, `uniq - list`. */
const writesInput = ([word = '', ...args]: string[]): boolean =>
  ['tee', 'pbcopy', 'cp'].includes(programName(word)) ||
  (programName(word) === 'sort' && args.some((a) => /^(?:-[a-zA-Z]*o|--o)/.test(a))) ||
  (programName(word) === 'uniq' && args.some((a) => !/^-\w/.test(a)));

/** Whether a program is known to show no more than the files it is given by name. */
const showsNamed = (argv: string[]): boolean => ['names', 'named files'].includes(showsOf(argv));

/** Where the names in a pipe have got to: what was done with them, and whether they are still as they were printed. */
interface Passed {
  handed: Handed;
  isChanged: boolean;
}

/** What one more program in a pipe does with the names; `forms` are that program's (see ShellLine.commands). */
function passedTo(forms: Command[], line: ShellLine, { handed, isChanged }: Passed): Passed {
  const unknown: Passed = { handed: 'unknown', isChanged: true };
  const [outer] = forms;
  const argv = forms.at(-1)?.argv ?? [];
  if (!outer || line.commands.some((c) => c.heldBy === outer.invocation)) return unknown;
  const program = programName(argv[0] ?? '');
  if (!forms.some(takesNames)) {
    if (writesInput(argv) || !showsNamed(argv)) return unknown;
    return { handed, isChanged: isChanged || !keepsLines(argv) };
  }
  const options = outer.argv.slice(1, forms.length > 1 ? outer.argv.length - argv.length : undefined);
  if (programName(outer.argv[0] ?? '') !== 'xargs' || !options.every((a) => HANDS_AS_THEY_ARE.test(a))) return unknown;
  if (forms.length === 1 || (SHOWS_NAMES.has(program) && showsOf(argv) === 'names')) return { handed, isChanged: true };
  const isRead = READS_NAMED.has(program) && showsOf(argv) === 'named files' && !isChanged;
  return isRead ? { handed: 'read', isChanged: true } : unknown;
}

/** What there is to know of a line before its commands are followed (handsOn). */
interface Followed {
  /** Nothing on it reads a file: `for d in a b; do ls ../$d; done`. */
  isQuiet: boolean;
  /** Only pipes, `;` and `&&` lead from one command to another. */
  isStraight: boolean;
}

function howFollowed(line: ShellLine): Followed {
  const { statements, commands, redirects, functions, tooDeep, secondReading } = line;
  const [text] = line.texts;
  const programs = new Map(commands.map((c) => [c.invocation, c]));
  const isWritten = redirects.some((r) => writesTo(r) && r.target !== '/dev/null');
  if (tooDeep || isWritten || statements.length > MAX_FOLLOWED) return { isQuiet: false, isStraight: false };
  // The first command of `for d in a b; do …` comes as `d in a b`.
  const isLoop = ({ argv: [name, word] }: Command) =>
    word === 'in' && /^\w+$/.test(name) && new RegExp(`\\bfor\\s+${name}\\s+in\\b`).test(text);
  // What `sh -c 'ls ../x'` runs is on the list by itself.
  const isShell = ({ argv: [name = ''], invocation }: Command) =>
    /^(?:ba|z)?sh$/.test(programName(name)) && commands.some((c) => c.heldBy === invocation);
  const isNames = (c: Command) => isLoop(c) || isShell(c) || showsOf(c.argv) === 'names';
  return {
    isQuiet: !commands.some(takesNames) && [...programs.values()].every(isNames),
    // With two readings (an apostrophe in a comment), its statements may not be what runs.
    isStraight: secondReading === undefined && !functions.length && !PASSES_ON.test(withoutQuoted(text)),
  };
}

/** What the line does with the names that a command prints; only a straight line is followed. */
function handsOn(command: Command, line: ShellLine, { isQuiet, isStraight }: Followed): Handed {
  const { statements, connectors, commands } = line;
  if (isQuiet) return 'shown';
  if (!isStraight || command.nested || command.heldBy !== undefined) return 'unknown';

  const formsOf = (raw: string) => {
    const outer = commands.find((c) => c.raw === raw && !c.nested && c.heldBy === undefined);
    return outer ? commands.filter((c) => c.invocation === outer.invocation) : [];
  };
  const starts = statements.flatMap(({ raw }, i) => (raw === command.raw ? [i] : []));
  const ends = starts.map((start): Handed => {
    let passed: Passed = { handed: 'shown', isChanged: false };
    for (let i = start; PIPES.has(connectors[i]) && passed.handed !== 'unknown'; i++)
      passed = passedTo(formsOf(statements[i + 1]?.raw ?? ''), line, passed);
    return passed.handed;
  });
  if (!ends.length || ends.includes('unknown')) return 'unknown';
  return ends.includes('read') ? 'read' : 'shown';
}

/**
 * Whether only files of the names a command goes by are read. A name can also be a folder's, which another program goes
 * through, or lead to a file beside it: `find .. -name lib | xargs grep -r KEY`, `find .. -name a.md -execdir cat .env`.
 */
function readsOnlyNamed([word = '', ...args]: string[], handed: Handed): boolean {
  if (programName(word) !== 'find') return handed !== 'unknown';
  const runs = args.flatMap((a, i) => (RUNS_ON_FOUND.test(a) ? [i] : []));
  if (!runs.length) return handed === 'read';
  const run = args.slice(runs[0] + 1);
  const end = run.findIndex((a) => a === ';' || a === '\\;' || a === '+');
  const ran = run.slice(0, end < 0 ? undefined : end);
  const isPlain = READS_NAMED.has(programName(ran[0] ?? '')) && ran.every((a) => a === '{}' || !a.includes('{}'));
  return handed === 'shown' && runs.length === 1 && args[runs[0]] === '-exec' && isPlain && showsNamed(ran);
}

/** ripgrep's and ag's options for files they leave out by default, hidden ones such as `.env` among them. */
const SEARCHES_HIDDEN = /^-(?:[a-zA-Z]*[.uU]|-hidden|-no-ignore|-unrestricted)/;

/** Which files below a folder a command reads: those of these names, or any; ripgrep leaves hidden ones out. */
interface Below {
  names: string[];
  skipsHidden: boolean;
}
const ANY_FILE: Below = { names: [], skipsHidden: false };

function readsBelow(argv: string[], handed: Handed): Below {
  const names = namesSearched(argv);
  const isRipgrep = ['rg', 'ag'].includes(programName(argv[0] ?? ''));
  const skipsHidden = isRipgrep && !names.length && !argv.some((a) => SEARCHES_HIDDEN.test(a));
  return readsOnlyNamed(argv, handed) ? { names, skipsHidden } : ANY_FILE;
}

/** Options that have a program work in another folder: `env -C dir`, `git -C dir`, `npm --prefix dir`. */
const FOLDER_OPTION = /^(?:-C|--(?:chdir|cd|cwd|dir|directory|prefix|project|root|git-dir|work-tree))(?:=(.*))?$/;

/** The repository that git is told to work in by a variable: `GIT_DIR=../x/.git git log`, or `export GIT_DIR=…` before. */
const gitFoldersSet = (argv: string[]): string[] =>
  argv.flatMap((word) => /^GIT_(?:DIR|WORK_TREE|COMMON_DIR)=(.+)$/.exec(word)?.[1] ?? []);

/** The words that say in which folder a command works. */
function foldersGiven([, ...args]: string[]): string[] {
  return args.flatMap((arg, i) => {
    const option = FOLDER_OPTION.exec(arg);
    if (option) return option[1] ?? args[i + 1] ?? [];
    return /^-C./.test(arg) ? arg.slice(2) : [];
  });
}

/** The folder that a `cd` changes to for the rest of the line. */
const folderChangedTo = ([program = '', ...args]: string[]): string[] =>
  FOLDER_CHANGERS.has(programName(program)) ? args.filter((a) => !a.startsWith('-')).slice(0, 1) : [];

/** The most folders a line may change to, each from every one before it, for quail to follow. */
const MAX_ENTERED = 40;

/** Where installed programs, SDKs and packages are: nothing there is the owner's own, and it is too much to look through. */
const INSTALLED = ['/usr', '/bin', '/sbin', '/opt/homebrew', '/System', '/Applications', '/Library/Developer', '/dev'];
const INSTALLED_AT_HOME = ['.cargo/registry', '.cargo/git', '.rustup', 'go/pkg', '.nvm/versions', '.pyenv/versions'];

/** Whether a real path is outside the project, installed programs aside. */
const isElsewhere = (real: string, cwd: string): boolean =>
  !within(realRoot(cwd), real) &&
  !INSTALLED.some((folder) => within(folder, real)) &&
  !INSTALLED_AT_HOME.some((folder) => within(join(realRoot(homedir()), folder), real));

function isFolder(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

/** The folders that a word's wildcard matches from `from`, but for the project's own. */
function foldersMatched(word: string, from: string, { cwd, text }: Elsewhere): string[] {
  const patterns = pathForms(word).filter((form) => /[*?[]/.test(form) && !/[$`]/.test(form));
  const isOwn = (folder: string) =>
    oncePerLook(`own ${JSON.stringify([folder, cwd])}`, () => !isElsewhere(realTarget(folder) ?? folder, cwd));
  return patterns
    .flatMap((form) => filesNamed(form, from, HIDDEN_MATCH.test(text)) ?? [])
    .filter(({ path, isLink }) => (isLink !== false || !isOwn(dirname(path))) && isFolder(path))
    .map(({ path }) => path);
}

/** A line that may read outside the project, for the functions below. */
interface Elsewhere {
  cwd: string;
  /** The whole line as written. */
  text: string;
  fillIn: FillIn;
  /** Whether a command on it shows what git keeps of older files, of a folder it may be handed: `git -C "$d" log -p`. */
  readsHistory: boolean;
  /** When to give up looking for secrets, on performance.now()'s clock, and what looking in a folder found. */
  until: number;
  looked: Map<string, boolean>;
}

/** How long looking may take for one line, in ms: quail does nothing else meanwhile, and a network drive can be slow. */
const MAX_LOOK_MS = 500;

/**
 * The folders in `from` and those that these words change to, by real path. Which `cd` came before which command isn't
 * worked out: each is taken from every folder before it. Undefined when one can't be told or there are too many.
 */
function foldersEntered(from: string[], words: string[], line: Elsewhere): string[] | undefined {
  const entered = new Set(from);
  for (const word of words.flatMap((w) => line.fillIn(w) ?? [w]))
    for (const start of [...entered]) {
      const paths = wordPaths(word, start);
      const isUnknown = ({ partial, folder }: WordPath) =>
        partial && /[$`]/.test(word) && isElsewhere(realTarget(folder) ?? folder, line.cwd) && !inTempFolder(folder);
      if (paths.some(isUnknown)) return;
      const named = paths.filter(({ partial }) => !partial).map(({ known }) => physicalPath(start, known));
      for (const path of [...named.filter(isFolder), ...foldersMatched(word, start, line)])
        entered.add(realTarget(path) ?? path);
      if (entered.size > MAX_ENTERED) return;
    }
  return [...entered];
}

/** What a word names on the disk. */
interface Place {
  path: string;
  real: string;
  isFolder: boolean;
  /** The word goes on after this folder in a way that isn't known (`../x/$f`, `../x/*.md`). */
  partial: boolean;
}

/** The places that a word names from a folder, and the folders its wildcard matches. */
function placesFrom(from: string, word: string, line: Elsewhere): Place[] {
  const named = wordPaths(word, from).map(({ known, partial, folder }) => ({
    path: partial ? folder : physicalPath(from, known),
    partial,
  }));
  const matched = foldersMatched(word, from, line).map((path) => ({ path, partial: false }));
  return [...named, ...matched].flatMap(({ path, partial }) => {
    const real = existsSync(path) ? realTarget(path) : undefined;
    return real === undefined ? [] : { path, real, partial, isFolder: isFolder(real) };
  });
}

/** Names that no environment file has, for a folder too large to look through. */
const ORDINARY_NAMES = new RegExp(
  '^(?!\\.)(?!.*env).*\\.\\{?(?:(?:[cm]?[jt]sx?|json|py|ipynb|rb|go|rs|java|kt|swift|cc?|cpp|h|hpp|m|cs|php|mdx?|txt|' +
    'rst|csv|tsv|html?|s?css|xml|ya?ml|toml|sql|pdf|png|jpe?g|gif|svg)(?:,|\\}?$))+$',
  'i',
);

/**
 * Whether a folder holds a secret: a secret location, or an environment file in it or, with `below`, below it. One that
 * quail can't look through in time counts as holding one (fails closed), and so does one that the home folder is in,
 * where macOS would ask the owner about each of Documents, Photos and the like.
 */
function holdsSecret(folder: string, line: Elsewhere, below?: Below): boolean {
  const { cwd, looked, until } = line;
  const key = JSON.stringify([folder, below]);
  const known = looked.get(key);
  if (known !== undefined) return known;
  const look = () => {
    if (secretReadReason(folder, cwd, true) || (below && within(folder, realRoot(homedir())))) return true;
    const { names, skipsHidden } = below ?? ANY_FILE;
    const isRead: SecretFiles['isRead'] = (name, isBelow) =>
      !(skipsHidden && name.startsWith('.')) &&
      (isBelow || !names.length || names.some((pattern) => matchesName(pattern, name)));
    const isSecret = (path: string) => isSecretFileName(basename(path)) || secretReadReason(path, cwd) !== undefined;
    const holds = holdsFile(folder, { isDeep: !!below, isRead, isSecret, until });
    return holds ?? !(names.length && names.every((name) => ORDINARY_NAMES.test(name)));
  };
  const holds = look();
  looked.set(key, holds);
  return holds;
}

const readsFolder = (folder: string, cwd: string): string =>
  `ran a command that reads ${displayPath(cwd, folder)} (a folder outside the project that may hold secrets)`;

/** A command that shows more than names. */
interface Reader {
  argv: string[];
  shows: Shows;
  /** The folders it may run in, by real path. */
  folders: string[];
  below: Below;
  handed: Handed;
}

/** The script that an interpreter is given: `run.py` in `python3 -u run.py x.txt`, none with `-c` or `-m`. */
function scriptOf([program = '', ...args]: string[]): string | undefined {
  const runner = CODE_RUNNERS.get(programName(program));
  if (!runner) return;
  const at = args.findIndex((a, i) => !a.startsWith('-') && !runner.takesValue?.includes(args[i - 1]));
  // What follows the script is the script's own: `python3 run.py -c x`.
  return args.slice(0, Math.max(at, 0)).some((a) => runner.code.test(a)) ? undefined : args[at];
}

/** A compose file, whose program reads the `.env` beside it. */
const COMPOSE_FILE = /(?:^|\/)(?:docker-)?compose[\w.-]*\.ya?ml$/;

const isEnvironmentFile = (path: string): boolean => isEnvFile(basename(realTarget(path) ?? path));

/** The read taint of a place whose name, or the names in which, a command hands on to others on the line. */
function listedTaint(place: string, isFolder: boolean, { below, handed }: Reader, line: Elsewhere): string | undefined {
  // Names that quail can't follow can become others beside them: `dirname "$f"`, `sed 's/a.md/.env/'`.
  const goesAbove = handed === 'unknown' && (!isFolder || GOES_ABOVE.test(line.text));
  if (!isFolder && !goesAbove) return;
  const read = goesAbove ? dirname(place) : place;
  const holds = line.readsHistory || holdsSecret(read, line, goesAbove ? ANY_FILE : below);
  return holds ? readsFolder(read, line.cwd) : undefined;
}
const GOES_ABOVE = /\bdirname\b|\$\{\w+%|:h\b/;

/** The read taint of one place outside the project that a command names. */
function placeTaint(place: Place, word: string, reader: Reader, line: Elsewhere): string | undefined {
  const { argv, shows, below } = reader;
  const { real, partial } = place;
  const { cwd } = line;
  const isWhole = place.isFolder && !partial;
  if (inTempFolder(real) && !(isWhole && shows === 'whole folders')) return;
  const folder = place.isFolder ? real : dirname(real);
  const isListed = shows === 'listed folders' || shows === 'listed words';
  const listed = isListed && listedTaint(partial ? join(real, '*') : real, isWhole, reader, line);
  if (listed || (isListed && isWhole)) return listed || undefined;
  if (isWhole) {
    // No program is a folder, and a `/` alone is most often a division in a text the line writes.
    if (word === argv[0] || shows === 'named files' || (real === '/' && shows === 'anything')) return;
    return holdsSecret(folder, line, below) ? readsFolder(folder, cwd) : undefined;
  }
  // A wildcard is judged by the files it matches (wildcardTaint); a variable can be any name.
  if (partial) return /[$`]/.test(word) && holdsSecret(folder, line) ? readsFolder(folder, cwd) : undefined;
  const secret = secretReadReason(real, cwd);
  if (secret) return `ran a command that reads ${secret}`;
  // A script can read what is beside it: `python3 ../other/run.py`.
  const readsBeside = word === argv[0] || word === scriptOf(argv) || (shows === 'anything' && COMPOSE_FILE.test(word));
  const beside = { isDeep: false, isRead: () => true, isSecret: isEnvironmentFile, until: line.until };
  if (readsBeside && (holdsFile(folder, beside) ?? true)) return readsFolder(folder, cwd);
}

/** The words of a command that can name files. */
function fileWords(argv: string[]): string[] {
  const patterns = patternWords(argv);
  const first = TAKES_PROGRAM.has(programName(argv[0] ?? ''))
    ? argv.findIndex((w, i) => i > 0 && !w.startsWith('-'))
    : -1;
  const program = argv.slice(1, Math.max(first, 1)).every((option) => PROGRAM_STILL_FIRST.test(option)) ? first : -1;
  return argv.filter((word, i) => !patterns.has(i) && i !== program && (i > 0 || word.includes('/')));
}

function readerTaint(command: Reader, line: Elsewhere): string | undefined {
  const { argv, folders, below } = command;
  const { cwd, fillIn, text } = line;
  const outside = folders.filter((folder) => isElsewhere(folder, cwd));
  const isOlder = command.shows === 'history' || outside.some((folder) => searchesHistory(argv, folder));
  const shows = isOlder ? 'history' : command.shows;
  let namesPlace = false;
  // What git kept is of the folder it runs in, whatever its words are; but `git diff a ../b` compares two folders.
  const git = gitSubcommand(argv);
  const words = shows !== 'history' ? fileWords(argv) : git?.subcommand === 'diff' ? git.args : [];
  for (const word of words.flatMap((w) => fillIn(w) ?? [w])) {
    const places = folders.flatMap((from) => placesFrom(from, word, line));
    namesPlace ||= places.some(({ partial }) => !partial);
    const isOutside = ({ path, real }: Place) =>
      isElsewhere(real, cwd) && !dependencyByName(path, [resolve(cwd), realRoot(cwd)]);
    const read =
      places
        .filter(isOutside)
        .map((place) => placeTaint(place, word, command, line))
        .find(Boolean) ??
      folders
        .slice(1)
        .map((from) => wildcardTaint(word, text, from, cwd))
        .find(Boolean);
    if (read) return read;
    // `cat "$f"`: it can be any file of the folders the command runs in.
    const anyFile = /^[$`]/.test(word) && outside.find((folder) => holdsSecret(folder, line));
    if (anyFile) return readsFolder(anyFile, cwd);
  }
  // It goes through the folder it runs in: `cd ../x && grep -r KEY`, `cd ../x && ./run.sh`.
  if (shows === 'named files' || shows === 'listed words') return;
  if (namesPlace && (shows === 'whole folders' || shows === 'listed folders')) return;
  const worksIn = outside.filter((folder) => shows === 'whole folders' || !inTempFolder(folder));
  if (shows === 'listed folders')
    return worksIn.map((folder) => listedTaint(folder, true, command, line)).find(Boolean);
  const read = worksIn.find((folder) =>
    shows === 'history' ? !showsOrdinaryFiles(argv, folder, cwd) : holdsSecret(folder, line, below),
  );
  return read && readsFolder(read, cwd);
}

/** What a command shows on this line: showsOf, but for names that go on to a command that reads them. */
function showsOnLine({ argv }: Command, text: string, handed: Handed): Shows {
  const program = programName(argv[0] ?? '');
  const shows = showsOf(argv);
  if (shows !== 'names' || PRINTS_NO_NAMES.has(program)) return shows;
  // `set -- ../x; grep -r KEY $1`
  if (program === 'set') return /\$\{?[\d@*#]/.test(text) ? 'whole folders' : 'names';
  if (handed === 'shown') return shows;
  return PRINTS_WORDS.has(program) ? 'listed words' : 'listed folders';
}

/** The outside repository that git brings into this one, whose older files the project then has too. */
function broughtIn(argv: string[], folders: string[], line: Elsewhere): string | undefined {
  const git = gitSubcommand(argv);
  if (!git || !GIT_BRINGS_IN.test(git.subcommand)) return;
  const places = git.args.flatMap((word) => folders.flatMap((from) => placesFrom(from, word, line)));
  return places.find((place) => place.isFolder && !place.partial && isElsewhere(place.real, line.cwd))?.real;
}

/**
 * The read taint of a line that goes through a folder outside the project, or works in one, so that its words alone
 * don't say which files it reads (`grep -r KEY ../other`, `env -C ~/.docker cat config.json`, `ls -A ../x | xargs cat`):
 * the folder is looked through for secrets (holdsSecret). A command that only prints names reads nothing
 * (`find ../x -name '*.md'`), and one that reads the files it is given is judged by those. A temp folder counts only
 * for a command that goes through all of it.
 */
function outsideFolderTaint(line: ShellLine, here: string, cwd: string): string | undefined {
  const elsewhere: Elsewhere = {
    cwd,
    text: line.texts[0],
    fillIn: fillsIn(line, here),
    readsHistory: line.commands.some((c) => showsOf(c.argv) === 'history'),
    until: performance.now() + MAX_LOOK_MS,
    looked: new Map(),
  };
  const handed = new Map<string, Handed>();
  const followed = howFollowed(line);
  const cantFollow = "ran a command that changes to a folder quail can't follow";
  // The last form of a command is the program that really runs: `cat` in `env -C ../x cat .env`.
  const commands = new Map(line.commands.map((c) => [c.invocation, c]));
  const given = new Map<number, string[]>();
  for (const c of line.commands)
    given.set(c.invocation, [...(given.get(c.invocation) ?? []), ...foldersGiven(c.argv), ...gitFoldersSet(c.argv)]);
  const changedTo = [...commands.values()].flatMap((c) => [...folderChangedTo(c.argv), ...gitFoldersSet(c.argv)]);
  const start = foldersEntered([realTarget(here) ?? here], changedTo, elsewhere);
  if (!start) return cantFollow;

  for (const command of commands.values()) {
    const words: string[] = [];
    for (let c: Command | undefined = command; c; c = c.heldBy === undefined ? undefined : commands.get(c.heldBy))
      words.unshift(...(given.get(c.invocation) ?? []));
    const folders = words.length ? foldersEntered(start, words, elsewhere) : start;
    if (!folders) return cantFollow;
    const { argv } = command;
    // xargs reads names that quail doesn't see, in the folder it runs in: `echo x | env -C ../y xargs cat`.
    const isGivenNames = line.commands.some((c) => c.invocation === command.invocation && takesNames(c));
    // The same text in a nested script is another command.
    const key = JSON.stringify([command.raw, command.nested, command.heldBy]);
    const names = handed.get(key) ?? handsOn(command, line, followed);
    handed.set(key, names);
    const readers: Shows[] = [showsOnLine(command, elsewhere.text, names)];
    if (isGivenNames) readers.push('listed folders');
    // `git rev-list --all | xargs git grep KEY`
    const git = isGivenNames && gitSubcommand(argv);
    const older = git && !GIT_SHOWS_NAMES.has(git.subcommand) && folders.find((folder) => isElsewhere(folder, cwd));
    const brought = older || broughtIn(argv, folders, elsewhere);
    if (brought) return readsFolder(brought, cwd);
    for (const shows of readers) {
      if (shows === 'names') continue;
      const reader = { argv, shows, folders, below: readsBelow(argv, names), handed: names };
      const read = readerTaint(reader, elsewhere);
      if (read) return read;
    }
  }
  return line.redirects
    .filter((r) => !writesTo(r))
    .map((r) =>
      readerTaint(
        { argv: ['<', r.target], shows: 'named files', folders: start, below: ANY_FILE, handed: 'shown' },
        elsewhere,
      ),
    )
    .find(Boolean);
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
  /** The terminator line, which is the delimiter byte for byte. */
  delimiter: string;
  /** The delimiter was quoted, so the shell doesn't expand the body as it writes it. */
  quoted: boolean;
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
  const quoted = (m[2] ?? m[3] ?? m[5] ?? m[6]) !== undefined;
  const lines = cmd.slice(m[0].length).split('\n');
  const end = lines.indexOf(delimiter);
  if (end < 0) return;
  const after = lines.slice(end + 1).join('\n');
  if (CONTROL.test(m[0]) || CONTROL.test(after) || FOLDER_VARIABLE.test(cmd)) return;
  // A later `cd` (bare, it goes home) would make the same PATH word name another file.
  if (parseShellLine(after).commands.some((c) => FOLDER_CHANGERS.has(programName(c.argv[0] ?? '')))) return;
  return { path, head: m[0].slice(0, -1), body: lines.slice(0, end + 1).join('\n'), after, delimiter, quoted };
}

/**
 * The programs that run a file of each kind. A quoted here-doc body written to such a file is that program's text,
 * not shell, so the shell-word reading of it (a JavaScript template literal's backticks are a command substitution
 * to it) finds paths that aren't there. Only these pairs: a file a shell may run keeps its body read as shell.
 */
const PROGRAM_FILES: { file: RegExp; runners: RegExp }[] = [
  { file: /\.(?:[cm]?[jt]s|[jt]sx)$/i, runners: /^(?:node|nodejs|deno|bun|tsx)$/ },
  { file: /\.py$/i, runners: /^python[\d.]*$/ },
];

/**
 * Whether the body of a here-doc script is program text that no shell reads: the delimiter is quoted (nothing expands
 * as it is written), the file is a kind PROGRAM_FILES knows, and the lines after the body run it, every time it is
 * named, with that kind's runner. Anything else fails closed to reading the body as shell: the file is never run on
 * the line (a later command could `sh` it), it is run directly (a shebang picks the shell), a shell runs it, or the
 * rest of the line has a substitution, a group or control flow that could hide the real program.
 */
function bodyIsProgramText(script: HeredocScript): boolean {
  if (!script.quoted) return false;
  const kind = PROGRAM_FILES.find((k) => k.file.test(script.path));
  if (!kind || !script.after.includes(script.path)) return false;
  const line = parseShellLine(script.after);
  if (line.opaqueOther) return false;
  if (line.redirects.some((r) => r.target.includes(script.path))) return false;
  const naming = line.commands.filter((c) => c.argv.some((w) => w.includes(script.path)));
  return (
    naming.length > 0 &&
    naming.every((c) => kind.runners.test(programName(c.argv[0] ?? '')) && !c.argv[0].includes(script.path))
  );
}

/**
 * \`text\` with the body of a here-doc that is program text (bodyIsProgramText) cut down to its terminator, so reading
 * the line as shell words doesn't read the program's own quotes and backticks as shell. Other lines come back as
 * written.
 */
function withoutProgramBody(text: string): string {
  const script = heredocScript(text.trimStart());
  if (!script || !bodyIsProgramText(script)) return text;
  return `${script.head}\n${script.delimiter}\n${script.after}`;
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
 * carry data out), URL openers, cloud and sync CLIs, and `npx`-style runners that download what they run. `ollama` asks
 * its server for everything, and that one sends a question to a cloud model on, so an offline command can't reach it.
 */
const NETWORK_PROGRAMS = new Set([
  ...['curl', 'wget', 'nc', 'ncat', 'netcat', 'socat', 'telnet', 'ftp', 'tftp', 'lftp', 'aria2c', 'http', 'https'],
  ...['xh', 'ssh', 'scp', 'sftp', 'mosh', 'dig', 'nslookup', 'host', 'ping', 'ping6', 'traceroute', 'whois'],
  ...['gh', 'aws', 'gcloud', 'gsutil', 'az', 'kubectl', 'heroku', 'vercel', 'netlify', 'fly', 'flyctl', 'firebase'],
  ...['npx', 'bunx', 'pnpx', 'mail', 'sendmail', 'mutt', 'osascript', 'open', 'xdg-open', 'lynx', 'w3m', 'links'],
  ...['elinks', 'rclone', 's3cmd', 'terraform', 'pulumi', 'tailscale', 'ollama'],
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

/** The first word that isn't an option. */
const firstWord = (words: string[]) => words.find((a) => !a.startsWith('-'));

/**
 * Forms of a NETWORK_SUBCOMMANDS pair that stay on this machine, by `program subcommand`, each given the words after
 * the subcommand. They are what a developer runs all day (`git remote -v`, `pnpm exec tsc`), and each would otherwise
 * ask once a conversation has read a secret. Narrow on purpose: any other form of the pair is still network.
 */
const LOCAL_FORMS = new Map<string, (rest: string[]) => boolean>([
  // Lists the remotes' names and URLs from the config; `show`, `update`, `prune` and the rest contact them.
  ['git remote', (rest) => rest.every((a) => a === '-v' || a === '--verbose') || firstWord(rest) === 'get-url'],
  ['git submodule', (rest) => firstWord(rest) === 'status'],
  // Packs a tree from this repository; `--remote` (git accepts any prefix of it, down to `--r`) asks another one.
  ['git archive', (rest) => !rest.some((a) => /^--(r|e)/.test(a))],
  // pnpm exec runs what is in node_modules/.bin and never installs, unlike `npm exec` and `pnpm dlx`.
  ['pnpm exec', () => true],
  ['go mod', (rest) => ['graph', 'why', 'verify', 'edit'].includes(firstWord(rest) ?? '')],
]);

/** Programs that run inline code (`python -c`, `node -e`), which can open a connection as easily as curl. */
const INLINE_CODE = new Set(['python', 'python3', 'node', 'perl', 'ruby', 'deno', 'bun', 'php']);

/** A program's name without its folder, in lower case as the reader's own forms have it (`/usr/bin/CURL` is curl). */
const programName = (path: string) => (path.split('/').pop() ?? path).toLowerCase();

/** Whether one command runs code given on its command line (`python -c`, `node -e`, `perl -e`). */
function runsInlineCode([path, ...args]: string[]): boolean {
  const program = programName(path);
  const runner = CODE_RUNNERS.get(program);
  return INLINE_CODE.has(program) && args.some((a) => runner?.code.test(a) || /^-[ep]$|^--eval/.test(a));
}

/** The options `npx --no-install` may carry before its command and still stay local: none of them can install. */
const NPX_LOCAL_OPTIONS = new Set(['--no-install', '-q', '--quiet']);

/**
 * The command words of an `npx --no-install tsc --noEmit` (`tsc --noEmit`): npx given `--no-install` runs a package
 * that is already there and fails instead of downloading. Only options before the command count (`npx tsc
 * --no-install` hands the flag to tsc and still downloads), only these options (`--yes`, `-p`, `-c` and the rest can
 * install or run a shell string), and the command must be there. Anything else is undefined, and npx is a network
 * program.
 */
function npxLocalCommand(args: string[]): string[] | undefined {
  const first = args.findIndex((a) => !a.startsWith('-'));
  if (first < 0) return;
  const options = args.slice(0, first);
  if (!options.includes('--no-install') || !options.every((o) => NPX_LOCAL_OPTIONS.has(o))) return;
  return args.slice(first);
}

/** Why one command (its words, program first) can send data off this machine, or undefined. */
function commandNetworkUse(argv: string[]): string | undefined {
  const [path, ...args] = argv;
  const program = programName(path);
  if (/[$`]/.test(program) && !setsVariableFirst(argv)) return `runs a program named by a variable (${path})`;
  // What it runs is judged on its own: `npx --no-install curl` is still curl.
  const local = program === 'npx' ? npxLocalCommand(args) : undefined;
  if (local) return commandNetworkUse(local);
  if (NETWORK_PROGRAMS.has(program)) return `${program} reaches the network`;
  if (program === 'rsync' && args.some((a) => a.includes(':'))) return 'rsync to a remote host';
  if (program === 'yarn' && !args.some((a) => !a.startsWith('-'))) return 'yarn installs packages';
  const pipModule = (program === 'python' || program === 'python3') && args[0] === '-m' && args[1]?.startsWith('pip');
  const words = pipModule ? args.slice(2) : args;
  const subs = NETWORK_SUBCOMMANDS.get(pipModule ? 'pip' : program);
  const sub = subs && words.find((a) => !a.startsWith('-') && subs.has(a));
  if (sub && LOCAL_FORMS.get(`${program} ${sub}`)?.(words.slice(words.indexOf(sub) + 1))) return;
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
  if (line.tooDeep || (!line.commands.length && cmd.trim())) return "quail can't read this command line";
  for (const c of line.commands) {
    const why = commandNetworkUse(c.argv);
    if (why) return why;
  }
  const inline = asInlineCode(cmd);
  return inline === undefined ? undefined : commandNetworkReason(inline);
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
  if (loadsFile([program, ...args])) return `${program} loads a script into the shell`;
  if (path.includes('/')) return `runs ${path}`;
  const runner = CODE_RUNNERS.get(program);
  if (runner) {
    if (args.length === 1 && runner.versionQuery.test(args[0])) return;
    // A shell given -c runs commands the line reader already looked into: they are on the line as well.
    if (runner === SHELL && args.some((a) => runner.code.test(a))) return;
    return `${program} runs a script or code`;
  }
  if (CODE_PROGRAMS.has(program)) return `${program} runs the project's code`;
  if (program === 'npx' && npxLocalCommand(args)) return `npx runs a package already installed here`;
  const subs = CODE_SUBCOMMANDS.get(program);
  const sub = subs && args.find((a) => !a.startsWith('-') && subs.has(a));
  if (sub) return `${program} ${sub} runs the project's code`;
}

/**
 * Why a run_command line runs code that could reach the network without the line saying so: an interpreter or a
 * script (`node x.js`, `python x.py`, `bash x.sh`, `./x`), a build or test tool (`make`, `pytest`), or a script runner
 * (`npm run x`, `go run`, `cargo test`). After a taint the egress guard asks about these too, unless the sandbox can
 * run them with the network off, as it does every command that runs unasked then (see src/agent/egress.ts). That holds
 * only when they would otherwise run unasked: in ask-first mode they still ask, with the taint as the reason.
 */
export function commandRunsCode(cmd: string): string | undefined {
  for (const c of parseShellLine(cmd).commands) {
    const why = codeRunUse(c.argv);
    if (why) return why;
  }
}

/** The forms of each invocation, outermost first (`sudo rm x`, then `rm x`). */
const invocations = (commands: Command[]): string[][][] => [...formsByInvocation(commands).values()];

/** The same, by the invocation's number. */
function formsByInvocation(commands: Command[]): Map<number, string[][]> {
  const groups = new Map<number, string[][]>();
  for (const { invocation, argv } of commands) {
    const forms = groups.get(invocation);
    if (forms) forms.push(argv);
    else groups.set(invocation, [argv]);
  }
  return groups;
}
