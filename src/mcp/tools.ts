import { z } from 'zod';
import { CALL_TOOL, TOOL_SEARCH } from '../tools/meta';
import { defineExternalTool, type Risk, type ToolDef, UNKNOWN_TRAITS } from '../tools/registry';
import { headText, inOneLine } from '../util/text';
import { aboutLine } from './about';
import type { McpClient, McpTool } from './client';

/** The resource tools (src/mcp/resources.ts), named here so the collector below can keep their names free. */
export const LIST_RESOURCES = 'list_resources';
export const READ_RESOURCE = 'read_resource';

/**
 * Names the harness adds itself next to the collected tools (the long-tail meta tools and the resource tools), so an
 * MCP tool may not take them: the model would see two tools under one name, and call_tool could reach only one.
 */
const META_NAMES: ReadonlySet<string> = new Set([TOOL_SEARCH, CALL_TOOL, LIST_RESOURCES, READ_RESOURCE]);

/** The longest name a model's API takes for a tool. */
const NAME_LENGTH = 64;

/** `<server>_<tool>`, reduced to the characters tool names allow, at most 64 long. */
export function mcpToolName(server: string, tool: string): string {
  return `${server}_${tool}`.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, NAME_LENGTH);
}

/**
 * Whether an MCP tool looks like it reads files (a filesystem server, a `read_file` tool): judged by name, since MCP
 * has no way to say so. The egress guard counts such a call as a taint, as it does quail's own read_file outside the
 * project, because quail can't see which files it read.
 */
export function readsFiles(server: string, tool: string): boolean {
  return /file|fs|disk|drive|folder|director/i.test(server) || /file|director|folder|path/i.test(tool);
}

/**
 * The same of a tool known only by the name the model called it by (mcpToolName), for a saved conversation whose server
 * isn't here to ask. That name holds the server's and the tool's, but not where one ends, so it is read as both: true
 * for each tool readsFiles says it of, and for some it doesn't (fails closed). So is a name long enough to have been cut.
 */
export function mayReadFiles(name: string): boolean {
  return readsFiles(name, name) || name.length >= NAME_LENGTH;
}

/** Services that search the web and nothing else, by the names their servers go by. */
const WEB_SEARCH_SERVICES = ['brave', 'duckduckgo', 'exa', 'kagi', 'searxng', 'serpapi', 'tavily'];

/** All the words a web search's name may be made of. */
const WEB_SEARCH_WORDS = new Set([
  ...WEB_SEARCH_SERVICES,
  ...['web', 'search', 'websearch', 'news', 'image', 'images', 'video', 'videos', 'fetch', 'advanced', 'mcp', 'server'],
]);

/**
 * Whether an MCP tool, by the name the model called it by, searches the web: its name says so, or names a service that
 * does nothing else, and has no word that could mean something else is searched. `brave_search_bookmarks`,
 * `web_search_history` and any other search (mail, a drive, a chat) may find something of the owner's.
 */
export function searchesWeb(name: string): boolean {
  const words = name
    .replace(/([a-z])(?=[A-Z])/g, '$1_')
    .toLowerCase()
    .split(/[_-]+/);
  const ofTheWeb = words.some((word) => /^web/.test(word) || WEB_SEARCH_SERVICES.includes(word));
  return ofTheWeb && words.some((word) => /search$/.test(word)) && words.every((word) => WEB_SEARCH_WORDS.has(word));
}

type Json = Record<string, unknown>;

const DEFINITIONS_REF = '#/definitions/';

function isJsonObject(v: unknown): v is Json {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/**
 * A copy of `node` with every `$ref` into `#/definitions/` pointing into `#/$defs/` instead. Servers built with
 * zod-to-json-schema send draft-07 refs, which z.fromJSONSchema (draft 2020-12) leaves unresolved, so the parameters
 * would be lost. The input itself is not changed.
 */
function renameDefinitionRefs(node: unknown): unknown {
  if (Array.isArray(node)) return node.map(renameDefinitionRefs);
  if (!isJsonObject(node)) return node;
  return Object.fromEntries(
    Object.entries(node).map(([key, value]) => {
      const isDefinitionRef = key === '$ref' && typeof value === 'string' && value.startsWith(DEFINITIONS_REF);
      return [key, isDefinitionRef ? `#/$defs/${value.slice(DEFINITIONS_REF.length)}` : renameDefinitionRefs(value)];
    }),
  );
}

/**
 * The input schema in the form z.fromJSONSchema reads: a draft-07 `definitions` object becomes `$defs`, merged with
 * any `$defs` already there (which win a name clash), and the refs follow it.
 */
export function draft2020Schema(input: Json): Json {
  const { definitions, ...rest } = input;
  if (!isJsonObject(definitions)) return renameDefinitionRefs(input) as Json;
  const existing = isJsonObject(rest.$defs) ? rest.$defs : {};
  return renameDefinitionRefs({ ...rest, $defs: { ...definitions, ...existing } }) as Json;
}

/** A zod object for an MCP input schema; anything zod can't convert accepts any arguments. */
function schemaFor(input: Json | undefined): z.ZodObject {
  if (input && input.type === 'object') {
    try {
      const s = z.fromJSONSchema(draft2020Schema(input) as Parameters<typeof z.fromJSONSchema>[0]);
      if (s instanceof z.ZodObject) return s;
    } catch {}
  }
  return z.looseObject({});
}

/** Where a schema can have parameters that are not in its own `properties`. */
const MORE_PARAMETERS = [
  '$ref',
  'allOf',
  'anyOf',
  'oneOf',
  'then',
  'else',
  'dependentSchemas',
  'patternProperties',
  'additionalProperties',
];

/**
 * Whether a call of an MCP tool can have a `path`, all that a permission rule's pattern is matched with for one. A
 * schema that doesn't list all its parameters may take it.
 */
export function takesPath({ inputSchema }: McpTool): boolean {
  if (!isJsonObject(inputSchema?.properties) || Object.hasOwn(inputSchema.properties, 'path')) return true;
  return MORE_PARAMETERS.some((key) => !!inputSchema[key]);
}

/**
 * Whether a tool's schema declares parameters that come out of conversion as none, so the model would be offered a
 * tool with no arguments and nothing would say why. Only schemas that name properties count.
 */
function parametersUnreadable(input: unknown): boolean {
  const declared = isJsonObject(input) && isJsonObject(input.properties) ? Object.keys(input.properties) : [];
  return declared.length > 0 && Object.keys(schemaFor(input as Json).shape).length === 0;
}

/** What the model is told an MCP tool does: one line, at most 300 characters of it, and the server it comes from. */
function toolDescription(server: string, t: McpTool): string {
  const about = aboutLine(t.description, t.title, t.annotations?.title, t.name);
  return `${headText(about, 300)} (MCP: ${server})`;
}

/**
 * A server's tools as quail tools in the long tail (`tier: 'extra'`). They ask before running unless the server is
 * trusted or marks the tool read-only (and not also destructive: contradicting hints from an untrusted server fail
 * closed), and every one counts as sending data out (ToolTraits.sendsOut) for the egress guard.
 */
export function mcpToolDefs(client: McpClient, trust = false): ToolDef[] {
  return client.tools.map((t) => {
    const readOnly = t.annotations?.readOnlyHint && !t.annotations.destructiveHint;
    const risk: Risk = trust || readOnly ? 'safe' : 'exec';
    return defineExternalTool({
      server: client.name,
      name: mcpToolName(client.name, t.name),
      description: toolDescription(client.name, t),
      schema: schemaFor(t.inputSchema),
      risk,
      // The strictest traits: quail can't see what an MCP tool does. Even a read-only or trusted one sends its
      // arguments to the server, which may be remote or go online; one that looks like a file server taints every call.
      // A safe one (a trusted server, or a read-only hint) stays shown in plan mode, where it can only look.
      traits: {
        ...UNKNOWN_TRAITS,
        readsUnchecked: readsFiles(client.name, t.name),
        planMode: risk === 'safe' ? 'shown' : 'hidden',
      },
      tier: 'extra',
      label: (a) => {
        const first = Object.values(a as Record<string, unknown>).find(
          (v) => typeof v === 'string' || typeof v === 'number',
        );
        return first !== undefined ? String(first).slice(0, 80) : '';
      },
      run: (args, ctx) =>
        client.callTool(t.name, args as Record<string, unknown>, ctx.signal, undefined, {
          cwd: ctx.cwd,
          seesImages: ctx.canSeeImages ?? false,
        }),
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
          `MCP server "${client.name}": skipped its tool "${inOneLine(tool)}" because it has the same name as its tool "${inOneLine(owner.tool)}".`,
        );
      } else if (owner) {
        warnings.push(takenWarning(client.name, tool, def.name));
      } else {
        claimed.set(def.name, { server: client.name, tool });
        defs.push(def);
        if (parametersUnreadable(client.tools[i].inputSchema)) {
          warnings.push(`${def.name}: its parameters couldn't be read; the model will see none`);
        }
      }
    }
  }
  return { defs, warnings };
}

function takenWarning(server: string, tool: string, name: string): string {
  return `MCP server "${server}": skipped its tool "${inOneLine(tool)}" because the name ${name} is taken; rename the server in [mcp.servers.${server}] to use it.`;
}
