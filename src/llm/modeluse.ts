/**
 * The order in which this process sent requests to each local model, per Ollama server. It tells a model reload that
 * quail caused itself (a heavy handover, a fast-model call for a title or the memory judge, an embedding, a warmup)
 * from one another program caused. Every such request goes through chatStream, embed or warmup in client.ts, which
 * note it here; unloads are not uses. Process-wide on purpose: background jobs and subagents share the GPU too.
 */

let clock = 0;
const uses = new Map<string, Map<string, number>>();

/** Record that quail is sending a request to `model` on `host`. */
export function noteModelUse(host: string, model: string): void {
  let byModel = uses.get(host);
  if (!byModel) uses.set(host, (byModel = new Map()));
  byModel.set(model, ++clock);
}

/** A point in the use order: models noted after it are "used since" it. */
export function modelUseClock(): number {
  return clock;
}

/** When quail last sent a request to `model` on `host`; undefined if it never did in this process. */
export function lastModelUse(host: string, model: string): number | undefined {
  return uses.get(host)?.get(model);
}

/** The models quail sent a request to on `host` after `since`. */
export function modelsUsedSince(host: string, since: number): string[] {
  return [...(uses.get(host) ?? [])].filter(([, at]) => at > since).map(([m]) => m);
}
