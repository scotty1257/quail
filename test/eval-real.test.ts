import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { selectTasks, type Task, taskLimits, writeFiles } from '../src/eval';
import { bigRepo, REAL_TASKS } from '../src/eval/real';
import { SUITES } from '../src/eval/suites';
import { nodeTest, pythonTest } from '../src/eval/task';

/**
 * The reference solutions, one folder per task id holding the files that differ from the task's start. They live
 * here rather than in src/ so a model run through quail can never read them.
 */
const SOLUTIONS = join(import.meta.dirname, 'fixtures', 'eval-real');

/** Every file under `dir`, keyed by its path relative to `dir`. */
function readTree(dir: string, prefix = ''): Record<string, string> {
  const files: Record<string, string> = {};
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    const rel = prefix ? `${prefix}/${name}` : name;
    if (statSync(path).isDirectory()) Object.assign(files, readTree(path, rel));
    else files[rel] = readFileSync(path, 'utf8');
  }
  return files;
}

/** Lay out `files` in a fresh folder, run `fn` on it, and remove it. */
function inFolder<T>(files: Record<string, string>, fn: (dir: string) => T): T {
  const dir = mkdtempSync(join(tmpdir(), 'quail-real-'));
  try {
    writeFiles(dir, files);
    return fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const task = (id: string) => {
  const found = REAL_TASKS.find((t) => t.id === id);
  if (!found) throw new Error(`no task ${id}`);
  return found;
};

/** The task's files with its reference solution laid over them. */
const solved = (t: Task) => ({ ...t.files, ...readTree(join(SOLUTIONS, t.id)) });

/** Whether the task's check passes on `files` once its hidden tests are copied in, as `quail eval` does after a run. */
const checkPasses = (t: Task, files: Record<string, string>) =>
  inFolder({ ...files, ...t.hidden }, (dir) => t.check({ answer: '', dir }));

// The checks' test processes inherit this environment: a value exported in the shell must not change a result.
beforeEach(() => {
  vi.stubEnv('TODO_DB', undefined);
  vi.stubEnv('SNAKE_SCORES', undefined);
});

/** How long one task's check may take: it compiles and runs real tests. */
const CHECK_TIMEOUT = 60_000;

describe('taskLimits', () => {
  it('keeps the old 15 steps and 240 s for a task that sets neither', () => {
    expect(taskLimits({})).toEqual({ maxSteps: 15, timeoutMs: 240_000 });
  });

  it("uses a task's own step and time limits", () => {
    expect(taskLimits({ maxSteps: 40, timeoutSec: 900 })).toEqual({ maxSteps: 40, timeoutMs: 900_000 });
    expect(taskLimits({ timeoutSec: 60 })).toEqual({ maxSteps: 15, timeoutMs: 60_000 });
  });
});

describe('the v07-real suite', () => {
  it('is six code tasks with unique ids, each given 40 steps and 15 minutes', () => {
    expect(SUITES['v07-real']).toBe(REAL_TASKS);
    expect(selectTasks(['v07-real'], SUITES)).toEqual(REAL_TASKS);
    const ids = REAL_TASKS.map((t) => t.id);
    expect(ids).toHaveLength(6);
    expect(new Set(ids).size).toBe(6);
    for (const t of REAL_TASKS) {
      expect(t.suite).toBe('code');
      expect(taskLimits(t)).toEqual({ maxSteps: 40, timeoutMs: 900_000 });
    }
  });

  it.each(REAL_TASKS.map((t) => [t.id, t] as const))(
    '%s keeps its hidden tests out of the files the model sees',
    (_id, t) => {
      expect(Object.keys(t.hidden ?? {}).length).toBeGreaterThan(0);
      for (const f of Object.keys(t.hidden ?? {})) expect(t.files).not.toHaveProperty(f);
    },
  );

  // The checks run real test commands, and clang++ alone takes several seconds when an eval or another check shares
  // the machine: the default 5 s timed out there.
  it.each(REAL_TASKS.map((t) => [t.id, t] as const))(
    '%s fails its check as the task starts',
    (_id, t) => {
      expect(checkPasses(t, t.files ?? {})).toBe(false);
    },
    CHECK_TIMEOUT,
  );

  it.each(REAL_TASKS.map((t) => [t.id, t] as const))(
    '%s passes its check, hidden tests included, with the reference solution',
    (_id, t) => {
      expect(checkPasses(t, solved(t))).toBe(true);
    },
    CHECK_TIMEOUT,
  );
});

describe('real-persist-todos', () => {
  const t = task('real-persist-todos');

  it('starts with passing visible tests', () => {
    expect(inFolder(t.files ?? {}, nodeTest)).toBe(true);
  });

  it('fails when the code persists but the tests still share a real todos.json', () => {
    expect(checkPasses(t, { ...solved(t), 'test/todos.test.js': t.files?.['test/todos.test.js'] ?? '' })).toBe(false);
  });
});

describe('real-toml-subset', () => {
  it('starts with only the description, which names both exports', () => {
    const t = task('real-toml-subset');
    expect(Object.keys(t.files ?? {}).sort()).toEqual(['README.md', 'package.json']);
    expect(t.files?.['README.md']).toContain('`parse(text)` and `TomlError`');
    expect(t.prompt).toContain('`line` property');
  });
});

describe('real-snake-features', () => {
  const t = task('real-snake-features');

  it('starts with passing visible tests', () => {
    expect(inFolder(t.files ?? {}, nodeTest)).toBe(true);
  });

  it('fails when one of the four features is missing', () => {
    const { 'scores.js': _scores, ...noHighScore } = solved(t);
    expect(checkPasses(t, noHighScore)).toBe(false);
  });
});

describe('real-big-repo-wrap', () => {
  const t = task('real-big-repo-wrap');

  it('is a repo of about 150 files, generated the same way every time', () => {
    const files = Object.keys(bigRepo());
    expect(files.length).toBeGreaterThanOrEqual(140);
    expect(files.length).toBeLessThanOrEqual(180);
    expect(bigRepo()).toEqual(t.files);
  });

  it('names the function but not the file, so the model has to search', () => {
    expect(t.prompt).toContain('commandLabel(command, width)');
    expect(t.prompt).not.toMatch(/label\.js|src\/ui|transcript\//);
  });

  it('starts with passing visible tests', () => {
    expect(inFolder(t.files ?? {}, nodeTest)).toBe(true);
  });

  it('fails when commandLabel wraps but the transcript row was not updated', () => {
    const { 'src/ui/transcript/row.js': _row, ...labelOnly } = solved(t);
    expect(checkPasses(t, labelOnly)).toBe(false);
  });

  it('fails when the shared truncate was changed and its tests edited to match', () => {
    const files = solved(t);
    const edited = files['test/util/text.test.js'].replace("'a lon…'", "'a long'");
    expect(checkPasses(t, { ...files, 'test/util/text.test.js': edited })).toBe(false);
  });
});

describe('real-buried-trace', () => {
  const t = task('real-buried-trace');

  it('starts with failing visible tests, one an error raised in render.py', () => {
    expect(inFolder(t.files ?? {}, pythonTest)).toBe(false);
    expect(t.files?.['billing/render.py']).toContain('raise ReportError');
  });

  it('fails when the visible test is edited instead of the code', () => {
    const files = solved(t);
    const edited = `${files['test_report.py']}\n# edited\n`;
    expect(checkPasses(t, { ...files, 'test_report.py': edited })).toBe(false);
  });

  it('fails when report.py rounds its total instead of fmt.py being fixed', () => {
    const report = t.files?.['billing/report.py'] ?? '';
    const patched = report.replace(
      'total = sum(amount for _, amount in rows)',
      'total = sum(amount for _, amount in rows) + 0.001',
    );
    expect(patched).not.toBe(report);
    expect(checkPasses(t, { ...t.files, 'billing/report.py': patched })).toBe(false);
  });
});

describe('real-cpp-header', () => {
  it('starts with a header that declares StrBuf and defines nothing', () => {
    const t = task('real-cpp-header');
    expect(Object.keys(t.files ?? {}).sort()).toEqual(['strbuf.hpp', 'test_strbuf.cpp']);
    expect(t.files?.['strbuf.hpp']).not.toMatch(/\{\s*return/);
  });
});
