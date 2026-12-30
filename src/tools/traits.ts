/**
 * Tool traits: what kind of thing each tool is, declared on its ToolDef (src/tools/registry.ts) and read by the
 * approval, the egress guard, the permission rules, plan mode, file history and the transcript. This module imports
 * nothing, so security code that must stay off the tool modules (src/settings.ts) can read traits by name.
 */

/**
 * What kind of thing a tool is, beyond the risk of one call: the facts the approval, the egress guard, the permission
 * rules, plan mode, file history and the transcript read about it. Never sent to the model (toOllamaTool leaves it
 * out), so the cached prefix doesn't depend on it. A tool without traits gets UNKNOWN_TRAITS (see traitsOf).
 */
export interface ToolTraits {
  /**
   * What the tool's result shows the model of the files at its `path` argument, as a verb in the egress guard's
   * reason ("read", "listed", "searched", "edited"); undefined when it shows none that way.
   */
  showsPath?: string;
  /**
   * How its `path` argument is read: as a file; as a folder, the project when it has none (grep, list_dir); as a file,
   * or the whole project when it has none (code_nav); or as a file or a folder, nothing when it has none (a tool quail
   * can't see into).
   */
  pathIs: 'file' | 'folder' | 'file-or-project' | 'file-or-folder';
  /** read_file's deny and ask rules cover this tool's path too, so a grep can't read what they block. */
  underReadRules: boolean;
  /**
   * The files a call sends or shows, as the arguments name them, for a tool that takes several and has no `path`
   * (ask_expert). The permission rules judge each as if it were the call's `path` (approvalFor), the question to the
   * owner covers the files they are then (ToolContext.approvedFiles), and the egress guard counts each as read. The
   * arguments can be raw: the guard also scans calls in a saved conversation that never passed validation.
   */
  readsFiles?: (args: Record<string, unknown>) => string[];
  /** Its output lists matches as `path:line:text`, so a match from a secret file shows that secret (grep, code_nav). */
  listsMatches: boolean;
  /** It runs the shell command in its `command` argument: the egress guard reads the command and its output. */
  runsCommand: boolean;
  /**
   * It writes the file at its `path` argument: 'part' edits it (edit_file), 'whole' replaces it (write_file). A
   * successful one marks the turn as edited, which the automatic checks look for.
   */
  writesPath?: 'part' | 'whole';
  /**
   * Whether file history measures a call: by its risk (write and exec calls), or always, since what it changes doesn't
   * show in its risk (task, whose subagent writes with its own calls), or never, since it writes nothing though it asks
   * as a write does (ask_expert, which costs money): what the owner saves while it runs must not count as quail's.
   */
  measured: 'by-risk' | 'always' | 'never';
  /**
   * It asks the heavy model itself (ask_expert). A call that fails or is refused is then no reason for quail to ask that
   * model for help with the turn: it would pay for one more question than the limit the call ran into allows.
   */
  asksHeavy?: boolean;
  /** It runs a subagent, whose requests displace this conversation from the server's cache. */
  runsAgent: boolean;
  /**
   * It can send data off this machine although its risk isn't 'network' (an MCP tool: a remote server, or a local one
   * quail can't see into). The egress guard asks about it once a secret was read.
   */
  sendsOut: boolean;
  /** It reads files quail can't check (an MCP file server): the egress guard counts every call as a taint. */
  readsUnchecked: boolean;
  /**
   * Its exec calls act on the desktop (clicks, keys) rather than run code, so the sandbox's limits don't apply: an
   * unsandboxable project folder and a missing offline sandbox after a taint don't make them ask in auto mode.
   */
  desktopInput: boolean;
  /**
   * Plan mode: 'shown' to the model there (a write or exec call is still refused), 'hidden' there, or 'only' there
   * (exit_plan, which is hidden everywhere else).
   */
  planMode: 'shown' | 'hidden' | 'only';
  /** It writes or ticks the session's plan (plan, exit_plan). */
  touchesPlan: boolean;
  /** Its label starts with the file it touches, so the transcript can make that path a link. */
  labelPath: boolean;
  /**
   * Whether a call with these arguments shows the model only what anyone can look up or work out: a web page, a sum,
   * the weather in a town that was named. The answers after any other call may repeat something of the owner's, so the
   * model that plans an automatic web search isn't shown them (saidSoFar in src/modes/grounding.ts). Absent for a tool
   * whose result may be theirs, and for one nobody thought about (fails closed).
   */
  publicResult?: (args: Record<string, unknown>) => boolean;
  /**
   * Whether a call with these arguments only looks something up: it leaves nothing changed, on this Mac, in quail's own
   * database or anywhere else, whatever its risk says ('safe' covers saving a memory). An unattended run
   * (src/agent/unattended.ts) runs no other call. Absent for a tool that acts, for every MCP tool, and for one nobody
   * thought about (fails closed).
   */
  readsOnly?: (args: Record<string, unknown>) => boolean;
  /**
   * The address a call sends a request to when the model picks it (fetch_url), as it will be asked for. An unattended
   * run opens only one that was there before the model (src/tools/openable.ts). Absent for a tool that asks a service
   * quail names itself.
   */
  opensAddress?: (args: Record<string, unknown>) => string;
  /**
   * It writes only what belongs to the background run itself: its answer, a draft, a question, a wait
   * (src/agent/background.ts). Absent: no.
   */
  runRecord?: boolean;
  /**
   * The pictures its calls give the model may go to a hosted one when the owner has said so (`[share] toolPictures`):
   * they show a page, a drawing or a picture file. Absent for the screen tool, whose pictures show whatever is on this
   * Mac, for every MCP tool, and for one nobody thought about (fails closed).
   */
  sharesPictures?: true;
}

/**
 * The traits of a tool quail knows nothing about, and of every MCP tool: the strictest answer for each question that
 * guards something. It may write (file history measures every call, plan mode hides it), run code (the sandbox's
 * limits apply), send data out (the egress guard asks once a secret was read), read any path argument as a file or
 * a folder (read rules cover it, the egress guard judges it) and run any `command` argument, and its output may list
 * matches. Whether it asks before running is its risk, which every tool declares.
 *
 * Three answers are not the strictest, because they would claim what quail can't know rather than guard against it:
 * `readsUnchecked` (every call a taint) is the MCP file-server heuristic's to set; `writesPath` would run the project's
 * checks on whatever the `path` argument names; `runsAgent` only says the server cache was displaced.
 */
export const UNKNOWN_TRAITS: Readonly<ToolTraits> = Object.freeze({
  showsPath: 'used',
  pathIs: 'file-or-folder',
  underReadRules: true,
  listsMatches: true,
  runsCommand: true,
  writesPath: undefined,
  measured: 'always',
  runsAgent: false,
  sendsOut: true,
  readsUnchecked: false,
  desktopInput: false,
  planMode: 'hidden',
  touchesPlan: false,
  labelPath: false,
});

/**
 * The traits of a tool that only works on quail's own state or the conversation: it reads no path, runs nothing and
 * sends nothing out. Built-in tools spread it and set what they do (see traitsFor).
 */
const PLAIN_TRAITS: Readonly<ToolTraits> = Object.freeze({
  showsPath: undefined,
  pathIs: 'file',
  underReadRules: false,
  listsMatches: false,
  runsCommand: false,
  writesPath: undefined,
  measured: 'by-risk',
  runsAgent: false,
  sendsOut: false,
  readsUnchecked: false,
  desktopInput: false,
  planMode: 'shown',
  touchesPlan: false,
  labelPath: false,
});

/** A built-in tool's traits: PLAIN_TRAITS with what this tool does on top. */
export function traitsFor(own: Partial<ToolTraits>): ToolTraits {
  return Object.freeze({ ...PLAIN_TRAITS, ...own });
}

/** A tool's traits; UNKNOWN_TRAITS for one that declares none, or for no tool at all (fails closed). */
export function traitsOf(tool: { traits?: ToolTraits } | undefined): ToolTraits {
  return tool?.traits ?? UNKNOWN_TRAITS;
}

/** A tool as the registry keeps it: src/tools/registry.ts's ToolDef, seen only for what this module needs. */
interface Registered {
  name: string;
  traits?: ToolTraits;
}

/**
 * Built-in tools by name, as defineTool registers them: for code that has only a name to go on (permission rules, a
 * stored transcript, the transcript's colours). The first tool to take a name keeps it; MCP tools never register. A
 * name that isn't registered (its module not loaded, or no such built-in) gets UNKNOWN_TRAITS, so a missing
 * registration only ever makes quail stricter.
 */
const builtins = new Map<string, Registered>();

/** Register a built-in tool that declares traits, unless its name is taken (see defineTool). */
export function registerBuiltin(tool: Registered) {
  if (tool.traits && !builtins.has(tool.name)) builtins.set(tool.name, tool);
}

/** The registered built-in tool of this name (src/tools/registry.ts's builtinTool gives it its type). */
export function registeredTool(name: string): Registered | undefined {
  return builtins.get(name);
}

/** The registered built-in tools by name, to resolve a name against (resolveToolName). */
export function registeredTools(): ReadonlyMap<string, Registered> {
  return builtins;
}

/** The traits of the built-in tool of this name; UNKNOWN_TRAITS for any other name (fails closed). */
export function traitsByName(name: string): ToolTraits {
  return traitsOf(builtins.get(name));
}
