/**
 * Which model servers have answered since quail started. A request that can't reach its server says "lost the
 * connection" for one of these, and "starting" for one that was never up: the first message after a cold start used
 * to open with a warning about a connection there had never been.
 */

const seen = new Set<string>();

/** Notes that the server at `address` (a host and port, or Ollama's host) answered. */
export function noteServerSeen(address: string): void {
  seen.add(address);
}

/** Whether the server at `address` has answered since quail started. */
export function serverSeen(address: string): boolean {
  return seen.has(address);
}

/** The address of a server quail runs on this machine. */
export const localAddress = (port: number): string => `127.0.0.1:${port}`;

/** Forgets them all, for tests. */
export function forgetServersSeen(): void {
  seen.clear();
}
