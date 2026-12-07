import { z } from 'zod';
import { defineTool, type Risk, type ToolDef } from '../tools/registry';
import type { McpClient } from './client';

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
