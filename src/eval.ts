import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve, sep } from 'node:path';
import chalk from 'chalk';
import { createTwoFilesPatch } from 'diff';
import type { Message } from 'ollama';
import type { Config, Mode } from './config';
import { createSession } from './modes';
import { dataDir, dbPath } from './paths';
import * as store from './store/db';
import { theme } from './style';

/**
 * `quail eval`: a small, fast benchmark of the things quail actually asks models to do —
 * fix and change code with tools, use the assistant's tools correctly, and answer accurately.
 * Every task is checked mechanically (tests pass, DB rows exist, regex matches).
 */
export interface Task {
  id: string;
  suite: 'code' | 'assistant' | 'ask';
  prompt: string;
  files?: Record<string, string>;
  setup?: () => void;
  check: (o: { answer: string; dir: string }) => boolean;
}

export const nodeTest = (dir: string) => {
  try {
    execFileSync('node', ['--test'], { cwd: dir, stdio: 'ignore', timeout: 30000 });
    return true;
  } catch {
    return false;
  }
};

export const PKG = '{"type":"module","scripts":{"test":"node --test"}}\n';

export const TASKS: Task[] = [
  {
    id: 'fix-off-by-one',
    suite: 'code',
    prompt: 'The tests fail. Find and fix the bug, then run the tests.',
    files: {
      'package.json': PKG,
      'stats.js':
        'export function mean(xs) {\n  let total = 0;\n  for (let i = 1; i < xs.length; i++) total += xs[i];\n  return total / xs.length;\n}\n',
      'stats.test.js':
        "import { test } from 'node:test';\nimport assert from 'node:assert';\nimport { mean } from './stats.js';\ntest('mean', () => assert.strictEqual(mean([2, 4, 6]), 4));\n",
    },
    check: ({ dir }) => nodeTest(dir),
  },
  {
    id: 'add-function',
    suite: 'code',
    prompt:
      "Add and export a `median(xs)` function to stats.js (average the two middle values for even lengths; don't mutate the input). Make the tests pass.",
    files: {
      'package.json': PKG,
      'stats.js': 'export function sum(xs) {\n  return xs.reduce((a, b) => a + b, 0);\n}\n',
      'stats.test.js':
        "import { test } from 'node:test';\nimport assert from 'node:assert';\nimport { median } from './stats.js';\ntest('odd', () => assert.strictEqual(median([3, 1, 2]), 2));\ntest('even', () => assert.strictEqual(median([4, 1, 3, 2]), 2.5));\ntest('pure', () => { const a = [3, 1, 2]; median(a); assert.deepStrictEqual(a, [3, 1, 2]); });\n",
    },
    check: ({ dir }) => nodeTest(dir),
  },
  {
    id: 'rename-across-files',
    suite: 'code',
    prompt:
      'Rename the function `greet` to `welcome` everywhere in this project (definition, imports, calls, tests). Then run the tests.',
    files: {
      'package.json': PKG,
      'greet.js': 'export function greet(name) {\n  return `Hello, ${name}!`;\n}\n',
      'app.js': "import { greet } from './greet.js';\nexport const banner = () => greet('world');\n",
      'app.test.js':
        "import { test } from 'node:test';\nimport assert from 'node:assert';\nimport { greet } from './greet.js';\nimport { banner } from './app.js';\ntest('greet', () => assert.strictEqual(greet('a'), 'Hello, a!'));\ntest('banner', () => assert.strictEqual(banner(), 'Hello, world!'));\n",
    },
    check: ({ dir }) => {
      const all = ['greet.js', 'app.js', 'app.test.js'].map((f) => readFileSync(join(dir, f), 'utf8')).join('\n');
      // The identifier must be gone (file names like ./greet.js and test labels may stay).
      const identifier = /function\s+greet\b|\bgreet\s*\(|[{,]\s*greet\s*[},]/;
      return nodeTest(dir) && !identifier.test(all) && /function\s+welcome\b/.test(all);
    },
  },
  {
    id: 'remember-fact',
    suite: 'assistant',
    prompt: "By the way, my sister's name is Ana and she lives in Lisbon.",
    check: () => store.allMemories().some((m) => /ana/i.test(m.text)),
  },
  {
    id: 'add-todo',
    suite: 'assistant',
    prompt: 'Put "renew passport" on my todo list, due 2026-12-01.',
    check: () => store.listTodos().some((t) => /passport/i.test(t.text) && t.due === '2026-12-01'),
  },
  {
    id: 'read-todos',
    suite: 'assistant',
    prompt: "What's on my todo list?",
    setup: () => {
      store.addTodo('water the plants');
      store.addTodo('call the dentist');
    },
    check: ({ answer }) => /plants/i.test(answer) && /dentist/i.test(answer),
  },
  {
    id: 'arithmetic',
    suite: 'ask',
    prompt: 'What is 17 × 23? Reply with just the number.',
    check: ({ answer }) => /\b391\b/.test(answer),
  },
  {
    id: 'time-math',
    suite: 'ask',
    prompt:
      'A train leaves at 14:35 and the trip takes 2 hours 50 minutes. What time does it arrive? Reply as HH:MM only.',
    check: ({ answer }) => /\b17:25\b/.test(answer),
  },
  {
    id: 'unit-conversion',
    suite: 'ask',
    prompt: 'Convert 100 °F to °C, rounded to one decimal. Reply with just the number.',
    check: ({ answer }) => /\b37\.8\b/.test(answer),
  },
  {
    id: 'python-oneliner',
    suite: 'ask',
    prompt: 'Give a Python expression that reverses a string s. Code only.',
    check: ({ answer }) => /s\s*\[\s*::\s*-1\s*\]|reversed\(s\)/.test(answer),
  },
  {
    id: 'strict-json',
    suite: 'ask',
    prompt: 'Reply with only this JSON object and nothing else: {"ok": true, "n": 3}',
    check: ({ answer }) => {
      try {
        const j = JSON.parse(answer.replace(/^```(?:json)?\s*|\s*```$/g, '').trim());
        return j.ok === true && j.n === 3;
      } catch {
        return false;
      }
    },
  },
];

const suiteMode: Record<Task['suite'], Mode> = { code: 'code', assistant: 'chat', ask: 'ask' };

export interface TaskResult {
  model: string;
  task: string;
  suite: string;
  pass: boolean;
  seconds: number;
  tokens: number;
  error?: string;
  /** Which repeat this was (0-based); missing in files saved before `--runs`. */
  run?: number;
  /** The sampling seed the run sent (equal to `run`). */
  seed?: number;
}

/**
 * The tasks for `--suite`: eval's own suites by name, and `live` for the live coding tasks of `quail bench live`
 * (which include eval's code tasks). The live list is passed in because src/bench/tasks.ts builds on this module.
 */
export function selectTasks(suites: string[] | undefined, live: Task[]): Task[] {
  if (!suites?.length) return TASKS;
  const picked = [...(suites.includes('live') ? live : []), ...TASKS.filter((t) => suites.includes(t.suite))];
  const seen = new Set<string>();
  return picked.filter((t) => !seen.has(t.id) && seen.add(t.id));
}

/** `--runs K`: 1 when not given, the count when it is a whole number from 1 up, otherwise undefined. */
export function parseRuns(value: string | undefined): number | undefined {
  if (value === undefined) return 1;
  if (!/^\s*\d+\s*$/.test(value)) return undefined;
  const n = Number(value);
  return n >= 1 ? n : undefined;
}

/** Whether `path` is a database quail may wipe: in memory, or a file under the system temp folder. */
function isScratchDb(path: string): boolean {
  if (path === ':memory:') return true;
  const file = resolve(path);
  const roots = [resolve(tmpdir())];
  try {
    roots.push(realpathSync(tmpdir())); // macOS: /var/folders/… is /private/var/folders/…
  } catch {}
  return roots.some((r) => file.startsWith(r + sep));
}

/**
 * Empty the memories, todos and notes tables before an eval or bench task, so one task's rows can't help the next.
 * `quail eval` and `quail bench` point QUAIL_DB at a temp file first; if that ever didn't happen, this would wipe the
 * user's real memories, so it throws and deletes nothing unless the database is in memory or under the temp folder.
 */
export function clearScratchTables(): void {
  const refuse = (path: string) =>
    new Error(`refusing to clear ${path}: eval and bench only clear a temporary database (set QUAIL_DB)`);
  if (!isScratchDb(dbPath())) throw refuse(dbPath());
  // getDb keeps the first handle it opened, which may predate QUAIL_DB: check the file it really has open.
  const db = store.getDb();
  const open = db.location() ?? ':memory:';
  if (!isScratchDb(open)) throw refuse(open);
  db.exec('DELETE FROM memories; DELETE FROM todos; DELETE FROM notes;');
}

/** What ended a run's turn: the model answered, it hit the step limit, the 240 s timeout fired, or a request failed. */
export type RunEnd = 'finished' | 'step-limit' | 'timeout' | 'error';

/** `--record`: everything needed to read a run back and sort its failure, one JSON file per (model, task, run). */
export interface RunRecord {
  model: string;
  task: string;
  run: number;
  seed: number;
  pass: boolean;
  error?: string;
  seconds: number;
  tokens: number;
  /** Model replies in the turn (one per step: tool calls or the answer). */
  steps: number;
  ended: RunEnd;
  prompt: string;
  /** The system prompt is left out of `messages`: it is the same for every run of a model and mode. */
  systemPrompt: 'omitted';
  /** The conversation as the session ended it (after any compaction), without the system prompt. */
  messages: Message[];
  /** Each tool call in `messages` with the result the model read. */
  toolCalls: { name: string; arguments: unknown; result: string }[];
  /** Unified diff of the task folder against the files the task started with; empty when nothing changed. */
  diff: string;
}

/** Name the end of a turn from what the run saw. A timeout aborts the turn, which may or may not throw. */
export function endReason(o: { aborted: boolean; stepLimit: boolean; error?: string }): RunEnd {
  if (o.aborted) return 'timeout';
  if (o.error) return 'error';
  return o.stepLimit ? 'step-limit' : 'finished';
}

/** Where `--record` writes one run: `<dir>/<model>/<task>/run-<i>.json`, the model name made safe for one folder. */
export function recordPath(dir: string, model: string, task: string, run: number): string {
  return join(dir, model.replace(/[^A-Za-z0-9._-]/g, '_'), task, `run-${run}.json`);
}

/** Every file under `dir` as text, keyed by its `/`-separated path relative to `dir`; node_modules and .git skipped. */
function snapshotFiles(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (d: string) => {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      if (e.name === 'node_modules' || e.name === '.git') continue;
      const p = join(d, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.isFile()) out[relative(dir, p).split(sep).join('/')] = readFileSync(p, 'utf8');
    }
  };
  walk(dir);
  return out;
}

/** A unified diff per changed, added or deleted file, in path order; '' when the two snapshots match. */
export function diffSnapshots(before: Record<string, string>, after: Record<string, string>): string {
  const paths = [...new Set([...Object.keys(before), ...Object.keys(after)])].sort();
  return paths
    .filter((p) => before[p] !== after[p])
    .map((p) => {
      const from = p in before ? `a/${p}` : '/dev/null';
      const to = p in after ? `b/${p}` : '/dev/null';
      const patch = createTwoFilesPatch(from, to, before[p] ?? '', after[p] ?? '', undefined, undefined, {
        context: 3,
      });
      // Drop the "====" banner line: the ---/+++ header is what diff readers expect first.
      return patch.replace(/^=+\n/, '');
    })
    .join('');
}

/** Each assistant tool call paired, in order, with the tool message that answered it. */
export function toolCallsOf(messages: Message[]): RunRecord['toolCalls'] {
  return messages.flatMap((m, i) =>
    (m.tool_calls ?? []).map((c, k) => {
      const answer = messages[i + 1 + k];
      return {
        name: c.function.name,
        arguments: c.function.arguments,
        result: answer?.role === 'tool' ? answer.content : '',
      };
    }),
  );
}

function writeRecord(dir: string, rec: RunRecord): void {
  const file = recordPath(dir, rec.model, rec.task, rec.run);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, `${JSON.stringify(rec, null, 2)}\n`);
}

async function runTask(
  config: Config,
  model: string,
  task: Task,
  run: number,
  recordDir?: string,
): Promise<TaskResult> {
  const dir = mkdtempSync(join(tmpdir(), 'quail-eval-'));
  for (const [f, body] of Object.entries(task.files ?? {})) {
    mkdirSync(join(dir, f, '..'), { recursive: true });
    writeFileSync(join(dir, f), body);
  }
  clearScratchTables();
  task.setup?.();

  const mode = suiteMode[task.suite];
  const cfg: Config = { ...config, maxSteps: 15, escalateAfter: 0, grounding: 'off', checkpoints: false };
  const s = createSession({ config: cfg, mode, cwd: dir, model });
  s.auto = true;
  s.seed = run;
  s.think = mode === 'code' ? config.think.code : false;
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), 240_000);
  const started = Date.now();
  let answer = '';
  let tokens = 0;
  let steps = 0;
  let stepLimit = false;
  let error: string | undefined;
  try {
    for await (const ev of s.run(task.prompt, { signal: ac.signal, approve: async (r) => (r.reason ? 'no' : 'yes') })) {
      if (ev.type === 'assistant') {
        steps++;
        tokens += ev.stats.evalTokens;
        if (ev.message.content.trim()) answer = ev.message.content.trim();
      } else if (ev.type === 'notice' && ev.text.startsWith('Reached the step limit')) stepLimit = true;
    }
  } catch (e) {
    error = ac.signal.aborted ? 'timed out' : (e as Error).message;
  } finally {
    clearTimeout(timer);
  }
  let pass = false;
  try {
    pass = !error && task.check({ answer, dir });
  } catch {}
  const seconds = (Date.now() - started) / 1000;
  if (recordDir)
    writeRecord(recordDir, {
      model,
      task: task.id,
      run,
      seed: run,
      pass,
      error,
      seconds,
      tokens,
      steps,
      ended: endReason({ aborted: ac.signal.aborted, stepLimit, error }),
      prompt: task.prompt,
      systemPrompt: 'omitted',
      messages: s.messages,
      toolCalls: toolCallsOf(s.messages),
      diff: diffSnapshots(task.files ?? {}, snapshotFiles(dir)),
    });
  rmSync(dir, { recursive: true, force: true });
  return { model, task: task.id, suite: task.suite, pass, seconds, tokens, error, run, seed: run };
}

/**
 * Run every task `runs` times per model, one at a time. Run i sends seed i at the configured temperature, so repeats
 * sample differently while a rerun of the whole eval stays reproducible where the server honours seeds. With
 * `recordDir` (`--record`), each run's transcript and final diff are written there before its folder is removed.
 */
export async function runEval(
  config: Config,
  models: string[],
  tasks: Task[],
  log: (s: string) => void,
  runs = 1,
  recordDir?: string,
): Promise<TaskResult[]> {
  const results: TaskResult[] = [];
  const hex = (h: string) => chalk.hex(h);
  for (const model of models) {
    log(`\n  ${hex(theme.accent).bold(model)}`);
    for (const t of tasks) {
      for (let run = 0; run < runs; run++) {
        const r = await runTask(config, model, t, run, recordDir);
        results.push(r);
        const which = runs > 1 ? hex(theme.faint)(`  run ${run + 1}/${runs}`) : '';
        log(
          `    ${r.pass ? hex(theme.ok)('✔') : hex(theme.err)('✗')} ${hex(theme.muted)(t.suite.padEnd(9))} ${t.id.padEnd(22)} ${hex(
            theme.faint,
          )(
            `${r.seconds.toFixed(1).padStart(5)}s`,
          )}${which}${r.error ? hex(theme.err)(`  ${r.error.slice(0, 60)}`) : ''}`,
        );
      }
    }
  }
  return results;
}

/** Per task, how many of its runs passed. */
interface TaskTally {
  task: string;
  passed: number;
  runs: number;
}

/** Results grouped by task, in the order the tasks first appear. */
function tallyByTask(results: TaskResult[]): TaskTally[] {
  const byTask = new Map<string, TaskTally>();
  for (const r of results) {
    const t = byTask.get(r.task) ?? { task: r.task, passed: 0, runs: 0 };
    t.runs++;
    if (r.pass) t.passed++;
    byTask.set(r.task, t);
  }
  return [...byTask.values()];
}

/**
 * pass@1 is the mean per-task pass rate (each task weighs the same however often it ran); pass^K is the share of
 * tasks that passed every one of their runs.
 */
export function passRates(results: TaskResult[]): { pass1: number; passAll: number; tasks: number } {
  const tallies = tallyByTask(results);
  if (!tallies.length) return { pass1: 0, passAll: 0, tasks: 0 };
  const pass1 = tallies.reduce((a, t) => a + t.passed / t.runs, 0) / tallies.length;
  const passAll = tallies.filter((t) => t.passed === t.runs).length / tallies.length;
  return { pass1, passAll, tasks: tallies.length };
}

const pct = (x: number) => `${Math.round(x * 100)}%`;

/** The results table per model and suite; with repeats, a k/K line per task and pass@1 and pass^K per model. */
export function summarize(results: TaskResult[]): string {
  const hex = (h: string) => chalk.hex(h);
  const models = [...new Set(results.map((r) => r.model))];
  const suites = [...new Set(results.map((r) => r.suite))];
  const w = Math.max(...models.map((m) => m.length), 5);
  const head = `  ${'model'.padEnd(w)}  ${suites.map((s) => s.padStart(9)).join('  ')}  ${'total'.padStart(7)}  ${'avg s'.padStart(6)}`;
  const rows = models.map((m) => {
    const rs = results.filter((r) => r.model === m);
    const cell = (xs: TaskResult[]) => `${xs.filter((x) => x.pass).length}/${xs.length}`;
    const total = rs.filter((r) => r.pass).length / rs.length;
    const color = total >= 0.8 ? theme.ok : total >= 0.5 ? theme.warn : theme.err;
    const avg = rs.reduce((a, r) => a + r.seconds, 0) / rs.length;
    return `  ${m.padEnd(w)}  ${suites.map((s) => cell(rs.filter((r) => r.suite === s)).padStart(9)).join('  ')}  ${hex(color)(cell(rs).padStart(7))}  ${avg
      .toFixed(1)
      .padStart(6)}`;
  });
  const table = [hex(theme.cream).bold(head), ...rows];
  const repeated = tallyByTask(results.map((r) => ({ ...r, task: `${r.model}\u0000${r.task}` }))).some(
    (t) => t.runs > 1,
  );
  if (!repeated) return table.join('\n');
  return [
    ...table,
    ...models.flatMap((m) =>
      repeatLines(
        m,
        results.filter((r) => r.model === m),
      ),
    ),
  ].join('\n');
}

/** The pass@1 and pass^K line and the per-task k/K lines for one model that ran tasks more than once. */
function repeatLines(model: string, results: TaskResult[]): string[] {
  const hex = (h: string) => chalk.hex(h);
  const tallies = tallyByTask(results);
  const counts = new Set(tallies.map((t) => t.runs));
  // pass^K needs one K: when tasks ran a different number of times, it is "passed all its runs".
  const k = counts.size === 1 ? String(tallies[0].runs) : 'all';
  const { pass1, passAll } = passRates(results);
  return [
    '',
    `  ${hex(theme.accent).bold(model)}  ${hex(theme.cream)(`pass@1 ${pct(pass1)}  pass^${k} ${pct(passAll)}`)}`,
    ...tallies.map((t) => hex(theme.faint)(`    ${t.task.padEnd(22)} ${`${t.passed}/${t.runs}`.padStart(5)}`)),
  ];
}

/** One task's pass rate in each of two eval files, and how it moved (b − a). */
export interface TaskDelta {
  task: string;
  a: number;
  b: number;
  diff: number;
}

/** How one model's task success changed between two eval files. */
export interface Comparison {
  model: string;
  /** Tasks present in both files. */
  n: number;
  /** Mean of the per-task differences (b − a), as a pass rate (0.1 is ten points). */
  mean: number;
  /** 95% interval for the mean: mean ± 1.96·sd/√n, sd over the per-task differences. Unbounded with one task. */
  low: number;
  high: number;
  verdict: 'better' | 'worse' | 'no clear change';
  /** Tasks whose pass rate changed, biggest move first. */
  moved: TaskDelta[];
  /** Tasks in only one of the files: left out of the comparison. */
  onlyA: string[];
  onlyB: string[];
}

/** Pass rate per task for one model. */
function rateByTask(results: TaskResult[], model: string): Map<string, number> {
  return new Map(tallyByTask(results.filter((r) => r.model === model)).map((t) => [t.task, t.passed / t.runs]));
}

/** Mean, sample standard deviation and 95% interval of `xs`; with fewer than two values the interval is unbounded. */
function meanInterval(xs: number[]): { mean: number; low: number; high: number } {
  const n = xs.length;
  const mean = n ? xs.reduce((s, x) => s + x, 0) / n : 0;
  if (n < 2) return { mean, low: -Infinity, high: Infinity };
  const sd = Math.sqrt(xs.reduce((s, x) => s + (x - mean) ** 2, 0) / (n - 1));
  const half = (1.96 * sd) / Math.sqrt(n);
  return { mean, low: mean - half, high: mean + half };
}

/**
 * Paired per-task comparison of two eval files, per model in both, over the tasks in both. The task is the unit
 * (repeats are averaged first, so the interval is clustered by task): a single run of a task flips on noise, and
 * pairing tasks is what lets a real 10-point change clear zero with ~10 runs per task (research/eval-repeats.md).
 */
export function compareRuns(a: TaskResult[], b: TaskResult[]): Comparison[] {
  const inB = new Set(b.map((r) => r.model));
  const models = [...new Set(a.map((r) => r.model))].filter((m) => inB.has(m));
  return models.map((model) => {
    const ra = rateByTask(a, model);
    const rb = rateByTask(b, model);
    const deltas: TaskDelta[] = [];
    for (const [task, pa] of ra) {
      const pb = rb.get(task);
      if (pb !== undefined) deltas.push({ task, a: pa, b: pb, diff: pb - pa });
    }
    const { mean, low, high } = meanInterval(deltas.map((d) => d.diff));
    const verdict = low > 0 ? 'better' : high < 0 ? 'worse' : 'no clear change';
    return {
      model,
      n: deltas.length,
      mean,
      low,
      high,
      verdict,
      moved: deltas.filter((d) => d.diff !== 0).sort((x, y) => Math.abs(y.diff) - Math.abs(x.diff)),
      onlyA: [...ra.keys()].filter((t) => !rb.has(t)),
      onlyB: [...rb.keys()].filter((t) => !ra.has(t)),
    };
  });
}

/** A pass-rate difference in percentage points, signed; clamped to ±100, which a difference of rates cannot pass. */
const points = (x: number) => `${x > 0 ? '+' : ''}${Math.round(Math.max(-1, Math.min(1, x)) * 100)}`;

/** `quail eval compare`'s output: a plain-English verdict per model, then the tasks that moved. */
export function comparisonReport(cs: Comparison[], names: { a: string; b: string }): string {
  const hex = (h: string) => chalk.hex(h);
  if (!cs.length) return hex(theme.faint)('  No model is in both files, so there is nothing to compare.');
  const lines: string[] = [];
  for (const c of cs) {
    const color = c.verdict === 'better' ? theme.ok : c.verdict === 'worse' ? theme.err : theme.muted;
    const verdict = c.verdict === 'no clear change' ? 'no clear change' : `${names.b} is ${c.verdict} than ${names.a}`;
    const interval = Number.isFinite(c.low)
      ? `95% interval ${points(c.low)} to ${points(c.high)}`
      : 'an interval needs at least two shared tasks';
    const tasks = `${c.n} shared task${c.n === 1 ? '' : 's'}`;
    lines.push(
      `  ${hex(theme.accent).bold(c.model)}  ${hex(color).bold(verdict)}`,
      hex(theme.faint)(`    ${points(c.mean)} points on average over ${tasks} (${interval})`),
    );
    for (const d of c.moved)
      lines.push(`    ${d.task.padEnd(22)} ${pct(d.a).padStart(4)} → ${pct(d.b).padStart(4)}  ${points(d.diff)}`);
    if (c.onlyA.length) lines.push(hex(theme.faint)(`    only in ${names.a}: ${c.onlyA.join(', ')}`));
    if (c.onlyB.length) lines.push(hex(theme.faint)(`    only in ${names.b}: ${c.onlyB.join(', ')}`));
  }
  return lines.join('\n');
}

/** A saved eval file's results; throws a readable error when the file is missing or isn't an eval file. */
export function readResultsFile(path: string): TaskResult[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, 'utf8'));
  } catch (e) {
    throw new Error(`can't read ${path}: ${(e as Error).message}`);
  }
  if (!Array.isArray(parsed)) throw new Error(`${path} isn't a saved quail eval file (expected a list of results)`);
  return parsed as TaskResult[];
}

export function saveResults(results: TaskResult[]): string {
  const dir = join(dataDir(), 'evals');
  mkdirSync(dir, { recursive: true });
  const file = join(dir, `${new Date().toISOString().replace(/[:.]/g, '-')}.json`);
  writeFileSync(file, JSON.stringify(results, null, 2));
  return file;
}

/** Every saved eval run, oldest first (each result tagged with when its run was saved). */
export function loadEvalHistory(dir = join(dataDir(), 'evals')): (TaskResult & { at: string })[] {
  let files: string[];
  try {
    files = readdirSync(dir)
      .filter((f) => f.endsWith('.json'))
      .sort();
  } catch {
    return [];
  }
  return files.flatMap((f) => {
    try {
      const rs = JSON.parse(readFileSync(join(dir, f), 'utf8')) as TaskResult[];
      return Array.isArray(rs) ? rs.map((r) => ({ ...r, at: f.replace(/\.json$/, '') })) : [];
    } catch {
      return [];
    }
  });
}

/** Which eval suite speaks for which model role. */
const ROLE_SUITE: Record<'code' | 'chat' | 'ask', string> = { code: 'code', chat: 'assistant', ask: 'ask' };

export interface Suggestion {
  role: 'code' | 'chat' | 'ask';
  current: string;
  /** Per model: mean per-task pass rate and average seconds over the compared tasks (latest run file per task). */
  scores: { model: string; pass: number; tasks: number; seconds: number }[];
  /** A better model than the current one, if the evidence says so. */
  pick?: string;
  reason: string;
}

/**
 * Per (model, task), the results of the most recent saved run file that has the pair: all its repeats count, so a
 * pick doesn't flip on one noisy result. History is oldest first; results without `at` each count as their own run.
 */
function latestRunPerPair(history: (TaskResult & { at?: string })[]): TaskResult[][] {
  const latest = new Map<string, { at: string; results: TaskResult[] }>();
  history.forEach((r, i) => {
    const key = `${r.model}\u0000${r.task}`;
    const at = r.at ?? `#${i}`;
    const prev = latest.get(key);
    if (prev?.at === at) prev.results.push(r);
    else latest.set(key, { at, results: [r] }); // a later file replaces an earlier one
  });
  return [...latest.values()].map((v) => v.results);
}

/**
 * Recommend a model per role from eval history: per (model, task), every run in the latest file with that pair is
 * averaged. Models are scored over the current model's tasks, and a candidate must have run all of them; when the
 * current model is untested, over every task of the role, which a candidate must cover. The best mean pass rate
 * wins, then the faster one. Only a clear improvement is suggested.
 */
export function suggestModels(history: TaskResult[], current: Record<'code' | 'chat' | 'ask', string>): Suggestion[] {
  const pairs = latestRunPerPair(history).map((rs) => ({
    model: rs[0].model,
    task: rs[0].task,
    suite: rs[0].suite,
    pass: rs.filter((r) => r.pass).length / rs.length,
    seconds: rs.reduce((a, r) => a + r.seconds, 0) / rs.length,
  }));
  return (Object.keys(ROLE_SUITE) as (keyof typeof ROLE_SUITE)[]).map((role) => {
    const suite = ROLE_SUITE[role];
    const inSuite = pairs.filter((r) => r.suite === suite);
    // Compare like with like: over the current model's tasks when it has any (a model run on the ten live tasks
    // mustn't be weighed against one run on eval's three), else over every task of the role.
    const ownTasks = inSuite.filter((r) => r.model === current[role]).map((r) => r.task);
    const compared = new Set(ownTasks.length ? ownTasks : inSuite.map((r) => r.task));
    const size = compared.size;
    const models = [...new Set(inSuite.filter((r) => compared.has(r.task)).map((r) => r.model))];
    const scores = models
      .map((model) => {
        const rs = inSuite.filter((r) => r.model === model && compared.has(r.task));
        return {
          model,
          pass: rs.reduce((a, r) => a + r.pass, 0) / rs.length,
          tasks: rs.length,
          seconds: rs.reduce((a, r) => a + r.seconds, 0) / rs.length,
        };
      })
      .sort((a, b) => b.pass - a.pass || a.seconds - b.seconds);
    const complete = scores.filter((s) => s.tasks >= size);
    const best = complete[0];
    const mine = scores.find((s) => s.model === current[role]);
    let pick: string | undefined;
    let reason: string;
    if (!best) reason = `no ${suite} results yet — run quail eval --suite ${suite}`;
    else if (best.model === current[role]) reason = 'already the best tested model';
    else if (!mine) {
      pick = best.model;
      reason = `${current[role]} hasn't been tested on ${suite}; ${best.model} passed ${Math.round(best.pass * 100)}%`;
    } else if (best.pass > mine.pass || (best.pass === mine.pass && best.seconds < mine.seconds * 0.7)) {
      pick = best.model;
      reason =
        best.pass > mine.pass
          ? `passes ${Math.round(best.pass * 100)}% vs ${Math.round(mine.pass * 100)}%`
          : `same pass rate, ${(mine.seconds / best.seconds).toFixed(1)}× faster`;
    } else reason = 'nothing tested clearly beats it';
    return { role, current: current[role], scores, pick, reason };
  });
}

export function suggestionReport(sug: Suggestion[]): string {
  const hex = (h: string) => chalk.hex(h);
  const lines: string[] = [];
  for (const s of sug) {
    lines.push(
      `  ${hex(theme.cream).bold(s.role.padEnd(5))} ${s.pick ? `${s.current} → ${hex(theme.ok).bold(s.pick)}` : s.current}  ${hex(theme.faint)(`(${s.reason})`)}`,
    );
    for (const x of s.scores.slice(0, 4))
      lines.push(
        hex(theme.faint)(
          `        ${x.model === s.current ? '•' : ' '} ${x.model.padEnd(40)} ${`${Math.round(x.pass * 100)}%`.padStart(4)}  ${x.seconds.toFixed(1)}s  (${x.tasks} tasks)`,
        ),
      );
  }
  const picks = sug.filter((s) => s.pick);
  if (picks.length)
    lines.push(
      '',
      hex(theme.muted)('  To switch, put this in your config:'),
      '',
      '  [models]',
      ...picks.map((s) => `  ${s.role} = "${s.pick}"`),
    );
  return lines.join('\n');
}
