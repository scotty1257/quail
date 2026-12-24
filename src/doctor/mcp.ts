import type { Config } from '../config';
import { effectiveMcpServers } from '../extensions/mcpservers';
import type { McpStatus } from '../mcp';
import { inDesktopApp } from '../util/inapp';
import type { Check } from './check';

/**
 * How each MCP server runs: those of [mcp.servers] and of the enabled Claude Code plugins. Where servers are running
 * already this only looks. In the desktop app it never does more, even when none is listed: one that is off may still
 * serve an open conversation, and `config` is the one the app started with. Anywhere else, with none running (`quail
 * doctor`), the servers are started for the check and stopped after it. `inApp` words the advice for the app.
 */
export async function mcpChecks(config: Config, inApp = inDesktopApp()): Promise<Check[]> {
  const { mcpClients, mcpStatus, startMcp, stopMcp } = await import('../mcp');
  const { mcpHostRuns } = await import('../mcp/host');
  const servers = effectiveMcpServers(config);
  const forTheCheck = servers.length > 0 && !mcpHostRuns() && mcpClients().length === 0;
  if (forTheCheck) await startMcp(config, 8000);
  const origin = new Map(servers.map((s) => [s.name, s.origin]));
  const out = mcpStatus().map((s) => serverCheck(s, origin.get(s.name), inApp));
  if (forTheCheck) stopMcp();
  return out;
}

/** One server's line: its tools when it runs, else what is wrong and where to fix it. */
function serverCheck(s: McpStatus, origin: string | undefined, inApp: boolean): Check {
  const name = `MCP ${s.name}`;
  if (s.state === 'running') {
    const tools = `${s.tools} tool${s.tools === 1 ? '' : 's'}`;
    return { name, status: 'ok', detail: s.server ? `${tools} · ${s.server}` : tools };
  }
  if (s.state === 'starting') {
    return { name, status: 'warn', detail: 'still starting', fix: 'Check again in a moment' };
  }
  return { name, status: 'warn', detail: s.error ?? 'not running', fix: fixFor(s.name, origin, inApp) };
}

/** Where to fix a server that didn't start: its config.toml table, or the plugin that brings it. */
function fixFor(name: string, origin: string | undefined, inApp: boolean): string {
  if (origin?.startsWith('plugin:')) {
    const id = origin.slice('plugin:'.length);
    return `Check the plugin ${id}'s MCP server definition, or turn the server off on the Extensions page`;
  }
  if (inApp) return 'Check its command and arguments on the Extensions page';
  return `Check [mcp.servers.${name}] command and args`;
}
