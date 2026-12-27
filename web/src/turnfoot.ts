import type { Block } from '../../src/interaction/blocks';
import type { ModelChoice } from '../../src/interaction/models';
import {
  answerCost,
  cacheTone,
  measuredPrefill,
  type RequestStat,
  spentRow,
  summarizeTurn,
  type TurnStats,
  type TurnSummary,
} from '../../src/interaction/turnstats';
import { duration } from '../../src/util/duration';
import { modelName } from './modelname';

/**
 * A finished turn's stats as the transcript draws them under its answer: a pill in the answer's row (speed, time and
 * the cache share) that opens to a card saying where the turn's time went. One request is a bar split into loading,
 * waiting, prefill and writing; several are a waterfall on the turn's own clock, with the tool time between them.
 * Under either sit the metric cells. Pure, so a test can ask what each turn shows, how long each piece is and where
 * it sits; the TSX only draws.
 */

/** How good a cache share is (see cacheTone). */
export type CacheTone = ReturnType<typeof cacheTone>;

/** One piece of the pill: the speed, the time, the cache share with its tone when it is coloured, and the cost. */
export interface PillPart {
  kind: 'speed' | 'time' | 'cache' | 'cost';
  text: string;
  tone?: CacheTone;
}

/** What a stretch of a request's time was spent on, in the order they happen. */
export type SegmentKind = 'load' | 'wait' | 'prefill' | 'write';

/** One stretch of a request's time. */
export interface Segment {
  kind: SegmentKind;
  ms: number;
}

/**
 * One request on the turn's clock: where it starts (ms from the turn's start), how long it ran, the tool and approval
 * time between the request before it and this one (`gapMs`), and its stretches.
 */
export interface TimelineRow {
  label: string;
  /** The request's own time, as the row's right column writes it. */
  duration: string;
  /** What the request cost, when its provider said and it wasn't free. */
  cost?: string;
  startMs: number;
  ms: number;
  gapMs: number;
  segments: Segment[];
}

/** A turn's requests laid out on its clock, `spanMs` long. */
export interface Timeline {
  spanMs: number;
  rows: TimelineRow[];
}

/** A key under the bar: a swatch's kind, its name and the time of that kind across the turn. */
export interface LegendItem {
  kind: SegmentKind | 'gap';
  label: string;
  /** Left out for the gaps between requests: the total cell's "in tools" says that time. */
  time?: string;
}

/** One cell of the metrics grid: a name, a value, an optional line under it, and the cache's tone when coloured. */
export interface Metric {
  key: 'ttft' | 'prefill' | 'output' | 'cache' | 'load' | 'total' | 'cost';
  label: string;
  value: string;
  sub?: string;
  tone?: CacheTone;
}

/** What a finished turn's stats show: the pill in the row, and the card it opens. */
export interface StatsView {
  pill: PillPart[];
  /** The card's heading: "Where the 16.0 s went", with the request count when there were several. */
  title: string;
  /** The model's full id, which the card shows, and its short name, which the pill says to a screen reader. */
  model?: { id: string; name: string };
  timeline: Timeline;
  /** What the turn paid for beside those requests, when it did: "Also $0.60: subagents, advice". */
  spent?: string;
  legend: LegendItem[];
  metrics: Metric[];
}

/** Times under this are noise: a stretch that short can't be seen, and "0.0 s" says nothing. */
const SHOWN_MS = 50;
/** A wait or tool time under a second is the ordinary cost of a request, not worth a note of its own. */
const NOTED_MS = 1000;

const secs = (ms: number) => duration(ms / 1000, 'spaced');
/** Built once: toLocaleString builds a formatter each time, for every finished turn on each render. */
const WHOLE = new Intl.NumberFormat('en-US', { maximumFractionDigits: 0 });
const count = (n: number) => WHOLE.format(Math.round(n));
const percent = (share: number) => `${Math.round(share * 100)}%`;

const SEGMENT_LABEL: Record<SegmentKind | 'gap', string> = {
  load: 'Loading',
  wait: 'Waiting',
  prefill: 'Prefill',
  write: 'Writing',
  gap: 'Tools and approvals',
};

/**
 * Where one request's time went, in order: loading the model, waiting before prefill (queueing, or a hosted API's
 * whole wait for its first token, as it measures no prefill of its own), prefill, then writing the answer. The wait is
 * what is left of the first token's time after loading and a measured prefill; it is the time the old line hid (13.2 s
 * to the first token, only 4.6 s of it prefill). Writing is the rest of the request when its times are known, else the
 * decode time. A stretch under 50 ms is left out.
 */
export function requestSegments(r: RequestStat): Segment[] {
  const prefill = measuredPrefill(r) ? r.prefillMs : 0;
  const write = r.wallMs > 0 && r.ttftMs > 0 ? r.wallMs - r.ttftMs : r.decodeMs;
  const all: Segment[] = [
    { kind: 'load', ms: r.loadMs },
    { kind: 'wait', ms: Math.max(0, r.ttftMs - prefill - r.loadMs) },
    { kind: 'prefill', ms: prefill },
    { kind: 'write', ms: write },
  ];
  return all.filter((s) => s.ms >= SHOWN_MS);
}

/** A request's length on the clock: its wall time, or the sum of its stretches when that is all it reported. */
const requestMs = (r: RequestStat, segments: readonly Segment[]) =>
  Math.max(
    r.wallMs,
    segments.reduce((a, s) => a + s.ms, 0),
  );

/**
 * Where each request starts, in ms from the turn's start: its end (its assistant frame's time) less its length.
 * Undefined when any request lacks an end, or the turn's start can't be found, so the caller lays them back to back.
 */
function realStarts(t: TurnStats, lengths: readonly number[]): number[] | undefined {
  const ends = t.requests.map((r) => r.endedAt);
  if (ends.some((e) => e === undefined)) return undefined;
  const starts = (ends as number[]).map((end, i) => end - lengths[i]);
  const origin = t.startedAt ?? starts[0];
  return starts.map((s) => Math.max(0, s - origin));
}

/**
 * A turn's requests on its clock. Each starts where its frames put it, and the time between one request's end and the
 * next one's start is tool and approval time; clocks that disagree never make a negative start or gap. When a time is
 * missing (an older save, a frame without `at`) the requests sit back to back. The span is the turn's whole time, or
 * the last request's end when that is later or the turn's time is unknown.
 */
export function timeline(t: TurnStats): Timeline {
  const segments = t.requests.map(requestSegments);
  const lengths = t.requests.map((r, i) => requestMs(r, segments[i]));
  const real = realStarts(t, lengths);
  let end = 0;
  const rows = t.requests.map((r, i): TimelineRow => {
    const startMs = real ? real[i] : end;
    const gapMs = i > 0 ? Math.max(0, startMs - end) : 0;
    end = Math.max(end, startMs + lengths[i]);
    const cost = answerCost(r);
    return {
      label: `Request ${i + 1}`,
      duration: secs(r.wallMs),
      ...(cost ? { cost } : {}),
      startMs,
      ms: lengths[i],
      gapMs,
      segments: segments[i],
    };
  });
  const wall = t.startedAt !== undefined && t.endedAt !== undefined ? t.endedAt - t.startedAt : 0;
  return { spanMs: Math.max(wall, end), rows };
}

/** A box on a track, in percent of the track's width. */
export interface Placed {
  left: number;
  width: number;
}

const clampPct = (n: number) => Math.min(100, Math.max(0, n));

/** `ms` from `startMs` as a box on a track `spanMs` long, never outside it. */
function place(startMs: number, ms: number, spanMs: number): Placed {
  if (spanMs <= 0) return { left: 0, width: 0 };
  const left = clampPct((startMs / spanMs) * 100);
  return { left, width: clampPct(((startMs + ms) / spanMs) * 100) - left };
}

/**
 * Where a waterfall row's bar sits on its track, and the tool time before it (from the previous request's end to
 * this one's start), when there was some.
 */
export function placeRow(row: TimelineRow, spanMs: number): { bar: Placed; gap?: Placed } {
  const bar = place(row.startMs, row.ms, spanMs);
  if (row.gapMs < SHOWN_MS) return { bar };
  return { bar, gap: place(row.startMs - row.gapMs, row.gapMs, spanMs) };
}

/** The key under the bar: each kind of time the turn had, summed over its requests, in the order they happen. */
function legendOf(tl: Timeline): LegendItem[] {
  const kinds: (SegmentKind | 'gap')[] = ['load', 'wait', 'prefill', 'write', 'gap'];
  const total = (k: SegmentKind | 'gap') =>
    tl.rows.reduce(
      (a, r) => a + (k === 'gap' ? r.gapMs : r.segments.filter((s) => s.kind === k).reduce((b, s) => b + s.ms, 0)),
      0,
    );
  return kinds
    .map((kind) => ({ kind, ms: total(kind) }))
    .filter((k) => k.ms >= SHOWN_MS)
    .map(({ kind, ms }) =>
      kind === 'gap' ? { kind, label: SEGMENT_LABEL[kind] } : { kind, label: SEGMENT_LABEL[kind], time: secs(ms) },
    );
}

/** The time a turn took: its whole time when known (tools and approvals included), else its time in the model. */
const turnMs = (s: TurnSummary) => s.wallMs ?? s.modelMs;

/** The output cell's line: the speed, then the draft acceptance and the reasoning count when there are some. */
function outputSub(s: TurnSummary): string {
  const parts = [`${s.decodeTps.toFixed(0)} tok/s`];
  if (s.draftAcceptance !== undefined) parts.push(`drafts ${percent(s.draftAcceptance)}`);
  if (s.reasoningTokens > 0) parts.push(`${count(s.reasoningTokens)} reasoning`);
  return parts.join(' · ');
}

/**
 * The metric cells, each only when something measured it. The first token's cell notes the wait before prefill when
 * it was a second or more (the first request's: that is the wait the user sat through). The cache's is muted on the
 * first turn, and absent when no request reported its cache. The total shows for several requests, or when tools and
 * approvals took a second or more, and the cost when one was reported.
 */
function metricsOf(s: TurnSummary, tl: Timeline, first: boolean): Metric[] {
  const out: Metric[] = [];
  if (s.ttftMs !== undefined) {
    const wait = tl.rows[0]?.segments.find((g) => g.kind === 'wait')?.ms ?? 0;
    const ttft: Metric = { key: 'ttft', label: 'First token', value: secs(s.ttftMs) };
    out.push(wait >= NOTED_MS ? { ...ttft, sub: `${secs(wait)} waiting` } : ttft);
  }
  if (s.prefillTokens !== undefined && s.prefillTps !== undefined)
    out.push({
      key: 'prefill',
      label: 'Prefill',
      value: `${count(s.prefillTokens)} tok`,
      sub: `${count(s.prefillTps)} tok/s`,
    });
  out.push({ key: 'output', label: 'Output', value: `${count(s.outputTokens)} tok`, sub: outputSub(s) });
  if (s.cacheShare !== undefined) {
    const cache: Metric = { key: 'cache', label: 'Cache', value: percent(s.cacheShare) };
    out.push(first ? { ...cache, sub: 'first turn' } : { ...cache, tone: cacheTone(s.cacheShare) });
  }
  if (s.loadMs >= SHOWN_MS) out.push({ key: 'load', label: 'Loaded', value: secs(s.loadMs) });
  const tools = s.wallMs === undefined ? 0 : s.wallMs - s.modelMs;
  if (s.wallMs !== undefined && (s.requests > 1 || tools >= NOTED_MS)) {
    const total: Metric = { key: 'total', label: 'Total', value: secs(s.wallMs) };
    out.push(tools >= SHOWN_MS ? { ...total, sub: `${secs(tools)} in tools` } : total);
  }
  const cost = answerCost(s);
  if (cost) out.push({ key: 'cost', label: 'Cost', value: cost });
  return out;
}

/**
 * What a turn's stats show. The pill is the speed and the turn's time, then the cache share and the cost; the card
 * names the model by its full id, as routed. The view keeps its short name too, named as the model buttons name it
 * (the catalogue's own name from `models` when it has one, else one read from the id), for the pill to say to a screen
 * reader.
 * Undefined for a turn with no output tokens: it said nothing, so there is nothing to measure.
 *
 * The cache share is coloured by how good it is, except on the conversation's first turn (`first`): there was nothing
 * before it to reuse, so a red "0% cached" would blame the cache for the conversation being new. There the pill leaves
 * it out and the card's cell is muted.
 */
export function statsView(
  stats: TurnStats,
  model?: string,
  o: { first?: boolean; models?: readonly Pick<ModelChoice, 'id' | 'name'>[] } = {},
): StatsView | undefined {
  const s = summarizeTurn(stats);
  if (s.outputTokens <= 0) return undefined;
  const first = o.first === true;
  const pill: PillPart[] = [
    { kind: 'speed', text: `${s.decodeTps.toFixed(0)} tok/s` },
    { kind: 'time', text: secs(turnMs(s)) },
  ];
  if (s.cacheShare !== undefined && !first)
    pill.push({ kind: 'cache', text: `${percent(s.cacheShare)} cached`, tone: cacheTone(s.cacheShare) });
  const cost = answerCost(s);
  if (cost) pill.push({ kind: 'cost', text: cost });
  const tl = timeline(stats);
  const spent = spentRow(stats);
  const title = `Where the ${secs(turnMs(s))} went${s.requests > 1 ? ` · ${s.requests} requests` : ''}`;
  return {
    pill,
    title,
    ...(model ? { model: { id: model, name: modelName(model, o.models) } } : {}),
    timeline: tl,
    ...(spent ? { spent: `${spent[0].toUpperCase()}${spent.slice(1)}` } : {}),
    legend: legendOf(tl),
    metrics: metricsOf(s, tl, first),
  };
}

/** The approval answers that decline: the card says "Declined" for both (a plain no, and a no with a note). */
const DECLINES: ReadonlySet<string> = new Set(['no', 'feedback']);

/**
 * The turns that ended on a decline with no answer after it. They get no stats line of their own: the approval card's
 * "Declined" closes the turn, and a stats line under it would read as a result. A turn with an answer, before the
 * decline or after it, keeps its stats in that answer's row.
 *
 * A question from ask_user is left out: it grants nothing, so it is never declined. Its skip is the answer 'no' and
 * the owner's own words 'feedback', and after either the turn goes on.
 */
export function declinedTurns(blocks: readonly Block[]): Set<string> {
  const out = new Set<string>();
  for (const b of blocks) {
    if (b.kind === 'approval' && b.question) continue;
    if (b.kind === 'approval' && b.answer !== undefined && DECLINES.has(b.answer)) out.add(b.turnId);
    else if (b.kind === 'approval' || (b.kind === 'assistant' && b.text.trim() !== '')) out.delete(b.turnId);
  }
  return out;
}

/**
 * Whether an answer has the row under it yet: only once it has finished and has words, so a half-written one is never
 * copied or shared.
 */
export function hasActions(block: { streaming: boolean; text: string }): boolean {
  return !block.streaming && block.text.trim() !== '';
}

/** A finished reply that has its row (see hasActions). */
const hasRow = (b: Block): boolean => b.kind === 'assistant' && hasActions(b);

/**
 * Which answer of each turn carries the turn's stats in its row: the turn's last reply that has the full row, so not
 * an aside before a tool call (`asides`, see asideIds), which has Copy alone. A turn with no such reply is not in the
 * map; its stats get a line of their own after it.
 */
export function statsAnswers(blocks: readonly Block[], asides: ReadonlySet<string>): Map<string, string> {
  const out = new Map<string, string>();
  for (const b of blocks) if (hasRow(b) && !asides.has(b.id)) out.set(b.turnId, b.id);
  return out;
}
