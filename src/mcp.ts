import type { Config } from './config';
import { McpClient } from './mcp/client';
import { type PromptCommand, promptCommands } from './mcp/prompts';
import { resourceTools } from './mcp/resources';
import { collectMcpTools, mcpToolName } from './mcp/tools';
import type { ToolDef } from './tools/registry';

/**
 * The session's MCP servers. Servers come from [mcp.servers] in the config; their tools join the long tail
 * (tool_search / call_tool in code mode), named <server>_<tool>. The client is in src/mcp/client.ts, its stdio and
 * streamable HTTP transports beside it, and the adapter that turns a server's tools into quail tools in
 * src/mcp/tools.ts. Resources reach the model through list_resources and read_resource (src/mcp/resources.ts), and
 * prompts become /<server>:<prompt> commands (src/mcp/prompts.ts).
 */

const clients = new Map<string, McpClient>();
const trusted = new Set<string>();
/** Warnings from starting servers and collecting their tools so far, one line each (shown by /mcp). */
const skipped = new Set<string>();

function runningClients(): McpClient[] {
  return mcpClients().filter((c) => c.alive);
}

/** The start-up and skipped-tool warnings so far, for the startup notices. */
export function mcpSkipped(): string[] {
  return [...skipped];
}

/**
 * Tools from the running servers that the model may be offered next to a mode's built-ins. `builtins` holds the
 * names of the built-in tools in that mode: an MCP tool with one of those names is skipped, not registered, because
 * it would replace quail's own tool. Pass the mode's built-ins so the check matches what the model sees.
 */
export function mcpTools(builtins: Set<string> = new Set()): ToolDef[] {
  const running = runningClients();
  const { defs, warnings } = collectMcpTools(running, (s) => trusted.has(s), builtins);
  for (const w of warnings) skipped.add(w);
  return [...defs, ...resourceTools(running, (s) => trusted.has(s))];
}

/** The /<server>:<prompt> commands of the running servers, for /help, the completer and typed commands. */
export function mcpPromptCommands(): PromptCommand[] {
  return promptCommands(runningClients());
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
): Promise<{ started: string[]; failed: { name: string; error: string }[]; warnings: string[] }> {
  const servers = Object.entries(config.mcp?.servers ?? {}).filter(
    ([, s]) => s && s.enabled !== false && (s.command || s.url),
  );
  for (const [name, s] of servers) if (s.trust) trusted.add(name);
  const failed: { name: string; error: string }[] = [];
  await Promise.all(
    servers.map(async ([name, cfg]) => {
      const c = new McpClient(name, cfg);
      clients.set(name, c);
      try {
        // A positive startup_timeout (seconds) replaces the default wait; anything else keeps it.
        await c.start(cfg.startup_timeout && cfg.startup_timeout > 0 ? cfg.startup_timeout * 1000 : timeoutMs);
      } catch (e) {
        c.error ??= (e as Error).message;
        c.stop();
        failed.push({ name, error: c.error });
      }
    }),
  );
  // Names clashing between servers are known now; clashes with built-ins depend on the mode, see mcpTools.
  const collected = collectMcpTools(runningClients(), (s) => trusted.has(s), new Set());
  const warnings = [...runningClients().flatMap((c) => c.warnings), ...collected.warnings];
  for (const w of warnings) skipped.add(w);
  process.once('exit', stopMcp);
  return {
    started: runningClients().map((c) => c.name),
    failed,
    warnings,
  };
}

/** Stop every server: close connections and kill child processes. */
export function stopMcp() {
  for (const c of clients.values()) c.stop();
}

/** At most this many tools, and this many prompts, listed per server in /mcp. */
const REPORT_LIMIT = 30;

const firstLine = (text = '') => text.split('\n')[0].slice(0, 90);

const count = (n: number, what: string) => `${n} ${what}${n === 1 ? '' : 's'}`;

/** `2 tools, 3 resources, 1 resource template, 2 prompts`: the tool count always, the others when there are any. */
function serverCounts(c: McpClient): string {
  const extra: [number, string][] = [
    [c.resources.length, 'resource'],
    [c.resourceTemplates.length, 'resource template'],
    [c.prompts.length, 'prompt'],
  ];
  return [count(c.tools.length, 'tool'), ...extra.filter(([n]) => n > 0).map(([n, w]) => count(n, w))].join(', ');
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
        ? `- ✓ **${c.name}**${c.serverInfo?.name ? ` (${c.serverInfo.name}${c.serverInfo.version ? ` ${c.serverInfo.version}` : ''})` : ''} — ${serverCounts(c)}`
        : `- ✗ **${c.name}** — ${c.error ?? 'not running'}`,
    );
    if (!c.alive) continue;
    for (const t of c.tools.slice(0, REPORT_LIMIT))
      lines.push(
        `  - \`${mcpToolName(c.name, t.name)}\`${t.annotations?.readOnlyHint ? ' (read-only)' : ''} — ${firstLine(t.description)}`,
      );
    for (const p of promptCommands([c]).slice(0, REPORT_LIMIT))
      lines.push(`  - \`${p.name}\` — ${firstLine(p.description)}`);
  }
  if (skipped.size) lines.push('', ...[...skipped].map((w) => `- ⚠ ${w}`));
  return lines.join('\n');
}
