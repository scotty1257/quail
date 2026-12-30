import { existsSync, readFileSync } from 'node:fs';
import { isDeepStrictEqual } from 'node:util';
import { parse } from 'smol-toml';
import { MAX_STARTUP_TIMEOUT_S, type McpServerConfig } from '../mcp/transport';
import { writePrivateFile } from '../privatefs';
import { lineEnd } from '../util/lineend';
import { headerName, isHeader, tomlKey } from './edit';
import { whyUnreadable } from './unreadable';

/**
 * The names the Extensions page may give a config server: bare TOML keys, so the header is always the plain
 * `[mcp.servers.<name>]` this module knows how to find, and short enough to prefix tool names (`<server>_<tool>`).
 */
export const MCP_SERVER_NAME = /^[A-Za-z0-9_-]{1,32}$/;

/** Names that match MCP_SERVER_NAME but are object-prototype keys, which a parsed config can't hold safely. */
const RESERVED_NAMES = new Set(['__proto__', 'constructor', 'prototype']);

/** The scalar keys of a server block, in the order they are written. */
const SCALAR_KEYS = [
  'command',
  'url',
  'cwd',
  'enabled',
  'trust',
  'inheritEnv',
  'permissions',
  'sandbox',
  'startup_timeout',
] as const;

/** A line-range of the file: `[start, end)`. */
interface Region {
  start: number;
  end: number;
}

/**
 * What is wrong with a server definition, as a sentence for the page, or undefined when it can be written.
 * The checks mirror what the MCP loader needs to start it: exactly one transport, an http(s) url, and text-only
 * args, env and headers (a number in env would be passed to the process as something it never asked for).
 */
export function mcpServerProblem(name: string, cfg: McpServerConfig): string | undefined {
  if (!MCP_SERVER_NAME.test(name)) return 'Name the server with 1 to 32 letters, digits, - or _.';
  if (RESERVED_NAMES.has(name)) return `${name} can't be a server name; pick another.`;
  const hasCommand = cfg.command !== undefined;
  const hasUrl = cfg.url !== undefined;
  if (hasCommand === hasUrl) return 'Give the server either a command to run or a url to reach, not both.';
  if (hasCommand && (typeof cfg.command !== 'string' || !cfg.command.trim())) return 'The command is empty.';
  if (hasUrl && !isHttpUrl(cfg.url)) return 'The url must start with http:// or https://.';
  if (cfg.cwd !== undefined && typeof cfg.cwd !== 'string') return 'The working folder must be text.';
  if (cfg.args !== undefined && !(Array.isArray(cfg.args) && cfg.args.every((a) => typeof a === 'string'))) {
    return 'Every argument must be text.';
  }
  if (cfg.env !== undefined && !isStringRecord(cfg.env)) return 'Every env value must be text.';
  if (cfg.headers !== undefined && !isStringRecord(cfg.headers)) return 'Every header value must be text.';
  for (const key of ['enabled', 'trust', 'inheritEnv', 'sandbox'] as const) {
    if (cfg[key] !== undefined && typeof cfg[key] !== 'boolean') return `${key} must be true or false.`;
  }
  if (cfg.permissions !== undefined && cfg.permissions !== 'quail') {
    return 'permissions can only be "quail", which gives the server the permissions Quail has. Leave it out otherwise.';
  }
  const timeout = cfg.startup_timeout;
  if (timeout !== undefined && !(typeof timeout === 'number' && Number.isFinite(timeout) && timeout > 0)) {
    return 'startup_timeout must be a number of seconds above 0.';
  }
  if (timeout !== undefined && timeout > MAX_STARTUP_TIMEOUT_S) {
    return `startup_timeout is in seconds and can be at most ${MAX_STARTUP_TIMEOUT_S} (10 minutes).`;
  }
  return undefined;
}

function isHttpUrl(url: unknown): boolean {
  if (typeof url !== 'string') return false;
  try {
    const { protocol } = new URL(url);
    return protocol === 'http:' || protocol === 'https:';
  } catch {
    return false;
  }
}

function isStringRecord(v: unknown): v is Record<string, string> {
  return (
    typeof v === 'object' && v !== null && !Array.isArray(v) && Object.values(v).every((x) => typeof x === 'string')
  );
}

/**
 * Add or replace `[mcp.servers.<name>]` in config.toml text and return the new text. Pure: callers write the result.
 *
 * An existing block is replaced from its header through its `[mcp.servers.<name>.*]` sub-tables. Comments directly
 * above the header, and above the next table, survive; comments inside the replaced block are lost, because the
 * block is rewritten from `cfg` rather than edited key by key. A new server is appended at the end of the file.
 *
 * Fails closed: throws for a bad definition (mcpServerProblem), a file that doesn't parse, a server written as an
 * inline table or dotted keys ("edit config.toml by hand"), or a result that doesn't read back as exactly `cfg`
 * with every other table unchanged.
 */
export function setMcpServer(text: string, name: string, cfg: McpServerConfig): string {
  const problem = mcpServerProblem(name, cfg);
  if (problem) throw new Error(problem);
  const before = parseOrThrow(text);
  const { lines, eol } = splitLines(text);
  const region = serverRegion(lines, name, before);
  const block = renderServer(name, cfg);
  let joined: string;
  if (region) {
    lines.splice(region.start, region.end - region.start, ...block);
    joined = lines.join('\n');
  } else {
    const body = lines.join('\n').replace(/\n*$/, '');
    joined = `${body}${body ? '\n\n' : ''}${block.join('\n')}\n`;
  }
  const out = joined.replace(/\n/g, eol);
  const after = parseResult(out, name);
  if (canonical(serversOf(after)[name]) !== canonical(cfg) || !othersUnchanged(before, after, name)) {
    throw new Error(`Couldn't write [mcp.servers.${name}] safely; edit config.toml by hand.`);
  }
  return out;
}

/**
 * Remove `[mcp.servers.<name>]` and its sub-tables from config.toml text. Comments above the header and above the
 * next table are kept. Pure, and fails closed like setMcpServer; a server that isn't in the file throws.
 */
export function removeMcpServer(text: string, name: string): string {
  const before = parseOrThrow(text);
  if (!Object.hasOwn(serversOf(before), name)) throw new Error(`There is no MCP server named ${name} in config.toml.`);
  const { lines, eol } = splitLines(text);
  const region = serverRegion(lines, name, before) as Region;
  lines.splice(region.start, region.end - region.start);
  collapseBlanks(lines, region.start);
  const out = lines.join(eol);
  const after = parseResult(out, name);
  if (Object.hasOwn(serversOf(after), name) || !othersUnchanged(before, after, name)) {
    throw new Error(`Couldn't remove [mcp.servers.${name}] safely; edit config.toml by hand.`);
  }
  return out;
}

/**
 * Write a server to the config file. A missing file is created private; the rewrite is atomic, and when
 * setMcpServer throws nothing is written.
 */
export function saveMcpServer(path: string, name: string, cfg: McpServerConfig): void {
  writePrivateFile(path, setMcpServer(readConfigText(path), name, cfg));
}

/** Remove a server from the config file, with the same safety as saveMcpServer. */
export function removeMcpServerFromFile(path: string, name: string): void {
  writePrivateFile(path, removeMcpServer(readConfigText(path), name));
}

/**
 * The file's lines without their endings, and the ending to write back with. A config saved with CRLF would
 * otherwise leave `\r` on every line, so no header would be recognised; the edit keeps the file's own ending.
 */
function splitLines(text: string): { lines: string[]; eol: string } {
  return { lines: text.replace(/\r\n/g, '\n').split('\n'), eol: lineEnd(text) };
}

const readConfigText = (path: string) => (existsSync(path) ? readFileSync(path, 'utf8') : '');

function parseOrThrow(text: string): Record<string, unknown> {
  const unreadable = whyUnreadable(text);
  if (unreadable) throw new Error(unreadable);
  return parse(text) as Record<string, unknown>;
}

/** Parse an edit's result; a failure here is this module's fault, so it reads as a refusal, not a user error. */
function parseResult(text: string, name: string): Record<string, unknown> {
  try {
    return parse(text) as Record<string, unknown>;
  } catch {
    throw new Error(`Couldn't write [mcp.servers.${name}] safely; edit config.toml by hand.`);
  }
}

function serversOf(parsed: Record<string, unknown>): Record<string, unknown> {
  const mcp = parsed.mcp as { servers?: unknown } | undefined;
  const servers = typeof mcp === 'object' && mcp !== null ? mcp.servers : undefined;
  return typeof servers === 'object' && servers !== null ? (servers as Record<string, unknown>) : {};
}

/**
 * The lines to replace for `name`: from its `[mcp.servers.<name>]` header through its sub-tables, stopping before
 * the blank lines and comments that lead into the next unrelated table. Undefined when the server is new; throws
 * when the parse has it but the file has no such header (an inline table or dotted keys can't be cut out by line).
 */
function serverRegion(lines: string[], name: string, parsed: Record<string, unknown>): Region | undefined {
  const table = `mcp.servers.${name}`;
  const head = lines.findIndex((l) => headerName(l) === table);
  if (head < 0) {
    if (Object.hasOwn(serversOf(parsed), name)) {
      throw new Error(`[mcp.servers.${name}] isn't written as its own table; edit config.toml by hand.`);
    }
    return undefined;
  }
  const ownsHeader = (l: string) => headerName(l)?.startsWith(`${table}.`) === true;
  let end = head + 1;
  while (end < lines.length && !(isHeader(lines[end]) && !ownsHeader(lines[end]))) end++;
  const isComment = (i: number) => lines[i].trim().startsWith('#');
  const isBlank = (i: number) => !lines[i].trim();
  if (end < lines.length) {
    while (end - 1 > head && isComment(end - 1)) end--;
  } else {
    // At the end of the file, comments set apart from the block by a blank line are the user's notes, not the
    // block's: keep them.
    let last = end;
    while (last - 1 > head && isBlank(last - 1)) last--;
    let first = last;
    while (first - 1 > head && isComment(first - 1)) first--;
    if (first < last && first - 1 > head && isBlank(first - 1)) end = first;
  }
  while (end - 1 > head && isBlank(end - 1)) end--;
  return { start: head, end };
}

/** After a cut at `at`, drop the blank lines that would double up with the ones above (or lead the file). */
function collapseBlanks(lines: string[], at: number) {
  const blank = (i: number) => i < lines.length && !lines[i].trim();
  while (blank(at) && (at === 0 || blank(at - 1)) && at < lines.length - 1) lines.splice(at, 1);
  // A cut at the end of the file leaves `…\n\n`; keep a single trailing newline.
  while (lines.length > 1 && blank(lines.length - 1) && blank(lines.length - 2)) lines.pop();
}

/** The block for one server, as lines: scalars, then args, then the env and headers sub-tables. */
function renderServer(name: string, cfg: McpServerConfig): string[] {
  const table = `mcp.servers.${name}`;
  const out = [`[${table}]`];
  for (const key of SCALAR_KEYS) {
    const value = cfg[key];
    if (value !== undefined) out.push(`${key} = ${tomlValue(value)}`);
  }
  if (cfg.args !== undefined) out.push(`args = [${cfg.args.map(tomlString).join(', ')}]`);
  for (const sub of ['env', 'headers'] as const) {
    const record = cfg[sub];
    if (record === undefined) continue;
    out.push(`[${table}.${sub}]`);
    for (const [k, v] of Object.entries(record)) out.push(`${tomlKey(k)} = ${tomlString(v)}`);
  }
  return out;
}

function tomlValue(value: string | number | boolean): string {
  return typeof value === 'string' ? tomlString(value) : String(value);
}

/**
 * A TOML basic string. JSON's escaping is TOML's except for DEL, which TOML forbids raw and JSON leaves alone. A
 * lone surrogate comes out as `\udXXX`, which TOML rejects, so the read-back check refuses it.
 */
function tomlString(s: string): string {
  return JSON.stringify(s).replace(/\u007f/g, '\\u007f');
}

/** JSON with sorted keys and undefined dropped, so a parsed table and the object it was written from compare. */
function canonical(v: unknown): string {
  return JSON.stringify(v, (_k, x) =>
    typeof x === 'object' && x !== null && !Array.isArray(x)
      ? Object.fromEntries(Object.entries(x).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
      : x,
  );
}

/**
 * True when everything except server `name` parses the same before and after. An emptied `mcp.servers` (or `mcp`)
 * counts as absent, so adding the first server or removing the last isn't a change elsewhere.
 */
function othersUnchanged(before: Record<string, unknown>, after: Record<string, unknown>, name: string): boolean {
  return isDeepStrictEqual(withoutServer(before, name), withoutServer(after, name));
}

function withoutServer(parsed: Record<string, unknown>, name: string): Record<string, unknown> {
  const { mcp, ...rest } = parsed;
  if (typeof mcp !== 'object' || mcp === null) return mcp === undefined ? rest : parsed;
  const { servers, ...mcpRest } = mcp as Record<string, unknown>;
  let left: Record<string, unknown> = mcpRest;
  if (typeof servers === 'object' && servers !== null) {
    const { [name]: _gone, ...others } = servers as Record<string, unknown>;
    if (Object.keys(others).length) left = { ...mcpRest, servers: others };
  } else if (servers !== undefined) {
    left = { ...mcpRest, servers };
  }
  return Object.keys(left).length ? { ...rest, mcp: left } : rest;
}
