import { execFileSync } from 'node:child_process';
import type { TaskQuality } from './quality';

/**
 * One `quail eval` task. Every task is checked mechanically (tests pass, DB rows exist, regex matches). It lives in
 * its own module so the task suites under src/eval/ can build on it without importing src/eval.ts.
 */
export interface Task {
  id: string;
  suite: 'code' | 'assistant' | 'ask';
  prompt: string;
  files?: Record<string, string>;
  /**
   * Files copied into the task folder only after the run, just before `check`: the hidden tests. The model never sees
   * them, so it can't pass by editing them, and they aren't part of the run's diff.
   */
  hidden?: Record<string, string>;
  setup?: () => void;
  check: (o: { answer: string; dir: string }) => boolean;
  /** What diff-quality scoring needs. Tasks without it get no clean score. */
  quality?: TaskQuality;
}

/** Whether `node --test` passes in `dir` (Node finds `*.test.js` and, with type stripping, `*.test.ts`). */
export const nodeTest = (dir: string) => {
  try {
    execFileSync('node', ['--test'], { cwd: dir, stdio: 'ignore', timeout: 30000 });
    return true;
  } catch {
    return false;
  }
};

/**
 * Whether `python3 -m unittest` passes in `dir`. `-B` keeps __pycache__ out of the folder. Since Python 3.12 a run
 * that finds no tests fails too, so deleting the tests doesn't pass.
 */
export const pythonTest = (dir: string) => {
  try {
    execFileSync('python3', ['-B', '-m', 'unittest'], { cwd: dir, stdio: 'ignore', timeout: 30000 });
    return true;
  } catch {
    return false;
  }
};

export const PKG = '{"type":"module","scripts":{"test":"node --test"}}\n';
