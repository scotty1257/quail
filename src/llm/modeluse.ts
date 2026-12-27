import type { RemoteModel } from './providers';

/**
 * The order in which this process sent requests to each model, per server (modelServer). It tells a model reload that
 * quail caused itself (a heavy handover, a fast-model call for the memory judge, an embedding, a warmup) from one
 * another program caused. Every such request goes through chatStream, embed or warmup in client.ts, which note it here;
 * unloads are not uses. Process-wide on purpose: background jobs and subagents share the GPU too.
 */

/** One request quail sent: its place in the use order, and when it was sent (ms since the epoch). */
export interface ModelUse {
  seq: number;
  at: number;
}

/**
 * The server that a model's uses are kept under: its provider's address, or Ollama's `host` for a model with no
 * provider (`remote` undefined). A use of a model on one server never explains a reload on another.
 */
export const modelServer = (host: string, remote: RemoteModel | undefined): string => remote?.baseUrl ?? host;

let clock = 0;
const uses = new Map<string, Map<string, ModelUse>>();

/** Record that quail is sending a request to `model` on `host`. */
export function noteModelUse(host: string, model: string, at = Date.now()): void {
  let byModel = uses.get(host);
  if (!byModel) uses.set(host, (byModel = new Map()));
  byModel.set(model, { seq: ++clock, at });
}

/** quail's last request to `model` on `host`; undefined if it never sent one in this process. */
export function lastModelUse(host: string, model: string): ModelUse | undefined {
  return uses.get(host)?.get(model);
}

/** The models quail sent a request to on `host` after the use numbered `since`. */
export function modelsUsedSince(host: string, since: number): string[] {
  return [...(uses.get(host) ?? [])].filter(([, u]) => u.seq > since).map(([m]) => m);
}

/** Every model quail sent a request to on `host` in this process. */
export function modelsUsed(host: string): string[] {
  return [...(uses.get(host)?.keys() ?? [])];
}

/** Forget every use (tests: each starts from a process that has sent nothing). */
export function resetModelUse(): void {
  clock = 0;
  uses.clear();
}
