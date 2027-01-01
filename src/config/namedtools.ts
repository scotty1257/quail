import { discoverPlugins } from '../extensions/plugins';
import { TOOL_ALIASES, TOOL_NAMES } from '../llm/toolnames';
import { nearest } from './check';

/*
 * Whether the tools that rules and hooks name exist. A deny rule or a guard hook for a tool nobody has (`Bash(rm *)`,
 * `match = "Edit|Write"`) is valid and does nothing, so whoever wrote it believes in a protection that isn't there.
 * Nothing here shows a name from a file: only quail's own names are suggested.
 */

/** The tools a run can have: quail's own, and those of its MCP servers. */
export interface KnownTools {
  has(name: string): boolean;
  /** How the tools' names of each MCP server start, on or off: `fs_`. The rest is known only while it runs. */
  serverPrefixes(): string[];
  /**
   * Whether a rule's pattern has something to be matched with in a call of this tool (ruleSubject in settings.ts), so
   * `memory(forget*)` is told apart from a rule that can apply. For a server's tool that is its path. True when that
   * isn't known, as before its server has run (noteServerTools).
   */
  takesPattern(name: string): boolean;
}

/**
 * The tools a run with `config` can have. A name that starts with an MCP server's counts (`<server>_<tool>`), also when
 * the server is off: the rule or hook is there for when it is on. So does one of an installed Claude Code plugin.
 * Plugins are read from disk, so only once a name is not one of quail's.
 */
export function knownTools(config: { mcp?: unknown } = {}): KnownTools {
  let prefixes: string[] | undefined;
  const ofServers = () => {
    const plugins = () => discoverPlugins().plugins.flatMap((plugin) => Object.keys(plugin.mcp));
    prefixes ??= [...serverNames(config), ...plugins()].map((name) => `${name.replace(/[^\w-]/g, '_')}_`);
    return prefixes;
  };
  return {
    // Any other character of a server's tool is a _ in its name (mcpToolName): `fs_read ` and `fs_read,fs_write` are none.
    has: (name) => OWN.has(name) || (/^[\w-]+$/.test(name) && ofServers().some((prefix) => name.startsWith(prefix))),
    serverPrefixes: ofServers,
    takesPattern: (name) => (OWN.has(name) ? WITH_PATTERN.has(name) : mayTakePath(name)),
  };
}

/** Whether a server's tool may take a path. Two servers can each have a tool of one name: then one that does counts. */
function mayTakePath(name: string): boolean {
  const known = [...toolsOf.values()].flatMap((tools) => tools.get(name) ?? []);
  return !known.length || known.includes(true);
}

/** The tools of each MCP server when it last started, by the names rules have for them, and whether each takes a path. */
const toolsOf = new Map<string, ReadonlyMap<string, boolean>>();

/** Keeps what a server that has just started said of its tools. It stays when the server stops: its rules do, too. */
export function noteServerTools(server: string, tools: ReadonlyMap<string, boolean>): void {
  toolsOf.set(server, tools);
}

/** Rules and hooks never see call_tool itself, only the tool it runs. */
export const OWN_NAMES = TOOL_NAMES.filter((name) => name !== 'call_tool');
const OWN = new Set(OWN_NAMES);
/** Those with a command, an address, a search, an agent or a file to match a pattern with; test/tool-names.test.ts. */
const WITH_PATTERN = new Set([
  'ask_expert',
  'assistant',
  'code_nav',
  'edit_file',
  'fetch_url',
  'generate_image',
  'grep',
  'list_dir',
  'mail',
  'read_file',
  'run_command',
  'task',
  'view3d',
  'web_search',
  'write_file',
]);
/** The most wrong names a suggestion is looked for: a cloned repo's file could hold tens of thousands. */
const MAX_SUGGESTED = 50;

function serverNames({ mcp }: { mcp?: unknown }): string[] {
  const servers = typeof mcp === 'object' && mcp !== null ? (mcp as { servers?: unknown }).servers : undefined;
  return typeof servers === 'object' && servers !== null ? Object.keys(servers) : [];
}

/** The tool of quail's that a name was probably meant to be: another harness's name for it, or a slip. */
function meantTool(name: string): string | undefined {
  const lower = name.toLowerCase();
  if (OWN.has(lower)) return lower;
  if (Object.hasOwn(TOOL_ALIASES, lower)) return TOOL_ALIASES[lower];
  // Two slips in a name of four letters could be any other name.
  return name.length > 4 ? nearest(name, OWN_NAMES) : undefined;
}

/** The tools `names` were probably meant to be, each once. */
export function meantTools(names: string[]): string[] {
  return [...new Set(names.slice(0, MAX_SUGGESTED).flatMap((name) => meantTool(name) ?? []))];
}

/**
 * Which of the tools named in the rules of one list don't exist, by their place in it from 1, and what to write instead.
 * `named` has undefined for a rule that names none. Rules compare names exactly, so only a `*` alone stands for tools.
 */
export function unknownTools(named: (string | undefined)[], tools: KnownTools): { numbers: number[]; advice: string } {
  const isWrong = (name: string | undefined) =>
    name !== undefined && name !== '*' && (name.includes('*') || !tools.has(name));
  const numbers = named.flatMap((name, i) => (isWrong(name) ? [i + 1] : []));
  const meant = meantTools(numbers.map((n) => named[n - 1] as string));
  const advice = meant.length
    ? `Did you mean ${meant.join(', ')}?`
    : 'Write its exact name, such as run_command, or <server>_<tool> for a tool of one of your MCP servers; * alone means every tool.';
  return { numbers, advice };
}
