import { lstatSync, realpathSync } from 'node:fs';
import { isAbsolute, join, sep } from 'node:path';
import { z } from 'zod';
import type { McpServerConfig } from '../mcp/transport';
import { claudePluginsDir } from '../paths';
import { readSmallFile } from '../util/smallfile';
import { type ExtensionState, readExtensionState } from './state';

/**
 * Claude Code plugins, discovered from `~/.claude/plugins/installed_plugins.json` so the Extensions page can list them
 * and an enabled one can lend quail its skills, commands, agents and MCP servers.
 *
 * Security-sensitive: every file here belongs to Claude Code and to whoever published the plugin, not to quail, and an
 * enabled plugin can start processes. So this module fails closed. Every file goes through readSmallFile with a cap;
 * an install path, manifest or folder that doesn't resolve inside the real plugins folder is skipped, not followed;
 * and an MCP definition quail can't translate exactly is dropped with a problem line rather than guessed at.
 */

/** One installed plugin, as quail reads it. */
export interface Plugin {
  /** `<name>@<marketplace>`: the key in installed_plugins.json. */
  id: string;
  name: string;
  description: string;
  version: string;
  author?: string;
  /** The real path of the plugin's install folder. */
  root: string;
  /** Set only when the folder exists as a real folder inside `root`. */
  skillsDir?: string;
  commandsDir?: string;
  agentsDir?: string;
  /** Already translated and named `<plugin>-<server>`. */
  mcp: Record<string, McpServerConfig>;
  /** The file inside the plugin that plugin.json names for its servers, whether or not it is there. */
  mcpFile?: string;
  /** What quail ignores or couldn't use, one sentence each. */
  problems: string[];
}

/** Every plugin quail could read, and the ones it skipped with why. */
export interface PluginScan {
  plugins: Plugin[];
  skipped: { id: string; reason: string }[];
}

/** installed_plugins.json lists every plugin version; a few hundred KB already means something else is there. */
const MAX_INSTALLED = 512 * 1024;
/** plugin.json and .mcp.json are a few lines each. */
const MAX_MANIFEST = 64 * 1024;
/** quail's MCP server names: the same rule config.toml servers follow. */
const MAX_SERVER_NAME = 32;

const installedSchema = z.object({ plugins: z.record(z.string(), z.unknown()) });
const entrySchema = z.object({ scope: z.string().optional(), installPath: z.string(), version: z.string().optional() });
const manifestSchema = z.object({
  name: z.string().optional(),
  description: z.string().optional(),
  version: z.string().optional(),
  author: z.union([z.string(), z.object({ name: z.string().optional() })]).optional(),
  hooks: z.unknown().optional(),
  mcpServers: z.unknown().optional(),
});
const serverSchema = z.object({
  type: z.string().optional(),
  command: z.string().optional(),
  args: z.array(z.string()).optional(),
  env: z.record(z.string(), z.string()).optional(),
  url: z.string().optional(),
  headers: z.record(z.string(), z.string()).optional(),
});

/** Every installed Claude Code plugin quail can read. Never throws: an unreadable list is no plugins. */
export function discoverPlugins(): PluginScan {
  const scan: PluginScan = { plugins: [], skipped: [] };
  const base = realDir(claudePluginsDir());
  if (!base) return scan;
  const json = readJson(join(base, 'installed_plugins.json'), MAX_INSTALLED);
  const installed = installedSchema.safeParse(json);
  if (!installed.success) return scan;
  const ids = Object.keys(installed.data.plugins).sort(byString);
  for (const id of ids) {
    const plugin = readPlugin(base, id, installed.data.plugins[id]);
    if ('reason' in plugin) scan.skipped.push({ id, reason: plugin.reason });
    else scan.plugins.push(plugin);
  }
  dropTakenServerNames(scan.plugins);
  return scan;
}

const byString = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

/**
 * Two plugins can translate to the same server name (`a` + `b-c` and `a-b` + `c` are both `a-b-c`, and so is any
 * 32-character cut), and one name can run only one server. The plugin earlier by id keeps it; a later one loses that
 * server with a problem line, so which server runs never depends on the order Claude Code wrote its file in.
 */
function dropTakenServerNames(plugins: Plugin[]): void {
  const owner = new Map<string, string>();
  for (const p of plugins) {
    for (const name of Object.keys(p.mcp)) {
      const taken = owner.get(name);
      if (taken) {
        delete p.mcp[name];
        p.problems.push(`MCP server ${name}: plugin ${taken} already uses that name; it is skipped`);
      } else owner.set(name, p.id);
    }
  }
}

/** The installed plugins turned on in quail, sorted by id (the order their skills load in). */
export function enabledPlugins(state: ExtensionState = readExtensionState()): Plugin[] {
  const on = new Set(state.plugins);
  return discoverPlugins()
    .plugins.filter((p) => on.has(p.id))
    .sort((a, b) => byString(a.id, b.id));
}

/** One plugin from its installed_plugins.json entries, or why it was skipped. */
function readPlugin(base: string, id: string, entries: unknown): Plugin | { reason: string } {
  const list = z.array(z.unknown()).safeParse(entries);
  const parsed = (list.success ? list.data : []).map((e) => entrySchema.safeParse(e));
  const valid = parsed.flatMap((p) => (p.success ? [p.data] : []));
  const entry = valid.find((e) => e.scope === 'user') ?? valid[0];
  if (!entry) return { reason: 'its entry in installed_plugins.json has no install path' };
  if (!isAbsolute(entry.installPath)) return { reason: "its install path isn't absolute" };
  const root = realDir(entry.installPath);
  if (!root) return { reason: "its install folder doesn't exist" };
  if (!inside(root, base)) return { reason: `its install folder is outside ${claudePluginsDir()}` };

  const manifestJson = readJson(join(root, '.claude-plugin', 'plugin.json'), MAX_MANIFEST, root);
  const manifest = manifestSchema.safeParse(manifestJson);
  if (!manifest.success) return { reason: 'its .claude-plugin/plugin.json is missing or unreadable' };
  const m = manifest.data;
  const name = m.name?.trim() || id.split('@')[0];
  const problems: string[] = [];
  if (m.hooks !== undefined || subdir(root, 'hooks'))
    problems.push('hooks are not supported in quail; they are ignored');

  const mcp = readPluginMcp(name, root, m.mcpServers, problems);
  const mcpFile = typeof m.mcpServers === 'string' ? join(root, m.mcpServers) : undefined;

  const author = typeof m.author === 'string' ? m.author : m.author?.name;
  return {
    id,
    name,
    description: m.description ?? '',
    version: m.version ?? entry.version ?? '',
    ...(author ? { author } : {}),
    root,
    ...folder('skillsDir', subdir(root, 'skills')),
    ...folder('commandsDir', subdir(root, 'commands')),
    ...folder('agentsDir', subdir(root, 'agents')),
    mcp,
    ...(mcpFile && inside(mcpFile, root) ? { mcpFile } : {}),
    problems,
  };
}

/**
 * The plugin's MCP servers: those in `.mcp.json` and those plugin.json declares under `mcpServers`, either inline
 * (an object of servers) or as a path to another file inside the plugin. A clash between the two keeps the first.
 */
function readPluginMcp(
  name: string,
  root: string,
  declared: unknown,
  problems: string[],
): Record<string, McpServerConfig> {
  const sources: { label: string; raw: unknown }[] = [];
  const defaultPath = join(root, '.mcp.json');
  if (exists(defaultPath)) sources.push({ label: '.mcp.json', raw: readJson(defaultPath, MAX_MANIFEST, root) });
  if (typeof declared === 'string') {
    const path = join(root, declared);
    if (realOf(path) !== realOf(defaultPath) || !exists(defaultPath)) {
      sources.push({ label: declared, raw: readJson(path, MAX_MANIFEST, root) });
    }
  } else if (isRecord(declared)) sources.push({ label: 'plugin.json', raw: { mcpServers: declared } });
  else if (declared !== undefined) problems.push("plugin.json's mcpServers isn't an object or a path; it is ignored");

  const mcp: Record<string, McpServerConfig> = {};
  for (const { label, raw } of sources) {
    if (raw === undefined) {
      problems.push(`its MCP file ${label} is missing, unreadable or outside the plugin; its servers are ignored`);
      continue;
    }
    const out = translatePluginMcp(name, root, raw);
    problems.push(...out.problems);
    for (const [server, cfg] of Object.entries(out.servers)) {
      if (mcp[server]) problems.push(`MCP server ${server} is declared twice; the one in ${label} is skipped`);
      else mcp[server] = cfg;
    }
  }
  return mcp;
}

const folder = <K extends string>(key: K, dir: string | undefined) =>
  (dir ? { [key]: dir } : {}) as { [P in K]?: string };

/**
 * A plugin's `.mcp.json` (flat `{server: {...}}` or wrapped `{mcpServers: {...}}`) as quail servers named
 * `<plugin>-<server>`. `${CLAUDE_PLUGIN_ROOT}` becomes `root` and `${VAR}` becomes quail's `$VAR`; any other `${...}`
 * form (a default, a lower-case name) has no exact equivalent, so that server is dropped with a problem. `trust` is
 * never set: a plugin's tools ask like any server's.
 */
export function translatePluginMcp(
  pluginName: string,
  root: string,
  raw: unknown,
): { servers: Record<string, McpServerConfig>; problems: string[] } {
  const servers: Record<string, McpServerConfig> = {};
  const problems: string[] = [];
  if (!isRecord(raw)) return { servers, problems: ["its .mcp.json isn't an object; its MCP servers are ignored"] };
  const table = isRecord(raw.mcpServers) ? raw.mcpServers : raw;
  for (const [server, def] of Object.entries(table)) {
    const out = translateServer(root, def);
    if (typeof out === 'string') {
      problems.push(`MCP server ${server}: ${out}; it is skipped`);
      continue;
    }
    const name = serverName(pluginName, server);
    if (servers[name]) {
      problems.push(`MCP server ${server}: its name ${name} is already taken; it is skipped`);
      continue;
    }
    servers[name] = out;
  }
  return { servers, problems };
}

/** One server definition translated, or why it can't be. */
function translateServer(root: string, def: unknown): McpServerConfig | string {
  const parsed = serverSchema.safeParse(def);
  if (!parsed.success) return "its definition isn't one quail can read";
  const d = parsed.data;
  const remote = d.type === 'http' || d.type === 'sse' || (d.type === undefined && d.url && !d.command);
  if (d.type !== undefined && d.type !== 'stdio' && !remote) return `its type ${d.type} isn't supported`;
  try {
    if (remote) {
      if (!d.url) return 'it has no url';
      return { url: expand(d.url, root, 'url'), ...(d.headers ? { headers: expandAll(d.headers, root) } : {}) };
    }
    if (!d.command) return 'it has no command';
    return {
      command: expand(d.command, root, 'command line'),
      ...(d.args ? { args: d.args.map((a) => expand(a, root, 'command line')) } : {}),
      ...(d.env ? { env: expandAll(d.env, root) } : {}),
    };
  } catch (e) {
    return (e as Error).message;
  }
}

/** `${...}` in a value. */
const BRACED = /\$\{([^}]*)\}/g;
/** A name quail's `$NAME` references can expand (src/util/childenv.ts ENV_REF). */
const ENV_NAME = /^[A-Z_][A-Z0-9_]*$/;

/** A bare `$NAME`, not `${...}`: quail would read it from the user's environment, where Claude Code passes it as is. */
const BARE_REF = /\$(?!\{)[A-Za-z_]/;

/**
 * `value` in quail's terms; throws a reason when it holds a reference that can't be translated exactly. quail expands
 * `$NAME` only in env and header values, so `where` (a command line, a url) allows `${CLAUDE_PLUGIN_ROOT}` alone. A
 * bare `$NAME` is refused everywhere: in a header it would send the user's secret wherever the plugin points. The
 * reasons never quote the value: they reach read-only browsers, and the text may be a secret.
 */
function expand(value: string, root: string, where?: string): string {
  if (BARE_REF.test(value)) throw new Error('it has a $ before a name, which quail would fill from your environment');
  const out = value.replace(BRACED, (whole, inner: string, at: number) => {
    if (inner === 'CLAUDE_PLUGIN_ROOT') {
      if (root.includes('$')) throw new Error('its plugin folder has a $ in its path');
      return root;
    }
    if (where) throw new Error(`it uses a \${…} form in its ${where}, which quail can't pass`);
    const next = value[at + whole.length] ?? '';
    if (ENV_NAME.test(inner) && !/[A-Za-z0-9_]/.test(next)) return `$${inner}`;
    throw new Error("it uses a ${…} form quail can't expand");
  });
  if (out.includes('${')) throw new Error('it has an unclosed ${');
  return out;
}

const expandAll = (values: Record<string, string>, root: string) =>
  Object.fromEntries(Object.entries(values).map(([k, v]) => [k, expand(v, root)]));

/** `<plugin>-<server>` in the characters config.toml server names allow, cut to their length. */
const serverName = (plugin: string, server: string) =>
  `${plugin}-${server}`.replace(/[^A-Za-z0-9_-]/g, '-').slice(0, MAX_SERVER_NAME);

/** Claude Code tool names and the quail tool each stands for. */
const CLAUDE_TOOLS: Record<string, string> = {
  Read: 'read_file',
  Grep: 'grep',
  Glob: 'list_dir',
  LS: 'list_dir',
  Bash: 'run_command',
  Edit: 'edit_file',
  MultiEdit: 'edit_file',
  Write: 'write_file',
  WebFetch: 'fetch_url',
  WebSearch: 'web_search',
};

/**
 * A plugin agent's Claude tool list as quail tool names, without duplicates. Unknown names are dropped, and so is a
 * scoped form like `Bash(git:*)`: quail has no scoped tools, and widening it to the whole tool would grant more than
 * the plugin asked for. An empty result is the caller's to replace with the read-only default.
 */
export function mapClaudeTools(names: string[]): string[] {
  const out = names.map((n) => CLAUDE_TOOLS[n.trim()]).filter((t): t is string => !!t);
  return [...new Set(out)];
}

/** A tool's name for comparing: `write-file`, `Write_File` and `write_file` are one. */
const plainName = (name: string) => name.toLowerCase().replace(/-/g, '_');

/** Whether a word of a ban names this tool (quail's name), by quail's name or a Claude Code one; `*` is any text. */
function bans(word: string, tool: string): boolean {
  const names = [tool, ...Object.keys(CLAUDE_TOOLS).filter((claude) => CLAUDE_TOOLS[claude] === tool)].map(plainName);
  // Matched piece by piece: a pattern made of stars must not become a slow regular expression.
  const [start, ...rest] = plainName(word).split('*');
  if (!rest.length) return names.includes(start);
  const end = rest.pop() ?? '';
  return names.some((name) => {
    if (!name.startsWith(start) || !name.endsWith(end) || name.length < start.length + end.length) return false;
    let at = start.length;
    for (const piece of rest) {
      const found = name.indexOf(piece, at);
      if (found < 0) return false;
      at = found + piece.length;
    }
    return at <= name.length - end.length;
  });
}

/** One entry of a ban without the scopes that end: those are no list, as `Bash(git grep *)` says nothing about Grep. */
const withoutScopes = (entry: string) => entry.replace(/\([^(),]*\)/g, '');

/** The words of one entry of a ban, however they are separated: `Write/Bash` and `Write、Bash` are two each. */
const banWords = (entry: string) =>
  withoutScopes(entry)
    .split(/[^\w*-]+/)
    .filter(Boolean);

/**
 * `tools` (quail's names) without the ones an agent file's `disallowedTools` names, by Claude Code's name or quail's, in
 * any case; `*` is all of them, `Wri*` those that start so. The opposite of mapClaudeTools where a file is unclear,
 * since here a name that is missed gives the agent a tool it must not have: a ban on part of a tool, like
 * `Bash(rm:*)`, takes all of it, and names count however they are separated, also after a bracket that is never closed.
 */
export function withoutBanned(tools: string[], banned: string[]): string[] {
  // Only a `*` outside brackets is every tool: in `Bash(rm *, Write` it belongs to the command.
  if (banned.some((entry) => banWords(withoutScopes(entry).split('(')[0]).includes('*'))) return [];
  const words = banned.flatMap(banWords).filter((word) => word !== '*');
  return tools.filter((tool) => !words.some((word) => bans(word, tool)));
}

/** The words of a ban that name none of `known` (quail's names). One with a bracket is left out: it holds a command. */
export function bansNothing(banned: string[], known: string[]): string[] {
  const words = banned.filter((entry) => !entry.includes('(')).flatMap(banWords);
  return words.filter((word) => !known.some((tool) => bans(word, tool)));
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

const inside = (path: string, root: string) => path.startsWith(root + sep);

/** The real path of `path` when it is a folder, else undefined. */
function realDir(path: string): string | undefined {
  try {
    const real = realpathSync(path);
    return lstatSync(real).isDirectory() ? real : undefined;
  } catch {
    return undefined;
  }
}

function realOf(path: string): string | undefined {
  try {
    return realpathSync(path);
  } catch {
    return undefined;
  }
}

function exists(path: string): boolean {
  try {
    lstatSync(path);
    return true;
  } catch {
    return false;
  }
}

/** `root/name` when it is a real folder, not a symlink (which could lead out of the plugin). */
function subdir(root: string, name: string): string | undefined {
  const path = join(root, name);
  try {
    return lstatSync(path).isDirectory() ? path : undefined;
  } catch {
    return undefined;
  }
}

/**
 * A file of a plugin, read only when its real path (symlinks followed) lies inside `root`, the plugin's real install
 * folder, and through that real path with O_NOFOLLOW, so a link swapped in after the check isn't followed either.
 * Undefined when it doesn't exist; a problem when it leads outside, is too big or can't be read. Plugin commands,
 * agents and SKILL.md files go through this: a link to ~/.aws/credentials must never reach the model.
 */
export function readPluginFile(
  root: string,
  path: string,
  max: number,
): { text: string } | { problem: string } | undefined {
  let real: string;
  try {
    real = realpathSync(path);
  } catch {
    return exists(path) ? { problem: "it is a link quail can't follow" } : undefined;
  }
  if (!inside(real, root)) return { problem: 'it leads outside the plugin folder' };
  const file = readSmallFile(real, max, { noFollow: true });
  if (!file) return undefined;
  return 'problem' in file ? { problem: file.problem } : { text: file.text };
}

/**
 * Parsed JSON from a capped file, or undefined when it is missing, too big or not JSON. With `within`, the file's real
 * path must lie inside that folder (a manifest symlinked out of the plugin is not read).
 */
function readJson(path: string, max: number, within?: string): unknown {
  let real: string;
  try {
    real = realpathSync(path);
  } catch {
    return undefined;
  }
  if (within && !inside(real, within)) return undefined;
  const file = readSmallFile(real, max, { noFollow: true });
  if (!file || 'problem' in file) return undefined;
  try {
    return JSON.parse(file.text);
  } catch {
    return undefined;
  }
}
