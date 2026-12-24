import { existsSync, readdirSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { type Config, readConfig } from '../config';
import { type Skill, type SkillOrigin, scanSkills } from '../custom/skills';
import type { McpStatus } from '../mcp';
import type { McpServerConfig } from '../mcp/transport';
import { configPath, extensionsStatePath } from '../paths';
import { skillFolders } from '../settings';
import { tildify } from '../util/format';
import { mergeMcpServers } from './mcpservers';
import { discoverPlugins, type Plugin } from './plugins';
import { type ExtensionState, readExtensionState, skillItemId } from './state';

/**
 * The Extensions page's model: every skill, MCP server and Claude Code plugin quail knows of, whether each is on,
 * whether it actually loads, and why not. Built from the same loaders a new conversation uses (scanSkills,
 * mergeMcpServers), so "active" here is what the next conversation gets. It starts no process: the running state of
 * servers comes in as `status`. Flat and serialisable, since it goes over the wire to the page, and it never holds an
 * env or header value, only their keys.
 */

/** One skill row. */
export interface CatalogSkill {
  name: string;
  description: string;
  origin: SkillOrigin;
  source: Skill['source'];
  /** Its SKILL.md, with the home folder as `~`. */
  file: string;
  /** Its switch: false when turned off on the page. */
  enabled: boolean;
  /** Whether the next conversation loads it. */
  active: boolean;
  /** Only quail's own skills folder is written from the page. */
  editable: boolean;
  /** Why it doesn't load: shadowed by another skill, a problem in its SKILL.md, or waiting for /trust. */
  note?: string;
}

/** One MCP server row. */
export interface CatalogServer {
  name: string;
  origin: 'config' | `plugin:${string}`;
  transport: 'stdio' | 'http';
  /** Safe for anyone to see: `npx · 3 arguments`, or `https://host:port/…`. The edit form reads the config instead. */
  summary: string;
  enabled: boolean;
  /** Whether the next start runs it: enabled, defined well enough to start, and not kept out by a name clash. */
  active: boolean;
  trust: boolean;
  envKeys: string[];
  headerKeys: string[];
  /** Only config.toml servers are edited from the page. */
  editable: boolean;
  /** From the running servers, when given. */
  state?: McpStatus['state'];
  error?: string;
  tools?: number;
  note?: string;
}

/** One plugin row. */
export interface CatalogPlugin {
  id: string;
  name: string;
  description: string;
  version: string;
  author?: string;
  enabled: boolean;
  /** What it brings when turned on. */
  counts: { skills: number; commands: number; agents: number; servers: number };
  problems: string[];
}

/** The whole page. */
export interface Catalog {
  skills: CatalogSkill[];
  servers: CatalogServer[];
  plugins: CatalogPlugin[];
  /** Plugins Claude Code lists that quail can't read, with why. */
  skippedPlugins: { id: string; reason: string }[];
  /** What to do about an extensions.json that can't be read: every switch then shows its default and can't change. */
  broken?: string;
}

/**
 * The page model for `cwd` (the conversation's project; undefined lists only the user's and plugins' skills). `status`
 * is mcpStatus() from the engine that runs the servers, when there is one. `config` is read fresh by default, so an
 * edit just saved shows.
 */
export function buildCatalog(
  cwd: string | undefined,
  status?: McpStatus[],
  config: Config = readConfig(configPath()),
): Catalog {
  const state = readExtensionState();
  const scan = discoverPlugins();
  const on = new Set(state.plugins);
  const enabled = scan.plugins.filter((p) => on.has(p.id)).sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  return {
    skills: skillRows(cwd, new Set(state.disabled)),
    servers: serverRows(config, state, enabled, status),
    plugins: scan.plugins.map((p) => pluginRow(p, on.has(p.id))),
    skippedPlugins: scan.skipped,
    ...(state.broken ? { broken: brokenStateText(state.broken) } : {}),
  };
}

/** The page's words for an extensions.json that can't be read: which file, why, what to do, and what holds meanwhile. */
function brokenStateText(why: string): string {
  return [
    `Quail can't use ${tildify(extensionsStatePath())}: ${why}.`,
    'Fix or delete it, then open this page again.',
    'Until then every plugin is off, and the skills you turned off are on.',
  ].join(' ');
}

/** Every skill a scan saw: loaded, turned off, shadowed, broken or waiting for /trust, sorted by name. */
function skillRows(cwd: string | undefined, off: Set<string>): CatalogSkill[] {
  const scan = scanSkills(cwd);
  const row = (s: Skill, enabled: boolean, active: boolean, note?: string): CatalogSkill => ({
    name: s.name,
    description: s.description,
    origin: s.origin,
    source: s.source,
    file: tildify(s.file),
    enabled,
    active,
    editable: s.origin === 'user',
    ...(note ? { note } : {}),
  });
  const shadowedFiles = new Set(scan.shadowed.map((s) => s.skill.file));
  const rows = [
    ...scan.skills.map((s) => row(s, true, true)),
    ...scan.disabled.map((s) => row(s, false, false)),
    ...scan.shadowed.map(({ skill, reason }) => row(skill, true, false, reason)),
    ...scan.skipped
      .filter((s) => !shadowedFiles.has(s.file))
      .map(
        (s): CatalogSkill => ({
          name: s.folder,
          description: '',
          origin: s.origin,
          source: s.source,
          file: tildify(s.file),
          enabled: !off.has(skillItemId(s.origin, s.folder)),
          active: false,
          editable: s.origin === 'user',
          note: `skipped: ${s.reason}`,
        }),
      ),
    ...scan.waiting.map(
      (file): CatalogSkill => ({
        name: basename(dirname(file)),
        description: '',
        origin: 'project',
        source: 'project',
        file: tildify(file),
        enabled: true,
        active: false,
        editable: false,
        note: 'waits for /trust: read it, then run /trust (or `quail trust`) to load project skills',
      }),
    ),
  ];
  return rows.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : Number(b.active) - Number(a.active)));
}

/** Every server, the ones kept out by a name clash included, with its running state when `status` is given. */
function serverRows(
  config: Config,
  state: ExtensionState,
  plugins: Plugin[],
  status: McpStatus[] | undefined,
): CatalogServer[] {
  const { servers, shadowed } = mergeMcpServers(config, state, plugins);
  const byName = new Map((status ?? []).map((s) => [s.name, s]));
  const rows = servers.map((s) => serverRow(s.name, s.cfg, s.origin, byName.get(s.name)));
  for (const s of shadowed) rows.push({ ...serverRow(s.name, s.cfg, s.origin), active: false, note: s.reason });
  return rows;
}

function serverRow(
  name: string,
  cfg: McpServerConfig,
  origin: CatalogServer['origin'],
  running?: McpStatus,
): CatalogServer {
  const enabled = cfg.enabled !== false;
  const defined = !!(cfg.command || cfg.url);
  return {
    name,
    origin,
    transport: cfg.url ? 'http' : 'stdio',
    summary: cfg.url ? safeUrl(cfg.url) : commandSummary(cfg),
    enabled,
    active: enabled && defined,
    trust: cfg.trust === true,
    envKeys: Object.keys(cfg.env ?? {}),
    headerKeys: Object.keys(cfg.headers ?? {}),
    editable: origin === 'config',
    ...(running
      ? { state: running.state, tools: running.tools, ...(running.error ? { error: running.error } : {}) }
      : {}),
    ...(defined ? {} : { note: 'it has no command or url, so it never starts' }),
  };
}

/**
 * `npx · 3 arguments`: the command's file name and how many arguments it takes, never the arguments themselves, since
 * one like `--token=…` is a secret and this goes to read-only browsers too.
 */
function commandSummary(cfg: McpServerConfig): string {
  const n = cfg.args?.length ?? 0;
  const name = basename(cfg.command ?? '');
  return n ? `${name} · ${n} argument${n === 1 ? '' : 's'}` : name;
}

/** `scheme://host[:port]`, and `/…` when there is a path: a path, query or user part can carry a token. */
function safeUrl(url: string): string {
  try {
    const u = new URL(url);
    return `${u.protocol}//${u.host}${u.pathname !== '/' || u.search || u.hash ? '/…' : ''}`;
  } catch {
    return '(a url quail can’t read)';
  }
}

/** A plugin and what it brings, counted from its folders whether or not it is on. */
function pluginRow(p: Plugin, enabled: boolean): CatalogPlugin {
  return {
    id: p.id,
    name: p.name,
    description: p.description,
    version: p.version,
    ...(p.author ? { author: p.author } : {}),
    enabled,
    counts: {
      skills: p.skillsDir ? skillCount(p.skillsDir) : 0,
      commands: p.commandsDir ? markdownFiles(p.commandsDir) : 0,
      agents: p.agentsDir ? markdownFiles(p.agentsDir) : 0,
      servers: Object.keys(p.mcp).length,
    },
    problems: p.problems,
  };
}

/** The skill folders (holding a SKILL.md) in `dir`. */
const skillCount = (dir: string) => skillFolders(dir).filter((f) => existsSync(join(dir, f, 'SKILL.md'))).length;

/** The `.md` files in `dir`, as the command and agent loaders count them; none when it can't be read. */
function markdownFiles(dir: string): number {
  try {
    return readdirSync(dir).filter((f) => f.endsWith('.md')).length;
  } catch {
    return 0;
  }
}
