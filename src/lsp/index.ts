import { tooBroadFolder } from '../sandbox';
import { LspClient, type ServerLimits } from './client';
import { installHint, type ResolvedServer, serverFor } from './servers';

/**
 * A small Language Server Protocol client. One server per language per project, started on first
 * use and kept warm, so go-to-definition, references, hover and diagnostics are exact and fast —
 * for C# that means Roslyn diagnostics from a resident server instead of an msbuild run per edit.
 *
 * This module is the process manager: which servers run, remembering the ones that failed, and killing them all at
 * exit. The wire format is in src/lsp/protocol.ts, the session with one server in src/lsp/client.ts, choosing a
 * server in src/lsp/servers.ts (over the registry in src/lsp/find.ts) and formatting in src/lsp/diagnostics.ts.
 */

const clients = new Map<string, Promise<LspClient>>();
/**
 * Why a server failed to start, and when. A failed start is remembered so every edit doesn't respawn a broken server,
 * but only for LSP_FAILURE_TTL_MS: a cold start that timed out once (a big project, a busy machine) is tried again.
 */
const failures = new Map<string, { reason: string; at: number }>();

/** How long a failed start is remembered before quail tries the server again. */
export const LSP_FAILURE_TTL_MS = 60_000;

/** The clock failures are timed with; tests replace `now`. */
export const lspClock = { now: () => Date.now() };
/** Every server process started, held directly: at exit there is no later tick for a promise to resolve in. */
const spawned = new Set<LspClient>();

/** Kill every language server now (synchronously), for quail's shutdown. */
export function killAllLsp() {
  for (const c of spawned) c.kill();
  spawned.clear();
  clients.clear();
}
process.on('exit', killAllLsp);

/**
 * Kill the language servers started for `cwd` and forget their failures, for a session that is done with its folder.
 * Servers are shared by every session in a folder and live until exit, so without this a process that runs many
 * sessions in folders it then deletes (an eval, a bench) keeps one server per folder and never exits.
 */
export function stopLspIn(cwd: string) {
  stopServers(cwd);
  const prefix = `${cwd}\0`;
  for (const map of [clients, failures]) for (const key of map.keys()) if (key.startsWith(prefix)) map.delete(key);
}

/** Kill the servers started for `cwd`: all of them, or those with the registry id `id`. */
function stopServers(cwd: string, id?: string) {
  for (const c of spawned)
    if (c.root === cwd && (id === undefined || c.server.id === id)) {
      c.kill();
      spawned.delete(c);
    }
}

/**
 * A language server that was found but failed to start (or failed recently and is not retried yet), or that quail does
 * not start in this folder. Kept apart from "no server for this file" so code mode can tell the user its checks are off
 * instead of failing silently.
 */
export class LspStartError extends Error {
  constructor(
    /** The server's registry id (`typescript`), or the extension for an [lsp] override of an unknown language. */
    readonly server: string,
    reason: string,
    /** What the owner can do about it. */
    readonly fix = `Install or fix that server, or set [lsp] ${server} = "<command>" (or "off" to stop this notice).`,
  ) {
    super(reason);
  }
}

/** A client for `server` in `cwd`, or the reason why quail starts none there: see serverSandbox in client.ts. */
function newClient(server: ResolvedServer, cwd: string, limits: ServerLimits): LspClient {
  try {
    return new LspClient(server, cwd, limits);
  } catch (e) {
    throw new LspStartError(
      server.id,
      `${server.id} language server was not started: ${(e as Error).message}`,
      `${tooBroadFolder(cwd) ? 'Run quail in a project folder, or set' : 'Set'} [lsp] ${server.id} = "off" to stop this notice.`,
    );
  }
}

/**
 * The running client for `file`, starting its server if needed. Rejects with a readable reason when unavailable.
 *
 * With `isOffline` one that runs already keeps the network it started with, as a background job does
 * (src/agent/egress.ts). With another `isSandboxed` it is stopped for a new one: the setting counts at once.
 */
export async function lspFor(
  cwd: string,
  file: string,
  overrides: Record<string, string> = {},
  { isOffline = false, isSandboxed = true }: ServerLimits = {},
): Promise<LspClient> {
  const server = serverFor(file, cwd, overrides);
  if (!server) throw new Error(installHint(file, cwd));
  const keyWhen = (sandboxed: boolean) => `${cwd}\0${server.id}\0${sandboxed}`;
  const key = keyWhen(isSandboxed);
  const failed = failures.get(key);
  if (failed && lspClock.now() - failed.at < LSP_FAILURE_TTL_MS) throw new LspStartError(server.id, failed.reason);
  failures.delete(key);
  let p = clients.get(key);
  if (!p) {
    clients.delete(keyWhen(!isSandboxed));
    stopServers(cwd, server.id);
    const client = newClient(server, cwd, { isOffline, isSandboxed });
    spawned.add(client);
    p = client.initialize().then(
      () => client,
      (e: Error) => {
        const reason = `${server.id} language server (${server.command[0]}) failed to start: ${client.dead ?? e.message}${client.stderr ? `\n${client.stderr.trim().split('\n').slice(-3).join('\n')}` : ''}`;
        failures.set(key, { reason, at: lspClock.now() });
        clients.delete(key);
        client.kill();
        throw new LspStartError(server.id, reason);
      },
    );
    clients.set(key, p);
  }
  const client = await p;
  if (client.dead) {
    clients.delete(key);
    throw new Error(`${server.id} language server ${client.dead}`);
  }
  return client;
}
