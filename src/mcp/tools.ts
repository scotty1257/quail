import { z } from 'zod';
import { CALL_TOOL, TOOL_SEARCH } from '../tools/meta';
import { defineTool, type Risk, type ToolDef } from '../tools/registry';
import type { McpClient } from './client';

/**
 * Names the harness adds itself after collection (the long-tail meta tools), so an MCP tool may not take them: the
 * model would see two tools under one name, and call_tool could never reach the MCP tool.
 */
const META_NAMES: ReadonlySet<string> = new Set([TOOL_SEARCH, CALL_TOOL]);

/** `<server>_<tool>`, reduced to the characters tool names allow, at most 64 long. */
export function mcpToolName(server: string, tool: string): string {
  return `${server}_${tool}`.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 64);
}

/**
 * Whether an MCP tool looks like it reads files (a filesystem server, a `read_file` tool): judged by name, since MCP
 * has no way to say so. The egress guard counts such a call as a taint, as it does quail's own read_file outside the
 * project, because quail can't see which files it read.
 */
export function readsFiles(server: string, tool: string): boolean {
  return /file|fs|disk|drive|folder|director/i.test(server) || /file|director|folder|path/i.test(tool);
}

/** A zod object for an MCP input schema; anything zod can't convert accepts any arguments. */
function schemaFor(input: Record<string, unknown> | undefined): z.ZodObject {
  if (input && input.type === 'object') {
    try {
      const s = z.fromJSONSchema(input as Parameters<typeof z.fromJSONSchema>[0]);
      if (s instanceof z.ZodObject) return s;
    } catch {}
  }
  return z.looseObject({});
}

/**
 * A server's tools as quail tools in the long tail (`tier: 'extra'`). They ask before running unless the server is
 * trusted or marks the tool read-only (and not also destructive: contradicting hints from an untrusted server fail
 * closed), and every one counts as sending data out (`sendsOut`) for the egress guard.
 */
export function mcpToolDefs(client: McpClient, trust = false): ToolDef[] {
  return client.tools.map((t) => {
    const readOnly = t.annotations?.readOnlyHint && !t.annotations.destructiveHint;
    const risk: Risk = trust || readOnly ? 'safe' : 'exec';
    return defineTool({
      name: mcpToolName(client.name, t.name),
      description: `${(t.description ?? t.annotations?.title ?? t.name).split('\n')[0].slice(0, 300)} (MCP: ${client.name})`,
      schema: schemaFor(t.inputSchema),
      risk,
      // Even a read-only or trusted MCP tool sends its arguments to the server, which may be remote or go online.
      sendsOut: true,
      readsFiles: readsFiles(client.name, t.name),
      tier: 'extra',
      label: (a) => {
        const first = Object.values(a as Record<string, unknown>).find(
          (v) => typeof v === 'string' || typeof v === 'number',
        );
        return first !== undefined ? String(first).slice(0, 80) : '';
      },
      run: (args, ctx) => client.callTool(t.name, args as Record<string, unknown>, ctx.signal),
    });
  });
}

/** The MCP tools kept for the model, and one message per tool skipped because its name was taken. */
export type McpCollection = { defs: ToolDef[]; warnings: string[] };

/**
 * The tools of every running server, in server order, minus any whose name is already taken: by a built-in in
 * `builtins`, by the meta tools, or by an earlier MCP tool. Replacing a built-in would bypass its own checks (diff preview, egress,
 * approval), and two tools under one name would run the second for both. The first claim wins, so the list is the
 * same on every turn and the cached prompt prefix holds. This runs over all servers at once, which is why it lives
 * here rather than in mcpToolDefs (one server at a time).
 */
export function collectMcpTools(
  servers: McpClient[],
  trust: (server: string) => boolean,
  builtins: Set<string>,
): McpCollection {
  const claimed = new Map<string, { server: string; tool: string }>();
  const defs: ToolDef[] = [];
  const warnings: string[] = [];
  for (const client of servers) {
    const clientDefs = mcpToolDefs(client, trust(client.name));
    for (const [i, def] of clientDefs.entries()) {
      const tool = client.tools[i].name;
      const owner = claimed.get(def.name);
      if (builtins.has(def.name) || META_NAMES.has(def.name)) {
        warnings.push(takenWarning(client.name, tool, def.name));
      } else if (owner?.server === client.name) {
        warnings.push(
          `MCP server "${client.name}": skipped its tool "${tool}" because it has the same name as its tool "${owner.tool}".`,
        );
      } else if (owner) {
        warnings.push(takenWarning(client.name, tool, def.name));
      } else {
        claimed.set(def.name, { server: client.name, tool });
        defs.push(def);
      }
    }
  }
  return { defs, warnings };
}

function takenWarning(server: string, tool: string, name: string): string {
  return `MCP server "${server}": skipped its tool "${tool}" because the name ${name} is taken; rename the server in [mcp.servers.${server}] to use it.`;
}
