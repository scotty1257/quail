import type { RequestMetrics } from '../llm/backend';
import type { TelemetryRecord } from '../telemetry';

export type ReloadCause = NonNullable<TelemetryRecord['reloadCause']>;

/**
 * A reload slower than this, in the middle of a turn, is worth asking Ollama about. Quick reloads (a small model off a
 * warm page cache) cost little; the case this guards against measured 5–14 s per step, once 102 s.
 */
export const SLOW_RELOAD_MS = 2000;

/** How long the /api/ps check may take before it is given up on silently. */
export const PS_TIMEOUT_MS = 1000;

/** Ollama lists an untagged model under ":latest". */
const tagged = (m: string) => (m.includes(':') ? m : `${m}:latest`);

/**
 * Whether quail itself switched models since its previous request to `model`: another model was sent a request after
 * `prevUse` (see src/llm/modeluse.ts), or this is quail's first request to it (a heavy handover loads a model quail
 * hasn't used yet). Then a reload is quail's own doing.
 */
export function ownSwitch(model: string, prevUse: number | undefined, usedSince: (since: number) => string[]): boolean {
  return prevUse === undefined || usedSince(prevUse).some((m) => m !== model);
}

/**
 * Whether a reloaded request is worth the /api/ps check: not the turn's first request (that one follows the user's
 * pause, when a reload is normal), slow, and on Ollama (the only backend that reports loads and has /api/ps).
 */
export function worthAsking(m: RequestMetrics, step: number): boolean {
  return step > 0 && m.reloaded && m.loadMs > SLOW_RELOAD_MS && m.backend === 'ollama';
}

/**
 * The loaded models quail didn't send a request to this turn. `own` holds the models it did use; an alias name that
 * routes to one of them (a pinned profile's base, which Ollama may list instead of the tag) counts as own too.
 */
export function foreignModels(loaded: string[], own: string[], aliases: Record<string, string> = {}): string[] {
  const ours = new Set(own.map(tagged));
  for (const [from, to] of Object.entries(aliases)) if (ours.has(tagged(to))) ours.add(tagged(from));
  return loaded.filter((m) => !ours.has(tagged(m)));
}

/** The user's notice: which model reloaded, how long it took, who else is on the GPU, and the two ways out. */
export function otherProgramNotice(model: string, loadMs: number, foreign: string[]): string {
  return [
    `${model} was reloaded mid-turn (${(loadMs / 1000).toFixed(1)} s): another program is using Ollama with ${foreign.join(', ')}.`,
    'Each step reloads while both run.',
    'Close the other program, or set OLLAMA_MAX_LOADED_MODELS=2 if both fit in memory.',
  ].join(' ');
}
