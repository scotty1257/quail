import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import chalk from 'chalk';
import { DATA_DIR, type Config, type Mode } from './config';
import { createSession } from './modes';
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
      'stats.js': 'export function mean(xs) {\n  let total = 0;\n  for (let i = 1; i < xs.length; i++) total += xs[i];\n  return total / xs.length;\n}\n',
      'stats.test.js': "import { test } from 'node:test';\nimport assert from 'node:assert';\nimport { mean } from './stats.js';\ntest('mean', () => assert.strictEqual(mean([2, 4, 6]), 4));\n",
    },
    check: ({ dir }) => nodeTest(dir),
  },
  {
    id: 'add-function',
    suite: 'code',
    prompt: 'Add and export a `median(xs)` function to stats.js (average the two middle values for even lengths; don\'t mutate the input). Make the tests pass.',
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
    prompt: 'Rename the function `greet` to `welcome` everywhere in this project (definition, imports, calls, tests). Then run the tests.',
    files: {
      'package.json': PKG,
      'greet.js': "export function greet(name) {\n  return `Hello, ${name}!`;\n}\n",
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
  { id: 'arithmetic', suite: 'ask', prompt: 'What is 17 × 23? Reply with just the number.', check: ({ answer }) => /\b391\b/.test(answer) },
  {
    id: 'time-math',
    suite: 'ask',
    prompt: 'A train leaves at 14:35 and the trip takes 2 hours 50 minutes. What time does it arrive? Reply as HH:MM only.',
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

async function runTask(config: Config, model: string, task: Task): Promise<TaskResult> {
  const dir = mkdtempSync(join(tmpdir(), 'quail-eval-'));
  for (const [f, body] of Object.entries(task.files ?? {})) {
    mkdirSync(join(dir, f, '..'), { recursive: true });
    writeFileSync(join(dir, f), body);
  }
  store.getDb().exec('DELETE FROM memories; DELETE FROM todos; DELETE FROM notes;');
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

export async function runEval(config: Config, models: string[], suites: string[] | undefined, log: (s: string) => void): Promise<TaskResult[]> {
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
        `    ${r.pass ? hex(theme.ok)('✔') : hex(theme.err)('✗')} ${hex(theme.muted)(t.suite.padEnd(9))} ${t.id.padEnd(22)} ${hex(theme.faint)(
          `${r.seconds.toFixed(1).padStart(5)}s`,
        )}${r.error ? hex(theme.err)(`  ${r.error.slice(0, 60)}`) : ''}`,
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
  const dir = join(DATA_DIR, 'evals');
  mkdirSync(dir, { recursive: true });
  const file = join(dir, `${new Date().toISOString().replace(/[:.]/g, '-')}.json`);
  writeFileSync(file, JSON.stringify(results, null, 2));
  return file;
}
