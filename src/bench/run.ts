import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { arch, cpus, platform, tmpdir, totalmem } from 'node:os';
import { join } from 'node:path';
import type { Message } from 'ollama';
import type { Config } from '../config';
import type { Task } from '../eval';
import type { RequestMetrics } from '../llm/backend';
import { backendFor, chatStream } from '../llm/client';
import { onTelemetry, type TelemetryRecord } from '../telemetry';
import { toOllamaTool } from '../tools/registry';
import { type Fixture, requestPoints } from './fixture';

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

export interface ReplayOptions {
  model: string;
  /** Send each assistant message's reasoning back (the template decides what it renders). */
  replayThinking: boolean;
  think?: boolean;
  numCtx?: number;
  keepAlive?: string;
  /** Evaluated tokens beyond the new content tolerated at the seam where generated text is re-tokenized. */
  seamTolerance?: number;
  signal?: AbortSignal;
  log?: (s: string) => void;
}

export const machine = () => ({
  platform: platform(),
  arch: arch(),
  cpu: cpus()[0]?.model ?? 'unknown',
  cores: cpus().length,
  memGB: Math.round(totalmem() / 2 ** 30),
});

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
      tools: f.tools.length ? f.tools : undefined,
      think: o.think ?? false,
      numCtx: o.numCtx,
      keepAlive: o.keepAlive,
      temperature: 0,
      maxTokens: 1,
      replayThinking: o.replayThinking,
      signal: o.signal,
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

export const pct = (x: number) => `${Math.round(x * 100)}%`;
export const secs = (ms: number) => `${(ms / 1000).toFixed(1)}s`;

export interface LiveOptions {
  model: string;
  /** Record each task's session as a fixture here. */
  recordDir?: string;
  timeoutMs?: number;
  log?: (s: string) => void;
  /** Adjust the session before it runs (bench passes settings through here). */
  configure?: (c: Config) => Config;
}

/** Live mode: real tools against a scratch project at temperature 0. Measures success and time per task. */
export async function runLive(
  config: Config,
  tasks: Task[],
  o: LiveOptions,
): Promise<{ results: LiveTaskResult[]; fixtures: Fixture[] }> {
  const { createSession } = await import('../modes');
  // Loaded here, like modes: eval.ts imports the agent, which bench's replay paths don't need.
  const { clearScratchTables } = await import('../eval');
  const results: LiveTaskResult[] = [];
  const fixtures: Fixture[] = [];
  for (const task of tasks) {
    const dir = mkdtempSync(join(tmpdir(), `quail-bench-${task.id}-`));
    for (const [f, body] of Object.entries(task.files ?? {})) {
      mkdirSync(join(dir, f, '..'), { recursive: true });
      writeFileSync(join(dir, f), body);
    }
    clearScratchTables();
    task.setup?.();
    let cfg: Config = {
      ...config,
      maxSteps: 25,
      escalateAfter: 0,
      grounding: 'off',
      checkpoints: false,
      temperature: { ...config.temperature, code: 0 },
      checks: { ...config.checks, auto: 'build', lspDiagnostics: false },
    };
    if (o.configure) cfg = o.configure(cfg);
    const s = createSession({ config: cfg, mode: 'code', cwd: dir, model: o.model });
    s.auto = true;
    const records: TelemetryRecord[] = [];
    const off = onTelemetry((r) => r.session === s.id && records.push(r));
    const thoughts: Message[] = [];
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), o.timeoutMs ?? 600_000);
    const started = Date.now();
    let error: string | undefined;
    let answer = '';
    try {
      for await (const ev of s.run(task.prompt, {
        signal: ac.signal,
        approve: async (r) => (r.reason ? 'no' : 'yes'),
      })) {
        if (ev.type === 'assistant') {
          thoughts.push(ev.message);
          if (ev.message.content.trim()) answer = ev.message.content.trim();
        }
      }
    } catch (e) {
      error = ac.signal.aborted ? 'timed out' : (e as Error).message;
    } finally {
      clearTimeout(timer);
      off();
    }
    const wallMs = Date.now() - started;
    let pass = false;
    try {
      pass = !error && task.check({ answer, dir });
    } catch {}
    const sum = (k: keyof TelemetryRecord) => records.reduce((a, r) => a + (Number(r[k]) || 0), 0);
    const r: LiveTaskResult = {
      task: task.id,
      pass,
      wallMs,
      requests: records.length,
      promptTokens: sum('promptTokens'),
      cachedTokens: sum('cachedTokens'),
      prefillMs: sum('prefillMs'),
      decodeMs: sum('decodeMs'),
      reasoningTokens: sum('reasoningTokens'),
      decodeTokens: sum('decodeTokens'),
      reloads: records.filter((x) => x.reloaded).length,
      prefixBreaks: records.filter((x) => x.prefixBreak !== undefined).length,
      watchdogTrips: records.filter((x) => x.watchdog).length,
      parseFailures: sum('parseFailures'),
      draftProposed: sum('draftProposed'),
      draftAccepted: sum('draftAccepted'),
      ...(error ? { error } : {}),
    };
    results.push(r);
    o.log?.(
      `${pass ? '✔' : '✗'} ${task.id.padEnd(22)} ${secs(wallMs).padStart(7)}  ${String(r.requests).padStart(3)} req  ${pct(r.promptTokens ? r.cachedTokens / r.promptTokens : 0).padStart(4)} cached  prefill ${secs(r.prefillMs).padStart(6)}${error ? `  ${error.slice(0, 50)}` : ''}`,
    );
    fixtures.push(sessionFixture(s, `live-${task.id}`, `live:${task.id}`, thoughts));
    rmSync(dir, { recursive: true, force: true });
  }
  return { results, fixtures };
}

/** A fixture from a live session: the exact system prompt and tools it sent, and its messages with reasoning restored. */
export function sessionFixture(
  s: {
    system(): Message;
    visibleTools(): Parameters<typeof toOllamaTool>[0][];
    messages: Message[];
    mode: Fixture['mode'];
    model: string;
    compactedAt?: number[];
  },
  id: string,
  source: string,
  assistantEvents: Message[] = [],
): Fixture {
  // Stored history may have dropped reasoning: put it back from the streamed assistant messages, in order.
  const queue = [...assistantEvents];
  const messages = s.messages.map((m) => {
    if (m.role !== 'assistant') return m;
    const i = queue.findIndex(
      (e) => e.content === m.content && JSON.stringify(e.tool_calls ?? []) === JSON.stringify(m.tool_calls ?? []),
    );
    if (i < 0) return m;
    const [e] = queue.splice(0, i + 1).slice(-1);
    return e.thinking && !m.thinking ? { ...m, thinking: e.thinking } : m;
  });
  return {
    version: 1,
    id,
    source,
    mode: s.mode,
    model: s.model,
    system: s.system().content,
    tools: s.visibleTools().map(toOllamaTool),
    messages,
    ...(s.compactedAt?.length ? { compactions: s.compactedAt } : {}),
  };
}

export function liveTotals(results: LiveTaskResult[]): NonNullable<BenchResult['live']>['totals'] {
  const sum = (k: keyof LiveTaskResult) => results.reduce((a, r) => a + (Number(r[k]) || 0), 0);
  const wallMs = sum('wallMs');
  const prompt = sum('promptTokens');
  return {
    wallMs,
    prefillMs: sum('prefillMs'),
    prefillShare: wallMs ? sum('prefillMs') / wallMs : 0,
    reuse: prompt ? sum('cachedTokens') / prompt : 0,
    toolReuse: NaN,
    userReuse: NaN,
    reloads: sum('reloads'),
    fullReprocesses: NaN,
    prefixMisses: NaN,
    requests: sum('requests'),
    pass: results.filter((r) => r.pass).length,
    total: results.length,
    reasoningTokens: sum('reasoningTokens'),
    decodeMs: sum('decodeMs'),
    parseFailures: sum('parseFailures'),
    watchdogTrips: sum('watchdogTrips'),
    prefixBreaks: sum('prefixBreaks'),
    decodeTokens: sum('decodeTokens'),
    draftProposed: sum('draftProposed'),
    draftAccepted: sum('draftAccepted'),
  };
}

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
      tools: f.tools.length ? f.tools : undefined,
      think: false,
      numCtx: o.numCtx,
      keepAlive: o.keepAlive,
      temperature: 0,
      maxTokens: 1,
      replayThinking: o.replayThinking,
      signal: o.signal,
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
