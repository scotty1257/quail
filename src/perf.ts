import type { Session } from './agent/session';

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
    ['Decode', `${p.decodeTokens.toLocaleString()} tokens · ${secs(p.decodeMs)} · ${tps.toFixed(0)} tok/s${p.reasoningTokens ? ` · ${p.reasoningTokens.toLocaleString()} reasoning` : ''}`],
    ['Model time', secs(p.wallMs)],
  ];
  if (p.reloads) rows.push(['Model reloads', `${p.reloads} — each one starts with a cold cache`]);
  if (p.prefixBreaks) rows.push(['Prefix breaks', `${p.prefixBreaks} — a request that didn't extend the previous one`]);
  if (p.watchdogTrips) rows.push(['Watchdog', `${p.watchdogTrips} request${p.watchdogTrips === 1 ? '' : 's'} cut off`]);
  if (p.parseFailures || p.recoveredCalls) rows.push(['Tool-call parsing', `${p.parseFailures} failed · ${p.recoveredCalls} recovered from text`]);
  return ['**Performance this session**', '', '| | |', '|---|---|', ...rows.map(([k, v]) => `| ${k} | ${v} |`)].join('\n');
}
