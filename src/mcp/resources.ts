import { z } from 'zod';
import { joinTwo, type Label, QUAIL_SAID } from '../autonomy/label';
import { defineTool, labelOfServer, type Risk, type ToolDef, type ToolResult, traitsFor } from '../tools/registry';
import { aboutLine } from './about';
import type { McpClient, McpResource, McpResourceTemplate } from './client';
import { LIST_RESOURCES, READ_RESOURCE, readsFiles } from './tools';

/**
 * MCP resources for the model: list_resources and read_resource, two long-tail tools over every running server that
 * declared resources at start. They are added only when such a server exists, and their schemas and descriptions
 * name no server, so the tool list (part of the cached prompt prefix) stays the same from turn to turn.
 */

export { LIST_RESOURCES, READ_RESOURCE };

/** At most this many resources per server in one list_resources answer; the rest are counted. */
const LIST_LIMIT = 100;

/** A server's resources as list_resources needs them. */
type ResourceServer = Pick<
  McpClient,
  'name' | 'hasResources' | 'resources' | 'resourceTemplates' | 'readResource' | 'listResourcesLive'
>;

/** A URI that names a file: the file: scheme, or no scheme at all (a bare path). */
function fileUri(uri: string): boolean {
  const u = uri.trim();
  return /^file:/i.test(u) || !/^[a-z][a-z0-9+.-]*:/i.test(u);
}

/**
 * What a read_resource call put in front of the model that must not leave the machine (a phrase after "this
 * conversation"), or undefined. A file URI, or any resource of a server that looks like a file server, counts: quail
 * can't see which file the server read, so it fails closed as it does for an MCP file tool. The arguments are raw (a
 * saved conversation's calls are scanned too).
 */
export function resourceReadTaint(args: Record<string, unknown>): string | undefined {
  const uri = typeof args.uri === 'string' ? args.uri : '';
  const server = typeof args.server === 'string' ? args.server : '';
  if (!uri) return;
  if (fileUri(uri)) return `read ${uri} through MCP server ${server || '(unknown)'}`;
  if (readsFiles(server, '')) return `read ${uri} from MCP server ${server}, which reads files quail can't check`;
}

/** One `uri — name: description` line. */
function resourceLine(uri: string, r: { name: string; title?: string; description?: string }): string {
  const name = r.title ?? r.name;
  const about = aboutLine(r.description).slice(0, 200);
  return `- ${uri} — ${name}${about ? `: ${about}` : ''}`;
}

/** One server's part of the list_resources answer. */
function serverListing(
  name: string,
  listed: { resources: McpResource[]; templates: McpResourceTemplate[]; error?: string },
): string {
  const { resources, templates, error } = listed;
  const lines = [`${name}:`];
  if (error) lines.push(`(couldn't refresh the list: ${error}; showing the last one)`);
  if (!resources.length && !templates.length) lines.push('(no resources)');
  for (const r of resources.slice(0, LIST_LIMIT)) lines.push(resourceLine(r.uri, r));
  if (resources.length > LIST_LIMIT) lines.push(`… and ${resources.length - LIST_LIMIT} more`);
  if (templates.length) {
    lines.push('Templates (fill the {placeholders}, then pass the URI to read_resource):');
    for (const t of templates) lines.push(resourceLine(t.uriTemplate, t));
  }
  return lines.join('\n');
}

/** The servers a call names (all of them when it names none), or an error result naming the ones there are. */
function pick(servers: ResourceServer[], name: string | undefined): ResourceServer[] | ToolResult {
  if (!name) return servers;
  const found = servers.find((s) => s.name.toLowerCase() === name.trim().toLowerCase());
  if (found) return [found];
  return {
    output: `No MCP server "${name}" offers resources. Servers with resources: ${servers.map((s) => s.name).join(', ')}.`,
    isError: true,
    summary: 'unknown server',
  };
}

/** What the servers a call names say, as a call of one of their tools brings it. A name there isn't reads nothing. */
function broughtFrom(servers: ResourceServer[], name: string | undefined): Label {
  const chosen = pick(servers, name);
  if (!Array.isArray(chosen)) return QUAIL_SAID;
  return chosen.map((s) => labelOfServer(s.name)).reduce(joinTwo);
}

/**
 * The resource tools for these servers, or none when no server declared resources. Both send their arguments to the
 * server (ToolTraits.sendsOut), and a read counts as a taint for the egress guard when it names a file (resourceReadTaint).
 * Listing is 'safe'. Reading is 'safe' too (it is what resources are for) unless it reaches a file through a server
 * that isn't trusted: a file URI, or any URI of a server that looks like a file server, asks first, so an injected
 * instruction can't have the model read ~/.ssh unasked. `trusted` is [mcp.servers.<name>] trust.
 */
export function resourceTools(
  clients: ResourceServer[],
  trusted: (server: string) => boolean = () => false,
): ToolDef[] {
  const servers = clients.filter((c) => c.hasResources);
  if (!servers.length) return [];
  const fileServers = (name: unknown) => {
    const chosen = typeof name === 'string' ? pick(servers, name) : servers;
    return (Array.isArray(chosen) ? chosen : []).filter((s) => readsFiles(s.name, ''));
  };

  const list = defineTool({
    name: LIST_RESOURCES,
    description: 'List the resources (files, records, documents) MCP servers offer. Read one with read_resource.',
    schema: z.object({ server: z.string().optional().describe('Only this MCP server') }),
    risk: 'safe',
    traits: traitsFor({ sendsOut: true }),
    brings: ({ server }) => broughtFrom(servers, server),
    tier: 'extra',
    // A file server's list shows its file names, as list_dir outside the project would.
    readTaint: (args) => {
      const files = fileServers(args.server);
      return files.length ? `listed the files of MCP server ${files[0].name}` : undefined;
    },
    label: (a) => a.server ?? 'all',
    run: async ({ server }, ctx) => {
      const chosen = pick(servers, server);
      if (!Array.isArray(chosen)) return chosen;
      const parts = [];
      for (const s of chosen) parts.push(serverListing(s.name, await s.listResourcesLive(ctx.signal)));
      parts.push('Read one with read_resource({"server": …, "uri": …}).');
      return { output: parts.join('\n\n'), summary: chosen.map((s) => s.name).join(', ') };
    },
  });

  const read = defineTool({
    name: READ_RESOURCE,
    description: 'Read a resource from an MCP server by its URI (from list_resources).',
    schema: z.object({
      server: z.string().describe('The MCP server'),
      uri: z.string().describe('The resource URI'),
    }),
    // The risk depends on the call alone; the schema and description stay the same for the cached prefix.
    risk: ({ server, uri }): Risk => {
      const chosen = pick(servers, server);
      // An unknown server reads nothing: the call answers with the list of servers.
      if (!Array.isArray(chosen)) return 'safe';
      const name = chosen[0].name;
      if (trusted(name)) return 'safe';
      return fileUri(uri) || readsFiles(name, '') ? 'exec' : 'safe';
    },
    traits: traitsFor({ sendsOut: true, planMode: 'hidden' }),
    brings: ({ server }) => broughtFrom(servers, server),
    tier: 'extra',
    readTaint: (args) => resourceReadTaint(args),
    label: (a) => a.uri,
    run: async ({ server, uri }, ctx) => {
      const chosen = pick(servers, server);
      if (!Array.isArray(chosen)) return chosen;
      return chosen[0].readResource(uri, ctx.signal);
    },
  });

  return [list, read];
}
