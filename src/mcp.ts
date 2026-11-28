import type { Config } from './config';
import { McpClient } from './mcp/client';
import { mcpToolDefs, mcpToolName } from './mcp/tools';
import type { ToolDef } from './tools/registry';

/**
 * The session's MCP servers. Servers come from [mcp.servers] in the config; their tools join the long tail
 * (tool_search / call_tool in code mode), named <server>_<tool>. The client is in src/mcp/client.ts, its stdio and
 * streamable HTTP transports beside it, and the adapter that turns a server's tools into quail tools in
 * src/mcp/tools.ts.
 */

const clients = new Map<string, McpClient>();
let defs: ToolDef[] = [];

/** Tools from the servers started by startMcp (empty without any). */
export function mcpTools(): ToolDef[] {
  return defs;
}

/** Every configured server's client, running or not (for /mcp and doctor). */
export function mcpClients(): McpClient[] {
  return [...clients.values()];
}

/**
 * Start every enabled server in [mcp.servers] in parallel and list their tools. A server that fails to start is
 * reported, not fatal. Call before the first session is created: tools are part of the cached prompt prefix.
 */
export async function startMcp(
  config: Config,
  timeoutMs = 10_000,
): Promise<{ started: string[]; failed: { name: string; error: string }[] }> {
  const servers = Object.entries(config.mcp?.servers ?? {}).filter(
    ([, s]) => s && s.enabled !== false && (s.command || s.url),
  );
  const failed: { name: string; error: string }[] = [];
  await Promise.all(
    servers.map(async ([name, cfg]) => {
      const c = new McpClient(name, cfg);
      clients.set(name, c);
      try {
        await c.start(timeoutMs);
      } catch (e) {
        c.error ??= (e as Error).message;
        c.stop();
        failed.push({ name, error: c.error });
      }
    }),
  );
  defs = mcpClients()
    .filter((c) => c.alive)
    .flatMap((c) => mcpToolDefs(c, !!config.mcp.servers[c.name]?.trust));
  process.once('exit', stopMcp);
  return {
    started: mcpClients()
      .filter((c) => c.alive)
      .map((c) => c.name),
    failed,
  };
}

/** Stop every server: close connections and kill child processes. */
export function stopMcp() {
  for (const c of clients.values()) c.stop();
}

/** Markdown for /mcp. */
export function mcpReport(): string {
  const all = mcpClients();
  if (!all.length)
    return '_No MCP servers. Add them under `[mcp.servers.<name>]` in the config (`command`, `args`, `env`, or `url` and `headers`)._';
  const lines = ['**MCP servers**', ''];
  for (const c of all) {
    lines.push(
      c.alive
        ? `- ✓ **${c.name}**${c.serverInfo?.name ? ` (${c.serverInfo.name}${c.serverInfo.version ? ` ${c.serverInfo.version}` : ''})` : ''} — ${c.tools.length} tool${c.tools.length === 1 ? '' : 's'}`
        : `- ✗ **${c.name}** — ${c.error ?? 'not running'}`,
    );
    if (c.alive)
      for (const t of c.tools.slice(0, 30))
        lines.push(
          `  - \`${mcpToolName(c.name, t.name)}\`${t.annotations?.readOnlyHint ? ' (read-only)' : ''} — ${(t.description ?? '').split('\n')[0].slice(0, 90)}`,
        );
  }
  return lines.join('\n');
}
