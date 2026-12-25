import { parse } from 'smol-toml';
import { type ConfigIssue, nearest } from './check';
import { tomlKey } from './edit';
import { isPastedVariable } from './envvars';
import { type KnownTools, knownTools, unknownTools } from './namedtools';

/*
 * Mistakes in [permissions] that are valid TOML and would drop a rule without a word: a deny rule that isn't there
 * lets a command run unasked in auto mode. config.toml and a project's settings.toml are both checked here. Nothing
 * here loosens a file: text is taken as a rule only for deny and ask, and every other mistake is only reported.
 */

type Table = Record<string, unknown>;
/** Where a setting is in a parsed file: the names of its tables, and the place in a list, from 0. */
export type SettingPath = readonly (string | number)[];

/** A mistake, before its line has been looked up. `message` gets where it is, ` (line 3)`, or '' when that isn't known. */
interface Mistake {
  at: SettingPath;
  /** The setting as the issue names it. */
  name: string;
  /** Which rules of the list it is about, from 1. */
  rules?: number[];
  message: (where: string) => string;
}

const LISTS = ['allow', 'deny', 'ask'];
/** What [permissions] may hold. */
const PERMISSION_KEYS = [...LISTS, 'askNetworkAfterSecrets'];

/** The most mistakes one file is told about at once; the others come up when these are fixed. */
export const MAX_REPORTED = 10;
/** The most lines tried for one setting (lineFinder). Each try parses the file up to that line. */
const MAX_TRIED = 20;
/**
 * The most characters parsed to find the lines of all mistakes in one file, some 100 ms. A file of a few KB never gets
 * there; one of 250 KB in a cloned repo could keep quail busy for seconds at each open and each message.
 */
const MAX_PARSED = 2_000_000;

/** A rule's tool and pattern (`tool` or `tool(pattern)`), or undefined for text that is no rule and matches nothing. */
export function parseRule(rule: string): { tool: string; pattern?: string } | undefined {
  const m = rule.trim().match(/^([\w*-]+)(?:\((.*)\))?$/s);
  return m ? { tool: m[1], pattern: m[2]?.trim() } : undefined;
}

/** Whether a rule's pattern leaves no call of its tool out, so there is nothing to match: `tool`, `tool()`, `tool(*)`. */
export const coversEveryCall = (pattern: string | undefined): boolean =>
  !pattern || pattern === '*' || pattern === '**';

/**
 * The rules in `rules`, by their place from 1, whose pattern is on a tool that has nothing to match it with. One for a
 * tool of a server that is gone is left to unknownTools: the tool's name alone wouldn't help it.
 */
function uselessPatterns(rules: unknown[], tools: KnownTools): number[] {
  return rules.flatMap((rule, i) => {
    const parsed = typeof rule === 'string' ? parseRule(rule) : undefined;
    if (!parsed || coversEveryCall(parsed.pattern) || tools.takesPattern(parsed.tool)) return [];
    return tools.has(parsed.tool) ? [i + 1] : [];
  });
}

/** What is wrong with such a rule. It says what a rule without the pattern does, as that covers more. */
const uselessPattern = (one: boolean) =>
  one
    ? {
        problem: 'has a pattern on a tool with nothing to match it with',
        advice: "Write the tool's name alone: that covers every call of it.",
      }
    : {
        problem: 'has patterns on tools with nothing to match them with',
        advice: "Write each tool's name alone: that covers every call of it.",
      };

/**
 * `run_command(a), read_file(b)` in one text: it reads as one rule with an odd pattern, which matches nothing. Only a
 * tool named after the first rule's own bracket has closed counts: `run_command(python -c 'f(1), my_func(2)')` is one.
 */
function holdsSeveral(rule: string): boolean {
  let open = 0;
  for (const [found] of rule.matchAll(/\)[\s,;]+[a-z]+(?:_[a-z]+)+\(|[()]/g)) {
    if (found.startsWith(')')) open--;
    if (found.length > 1 && open <= 0) return true;
    if (found.endsWith('(')) open++;
  }
  return false;
}

/**
 * What is wrong with the rules given with `flag`, in sentences that say what to write; undefined when each can apply.
 * They don't show the rule. An empty one counts, as an unset variable in a script gives: `--deny "$RULE"`. `config` has
 * the MCP servers whose tools a rule can name.
 */
export function flagProblem(
  flag: '--allow' | '--deny',
  rules: string[] = [],
  config?: { mcp?: unknown },
): string | undefined {
  const said = (wrong: number[], problem: (one: boolean) => string, advice: string) => {
    if (!wrong.length) return [];
    const one = wrong.length === 1;
    const which = rules.length > 1 ? ` (${whichRules(wrong)})` : '';
    const off = flag === '--deny' ? 'quail did not start' : one ? "it doesn't apply" : "they don't apply";
    return [`${flag} ${problem(one)}${which}, so ${off}. ${advice}`];
  };
  const unusable = rules.flatMap((rule, i) => (!parseRule(rule) || holdsSeveral(rule) ? [i + 1] : []));
  const example = `${flag} "run_command(${flag === '--deny' ? 'rm *' : 'npm test*'})"`;
  const tools = knownTools(config);
  const unknown = unknownTools(rules.map(toolOf), tools);
  const useless = uselessPatterns(rules, tools);
  const problems = [
    ...said(
      unusable,
      (one) => `has ${one ? 'a rule' : 'rules'} quail can't use`,
      `Write each rule as "tool" or "tool(pattern)", in a flag of its own: ${example}.`,
    ),
    ...said(unknown.numbers, (one) => `names ${one ? 'a tool' : 'tools'} quail doesn't have`, unknown.advice),
    ...said(useless, (one) => uselessPattern(one).problem, uselessPattern(useless.length === 1).advice),
  ];
  return problems.join(' ') || undefined;
}

/**
 * Says that --deny wins when a rule is in --allow too; undefined when none is. Only the same rule counts: `git push*`
 * denied within an allowed `git *` is how the two flags go together. Like flagProblem, it doesn't show the rule.
 */
export function deniedAnyway(allow: string[] = [], deny: string[] = []): string | undefined {
  const same = (rule: string) => JSON.stringify(parseRule(rule));
  const denied = new Set(deny.map(same));
  const both = allow.flatMap((rule, i) => (parseRule(rule) && denied.has(same(rule)) ? [i + 1] : []));
  if (!both.length) return undefined;
  const which = allow.length > 1 ? ` (${whichRules(both)})` : '';
  return `The same ${both.length > 1 ? 'rules are' : 'rule is'} in --allow${which} and --deny, so quail goes by --deny.`;
}

/** The tool a rule names, or undefined for what is no rule. */
const toolOf = (rule: unknown) => (typeof rule === 'string' ? parseRule(rule)?.tool : undefined);

/** Whether a value can only be meant as rules: a list, or text with a pattern in brackets. */
const holdsRules = (value: unknown) => Array.isArray(value) || (typeof value === 'string' && /^[\w*-]+\(/.test(value));

/**
 * Checks the permission rules in `raw`, a settings file parsed from `text`, and puts them in order in place: one text
 * for deny or ask becomes a list of one, and what can't apply is taken out. Returns an issue for each mistake, which
 * says which setting and line, that the rule doesn't apply and what to write, and never shows a value. `lineOf` is
 * for a caller that has more to look up in the same file (see MAX_PARSED). `tools` are those of the config the rules are
 * for, which a project's file doesn't have.
 */
export function checkRules(
  raw: Table,
  text: string,
  lineOf = lineFinder(text),
  tools: KnownTools = knownTools(raw),
): ConfigIssue[] {
  const mistakes = [...misnamedTables(raw), ...misplacedLists(raw), ...permissionMistakes(raw, tools)];
  return mistakes.slice(0, MAX_REPORTED).map(({ at, name, rules, message }) => {
    const line = lineOf(at);
    const where = [line && `line ${line}`, rules && whichRules(rules)].filter(Boolean).join('; ');
    return { path: name, message: message(where && ` (${where})`), rule: true };
  });
}

/**
 * A name from a settings file as an issue shows it: `denny`, or `permissions.denny` in a `table`. Only for a name that is
 * nearly one quail knows (`nearest`): a cloned repo's file could put any words, at any length, into quail's own notice
 * with another. Even then a letter may not show, or turn the text around, so such a name is left out.
 */
export function shownName(name: string, table?: string): string {
  if (!/^[ -~]*$/.test(name)) return table ? `an odd name in ${table}` : 'a table with an odd name';
  return table ? `${table}.${tomlKey(name)}` : tomlKey(name);
}

/** `[permission]`, `[PERMISSIONS]`: a table nothing reads. */
function misnamedTables(raw: Table): Mistake[] {
  const names = Object.keys(raw).filter((name) => name !== 'permissions' && nearest(name, ['permissions']));
  return names.map((name) => {
    delete raw[name];
    return notASetting([name], shownName(name), 'Did you mean [permissions]?');
  });
}

/** A rule list at the top of the file or in another table, usually because it was written under the wrong header. */
function misplacedLists(raw: Table): Mistake[] {
  const inside = Object.entries(raw).flatMap(([name, value]) => {
    if (name === 'permissions') return [];
    if (Array.isArray(value)) return value.flatMap((v, i) => (isTable(v) ? listsIn(v, [name, i]) : []));
    return isTable(value) ? listsIn(value, [name]) : [];
  });
  return [...listsIn(raw, []), ...inside];
}

/** The rule lists in `table`, a table at `at` that takes none. They are taken out of it. */
function listsIn(table: Table, at: SettingPath): Mistake[] {
  // [models] ask and [think] ask are settings of their own, so elsewhere only what can't be anything else counts.
  const anyValue = at.length === 0 || at[0] === 'checks' || at[0] === 'hooks';
  // Not by toLowerCase, which makes a letter that isn't ASCII (the Kelvin sign) a k.
  const names = Object.keys(table).filter((n) => /^(allow|deny|ask)$/i.test(n) && (anyValue || holdsRules(table[n])));
  return names.map((name) => {
    delete table[name];
    const list = name.toLowerCase();
    const advice = `Move it there${list === name ? '' : ` as ${list}`}.`;
    return {
      at: [...at, name],
      name,
      message: (where) => `is not under [permissions]${where}, so its rules don't apply. ${advice}`,
    };
  });
}

/** What is wrong inside [permissions] itself. */
function permissionMistakes(raw: Table, tools: KnownTools): Mistake[] {
  const { permissions } = raw;
  if (permissions === undefined) return [];
  if (isTable(permissions))
    return Object.keys(permissions).flatMap((name) => {
      if (LISTS.includes(name)) return listMistakes(permissions, name, tools);
      return PERMISSION_KEYS.includes(name) ? [] : unknownPermission(permissions, name);
    });
  delete raw.permissions;
  const advice = 'Write [permissions] on a line of its own, with the rules under it.';
  const message = (where: string) => `should be a table${where}, so its rules don't apply. ${advice}`;
  return [{ at: ['permissions'], name: 'permissions', message }];
}

/** `DENY`, `asks`, or a list by another name. A pasted variable and other unknown settings are not about rules. */
function unknownPermission(permissions: Table, name: string): Mistake[] {
  const at = ['permissions', name];
  const value = permissions[name];
  const near = nearest(name, PERMISSION_KEYS);
  const sameName = near?.toLowerCase() === name.toLowerCase();
  if (near && LISTS.includes(near) && (sameName || !isPastedVariable(name, value))) {
    delete permissions[name];
    return [notASetting(at, shownName(name, 'permissions'), `Did you mean \`permissions.${near}\`?`)];
  }
  if (!holdsRules(value)) return [];
  delete permissions[name];
  const message = (where: string) =>
    `has a list quail doesn't know${where}, so its rules don't apply. Name it deny, ask or allow.`;
  return [{ at, name: 'permissions', message }];
}

/** What is wrong with one rule list. The rules that can apply stay in it. */
function listMistakes(permissions: Table, list: string, tools: KnownTools): Mistake[] {
  const setting = { at: ['permissions', list], name: `permissions.${list}` };
  const given = permissions[list];
  const oneText = typeof given === 'string' && list !== 'allow';
  if (!Array.isArray(given) && !oneText) {
    delete permissions[list];
    const advice = `Write it as ${list} = ["tool(pattern)"].`;
    return [{ ...setting, message: (where) => `should be a list${where}, so it doesn't apply. ${advice}` }];
  }
  const rules: unknown[] = Array.isArray(given) ? given : [given];
  permissions[list] = rules.filter(isRule);
  const numbers = (wrong: (rule: unknown) => boolean) => rules.flatMap((rule, i) => (wrong(rule) ? [i + 1] : []));
  const unusable = numbers((rule) => !isRule(rule) && !isBlank(rule));
  const several = numbers((rule) => isRule(rule) && holdsSeveral(rule));
  const unknown = unknownTools(rules.map(toolOf), tools);
  const useless = uselessPatterns(rules, tools);
  const mistakes: Mistake[] = [];
  if (unusable.length)
    mistakes.push({
      ...setting,
      rules: oneText ? undefined : unusable,
      message: (where) =>
        unusable.length === 1
          ? `has a rule quail can't use${where}, so it doesn't apply. Write it as "tool" or "tool(pattern)".`
          : `has rules quail can't use${where}, so they don't apply. Write each as "tool" or "tool(pattern)".`,
    });
  if (several.length)
    mistakes.push({
      ...setting,
      rules: oneText ? undefined : several,
      message: (where) =>
        `has several rules in one text${where}, so they don't apply. Write each in its own quotes: ${list} = ["…", "…"].`,
    });
  // Such a rule stays in the list: it does no harm, and applies should a tool by that name come after all.
  if (unknown.numbers.length)
    mistakes.push({
      ...setting,
      rules: oneText ? undefined : unknown.numbers,
      message: (where) =>
        unknown.numbers.length === 1
          ? `names a tool quail doesn't have${where}, so that rule doesn't apply. ${unknown.advice}`
          : `names tools quail doesn't have${where}, so those rules don't apply. ${unknown.advice}`,
    });
  // Never made into a rule for every call: whoever wrote the pattern didn't ask for that.
  if (useless.length) {
    const one = useless.length === 1;
    const { problem, advice } = uselessPattern(one);
    const off = one ? "that rule doesn't apply" : "those rules don't apply";
    mistakes.push({
      ...setting,
      rules: oneText ? undefined : useless,
      message: (where) => `${problem}${where}, so ${off}. ${advice}`,
    });
  }
  return mistakes;
}

const isRule = (rule: unknown): rule is string => typeof rule === 'string' && parseRule(rule) !== undefined;
const isBlank = (rule: unknown) => typeof rule === 'string' && !rule.trim();

function notASetting(at: SettingPath, name: string, advice: string): Mistake {
  return { at, name, message: (where) => `is not a setting${where}, so its rules don't apply. ${advice}` };
}

/** `rule 2`, `rules 2 and 3`, `rules 1, 2, 3, 4, 5 and 7 more`. */
function whichRules(numbers: number[]): string {
  if (numbers.length === 1) return `rule ${numbers[0]}`;
  const shown = numbers.length > 6 ? [...numbers.slice(0, 5), `${numbers.length - 5} more`] : numbers;
  return `rules ${shown.slice(0, -1).join(', ')} and ${shown.at(-1)}`;
}

const isTable = (v: unknown): v is Table => typeof v === 'object' && v !== null && !Array.isArray(v);

/**
 * Finds the lines of `text` that settings are on. What it returns gives the line, from 1, that starts the statement of
 * the setting at `path`. The parser keeps no positions, so it is asked instead: before that line the file is whole and
 * doesn't have the setting, and after it the file has it or is in the middle of it. A comment, or a line inside a longer
 * text, that has the name is told apart that way. A table in a list is looked for by the list's name. The line is
 * undefined when the file doesn't have the setting, no line fits, or finding it would take too long (MAX_TRIED for one
 * setting, MAX_PARSED for all of them).
 */
export function lineFinder(text: string): (path: SettingPath) => number | undefined {
  // Nothing is read until there is a mistake to find.
  let file: { lines: string[]; whole: Table | undefined } | undefined;
  let left = MAX_PARSED;
  const upTo = (lines: string[], count: number) => {
    // Each line keeps its end: a Windows one cut in half (\r without \n) is an error to the parser.
    const start = lines
      .slice(0, count)
      .map((line) => `${line}\n`)
      .join('');
    left -= start.length;
    return parsed(start);
  };
  return (path) => {
    file ??= { lines: text.split('\n'), whole: parsed(text) };
    const { lines, whole } = file;
    const name = String(path.findLast((key) => typeof key === 'string'));
    const tried = lines.flatMap((line, i) => (line.includes(name) ? [i] : []));
    if (tried.length > MAX_TRIED || !has(whole, path)) return undefined;
    const at = tried.findLast((i) => {
      if (left <= 0) return false;
      const before = upTo(lines, i);
      if (before === undefined || has(before, path)) return false;
      const after = upTo(lines, i + 1);
      return after === undefined || has(after, path);
    });
    return at === undefined ? undefined : at + 1;
  };
}

/** `text` parsed, or undefined when it isn't whole. */
function parsed(text: string): Table | undefined {
  try {
    return parse(text) as Table;
  } catch {
    return undefined;
  }
}

function has(value: unknown, [key, ...rest]: SettingPath): boolean {
  if (key === undefined) return true;
  return typeof value === 'object' && value !== null && Object.hasOwn(value, key) && has((value as Table)[key], rest);
}
