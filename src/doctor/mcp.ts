import { SERVER_CONFIG_FILE } from '../advice';
import type { Config } from '../config';
import { type EffectiveServer, effectiveMcpServers } from '../extensions/mcpservers';
import type { McpStatus } from '../mcp';
import { canSandbox } from '../sandbox';
import { type Surface, surface } from '../util/surface';
import type { Check } from './check';

/**
 * How each MCP server runs: those of [mcp.servers] and of the enabled Claude Code plugins. Where servers are running
 * already this only looks. In the desktop app it never does more, even when none is listed: one that is off may still
 * serve an open conversation. Anywhere else, with none running (`quail doctor`), the servers are started for the check
 * and stopped after it. `at` words the advice. A server that isn't kept from quail's own files has a line for that too,
 * and so has one whose tool failed for what it is kept from (McpClient.advice).
 */
export async function mcpChecks(config: Config, at = surface()): Promise<Check[]> {
  const { mcpClients, mcpStatus, startMcp, stopMcp } = await import('../mcp');
  const { mcpHostRuns } = await import('../mcp/host');
  const servers = effectiveMcpServers(config);
  const forTheCheck = servers.length > 0 && !mcpHostRuns() && mcpClients().length === 0;
  if (forTheCheck) await startMcp(config, 8000);
  const origin = new Map(servers.map((s) => [s.name, s.origin]));
  const out = mcpStatus().map((s) => serverCheck(s, origin.get(s.name), at));
  for (const { name, alive, advice } of mcpClients())
    if (alive && advice) out.push({ name: `MCP ${name}`, status: 'warn', detail: advice });
  if (forTheCheck) stopMcp();
  return [...out, ...servers.filter(isLetIn).map(letInCheck)];
}

/** Whether a server is started outside the sandbox that MCP servers have on a Mac. One reached by url isn't started. */
const isLetIn = ({ cfg }: EffectiveServer) => canSandbox && !cfg.url && cfg.enabled !== false && cfg.sandbox === false;

const letInCheck = ({ name }: EffectiveServer): Check => ({
  name: `MCP ${name}`,
  status: 'warn',
  detail: `The MCP server ${name} can read quail's own files and your mail (sandbox = false).`,
});

/** One server's line: its tools when it runs, else what is wrong and where to fix it. */
function serverCheck(s: McpStatus, origin: string | undefined, at: Surface): Check {
  const name = `MCP ${s.name}`;
  if (s.state === 'running') {
    const tools = `${s.tools} tool${s.tools === 1 ? '' : 's'}`;
    return { name, status: 'ok', detail: s.server ? `${tools} · ${s.server}` : tools };
  }
  if (s.state === 'starting') {
    return { name, status: 'warn', detail: 'still starting', fix: 'Check again in a moment' };
  }
  return { name, status: 'warn', detail: s.error ?? 'not running', fix: fixFor(s.name, origin, at) };
}

/** Where to fix a server that didn't start: its config.toml table, or the plugin that brings it. */
function fixFor(name: string, origin: string | undefined, at: Surface): string {
  if (origin?.startsWith('plugin:')) {
    const id = origin.slice('plugin:'.length);
    return `Check the plugin ${id}'s MCP server definition, or turn the server off on the Extensions page`;
  }
  if (at === 'app') return 'Check its command and arguments on the Extensions page';
  // The Extensions page only shows a browser what is there.
  if (at === 'web')
    return `Check command and args under [mcp.servers.${name}] in ${SERVER_CONFIG_FILE}, then restart Quail`;
  return `Check [mcp.servers.${name}] command and args`;
}
