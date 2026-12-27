import type { RequestMetrics } from '../llm/backend';
import type { ModelUse } from '../llm/modeluse';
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

const UNIT_MS: Record<string, number> = { ns: 1e-6, us: 1e-3, µs: 1e-3, ms: 1, s: 1000, m: 60_000, h: 3_600_000 };

/**
 * A keep_alive value in milliseconds, read as Ollama reads it: a bare integer is seconds (negative: forever), anything
 * else a Go duration ("30m", "1h30m", "300s"). Undefined when it can't be read.
 */
export function keepAliveMs(k: string): number | undefined {
  const t = k.trim();
  if (/^-?\d+$/.test(t)) return Number(t) < 0 ? Number.POSITIVE_INFINITY : Number(t) * 1000;
  if (t.startsWith('-')) return Number.POSITIVE_INFINITY;
  if (!/^(\d+(\.\d+)?(ns|us|µs|ms|s|m|h))+$/.test(t)) return undefined;
  let ms = 0;
  for (const [, n, , unit] of t.matchAll(/(\d+(\.\d+)?)(ns|us|µs|ms|s|m|h)/g)) ms += Number(n) * UNIT_MS[unit];
  return ms;
}

/** What quail knows about a finished request when deciding why its model reloaded. */
export interface ReloadFacts {
  model: string;
  metrics: RequestMetrics;
  /** The request's index within the turn (0 = the turn's first). */
  step: number;
  /** quail's previous request to this model (src/llm/modeluse.ts), before this one. */
  prevUse?: ModelUse;
  /** When this request was sent (ms since the epoch). */
  sentAt: number;
  /** The keep_alive quail sends for this model. */
  keepAlive: string;
  /** The models quail sent a request to on this model's server after a given use (0: ever). */
  usedSince: (seq: number) => string[];
  /** When the owner last unloaded the model (ms since the epoch), in any quail on this Mac. */
  unloadedAt?: number;
  /** quail started the model's server for this turn. */
  serverStarted?: boolean;
}

/**
 * Why the model reloaded, as far as quail can tell without asking Ollama: undefined when it didn't reload, 'own' when
 * quail used another model on the same server since its previous request to this one (or at all, when it never sent it
 * one: a heavy handover loads a model quail hasn't used yet), when it had to start the model's server, or when the owner
 * unloaded the model after that request, 'ask' when the /api/ps check is worth making, and
 * 'unknown' otherwise. Only a slow reload, not on the turn's first request (that one follows the user's pause, when a
 * reload is normal), on Ollama (llama-server's router reports loads too, but has no /api/ps), and within the model's
 * keep_alive is asked about: past its keep_alive the server unloaded the model on its own, and whatever else is loaded
 * proves nothing.
 */
export function reloadVerdict(f: ReloadFacts): ReloadCause | 'ask' | undefined {
  const m = f.metrics;
  if (!m.reloaded) return undefined;
  if (f.serverStarted || wasUnloaded(f)) return 'own';
  if (f.usedSince(f.prevUse?.seq ?? 0).some((x) => x !== f.model)) return 'own';
  if (!f.prevUse || f.step === 0 || m.loadMs <= SLOW_RELOAD_MS || m.backend !== 'ollama') return 'unknown';
  const keep = keepAliveMs(f.keepAlive);
  if (keep === undefined || f.sentAt - f.prevUse.at >= keep) return 'unknown';
  return 'ask';
}

/** Whether the owner unloaded the model after quail's previous request to it: this one had to load it again. */
const wasUnloaded = ({ prevUse, unloadedAt }: ReloadFacts): boolean =>
  prevUse !== undefined && unloadedAt !== undefined && unloadedAt > prevUse.at;

/**
 * The loaded models quail never sent a request to in this process. `own` holds the models it did use (a fast or heavy
 * model from an earlier turn may still be loaded); an alias name that routes to one of them (a pinned profile's base,
 * which Ollama may list instead of the tag) counts as own too.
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
