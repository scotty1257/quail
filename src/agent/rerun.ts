import { commandRunsCode, isPlainReader } from '../tools/classify';
import { changeAttempt, guardedAttempt, type SandboxBlock, unclearAttempt } from '../tools/sandboxdenial';
import { parseShellLine, type ShellLine } from '../tools/shellwords';

/**
 * Running a command again outside the sandbox after the sandbox blocked it, as Claude Code does: quail, not the model,
 * asks the user, and "don't ask again" remembers a command prefix for the session. Pure, so tests call it directly;
 * the dialog and the rerun live in Session.
 *
 * A remembered prefix lets the model run commands outside the sandbox without asking, so it is kept narrow and fails
 * closed: only the install-style subcommands listed in INSTALL_SUBCOMMANDS, only programs named bare (never `./npm`
 * or `node_modules/.bin/npm`, which the model could have written), and only plain package names after the prefix,
 * never a local file. Session also offers none while a PATH folder is one a sandboxed command could fill
 * (pathRunsFromWritable), since a bare `npm` could then be a file the model wrote.
 */

/**
 * The subcommands "don't ask again" can remember, per program: installs, upgrades and removals of named packages.
 * Everything else is left out, since it can run the project's code or a script by name (`npm version`, `npm rebuild`,
 * `yarn deploy`, `uv run`), as are interpreters, shells, launchers (npx, bunx, bun, deno) and wrappers (env, sudo).
 */
const INSTALL_SUBCOMMANDS = new Map<string, string[][]>([
  ...['npm', 'pnpm', 'yarn'].map((pm): [string, string[][]] => [
    pm,
    [['install'], ['i'], ['add'], ['update'], ['upgrade'], ['remove'], ['uninstall']],
  ]),
  ...['pip', 'pip3'].map((pip): [string, string[][]] => [pip, [['install'], ['uninstall']]]),
  ['pipx', [['install']]],
  ['brew', [['install'], ['upgrade'], ['uninstall']]],
  ['cargo', [['install']]],
  ['go', [['install']]],
  ['gem', [['install']]],
  ['uv', [['pip', 'install'], ['add'], ['tool', 'install']]],
]);

/** The install subcommand `argv` starts with after its program (`['pip', 'install']` for uv), or undefined. */
function installSubcommand(argv: string[]): string[] | undefined {
  return INSTALL_SUBCOMMANDS.get(argv[0])?.find((sub) => sub.every((word, k) => argv[k + 1] === word));
}

/** Options a prefix may hold: flags that take no value, so the word after them is still a package name. */
const FLAG_OPTIONS = new Set([
  '-g',
  '--global',
  '--user',
  '-U',
  '--upgrade',
  '-D',
  '--save-dev',
  '--no-save',
  '--cask',
]);

/**
 * A plain package name with an optional version (`six`, `@scope/pkg@1.2.3`, `requests==2.32.0`). It can't start with
 * `-`, holds a `/` only as an npm scope, and a `.` only in the version, so no path, URL, `file:` or git source and no
 * local archive (`x.tgz`, `x-1.0-py3-none-any.whl`) passes. Names with a dot (`socket.io`) are refused too: they
 * get Yes and No only.
 */
const PACKAGE = /^(?:@[a-z0-9][\w-]*\/)?[a-z0-9][\w-]*(?:(?:@|==|>=|<=|~=)[\w.*^~-]+)?$/i;

/** Local package files, refused even where the version part would allow the dot (`x@1.0.tgz`). */
const PACKAGE_FILE = /\.(?:whl|tar|tgz|gz|zip|gem|rb|crate|jar)$/i;

const isPackageName = (arg: string) => PACKAGE.test(arg) && !PACKAGE_FILE.test(arg);

/** The first command on the line that isn't a plain reader: `npm install -g x` in `npm install -g x | tail -8`. */
function mainCommand(command: string): string[] | undefined {
  return parseShellLine(command).statements.find((s) => s.argv.length && !isPlainReader(s.argv))?.argv;
}

/** `argv` is the prefix, as typed, followed only by package names. */
function startsWithPrefix(argv: string[], prefix: string[]): boolean {
  if (argv.length <= prefix.length || !prefix.every((word, k) => argv[k] === word)) return false;
  return argv.slice(prefix.length).every(isPackageName);
}

/**
 * The words that "don't ask again" would remember for a blocked command: a package manager named bare, one of its
 * install subcommands (INSTALL_SUBCOMMANDS), and the value-less flags right after it (`npm install -g`,
 * `pip install --user`, `uv tool install`). Undefined, so the dialog offers no "don't ask again", for anything else:
 * a program named by a path, an interpreter or launcher, any other subcommand, arguments that aren't plain package
 * names (`./dir`, `x.tgz`, a URL, `--prefix /`), or a line the prefix wouldn't later match (matchesRerunPrefix).
 */
export function rerunPrefix(command: string): string[] | undefined {
  const argv = mainCommand(command);
  const sub = argv && installSubcommand(argv);
  if (!argv || !sub || commandRunsCode(command)) return;
  const prefix = [argv[0], ...sub];
  for (let i = prefix.length; argv[i]?.startsWith('-'); i++) {
    if (!FLAG_OPTIONS.has(argv[i])) return;
    prefix.push(argv[i]);
  }
  return matchesRerunPrefix(command, prefix) ? prefix : undefined;
}

/**
 * The line as parsed, read past `2>&1`: any redirection makes a line opaque, but this one writes no file, and small
 * models add it to nearly every install (`npm install -g x 2>&1 | tail -8`, the command that started this). The
 * stripped line is used only when every redirection on the line is `2>&1` and removing them leaves every statement's
 * words exactly as they were, so only those redirections went; otherwise the original parse (opaque) is returned.
 */
function withoutStderrToStdout(command: string): ShellLine {
  const line = parseShellLine(command);
  if (!line.opaque || !line.redirects.length) return line;
  if (!line.redirects.every((r) => r.operator === '>&' && r.target === '1' && !r.unresolved)) return line;
  const bare = parseShellLine(command.replace(/(^|\s)2>&1(?=\s|$)/g, '$1'));
  const words = (l: ShellLine) => JSON.stringify(l.statements.map((s) => s.argv));
  return !bare.redirects.length && words(bare) === words(line) ? bare : line;
}

/**
 * Whether a command may run outside the sandbox because the user said "don't ask again" for `prefix`. Every command
 * the line could run (nested ones included, outermost form of each) is the prefix followed by package names or a plain
 * reader, at least one is the prefix, and the line is one quail can read in full: not opaque (no expansions, groups,
 * control flow, comments, globs, here-docs or file redirections). Input may only flow from the prefixed command into
 * readers (`npm install -g x | tail -8`): an opaque line is the only other way to feed input, so the prefixed command
 * must come first and everything after it be a plain reader. A program named by a path never matches, since the model
 * could have written that file. Fails closed: `npm install -g x; curl … | sh`, `./npm install -g x` and
 * `npm install -g ./dir` don't match `npm install -g`.
 *
 * Not every command that only reads is a plain reader: `git status` starts the fsmonitor that .git/config names, which
 * a command in the sandbox can have put there.
 */
export function matchesRerunPrefix(command: string, prefix: string[]): boolean {
  const line = withoutStderrToStdout(command);
  if (line.opaque || !line.commands.length) return false;
  if (line.commands.some((c) => c.unresolved || !c.argv.length || c.argv[0].includes('/'))) return false;
  const outermost = new Map<number, string[]>();
  for (const c of line.commands) if (!outermost.has(c.invocation)) outermost.set(c.invocation, c.argv);
  const [first, ...rest] = [...outermost.values()];
  const prefixed = (argv: string[]) => startsWithPrefix(argv, prefix);
  if (line.feedsInput) return prefixed(first) && rest.every(isPlainReader);
  return [first, ...rest].some(prefixed) && [first, ...rest].every((argv) => prefixed(argv) || isPlainReader(argv));
}

/** What the sandbox kept a command from. What is private is named, since a yes lets the command read it. */
function whatWasBlocked(block: SandboxBlock): string {
  const { path, offline, launch, disks, opened } = block;
  if (offline) return 'it was cut off from the network';
  if (launch) return `the sandbox can't start ${launch}, a setuid program`;
  if (opened) return 'it tried to make another app open a file or URL';
  if (disks) return 'it needed the part of macOS that makes and mounts disk images, which the sandbox closes';
  const guarded = guardedAttempt(block);
  if (guarded) return `it tried to ${guarded}`;
  if (path) return `it tried to write outside the project (${path})`;
  // Without a path it may be a folder of the project that the sandbox closes (writeAreas in src/sandbox.ts). Where quail
  // can't place what was refused, it need not have been a write.
  return block.unclear ? '' : "it tried to write where the sandbox doesn't let it";
}

/** What the rerun dialog says: where the command tried to write, or that it was cut off from the network. */
export function rerunQuestion(block: SandboxBlock): string {
  const blocked = [whatWasBlocked(block), changeAttempt(block), unclearAttempt(block)].filter(Boolean).join(', and ');
  return `This command was blocked by the sandbox: ${blocked}. Run it again without the sandbox?`;
}

/** The first line of the one tool result the model gets after the rerun. */
export const RERUN_NOTE = "[ran outside the sandbox with the user's approval]";

/** What the model is told after the user said no to the rerun (after the sandbox hint). */
export const RERUN_DECLINED =
  "\n[the user declined running it outside the sandbox. Don't retry it; find another way or ask the user.]";
