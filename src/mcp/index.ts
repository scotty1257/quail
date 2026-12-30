import type { Config } from '../config';
import { noteServerTools } from '../config/namedtools';
import { effectiveMcpServers, enabledServerRecord, noteStarted } from '../extensions/mcpservers';
import type { ToolDef } from '../tools/registry';
import { aboutLine } from './about';
import { McpClient } from './client';
import { type PromptCommand, promptCommands } from './prompts';
import { resourceTools } from './resources';
import { collectMcpTools, mcpToolName, takesPath } from './tools';
import { MAX_STARTUP_TIMEOUT_S, type McpServerConfig } from './transport';

/**
 * The session's MCP servers. Servers come from [mcp.servers] in the config and from enabled Claude Code plugins
 * (src/extensions/mcpservers.ts); their tools join the long tail
 * (tool_search / call_tool in code mode), named <server>_<tool>. The client is in src/mcp/client.ts, its stdio and
 * streamable HTTP transports beside it, and the adapter that turns a server's tools into quail tools in
 * src/mcp/tools.ts. Resources reach the model through list_resources and read_resource (src/mcp/resources.ts), and
 * prompts become /<server>:<prompt> commands (src/mcp/prompts.ts).
 */

const clients = new Map<string, McpClient>();
const trusted = new Set<string>();
/** Warnings from starting servers and collecting their tools so far, one line each (shown by /mcp). */
const skipped = new Set<string>();

/** Names of servers whose start (handshake and lists) hasn't finished: none of their tools are offered yet. */
const starting = new Set<string>();

/**
 * Servers switched off while an open conversation still had their tools (see switchMcp), with the settings each runs
 * with. No new conversation gets their tools, and no list shows them; they run until nobody needs them.
 */
const retired = new Map<McpClient, string>();

/** The servers behind each tool mcpTools gave out: a conversation has the tools of every server running then. */
const offeredBy = new WeakMap<ToolDef, McpClient[]>();

function runningClients(): McpClient[] {
  return mcpClients().filter((c) => c.alive && !starting.has(c.name));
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
  const tools = [...defs, ...resourceTools(running, (s) => trusted.has(s))];
  for (const t of tools) offeredBy.set(t, running);
  return tools;
}

/** The /<server>:<prompt> commands of the running servers, for /help, the completer and typed commands. */
export function mcpPromptCommands(): PromptCommand[] {
  return promptCommands(runningClients());
}

/** Every configured server's client, running or not (for /mcp and doctor). */
export function mcpClients(): McpClient[] {
  return [...clients.values()];
}

/** What starting a set of servers did: which came up, which failed and why, and the warnings from listing them. */
export interface McpStart {
  started: string[];
  failed: { name: string; error: string }[];
  warnings: string[];
}

/** What reloadMcp did to each server: started (new or changed), kept running as it was, stopped, or failed to start. */
export interface McpReload {
  started: string[];
  kept: string[];
  stopped: string[];
  failed: { name: string; error: string }[];
}

/**
 * One server as the extensions page shows it. `starting` means its start hasn't finished (a conversation opened now
 * doesn't get its tools). `failed` means it never came up (its start threw); `stopped` means it
 * came up and is no longer running: it exited on its own, or quail stopped it. `error` says why in either case.
 */
export interface McpStatus {
  name: string;
  state: 'starting' | 'running' | 'failed' | 'stopped';
  error?: string;
  tools: number;
  resources: number;
  prompts: number;
  warnings: string[];
  /** The server's own name and version from its initialize reply. */
  server?: string;
}

/** Names of servers whose start threw, so mcpStatus can tell a server that never ran from one that stopped. */
const failedAtStart = new Set<string>();

let exitHookSet = false;

/** The servers worth starting: enabled, and naming a command or a url. */
function enabledServers(servers: Record<string, McpServerConfig>): [string, McpServerConfig][] {
  return Object.entries(servers ?? {}).filter(([, s]) => s && s.enabled !== false && (s.command || s.url));
}

/** How one start ended: up, failed with a reason, or superseded by a later start or reload of the same name. */
type StartOutcome = { ok: true } | { ok: false; error: string } | { superseded: true };

/**
 * Start one server under `name`. A client already under that name is stopped first, so a second start never orphans
 * its process. When a later start or reload replaces this client while it is still starting, its failure is that
 * replacement's doing: it is reported as superseded, not as a failure, and leaves no failed flag on the name.
 */
async function startOne(name: string, cfg: McpServerConfig, timeoutMs: number): Promise<StartOutcome> {
  clients.get(name)?.stop(RESTARTED);
  const c = new McpClient(name, cfg);
  noteStarted(cfg);
  clients.set(name, c);
  configKeys.set(name, serverKey(cfg));
  failedAtStart.delete(name);
  starting.add(name);
  try {
    await c.start(startWait(cfg, timeoutMs));
    noteServerTools(name, new Map(c.tools.map((t) => [mcpToolName(name, t.name), takesPath(t)])));
    return clients.get(name) === c ? { ok: true } : { superseded: true };
  } catch (e) {
    c.error ??= (e as Error).message;
    c.stop();
    if (clients.get(name) !== c) return { superseded: true };
    failedAtStart.add(name);
    return { ok: false, error: c.error };
  } finally {
    if (clients.get(name) === c) starting.delete(name);
  }
}

/**
 * How long one request of a server's start may take: a positive startup_timeout (seconds, at most
 * MAX_STARTUP_TIMEOUT_S, whatever a hand-edited config.toml says) replaces the default wait.
 */
function startWait(cfg: McpServerConfig, timeoutMs: number): number {
  const s = cfg.startup_timeout;
  return typeof s === 'number' && s > 0 ? Math.min(s, MAX_STARTUP_TIMEOUT_S) * 1000 : timeoutMs;
}

/** Start `servers` in parallel: the ones that came up, and the failures in the order they finished. */
async function startAll(servers: [string, McpServerConfig][], timeoutMs: number) {
  const started: string[] = [];
  const failed: { name: string; error: string }[] = [];
  await Promise.all(
    servers.map(async ([name, cfg]) => {
      const r = await startOne(name, cfg, timeoutMs);
      if ('superseded' in r) return;
      if (r.ok) started.push(name);
      else failed.push({ name, error: r.error });
    }),
  );
  return { started, failed };
}

/** The start-up warnings of the running servers plus name clashes between them, recorded in `skipped`. */
function collectWarnings(): string[] {
  // Names clashing between servers are known now; clashes with built-ins depend on the mode, see mcpTools.
  const collected = collectMcpTools(runningClients(), (s) => trusted.has(s), new Set());
  const warnings = [...runningClients().flatMap((c) => c.warnings), ...collected.warnings];
  for (const w of warnings) skipped.add(w);
  return warnings;
}

/** Stops the servers when quail exits; the guard of one that ignores it sees to the SIGKILL (spawnGuarded). */
function stopOnExit() {
  if (exitHookSet) return;
  exitHookSet = true;
  process.once('exit', stopMcp);
}

/**
 * Start every enabled server in [mcp.servers] and in the Claude Code plugins turned on in quail, in parallel, and list
 * their tools. A server that fails to start is reported, not fatal. Call before the first session is created: tools
 * are part of the cached prompt prefix.
 */
export function startMcp(config: Config, timeoutMs = 10_000): Promise<McpStart> {
  return startMcpServersFrom(enabledServerRecord(effectiveMcpServers(config)), timeoutMs);
}

/** startMcp for a record of servers, such as the config's merged with enabled plugins' servers. */
export async function startMcpServersFrom(
  servers: Record<string, McpServerConfig>,
  timeoutMs = 10_000,
): Promise<McpStart> {
  // Before anything is spawned: quitting while a server is still starting must not leave its process running.
  stopOnExit();
  const wanted = enabledServers(servers);
  for (const [name, s] of wanted) if (s.trust) trusted.add(name);
  const { failed } = await startAll(wanted, timeoutMs);
  const warnings = collectWarnings();
  return { started: runningClients().map((c) => c.name), failed, warnings };
}

/**
 * The config of each running server, as a string that is the same for the same settings whatever the key order
 * (keys sorted at every level), so reloadMcp can tell an unchanged server from a changed one. `trust` is part of it:
 * a server that loses trust is restarted, so an open conversation's tools from it, built as trusted, stop working
 * rather than keep running without asking. `enabled` is not: only a server that is on has a key, and switching one off
 * and on again writes `enabled = true` where the key was left out before.
 */
const configKeys = new Map<string, string>();

function serverKey(cfg: McpServerConfig): string {
  const { enabled: _, ...settings } = cfg;
  return JSON.stringify(sortKeys(settings));
}

function sortKeys(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(sortKeys);
  if (!v || typeof v !== 'object') return v;
  return Object.fromEntries(
    Object.keys(v as Record<string, unknown>)
      .sort()
      .map((k) => [k, sortKeys((v as Record<string, unknown>)[k])]),
  );
}

/** Why a client stops when its server is removed from the config, or replaced by new settings. */
const REMOVED = 'removed from the config';
const RESTARTED = 'restarted with new settings; open a new conversation to use them';

/**
 * Bring the running servers in line with `servers` (Restart servers on the extensions page). A server that is running
 * with the same settings is kept, the same client, so open conversations go on using it. One that was removed,
 * changed or is no longer running is stopped with a reason: its calls in flight fail with that reason and later calls
 * get an error result. New and changed ones, and the dead ones, start in parallel. `stopped` names only the removed
 * and changed ones that were running when it stopped them; a dead one restarted is only in `started` (or `failed`).
 * `trusted` and the warnings are rebuilt from the new set. A server switchMcp left running for the open conversations
 * is stopped too.
 */
export async function reloadMcp(servers: Record<string, McpServerConfig>, timeoutMs = 10_000): Promise<McpReload> {
  stopOnExit();
  const wanted = new Map(enabledServers(servers));
  const kept: string[] = [];
  const stopped: string[] = [];
  const toStart: [string, McpServerConfig][] = [];
  for (const [name, c] of clients) {
    const cfg = wanted.get(name);
    if (!cfg) {
      const wasAlive = c.alive;
      c.stop(REMOVED);
      forgetServer(name);
      if (wasAlive) stopped.push(name);
    } else if (c.alive && configKeys.get(name) === serverKey(cfg)) {
      kept.push(name);
    } else {
      if (c.alive) stopped.push(name);
      c.stop(RESTARTED);
      toStart.push([name, cfg]);
    }
  }
  for (const [name, cfg] of wanted) if (!clients.has(name)) toStart.push([name, cfg]);
  stopUnusedMcp([]);
  trusted.clear();
  for (const [name, s] of wanted) if (s.trust) trusted.add(name);
  const { started, failed } = await startAll(toStart, timeoutMs);
  skipped.clear();
  collectWarnings();
  return { started: started.sort(), kept, stopped, failed };
}

/**
 * Bring the servers in line with the switches of the extensions page, for the conversations opened from now on.
 * `servers` are the ones that are on, and `inUse` the tools of the open conversations. Unlike reloadMcp it takes
 * nothing from a running conversation, whose tool list is part of its cached prefix: a server switched off goes on
 * running while one of them has its tools, and one that is on is left as it is, even if its settings changed or it
 * died (Restart servers is for those). Switched on again, a server still running with the same settings is used again
 * instead of started twice.
 */
export async function switchMcp(
  servers: Record<string, McpServerConfig>,
  inUse: Iterable<ToolDef>,
  timeoutMs = 10_000,
): Promise<void> {
  stopOnExit();
  const wanted = new Map(enabledServers(servers));
  for (const [name, c] of clients) {
    if (wanted.has(name)) continue;
    retired.set(c, configKeys.get(name) ?? '');
    forgetServer(name);
  }
  const switchedOn = [...wanted].filter(([name]) => !clients.has(name));
  for (const [name, cfg] of switchedOn) if (cfg.trust) trusted.add(name);
  const toStart = switchedOn.filter(([name, cfg]) => !useAgain(name, cfg));
  stopUnusedMcp(inUse);
  await startAll(toStart, timeoutMs);
  skipped.clear();
  collectWarnings();
}

/** Drops a server from the ones quail runs and shows. Its client is the caller's to stop. */
function forgetServer(name: string): void {
  clients.delete(name);
  configKeys.delete(name);
  failedAtStart.delete(name);
  starting.delete(name);
  trusted.delete(name);
}

/** Takes back a server switched off earlier that still runs with these settings. False when there is none. */
function useAgain(name: string, cfg: McpServerConfig): boolean {
  const key = serverKey(cfg);
  const client = [...retired.keys()].find((c) => c.name === name && c.alive && retired.get(c) === key);
  if (!client) return false;
  retired.delete(client);
  clients.set(name, client);
  configKeys.set(name, key);
  return true;
}

/** Stops the servers that were switched off and that no tool in `inUse` (the open conversations' tools) needs. */
export function stopUnusedMcp(inUse: Iterable<ToolDef>): void {
  if (!retired.size) return;
  const needed = new Set([...inUse].flatMap((t) => offeredBy.get(t) ?? []));
  for (const c of retired.keys()) {
    if (needed.has(c)) continue;
    c.stop(REMOVED);
    retired.delete(c);
  }
}

/** Each server quail knows of, running or not, for the extensions page. */
export function mcpStatus(): McpStatus[] {
  return mcpClients().map((c) => {
    const own = `MCP server "${c.name}"`;
    const server = c.serverInfo?.name
      ? `${c.serverInfo.name}${c.serverInfo.version ? ` ${c.serverInfo.version}` : ''}`
      : undefined;
    const state: McpStatus['state'] = starting.has(c.name)
      ? 'starting'
      : c.alive
        ? 'running'
        : failedAtStart.has(c.name)
          ? 'failed'
          : 'stopped';
    return {
      name: c.name,
      state,
      ...(c.alive || !c.error ? {} : { error: c.error }),
      tools: c.tools.length,
      resources: c.resources.length + c.resourceTemplates.length,
      prompts: c.prompts.length,
      warnings: [
        ...new Set([...c.warnings, ...[...skipped].filter((w) => w.startsWith(own))]),
        ...(c.advice ? [c.advice] : []),
      ],
      ...(server ? { server } : {}),
    };
  });
}

/** Stop every server (close connections, kill child processes) and forget them, so a later start begins clean. */
export function stopMcp() {
  for (const c of [...clients.values(), ...retired.keys()]) c.stop();
  clients.clear();
  retired.clear();
  configKeys.clear();
  failedAtStart.clear();
  starting.clear();
  trusted.clear();
  skipped.clear();
}

/** At most this many tools, and this many prompts, listed per server in /mcp. */
const REPORT_LIMIT = 30;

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
    if (c.advice) lines.push(`  - ⚠ ${c.advice}`);
    for (const t of c.tools.slice(0, REPORT_LIMIT))
      lines.push(
        `  - \`${mcpToolName(c.name, t.name)}\`${t.annotations?.readOnlyHint ? ' (read-only)' : ''} — ${aboutLine(t.description, t.title, t.annotations?.title).slice(0, 90)}`,
      );
    for (const p of promptCommands([c]).slice(0, REPORT_LIMIT))
      lines.push(`  - \`${p.name}\` — ${p.description.slice(0, 90)}`);
  }
  if (skipped.size) lines.push('', ...[...skipped].map((w) => `- ⚠ ${w}`));
  return lines.join('\n');
}
