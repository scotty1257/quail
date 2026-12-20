import type { Config } from '../config';
import { effectiveMcpServers } from '../extensions/mcpservers';
import type { Check } from './check';

/**
 * Whether each [mcp.servers] entry, and each server of an enabled Claude Code plugin, starts and lists its tools. Outside the app (no servers running yet) the servers
 * are started for the check and stopped after it.
 */
export async function mcpChecks(config: Config): Promise<Check[]> {
  const servers = effectiveMcpServers(config);
  if (!servers.length) return [];
  const origin = new Map(servers.map((s) => [s.name, s.origin]));
  const { mcpClients, startMcp, stopMcp } = await import('../mcp');
  const already = mcpClients().length > 0;
  if (!already) await startMcp(config, 8000);
  const out: Check[] = mcpClients().map((c) =>
    c.alive
      ? {
          name: `MCP ${c.name}`,
          status: 'ok',
          detail: `${c.tools.length} tool${c.tools.length === 1 ? '' : 's'}${c.serverInfo?.name ? ` · ${c.serverInfo.name}` : ''}`,
        }
      : {
          name: `MCP ${c.name}`,
          status: 'warn',
          detail: c.error ?? 'not running',
          fix: fixFor(c.name, origin.get(c.name)),
        },
  );
  if (!already) stopMcp();
  return out;
}

/** Where to fix a server that didn't start: its config.toml table, or the plugin that brings it. */
function fixFor(name: string, origin: string | undefined): string {
  if (origin?.startsWith('plugin:')) {
    const id = origin.slice('plugin:'.length);
    return `Check the plugin ${id}'s MCP server definition, or turn the server off on the Extensions page`;
  }
  return `Check [mcp.servers.${name}] command and args`;
}
