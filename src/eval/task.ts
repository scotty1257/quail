import { spawnSync } from 'node:child_process';
import { readdirSync } from 'node:fs';
import { basename, isAbsolute } from 'node:path';
import { trustedProgram } from '../sandbox';
import { condenseTestOutput } from '../tools/testoutput';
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
  /**
   * The run's step limit, 15 when not given. The small tasks finish well inside 15; the v07-real tasks are modelled on
   * sessions that needed dozens of steps (search a big repo, write a long file in parts), so a tight limit would
   * measure the limit rather than the model.
   */
  maxSteps?: number;
  /** The run's wall-clock limit in seconds, 240 when not given; long tasks on local hardware need more. */
  timeoutSec?: number;
}

/** One test command a check ran: what it was, how it exited (null when killed by the timeout) and what it printed. */
interface TestRun {
  command: string;
  exitCode: number | null;
  output: string;
}

/** The test runs of the check in progress, while `runCheck` is collecting them; checks are synchronous. */
let collecting: TestRun[] | undefined;

/**
 * Run a test command in `dir`, note it for `runCheck` (an installed program by its name alone), and say whether it
 * exited 0 within 30 s.
 */
function runTests(dir: string, cmd: string, args: string[]): boolean {
  // A generous buffer: running out of it would kill the tests and fail a run that passed.
  const r = spawnSync(cmd, args, {
    cwd: dir,
    stdio: ['ignore', 'pipe', 'pipe'],
    encoding: 'utf8',
    timeout: 30000,
    maxBuffer: 64 * 1024 * 1024,
  });
  const output = [r.stdout, r.stderr, r.error?.message].filter(Boolean).join('\n');
  collecting?.push({
    command: [isAbsolute(cmd) ? basename(cmd) : cmd, ...args.filter((a) => a !== '-B')].join(' '),
    exitCode: r.status,
    output,
  });
  return !r.error && r.status === 0;
}

/**
 * Whether `node --test` passes in `dir` (Node finds `*.test.js` and, with type stripping, `*.test.ts`). The spec
 * reporter is named because Node 22 writes TAP when stdout isn't a terminal, and condenseTestOutput reads spec's
 * `✖ failing tests:` section.
 */
export const nodeTest = (dir: string) => runTests(dir, trustedProgram('node', dir), ['--test', '--test-reporter=spec']);

/**
 * Whether `python3 -m unittest` passes in `dir`. `-B` keeps __pycache__ out of the folder. Since Python 3.12 a run
 * that finds no tests fails too, so deleting the tests doesn't pass.
 */
export const pythonTest = (dir: string) => runTests(dir, trustedProgram('python3', dir), ['-B', '-m', 'unittest']);

/**
 * Whether the C++ test file `test` builds and passes in `dir`. It is compiled with every `.cpp` file there that isn't
 * a test (`test_*.cpp`), as C++17 with warnings as errors, into a binary named after the test, which must exit 0.
 */
export function cppTest(dir: string, test: string): boolean {
  const sources = readdirSync(dir).filter((f) => f.endsWith('.cpp') && !f.startsWith('test_'));
  const bin = test.replace(/\.cpp$/, '');
  const flags = ['-std=c++17', '-Wall', '-Wextra', '-Werror'];
  return (
    runTests(dir, trustedProgram('clang++', dir), [...flags, '-o', bin, test, ...sources.sort()]) &&
    runTests(dir, `./${bin}`, [])
  );
}

/**
 * The hidden check's verdict as `--record` saves it. With tests, the last test command it ran and, when the check
 * failed, that command's output cut down to the failing tests: enough to see which assertion failed without re-running
 * the hidden tests by hand. A check that threw has the message instead.
 */
export interface HiddenCheck {
  pass: boolean;
  command?: string;
  exitCode?: number | null;
  output?: string;
  threw?: string;
}

/** Run `task.check` and say what it found. A check that throws fails, as it always has. */
export function runCheck(task: Task, o: { answer: string; dir: string }): HiddenCheck {
  const runs: TestRun[] = [];
  collecting = runs;
  let pass = false;
  let threw: string | undefined;
  try {
    pass = task.check(o);
  } catch (e) {
    threw = (e as Error).message;
  } finally {
    collecting = undefined;
  }
  const last = runs.at(-1);
  return {
    pass,
    ...(last && { command: last.command, exitCode: last.exitCode }),
    ...(last && !pass && last.exitCode !== 0 && { output: condenseTestOutput(last.output) }),
    ...(threw !== undefined && { threw }),
  };
}

export const PKG = '{"type":"module","scripts":{"test":"node --test"}}\n';
