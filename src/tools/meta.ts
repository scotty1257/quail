import { z } from 'zod';
import { defineTool, type ToolDef, toOllamaTool, traitsFor } from './registry';

/**
 * The long tail of tools, reached without changing the declared tool list (which is part of the cached prefix):
 * - tool_search returns the schemas of matching tools as a tool result — appended to history, so they stay cached;
 * - call_tool(name, arguments) runs one of them. The session unwraps it before permissions, hooks and validation
 *   against the tool's real schema, so it behaves exactly like a direct call. It works on every backend, including
 *   ones whose tool-call parser only accepts tools declared in the request.
 */
export const TOOL_SEARCH = 'tool_search';
export const CALL_TOOL = 'call_tool';

function score(t: ToolDef, words: string[]): number {
  const hay = `${t.name} ${t.description}`.toLowerCase();
  return words.reduce((s, w) => s + (t.name.includes(w) ? 3 : hay.includes(w) ? 1 : 0), 0);
}

function toolSearchTool(extras: ToolDef[]): ToolDef {
  return defineTool({
    name: TOOL_SEARCH,
    description: `Show the parameters of extra tools you can run with call_tool. Extra tools: ${extras.map((t) => t.name).join(', ')}. Empty query = all of them.`,
    schema: z.object({ query: z.string().default('').describe('Words describing what you need, or a tool name') }),
    risk: 'safe',
    traits: traitsFor({ readsOnly: () => true }),
    label: (a) => a.query || 'all',
    run: async ({ query }) => {
      const words = query.toLowerCase().split(/\W+/).filter(Boolean);
      const hits = words.length
        ? extras
            .map((t) => [t, score(t, words)] as const)
            .filter(([, s]) => s > 0)
            .sort((a, b) => b[1] - a[1])
            .map(([t]) => t)
        : extras;
      if (!hits.length)
        return {
          output: `No extra tool matches "${query}". Extra tools: ${extras.map((t) => t.name).join(', ')}.`,
          summary: 'no match',
        };
      const schemas = hits.map((t) => toOllamaTool(t).function);
      return {
        output: `Run these with call_tool({"name": …, "arguments": {…}}):\n${JSON.stringify(schemas, null, 1)}`,
        summary: hits.map((t) => t.name).join(', '),
      };
    },
  });
}

function callToolTool(extras: ToolDef[]): ToolDef {
  return defineTool({
    name: CALL_TOOL,
    description: `Run an extra tool (${extras.map((t) => t.name).join(', ')}). Use tool_search first if you don't know its parameters.`,
    schema: z.object({
      name: z.string().describe('The extra tool to run'),
      arguments: z.record(z.string(), z.unknown()).default({}).describe('Its arguments, as an object'),
    }),
    risk: 'safe', // never runs itself: the session unwraps it into the real tool's call
    traits: traitsFor({}),
    run: async () => ({ output: 'call_tool must be unwrapped by the session', isError: true }),
  });
}

/** Split a mode's tools into the frozen core surface and the long tail (`surface = "all"` keeps everything core). */
export function toolSurface(tools: ToolDef[], surface: 'core' | 'all'): { core: ToolDef[]; extras: ToolDef[] } {
  if (surface === 'all') return { core: tools, extras: [] };
  const extras = tools.filter((t) => t.tier === 'extra');
  if (!extras.length) return { core: tools, extras };
  return { core: [...tools.filter((t) => t.tier !== 'extra'), toolSearchTool(extras), callToolTool(extras)], extras };
}
