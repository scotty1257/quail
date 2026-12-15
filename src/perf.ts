import { renderPinned } from './agent/compaction';
import type { FailureKind } from './agent/failures';
import type { Session } from './agent/session';
import { isHarnessMessage } from './attachments';
import { calibration } from './llm/calibration';
import type { TelemetryRecord } from './telemetry';
import { estimateTokens } from './tokens';

const secs = (ms: number) => (ms >= 10_000 ? `${(ms / 1000).toFixed(0)}s` : `${(ms / 1000).toFixed(1)}s`);
const pct = (x: number) => `${Math.round(x * 100)}%`;

/** Markdown summary of a session's request performance (/perf). */
export function perfReport(s: Session): string {
  const p = s.perf;
  if (!p.requests) return '_No model requests yet in this session._';
  const tps = p.decodeMs > 0 ? (p.decodeTokens / p.decodeMs) * 1000 : 0;
  const rows: [string, string][] = [
    ['Requests', `${p.requests} over ${s.turns} turn${s.turns === 1 ? '' : 's'}`],
    ['Prompt tokens', `${p.promptTokens.toLocaleString()} · **${pct(p.reuse)} from cache**`],
    ['Prefill', `${secs(p.prefillMs)}${p.savedMs > 1000 ? ` · the cache saved ~${secs(p.savedMs)}` : ''}`],
    [
      'Decode',
      `${p.decodeTokens.toLocaleString()} tokens · ${secs(p.decodeMs)} · ${tps.toFixed(0)} tok/s${p.reasoningTokens ? ` · ${p.reasoningTokens.toLocaleString()} reasoning` : ''}`,
    ],
    ['Model time', secs(p.wallMs)],
  ];
  const measured = calibration(s.model).contextBudget;
  rows.push([
    'Context',
    `${pct(s.contextUsage)} of ${s.contextBudget.toLocaleString()} usable tokens${measured ? ' (measured effective context)' : ` (num_ctx ${s.numCtx.toLocaleString()} — run quail bench context to measure)`}`,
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
    ...(pinned ? ['', '**Pinned through compaction**', '', pinned] : []),
  ].join('\n');
}

export interface ModelStats {
  model: string;
  backend: string;
  requests: number;
  sessions: number;
  reuse: number;
  /** Reuse on steps that continue after tool results (the number prefix stability is about). */
  toolReuse: number;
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

/** Aggregate telemetry by model (quail stats). */
export function statsByModel(records: TelemetryRecord[]): ModelStats[] {
  const groups = new Map<string, TelemetryRecord[]>();
  for (const r of records) groups.set(r.model, [...(groups.get(r.model) ?? []), r]);
  return [...groups.entries()]
    .map(([model, rs]) => {
      const sum = (f: (r: TelemetryRecord) => number, xs = rs) => xs.reduce((a, r) => a + f(r), 0);
      const tool = rs.filter((r) => r.stepType === 'tool');
      const prompt = sum((r) => r.promptTokens);
      const decodeMs = sum((r) => r.decodeMs);
      const decodeTokens = sum((r) => r.decodeTokens);
      return {
        model,
        backend: rs.at(-1)!.backend,
        requests: rs.length,
        sessions: new Set(rs.map((r) => r.session)).size,
        reuse: prompt ? sum((r) => r.cachedTokens) / prompt : 0,
        toolReuse: sum((r) => r.promptTokens, tool)
          ? sum((r) => r.cachedTokens, tool) / sum((r) => r.promptTokens, tool)
          : 0,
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
      };
    })
    .sort((a, b) => b.requests - a.requests);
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

/** Plain-text report, one compact block per model (quail stats). `color` styles the parts. */
export function statsReport(
  stats: ModelStats[],
  days: number,
  color: { head: (s: string) => string; dim: (s: string) => string; reuse: (r: number) => (s: string) => string } = {
    head: (x) => x,
    dim: (x) => x,
    reuse: () => (x) => x,
  },
): string {
  if (!stats.length)
    return `No telemetry in the last ${days} day${days === 1 ? '' : 's'}. It is recorded as you use quail (telemetry = true).`;
  const plural = (n: number, w: string) => `${n} ${w}${n === 1 ? '' : 's'}`;
  return stats
    .map((s) =>
      [
        `${color.head(s.model)} ${color.dim(`· ${s.backend} · ${plural(s.requests, 'request')} in ${plural(s.sessions, 'session')}`)}`,
        `  ${color.dim('cache ')}  ${color.reuse(s.reuse)(`${pct(s.reuse)} of prompt tokens`)} ${color.dim(`(after tool calls ${pct(s.toolReuse)})`)}`,
        `  ${color.dim('time  ')}  prefill ${secs(s.prefillMs)} of ${secs(s.wallMs)} model time · decode ${s.decodeTps.toFixed(0)} tok/s, ${pct(s.reasoningShare)} reasoning`,
        `  ${color.dim('health')}  ${plural(s.reloads, 'reload')}${reloadCauseText(s.reloadCauses)} · ${plural(s.prefixBreaks, 'prefix break')} · ${plural(s.fullReprocesses, 'full re-read')} · ${plural(s.watchdogTrips, 'watchdog trip')} · ${(s.parseFailureRate * 100).toFixed(1)}% tool-call parse failures${s.recoveredCalls ? `, ${s.recoveredCalls} recovered from text` : ''}`,
        ...(s.repairs ? [`  ${color.dim('repair')}  ${s.repairs.map(([r, n]) => `${r} ×${n}`).join(', ')}`] : []),
        ...toolFailureLines(s.tools).map((l, i) => (i === 0 ? color.dim(l) : l)),
      ].join('\n'),
    )
    .join('\n\n');
}

export interface ContextInput {
  system: string;
  tools: unknown[];
  messages: readonly {
    role: string;
    content: string;
    tool_calls?: unknown[];
    tool_name?: string;
    images?: unknown[];
  }[];
  model: string;
  budget: number;
  /** What the server reported for the last request (0 = no request yet). */
  lastPromptTokens: number;
}

const kTok = (n: number) =>
  n >= 10_000 ? `${Math.round(n / 1000)}k` : n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n);
const bar = (share: number, width = 16) => {
  const full = Math.round(Math.max(0, Math.min(1, share)) * width);
  return '█'.repeat(full) + '░'.repeat(width - full);
};

/** Where the context goes (/context): fixed prefix, then the conversation by kind, then the biggest items. */
export function contextReport(c: ContextInput, strip: (content: string) => string): string {
  const est = (text: string) => (text ? estimateTokens(text, { model: c.model, headroom: 0 }) : 0);
  const parts = {
    system: est(c.system),
    tools: est(JSON.stringify(c.tools)),
    typed: 0,
    added: 0,
    summary: 0,
    replies: 0,
    calls: 0,
    results: 0,
  };
  let images = 0;
  const big: { what: string; tokens: number }[] = [];
  c.messages.forEach((m, i) => {
    images += m.images?.length ?? 0;
    if (m.role === 'user') {
      const typed = isHarnessMessage(m.content) ? '' : strip(m.content);
      const all = est(m.content);
      const t = Math.min(all, est(typed));
      const summary = /^<conversation_summary>/.test(m.content)
        ? est(m.content.match(/^<conversation_summary>[\s\S]*?<\/conversation_summary>/)?.[0] ?? '')
        : 0;
      parts.typed += t;
      parts.summary += summary;
      parts.added += Math.max(0, all - t - summary);
      big.push({ what: `#${i} your message${all - t > 50 ? ' + context' : ''}`, tokens: all });
    } else if (m.role === 'assistant') {
      const r = est(m.content);
      const k = m.tool_calls?.length ? est(JSON.stringify(m.tool_calls)) : 0;
      parts.replies += r;
      parts.calls += k;
      big.push({ what: `#${i} reply`, tokens: r + k });
    } else if (m.role === 'tool') {
      const t = est(m.content);
      parts.results += t;
      const first = m.content.split('\n')[0].slice(0, 50);
      big.push({ what: `#${i} ${m.tool_name ?? 'tool'} result${first ? ` — ${first}` : ''}`, tokens: t });
    }
  });
  const total = Object.values(parts).reduce((a, b) => a + b, 0);
  const rows: [string, number][] = [
    ['System prompt', parts.system],
    ['Tool schemas', parts.tools],
    ['Earlier conversation (summary)', parts.summary],
    ['Your messages', parts.typed],
    ['Added context (time, git, memory…)', parts.added],
    ['Replies', parts.replies],
    ['Tool calls', parts.calls],
    ['Tool results', parts.results],
  ];
  const used = c.lastPromptTokens || total;
  const lines = [
    `**Context** — about ${kTok(used)} of ${kTok(c.budget)} usable tokens (${Math.round((used / c.budget) * 100)}%)${c.lastPromptTokens ? '' : ' · estimated, no request yet'}`,
    '',
    `\`${bar(used / c.budget, 30)}\``,
    '',
    '| | tokens | share |',
    '|---|--:|---|',
    ...rows
      .filter(([, n]) => n > 0)
      .map(
        ([k, n]) =>
          `| ${k} | ${kTok(n)} | \`${bar(total ? n / total : 0)}\` ${total ? Math.round((n / total) * 100) : 0}% |`,
      ),
  ];
  if (images) lines.push('', `_Plus ${images} image${images === 1 ? '' : 's'} (not counted above)._`);
  const top = big
    .filter((b) => b.tokens >= 200)
    .sort((a, b) => b.tokens - a.tokens)
    .slice(0, 5);
  if (top.length)
    lines.push('', '**Largest items**', '', ...top.map((b) => `- ${kTok(b.tokens)} · ${b.what.replace(/\|/g, '\\|')}`));
  lines.push('', '_`/compact` summarizes older turns to free space._');
  return lines.join('\n');
}
