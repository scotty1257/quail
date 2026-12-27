import type { RequestMetrics } from '../llm/backend';
import { costText, type RequestCost, readUsd, sumCosts } from '../util/cost';
import { duration, type Units } from '../util/duration';

/** For the page, which may not import src/util/cost itself. */
export { costText };

/**
 * How a turn performed: tok/s, time to first token, prefill, model and wall time, request count. One module for every
 * surface, so the terminal (which sees agent events) and the web page (which sees only protocol frames) say the same
 * numbers in the same words. Pure: no Ink, React or node: imports, so the browser bundle can take it.
 */

/** One model request of a turn: the numbers from an assistant event's `stats.metrics` that the stats read. */
export interface RequestStat extends RequestCost {
  backend: string;
  ttftMs: number;
  prefillMs: number;
  promptTokens: number;
  cachedTokens: number;
  /** cachedTokens was inferred, not reported: a hosted API that says nothing about its cache estimates 0. */
  cachedEstimated: boolean;
  evaluatedTokens: number;
  decodeTokens: number;
  decodeMs: number;
  reasoningTokens: number;
  loadMs: number;
  reloaded: boolean;
  wallMs: number;
  draftAccepted?: number;
  draftProposed?: number;
  /**
   * When the request finished (ms since 1970): the `at` of its assistant frame, which the engine sends once the
   * request is done. Only the web page's fold sets it; with wallMs it places the request in the turn's timeline.
   */
  endedAt?: number;
}

/**
 * What a turn can pay for beside the replies it kept, in the order the breakdown names them: its subagents, the heavy
 * model's advice, the decision whether to search the web before answering (not the search), the pictures it made, what
 * saving a memory asked, the summaries (and digests) that made room, and the tries whose reply was dropped.
 */
export const SPENT_ON = [
  'subagents',
  'advice',
  'search_decision',
  'pictures',
  'memory',
  'summaries',
  'dropped',
] as const;

/** One of SPENT_ON. */
export type SpentOn = (typeof SPENT_ON)[number];

const SPENT_WORDS: Record<SpentOn, string> = {
  subagents: 'subagents',
  advice: 'advice',
  search_decision: 'web search decision',
  pictures: 'pictures',
  memory: 'memory',
  summaries: 'summaries',
  dropped: 'dropped replies',
};

/** What went on one thing beside a turn's replies: the body of a `spent` event. */
export interface Spending extends RequestCost {
  on: SpentOn;
}

/** A turn's requests, oldest first, and when it started and ended (ms since 1970, from frame `at`) and how. */
export interface TurnStats {
  requests: readonly RequestStat[];
  /** What it paid for beside them, in the order it came. */
  spent?: readonly Spending[];
  startedAt?: number;
  endedAt?: number;
  outcome?: 'done' | 'interrupted' | 'error';
}

/** A turn before its first request. */
export const EMPTY_TURN_STATS: TurnStats = { requests: [] };

const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : 0);

/**
 * The request record from an assistant event's stats. Defensive about every field: a frame's metrics are a loose
 * object (the protocol lets unknown fields through and doesn't check the draft counts), and a bad number must not
 * turn the line into NaN.
 */
export function requestStat(stats: { metrics: RequestMetrics }): RequestStat {
  const m = stats.metrics;
  const r: RequestStat = {
    backend: typeof m.backend === 'string' ? m.backend : '',
    ttftMs: num(m.ttftMs),
    prefillMs: num(m.prefillMs),
    promptTokens: num(m.promptTokens),
    cachedTokens: num(m.cachedTokens),
    cachedEstimated: m.cachedEstimated === true,
    evaluatedTokens: num(m.evaluatedTokens),
    decodeTokens: num(m.decodeTokens),
    decodeMs: num(m.decodeMs),
    reasoningTokens: num(m.reasoningTokens),
    loadMs: num(m.loadMs),
    reloaded: m.reloaded === true,
    wallMs: num(m.wallMs),
  };
  if (typeof m.draftAccepted === 'number' && typeof m.draftProposed === 'number') {
    r.draftAccepted = m.draftAccepted;
    r.draftProposed = m.draftProposed;
  }
  return { ...r, ...readCost(m) };
}

/** The cost in an event, whose fields may hold anything. */
const readCost = (v: { costUsd?: unknown; costUnknown?: unknown }): RequestCost => {
  const costUsd = readUsd(v.costUsd);
  return { ...(costUsd === undefined ? {} : { costUsd }), ...(v.costUnknown === true ? { costUnknown: true } : {}) };
};

/** The turn with one more finished request, which ended at `endedAt` when the caller knows it. */
export const addRequest = (t: TurnStats, stats: { metrics: RequestMetrics }, endedAt?: number): TurnStats => ({
  ...t,
  requests: [...t.requests, endedAt === undefined ? requestStat(stats) : { ...requestStat(stats), endedAt }],
});

/** The turn with what a `spent` event says it paid for beside its requests. */
export const addSpending = (t: TurnStats, s: Spending): TurnStats => ({
  ...t,
  spent: [...(t.spent ?? []), { on: s.on, ...readCost(s) }],
});

/**
 * A hosted API reports no prefill of its own: the backend fills prefillMs with time to first token (llm/openai.ts),
 * which would show the same wait twice and a made-up prefill speed. Only a request whose two differ has measured it.
 * Exported for the web page's timeline, which counts an unmeasured prefill as waiting.
 */
export const measuredPrefill = (r: Pick<RequestMetrics, 'prefillMs' | 'ttftMs'>) =>
  r.prefillMs > 0 && r.prefillMs !== r.ttftMs;

/**
 * None of these requests reported its cache: every cached count is an estimate of zero, which is what a hosted API that
 * doesn't say yields. Showing that as a red "0% cached" would blame a cache nobody measured. /perf, the status line,
 * `quail stats` and Health go by it too.
 */
export const cacheUnknown = (rs: readonly Pick<RequestMetrics, 'cachedEstimated' | 'cachedTokens'>[]) =>
  rs.every((r) => r.cachedEstimated && r.cachedTokens === 0);

/**
 * A turn's numbers, summed over its requests. The cost is all that the turn paid for, so it can count more than the
 * tokens do. Optional fields are absent when nothing measured them.
 */
export interface TurnSummary extends RequestCost {
  requests: number;
  outputTokens: number;
  /** Decode tokens over decode time across all requests, as /perf computes it. */
  decodeTps: number;
  /** Time to first token of the turn's first request: how long the user waited for anything. */
  ttftMs?: number;
  /** Prefill of the requests that measured it (not a hosted API's). */
  prefillMs?: number;
  prefillTokens?: number;
  prefillTps?: number;
  /** Share of prompt tokens the server took from its cache, 0–1; absent when it counted no prompt tokens. */
  cacheShare?: number;
  /** Time spent in model requests. */
  modelMs: number;
  loadMs: number;
  reasoningTokens: number;
  /** Share of proposed draft tokens accepted (speculative decoding), 0–1; absent when none were proposed. */
  draftAcceptance?: number;
  /** The whole turn, tools and approvals included. */
  wallMs?: number;
  outcome?: TurnStats['outcome'];
}

/**
 * Sums a turn. `wallMs` is the turn's whole time when the caller measured it (the terminal); otherwise it comes from
 * the turn's start and end frames.
 */
export function summarizeTurn(t: TurnStats, wallMs?: number): TurnSummary {
  const rs = t.requests;
  const sum = (f: (r: RequestStat) => number, of: readonly RequestStat[] = rs) => of.reduce((a, r) => a + f(r), 0);
  const outputTokens = sum((r) => r.decodeTokens);
  const decodeMs = sum((r) => r.decodeMs);
  const promptTokens = sum((r) => r.promptTokens);
  const measured = rs.filter(measuredPrefill);
  const prefillMs = sum((r) => r.prefillMs, measured);
  const prefillTokens = sum((r) => r.evaluatedTokens, measured);
  const proposed = sum((r) => r.draftProposed ?? 0);
  const wall = wallMs ?? (t.startedAt !== undefined && t.endedAt !== undefined ? t.endedAt - t.startedAt : undefined);
  const s: TurnSummary = {
    requests: rs.length,
    outputTokens,
    decodeTps: decodeMs > 0 ? (outputTokens / decodeMs) * 1000 : 0,
    modelMs: sum((r) => r.wallMs),
    loadMs: sum((r) => r.loadMs),
    reasoningTokens: sum((r) => r.reasoningTokens),
    ...sumCosts([...rs, ...(t.spent ?? [])]),
  };
  if (rs.length && rs[0].ttftMs > 0) s.ttftMs = rs[0].ttftMs;
  if (measured.length) {
    s.prefillMs = prefillMs;
    s.prefillTokens = prefillTokens;
    s.prefillTps = (prefillTokens / prefillMs) * 1000;
  }
  if (promptTokens > 0 && !cacheUnknown(rs)) s.cacheShare = sum((r) => r.cachedTokens) / promptTokens;
  if (proposed > 0) s.draftAcceptance = sum((r) => r.draftAccepted ?? 0) / proposed;
  if (wall !== undefined && wall >= 0) s.wallMs = wall;
  if (t.outcome) s.outcome = t.outcome;
  return s;
}

/** How good a cache share is, so every surface colours it the same: 80% and up is good, under 50% poor. */
export const cacheTone = (share: number): 'good' | 'fair' | 'poor' =>
  share >= 0.8 ? 'good' : share >= 0.5 ? 'fair' : 'poor';

/** One part of the turn line, named so a surface can style it (the terminal colours `cache` by `cacheTone`). */
export interface LinePart {
  kind: 'tokens' | 'speed' | 'time' | 'ttft' | 'prefill' | 'cache' | 'load' | 'requests' | 'total' | 'cost';
  text: string;
}

/** Times under this are noise, and a part that says "0.0s" says nothing. */
const SHOWN_MS = 50;
const count = (n: number) => Math.round(n).toLocaleString('en-US');

/** A cost for the line under an answer; undefined for a free model too, where "$0.00" would say nothing. */
export const answerCost = (c: RequestCost): string | undefined => (c.costUsd ? costText(c) : undefined);

/**
 * The turn line's parts, in order. Empty for a turn with no output tokens: it said nothing, so there's nothing to
 * measure. The total shows only when it differs from model time by a second or more (tools or approvals took time).
 * `units` is how its times are written: packed in the terminal ("2.3s"), spaced on the web page ("2.3 s").
 */
export function turnLineParts(s: TurnSummary, units: Units = 'packed'): LinePart[] {
  if (s.outputTokens <= 0) return [];
  const secs = (ms: number) => duration(ms / 1000, units);
  const parts: LinePart[] = [
    { kind: 'tokens', text: `${count(s.outputTokens)} token${s.outputTokens === 1 ? '' : 's'}` },
    { kind: 'speed', text: `${s.decodeTps.toFixed(0)} tok/s` },
    { kind: 'time', text: secs(s.modelMs) },
  ];
  if (s.ttftMs !== undefined) parts.push({ kind: 'ttft', text: `first token ${secs(s.ttftMs)}` });
  if (s.prefillMs !== undefined && s.prefillMs >= SHOWN_MS)
    parts.push({ kind: 'prefill', text: `prefill ${secs(s.prefillMs)}` });
  if (s.cacheShare !== undefined) parts.push({ kind: 'cache', text: `⚡${Math.round(s.cacheShare * 100)}% cached` });
  if (s.loadMs >= SHOWN_MS) parts.push({ kind: 'load', text: `loaded ${secs(s.loadMs)}` });
  if (s.requests > 1) parts.push({ kind: 'requests', text: `${s.requests} requests` });
  if (s.wallMs !== undefined && s.wallMs - s.modelMs >= 1000)
    parts.push({ kind: 'total', text: `${secs(s.wallMs)} total` });
  const cost = answerCost(s);
  if (cost) parts.push({ kind: 'cost', text: cost });
  return parts;
}

/** The turn line as plain text, parts joined by ` · `; undefined for a turn with no output tokens. */
export function formatTurnLine(s: TurnSummary): string | undefined {
  const parts = turnLineParts(s);
  return parts.length ? parts.map((p) => p.text).join(' · ') : undefined;
}

const tps = (tokens: number, ms: number) => `${count((tokens / ms) * 1000)} tok/s`;

/**
 * What a turn paid for beside its requests, as the last row of its breakdown: "also $0.60: subagents, advice".
 * Undefined when that was nothing, or when the turn's line shows no cost for it to be part of.
 */
export function spentRow(t: TurnStats): string | undefined {
  const paid = (t.spent ?? []).filter((s) => s.costUsd || s.costUnknown);
  if (!paid.length || !answerCost(summarizeTurn(t))) return undefined;
  const on = SPENT_ON.filter((kind) => paid.some((s) => s.on === kind)).map((kind) => SPENT_WORDS[kind]);
  return `also ${answerCost(sumCosts(paid)) ?? 'an unknown amount'}: ${on.join(', ')}`;
}

/**
 * One row per request, for the breakdown under the turn line (ctrl+o in the terminal): where each request's time
 * went. Then what the turn paid for beside them (spentRow). Hundredths for first token and prefill, which are often
 * well under a second on a warm cache. `units` as for turnLineParts.
 */
export function formatRequestRows(t: TurnStats, units: Units = 'packed'): string[] {
  const secs = (ms: number) => duration(ms / 1000, units);
  const fixed2 = (ms: number) => `${(ms / 1000).toFixed(2)}${units === 'spaced' ? ' s' : 's'}`;
  const rows = t.requests.map((r, i) => {
    const parts: string[] = [];
    if (r.ttftMs > 0) parts.push(`first token ${fixed2(r.ttftMs)}`);
    if (measuredPrefill(r))
      parts.push(
        `prefill ${count(r.evaluatedTokens)} tok in ${fixed2(r.prefillMs)} (${tps(r.evaluatedTokens, r.prefillMs)})`,
      );
    if (r.decodeTokens > 0)
      parts.push(
        `${count(r.decodeTokens)} tok in ${secs(r.decodeMs)}${r.decodeMs > 0 ? ` (${tps(r.decodeTokens, r.decodeMs)})` : ''}`,
      );
    if (r.reasoningTokens > 0) parts.push(`${count(r.reasoningTokens)} reasoning`);
    if (r.loadMs >= SHOWN_MS) parts.push(`loaded ${secs(r.loadMs)}`);
    else if (r.reloaded) parts.push('reloaded');
    if (r.draftProposed) parts.push(`drafts ${Math.round(((r.draftAccepted ?? 0) / r.draftProposed) * 100)}% accepted`);
    const cost = answerCost(r);
    if (cost) parts.push(cost);
    return `#${i + 1}  ${parts.length ? parts.join(' · ') : 'no timing reported'}`;
  });
  const spent = spentRow(t);
  return spent ? [...rows, spent] : rows;
}

/**
 * The turn stats of a conversation, folded from its frames: each turn by its id, and the turn the newest frames
 * belong to (null between turns, so a stray event can't land on a finished turn).
 */
export interface TurnStatsState {
  turns: Readonly<Record<string, TurnStats>>;
  current: string | null;
}

/** Before any frame. */
export const EMPTY_TURN_STATS_STATE: TurnStatsState = { turns: {}, current: null };

/**
 * The parts of a frame the fold reads. Structural, so both the engine's replay frames (interaction/blocks.ts Frame)
 * and the page's protocol frames (web/src/connection.ts EventFrame) fit without a cast.
 */
export interface TurnStatsFrame {
  seq: number;
  at?: number;
  event?: { type: string };
  controller?: { kind: string; turnId?: string; outcome?: string };
}

const isOutcome = (o: unknown): o is NonNullable<TurnStats['outcome']> =>
  o === 'done' || o === 'interrupted' || o === 'error';

/** The open turn after one frame's event: the turn itself when the event says nothing of its figures. */
function afterEvent(t: TurnStats, f: TurnStatsFrame): TurnStats {
  const ev = f.event as ({ stats?: { metrics?: RequestMetrics } } & Spending & { type: string }) | undefined;
  if (ev?.type === 'spent') return addSpending(t, ev);
  if (ev?.type === 'assistant' && ev.stats?.metrics) return addRequest(t, { metrics: ev.stats.metrics }, f.at);
  return t;
}

/**
 * Folds one frame into the stats, for a client that sees only frames (the web page's store): turn.started opens a
 * turn (startedAt from the frame's time), each assistant event adds a request to the open turn (endedAt from its
 * time), each spent event adds what the turn paid for beside them, turn.ended closes the open turn, and
 * transcript.reset starts over, as the transcript does. Immutable; a frame that changes nothing returns `s` itself, so
 * a store can skip a re-render.
 */
export function foldTurnStats(s: TurnStatsState, f: TurnStatsFrame): TurnStatsState {
  const c = f.controller;
  if (c?.kind === 'transcript.reset')
    return s.current === null && Object.keys(s.turns).length === 0 ? s : EMPTY_TURN_STATS_STATE;
  if (c?.kind === 'turn.started' && c.turnId) {
    const opened: TurnStats = f.at === undefined ? EMPTY_TURN_STATS : { requests: [], startedAt: f.at };
    return { turns: { ...s.turns, [c.turnId]: opened }, current: c.turnId };
  }
  if (c?.kind === 'turn.ended') {
    // Only the open turn closes: a late or repeated end for an older turn must not cut off the one running now.
    if (!c.turnId || c.turnId !== s.current) return s;
    const t = s.turns[c.turnId] ?? EMPTY_TURN_STATS;
    const closed: TurnStats = {
      ...t,
      ...(f.at === undefined ? {} : { endedAt: f.at }),
      ...(isOutcome(c.outcome) ? { outcome: c.outcome } : {}),
    };
    return { turns: { ...s.turns, [c.turnId]: closed }, current: null };
  }
  if (s.current === null) return s;
  const t = s.turns[s.current] ?? EMPTY_TURN_STATS;
  const next = afterEvent(t, f);
  return next === t ? s : { ...s, turns: { ...s.turns, [s.current]: next } };
}
