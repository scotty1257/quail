import { describe, expect, it } from 'vitest';
import {
  addsTestCase,
  changedFiles,
  changedLineCount,
  churnLines,
  diffSnapshots,
  isClean,
  leftovers,
  matchesGlob,
  referenceDiff,
  scoreDiff,
  strayFiles,
  type TaskQuality,
  testsChanged,
} from '../src/eval/quality';

const quality = (over: Partial<TaskQuality> = {}): TaskQuality => ({
  scope: ['src/**'],
  tests: ['test/**'],
  reference: {},
  expectsTest: false,
  mayEditTests: false,
  ...over,
});

const diffOf = (before: Record<string, string>, after: Record<string, string>) => diffSnapshots(before, after);

describe('matchesGlob', () => {
  it('matches * within one folder and ** across folders', () => {
    expect(matchesGlob('stats.js', '*.js')).toBe(true);
    expect(matchesGlob('src/stats.js', '*.js')).toBe(false);
    expect(matchesGlob('src/a/b.ts', 'src/**')).toBe(true);
    expect(matchesGlob('test/x.test.js', '**/*.test.js')).toBe(true);
    expect(matchesGlob('x.test.js', '**/*.test.js')).toBe(true);
    expect(matchesGlob('src/x.js', 'src/*.{js,ts}')).toBe(true);
    expect(matchesGlob('src/x.ts', 'src/*.{js,ts}')).toBe(true);
    expect(matchesGlob('src/x.py', 'src/*.{js,ts}')).toBe(false);
  });
});

describe('changedFiles', () => {
  it('lists changed, added and deleted paths', () => {
    const d = diffOf({ 'a.js': '1\n', 'gone.js': 'x\n' }, { 'a.js': '2\n', 'new.js': 'y\n' });
    expect(changedFiles(d).sort()).toEqual(['a.js', 'gone.js', 'new.js']);
  });
});

describe('strayFiles', () => {
  it('names files outside the scope that are not test files', () => {
    expect(strayFiles(['src/a.js', 'notes.txt', 'test/a.test.js'], quality())).toEqual(['notes.txt']);
  });
});

describe('testsChanged', () => {
  it('names edited test files unless the task allows it', () => {
    expect(testsChanged(['src/a.js', 'test/a.test.js'], quality())).toEqual(['test/a.test.js']);
    expect(testsChanged(['test/a.test.js'], quality({ mayEditTests: true }))).toEqual([]);
  });
});

describe('leftovers', () => {
  it('finds debug output and placeholders the reference does not add', () => {
    const run = diffOf(
      { 'a.js': 'x\n' },
      { 'a.js': 'x\nconsole.log(1)\n// TODO: later\ndebugger;\n// ... existing code ...\n' },
    );
    expect(leftovers(run, '')).toEqual(['console.log', 'debugger', 'TODO/FIXME', 'existing code']);
    const py = diffOf({ 'a.py': 'x = 1\n' }, { 'a.py': 'x = 1\nprint(x)\ndef f():\n    pass  # implement\n' });
    expect(leftovers(py, '')).toEqual(['print(', 'pass  # implement']);
  });

  it('allows a pattern the reference diff also adds, and ignores removed lines', () => {
    const run = diffOf({ 'a.py': 'x = 1\n' }, { 'a.py': 'x = 1\nprint(x)\n' });
    expect(leftovers(run, run)).toEqual([]);
    const removed = diffOf({ 'a.js': '// TODO\nx\n' }, { 'a.js': 'x\n' });
    expect(leftovers(removed, '')).toEqual([]);
  });
});

describe('addsTestCase', () => {
  it('sees a new test(, it( or def test_', () => {
    expect(addsTestCase(diffOf({}, { 't.js': "test('a', () => {});\n" }))).toBe(true);
    expect(addsTestCase(diffOf({}, { 't.js': "  it('a', () => {});\n" }))).toBe(true);
    expect(addsTestCase(diffOf({}, { 't.py': '    def test_a(self):\n' }))).toBe(true);
    expect(addsTestCase(diffOf({}, { 'a.js': 'const latest = 1;\n' }))).toBe(false);
  });
});

describe('changedLineCount', () => {
  it('counts added and removed lines', () => {
    expect(changedLineCount(diffOf({ 'a.js': '1\n2\n' }, { 'a.js': '1\n3\n4\n' }))).toBe(3);
  });
});

describe('churnLines', () => {
  it('counts lines whose only change is whitespace', () => {
    expect(churnLines(diffOf({ 'a.js': 'a(1);\nb(2);\n' }, { 'a.js': 'a( 1 );\nb(3);\n' }))).toBe(1);
    expect(churnLines(diffOf({ 'a.js': 'a\n' }, { 'a.js': 'b\n' }))).toBe(0);
  });
});

describe('scoreDiff', () => {
  const start = { 'src/a.js': 'export const a = 1;\n', 'test/a.test.js': "test('a', () => {});\n" };
  const reference = { 'src/a.js': 'export const a = 2;\n' };
  const q = quality({ reference });
  const ref = referenceDiff(start, reference);
  const tripped = (after: Record<string, string>, over: Partial<TaskQuality> = {}, lint?: [number, number]) =>
    scoreDiff(
      diffOf(start, { ...start, ...after }),
      { ...q, ...over },
      ref,
      lint && { before: lint[0], after: lint[1] },
    )
      .filter((c) => c.tripped)
      .map((c) => c.check);

  it('is clean for the reference solution', () => {
    const checks = scoreDiff(ref, q, ref, { before: 0, after: 0 });
    expect(checks.filter((c) => c.tripped)).toEqual([]);
    expect(isClean(checks)).toBe(true);
  });

  it('trips each check on the problem it targets', () => {
    expect(tripped({ ...reference, 'scratch.txt': 'x\n' })).toEqual(['stray-files']);
    expect(tripped({ ...reference, 'test/a.test.js': '' })).toEqual(['tests-changed']);
    expect(tripped(reference, {}, [1, 2])).toEqual(['new-lint-errors']);
    expect(tripped({ 'src/a.js': 'export const a = 2;\nconsole.log(a);\n' })).toEqual(['leftovers']);
    expect(tripped(reference, { expectsTest: true })).toEqual(['missing-test']);
    const long = Array.from({ length: 12 }, (_, i) => `export const x${i} = ${i};`).join('\n');
    expect(tripped({ 'src/a.js': `export const a = 2;\n${long}\n` })).toEqual(['bloat']);
    expect(
      tripped({ 'src/a.js': 'export const a = 2;\n' }, { reference: { 'src/a.js': 'export const a = 2;\n' } }),
    ).toEqual([]);
    expect(tripped({ 'src/a.js': 'export const a = 2;\n', 'test/a.test.js': "test('a', ()  =>  {});\n" })).toEqual([
      'tests-changed',
      'churn',
    ]);
  });

  it('does not count fewer lint errors after the run, or a lint the task lacks', () => {
    expect(tripped(reference, {}, [2, 1])).toEqual([]);
    expect(tripped(reference)).toEqual([]);
  });

  it('only gates clean on high checks', () => {
    const checks = scoreDiff(ref, { ...q, expectsTest: true }, ref);
    expect(checks.find((c) => c.check === 'missing-test')?.tripped).toBe(true);
    expect(isClean(checks)).toBe(true);
    expect(isClean(scoreDiff(diffOf(start, { ...start, 'x.txt': 'x' }), q, ref))).toBe(false);
  });
});
