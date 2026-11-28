import { arch, cpus, platform, totalmem } from 'node:os';
import type { Config } from '../config';
import { backendFor } from '../llm/client';

/* The shape of a bench result file (bench/results/*.json), and the header every run writes first. */

/** One replayed request. */
export interface ReplayTurn {
  /** Index of the assistant message this request produced in the original session. */
  at: number;
  kind: 'user' | 'tool' | 'compaction';
  promptTokens: number;
  cachedTokens: number;
  evaluatedTokens: number;
  /** Prompt tokens added since the previous request (new content this turn). */
  newTokens: number;
  /** Evaluated tokens beyond the new content: > 0 means part of the old prefix was re-processed. */
  excess: number;
  prefillMs: number;
  wallMs: number;
  reloaded: boolean;
}

/** One fixture's forced replay. */
export interface FixtureResult {
  fixture: string;
  turns: ReplayTurn[];
  wallMs: number;
  prefillMs: number;
  /** Requests where most of the previous prompt was re-processed. */
  fullReprocesses: number;
  reloads: number;
  /** Requests that re-processed more of the old prefix than the tolerance allows (where, by `at`). */
  prefixMisses: number[];
}

/** Sums and ratios over a set of requests. */
export interface Totals {
  wallMs: number;
  prefillMs: number;
  /** prefillMs / wallMs */
  prefillShare: number;
  /** cached / prompt over all requests */
  reuse: number;
  /** cached / prompt over tool turns (not user turns, not compactions) */
  toolReuse: number;
  userReuse: number;
  reloads: number;
  fullReprocesses: number;
  prefixMisses: number;
  requests: number;
}

/** One live task's outcome and what it cost. */
export interface LiveTaskResult {
  task: string;
  pass: boolean;
  wallMs: number;
  requests: number;
  promptTokens: number;
  cachedTokens: number;
  prefillMs: number;
  decodeMs: number;
  reasoningTokens: number;
  decodeTokens: number;
  reloads: number;
  prefixBreaks: number;
  watchdogTrips: number;
  parseFailures: number;
  /** Speculative decoding: tokens drafted and accepted (when the server reports them). */
  draftProposed: number;
  draftAccepted: number;
  error?: string;
}

/** A whole bench run: where it ran, with what, and the forced and live results it measured. */
export interface BenchResult {
  version: 1;
  label: string;
  createdAt: string;
  machine: { platform: string; arch: string; cpu: string; cores: number; memGB: number };
  backend: string;
  model: string;
  templateHash?: string;
  settings: Record<string, unknown>;
  forced?: { fixtures: FixtureResult[]; totals: Totals };
  live?: {
    tasks: LiveTaskResult[];
    totals: Totals & {
      pass: number;
      total: number;
      reasoningTokens: number;
      decodeMs: number;
      decodeTokens?: number;
      parseFailures: number;
      watchdogTrips: number;
      prefixBreaks: number;
      draftProposed?: number;
      draftAccepted?: number;
    };
  };
}

/** The machine a result was measured on. */
export const machine = () => ({
  platform: platform(),
  arch: arch(),
  cpu: cpus()[0]?.model ?? 'unknown',
  cores: cpus().length,
  memGB: Math.round(totalmem() / 2 ** 30),
});

/** The result file's header: machine, backend (with Ollama's version), model, chat-template hash and settings. */
export async function benchHeader(
  config: Config,
  model: string,
  label: string,
  settings: Record<string, unknown>,
): Promise<Omit<BenchResult, 'forced' | 'live'>> {
  const { backend, id } = backendFor(config.host, model);
  let version = '';
  if (backend.name === 'ollama') {
    try {
      // Time-boxed: a half-open server must not hang the bench before it starts.
      const res = await fetch(`${config.host}/api/version`, { signal: AbortSignal.timeout(5000) });
      version = ((await res.json()) as { version?: string }).version ?? '';
    } catch {}
  }
  return {
    version: 1,
    label,
    createdAt: new Date().toISOString(),
    machine: machine(),
    backend: `${backend.name}${version ? ` ${version}` : ''}`,
    model,
    templateHash: await backend.templateHash?.(id),
    settings,
  };
}
