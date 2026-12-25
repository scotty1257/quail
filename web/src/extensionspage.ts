import type {
  ExtensionPluginRow,
  ExtensionServerRow,
  ExtensionSkillRow,
  ExtensionsList,
  McpServerDefinition,
  McpServerStatus,
} from '../../src/engine/protocol/results';
import { folded } from '../../src/store/match';
import { nameInOneLine } from '../../src/util/text';

/*
 * The Extensions page's logic, pure so a test can call it: how the skills group, what each server's status line
 * says, the ids the on/off switches send, the search, and the skill and server forms' checks and params. The checks
 * mirror the engine's (src/extensions/skillfile.ts skillDraftProblem, src/config/mcpedit.ts mcpServerProblem) so a
 * bad entry is caught before the save; the engine checks again and its sentence shows when it refuses.
 */

/** The banner shown after any change: a running conversation keeps its tools and skills (the cache rule). */
export const CHANGES_APPLY_TEXT = 'Changes apply to your next conversation.';

/** The line a read-only client (a browser on quail web) shows instead of the switches and buttons. */
export const EDIT_IN_APP_TEXT = 'Editing happens in the Quail desktop app.';

/** The MCP section's line on an engine that runs no MCP servers (quail web's cloud engine). */
export const MCP_IN_APP_TEXT = 'MCP servers run in the desktop app.';

/** The Plugins section's first line: why a plugin starts off. */
export const PLUGINS_OFF_TEXT =
  'Claude Code plugins installed on this Mac are off until you turn them on. A plugin can bring skills, commands, agents and MCP servers that run programs, so turn on only the ones you trust.';

/** What each section says when it has nothing to list. */
export function emptyText(section: 'skills' | 'servers' | 'plugins', canEdit: boolean): string {
  if (section === 'skills') {
    return canEdit
      ? 'No skills yet. Add one here, or put a folder with a SKILL.md in ~/.config/quail/skills.'
      : 'No skills yet. Add them in the Quail desktop app.';
  }
  if (section === 'servers') {
    return canEdit ? 'No MCP servers yet. Add one to give Quail more tools.' : 'No MCP servers are set up.';
  }
  return 'No Claude Code plugins are installed. Install one with Claude Code, then turn it on here.';
}

/** What the page says when a search matches nothing. */
export const NO_MATCH_TEXT = 'Nothing matches that search.';

/** A group of skills under the folder they come from, with the heading the page shows for it. */
export interface SkillGroup {
  origin: string;
  label: string;
  skills: ExtensionSkillRow[];
}

/** The fixed skill folders, in the order the loader reads them (and a name clash is settled). */
const ORIGIN_LABELS: Record<string, string> = {
  user: 'Your skills (~/.config/quail/skills)',
  claude: '~/.claude/skills',
  agents: '~/.agents/skills',
  project: 'This project',
};

/** The heading for a skill's origin: its folder, or the plugin that brings it, named as the plugin names itself. */
export function originLabel(origin: string, plugins: ExtensionPluginRow[] = []): string {
  if (ORIGIN_LABELS[origin]) return ORIGIN_LABELS[origin];
  if (origin.startsWith('plugin:')) {
    const id = origin.slice('plugin:'.length);
    return `Plugin ${plugins.find((p) => p.id === id)?.name ?? id}`;
  }
  return origin;
}

/** Where an origin sorts: user, claude, agents, then plugins by id, then the project, as the loader reads them. */
function originRank(origin: string): [number, string] {
  const fixed = ['user', 'claude', 'agents'].indexOf(origin);
  if (fixed >= 0) return [fixed, ''];
  if (origin.startsWith('plugin:')) return [3, origin];
  return origin === 'project' ? [5, ''] : [4, origin];
}

/** The skills grouped by origin, in loader order; each group keeps the order the engine sent (by name). */
export function skillGroups(skills: ExtensionSkillRow[], plugins: ExtensionPluginRow[] = []): SkillGroup[] {
  const byOrigin = new Map<string, ExtensionSkillRow[]>();
  for (const s of skills) byOrigin.set(s.origin, [...(byOrigin.get(s.origin) ?? []), s]);
  return [...byOrigin.keys()]
    .sort((a, b) => {
      const [ra, ka] = originRank(a);
      const [rb, kb] = originRank(b);
      return ra - rb || (ka < kb ? -1 : ka > kb ? 1 : 0);
    })
    .map((origin) => ({ origin, label: originLabel(origin, plugins), skills: byOrigin.get(origin) ?? [] }));
}

/** `3 tools`, `1 tool`. */
const count = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/**
 * A server row's status: Off when it is switched off, else how it runs here ("Running · 3 tools", "Starting",
 * "Failed: <why>"), or Not started when this engine has not started it (or runs no servers).
 */
export function serverStatusLine(s: Pick<ExtensionServerRow, 'enabled' | 'state' | 'error' | 'tools'>): string {
  if (!s.enabled) return 'Off';
  switch (s.state) {
    case 'running':
      return `Running · ${count(s.tools ?? 0, 'tool')}`;
    case 'starting':
      return 'Starting';
    case 'failed':
      return s.error ? `Failed: ${s.error}` : 'Failed';
    case 'stopped':
      return 'Stopped';
    default:
      return 'Not started';
  }
}

/**
 * What the MCP section says after a config.toml server is saved or removed: where the change went, and, where the
 * engine runs servers, that Restart servers is what brings the running ones in line.
 */
export function serverChangeText(change: 'saved' | 'removed', canRestart: boolean): string {
  if (change === 'saved')
    return canRestart
      ? 'Saved to config.toml. Restart servers to start it with these settings.'
      : 'Saved to config.toml.';
  return canRestart ? 'Removed from config.toml. Restart servers to stop it.' : 'Removed from config.toml.';
}

/** One server after Restart servers: its name and how it runs now. */
export function restartLine(s: McpServerStatus): string {
  return `${nameInOneLine(s.name)}: ${serverStatusLine({ enabled: true, state: s.state, error: s.error, tools: s.tools })}`;
}

/** What a plugin brings: "2 skills · 1 command · 1 MCP server", or that it brings nothing quail loads. */
export function pluginCountsLine(counts: ExtensionPluginRow['counts']): string {
  const parts = [
    counts.skills && count(counts.skills, 'skill'),
    counts.commands && count(counts.commands, 'command'),
    counts.agents && count(counts.agents, 'agent'),
    counts.servers && count(counts.servers, 'MCP server'),
  ].filter(Boolean);
  return parts.length ? parts.join(' · ') : 'Nothing quail loads';
}

/** A note from the engine ("skipped: …") as the row shows it: a sentence starting with a capital. */
export function noteText(note: string): string {
  return note ? note[0].toUpperCase() + note.slice(1) : note;
}

/** What an on/off switch sends to extensions.enable, besides the new state. */
export interface EnableTarget {
  kind: 'skill' | 'server' | 'plugin';
  id: string;
}

/** A skill's on/off id: `<origin>/<name>`, e.g. `claude/pdf` or `plugin:superpowers@market/brainstorming`. */
export const skillEnableId = (s: Pick<ExtensionSkillRow, 'origin' | 'name'>) => `${s.origin}/${s.name}`;

/** The switch target of a skill, a server (by its name) or a plugin (by its id). */
export const skillTarget = (s: ExtensionSkillRow): EnableTarget => ({ kind: 'skill', id: skillEnableId(s) });
export const serverTarget = (s: ExtensionServerRow): EnableTarget => ({ kind: 'server', id: s.name });
export const pluginTarget = (p: ExtensionPluginRow): EnableTarget => ({ kind: 'plugin', id: p.id });

/** The parts of the list a search narrows. */
export type ExtensionRows = Pick<ExtensionsList, 'skills' | 'servers' | 'plugins'>;

/** Whether the item behind a switch is on in `list`, or undefined when it is no longer there. */
export function isOnIn(list: ExtensionRows, { kind, id }: EnableTarget): boolean | undefined {
  if (kind === 'skill') return list.skills.find((s) => skillEnableId(s) === id)?.enabled;
  if (kind === 'server') return list.servers.find((s) => s.name === id)?.enabled;
  return list.plugins.find((p) => p.id === id)?.enabled;
}

/**
 * The rows whose words hold every word of `query`, case ignored: a skill's name, description and origin, a server's
 * name and summary, a plugin's name, id and description. A blank query keeps everything.
 */
export function filterExtensions(list: ExtensionRows, query: string): ExtensionRows {
  const words = folded(query).split(/\s+/).filter(Boolean);
  if (!words.length) return { skills: list.skills, servers: list.servers, plugins: list.plugins };
  const matches = (...texts: (string | undefined)[]) => {
    const hay = folded(texts.join(' '));
    return words.every((w) => hay.includes(w));
  };
  return {
    skills: list.skills.filter((s) => matches(s.name, s.description, s.origin)),
    servers: list.servers.filter((s) => matches(s.name, s.summary, s.origin)),
    plugins: list.plugins.filter((p) => matches(p.name, p.id, p.description)),
  };
}

// == The skill form ==

/** What the skill form holds. */
export interface SkillDraft {
  name: string;
  description: string;
  body: string;
}

/** A skill's name, as the loader takes one (src/custom/skills.ts NAME). */
export const SKILL_NAME = /^[a-z0-9][a-z0-9-]{0,63}$/;

/** The longest description the loader keeps (src/custom/skills.ts MAX_DESCRIPTION). */
export const MAX_SKILL_DESCRIPTION = 200;

/** What is wrong with the skill form, as the engine would say it, or undefined when it can be saved. */
export function skillDraftProblem(d: SkillDraft): string | undefined {
  if (!SKILL_NAME.test(d.name.trim()))
    return 'A skill name is 1 to 64 lowercase letters, digits and hyphens, starting with a letter or digit.';
  if (/[\r\n]/.test(d.description)) return 'The description must be one line.';
  const description = d.description.trim();
  if (!description) return 'Add a description: it tells the model when to use the skill.';
  if (description.length > MAX_SKILL_DESCRIPTION)
    return `The description is ${description.length} characters; keep it to ${MAX_SKILL_DESCRIPTION}.`;
  return undefined;
}

/** extensions.skill.save's params for the form: a new skill (`create`) or an update of the one named. */
export function skillSaveParams(
  d: SkillDraft,
  create: boolean,
): { name: string; description: string; body: string; create: boolean } {
  return { name: d.name.trim(), description: d.description.trim(), body: d.body, create };
}

/**
 * Whether the skill the engine holds, `saved`, says what the form does. The engine closes up the spaces in a
 * description and trims the instructions (src/extensions/skillfile.ts), so both are compared that way.
 */
export function holdsSkill(saved: Pick<SkillDraft, 'description' | 'body'>, d: SkillDraft): boolean {
  const asWritten = ({ description, body }: Pick<SkillDraft, 'description' | 'body'>) =>
    `${description.replace(/\s+/g, ' ').trim()}\n${body.replace(/\r\n?/g, '\n').trim()}`;
  return asWritten(saved) === asWritten(d);
}

/** What the form for a new skill says when the engine holds another one under its name. */
export const skillTakenText = (name: string) =>
  `There is already a skill named ${name}, with other content. Pick another name, or cancel and edit that one.`;

// == The MCP server form ==

/** What the server form holds; the lists and tables are text, one entry per line, as the owner types them. */
export interface ServerDraft {
  name: string;
  transport: 'stdio' | 'http';
  command: string;
  /** One argument per line. */
  args: string;
  /** KEY=value lines. */
  env: string;
  inheritEnv: boolean;
  cwd: string;
  url: string;
  /** Name=value lines. */
  headers: string;
  trust: boolean;
  /** Seconds, as typed; blank for the default. */
  startupTimeout: string;
  /**
   * Why this server can't be edited here, when its definition holds something the form can't show line by line
   * (serverDraftFrom); the form says so and refuses to save.
   */
  locked?: string;
}

/** The form for a new server: a program to run, asking before each tool. */
export function emptyServerDraft(): ServerDraft {
  return {
    name: '',
    transport: 'stdio',
    command: '',
    args: '',
    env: '',
    inheritEnv: false,
    cwd: '',
    url: '',
    headers: '',
    trust: false,
    startupTimeout: '',
  };
}

/** `KEY=value` lines for a table. */
const tableText = (t: Record<string, string> | undefined) =>
  Object.entries(t ?? {})
    .map(([k, v]) => `${k}=${v}`)
    .join('\n');

/** The sentence a server the form can't show losslessly opens with. */
export const LOCKED_SERVER_TEXT =
  "This server has an argument, name or value that this form can't show one per line. Edit it in config.toml.";

/**
 * Whether the form's text can't hold `def`'s lists and tables exactly: an argument or value with a line break in it,
 * a lone empty argument (an empty box means none), or a table name with spaces at its ends or an `=` in it (the form
 * trims names and splits at the first `=`).
 */
function needsConfigFile(def: McpServerDefinition): boolean {
  const args = def.args ?? [];
  if (args.some((a) => a.includes('\n') || a.includes('\r')) || (args.length === 1 && args[0] === '')) return true;
  const entries = [...Object.entries(def.env ?? {}), ...Object.entries(def.headers ?? {})];
  return entries.some(([k, v]) => k !== k.trim() || !k || k.includes('=') || /[\r\n]/.test(k) || /[\r\n]/.test(v));
}

/**
 * The form for a config.toml server's definition, as extensions.get returns it. Saving it unchanged writes the same
 * definition back; one the form can't show exactly is `locked`. On or off is the row's switch, and not in the form.
 */
export function serverDraftFrom(name: string, def: McpServerDefinition): ServerDraft {
  return {
    ...(needsConfigFile(def) ? { locked: LOCKED_SERVER_TEXT } : {}),
    name,
    transport: def.url !== undefined ? 'http' : 'stdio',
    command: def.command ?? '',
    args: (def.args ?? []).join('\n'),
    env: tableText(def.env),
    inheritEnv: def.inheritEnv === true,
    cwd: def.cwd ?? '',
    url: def.url ?? '',
    headers: tableText(def.headers),
    trust: def.trust === true,
    startupTimeout: def.startup_timeout === undefined ? '' : String(def.startup_timeout),
  };
}

/** The names the engine gives a config server (src/config/mcpedit.ts MCP_SERVER_NAME). */
export const SERVER_NAME = /^[A-Za-z0-9_-]{1,32}$/;

/** The longest startup timeout the engine takes, in seconds (src/mcp/transport.ts MAX_STARTUP_TIMEOUT_S). */
export const MAX_STARTUP_TIMEOUT = 600;

/** The most entries an env or headers table may hold (the protocol's limit). */
const MAX_TABLE = 64;

/** Names a parsed object can't hold safely, which the protocol refuses. */
const RESERVED = new Set(['__proto__', 'constructor', 'prototype']);

/** The lines of a box's text, exactly as typed; an empty box has none. */
const lines = (text: string) => (text === '' ? [] : text.split(/\r?\n/));

/** The lines of a table's box that hold an entry: every line but the empty ones. */
const entryLines = (text: string) => lines(text).filter((l) => l.trim() !== '');

/**
 * `KEY=value` lines as a table, or the sentence that says which line is wrong. The name is trimmed; the value is
 * everything after the first `=`, exactly as written (spaces and further `=` included), so a definition round-trips.
 * Empty lines are skipped. `what` names the field in the sentence ("env", "headers").
 */
export function parseTable(text: string, what: string): { table: Record<string, string> } | { problem: string } {
  const table: Record<string, string> = {};
  for (const [i, line] of lines(text).entries()) {
    if (line.trim() === '') continue;
    const at = line.indexOf('=');
    const key = at < 0 ? '' : line.slice(0, at).trim();
    if (!key) return { problem: `Line ${i + 1} of the ${what} needs the form NAME=value.` };
    if (RESERVED.has(key)) return { problem: `The ${what} can't use ${key} as a name.` };
    if (Object.hasOwn(table, key)) return { problem: `The ${what} list ${key} twice; keep one.` };
    table[key] = line.slice(at + 1);
  }
  if (Object.keys(table).length > MAX_TABLE) return { problem: `The ${what} can hold at most ${MAX_TABLE} entries.` };
  return { table };
}

/**
 * The startup timeout typed, as seconds, or the sentence that says what is wrong with it. Blank is the default. Any
 * number above 0 up to the most the engine takes, fractions included, as the engine's own check allows.
 */
function parseTimeout(text: string): { seconds?: number } | { problem: string } {
  if (!text.trim()) return {};
  const seconds = Number(text.trim());
  if (!Number.isFinite(seconds) || seconds <= 0 || seconds > MAX_STARTUP_TIMEOUT)
    return { problem: `The startup timeout is a number of seconds above 0, at most ${MAX_STARTUP_TIMEOUT}.` };
  return { seconds };
}

/** Whether `url` is an http(s) address. */
function isHttpUrl(url: string): boolean {
  try {
    const { protocol } = new URL(url);
    return protocol === 'http:' || protocol === 'https:';
  } catch {
    return false;
  }
}

/** extensions.mcp.save's params. */
export interface ServerSaveParams {
  name: string;
  create: boolean;
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  inheritEnv?: boolean;
  cwd?: string;
  url?: string;
  headers?: Record<string, string>;
  enabled?: boolean;
  trust: boolean;
  startup_timeout?: number;
}

/**
 * The server form as extensions.mcp.save's params, or the sentence that says what to fix. Only the chosen transport's
 * fields go: a program gets its command, arguments (one per line, exactly as written), env, inheritEnv and working
 * folder; an address its url and headers. So the definition has exactly one of command and url, as the engine requires.
 * Empty lists and tables are left out rather than written as empty. A new server is saved switched on. An edit says
 * nothing of that: the switch may have been pressed since the form opened, and the engine leaves it as it is.
 */
export function serverSaveParams(d: ServerDraft, create: boolean): ServerSaveParams | { problem: string } {
  if (d.locked) return { problem: d.locked };
  // An edit's name is the server's own and can't be changed here, so only a new one is checked.
  const name = create ? d.name.trim() : d.name;
  if (create && !SERVER_NAME.test(name)) return { problem: 'Name the server with 1 to 32 letters, digits, - or _.' };
  if (create && RESERVED.has(name)) return { problem: `${name} can't be a server name; pick another.` };
  const timeout = parseTimeout(d.startupTimeout);
  if ('problem' in timeout) return timeout;
  const common = {
    name,
    create,
    ...(create ? { enabled: true } : {}),
    trust: d.trust,
    ...(timeout.seconds === undefined ? {} : { startup_timeout: timeout.seconds }),
  };
  if (d.transport === 'http') {
    const url = d.url.trim();
    if (!url) return { problem: 'Add the url of the server.' };
    if (!isHttpUrl(url)) return { problem: 'The url must start with http:// or https://.' };
    const headers = parseTable(d.headers, 'headers');
    if ('problem' in headers) return headers;
    return { ...common, url, ...(Object.keys(headers.table).length ? { headers: headers.table } : {}) };
  }
  const command = d.command.trim();
  if (!command) return { problem: 'Add the command that starts the server.' };
  const env = parseTable(d.env, 'env');
  if ('problem' in env) return env;
  const args = lines(d.args);
  const cwd = d.cwd.trim();
  return {
    ...common,
    command,
    ...(args.length ? { args } : {}),
    ...(Object.keys(env.table).length ? { env: env.table } : {}),
    ...(d.inheritEnv ? { inheritEnv: true } : {}),
    ...(cwd ? { cwd } : {}),
  };
}

/** Whether the server config.toml holds, `saved`, is the one in the form: saving either would write the same. */
export function holdsServer(saved: McpServerDefinition, d: ServerDraft): boolean {
  const written = (draft: ServerDraft) => JSON.stringify(serverSaveParams(draft, true));
  return written(serverDraftFrom(d.name, saved)) === written(d);
}

/** What the form for a new server says when config.toml holds another one under its name. */
export const serverTakenText = (name: string) =>
  `There is already an MCP server named ${name}, with other settings. Pick another name, or cancel and edit that one.`;

/** A token's usual opening: OpenAI and Anthropic keys, GitHub tokens, Slack tokens, AWS key ids, JWTs. */
const TOKEN_PREFIX = /^(sk-|sk_|pk_|rk_|ghp_|gho_|ghs_|ghu_|github_pat_|glpat-|xox[abpr]-|AKIA|eyJ)/;

/**
 * Whether a literal env or header value looks like a secret written out, which config.toml would then hold in plain
 * text. A `$NAME` reference is not a secret (the engine expands it from its environment). A value is suspect when it
 * opens like a known token, or is one long run of 20 or more letters, digits and token punctuation with both letters
 * and digits in it. "Bearer <token>" is judged by its token.
 */
export function looksLikeSecret(value: string): boolean {
  const v = value.trim().replace(/^(Bearer|Basic|token)\s+/i, '');
  if (!v || v.includes('$')) return false;
  if (TOKEN_PREFIX.test(v) && v.length >= 12) return true;
  return /^[A-Za-z0-9_\-.+/=]{20,}$/.test(v) && /[A-Za-z]/.test(v) && /\d/.test(v);
}

/** A name for an environment variable to hold a value: `GITHUB_TOKEN` stays, `X-Api-Key` becomes `X_API_KEY`. */
export function envNameFor(key: string): string {
  return key.toUpperCase().replace(/[^A-Z0-9_]/g, '_');
}

/**
 * The warnings for a table's text: one sentence per entry whose value looks like a secret, naming the `$NAME` to
 * write instead. Lines the form can't read yet are skipped; the save's check names them.
 */
export function secretWarnings(text: string): string[] {
  const warnings: string[] = [];
  for (const line of entryLines(text)) {
    const at = line.indexOf('=');
    if (at <= 0) continue;
    const key = line.slice(0, at).trim();
    if (!looksLikeSecret(line.slice(at + 1))) continue;
    warnings.push(
      `${key} looks like a secret written out, and config.toml would keep it in plain text. Put it in quail's environment and write $${envNameFor(key)} here instead.`,
    );
  }
  return warnings;
}
