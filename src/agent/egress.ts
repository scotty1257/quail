import { createHash } from 'node:crypto';
import { type BigIntStats, closeSync, constants, fstatSync, openSync, readSync, statSync } from 'node:fs';
import type { Message, ToolCall } from 'ollama';
import type { Config } from '../config';
import { effectiveMcpServers, startedServerUrls } from '../extensions/mcpservers';
import { resolveToolName } from '../llm/toolnames';
import { READ_RESOURCE, resourceReadTaint } from '../mcp/resources';
import { LIST_RESOURCES, mayReadFiles } from '../mcp/tools';
import type { Viewer3d } from '../model3d/viewer';
import { inOneLook, realTarget, resolvePath } from '../pathutil';
import {
  commandNetworkReason,
  commandReadTaint,
  commandRunsCode,
  mayDelete,
  takesScreenPicture,
} from '../tools/classify';
import { type EnvValues, envValueIn, envValues } from '../tools/envvalues';
import {
  builtinTool,
  type Destination,
  type Risk,
  savedArgs,
  type ToolDef,
  type ToolTraits,
  traitsOf,
} from '../tools/registry';
import { SCREEN_TOOL, screenReadTaint } from '../tools/screen';
import { type Reads, readsOf, readTaintReason, secretReadReason } from '../tools/sensitive';
import { listJobs } from '../tools/shell';
import { SKILL_TOOL } from '../tools/skill';
import { registeredTools } from '../tools/traits';
import { VIEW3D_TOOL, view3dReadTaint } from '../tools/view3d';
import { canonicalArguments, unwrapCall } from './callargs';
import { ranTool, refusedAs, storedResults } from './storedcall';
import { wasInterrupted, wasUnknownTool } from './toolcall';

/**
 * The egress guard: once a conversation has read a secret, every call that can send data off the machine asks the
 * human, even in auto mode and under an allow rule. A prompt injection in a web page or a file could otherwise have
 * the model read ~/.zshrc and post it somewhere in the next step, with nobody looking, because network tools run
 * without asking by default (`autoApproveNetwork`).
 *
 * An ordinary file outside the project (`~/notes.txt`, `/etc/hosts`) is no secret, and is kept apart from one (Reads):
 * where a file is says little of what is in it, and nearly every long task looks outside its folder once, so counting
 * it as a secret made auto mode ask about every web search from then on. It counts in three places:
 * - A call that reads one and can send it out in one go (`curl -d @../notes.txt …`) asks, that call alone (Egress).
 * - The conversation doesn't move to a model elsewhere that its owner didn't choose (Session.sendsOutTo).
 * - With nobody there to ask, it counts as a secret does (EgressPolicy.egressTaint, unattended.ts).
 * A system temp folder isn't outside the project for any of them: what is there is nobody's (inTempFolder).
 *
 * Commands that may run code quail can't read (`node x.js`, `npm run x`, `make`) can send out too, but once tainted
 * every command that runs without asking runs in the sandbox with the network off (sandbox.ts `offline`), so a script
 * edited to post the secret fails instead of sending it. Where that sandbox works, such a command is approved as any
 * other (auto mode runs it); where it doesn't, or when it would ask anyway (approved by hand, it runs online), it asks
 * as a network call (see sendsOnlyThroughCode).
 *
 * The taint belongs to the conversation, not the process: a subagent shares its parent's guard (its report carries
 * what it read), /clear and a new session reset it, it is saved with the session and restored on /resume, and a
 * resumed or mode-switched conversation is scanned again. It stays for the rest of the conversation, through
 * compaction too: a summary can carry a secret it read, and "until the content is gone" can't be checked, so the
 * simple rule is also the safe one.
 *
 * A page of the browser tool where the owner may be signed in is a private read as well, but one that names its site:
 * going on there tells nobody else, so that alone doesn't ask (readPage, taintBeside). A further site asks once, and
 * the yes then holds for all the browser does there, until the conversation is closed. Everything else asks as after a
 * secret. The sites are saved with the conversation, the yes isn't.
 *
 * The taint lives here and in the approval inputs, never in the system prompt or tool schemas (the cache prefix).
 *
 * What it doesn't cover:
 * - Background jobs and language servers started before the taint keep the network they started with. Where commands
 *   have no sandbox, a language server has the network after it too.
 * - A script that reads a secret itself (`node x.js` opening ~/.ssh) is never seen as a read; only what quail's tools,
 *   the command line and attachments show the model counts.
 * - With localhost allowed (no known local service, see sandbox.ts), other services listening there stay reachable,
 *   and one of them could forward data out.
 * - Environment variables count by name (KEY, TOKEN, SECRET, PASS, CRED, AUTH), so a secret under another name doesn't.
 * - Without the offline sandbox (sandbox off, not macOS, a project folder that is too broad), every command that runs
 *   code asks instead, and configured checks are skipped rather than run online. With the sandbox off or not on macOS, a
 *   command that only reads still runs unasked and online, and so does a program that an earlier command had git start
 *   for it (core.fsmonitor). In a folder that is too broad it is offline, as it has a sandbox there (readingProfile).
 */

/** How many files EgressGuard remembers writing; the oldest go first. */
const OWNED_LIMIT = 50;

/** The largest file EgressGuard reads back to compare with what write_file wrote; a bigger one is never owned. */
const OWNED_MAX_BYTES = 1024 * 1024;

/**
 * What write_file left in a file: which file it is, and a hash of its content. `stamp` is the file's size, mtime and
 * ctime (nanoseconds) when the hash was last checked: while it is unchanged the content is too, so owns() needn't read
 * the file again. ctime is in the stamp because no unprivileged process can set it back, unlike mtime (`touch -d`),
 * so a file whose content changed never matches an old stamp.
 */
interface WrittenFile {
  dev: number;
  ino: number;
  sha256: string;
  stamp: string;
}

/** A file's size, mtime and ctime as one comparable string (see WrittenFile.stamp). */
const stampOf = (st: BigIntStats) => `${st.size}:${st.mtimeNs}:${st.ctimeNs}`;

/** The stamp of the regular file with one link at a real path, or undefined. */
function stampNow(real: string, was: WrittenFile): string | undefined {
  try {
    const st = statSync(real, { bigint: true });
    if (!st.isFile() || st.nlink !== 1n || Number(st.dev) !== was.dev || Number(st.ino) !== was.ino) return;
    return stampOf(st);
  } catch {
    return;
  }
}

const sha256 = (data: string | Buffer) => createHash('sha256').update(data).digest('hex');

/**
 * The file at a real path as it is now, when it is a regular file of at most OWNED_MAX_BYTES with no other hard link,
 * read through one descriptor so the stat and the content belong to the same file. Undefined for anything else (a
 * folder, a FIFO, a device, a missing or bigger file).
 */
function writtenFileNow(real: string): WrittenFile | undefined {
  let fd: number | undefined;
  try {
    fd = openSync(real, constants.O_RDONLY | constants.O_NONBLOCK); // a FIFO put there since would block the open
    const st = fstatSync(fd, { bigint: true });
    if (!st.isFile() || st.nlink !== 1n || st.size > OWNED_MAX_BYTES) return;
    const buf = Buffer.alloc(Number(st.size) + 1);
    let size = 0;
    for (let n = 1; n > 0 && size < buf.length; size += n) n = readSync(fd, buf, size, buf.length - size, size);
    if (size > st.size) return; // it grew while being read
    // Stat again: a write during the read changes the stamp, and the next owns() then reads afresh.
    const after = fstatSync(fd, { bigint: true });
    const stamp = stampOf(after) === stampOf(st) ? stampOf(st) : '';
    return { dev: Number(st.dev), ino: Number(st.ino), sha256: sha256(buf.subarray(0, size)), stamp };
  } catch {
    return;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

/** Host names that mean this machine. */
const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '[::1]', '0.0.0.0']);

/**
 * The localhost ports of services quail talks to that can send data off the machine: the model server (an Ollama
 * cloud model or a proxy forwards the prompt), local OpenAI-compatible providers, SearXNG, and HTTP MCP servers (from
 * config.toml and from enabled Claude Code plugins). The
 * offline sandbox must not reach them (see sandbox.ts offlineRules).
 */
export function localServicePorts(config: Config): number[] {
  const urls = [
    config.host,
    config.web?.searxngUrl,
    ...Object.values(config.providers ?? {}).map((p) => p?.baseUrl),
    // Plugin servers count too; turned-off ones stay in, since a service on that port may still be running.
    ...effectiveMcpServers(config).map((s) => s.cfg.url),
    // And those no list has any more, which an open conversation may still use.
    ...(config.pastServerUrls ?? []),
    ...startedServerUrls(),
  ];
  const ports = new Set<number>();
  for (const raw of urls) {
    if (!raw) continue;
    let url: URL;
    try {
      url = new URL(raw);
    } catch {
      continue;
    }
    if (!LOCAL_HOSTS.has(url.hostname) && !url.hostname.startsWith('127.')) continue;
    ports.add(Number(url.port) || (url.protocol === 'https:' ? 443 : 80));
  }
  return [...ports].sort((a, b) => a - b);
}

/** A string argument that names a path rather than plain text: absolute, from home, or climbing out with `..`. */
const PATH_LIKE = /^(\/|~(\/|$)|\.\.(\/|$))/;

/** What callTaint needs to know besides the call. */
export interface TaintContext {
  cwd: string;
  /** Leave out an ordinary file outside the project (see callReads). */
  secretsOnly?: boolean;
  /** Leave out a file that a command only deletes (see readsBeforeRun). */
  deletesAside?: boolean;
  /** This session's scratch folder (long tool output, paged through with read_file): reading it never taints. */
  scratch?: string;
  /**
   * The tool, when this session has it. Without it (a saved conversation scanned on resume, whose tool this session
   * doesn't declare), the call is judged by the built-in tool of that name and its path-like arguments are checked
   * too; a name quail doesn't define gets UNKNOWN_TRAITS, as an MCP tool does.
   */
  tool?: Pick<ToolDef, 'traits' | 'readTaint'>;
  /** Whether this conversation wrote the file at a real path itself and nothing changed it since (EgressGuard.owns). */
  owns?: (real: string) => boolean;
  /** The conversation's 3D viewer: which part a view3d call other than open looked at (see view3dReadTaint). */
  viewer3d?: Viewer3d;
}

/**
 * What one tool call put in front of the model that is more than the project, as a phrase that follows "this
 * conversation" (`read ~/.zshrc (a secret file)`), or undefined when it read only ordinary project files. Pure
 * apart from looking at the disk, and fed by the same classifiers the read approvals use (sensitive.ts, shell.ts).
 * The call is judged by its tool's traits (ToolTraits). An MCP tool taints when its server looks like a file server
 * (`readsUnchecked`), or when its `command`, its `path` or any path-like string argument names a secret, an
 * environment file or a path outside the project.
 */
export function callTaint(name: string, args: Record<string, unknown>, c: TaintContext): string | undefined {
  const { cwd, scratch, owns, secretsOnly, deletesAside } = c;
  // view3d's reads depend on the part open in the conversation's viewer, which only the context knows; without it
  // (a saved conversation scanned on resume) a call on the open part taints (fails closed).
  if (name === VIEW3D_TOOL) return view3dReadTaint(args, cwd, c.viewer3d, secretsOnly);
  const traits = traitsOf(c.tool ?? builtinTool(name));
  if (traits.readsFiles) return filesTaint(traits.readsFiles(args), c);
  // A tool quail can't see into (UNKNOWN_TRAITS, an MCP tool's) is judged every way below; any other by its own way.
  const opaque = traits.pathIs === 'file-or-folder';
  if (traits.runsCommand) {
    const read =
      typeof args.command === 'string'
        ? commandReadTaint(args.command, cwd, { scratch, owns, secretsOnly, deletesAside })
        : undefined;
    if (read || !opaque) return read;
  }
  if (traits.showsPath) {
    const read = pathTaint(name, args, traits, c);
    if (read || !opaque) return read;
  }
  if (c.tool?.readTaint) return c.tool.readTaint(args, cwd, secretsOnly);
  // A skill file read in a saved conversation whose skill tool isn't here now: quail can't see what it was
  // (fails closed).
  if (name === SKILL_TOOL && !c.tool && typeof args.file === 'string' && args.file.trim())
    return `read ${args.file} through the skill tool, which quail can't check now`;
  // A screen read in a saved conversation opened where the screen tool isn't declared (ask mode) still counts.
  if (name === SCREEN_TOOL && !c.tool) return screenReadTaint(args);
  // Likewise an MCP resource read whose server isn't connected now.
  if (name === READ_RESOURCE && !c.tool) return resourceReadTaint(args);
  if (traits.readsUnchecked) return `used ${name}, a tool that reads files quail can't check`;
  if (c.tool && !traits.sendsOut) return;
  for (const value of Object.values(args)) {
    if (typeof value !== 'string' || !PATH_LIKE.test(value)) continue;
    const read = readTaintReason(resolvePath(cwd, value), cwd, { search: true, scratch, secretsOnly });
    if (read) return `passed ${read} to ${name}`;
  }
}

/**
 * What one tool call read (callTaint): a secret, or else an ordinary file outside the project; and whether it took a
 * picture of the screen. The disk is looked at once for all: a here-doc of 10 KB took a second otherwise.
 */
export const callReads = (name: string, args: Record<string, unknown>, c: TaintContext): Reads => ({
  ...inOneLook(() => readsOf((secretsOnly) => callTaint(name, args, { ...c, secretsOnly }))),
  ...callTookScreen(name, args, c),
});

/**
 * What counts as read of a call that is about to run, where `found` is what callReads says of it now. Once it has run, a
 * file that it moved away is no longer there to be found (`mv .env x`, `cp .env x && rm .env`). A file that it only
 * deletes doesn't count: nobody saw it, and `rm .env` must not make every web search after it ask.
 */
export function readsBeforeRun(name: string, args: Record<string, unknown>, c: TaintContext, found: Reads): Reads {
  const { command } = args;
  if ((!found.secret && !found.outside) || typeof command !== 'string' || !mayDelete(command)) return found;
  return callReads(name, args, { ...c, deletesAside: true });
}

/** Whether a call ran a command that took a picture of the screen; the `screen` tool's own pictures never go anyway. */
export function callTookScreen(
  name: string,
  args: Record<string, unknown>,
  c: Pick<TaintContext, 'cwd' | 'tool'>,
): Reads {
  const { command } = args;
  if (typeof command !== 'string' || !traitsOf(c.tool ?? builtinTool(name)).runsCommand) return {};
  return takesScreenPicture(command, c.cwd) ? { screen: true } : {};
}

/**
 * A saved call in each way it may have run, all to be judged, since a scan may only ever ask more. History keeps what
 * the model wrote, and `Bash {"cmd": "cat .env"}` read by that name and that key would look harmless. So first under
 * its tool's name, with the arguments the tool was given; the tool is this session's, or the built-in one when this
 * session doesn't declare it. Then under the name it was written with, when that may be an MCP tool's whose server
 * isn't here now: `open_file` is also another name for read_file, and an MCP name always has an underscore
 * (mcpToolName).
 */
function savedCalls(
  call: ToolCall,
  tools: ReadonlyMap<string, ToolDef>,
): { name: string; args: Record<string, unknown> }[] {
  const written = unwrapCall(call.function.name, call.function.arguments);
  const here = resolveToolName(written.name, tools).name;
  const name = tools.has(here) ? here : resolveToolName(written.name, registeredTools()).name;
  const args = canonicalArguments(written.args);
  const tool = tools.get(name) ?? builtinTool(name);
  const calls = (tool ? savedArgs(tool, args) : [args]).map((given) => ({ name, args: given }));
  if (name !== written.name && written.name.includes('_')) calls.push({ name: written.name, args });
  return calls;
}

/**
 * What a loaded conversation may have read through an MCP server that isn't here now, as callTaint's phrase, or
 * undefined. The guard has only ever judged a server's tool by its name (readsFiles), so the name in the call answers
 * as the server would; one that leaves it open counts (fails closed). A name no tool had read nothing.
 */
function absentServerRead(messages: readonly Message[], tools: ReadonlyMap<string, ToolDef>): string | undefined {
  for (const [index, m] of messages.entries()) {
    if (m.role !== 'assistant' || !m.tool_calls?.length) continue;
    const results = storedResults(messages, index);
    for (const [k, call] of m.tool_calls.entries()) {
      if (wasUnknownTool(results[k]?.content ?? '')) continue;
      const read = savedCalls(call, tools).find(
        ({ name }) => !tools.has(name) && !builtinTool(name) && mayReadFiles(name),
      );
      if (read) return `used ${read.name}, which may have read files quail can't check`;
    }
  }
}

/**
 * What a conversation saved as having read nothing did read through an MCP file server, as callTaint's phrase, or
 * undefined. Quail counts such a call as it runs, so a "nothing" beside one was written by an older quail, which opened
 * a conversation with no record while the server was off. Only a result that is a refusal from beginning to end shows
 * that the call didn't run; any other counts, and so does a missing one (fails closed). A server that is here says
 * whether it reads files; any other's tool is judged by its name.
 */
function uncountedServerRead(messages: readonly Message[], tools: ReadonlyMap<string, ToolDef>): string | undefined {
  for (const [index, m] of messages.entries()) {
    const results = storedResults(messages, index);
    for (const [k, call] of (m.tool_calls ?? []).entries()) {
      const result = results[k]?.content;
      if (result !== undefined && (wasInterrupted(result) || refusedAs(call, result))) continue;
      // A server's tool may have another name for one of quail's (`open_file`), so a tool that is here comes first.
      const written = resolveToolName(unwrapCall(call.function.name, call.function.arguments).name, tools).name;
      const here = tools.get(written);
      const name = here ? written : ranTool(call, result);
      if (builtinTool(name)) continue;
      if (here && traitsOf(here).readsUnchecked) return `used ${name}, a tool that reads files quail can't check`;
      if (!here && mayReadFiles(name)) return `used ${name}, which may have read files quail can't check`;
    }
  }
}

/** Whether what a call read depends on the MCP servers running now: a server's own tool, or the list of their files. */
const dependsOnServers = (t: ToolDef) => !builtinTool(t.name) || t.name === LIST_RESOURCES;

/** What a call that takes several files read of them (ToolTraits.readsFiles): the first that must not leave counts. */
function filesTaint(files: string[], { cwd, scratch, owns, secretsOnly }: TaintContext): string | undefined {
  const read = (file: string) => readTaintReason(resolvePath(cwd, file), cwd, { scratch, owns, secretsOnly });
  const found = files.map(read).find((reason) => reason !== undefined);
  return found && `read ${found}`;
}

/**
 * What a call of a tool that shows the model what is at its `path` argument (ToolTraits.showsPath) read there. A
 * folder tool, and code_nav without a path, read the project. A tool quail can't see into has any path judged as a
 * folder, since it may be either.
 */
function pathTaint(name: string, args: Record<string, unknown>, t: ToolTraits, c: TaintContext): string | undefined {
  const given = typeof args.path === 'string';
  const project = t.pathIs === 'folder' || t.pathIs === 'file-or-project';
  const path = given ? (args.path as string) : project ? '.' : undefined;
  if (path === undefined) return;
  const search = t.pathIs === 'folder' || t.pathIs === 'file-or-folder' || !given;
  // A tool that also writes the file (edit_file) shows what was in it before, so only a plain read can rely on the
  // file being the conversation's.
  const owns = t.writesPath ? undefined : c.owns;
  const { scratch, secretsOnly } = c;
  const read = readTaintReason(resolvePath(c.cwd, path), c.cwd, { search, scratch, owns, secretsOnly });
  if (!read) return;
  return t.pathIs === 'file-or-folder' ? `passed ${read} to ${name}` : `${t.showsPath} ${read}`;
}

/** The path at the start of a `path:line:` match line. */
const MATCH_PATH = /^([^:\n]+):\d+[:-]/gm;

/**
 * The path at the start of a line of command output that looks like a search match: `path:line:text` from `grep -rn`
 * or `rg`, and `path:text` from `grep -r`. A line such as `Error: …` matches too, but names no secret file, so it
 * changes nothing.
 */
const COMMAND_MATCH_PATH = /^([^:\n]+):(?:\d+[:-])?/gm;

/** At most this many distinct matched files are checked, so a huge result can't stall the step. */
const MAX_MATCH_FILES = 500;

/**
 * What a search's own output showed, beyond the folder it was asked to search: a match from a secret file or an
 * environment file (`.env:API_KEY=…`) puts that secret in front of the model as surely as reading the file would.
 * callTaint judges the call's path argument; this reads the files the matches came from (ToolTraits.listsMatches).
 * For a tool that runs commands it reads the output's `path:` lines, so `grep -r KEY .` over a project with a `.env`
 * counts as reading it. `tool` is the call's tool; by default the built-in of that name.
 */
export function outputTaint(
  name: string,
  output: string,
  cwd: string,
  tool: Pick<ToolDef, 'traits'> | undefined = builtinTool(name),
): string | undefined {
  const traits = traitsOf(tool);
  const pattern = traits.runsCommand ? COMMAND_MATCH_PATH : traits.listsMatches ? MATCH_PATH : undefined;
  if (!pattern) return;
  const seen = new Set<string>();
  for (const m of output.matchAll(pattern)) {
    const path = m[1].trim();
    if (seen.has(path)) continue;
    if (seen.size >= MAX_MATCH_FILES) break;
    seen.add(path);
    const secret = secretReadReason(resolvePath(cwd, path), cwd);
    if (secret) return `saw a match from ${secret}`;
  }
}

/** The tool that shows what a background command printed. */
const JOBS_TOOL = 'jobs';

/** Whether a call's output is what a command printed: a tool that runs commands, or the output of background ones. */
const showsCommandOutput = (name: string, tool: Pick<ToolDef, 'traits'> | undefined) =>
  traitsOf(tool).runsCommand || name === JOBS_TOOL;

/** What is known before a command runs, for printedTaint. */
export interface BeforeRun {
  /** What the project's environment files hold now, and for background commands also as each one started. */
  values: EnvValues[];
  /** What the command's own words read (callTaint), when the look at the files wasn't finished. */
  words?: string;
}

/**
 * Looks at the project's environment files before a call runs; nothing for a call that printedTaint leaves out. When
 * the look runs out of time, the words of the command are judged now: what they name may be gone after the run.
 */
export async function lookBefore(name: string, args: Record<string, unknown>, c: TaintContext): Promise<BeforeRun> {
  if (!showsCommandOutput(name, c.tool ?? builtinTool(name))) return { values: [] };
  const { values, isComplete } = await envValues(c.cwd);
  const started = name === JOBS_TOOL ? listJobs(c.cwd).flatMap((job) => job.envAtStart ?? []) : [];
  return { values: [values, ...started], words: isComplete ? undefined : callReads(name, args, c).secret };
}

/**
 * The environment file that what a command printed shows (envValueIn), however the command named it, as callTaint's
 * phrase. The files are looked at as they are now and as they were `before` the command, which may have removed one
 * (`cat "$f"; rm "$f"`). Undefined for a call that runs no command.
 */
export async function printedTaint(
  name: string,
  output: string,
  cwd: string,
  tool: Pick<ToolDef, 'traits'> | undefined = builtinTool(name),
  before: BeforeRun = { values: [] },
): Promise<string | undefined> {
  if (!showsCommandOutput(name, tool)) return;
  const known = before.words ?? before.values.map((values) => envValueIn(output, values)).find(Boolean);
  return known ?? envValueIn(output, (await envValues(cwd)).values);
}

/** The command that a user message says was run with `!`: undefined when none was, or quail can't read which. */
function shellRun(content: string): { command?: string } | undefined {
  const shell = content.match(/<user_shell command=("(?:[^"\\]|\\.)*")/);
  if (!shell) return;
  try {
    return { command: JSON.parse(shell[1]) };
  } catch {
    return {};
  }
}

/** Whether the owner took a picture of the screen with `!`. */
function userTookScreen(content: string, cwd: string): Reads {
  const command = shellRun(content)?.command;
  return command !== undefined && takesScreenPicture(command, cwd) ? { screen: true } : {};
}

/**
 * What a user message brought in: files and folders attached with `@` (the `<attached_files>` block expandMentions
 * writes), images (the `[image: <path>]` markers extractImages and attachImageMentions leave) and a command run with
 * `!` (shellContext), by its words: what it printed was judged as it ran (printedTaint). The user chose them, but a
 * secret in the context is just as easy to send out afterwards. `secretsOnly` leaves out an ordinary file outside the
 * project (readsOf).
 */
export function userTaint(content: string, cwd: string, secretsOnly?: boolean): string | undefined {
  const shell = shellRun(content);
  if (shell) {
    const { command } = shell;
    const read =
      command === undefined ? 'ran a command quail could not read' : commandReadTaint(command, cwd, { secretsOnly });
    if (read) return read;
  }
  for (const m of content.matchAll(/\[image: ([^\]\n]+)\]/g)) {
    const read = readTaintReason(resolvePath(cwd, m[1]), cwd, { secretsOnly });
    if (read) return `had ${read} attached`;
  }
  const attached = content.match(/<attached_files>[\s\S]*<\/attached_files>/)?.[0];
  if (!attached) return;
  for (const m of attached.matchAll(/<(file|directory) path="([^"]*)">/g)) {
    const read = readTaintReason(resolvePath(cwd, m[2]), cwd, { search: m[1] === 'directory', secretsOnly });
    if (read) return `had ${read} attached`;
  }
}

/**
 * Whether a call can send data off this machine: a network tool, an MCP tool, a network command line, a command that
 * runs code quail can't read, or one that a web page notices (ToolDef.sendsTo).
 */
export function sendsOut(t: ToolDef, args: Record<string, unknown>, risk: Risk): boolean {
  const traits = traitsOf(t);
  if (risk === 'network' || traits.sendsOut || t.sendsTo?.(args) !== undefined) return true;
  if (!traits.runsCommand || typeof args.command !== 'string') return false;
  return !!commandNetworkReason(args.command) || !!commandRunsCode(args.command);
}

/**
 * Whether the only way a call can send data out is code it runs that quail can't read (`swift build`, `node x.js`):
 * a command line with no network in it (commandNetworkReason) whose risk is exec. Run unasked after a taint, such a
 * call runs in the sandbox with the network off, so it can't send anything; only exec calls are sandboxed, hence the
 * risk. A network tool, an MCP tool or a network command is never one (fails closed).
 */
export function sendsOnlyThroughCode(t: ToolDef, args: Record<string, unknown>, risk: Risk): boolean {
  const traits = traitsOf(t);
  if (risk !== 'exec' || traits.sendsOut || !traits.runsCommand || typeof args.command !== 'string') return false;
  return !commandNetworkReason(args.command) && !!commandRunsCode(args.command);
}

/** What a call is judged under (EgressPolicy.callEgress), as callTaint's phrase. */
export interface Egress {
  read: string;
  /** The call itself reads an ordinary file outside the project: it says nothing of the calls after it. */
  thisCall?: boolean;
  /**
   * The further site a browser call goes to after a signed-in page was read: one yes is enough for it, until the
   * conversation is closed. Never after a secret, which every such call asks about.
   */
  covers?: string;
}

/** The approval reason shown for a call that can send out what was read, in the dialog and in a headless refusal. */
export const egressReason = ({ read, thisCall, covers }: Egress) =>
  thisCall
    ? `this call ${read} and can send it out, so it asks first`
    : `this conversation ${read}, so ${covers === undefined ? 'network calls ask' : 'another site asks'} first`;

/** The same for keys and clicks in another app: an address typed into a browser goes out as well. */
export const desktopReason = (taint: string) =>
  `this conversation ${taint}, so typing and clicking in other apps asks first`;

/**
 * Added to a failed command that ran offline because of what was read: why it may have failed, and what to do.
 * `bySetting`: the setting would be enough, which it isn't once private data was read (EgressPolicy.privateTaint).
 */
export const offlineNote = ({ read, thisCall }: Egress, bySetting = true) => {
  const why = thisCall
    ? `this call ${read}, and one that does can't reach the network when it runs without asking`
    : `this conversation ${read}, so commands that run without asking can't reach the network`;
  const ways = [
    ...(thisCall ? [] : ['start over with /clear']),
    ...(bySetting ? ['set [permissions] askNetworkAfterSecrets = false'] : []),
  ];
  const last = ways.length === 2 ? `, ${ways[0]}, or ${ways[1]}` : ways.length === 1 ? `, or ${ways[0]}` : '';
  return `\n[network blocked: ${why}. If this needs the network, ask the user to approve it (they can leave auto mode with shift+tab)${last}.]`;
};

/** The taint of a saved conversation that was compacted before quail saved what it had read (fails closed). */
export const UNKNOWN_COMPACTED = 'was summarized before quail kept track of what it read';

/**
 * A saved phrase about an ordinary file outside the project, by its end: the row holds one phrase and not what kind it
 * is. Conversations were saved with these while such a file still counted as a secret.
 */
const SAVED_OUTSIDE = /\((?:a file|a folder) outside the project\)(?: in view3d| attached| to \S+)?$/;

/**
 * Whether a saved phrase is about a path that quail couldn't follow because it was no path: code or prose, with more
 * between two slashes than a file name and the phrase's own words can have. Such text counted as a secret file once.
 */
const isSavedText = (saved: string): boolean =>
  saved.endsWith("(a path quail can't follow)") && saved.split('/').some((part) => part.length > 300);

/** What a saved phrase says was read; nothing for one that quail wouldn't save now, so the messages alone tell. */
function savedReads(saved: string | null | undefined): Reads | undefined {
  if (!saved || isSavedText(saved)) return;
  return SAVED_OUTSIDE.test(saved) ? { outside: saved } : { secret: saved };
}

/** The taint saved with a command's output while the look at it (printedTaint) is under way (fails closed). */
const NOT_CHECKED = 'ran a command whose output was not checked for secrets before quail closed';

/** The phrase about pages where the owner may be signed in: one site, or all of them in what is saved. */
const pageTaint = (sites: readonly string[]) =>
  `read ${sites.length > 1 ? 'pages' : 'a page'} of ${sites.join(', ')}, where the browser may be signed in`;
const SAVED_PAGES = /^read (?:a page|pages) of (.+), where the browser may be signed in$/;
/** The sites that a saved phrase of pageTaint names. */
const savedPages = (saved: string | null | undefined): string[] => SAVED_PAGES.exec(saved ?? '')?.[1].split(', ') ?? [];

/**
 * One conversation's taint: the first secret it read, and apart from it the pages it read where the owner may be signed
 * in and the first ordinary file outside the project.
 */
export class EgressGuard {
  private firstSecret?: string;
  private firstOutside?: string;
  /** The sites whose signed-in pages it read, in that order. */
  private pages = new Set<string>();
  /** The outputs in the conversation that are still being judged (noteLater). */
  private judging = new Set<Promise<string | undefined>>();
  /** User messages already looked at, by identity (compaction and rewind replace the array, not the objects). */
  private seen = new WeakSet<object>();
  /**
   * Files outside the project this conversation wrote whole with write_file, by real path. Reading one back shows only
   * what the model itself wrote, so it isn't a read outside the project while the file is the same one and its content
   * still hashes the same; a time stamp alone is never enough. A command's own redirections count only on the same
   * line (see commandReadTaint). Never saved: a resumed conversation owns nothing (fails closed).
   */
  private owned = new Map<string, WrittenFile>();

  private screen = false;

  /**
   * A picture file or 3D view would have gone to a hosted model but for the picture of the screen
   * (ToolRunner.mayShowHosted): the owner is to be told, or was. Here, since a subagent shares it and leaves the telling
   * to the conversation that sent it: nobody sees a subagent's notices.
   */
  picturesStay?: 'untold' | 'told';

  /** Another window's turns brought the taint, and the owner has not chosen a model since (Session.secretHeldBack). */
  fromElsewhere = false;

  private money = false;

  /**
   * Whether the conversation has read the owner's money records (Session.holdsMoney). Not part of the taint, which
   * `askNetworkAfterSecrets = false` lifts: nothing lifts this but a new conversation. Here, since a subagent and the
   * conversation in another mode share it.
   */
  get holdsMoney(): boolean {
    return this.money;
  }

  /** From here on the conversation holds money records, whatever is cut from it or summarised. */
  holdMoney() {
    this.money = true;
  }

  /**
   * The conversation was opened from a row that didn't say what it had read. Its messages have been judged since, but
   * nobody counted its calls as they ran.
   */
  private unrecorded = false;

  /** The secret that tainted the conversation, or else a signed-in page: calls that can send data out ask from then on. */
  get taint(): string | undefined {
    return this.taintBeside(true);
  }

  /** The secret it read. Only this one ends the search for others: a page and an outside file say nothing of those. */
  get secret(): string | undefined {
    return this.firstSecret;
  }

  /** The first ordinary file outside the project that it read. */
  get outside(): string | undefined {
    return this.firstOutside;
  }

  /** Whatever it read that is more than the project: none of it moves to a model elsewhere unasked. */
  get anyRead(): string | undefined {
    return this.taint ?? this.firstOutside;
  }

  /** Record that it read a page of a site where the owner may be signed in. */
  readPage(site: string) {
    this.pages.add(site);
  }

  /**
   * The taint for a call that sends something to one site only; `true` for one that can't be told. What was read in
   * that same site is no news to it, and a site with the owner's yes may have the news of others. A secret counts for
   * every call.
   */
  taintBeside(to: Destination | true): string | undefined {
    if (this.firstSecret) return this.firstSecret;
    if (to !== true && to.allowed) return;
    const other = [...this.pages].find((page) => to === true || !to.isSame(page));
    return other === undefined ? undefined : pageTaint([other]);
  }

  /** The sites whose signed-in pages it read. */
  get signedIn(): readonly string[] {
    return [...this.pages];
  }

  /**
   * Whether a command in the conversation took a picture of the screen, so that picture files stay here (isShareable).
   * Nothing asks because of it. It isn't saved: a conversation that is opened again finds it in its messages (scan).
   *
   * Known limit: once a summary has taken the place of those messages (/compact), it can't be found there any more.
   */
  get tookScreen(): boolean {
    return this.screen;
  }

  /** Record what was read, a plain phrase being a secret; the first of each is kept, so the reason stays the same. */
  note(read: string | Reads | undefined) {
    const { secret, outside, screen }: Reads = typeof read === 'string' ? { secret: read } : (read ?? {});
    this.firstSecret ||= secret;
    this.firstOutside ||= outside;
    this.screen ||= !!screen;
  }

  /**
   * Record what `judged` finds in output that the conversation holds already. A save meanwhile, such as the one when
   * quail closes, counts the output as a secret (toSave); so does every later one if the judging fails. What is found
   * after a /clear says nothing of the new conversation.
   */
  async noteLater(judged: Promise<string | undefined>): Promise<void> {
    this.judging.add(judged);
    const found = await judged;
    if (this.judging.delete(judged)) this.note(found);
  }

  /**
   * The taint to save with the conversation, '' for none: a resumed one takes that at its word (resume). A secret comes
   * first, then what may turn out to be one, then the signed-in pages, whose sites are all named, then an ordinary file
   * outside the project.
   */
  get toSave(): string {
    if (this.firstSecret || this.judging.size) return this.firstSecret ?? NOT_CHECKED;
    return this.pages.size ? pageTaint(this.signedIn) : (this.firstOutside ?? '');
  }

  /**
   * The taint to save with a copy of the conversation (/fork): null, not known, where the original's wasn't recorded
   * and nothing was found in its messages. The copy is then judged again as it is opened, never taken for clean.
   */
  get toCopy(): string | null {
    return this.toSave || (this.unrecorded ? null : '');
  }

  /**
   * Take up a conversation where it was left, by /resume or in another mode: the taint saved with it, and what its
   * messages show it read. `saved` is SessionInit.egress, and `tools` are this session's.
   *
   * Which MCP servers run now makes no difference to what a conversation read through one. When its taint was saved
   * ('' for none), those calls were counted as they ran, so their tools aren't asked again; only a '' beside a file
   * server's call that did run is not believed (uncountedServerRead). When it wasn't saved, a server that runs now is
   * asked, and any other's call is judged by its name (absentServerRead).
   */
  resume(
    messages: readonly Message[],
    o: { cwd: string; tools: readonly ToolDef[]; saved?: string | null; viewer3d?: Viewer3d },
  ) {
    const recorded = o.saved != null;
    if (!recorded && messages.length) this.unrecorded = true;
    const asked = recorded ? o.tools.filter((t) => !dependsOnServers(t)) : o.tools;
    const tools = new Map(asked.map((t) => [t.name, t]));
    const pages = savedPages(o.saved);
    for (const site of pages) this.readPage(site);
    if (!pages.length) this.note(savedReads(o.saved));
    this.scan(messages, o.cwd, tools, o.viewer3d);
    if (this.secret) return;
    const here = new Map(o.tools.map((t) => [t.name, t]));
    this.note(recorded ? uncountedServerRead(messages, here) : absentServerRead(messages, tools));
  }

  /**
   * Look at messages not seen before. User messages (attachments, `!` commands) always; the tool calls in assistant
   * messages only with `tools`, for a conversation loaded from disk, where quail can't tell which calls ran (a
   * declined one counts too, which only ever asks more). `tools` are this session's, by name. `viewer3d` is the
   * conversation's 3D viewer: view3d calls are judged on the part it has open, or is opening again from the saved
   * scene; with no such part, quail can't tell what they looked at, and they taint (fails closed). The disk is looked
   * at once for all of them (inOneLook): each call's paths are compared with every secret location, and following those
   * again for each took 1.6 s per 1,000 calls.
   */
  scan(messages: readonly Message[], cwd: string, tools?: ReadonlyMap<string, ToolDef>, viewer3d?: Viewer3d) {
    const viewer = viewer3d?.path ? viewer3d : undefined;
    const unseen = messages.filter((m) => !this.seen.has(m));
    inOneLook(() => {
      for (const m of unseen) {
        this.seen.add(m);
        if (m.role === 'user') {
          if (!this.secret) this.note(readsOf((secretsOnly) => userTaint(m.content, cwd, secretsOnly)));
          this.note(userTookScreen(m.content, cwd));
        }
        if (tools && m.role === 'assistant')
          for (const c of m.tool_calls ?? [])
            for (const { name, args } of savedCalls(c, tools)) {
              const context = { cwd, tool: tools.get(name), viewer3d: viewer };
              // The first secret is the one that is kept, so nothing after it needs judging but for the screen.
              this.note(this.secret ? callTookScreen(name, args, context) : callReads(name, args, context));
            }
      }
    });
  }

  /**
   * Remember the file a successful write_file call wrote, when the file now holds exactly `content` (it is checked
   * against the disk, so a tool that changed the text, or anything that wrote in between, leaves it unowned). Only a
   * tool that writes a whole file (ToolTraits.writesPath) counts; `tool` is the call's, by default the built-in of
   * that name.
   */
  wrote(
    name: string,
    args: Record<string, unknown>,
    cwd: string,
    tool: Pick<ToolDef, 'traits'> | undefined = builtinTool(name),
  ) {
    if (traitsOf(tool).writesPath !== 'whole') return;
    if (typeof args.path !== 'string' || typeof args.content !== 'string') return;
    const real = realTarget(resolvePath(cwd, args.path));
    const now = real && writtenFileNow(real);
    if (!real || !now || now.sha256 !== sha256(args.content)) return;
    this.owned.delete(real);
    this.owned.set(real, now);
    if (this.owned.size > OWNED_LIMIT) this.owned.delete(this.owned.keys().next().value as string);
  }

  /** Whether write_file wrote the file at real path `real` and it is still the same file with the same content. */
  owns = (real: string): boolean => {
    const was = this.owned.get(real);
    if (!was) return false;
    if (was.stamp && stampNow(real, was) === was.stamp) return true;
    const now = writtenFileNow(real);
    if (!now || now.dev !== was.dev || now.ino !== was.ino || now.sha256 !== was.sha256) return false;
    was.stamp = now.stamp;
    return true;
  };

  /** A fresh conversation (/clear). */
  reset() {
    this.fromElsewhere = false;
    this.money = false;
    this.screen = false;
    this.picturesStay = undefined;
    this.unrecorded = false;
    this.firstSecret = undefined;
    this.firstOutside = undefined;
    this.pages.clear();
    this.judging.clear();
    this.seen = new WeakSet();
    this.owned.clear();
  }
}
