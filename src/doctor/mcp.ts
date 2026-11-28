import type { Config } from '../config';
import type { Check } from './check';

/**
 * Whether each [mcp.servers] entry starts and lists its tools. Outside the app (no servers running yet) the servers
 * are started for the check and stopped after it.
 */
export async function mcpChecks(config: Config): Promise<Check[]> {
  const servers = Object.keys(config.mcp?.servers ?? {});
  if (!servers.length) return [];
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
          fix: `Check [mcp.servers.${c.name}] command and args`,
        },
  );
  if (!already) stopMcp();
  return out;
}
