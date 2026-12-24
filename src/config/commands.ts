import { type ConfigIssue, HOOK_KEYS, hookIssues, nearest } from './check';
import { tomlKey } from './edit';
import { checkHookMatches } from './hookmatch';
import { DEFAULTS } from './index';
import type { KnownTools } from './namedtools';
import { lineFinder, MAX_REPORTED, type SettingPath, shownName } from './rules';

/*
 * Mistakes in the [checks] and [[hooks]] of a project's settings.toml, which would leave a check or a hook out without
 * a word. validateConfig finds those of config.toml; a project's file takes fewer checks.
 */

type Table = Record<string, unknown>;

/**
 * A mistake, before its line has been looked up. `name` is the setting as the issue names it. A message as a function
 * gets where it is, ` (line 3)`, or '' when that isn't known; the line stands before any other.
 */
interface Mistake {
  at: SettingPath;
  name: string;
  message: string | ((where: string) => string);
}

/** The checks a project may set, with how each is written. The others of config.toml are for the owner alone. */
const PROJECT_CHECKS: Record<string, string> = {
  afterEdit: 'afterEdit = "command"',
  verify: 'verify = "command"',
  maxRounds: 'maxRounds = 3',
};

/**
 * An issue for each mistake in the checks and hooks of `raw`, parsed from `text`. It never shows a value, or a name that
 * isn't nearly one quail knows (shownName). `tools` are those a hook can run for, and `trusted` says whether the file
 * may have its patterns tried (checkHookMatches).
 */
export function checkCommands(
  raw: Table,
  text: string,
  lineOf = lineFinder(text),
  { tools, trusted = false }: { tools?: KnownTools; trusted?: boolean } = {},
): ConfigIssue[] {
  const mistakes = [
    ...misnamedTables(raw),
    ...misplacedChecks(raw),
    ...checkMistakes(raw.checks),
    ...hookMistakes(raw.hooks),
  ];
  const issues = mistakes.slice(0, MAX_REPORTED).map(({ at, name, message }) => {
    // What a hook lacks has no line of its own: then the hook's is the one to look at.
    const line = lineOf(at) ?? lineOf(at.slice(0, 2));
    if (typeof message === 'function') return { path: name, message: message(line ? ` (line ${line})` : '') };
    return { path: name, message: `${line ? `(line ${line}) ` : ''}${message}` };
  });
  return tools ? [...issues, ...checkHookMatches(raw.hooks, tools, lineOf, trusted)] : issues;
}

/** Whether an issue of config.toml's is about a hook or a check, also one under a wrong name or in the wrong place. */
export function isAboutCommands({ path }: ConfigIssue): boolean {
  const [top, ...rest] = path.split(/[.[]/);
  const table = Object.hasOwn(DEFAULTS, top) ? top : nearest(top, Object.keys(DEFAULTS));
  return table === 'checks' || table === 'hooks' || isCheck(rest.at(-1) ?? top);
}

const isCheck = (name: string) => nearest(name, Object.keys(PROJECT_CHECKS)) !== undefined;

/** A check above [checks], or under [permissions], where nothing reads it. */
function misplacedChecks(raw: Table): Mistake[] {
  const { permissions } = raw;
  return [...checksIn(raw, []), ...(isTable(permissions) ? checksIn(permissions, ['permissions']) : [])];
}

/** The checks in `table`, a table at `at` that takes none. */
function checksIn(table: Table, at: SettingPath): Mistake[] {
  return Object.keys(table).flatMap((name) => {
    const near = nearest(name, Object.keys(PROJECT_CHECKS));
    if (!near) return [];
    const off = near === 'maxRounds' ? "doesn't apply" : "doesn't run";
    const advice = `Move it there${near === name ? '' : ` as ${near}`}.`;
    // As in shownName: only a name whose letters all show.
    const shown = /^[ -~]*$/.test(name) ? tomlKey(name) : 'a check with an odd name';
    return [
      { at: [...at, name], name: shown, message: (where) => `is not under [checks]${where}, so it ${off}. ${advice}` },
    ];
  });
}

/** `[check]`, `[[hook]]`: a table nothing reads. Another section of config.toml is not one of these misspelt. */
function misnamedTables(raw: Table): Mistake[] {
  return Object.keys(raw).flatMap((name) => {
    const near = Object.hasOwn(DEFAULTS, name) ? undefined : nearest(name, ['checks', 'hooks']);
    if (!near) return [];
    const header = near === 'hooks' ? '[[hooks]]' : '[checks]';
    const message = `is not a setting, so nothing in it runs. Did you mean ${header}?`;
    return [{ at: [name], name: shownName(name), message }];
  });
}

function checkMistakes(checks: unknown): Mistake[] {
  if (checks === undefined) return [];
  if (!isTable(checks)) {
    const advice = 'Write [checks] on a line of its own, with the checks under it.';
    return [{ at: ['checks'], name: 'checks', message: `should be a table, so none of its checks run. ${advice}` }];
  }
  return Object.entries(checks).flatMap(([name, value]): Mistake[] => {
    const at = ['checks', name];
    const near = nearest(name, Object.keys(PROJECT_CHECKS));
    if (!near && !Object.hasOwn(DEFAULTS.checks, name))
      return [{ at, name: 'checks', message: unknownSetting("so it doesn't apply") }];
    const message = checkMistake(name, value, near);
    return message ? [{ at, name: shownName(name, 'checks'), message }] : [];
  });
}

/** For a setting whose name isn't repeated (see shownName). */
const unknownSetting = (off: string) => (where: string) => `has a setting quail doesn't know${where}, ${off}.`;

/**
 * What is wrong with one entry of a project's [checks], or undefined when it applies. Its name is one quail knows, or
 * nearly `near`.
 */
function checkMistake(name: string, value: unknown, near?: string): string | undefined {
  const defaults: Table = { ...DEFAULTS.checks };
  if (!Object.hasOwn(defaults, name)) return `is not a setting, so it doesn't apply. Did you mean \`checks.${near}\`?`;
  if (!Object.hasOwn(PROJECT_CHECKS, name)) return "works only in your own config.toml, so it doesn't apply here.";
  if (typeof value === typeof defaults[name]) return undefined;
  const type = typeof defaults[name] === 'number' ? 'a number' : 'text';
  return `should be ${type}, so it doesn't apply. Write it as ${PROJECT_CHECKS[name]}.`;
}

function hookMistakes(hooks: unknown): Mistake[] {
  if (hooks === undefined) return [];
  if (!Array.isArray(hooks)) {
    const advice = 'Write [[hooks]] on a line of its own above each hook.';
    return [{ at: ['hooks'], name: 'hooks', message: `should be a list of tables, so no hook in it runs. ${advice}` }];
  }
  return hooks.flatMap((hook, i) => {
    const table = `hooks[${i}]`;
    return hookIssues(hook, i).map(({ path, message }) => {
      const key = path.slice(table.length + 1);
      if (key && !nearest(key, HOOK_KEYS))
        return { at: ['hooks', i, key], name: table, message: unknownSetting('so that setting does nothing') };
      // Without a command or an event that happens, a hook never runs. Any other mistake leaves it running.
      const off = !key || key === 'event' ? "; this hook doesn't run" : '';
      return {
        at: key ? ['hooks', i, key] : ['hooks', i],
        name: key ? shownName(key, table) : table,
        message: `${message}${off}${/[.?]$/.test(message) ? '' : '.'}`,
      };
    });
  });
}

const isTable = (v: unknown): v is Table => typeof v === 'object' && v !== null && !Array.isArray(v);
