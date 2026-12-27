import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { ToolOutcome } from '../agent/failures';
import { cacheUnknown, type SpentOn } from '../interaction/turnstats';
import type { RequestMetrics, Think } from '../llm/backend';
import { dataDir } from '../paths';
import { appendPrivateFile } from '../privatefs';
import { type RequestCost, sumCosts } from '../util/cost';

/**
 * One JSON line per model request, in <data>/telemetry/YYYY-MM-DD.jsonl. Local only — nothing leaves the machine.
 * Most are a TelemetryRecord; a request beside the replies that cost something has a SideRecord.
 * The number that matters most is `reuse`: the share of prompt tokens served from the KV cache. In an agent loop
 * every step resends the whole conversation, so prefill dominates wall-clock time unless the prefix is reused.
 */

/** Why this request happened (drives the thinking router and lets reports split reuse by situation). */
export type StepType =
  | 'user' // first call after a user message
  | 'tool' // continuing after successful tool results
  | 'tool_error' // continuing after a failed tool call
  | 'check' // after an automatic build/test failure
  | 'finish_check' // after the finish gate asked the model to check its work (checks.finishGate)
  | 'try_it' // after a turn that edited UI files was asked to run and use it (checks.tryIt)
  | 'continue' // after a reply announced a step it didn't take (checks.continueOnAnnounce), or its call may only be reasoning
  | 'compaction' // the summarize call
  | 'subagent' // a subagent's own calls
  | 'resume' // the parent's first call after a subagent returned
  | 'retry' // watchdog or empty-reply retry
  | 'report' // a subagent's structured final report
  | 'consult' // a stuck turn asking the heavy model for advice (escalation = "consult")
  | 'replay'; // bench forced replay

export interface TelemetryRecord extends RequestCost {
  v: 1;
  ts: string;
  session: string;
  /** User turns so far in the session (1-based). */
  turn: number;
  /** Request index within the turn (0-based). */
  step: number;
  stepType: StepType;
  backend: string;
  model: string;
  profile?: string;
  mode?: string;
  templateHash?: string;
  /** Hash of the exact request body quail sent (messages + tools). */
  requestHash: string;
  /** Hash of the prompt the server rendered, when the backend can render prompts. */
  renderedHash?: string;
  /** quail's own estimate of the prompt's tokens, independent of the server. */
  ownPromptTokens: number;
  promptTokens: number;
  cachedTokens: number;
  cachedEstimated: boolean;
  evaluatedTokens: number;
  /** cachedTokens / promptTokens. */
  reuse: number;
  prefillMs: number;
  decodeTokens: number;
  decodeMs: number;
  reasoningTokens: number;
  draftAccepted?: number;
  draftProposed?: number;
  loadMs: number;
  reloaded: boolean;
  /**
   * Why a reloaded model reloaded: 'own' when quail used another model since its previous request to this one (a heavy
   * handover, a fast-model or embedding call), started its server, or unloaded it on the owner's word, 'other' when Ollama listed a model quail didn't use this turn, 'unknown'
   * otherwise (including a quick or turn-first reload, which quail doesn't ask Ollama about, and a failed check).
   */
  reloadCause?: 'own' | 'other' | 'unknown';
  wallMs: number;
  ttftMs: number;
  doneReason?: string;
  think?: Think;
  /** The server reported no count: promptTokens, or decodeTokens, is quail's estimate. */
  promptEstimated?: true;
  decodeEstimated?: true;
  /** Set when the watchdog cancelled this request. */
  watchdog?: 'timeout' | 'decode_cap' | 'loop';
  /** Tool calls in this reply that named an unknown tool or had invalid arguments. */
  parseFailures: number;
  /** Tool calls recovered from the reply text instead of the native field. */
  recoveredCalls: number;
  /** Where this request stopped extending the previous one: 'tools', 'system', or the first changed message index. */
  prefixBreak?: 'tools' | 'system' | number;
  /**
   * The server re-read most of a prompt that only grew since the last request (less than half of the previous
   * prompt came from cache, with no deliberate rewrite): slot eviction, an expired keep-alive, or a hybrid model
   * without a checkpoint near the divergence. The cache-side twin of llama-server's "forcing full prompt re-processing".
   */
  fullReprocess?: boolean;
  /**
   * The tool calls whose results this request carries, and why each failed one failed. Set on the first request after
   * a step that ran tools; records written before quail recorded it have none.
   */
  tools?: ToolOutcome[];
}

/**
 * The line of a request beside a conversation's replies: the search decision, a picture, what a memory's save asked.
 * It says whose it was and what it cost and holds none of a reply's figures, so it counts in a model's cost and nowhere
 * else.
 */
export interface SideRecord extends RequestCost {
  v: 1;
  ts: string;
  session: string;
  turn: number;
  /** What it was for. A TelemetryRecord has no such field. */
  side: SpentOn;
  backend: string;
  model: string;
}

/** A line of the telemetry files. */
export type TelemetryLine = TelemetryRecord | SideRecord;

/** Whether a line is of a request that asked for a reply, whose tokens, time and cache count. */
export const isReplyRecord = (r: TelemetryLine): r is TelemetryRecord => !('side' in r);

export function telemetryDir(): string {
  return join(dataDir(), 'telemetry');
}

let enabled = process.env.QUAIL_TELEMETRY !== '0';
export function setTelemetry(on: boolean) {
  enabled = on && process.env.QUAIL_TELEMETRY !== '0';
}

type Sink = (r: TelemetryRecord) => void;
const sinks = new Set<Sink>();
/** Observe every record (the bench runner and tests use this). Returns an unsubscribe function. */
export function onTelemetry(f: Sink): () => void {
  sinks.add(f);
  return () => sinks.delete(f);
}

export function record(r: TelemetryRecord) {
  for (const s of sinks) {
    try {
      s(r);
    } catch {}
  }
  append(r);
}

/** Keeps the line of a request beside the replies. The sinks count requests and tokens, so they don't hear of it. */
export const recordSide = (r: Omit<SideRecord, 'v' | 'ts'>) => append({ v: 1, ts: new Date().toISOString(), ...r });

function append(r: TelemetryLine) {
  if (!enabled) return;
  try {
    appendPrivateFile(join(telemetryDir(), `${r.ts.slice(0, 10)}.jsonl`), JSON.stringify(r) + '\n');
  } catch {
    // Telemetry must never break a session.
  }
}

/** Build a record from a request's metrics and the session's bookkeeping. */
export function fromMetrics(
  m: RequestMetrics,
  o: Omit<TelemetryRecord, 'v' | 'ts' | keyof RequestMetrics | 'reuse'> & { cachedEstimated?: boolean },
): TelemetryRecord {
  return {
    v: 1,
    ts: new Date().toISOString(),
    ...o,
    backend: m.backend,
    promptTokens: m.promptTokens,
    cachedTokens: m.cachedTokens,
    cachedEstimated: m.cachedEstimated,
    evaluatedTokens: m.evaluatedTokens,
    reuse: m.promptTokens ? m.cachedTokens / m.promptTokens : 0,
    prefillMs: Math.round(m.prefillMs),
    decodeTokens: m.decodeTokens,
    decodeMs: Math.round(m.decodeMs),
    reasoningTokens: m.reasoningTokens,
    ...(m.promptEstimated ? { promptEstimated: true } : {}),
    ...(m.decodeEstimated ? { decodeEstimated: true } : {}),
    ...(m.draftProposed !== undefined ? { draftProposed: m.draftProposed, draftAccepted: m.draftAccepted } : {}),
    loadMs: Math.round(m.loadMs),
    reloaded: m.reloaded,
    wallMs: Math.round(m.wallMs),
    ttftMs: Math.round(m.ttftMs),
    doneReason: m.doneReason,
    ...sumCosts([m]),
  };
}

/** Running totals for one session: what /perf and the status line show. */
export class SessionPerf {
  requests = 0;
  promptTokens = 0;
  cachedTokens = 0;
  prefillMs = 0;
  decodeMs = 0;
  decodeTokens = 0;
  reasoningTokens = 0;
  wallMs = 0;
  reloads = 0;
  prefixBreaks = 0;
  fullReprocesses = 0;
  watchdogTrips = 0;
  parseFailures = 0;
  recoveredCalls = 0;
  /** A server that counts no tokens had a part in promptTokens, or in decodeTokens: quail estimated its share. */
  promptEstimated = false;
  decodeEstimated = false;
  /** What its requests cost, and what else its turns paid for (addCost), as far as the providers said. */
  cost: RequestCost = {};
  /** Prefill time the cache saved, at this session's observed cold rate. */
  savedMs = 0;
  /** The last request's reuse (0–1). */
  lastReuse?: number;
  /** Some request said how much of its prompt came from a cache. */
  private cacheKnown = false;
  private coldTokPerMs = 0;

  add(r: TelemetryRecord) {
    this.requests++;
    this.promptTokens += r.promptTokens;
    this.cachedTokens += r.cachedTokens;
    if (!cacheUnknown([r])) this.cacheKnown = true;
    this.prefillMs += r.prefillMs;
    this.decodeMs += r.decodeMs;
    this.decodeTokens += r.decodeTokens;
    this.reasoningTokens += r.reasoningTokens;
    this.wallMs += r.wallMs;
    this.cost = sumCosts([this.cost, r]);
    this.promptEstimated ||= !!r.promptEstimated;
    this.decodeEstimated ||= !!r.decodeEstimated;
    if (r.reloaded) this.reloads++;
    if (r.prefixBreak !== undefined) this.prefixBreaks++;
    if (r.fullReprocess) this.fullReprocesses++;
    if (r.watchdog) this.watchdogTrips++;
    this.parseFailures += r.parseFailures;
    this.recoveredCalls += r.recoveredCalls;
    if (r.evaluatedTokens > 256 && r.prefillMs > 0)
      this.coldTokPerMs = Math.max(this.coldTokPerMs * 0.8, r.evaluatedTokens / r.prefillMs);
    if (this.coldTokPerMs > 0) this.savedMs += r.cachedTokens / this.coldTokPerMs;
    this.lastReuse = r.promptTokens ? r.cachedTokens / r.promptTokens : undefined;
  }

  /** Adds what something beside this session's replies cost, such as a subagent. Its other figures are theirs alone. */
  addCost(cost: RequestCost) {
    this.cost = sumCosts([this.cost, cost]);
  }

  /** The share of the prompt tokens that came from a cache (0–1), or undefined when no request said. */
  get reuse(): number | undefined {
    if (!this.cacheKnown) return undefined;
    return this.promptTokens ? this.cachedTokens / this.promptTokens : 0;
  }
}

/** Read telemetry records (newest files first), optionally only for one session. */
export function readTelemetry(o: { session?: string; days?: number } = {}): TelemetryLine[] {
  let files: string[];
  try {
    files = readdirSync(telemetryDir())
      .filter((f) => f.endsWith('.jsonl'))
      .sort()
      .reverse();
  } catch {
    return [];
  }
  const out: TelemetryLine[] = [];
  for (const f of files.slice(0, o.days ?? 7)) {
    for (const line of readFileSync(join(telemetryDir(), f), 'utf8').split('\n')) {
      if (!line) continue;
      try {
        const r = JSON.parse(line) as TelemetryLine;
        if (!o.session || r.session === o.session) out.push(r);
      } catch {}
    }
  }
  return out.sort((a, b) => a.ts.localeCompare(b.ts));
}
