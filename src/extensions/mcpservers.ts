import type { Config } from '../config';
import type { McpServerConfig } from '../mcp/transport';
import { enabledPlugins, type Plugin } from './plugins';
import { type ExtensionState, mcpItemId, readExtensionState } from './state';

/**
 * The MCP servers quail runs: config.toml's `[mcp.servers]` merged with the servers of the Claude Code plugins turned
 * on in quail. Both the start-up path (startMcp) and the Extensions page read this one list, so what the page shows as
 * on is what starts.
 */

/** One server and where it was defined. */
export interface EffectiveServer {
  name: string;
  cfg: McpServerConfig;
  origin: 'config' | `plugin:${string}`;
}

/** A plugin server left out because config.toml already has a server of that name. */
export interface ShadowedServer extends EffectiveServer {
  reason: string;
}

/**
 * What config.toml may say of a plugin's server, in a table of that name without a command or url: what the server is
 * not kept away from, which its plugin can't say itself, and that it is off. What it runs is the plugin's to say.
 */
const PLUGIN_SERVER_SETTINGS = ['permissions', 'sandbox', 'enabled'] as const;

/** Those of `cfg` that are set. */
const settingsIn = (cfg: McpServerConfig): Partial<McpServerConfig> =>
  Object.fromEntries(PLUGIN_SERVER_SETTINGS.filter((key) => cfg[key] !== undefined).map((key) => [key, cfg[key]]));

/**
 * Every server, config first (in its order), then each enabled plugin's (by plugin id), and the plugin servers a
 * config server of the same name keeps out. A config server keeps its own `enabled`; a plugin server is off when
 * turned off on the Extensions page (`mcp:<name>` in `state.disabled`) or in config.toml, which can also let it out of
 * its sandbox (PLUGIN_SERVER_SETTINGS). A plugin server is never trusted, whatever its definition or config.toml says:
 * its tools ask like any server's. Disabled servers are listed, with `enabled: false`.
 */
export function mergeMcpServers(
  config: Config,
  state: ExtensionState = readExtensionState(),
  plugins: Plugin[] = enabledPlugins(state),
): { servers: EffectiveServer[]; shadowed: ShadowedServer[] } {
  const off = new Set(state.disabled);
  const configured = config.mcp?.servers ?? {};
  const fromPlugins = new Set(plugins.flatMap((p) => Object.keys(p.mcp)));
  /** The table of a plugin's server, when it only has settings for it. */
  const settings = (name: string) => {
    const cfg = fromPlugins.has(name) && Object.hasOwn(configured, name) ? configured[name] : undefined;
    return cfg && !cfg.command && !cfg.url ? cfg : undefined;
  };
  const servers: EffectiveServer[] = Object.entries(configured)
    .filter(([name]) => !settings(name))
    .map(([name, cfg]) => ({ name, cfg, origin: 'config' }));
  const taken = new Set(servers.map((s) => s.name));
  const shadowed: ShadowedServer[] = [];
  for (const p of plugins) {
    for (const [name, def] of Object.entries(p.mcp)) {
      const cfg: McpServerConfig = {
        ...def,
        ...settingsIn(settings(name) ?? {}),
        trust: false,
        ...(off.has(mcpItemId(name)) ? { enabled: false } : {}),
      };
      const server: EffectiveServer = { name, cfg, origin: `plugin:${p.id}` };
      if (taken.has(name)) {
        shadowed.push({ ...server, reason: `config.toml has a server named ${name}, which is used instead` });
        continue;
      }
      taken.add(name);
      servers.push(server);
    }
  }
  return { servers, shadowed };
}

/** The servers quail runs, on and off (see mergeMcpServers); startMcp starts the enabled ones. */
export function effectiveMcpServers(
  config: Config,
  state: ExtensionState = readExtensionState(),
  plugins: Plugin[] = enabledPlugins(state),
): EffectiveServer[] {
  return mergeMcpServers(config, state, plugins).servers;
}

/** The addresses of the servers this process has started (noteStarted). */
const started = new Set<string>();

/** Keeps the address of a server that is being started, for startedServerUrls. */
export function noteStarted({ url }: McpServerConfig): void {
  if (url) started.add(url);
}

/**
 * The address of every server started since quail started. One can go on serving an open conversation when no list has
 * it any more: it was removed, its plugin was turned off, or another server took its name.
 */
export const startedServerUrls = (): string[] => [...started];

/** The enabled servers as the record startMcpServersFrom takes. */
export function enabledServerRecord(servers: EffectiveServer[]): Record<string, McpServerConfig> {
  return Object.fromEntries(servers.filter((s) => s.cfg.enabled !== false).map((s) => [s.name, s.cfg]));
}
