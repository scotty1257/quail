import type { Message } from 'ollama';
import type { DataKind } from '../autonomy/label';
import type { RequestMetrics } from '../llm/backend';
import { chatStream } from '../llm/client';
import type { Carried } from '../llm/share';
import { type Fixture, fixtureHolds, requestPoints } from './fixture';
import { pct, secs } from './report';
import type { BenchResult, FixtureResult, ReplayTurn, Totals } from './result';

/** How to replay fixtures against a server. */
export interface ReplayOptions {
  model: string;
  /** Send each assistant message's reasoning back (the template decides what it renders). */
  replayThinking: boolean;
  think?: boolean;
  numCtx?: number;
  keepAlive?: string;
  /** The kinds of the owner's data that may go to a model that isn't on this Mac (sharedKinds). None when unset. */
  shared?: readonly DataKind[];
  /** Evaluated tokens beyond the new content tolerated at the seam where generated text is re-tokenized. */
  seamTolerance?: number;
  signal?: AbortSignal;
  log?: (s: string) => void;
}

/** What replaying `f` sends: all that is in the conversation it was made from. */
const carriedBy = (f: Fixture, { shared = [] }: ReplayOptions): Carried => ({
  holds: fixtureHolds(f),
  background: false,
  shared,
});

/** What prompted the request at `at`: a user message, a tool result, or a compaction. */
function turnKind(f: Fixture, at: number): ReplayTurn['kind'] {
  if (f.compactions?.includes(at)) return 'compaction';
  for (let i = at - 1; i >= 0; i--) {
    const r = f.messages[i].role;
    if (r === 'user') return 'user';
    if (r === 'tool') return 'tool';
  }
  return 'user';
}

/**
 * Forced replay: send every request of a recorded session with the recorded assistant messages and tool results,
 * generating one token each. Prefixes are identical across runs, so cache and prefill numbers compare across runs,
 * settings and backends. Each request should only evaluate what's new since the previous one.
 */
export async function replayFixture(host: string, f: Fixture, o: ReplayOptions): Promise<FixtureResult> {
  const turns: ReplayTurn[] = [];
  let prevPrompt = 0;
  const started = Date.now();
  for (const at of requestPoints(f)) {
    const messages: Message[] = [{ role: 'system', content: f.system }, ...f.messages.slice(0, at)];
    let metrics: RequestMetrics | undefined;
    for await (const ev of chatStream(host, {
      model: o.model,
      messages,
      carries: carriedBy(f, o),
      tools: f.tools.length ? f.tools : undefined,
      think: o.think ?? false,
      numCtx: o.numCtx,
      keepAlive: o.keepAlive,
      temperature: 0,
      maxTokens: 1,
      replayThinking: o.replayThinking,
      signal: o.signal,
      holdsMoney: f.holdsMoney,
    }))
      if (ev.type === 'done') metrics = ev.stats.metrics;
    if (!metrics) continue;
    const kind = turnKind(f, at);
    const newTokens = turns.length ? Math.max(0, metrics.promptTokens - prevPrompt) : metrics.promptTokens;
    turns.push({
      at,
      kind,
      promptTokens: metrics.promptTokens,
      cachedTokens: metrics.cachedTokens,
      evaluatedTokens: metrics.evaluatedTokens,
      newTokens,
      excess: Math.max(0, metrics.evaluatedTokens - newTokens),
      prefillMs: Math.round(metrics.prefillMs),
      wallMs: Math.round(metrics.wallMs),
      reloaded: metrics.reloaded,
    });
    prevPrompt = metrics.promptTokens;
  }
  const tol = o.seamTolerance ?? 64;
  return {
    fixture: f.id,
    turns,
    wallMs: Date.now() - started,
    prefillMs: turns.reduce((a, t) => a + t.prefillMs, 0),
    fullReprocesses: turns.filter(
      (t, i) => i > 0 && t.kind !== 'compaction' && t.cachedTokens < 0.5 * (turns[i - 1].promptTokens || 1),
    ).length,
    reloads: turns.filter((t) => t.reloaded).length,
    prefixMisses: turns.filter((t, i) => i > 0 && t.kind !== 'compaction' && t.excess > tol).map((t) => t.at),
  };
}

/** Totals over fixture results. */
export function totalsOf(results: FixtureResult[]): Totals {
  const all = results.flatMap((r) => r.turns);
  const sum = (xs: ReplayTurn[], k: keyof ReplayTurn) => xs.reduce((a, t) => a + (t[k] as number), 0);
  const ratio = (xs: ReplayTurn[]) => (sum(xs, 'promptTokens') ? sum(xs, 'cachedTokens') / sum(xs, 'promptTokens') : 0);
  const wallMs = results.reduce((a, r) => a + r.wallMs, 0);
  const prefillMs = sum(all, 'prefillMs');
  return {
    wallMs,
    prefillMs,
    prefillShare: wallMs ? prefillMs / wallMs : 0,
    reuse: ratio(all),
    toolReuse: ratio(all.filter((t) => t.kind === 'tool')),
    userReuse: ratio(all.filter((t) => t.kind === 'user')),
    reloads: results.reduce((a, r) => a + r.reloads, 0),
    fullReprocesses: results.reduce((a, r) => a + r.fullReprocesses, 0),
    prefixMisses: results.reduce((a, r) => a + r.prefixMisses.length, 0),
    requests: all.length,
  };
}

/** Replay every fixture in turn, logging one line each. */
export async function runForced(
  host: string,
  fixtures: Fixture[],
  o: ReplayOptions,
): Promise<NonNullable<BenchResult['forced']>> {
  const out: FixtureResult[] = [];
  for (const f of fixtures) {
    const r = await replayFixture(host, f, o);
    out.push(r);
    const t = totalsOf([r]);
    o.log?.(
      `${f.id.padEnd(24)} ${String(r.turns.length).padStart(3)} req  ${pct(t.reuse).padStart(4)} cached  prefill ${secs(r.prefillMs).padStart(6)}  wall ${secs(r.wallMs).padStart(6)}${r.prefixMisses.length ? `  ⚠ ${r.prefixMisses.length} prefix miss` : ''}`,
    );
  }
  return { fixtures: out, totals: totalsOf(out) };
}

/** What the parent's history costs to resume after one subagent request. */
export interface ResumeProbe {
  fixture: string;
  parentPrompt: number;
  child: { promptTokens: number; cachedTokens: number; prefillMs: number };
  resume: { promptTokens: number; cachedTokens: number; evaluatedTokens: number; prefillMs: number };
}

/**
 * What a subagent costs the parent: replay a recorded session up to its last request (the parent's warm cache),
 * send one child request that shares only the system prompt and tools, then the parent's next request. With one
 * server slot the child evicts the parent's history and the resume re-processes it; with two it stays warm.
 */
export async function resumeProbe(host: string, f: Fixture, o: ReplayOptions): Promise<ResumeProbe> {
  const once = async (messages: Message[]) => {
    let m: RequestMetrics | undefined;
    for await (const ev of chatStream(host, {
      model: o.model,
      messages,
      carries: carriedBy(f, o),
      tools: f.tools.length ? f.tools : undefined,
      think: false,
      numCtx: o.numCtx,
      keepAlive: o.keepAlive,
      temperature: 0,
      maxTokens: 1,
      replayThinking: o.replayThinking,
      signal: o.signal,
      holdsMoney: f.holdsMoney,
    }))
      if (ev.type === 'done') m = ev.stats.metrics;
    return m!;
  };
  const system: Message = { role: 'system', content: f.system };
  const parent = [system, ...f.messages];
  const warm = await once(parent);
  const child = await once([
    system,
    {
      role: 'user',
      content: '[subagent: explore] Find where the main entry point is defined.\n\nTask: report the file and line.',
    },
  ]);
  const resume = await once([...parent, { role: 'user', content: 'Thanks — now continue.' }]);
  return {
    fixture: f.id,
    parentPrompt: warm.promptTokens,
    child: {
      promptTokens: child.promptTokens,
      cachedTokens: child.cachedTokens,
      prefillMs: Math.round(child.prefillMs),
    },
    resume: {
      promptTokens: resume.promptTokens,
      cachedTokens: resume.cachedTokens,
      evaluatedTokens: resume.evaluatedTokens,
      prefillMs: Math.round(resume.prefillMs),
    },
  };
}
