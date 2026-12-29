import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Message } from 'ollama';
import { canonicalMessage } from '../agent/request';
import type { Config } from '../config';
import type { Task } from '../eval';
import { onTelemetry, type TelemetryRecord } from '../telemetry';
import { toOllamaTool } from '../tools/registry';
import type { Fixture } from './fixture';
import { pct, secs } from './report';
import type { BenchResult, LiveTaskResult } from './result';

/** How to run the live tasks. */
export interface LiveOptions {
  model: string;
  /** Record each task's session as a fixture here. */
  recordDir?: string;
  timeoutMs?: number;
  log?: (s: string) => void;
  /** Adjust the session before it runs (bench passes settings through here). */
  configure?: (c: Config) => Config;
}

/** The error a live task records when it runs past its time limit: the model was slow, the bench still measured. */
export const TIMED_OUT = 'timed out';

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
      // The temperature set for the model would win over that 0.
      tune: { ...config.tune, temperature: {} },
      checks: { ...config.checks, auto: 'build', lspDiagnostics: false },
    };
    if (o.configure) cfg = o.configure(cfg);
    const s = createSession({
      config: cfg,
      mode: 'code',
      cwd: dir,
      model: o.model,
      skills: false,
      expert: false,
      browser: false,
    });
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
      error = ac.signal.aborted ? TIMED_OUT : (e as Error).message;
    } finally {
      clearTimeout(timer);
      off();
      // Before the folder goes: a language server left running for it would outlive the task and keep quail alive.
      s.close();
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
    conversation: { readonly view: { readonly messages: readonly Message[] } };
    mode: Fixture['mode'];
    model: string;
    holdsMoney: boolean;
    compactedAt?: number[];
  },
  id: string,
  source: string,
  assistantEvents: Message[] = [],
): Fixture {
  // Stored history may have dropped reasoning: put it back from the streamed assistant messages, in order. A stored
  // message also carries what only a client reads (when it was said): a fixture holds the fields a request sends,
  // because the forced replay hands its messages to the backend as they are and Ollama is sent them whole.
  const queue = [...assistantEvents];
  const messages = s.conversation.view.messages.map((stored) => {
    const m = canonicalMessage(stored, 'preserve');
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
    holdsMoney: s.holdsMoney,
    ...(s.compactedAt?.length ? { compactions: s.compactedAt } : {}),
  };
}

/** Totals over live task results; the forced-only ratios are NaN. */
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
