import { advice } from '../advice';
import { renderPinned } from '../agent/compaction';
import type { FailureKind } from '../agent/failures';
import type { Session } from '../agent/session';
import {
  CONTEXT_GLYPHS,
  type ContextBreakdown,
  type ContextCategoryId,
  type ContextPart,
  contextGrid,
  contextHeadline,
  contextNotes,
  contextRows,
  shareOf,
  shortTokens,
} from '../interaction/contextview';
import { cacheUnknown } from '../interaction/turnstats';
import { calibration } from '../llm/calibration';
import { costText, type RequestCost, readUsd, sumCosts } from '../util/cost';
import { isReplyRecord, type TelemetryLine, type TelemetryRecord } from '.';
import { type ContextInput, contextBreakdown } from './contextbreakdown';

const secs = (ms: number) => (ms >= 10_000 ? `${(ms / 1000).toFixed(0)}s` : `${(ms / 1000).toFixed(1)}s`);
const pct = (x: number) => `${Math.round(x * 100)}%`;

/** What /perf says after the prompt tokens: the share the server's cache held, or that nobody reported one. */
const fromCache = (reuse: number | undefined) =>
  reuse === undefined ? "the provider doesn't report what came from its cache" : `**${pct(reuse)} from cache**`;

/** What /perf says before the first reply. A turn stopped as early as that may have been paid for all the same. */
function beforeReplies(cost: RequestCost): string {
  const text = costText(cost);
  if (text) return `_No replies yet in this session. It has cost ${text} so far._`;
  if (cost.costUnknown) return '_No replies yet in this session. What it has cost so far was not reported._';
  return '_No model requests yet in this session._';
}

/** Markdown summary of a session's request performance (/perf). */
export function perfReport(s: Session): string {
  const p = s.perf;
  const cost = costText(p.cost);
  if (!p.requests) return beforeReplies(p.cost);
  const tps = p.decodeMs > 0 ? (p.decodeTokens / p.decodeMs) * 1000 : 0;
  const tokens = (n: number, estimated: boolean) => `${estimated ? '~' : ''}${n.toLocaleString()}`;
  const rows: [string, string][] = [
    ['Requests', `${p.requests} over ${s.turns} turn${s.turns === 1 ? '' : 's'}`],
    ['Prompt tokens', `${tokens(p.promptTokens, p.promptEstimated)} · ${fromCache(p.reuse)}`],
    ['Prefill', `${secs(p.prefillMs)}${p.savedMs > 1000 ? ` · the cache saved ~${secs(p.savedMs)}` : ''}`],
    [
      'Decode',
      `${tokens(p.decodeTokens, p.decodeEstimated)} tokens · ${secs(p.decodeMs)} · ${tps.toFixed(0)} tok/s${p.reasoningTokens ? ` · ${p.reasoningTokens.toLocaleString()} reasoning` : ''}`,
    ],
    ['Model time', secs(p.wallMs)],
  ];
  if (cost) rows.push(['Cost', cost]);
  const measured = calibration(s.model).contextBudget;
  rows.push([
    'Context',
    `${pct(s.contextUsage)} of ${s.contextBudget.toLocaleString()} usable tokens${measured ? ' (measured effective context)' : ` (num_ctx ${s.numCtx.toLocaleString()}${advice('contextSize')})`}`,
  ]);
  if (p.reloads) rows.push(['Model reloads', `${p.reloads} — each one starts with a cold cache`]);
  if (p.prefixBreaks) rows.push(['Prefix breaks', `${p.prefixBreaks} — a request that didn't extend the previous one`]);
  if (p.fullReprocesses)
    rows.push([
      'Full re-reads',
      `${p.fullReprocesses} — the server re-processed a prompt that had only grown (slot eviction, expired keep-alive, or no checkpoint)`,
    ]);
  if (p.watchdogTrips) rows.push(['Watchdog', `${p.watchdogTrips} request${p.watchdogTrips === 1 ? '' : 's'} cut off`]);
  if (p.parseFailures || p.recoveredCalls)
    rows.push(['Tool-call parsing', `${p.parseFailures} failed · ${p.recoveredCalls} recovered from text`]);
  const pinned = renderPinned(s.conversation.view.pinned);
  return [
    '**Performance this session**',
    '',
    '| | |',
    '|---|---|',
    ...rows.map(([k, v]) => `| ${k} | ${v} |`),
    ...(p.promptEstimated || p.decodeEstimated
      ? ['', '~ marks an estimate: the server did not say how many tokens it counted.']
      : []),
    ...(pinned ? ['', '**Pinned through compaction**', '', pinned] : []),
  ].join('\n');
}

export interface ModelStats extends RequestCost {
  model: string;
  backend: string;
  /** Those that asked for a reply. A model with none, such as one that draws, has a cost and no other figures. */
  requests: number;
  sessions: number;
  /** Share of the prompt tokens that came from a cache; absent when no request said. */
  reuse?: number;
  /** Reuse on steps that continue after tool results (the number prefix stability is about); absent with `reuse`. */
  toolReuse?: number;
  prefillMs: number;
  decodeMs: number;
  wallMs: number;
  decodeTps: number;
  reasoningShare: number;
  reloads: number;
  /** Reloads per recorded cause; undefined when no record carries one (versions before quail recorded it). */
  reloadCauses?: Partial<Record<NonNullable<TelemetryRecord['reloadCause']>, number>>;
  prefixBreaks: number;
  fullReprocesses: number;
  watchdogTrips: number;
  /** Tool calls that failed to parse, per reply with tool calls (approximately: per request). */
  parseFailureRate: number;
  recoveredCalls: number;
  /** Calls and failures per tool; undefined when none of the model's records carry tool data (older versions). */
  tools?: ToolFailureStats[];
  /** How often each repair ran, most frequent first; undefined when no call was repaired. */
  repairs?: [string, number][];
}

/** How often one tool failed, and why (quail stats). */
export interface ToolFailureStats {
  tool: string;
  calls: number;
  failed: number;
  /** Failure kinds, most common first. */
  kinds: [FailureKind, number][];
  /** HTTP codes behind `http_status` failures, most common first; absent when there are none. */
  statuses?: [number, number][];
}

/**
 * Calls, failures and failure kinds per tool, most failures first. Undefined when no record has tool data: records
 * from before quail recorded it say nothing about tools, which is not the same as no failures.
 */
export function toolFailureStats(records: TelemetryRecord[]): ToolFailureStats[] | undefined {
  const byTool = new Map<
    string,
    { calls: number; failed: number; kinds: Map<FailureKind, number>; statuses: Map<number, number> }
  >();
  let seen = false;
  for (const r of records) {
    if (!r.tools) continue;
    seen = true;
    for (const t of r.tools) {
      const s = byTool.get(t.tool) ?? { calls: 0, failed: 0, kinds: new Map(), statuses: new Map() };
      byTool.set(t.tool, s);
      s.calls++;
      if (t.ok) continue;
      s.failed++;
      const kind = t.kind ?? 'other';
      s.kinds.set(kind, (s.kinds.get(kind) ?? 0) + 1);
      if (t.status !== undefined) s.statuses.set(t.status, (s.statuses.get(t.status) ?? 0) + 1);
    }
  }
  if (!seen) return undefined;
  return [...byTool.entries()]
    .map(([tool, s]) => ({
      tool,
      calls: s.calls,
      failed: s.failed,
      kinds: [...s.kinds].sort((a, b) => b[1] - a[1]),
      ...(s.statuses.size ? { statuses: [...s.statuses].sort((a, b) => b[1] - a[1] || a[0] - b[0]) } : {}),
    }))
    .sort((a, b) => b.failed - a.failed || b.calls - a.calls || a.tool.localeCompare(b.tool));
}

/** One failure kind and its count; `http_status` lists its codes: `http_status 4 (404 ×3, 403 ×1)`. */
function kindCount(kind: FailureKind, n: number, statuses: [number, number][] | undefined): string {
  if (kind !== 'http_status' || !statuses) return `${kind} ${n}`;
  return `${kind} ${n} (${statuses.map(([code, count]) => `${code} ×${count}`).join(', ')})`;
}

/** The "Tool failures" lines of one model's block: `edit_file  120 calls · 22 failed (18%) · no_match 15, …`. */
function toolFailureLines(tools: ToolFailureStats[] | undefined): string[] {
  if (!tools) return ['  Tool failure details start with this version.'];
  if (!tools.length) return [];
  const width = Math.max(...tools.map((t) => t.tool.length));
  const digits = Math.max(...tools.map((t) => String(t.calls).length));
  return [
    '  Tool failures',
    ...tools.map((t) => {
      const failed = t.failed
        ? `${t.failed} failed (${pct(t.failed / t.calls)}) · ${t.kinds.map(([k, n]) => kindCount(k, n, t.statuses)).join(', ')}`
        : 'none failed';
      return `    ${t.tool.padEnd(width)}  ${String(t.calls).padStart(digits)} ${t.calls === 1 ? 'call' : 'calls'} · ${failed}`;
    }),
  ];
}

/**
 * Counts each repair quail made to a call's shape (bash→run_command, file_path→path, ...). A repair is recorded
 * once per call, so a count is how many calls needed it.
 */
function repairCounts(records: TelemetryRecord[]): ModelStats['repairs'] {
  const counts = new Map<string, number>();
  for (const r of records)
    for (const t of r.tools ?? [])
      for (const repair of t.repairs ?? []) counts.set(repair, (counts.get(repair) ?? 0) + 1);
  if (!counts.size) return undefined;
  return [...counts].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
}

/** Aggregate telemetry by model (quail stats). A request beside the replies counts in its model's cost alone. */
export function statsByModel(records: TelemetryLine[]): ModelStats[] {
  const groups = new Map<string, TelemetryLine[]>();
  for (const r of records) groups.set(r.model, [...(groups.get(r.model) ?? []), r]);
  return [...groups.entries()]
    .map(([model, lines]) => {
      const rs = lines.filter(isReplyRecord);
      const sum = (f: (r: TelemetryRecord) => number, xs = rs) => xs.reduce((a, r) => a + f(r), 0);
      const tool = rs.filter((r) => r.stepType === 'tool');
      const share = (xs: TelemetryRecord[]) => sum((r) => r.cachedTokens, xs) / (sum((r) => r.promptTokens, xs) || 1);
      const decodeMs = sum((r) => r.decodeMs);
      const decodeTokens = sum((r) => r.decodeTokens);
      return {
        model,
        backend: (rs.at(-1) ?? lines.at(-1)!).backend,
        requests: rs.length,
        sessions: new Set(rs.map((r) => r.session)).size,
        ...(cacheUnknown(rs) ? {} : { reuse: share(rs), toolReuse: share(tool) }),
        prefillMs: sum((r) => r.prefillMs),
        decodeMs,
        wallMs: sum((r) => r.wallMs),
        decodeTps: decodeMs ? (decodeTokens / decodeMs) * 1000 : 0,
        reasoningShare: decodeTokens ? sum((r) => r.reasoningTokens) / decodeTokens : 0,
        reloads: rs.filter((r) => r.reloaded).length,
        reloadCauses: reloadCauses(rs),
        prefixBreaks: rs.filter((r) => r.prefixBreak !== undefined).length,
        fullReprocesses: rs.filter((r) => r.fullReprocess).length,
        watchdogTrips: rs.filter((r) => r.watchdog).length,
        parseFailureRate: rs.length ? sum((r) => r.parseFailures) / rs.length : 0,
        recoveredCalls: sum((r) => r.recoveredCalls),
        tools: toolFailureStats(rs),
        repairs: repairCounts(rs),
        ...modelCost(lines),
      };
    })
    .sort((a, b) => b.requests - a.requests);
}

/**
 * What one model's requests cost; empty for a model that costs nothing. Once one record has a cost, another without
 * is one its provider didn't report, or was written before quail kept costs, so the sum is the least it was.
 */
function modelCost(records: TelemetryLine[]): RequestCost {
  const total = sumCosts(records.map((r) => (readUsd(r.costUsd) === undefined ? { costUnknown: true } : r)));
  return total.costUsd === undefined ? sumCosts(records) : total;
}

/** How many reloads each cause accounts for, among records that say; undefined when none do. */
function reloadCauses(records: TelemetryRecord[]): ModelStats['reloadCauses'] {
  const out: NonNullable<ModelStats['reloadCauses']> = {};
  for (const r of records) if (r.reloaded && r.reloadCause) out[r.reloadCause] = (out[r.reloadCause] ?? 0) + 1;
  return Object.keys(out).length ? out : undefined;
}

/** " (13 other, 9 own)" after the reloads count, so another program's reloads read apart from quail's own switches. */
function reloadCauseText(causes: ModelStats['reloadCauses']): string {
  if (!causes) return '';
  const parts = (['other', 'own', 'unknown'] as const).flatMap((k) => (causes[k] ? [`${causes[k]} ${k}`] : []));
  return ` (${parts.join(', ')})`;
}

/** How `quail stats` styles its parts. */
interface StatsColor {
  head: (s: string) => string;
  dim: (s: string) => string;
  reuse: (r: number) => (s: string) => string;
}

/** The "cache" line of one model's block. */
function cacheText(s: ModelStats, color: StatsColor): string {
  if (s.reuse === undefined) return color.dim('not reported by the provider');
  const afterTools = color.dim(`(after tool calls ${pct(s.toolReuse ?? 0)})`);
  return `${color.reuse(s.reuse)(`${pct(s.reuse)} of prompt tokens`)} ${afterTools}`;
}

/** Plain-text report, one compact block per model (quail stats). `color` styles the parts. */
export function statsReport(
  stats: ModelStats[],
  days: number,
  color: StatsColor = { head: (x) => x, dim: (x) => x, reuse: () => (x) => x },
): string {
  if (!stats.length)
    return `No telemetry in the last ${days} day${days === 1 ? '' : 's'}. It is recorded as you use quail (telemetry = true).`;
  const plural = (n: number, w: string) => `${n} ${w}${n === 1 ? '' : 's'}`;
  return stats
    .map((s) => {
      const cost = costText(s);
      const costLine = `  ${color.dim('cost  ')}  ${cost || 'not reported'}`;
      if (!s.requests) return `${color.head(s.model)} ${color.dim('· no replies')}\n${costLine}`;
      return [
        `${color.head(s.model)} ${color.dim(`· ${s.backend} · ${plural(s.requests, 'request')} in ${plural(s.sessions, 'session')}`)}`,
        `  ${color.dim('cache ')}  ${cacheText(s, color)}`,
        `  ${color.dim('time  ')}  prefill ${secs(s.prefillMs)} of ${secs(s.wallMs)} model time · decode ${s.decodeTps.toFixed(0)} tok/s, ${pct(s.reasoningShare)} reasoning`,
        ...(cost ? [costLine] : []),
        `  ${color.dim('health')}  ${plural(s.reloads, 'reload')}${reloadCauseText(s.reloadCauses)} · ${plural(s.prefixBreaks, 'prefix break')} · ${plural(s.fullReprocesses, 'full re-read')} · ${plural(s.watchdogTrips, 'watchdog trip')} · ${(s.parseFailureRate * 100).toFixed(1)}% tool-call parse failures${s.recoveredCalls ? `, ${s.recoveredCalls} recovered from text` : ''}`,
        ...(s.repairs ? [`  ${color.dim('repair')}  ${s.repairs.map(([r, n]) => `${r} ×${n}`).join(', ')}`] : []),
        ...toolFailureLines(s.tools).map((l, i) => (i === 0 ? color.dim(l) : l)),
      ].join('\n');
    })
    .join('\n\n');
}

/** How many entries a /context list shows before it folds the rest into one line. */
const LIST_MAX = 10;

/** One line per entry, largest first, then "…and N more" past LIST_MAX so a long tool list stays short. */
function sizedList(entries: ContextPart[]): string[] {
  const shown = entries.slice(0, LIST_MAX).map((e) => `- ${shortTokens(e.tokens)} · ${markdownName(e.name)}`);
  const rest = entries.slice(LIST_MAX);
  if (rest.length)
    shown.push(`- …and ${rest.length} more, ${shortTokens(rest.reduce((a, e) => a + e.tokens, 0))} tokens`);
  return shown;
}

/** A name as Markdown shows it: a tag such as `<git_status>` as code, or it would be read as HTML and vanish. */
const markdownName = (name: string) => (/^<[a-z_]+>$/.test(name) ? `\`${name}\`` : name.replace(/\|/g, '\\|'));

/** A section of the report: a bold heading and its list, or nothing when the list has under two entries to compare. */
function sizedSection(title: string, entries: ContextPart[] = []): string[] {
  return entries.length > 1 ? ['', `**${title}**`, '', ...sizedList(entries)] : [];
}

/** The table's rows: the overview's, with the messages split into who wrote them. */
function tableRows(b: ContextBreakdown): string[] {
  return contextRows(b).flatMap((row) => {
    const split = row.id === 'messages' ? row.parts : [row];
    return split.map(
      (r) => `| ${CONTEXT_GLYPHS[row.id]} ${r.name} | ${shortTokens(r.tokens)} | ${shareOf(r.tokens, b.budget)} |`,
    );
  });
}

/**
 * Where the context goes as Markdown, for a front end with no panel of its own: a grid of the budget, the categories,
 * then the parts of each and the biggest items.
 */
export function contextReport(c: ContextInput, strip: (content: string) => string): string {
  const b = contextBreakdown(c, strip);
  const partsOf = (id: ContextCategoryId) => b.categories.find((x) => x.id === id)?.parts;
  const g = CONTEXT_GLYPHS;
  const lines = [
    `**Context**: ${contextHeadline(b)}`,
    '',
    '```',
    ...contextGrid(contextRows(b), { columns: 10, lines: 10 }).map((l) => l.map((id) => g[id]).join(' ')),
    '```',
    `${g.system} system prompt, ${g.tools} tool schemas, ${g.messages} messages, ${g.added} added context, ${g.free} free space, ${g.buffer} compaction buffer`,
    '',
    '| | tokens | of budget |',
    '|---|--:|--:|',
    ...tableRows(b),
    ...contextNotes(b).flatMap((note) => ['', `_${note}_`]),
    ...sizedSection('System prompt', partsOf('system')),
    ...sizedSection('Tool schemas', partsOf('tools')),
    ...sizedSection('Added context', partsOf('added')),
  ];
  if (b.largest.length) lines.push('', '**Largest items**', '', ...sizedList(b.largest));
  lines.push('', '_`/compact` summarizes older turns to free space._');
  return lines.join('\n');
}
