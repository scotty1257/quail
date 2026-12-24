import { type ConfigIssue, HOOK_KEYS, hookIssues, nearest } from './check';
import { tomlKey } from './edit';
import { checkHookMatches } from './hookmatch';
import { DEFAULTS } from './index';
import type { KnownTools } from './namedtools';
import { lineFinder, MAX_REPORTED, type SettingPath, shownName } from './rules';

/*
 * Mistakes in the [checks] and [[hooks]] of a project's settings.toml, which would leave a check or a hook out without
 * a word, and settings such a file doesn't take. validateConfig finds those of config.toml.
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

/** What a project's file is read for. Every other setting is for the owner's config.toml alone. */
const PROJECT_TABLES = ['permissions', 'checks', 'hooks'];
const OWNERS_ALONE = "works only in your own config.toml, so it doesn't apply here.";

/** The most settings of config.toml one issue names. */
const MAX_NAMED = 3;

/**
 * An issue for each mistake in the checks and hooks of `raw`, parsed from `text`, and for the settings that only
 * config.toml takes. It never shows a value, or a name that isn't nearly one quail knows (shownName). `tools` are those
 * a hook can run for, and `trusted` says whether the file may have its patterns tried (checkHookMatches). The rules are
 * to be checked first: checkRules takes the lists it reports out of `raw`.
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
    ...otherPermissions(raw.permissions),
    ...checkMistakes(raw.checks),
    ...hookMistakes(raw.hooks),
  ];
  const issues = mistakes.slice(0, MAX_REPORTED).map(({ at, name, message }) => {
    // What a hook lacks has no line of its own: then the hook's is the one to look at.
    const line = lineOf(at) ?? lineOf(at.slice(0, 2));
    if (typeof message === 'function') return { path: name, message: message(line ? ` (line ${line})` : '') };
    return { path: name, message: `${line ? `(line ${line}) ` : ''}${message}` };
  });
  const matches = tools ? checkHookMatches(raw.hooks, tools, lineOf, trusted) : [];
  return [...issues, ...matches, ...otherSettings(raw, lineOf)];
}

/** What else is in a project's [permissions]: askNetworkAfterSecrets reads as if it guarded the project, and doesn't. */
function otherPermissions(permissions: unknown): Mistake[] {
  if (!isTable(permissions)) return [];
  const others = Object.keys(permissions).filter((name) => !['allow', 'deny', 'ask'].includes(name) && !isCheck(name));
  return others.map((name) =>
    Object.hasOwn(DEFAULTS.permissions, name)
      ? { at: ['permissions', name], name: `permissions.${name}`, message: OWNERS_ALONE }
      : { at: ['permissions', name], name: 'permissions', message: unknownSetting("so it doesn't apply") },
  );
}

/** An issue for the settings of config.toml outside PROJECT_TABLES, and one for those quail doesn't know. */
function otherSettings(raw: Table, lineOf: (path: SettingPath) => number | undefined): ConfigIssue[] {
  const others = Object.keys(raw).filter(
    (name) => !PROJECT_TABLES.includes(name) && !misnamedTable(name) && !isCheck(name) && holdsAnything(raw[name]),
  );
  const owners = others.filter((name) => Object.hasOwn(DEFAULTS, name));
  const unknown = others.filter((name) => !Object.hasOwn(DEFAULTS, name));
  const issues: ConfigIssue[] = [];
  if (owners.length) {
    const named = owners.slice(0, MAX_NAMED).map((name) => {
      const line = lineOf([name]);
      return line ? `${name} (line ${line})` : name;
    });
    if (owners.length > MAX_NAMED) named.push(`${owners.length - MAX_NAMED} more`);
    const message =
      owners.length === 1
        ? `${OWNERS_ALONE} Move it there.`
        : "work only in your own config.toml, so they don't apply here. Move them there.";
    issues.push({
      path: named.length > 1 ? `${named.slice(0, -1).join(', ')} and ${named.at(-1)}` : named[0],
      message,
    });
  }
  if (unknown.length) {
    const one = unknown.length === 1;
    const line = lineOf([unknown[0]]);
    const where = line ? ` (${one ? '' : 'the first on '}line ${line})` : '';
    issues.push({
      path: `${one ? 'a setting' : `${unknown.length} settings`} quail doesn't know${where}`,
      message: `${one ? 'does' : 'do'} nothing. A project's file takes only [permissions], [checks] and [[hooks]].`,
    });
  }
  return issues;
}

/** Whether a setting has something in it: checkRules leaves a table empty when it reported what was there. */
const holdsAnything = (value: unknown): boolean =>
  Array.isArray(value) ? value.some(holdsAnything) : !isTable(value) || Object.keys(value).length > 0;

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

/** The table that `name` was probably meant to be. Another section of config.toml is not one of these misspelt. */
const misnamedTable = (name: string) =>
  Object.hasOwn(DEFAULTS, name) ? undefined : nearest(name, ['checks', 'hooks']);

/** `[check]`, `[[hook]]`: a table nothing reads. */
function misnamedTables(raw: Table): Mistake[] {
  return Object.keys(raw).flatMap((name) => {
    const near = misnamedTable(name);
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
  if (!Object.hasOwn(PROJECT_CHECKS, name)) return OWNERS_ALONE;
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
