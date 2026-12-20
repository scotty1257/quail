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
  for (const [id, entries] of Object.entries(installed.data.plugins)) {
    const plugin = readPlugin(base, id, entries);
    if ('reason' in plugin) scan.skipped.push({ id, reason: plugin.reason });
    else scan.plugins.push(plugin);
  }
  return scan;
}

/** The installed plugins turned on in quail, sorted by id (the order their skills load in). */
export function enabledPlugins(state: ExtensionState = readExtensionState()): Plugin[] {
  const on = new Set(state.plugins);
  return discoverPlugins()
    .plugins.filter((p) => on.has(p.id))
    .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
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

  let mcp: Record<string, McpServerConfig> = {};
  const mcpPath = join(root, '.mcp.json');
  if (exists(mcpPath)) {
    const raw = readJson(mcpPath, MAX_MANIFEST, root);
    if (raw === undefined) problems.push('its .mcp.json is unreadable; its MCP servers are ignored');
    else {
      const out = translatePluginMcp(name, root, raw);
      mcp = out.servers;
      problems.push(...out.problems);
    }
  }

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
    problems,
  };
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
      return { url: expand(d.url, root), ...(d.headers ? { headers: expandAll(d.headers, root) } : {}) };
    }
    if (!d.command) return 'it has no command';
    return {
      command: expand(d.command, root),
      ...(d.args ? { args: d.args.map((a) => expand(a, root)) } : {}),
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

/** `value` in quail's terms; throws a reason when it holds a reference that can't be translated exactly. */
function expand(value: string, root: string): string {
  const out = value.replace(BRACED, (whole, inner: string, at: number) => {
    if (inner === 'CLAUDE_PLUGIN_ROOT') {
      if (root.includes('$')) throw new Error('its plugin folder has a $ in its path');
      return root;
    }
    const next = value[at + whole.length] ?? '';
    if (ENV_NAME.test(inner) && !/[A-Za-z0-9_]/.test(next)) return `$${inner}`;
    throw new Error(`it uses ${whole}, which quail can't expand`);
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
