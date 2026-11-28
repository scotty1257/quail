import chalk from 'chalk';
import { theme } from '../style';
import type { BenchResult } from './result';

/** A ratio as a whole percentage. */
export const pct = (x: number) => `${Math.round(x * 100)}%`;
/** Milliseconds as seconds with one decimal. */
export const secs = (ms: number) => `${(ms / 1000).toFixed(1)}s`;

const hex = (h: string) => chalk.hex(h);
const dim = (s: string) => hex(theme.faint)(s);

/** One-screen summary of a bench result. */
export function formatResult(r: BenchResult): string {
  const lines = [
    hex(theme.accent).bold(`  ${r.label}`) +
      dim(`  ${r.model} · ${r.backend}${r.templateHash ? ` · template ${r.templateHash}` : ''}`),
  ];
  if (r.forced) {
    const t = r.forced.totals;
    lines.push(
      `  ${hex(theme.cream)('forced')}  ${t.requests} requests · ${reuseColor(t.reuse)(pct(t.reuse))} cached (tool turns ${pct(t.toolReuse)}, user turns ${pct(t.userReuse)}) · prefill ${secs(t.prefillMs)} of ${secs(t.wallMs)} (${pct(t.prefillShare)})`,
      dim(`          reloads ${t.reloads} · full re-processes ${t.fullReprocesses} · prefix misses ${t.prefixMisses}`),
    );
  }
  if (r.live) {
    const t = r.live.totals;
    lines.push(
      `  ${hex(theme.cream)('live')}    ${t.pass}/${t.total} passed · ${secs(t.wallMs)} total (${secs(t.wallMs / Math.max(1, t.total))}/task) · ${reuseColor(t.reuse)(pct(t.reuse))} cached · prefill ${pct(t.prefillShare)} of wall`,
      dim(
        `          ${t.requests} requests · ${t.reasoningTokens.toLocaleString()} reasoning tokens · decode ${t.decodeMs && t.decodeTokens ? `${((t.decodeTokens / t.decodeMs) * 1000).toFixed(0)} tok/s` : '–'} · reloads ${t.reloads} · prefix breaks ${t.prefixBreaks} · parse failures ${t.parseFailures} · watchdog ${t.watchdogTrips}${t.draftProposed ? ` · drafts ${pct((t.draftAccepted ?? 0) / t.draftProposed)} accepted` : ''}`,
      ),
    );
  }
  return lines.join('\n');
}

const reuseColor = (r: number) => hex(r >= 0.8 ? theme.ok : r >= 0.5 ? theme.warn : theme.err);

/** Side-by-side deltas, judged by wall-clock time per task with no drop in success. */
export function formatCompare(a: BenchResult, b: BenchResult): string {
  const rows: [string, string, string, string][] = [];
  const delta = (x: number, y: number, lowerIsBetter = true, fmt = (v: number) => v.toFixed(0)) => {
    if (!Number.isFinite(x) || !Number.isFinite(y)) return '';
    const d = y - x;
    const rel = x ? d / x : 0;
    const good = lowerIsBetter ? d < 0 : d > 0;
    const s = `${d >= 0 ? '+' : ''}${fmt(d)}${x ? ` (${rel >= 0 ? '+' : ''}${Math.round(rel * 100)}%)` : ''}`;
    return Math.abs(rel) < 0.02 ? dim(s) : hex(good ? theme.ok : theme.err)(s);
  };
  if (a.forced && b.forced) {
    const x = a.forced.totals;
    const y = b.forced.totals;
    rows.push(['forced wall', secs(x.wallMs), secs(y.wallMs), delta(x.wallMs, y.wallMs, true, (v) => secs(v))]);
    rows.push([
      'forced prefill',
      secs(x.prefillMs),
      secs(y.prefillMs),
      delta(x.prefillMs, y.prefillMs, true, (v) => secs(v)),
    ]);
    rows.push([
      'cached (all)',
      pct(x.reuse),
      pct(y.reuse),
      delta(x.reuse * 100, y.reuse * 100, false, (v) => `${v.toFixed(0)}pt`),
    ]);
    rows.push([
      'cached (tool turns)',
      pct(x.toolReuse),
      pct(y.toolReuse),
      delta(x.toolReuse * 100, y.toolReuse * 100, false, (v) => `${v.toFixed(0)}pt`),
    ]);
    rows.push(['prefix misses', String(x.prefixMisses), String(y.prefixMisses), delta(x.prefixMisses, y.prefixMisses)]);
  }
  if (a.live && b.live) {
    const x = a.live.totals;
    const y = b.live.totals;
    rows.push(['live success', `${x.pass}/${x.total}`, `${y.pass}/${y.total}`, delta(x.pass, y.pass, false)]);
    rows.push([
      'live wall / task',
      secs(x.wallMs / x.total),
      secs(y.wallMs / y.total),
      delta(x.wallMs / x.total, y.wallMs / y.total, true, (v) => secs(v)),
    ]);
    rows.push([
      'live cached',
      pct(x.reuse),
      pct(y.reuse),
      delta(x.reuse * 100, y.reuse * 100, false, (v) => `${v.toFixed(0)}pt`),
    ]);
    rows.push([
      'reasoning tokens',
      x.reasoningTokens.toLocaleString(),
      y.reasoningTokens.toLocaleString(),
      delta(x.reasoningTokens, y.reasoningTokens),
    ]);
    const tps = (t: typeof x) => (t.decodeMs && t.decodeTokens ? (t.decodeTokens / t.decodeMs) * 1000 : NaN);
    if (Number.isFinite(tps(x)) && Number.isFinite(tps(y)))
      rows.push(['decode tok/s', tps(x).toFixed(0), tps(y).toFixed(0), delta(tps(x), tps(y), false)]);
    if (x.draftProposed || y.draftProposed)
      rows.push([
        'draft acceptance',
        x.draftProposed ? pct((x.draftAccepted ?? 0) / x.draftProposed) : '–',
        y.draftProposed ? pct((y.draftAccepted ?? 0) / y.draftProposed) : '–',
        '',
      ]);
  }
  const w = [
    Math.max(...rows.map((r) => r[0].length), 6),
    Math.max(...rows.map((r) => r[1].length), a.label.length),
    Math.max(...rows.map((r) => r[2].length), b.label.length),
  ];
  const head = `  ${''.padEnd(w[0])}  ${a.label.padStart(w[1])}  ${b.label.padStart(w[2])}  change`;
  return [
    hex(theme.cream).bold(head),
    ...rows.map((r) => `  ${r[0].padEnd(w[0])}  ${r[1].padStart(w[1])}  ${r[2].padStart(w[2])}  ${r[3]}`),
  ].join('\n');
}
