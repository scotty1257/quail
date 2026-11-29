import { isReadOnlyCommand } from '../tools/shell';
import { parseShellLine } from '../tools/shellwords';

/**
 * Running a command again outside the sandbox after the sandbox blocked it, as Claude Code does: quail, not the model,
 * asks the user, and "don't ask again" remembers a command prefix for the session. Pure, so tests call it directly;
 * the dialog and the rerun live in Session.
 */

const programName = (path: string) => path.split('/').pop() ?? path;

/** The first command on the line that does more than read: `npm install -g x` in `npm install -g x 2>&1 | tail -8`. */
function mainCommand(command: string): string[] | undefined {
  return parseShellLine(command).statements.find((s) => s.argv.length && !isReadOnlyCommand(s.argv))?.argv;
}

/**
 * The words that "don't ask again" remembers for a blocked command: its program, its subcommand when the next word is
 * a plain word, and the options right after that (`npm install -g`, `pip install --user`, `brew install`, `mkdir`).
 * Undefined when the line has no such command.
 */
export function rerunPrefix(command: string): string[] | undefined {
  const argv = mainCommand(command);
  if (!argv) return;
  const prefix = [programName(argv[0])];
  let i = 1;
  if (argv[i] && /^[a-z][\w-]*$/i.test(argv[i])) prefix.push(argv[i++]);
  while (argv[i]?.startsWith('-') && argv[i] !== '--' && !argv[i].includes('=')) prefix.push(argv[i++]);
  return prefix;
}

/** A redirection that writes no file: `2>&1`, `>&2`, `> /dev/null`. */
const writesNoFile = (r: { operator: string; target: string; unresolved: boolean }) =>
  !r.unresolved && (r.target === '/dev/null' || (r.operator.includes('&') && /^(?:\d+|-)$/.test(r.target)));

/**
 * Whether a command may run outside the sandbox because the user said "don't ask again" for `prefix`: every command
 * the line could run (nested ones included, outermost form of each) starts with the prefix or only reads, at least one
 * starts with it, nothing on the line is an expansion quail can't resolve, and no redirection writes a file. Fails
 * closed: `npm install -g x; curl … | sh` or `npm install -g $(…)` doesn't match `npm install -g`.
 */
export function matchesRerunPrefix(command: string, prefix: string[]): boolean {
  const line = parseShellLine(command);
  if (!line.commands.length || line.commands.some((c) => c.unresolved)) return false;
  if (!line.redirects.every(writesNoFile)) return false;
  const outermost = new Map<number, string[]>();
  for (const c of line.commands) if (!outermost.has(c.invocation)) outermost.set(c.invocation, c.argv);
  const starts = (argv: string[]) =>
    argv.length >= prefix.length &&
    programName(argv[0]) === prefix[0] &&
    prefix.slice(1).every((word, k) => argv[k + 1] === word);
  const forms = [...outermost.values()];
  return forms.some(starts) && forms.every((argv) => starts(argv) || isReadOnlyCommand(argv));
}

/** What the rerun dialog says, naming the path the command tried to write when its output did. */
export function rerunQuestion(path: string | undefined): string {
  const where = path ? ` (${path})` : '';
  return `This command was blocked by the sandbox: it tried to write outside the project${where}. Run it again without the sandbox?`;
}

/** The first line of the one tool result the model gets after the rerun. */
export const RERUN_NOTE = "[ran outside the sandbox with the user's approval]";

/** What the model is told after the user said no to the rerun (after the sandbox hint). */
export const RERUN_DECLINED =
  "\n[the user declined running it outside the sandbox. Don't retry it; find another way or ask the user.]";
