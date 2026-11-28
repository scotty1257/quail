import { LspClient } from './lsp/client';
import { installHint, serverFor } from './lsp/servers';

/**
 * A small Language Server Protocol client. One server per language per project, started on first
 * use and kept warm, so go-to-definition, references, hover and diagnostics are exact and fast —
 * for C# that means Roslyn diagnostics from a resident server instead of an msbuild run per edit.
 *
 * This module is the process manager: which servers run, remembering the ones that failed, and killing them all at
 * exit. The wire format is in src/lsp/protocol.ts, the session with one server in src/lsp/client.ts, choosing a
 * server in src/lsp/servers.ts (over the registry in src/lspfind.ts) and formatting in src/lsp/diagnostics.ts.
 */

/** Re-exported for the agent loop's automatic checks. */
export { formatDiagnostics } from './lsp/diagnostics';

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

/** The running client for `file`, starting its server if needed. Rejects with a readable reason when unavailable. */
export function lspFor(cwd: string, file: string, overrides: Record<string, string> = {}): Promise<LspClient> {
  const server = serverFor(file, cwd, overrides);
  if (!server) return Promise.reject(new Error(installHint(file, cwd)));
  const key = `${cwd}\0${server.id}`;
  const failed = failures.get(key);
  if (failed && lspClock.now() - failed.at < LSP_FAILURE_TTL_MS) return Promise.reject(new Error(failed.reason));
  failures.delete(key);
  let p = clients.get(key);
  if (!p) {
    const client = new LspClient(server, cwd);
    spawned.add(client);
    p = client.initialize().then(
      () => client,
      (e: Error) => {
        const reason = `${server.id} language server (${server.command[0]}) failed to start: ${client.dead ?? e.message}${client.stderr ? `\n${client.stderr.trim().split('\n').slice(-3).join('\n')}` : ''}`;
        failures.set(key, { reason, at: lspClock.now() });
        clients.delete(key);
        client.kill();
        throw new Error(reason);
      },
    );
    clients.set(key, p);
  }
  return p.then((c) => {
    if (c.dead) {
      clients.delete(key);
      throw new Error(`${server.id} language server ${c.dead}`);
    }
    return c;
  });
}

/** A started client if one is already up (never starts a server). */
export async function runningLsp(
  cwd: string,
  file: string,
  overrides: Record<string, string> = {},
): Promise<LspClient | undefined> {
  const server = serverFor(file, cwd, overrides);
  const p = server && clients.get(`${cwd}\0${server.id}`);
  return p ? p.catch(() => undefined) : undefined;
}

export function shutdownAll() {
  /** Ask every running server to shut down politely. */
  for (const c of clients.values())
    void c.then(
      (x) => x.shutdown(),
      () => {},
    );
  clients.clear();
}
