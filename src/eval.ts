import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, sep } from 'node:path';
import chalk from 'chalk';
import type { Config, Mode } from './config';
import { createSession } from './modes';
import { dataDir, dbPath } from './paths';
import * as store from './store/db';
import { theme } from './ui/theme';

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

async function runTask(config: Config, model: string, task: Task): Promise<TaskResult> {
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
  s.think = mode === 'code' ? config.think.code : false;
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), 240_000);
  const started = Date.now();
  let answer = '';
  let tokens = 0;
  let error: string | undefined;
  try {
    for await (const ev of s.run(task.prompt, { signal: ac.signal, approve: async (r) => (r.reason ? 'no' : 'yes') })) {
      if (ev.type === 'assistant') {
        tokens += ev.stats.evalTokens;
        if (ev.message.content.trim()) answer = ev.message.content.trim();
      }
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
  rmSync(dir, { recursive: true, force: true });
  return { model, task: task.id, suite: task.suite, pass, seconds: (Date.now() - started) / 1000, tokens, error };
}

export async function runEval(
  config: Config,
  models: string[],
  suites: string[] | undefined,
  log: (s: string) => void,
): Promise<TaskResult[]> {
  // Never touch the user's real memories/todos.
  const tasks = TASKS.filter((t) => !suites?.length || suites.includes(t.suite));
  const results: TaskResult[] = [];
  const hex = (h: string) => chalk.hex(h);
  for (const model of models) {
    log(`\n  ${hex(theme.accent).bold(model)}`);
    for (const t of tasks) {
      const r = await runTask(config, model, t);
      results.push(r);
      log(
        `    ${r.pass ? hex(theme.ok)('✔') : hex(theme.err)('✗')} ${hex(theme.muted)(t.suite.padEnd(9))} ${t.id.padEnd(22)} ${hex(
          theme.faint,
        )(`${r.seconds.toFixed(1).padStart(5)}s`)}${r.error ? hex(theme.err)(`  ${r.error.slice(0, 60)}`) : ''}`,
      );
    }
  }
  return results;
}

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
  return [hex(theme.cream).bold(head), ...rows].join('\n');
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
  /** Per model: pass rate and average seconds on the role's suite (latest result per task). */
  scores: { model: string; pass: number; tasks: number; seconds: number }[];
  /** A better model than the current one, if the evidence says so. */
  pick?: string;
  reason: string;
}

/**
 * Recommend a model per role from eval history: the latest result per (model, task) counts; a model needs a full
 * suite to be considered; the best pass rate wins, then the faster one. Only a clear improvement is suggested.
 */
export function suggestModels(history: TaskResult[], current: Record<'code' | 'chat' | 'ask', string>): Suggestion[] {
  const latest = new Map<string, TaskResult>();
  for (const r of history) latest.set(`${r.model}\u0000${r.task}`, r); // later runs overwrite earlier ones
  const results = [...latest.values()];
  return (Object.keys(ROLE_SUITE) as (keyof typeof ROLE_SUITE)[]).map((role) => {
    const suite = ROLE_SUITE[role];
    const inSuite = results.filter((r) => r.suite === suite);
    const size = new Set(inSuite.map((r) => r.task)).size;
    const models = [...new Set(inSuite.map((r) => r.model))];
    const scores = models
      .map((model) => {
        const rs = inSuite.filter((r) => r.model === model);
        return {
          model,
          pass: rs.filter((r) => r.pass).length / rs.length,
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
