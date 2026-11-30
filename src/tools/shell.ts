import { accessSync, constants, existsSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, relative, resolve } from 'node:path';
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
import { setupHints } from './setuphints';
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
 * Whether a command may run without asking (`safe`), and why it needs a human even in auto mode (`danger`).
 * Safe means exactly one statement, on a line the reader can see through (not opaque), whose program is in
 * READ_ONLY and passes its check.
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
export function classifyCommand(cmd: string, cwd?: string): { safe: boolean; danger?: string } {
  const start = cwd === undefined ? undefined : leadingCd(cmd, cwd);
  return start ? classifyLine(start.rest, start.cwd, cwd) : classifyLine(cmd, cwd, cwd);
}

/** classifyCommand for `cmd` run in `cwd`, inside the project at `root`. */
function classifyLine(cmd: string, cwd: string | undefined, root: string | undefined) {
  const line = parseShellLine(cmd);
  const danger =
    DANGEROUS.find(([pattern]) => line.texts.some((text) => pattern.test(text)))?.[1] ??
    unresolvedDanger(line) ??
    (cwd === undefined ? undefined : commandPathReason(line, cwd, root)) ??
    sensitiveTextReason(cmd) ??
    (line.feedsInput && line.commands.some((c) => runsItsInput(c.argv)) ? 'runs its input as code' : undefined) ??
    (line.commands.some((c) => FOLDER_CHANGERS.has(c.argv[0]))
      ? 'changes folder, so quail cannot follow the paths after it (cd into the project is fine)'
      : undefined) ??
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
 * classifyCommand does. `scratch` is this session's scratch folder (see readTaintReason). A file outside the project
 * that the line itself empties before reading it (lineOwnedFiles), or that `owns` says an earlier call of this
 * conversation wrote, doesn't count.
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
  const ownedHere = lineOwnedFiles(rest, here);
  const owned = (real: string) => ownedHere(real) || !!owns?.(real);
  const secret = commandSecretReason(line, here, cwd) ?? secretTextReason(cmd);
  if (secret) return `ran a command that reads secrets (${secret})`;
  const env = environmentTaint(line, cmd);
  if (env) return `ran a command that reads environment variables (${env}), where API keys often are`;
  const words = [
    ...line.commands.flatMap((c) => c.argv.slice(1).map((w) => ({ w, search: readsRecursively(c.argv) }))),
    ...line.redirects.filter((r) => !writesTo(r)).map((r) => ({ w: r.target, search: false })),
  ];
  for (const { w, search } of words)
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

// ── files a command line writes itself ──────────────────────────────────────

/**
 * Redirections that empty their file before writing it. `>>` and `&>>` keep what was there, `<>` doesn't empty it,
 * and `>& file` is left out to keep the list to the plain forms.
 */
const TRUNCATING = new Set(['>', '>|', '&>']);

/**
 * Text that changes how the rest of a line resolves a path or treats a `>`: a folder change, an assignment to HOME,
 * PWD, OLDPWD or CDPATH (`~` and relative paths follow them), and shell options (noclobber makes `>` fail on a file
 * that exists). Matched anywhere on the line, here-doc bodies included, so a false match only owns less.
 */
const SHELL_STATE =
  /(^|[^\w-])(cd|pushd|popd|chdir|setopt|unsetopt|shopt|noclobber)(?![\w-])|\bset\s+[-+][a-zA-Z]*[Co]|\b(HOME|PWD|OLDPWD|CDPATH)\+?=/;

/** Text in a statement that nests or groups commands, which may run before or instead of its redirection. */
const NESTS = /[`(){}]|\$\(/;

/**
 * Programs that run a script or a command given as a word (`sh -c '… > f'`, `eval`, `xargs`, `ssh host '…'`). A
 * redirection shellwords finds inside that word may not run, or may run elsewhere, so a statement that runs one
 * owns nothing.
 */
const SCRIPT_WORD_RUNNERS = new Set([
  ...['sh', 'bash', 'zsh', 'dash', 'ksh', 'ash', 'fish', 'csh', 'tcsh', 'busybox'],
  ...['eval', 'trap', 'xargs', 'watch', 'ssh', 'parallel', 'env', 'su', 'script', 'find'],
]);

/** A top-level statement and where its text sits in the line, with the gaps that separate it from its neighbours. */
interface PlacedStatement {
  raw: string;
  start: number;
  end: number;
  /** The text between the previous statement (or the start of the line) and this one. */
  before: string;
  /** The text between this statement and the next one (or the end of the line). */
  after: string;
}

/** The line's top-level statements with their places in `text`, or undefined when one can't be found in it. */
function placeStatements(text: string, raws: string[]): PlacedStatement[] | undefined {
  const placed: PlacedStatement[] = [];
  let at = 0;
  for (const raw of raws) {
    const start = text.indexOf(raw, at);
    if (start < 0) return;
    placed.push({ raw, start, end: start + raw.length, before: text.slice(at, start), after: '' });
    at = start + raw.length;
  }
  placed.forEach((p, i) => {
    p.after = text.slice(p.end, placed[i + 1]?.start ?? text.length);
  });
  return placed;
}

/**
 * Where the here-doc bodies in a line are, as [start, end) offsets, terminator lines included. shellwords reads a
 * body as commands, so a `> file` in it would look like a redirection. A `<<` the scan mistakes for a here-doc only
 * hides statements from lineOwnedFiles as writers, which then owns less (fails closed).
 */
function hereDocBodies(text: string): [number, number][] {
  const bodies: [number, number][] = [];
  const pending: string[] = [];
  let bodyStart = -1;
  let offset = 0;
  for (const lineText of text.split('\n')) {
    const next = offset + lineText.length + 1;
    if (pending.length > 0) {
      if (bodyStart < 0) bodyStart = offset;
      if (lineText.replace(/^\t+/, '').trim() === pending[0]) {
        pending.shift();
        if (pending.length === 0) {
          bodies.push([bodyStart, next]);
          bodyStart = -1;
        }
      }
    } else {
      for (const m of lineText.matchAll(/(?<!<)<<-?(?!<)\s*(['"]?)([^\s'"<>;&|()]+)\1/g)) pending.push(m[2]);
    }
    offset = next;
  }
  if (bodyStart >= 0) bodies.push([bodyStart, text.length]);
  return bodies;
}

/** Characters after which a `#` starts a comment. */
const COMMENT_AFTER = new Set([' ', '\t', '\n', ';', '&', '|', '(', ')', '<', '>']);

/**
 * Whether the shell would see a comment in `text` outside its here-doc `bodies`: a `#` that starts a word, outside
 * quotes. shellwords reads past a comment, so `ls # ; : > f` would look like it empties f. Unbalanced quotes count
 * as a comment (fails closed).
 */
function hasComment(text: string, bodies: [number, number][]): boolean {
  let quote = '';
  for (let i = 0; i < text.length; i++) {
    const body = bodies.find(([a]) => a === i);
    if (body) {
      i = body[1] - 1;
      continue;
    }
    const c = text[i];
    if (quote) {
      if (c === quote) quote = '';
      else if (c === '\\' && quote === '"') i++;
    } else if (c === "'" || c === '"') quote = c;
    else if (c === '\\') i++;
    else if (c === '#' && (i === 0 || COMMENT_AFTER.has(text[i - 1]))) return true;
  }
  return quote !== '';
}

/** A gap between statements after which the next one runs only once the previous one has finished. */
const SEQUENTIAL_GAP = /^\s*(;|&&)?\s*$/;

/** Where a word could lead from `here`, `..` walked as the kernel does (physicalPath), by real path and lower case. */
function wordKeys(word: string, here: string): { key: string; partial: boolean }[] {
  return wordPaths(word, here).map((w) => {
    const path = /(^|\/)\.\.(\/|$)/.test(w.known) ? physicalPath(here, w.known) : w.path;
    return { key: (w.partial ? path : (realTarget(path) ?? path)).toLowerCase(), partial: w.partial };
  });
}

/**
 * Whether `words` could name `file` (a real path, lower case): a word that leads to it, compared by real path and
 * ignoring case as macOS disks do, a partial word that could become it, or the file's name anywhere in a word.
 */
function mayName(words: string[], file: string, here: string): boolean {
  const name = basename(file);
  return words.some(
    (w) =>
      w.toLowerCase().includes(name) ||
      wordKeys(w, here).some(({ key, partial }) => (partial ? couldBe(key, [file]) : key === file)),
  );
}

/** Every word of a parsed statement that could name a file: each form's program and arguments, and each redirection. */
const statementWords = (line: ShellLine) => [
  ...line.commands.flatMap((c) => c.argv),
  ...line.redirects.map((r) => r.target),
];

/** A parsed statement holds a word quail can't resolve (`$X`), which could name any file. */
const unresolvedIn = (line: ShellLine) =>
  line.commands.some((c) => c.unresolved) || line.redirects.some((r) => r.unresolved);

/**
 * Whether `path` is a regular file this process may write and that has no other hard link: a `>` to it would not have
 * failed for permissions, and its content is reachable only by this name.
 */
function writableFile(path: string): boolean {
  try {
    const st = statSync(path);
    if (!st.isFile() || st.nlink !== 1) return false;
    accessSync(path, constants.W_OK);
    return true;
  } catch {
    return false;
  }
}

/** Whether a placed statement runs whatever came before it: first on the line, or after `;` or a newline. */
const runsUnconditionally = (s: PlacedStatement, index: number) =>
  index === 0
    ? /^\s*$/.test(s.before)
    : SEQUENTIAL_GAP.test(s.before) && /[;\n]/.test(s.before) && !s.before.includes('&&');

/** Whether a placed statement finishes before the next one starts: followed by `;`, `&&`, a newline or the end. */
const finishesFirst = (s: PlacedStatement, last: boolean) =>
  SEQUENTIAL_GAP.test(s.after) && (last || /[;\n]|&&/.test(s.after));

/**
 * Which files `text` (run in `here`) empties before anything on it reads them, as a test on a real path. Such a
 * file holds only what the line itself wrote (`cat > /tmp/debug.mjs <<EOF … EOF` then `node /tmp/debug.mjs`),
 * however old it was. A file is owned when a top-level statement empties it (`>`, `>|`, `&>`, by a plain path) and
 * that statement:
 * - runs unconditionally (not after `&&`, `||`, `|` or `&`) and finishes before the next one starts (not before a
 *   pipe or `&`);
 * - isn't part of a here-doc body, nests nothing (`$(…)`, a subshell or a group may run first or not at all) and
 *   runs no script given as a word (SCRIPT_WORD_RUNNERS), so the redirection is its own and top-level;
 * - and neither it nor anything before it may name the file (mayName) or holds a word quail can't resolve.
 * The file must also be regular, writable and have one link (writableFile). Nothing is owned on a line with a
 * comment, or that changes folder, HOME or shell options (SHELL_STATE). readTaintReason keeps secrets and
 * environment files tainting whatever this says.
 */
function lineOwnedFiles(text: string, here: string): (real: string) => boolean {
  const none = () => false;
  const bodies = hereDocBodies(text);
  if (SHELL_STATE.test(text) || hasComment(text, bodies)) return none;
  const statements = placeStatements(
    text,
    parseShellLine(text).statements.map((s) => s.raw),
  );
  if (!statements) return none;
  const parsed = statements.map((s) => parseShellLine(s.raw));
  const owned = new Set<string>();
  for (const [index, s] of statements.entries()) {
    const self = parsed[index];
    const earlier = parsed.slice(0, index);
    const ownRedirects =
      new Set(self.commands.map((c) => c.invocation)).size === 1 &&
      !self.commands.some((c) => SCRIPT_WORD_RUNNERS.has(programName(c.argv[0] ?? '')));
    if (!runsUnconditionally(s, index) || !finishesFirst(s, index === statements.length - 1)) continue;
    if (!ownRedirects || NESTS.test(s.raw) || bodies.some(([a, b]) => s.start >= a && s.start < b)) continue;
    if (unresolvedIn(self) || earlier.some(unresolvedIn)) continue;
    const ownWords = [
      ...self.commands.flatMap((c) => c.argv),
      ...self.redirects.filter((r) => !TRUNCATING.has(r.operator)).map((r) => r.target),
    ];
    for (const r of self.redirects.filter((r) => TRUNCATING.has(r.operator))) {
      const [target] = wordKeys(r.target, here);
      if (!target || target.partial) continue;
      const file = target.key;
      if (mayName(ownWords, file, here) || earlier.some((l) => mayName(statementWords(l), file, here))) continue;
      owned.add(file);
    }
  }
  if (owned.size === 0) return none;
  return (real) => owned.has(real.toLowerCase()) && writableFile(real);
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
 * it would send a relative `cd` somewhere other than the folder classifyCommand resolved it to.
 */
const COMMAND_ENV = { CI: '1', FORCE_COLOR: '0', NO_COLOR: '1', PAGER: 'cat', GIT_PAGER: 'cat', CDPATH: '' };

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
  sandboxed: boolean;
  /** Ran with the network off after a taint: the note a failed job's output gets. */
  offline?: string;
}

const jobs = new Map<number, Job>();
let nextJobId = 1;

export const listJobs = () => [...jobs.values()];
export const runningJobs = () => listJobs().filter((j) => j.exitCode === undefined);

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

export function killJob(id: number): boolean {
  const j = jobs.get(id);
  if (!j || j.exitCode !== undefined || !j.pid) return false;
  return stopProcessGroup(j.pid);
}

/**
 * Stop the background jobs started in `cwd` and drop them from the list, for a session that is done with its folder.
 * A running job's pipes keep the process alive, and its output means nothing to a later session elsewhere.
 */
export function killJobsIn(cwd: string) {
  for (const j of listJobs())
    if (j.cwd === cwd) {
      if (j.exitCode === undefined && j.pid) stopProcessGroup(j.pid);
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
    const blocked = j.sandboxed ? sandboxBlockIn(fresh, j.cwd, !!j.offline) : undefined;
    const failed = j.exitCode !== undefined && j.exitCode !== 0;
    if (blocked) body += blockNote(blocked, j.offline, failed);
    body += hintsFor(fresh);
    if (j.offline && failed) body += j.offline;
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
        const stopped = run.stoppedFor ? stopLabel[run.stoppedFor] : '';
        // No truncation here: the session caps every tool result and keeps the full output in a scratch file.
        let body = out.trim() || '(no output)';
        // Checked whatever the exit code: a pipe (`npm i -g x 2>&1 | tail`) hides a blocked command's failure.
        const offlineNote = sandboxed ? ctx.offline?.note : undefined;
        const blocked = sandboxed ? sandboxBlockIn(out, ctx.cwd, !!offlineNote) : undefined;
        if (blocked) body += blockNote(blocked, offlineNote, code !== 0);
        body += hintsFor(out);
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
