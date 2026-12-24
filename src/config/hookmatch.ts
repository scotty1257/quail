import { alternatives, matchesFrom } from '../util/openregex';
import { type ConfigIssue, hookIssues } from './check';
import { type KnownTools, meantTools, OWN_NAMES } from './namedtools';
import { MAX_REPORTED, type SettingPath } from './rules';

/**
 * An issue for each hook whose `match` leaves out a tool it names, or fits none, MAX_REPORTED at most. `lineOf` finds the
 * line of a setting (lineFinder). A `match` that is more than names is a regular expression, and can only be tried:
 * `trusted` says whether to, as one in a cloned repo's file could take minutes.
 */
export function checkHookMatches(
  hooks: unknown,
  tools: KnownTools,
  lineOf: (path: SettingPath) => number | undefined,
  trusted: boolean,
): ConfigIssue[] {
  if (!Array.isArray(hooks)) return [];
  const wrong = hooks.flatMap((hook, i) => {
    const problem = isForTools(hook, i) ? matchProblem(hook.match, tools, trusted) : undefined;
    return problem ? [{ i, problem }] : [];
  });
  // Cut before the lines are looked up, which is the slow part.
  return wrong.slice(0, MAX_REPORTED).map(({ i, problem }) => {
    const line = lineOf(['hooks', i, 'match']);
    return { path: `hooks[${i}].match`, message: `${line ? `(line ${line}) ` : ''}${problem}` };
  });
}

/** Whether a hook runs for tools and has a `match`, with no mistake in either that hookIssues reports. */
function isForTools(hook: unknown, i: number): hook is { match: string } {
  const at = `hooks[${i}]`;
  if (hookIssues(hook, i).some(({ path }) => [at, `${at}.event`, `${at}.match`].includes(path))) return false;
  const { event, match } = hook as { event: string; match?: string };
  return !!match && (event === 'PreToolUse' || event === 'PostToolUse');
}

/** What is wrong with a hook's `match`, a valid regular expression, or undefined when it can fit a tool. */
function matchProblem(match: string, tools: KnownTools, trusted: boolean): string | undefined {
  // Only the | means something here: "edit_file,write_file" is one long name, which no tool has.
  const names = /^[\w\- |,;/]+$/.test(match) ? match.split('|').filter((name) => name) : [];
  if (names.length) return namesProblem(names, tools);
  if (!trusted) return undefined;
  const parts = alternatives(match);
  const useless = parts.filter((part) => !canFit(part, tools));
  if (!useless.length) return undefined;
  const one = useless.length === 1;
  const problem =
    useless.length === parts.length
      ? 'matches no tool quail has, so the hook never runs'
      : `has ${one ? 'a part that matches' : 'parts that match'} no tool quail has, so the hook doesn't run for ${one ? 'it' : 'them'}`;
  return `${problem}. ${howToWrite(useless)}`;
}

/**
 * Whether one alternative of a `match` can fit a tool: one of quail's, or one of an MCP server, of which only the start
 * of the name is known while it doesn't run.
 */
function canFit(part: string, tools: KnownTools): boolean {
  const whole = new RegExp(`^(?:${part})$`);
  return OWN_NAMES.some((name) => whole.test(name)) || tools.serverPrefixes().some((start) => matchesFrom(part, start));
}

/** What to write for names or patterns that fit no tool. `mcp__github__delete` is how Claude Code names a server's tool. */
const howToWrite = (wrong: string[]) =>
  wrong.some((part) => part.includes('mcp_'))
    ? 'A tool of an MCP server is called <server>_<tool>: "github_.*" is every tool of a server called github.'
    : 'Write the tools\' exact names, such as "edit_file|write_file".';

/** What is wrong with a `match` that is only names, `edit_file|write_file`. */
function namesProblem(names: string[], tools: KnownTools): string | undefined {
  const wrong = names.filter((name) => !tools.has(name));
  if (!wrong.length) return undefined;
  const forNone = wrong.length === names.length;
  const off = forNone ? 'the hook never runs' : `the hook doesn't run for ${wrong.length === 1 ? 'it' : 'them'}`;
  return `names ${wrong.length === 1 ? 'a tool' : 'tools'} quail doesn't have, so ${off}. ${namesAdvice(wrong, tools)}`;
}

function namesAdvice(wrong: string[], tools: KnownTools): string {
  const trimmed = wrong.map((name) => name.trim());
  if (trimmed.every((name) => tools.has(name))) return 'Take out the spaces: they count as part of a name.';
  const meant = meantTools(trimmed);
  return meant.length ? `Did you mean "${meant.join('|')}"?` : howToWrite(trimmed);
}
