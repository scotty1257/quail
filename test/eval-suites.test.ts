import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { LIVE_TASKS } from '../src/bench/tasks';
import { scoreRun, selectTasks, type Task, writeFiles } from '../src/eval';
import { lintCount } from '../src/eval/lint';
import { referenceDiff } from '../src/eval/quality';
import { SUITES } from '../src/eval/suites';

const hasPython = !spawnSync('python3', ['--version']).error;

/** Lay out `files` in a fresh folder, run `fn` on it, and remove it. */
function inFolder<T>(files: Record<string, string>, fn: (dir: string) => T): T {
  const dir = mkdtempSync(join(tmpdir(), 'quail-suite-'));
  try {
    writeFiles(dir, files);
    return fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const passes = (task: Task, files: Record<string, string>) =>
  inFolder({ ...files, ...task.hidden }, (dir) => task.check({ answer: '', dir }));

const isPython = (t: Task) => t.quality?.lint === 'py-compile';

/** The live task bodies at the baseline (commit a416cf3), hashed by the test below. */
const LIVE_BODIES: Record<string, string> = {
  'fix-off-by-one': '0d76c9b58a2cf199',
  'add-function': '704f24a65460ed7e',
  'rename-across-files': 'b25bc9a3f3bd64c3',
  'fix-missing-await': '1ba1ed940a1badc9',
  'add-cli-flag': '923637a2fc3a303a',
  'implement-lru': '238dc9ee3c9bc7fd',
  'extract-module': '16707dcbd00edc2c',
  'config-defaults': 'e4a2084a30420426',
  'write-tests': '1de1757ba8c542ab',
  'todo-feature': 'b4ba063ca4a376c1',
};

describe('the v06 suites', () => {
  it('has 24 tasks with unique ids, every one with quality metadata', () => {
    const ids = SUITES.v06.map((t) => t.id);
    expect(ids).toHaveLength(24);
    expect(new Set(ids).size).toBe(24);
    expect(SUITES.v06.filter((t) => !t.quality).map((t) => t.id)).toEqual([]);
    expect(SUITES.v06.filter(isPython)).toHaveLength(6);
  });

  it('starts with the 10 live tasks, their bodies as the baseline ran them', () => {
    // A hash of each task's prompt, files and check source as of the baseline. Changing a body makes its results
    // incomparable with earlier runs: give the task a new id (and the suite a new name) instead of updating a hash.
    // vitest numbers a module's imports (`__vi_import_3__.nodeTest`) by their order in the file, so the check's source
    // is read with those numbers stripped: moving or reordering an import must not look like a changed task body.
    const checkSource = (t: Task) => t.check.toString().replace(/__vi_import_\d+__/g, '__vi_import__');
    const bodyHash = (t: Task) =>
      createHash('sha256')
        .update(JSON.stringify([t.prompt, t.files, checkSource(t)]))
        .digest('hex')
        .slice(0, 16);
    expect(Object.fromEntries(SUITES.v06.slice(0, 10).map((t) => [t.id, bodyHash(t)]))).toEqual(LIVE_BODIES);
  });

  it('is what --suite v06 and --suite v06-small pick', () => {
    expect(selectTasks(['v06'], { live: LIVE_TASKS, ...SUITES })).toEqual(SUITES.v06);
    expect(selectTasks(['v06-small', 'live'], { live: LIVE_TASKS, ...SUITES })).toHaveLength(14);
  });

  it('has a 14-task small subset: the live tasks and two new ones per language', () => {
    const small = SUITES['v06-small'];
    expect(small).toHaveLength(14);
    expect(small.slice(0, 10)).toEqual(LIVE_TASKS);
    expect(small.slice(10).filter(isPython)).toHaveLength(2);
  });
});

describe.each(SUITES.v06.map((t) => [t.id, t] as const))('task %s', (_id, task) => {
  const skip = isPython(task) && !hasPython;
  const quality = task.quality!;
  const solved = { ...task.files, ...quality.reference };

  it.skipIf(skip)('fails its check as the task starts', () => {
    expect(passes(task, task.files ?? {})).toBe(false);
  });

  it.skipIf(skip)('passes its check, hidden tests included, with the reference solution', () => {
    expect(passes(task, solved)).toBe(true);
  });

  it.skipIf(skip)('scores the reference solution clean, tripping no check at all', () => {
    const lint = quality.lint;
    const before = lint ? inFolder(task.files ?? {}, (dir) => lintCount(lint, dir)) : 0;
    const after = lint ? inFolder(solved, (dir) => lintCount(lint, dir)) : 0;
    const scored = scoreRun(task, true, referenceDiff(task.files ?? {}, quality.reference), { before, after });
    expect(scored?.checks.filter((c) => c.tripped)).toEqual([]);
    expect(scored?.clean).toBe(true);
  });

  it('keeps its hidden tests out of the files the model sees', () => {
    for (const f of Object.keys(task.hidden ?? {})) expect(task.files).not.toHaveProperty(f);
  });
});

describe('lintCount', () => {
  it('counts the JS and TS files with a syntax error, ES-module .ts files included', () => {
    const dir = mkdtempSync(join(tmpdir(), 'quail-lint-'));
    // In a "type": "module" package, `node --check bad.ts` alone exits 0 without parsing the file.
    writeFileSync(join(dir, 'package.json'), '{"type":"module"}\n');
    writeFileSync(join(dir, 'ok.js'), 'export const a = 1;\n');
    writeFileSync(join(dir, 'ok.ts'), 'export function f<T>(xs: T[]): T[] {\n  return xs;\n}\n');
    writeFileSync(join(dir, 'bad.js'), 'export const = 1;\n');
    writeFileSync(join(dir, 'bad.ts'), 'export const a: string = 1 +;\n');
    writeFileSync(join(dir, 'enum.ts'), 'export enum E { A }\n');
    expect(lintCount('node-check', dir)).toBe(3);
  });

  it.skipIf(!hasPython)('counts the Python files py_compile rejects', () => {
    const dir = mkdtempSync(join(tmpdir(), 'quail-lint-'));
    writeFileSync(join(dir, 'ok.py'), 'x = 1\n');
    writeFileSync(join(dir, 'bad.py'), 'def f(:\n');
    expect(lintCount('py-compile', dir)).toBe(1);
  });
});
