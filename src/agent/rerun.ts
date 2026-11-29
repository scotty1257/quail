import { commandRunsCode, isReadOnlyCommand } from '../tools/shell';
import { parseShellLine, type ShellLine } from '../tools/shellwords';

/**
 * Running a command again outside the sandbox after the sandbox blocked it, as Claude Code does: quail, not the model,
 * asks the user, and "don't ask again" remembers a command prefix for the session. Pure, so tests call it directly;
 * the dialog and the rerun live in Session.
 *
 * A remembered prefix lets the model run commands outside the sandbox without asking, so it is kept narrow and fails
 * closed: only package managers' install-style subcommands, only programs named bare (never `./npm` or
 * `node_modules/.bin/npm`, which the model could have written), and only plain package names after the prefix.
 */

/**
 * Programs whose subcommands "don't ask again" can remember: package managers and toolchain installers. Interpreters,
 * shells, launchers (npx, bunx, bun, deno) and wrappers (env, sudo, xargs) are left out on purpose: whatever they run
 * isn't on the command line.
 */
const REMEMBERABLE = new Set(['npm', 'pnpm', 'yarn', 'pip', 'pip3', 'pipx', 'brew', 'gem', 'cargo', 'go', 'uv']);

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
 * A plain package name with an optional version (`six`, `@scope/pkg@1.2.3`, `six==1.17`): no path, URL, `file:` or
 * git source, and it can't start with `-`.
 */
const PACKAGE = /^(?:@[a-z0-9][\w.-]*\/)?[a-z0-9][\w.-]*(?:(?:@|==|>=|<=|~=)[\w.*^~-]+)?$/i;

/** The first command on the line that does more than read: `npm install -g x` in `npm install -g x | tail -8`. */
function mainCommand(command: string): string[] | undefined {
  return parseShellLine(command).statements.find((s) => s.argv.length && !isReadOnlyCommand(s.argv))?.argv;
}

/** `argv` is the prefix, as typed, followed only by package names. */
function startsWithPrefix(argv: string[], prefix: string[]): boolean {
  if (argv.length <= prefix.length || !prefix.every((word, k) => argv[k] === word)) return false;
  return argv.slice(prefix.length).every((arg) => PACKAGE.test(arg));
}

/**
 * The words that "don't ask again" would remember for a blocked command: a package manager named bare, its
 * subcommand, and the value-less flags right after it (`npm install -g`, `pip install --user`, `brew install`).
 * Undefined, so the dialog offers no "don't ask again", for anything else: a program named by a path, an interpreter
 * or launcher, a subcommand that runs the project's code (`npm run`), arguments that aren't plain package names
 * (`./dir`, a URL, `--prefix /`), or a line the prefix wouldn't later match (matchesRerunPrefix).
 */
export function rerunPrefix(command: string): string[] | undefined {
  const argv = mainCommand(command);
  if (!argv || !REMEMBERABLE.has(argv[0]) || commandRunsCode(command)) return;
  if (!argv[1] || !/^[a-z][\w-]*$/.test(argv[1])) return;
  const prefix = argv.slice(0, 2);
  for (let i = 2; argv[i]?.startsWith('-'); i++) {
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
 * the line could run (nested ones included, outermost form of each) is the prefix followed by package names or only
 * reads, at least one is the prefix, and the line is one quail can read in full: not opaque (no expansions, groups,
 * control flow, comments, globs, here-docs or file redirections). Input may only flow from the prefixed command into
 * readers (`npm install -g x | tail -8`): an opaque line is the only other way to feed input, so the prefixed command
 * must come first and everything after it only read. A program named by a path never matches, since the model could
 * have written that file. Fails closed: `npm install -g x; curl … | sh`, `./npm install -g x` and
 * `npm install -g ./dir` don't match `npm install -g`.
 */
export function matchesRerunPrefix(command: string, prefix: string[]): boolean {
  const line = withoutStderrToStdout(command);
  if (line.opaque || !line.commands.length) return false;
  if (line.commands.some((c) => c.unresolved || !c.argv.length || c.argv[0].includes('/'))) return false;
  const outermost = new Map<number, string[]>();
  for (const c of line.commands) if (!outermost.has(c.invocation)) outermost.set(c.invocation, c.argv);
  const [first, ...rest] = [...outermost.values()];
  const prefixed = (argv: string[]) => startsWithPrefix(argv, prefix);
  if (line.feedsInput) return prefixed(first) && rest.every(isReadOnlyCommand);
  return [first, ...rest].some(prefixed) && [first, ...rest].every((argv) => prefixed(argv) || isReadOnlyCommand(argv));
}

/** What the rerun dialog says: where the command tried to write, or that it was cut off from the network. */
export function rerunQuestion(block: { path?: string; offline?: boolean }): string {
  const what = block.offline
    ? 'it was cut off from the network'
    : `it tried to write outside the project${block.path ? ` (${block.path})` : ''}`;
  return `This command was blocked by the sandbox: ${what}. Run it again without the sandbox?`;
}

/** The first line of the one tool result the model gets after the rerun. */
export const RERUN_NOTE = "[ran outside the sandbox with the user's approval]";

/** What the model is told after the user said no to the rerun (after the sandbox hint). */
export const RERUN_DECLINED =
  "\n[the user declined running it outside the sandbox. Don't retry it; find another way or ask the user.]";
