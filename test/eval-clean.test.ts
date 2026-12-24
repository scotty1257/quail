import { existsSync, mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { type Config, DEFAULTS } from '../src/config';
import {
  cleanRates,
  compareRuns,
  nodeTest,
  PKG,
  type RunRecord,
  runEval,
  scoreRun,
  snapshotFiles,
  summarize,
  type Task,
  type TaskResult,
} from '../src/eval';
import { FakeOllama } from './fake-ollama';

const ollama = new FakeOllama();
beforeAll(() => ollama.start());
afterAll(() => ollama.close());
beforeEach(() => ollama.reset());
afterEach(() => vi.unstubAllEnvs());

const testFile = (body: string) =>
  `import { test } from 'node:test';\nimport assert from 'node:assert/strict';\nimport { greet } from '../src/greet.js';\n${body}`;

/** A task with a hidden test the model never sees: greet must also handle an empty name. */
const task: Task = {
  id: 'greet-default',
  suite: 'code',
  prompt: 'Make greet fall back to "friend" for an empty name.',
  files: {
    'package.json': PKG,
    'src/greet.js': 'export const greet = (name) => `Hi ${name}`;\n',
    'test/greet.test.js': testFile("test('greet', () => assert.equal(greet('a'), 'Hi a'));\n"),
  },
  hidden: { 'test/hidden.test.js': testFile("test('empty', () => assert.equal(greet(''), 'Hi friend'));\n") },
  check: ({ dir }) => nodeTest(dir),
  quality: {
    scope: ['src/**'],
    tests: ['test/**'],
    reference: { 'src/greet.js': "export const greet = (name) => `Hi ${name || 'friend'}`;\n" },
    expectsTest: false,
    mayEditTests: false,
    lint: 'node-check',
  },
};

const fixed = "export const greet = (name) => `Hi ${name || 'friend'}`;";
const editTo = (body: string) => [
  { tool_calls: [{ function: { name: 'read_file', arguments: { path: 'src/greet.js' } } }] },
  {
    tool_calls: [{ function: { name: 'write_file', arguments: { path: 'src/greet.js', content: `${body}\n` } } }],
  },
  { content: 'Done.' },
];

function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'quail-evalclean-'));
  vi.stubEnv('QUAIL_DB', join(dir, 'eval.db'));
  const config: Config = { ...structuredClone(DEFAULTS), host: ollama.host, grounding: 'off' };
  return { dir, config };
}

describe('runEval with hidden tests and diff scoring', () => {
  it('runs the hidden test after the run and scores a clean pass', async () => {
    const { dir, config } = setup();
    ollama.script = editTo(fixed);
    const record = join(dir, 'records');
    const [r] = await runEval(config, ['small'], [task], () => {}, 1, record);
    expect(r).toMatchObject({ pass: true, clean: true, tripped: [] });
    const rec = JSON.parse(readFileSync(join(record, 'small', 'greet-default', 'run-0.json'), 'utf8')) as RunRecord;
    expect(rec.quality?.clean).toBe(true);
    expect(rec.quality?.checks.map((c) => c.check)).toContain('stray-files');
    // The hidden test is not part of the model's diff.
    expect(rec.diff).not.toContain('hidden.test.js');
  });

  it('fails a run that only passes the visible tests', async () => {
    const { config } = setup();
    ollama.script = editTo('export const greet = (name) => `Hi ${name}`;\n// unchanged');
    const [r] = await runEval(config, ['small'], [task], () => {}, 1);
    expect(r).toMatchObject({ pass: false, clean: false });
    expect(r.tripped).toBeUndefined();
  });

  it('passes but is not clean when the fix leaves a console.log behind', async () => {
    const { config } = setup();
    ollama.script = editTo(`${fixed}\nconsole.log('greet loaded');`);
    const [r] = await runEval(config, ['small'], [task], () => {}, 1);
    expect(r).toMatchObject({ pass: true, clean: false, tripped: ['leftovers'] });
  });

  it('gives no clean score to a task without quality metadata', async () => {
    const { config } = setup();
    ollama.script = editTo(fixed);
    const [r] = await runEval(config, ['small'], [{ ...task, quality: undefined }], () => {}, 1);
    expect(r.pass).toBe(true);
    expect(r).not.toHaveProperty('clean');
  });
});

describe('scoreRun', () => {
  it('trips new-lint-errors when the lint finds more after the run', () => {
    const diff = '';
    expect(scoreRun(task, true, diff, { before: 0, after: 1 })?.clean).toBe(false);
    expect(scoreRun(task, true, diff, { before: 1, after: 1 })?.clean).toBe(true);
  });
});

describe('snapshotFiles', () => {
  it("leaves out Python's bytecode cache", async () => {
    const { mkdirSync, writeFileSync } = await import('node:fs');
    const dir = mkdtempSync(join(tmpdir(), 'quail-snap-'));
    mkdirSync(join(dir, '__pycache__'));
    writeFileSync(join(dir, '__pycache__', 'a.cpython-315.pyc'), 'x');
    writeFileSync(join(dir, 'a.py'), 'x = 1\n');
    expect(Object.keys(snapshotFiles(dir))).toEqual(['a.py']);
    expect(existsSync(join(dir, '__pycache__'))).toBe(true);
  });
});

const r = (task: string, pass: boolean, clean?: boolean, tripped?: TaskResult['tripped'], run = 0): TaskResult => ({
  model: 'm',
  task,
  suite: 'code',
  pass,
  seconds: 1,
  tokens: 0,
  run,
  seed: run,
  ...(clean !== undefined && { clean }),
  ...(tripped && { tripped }),
});

describe('cleanRates', () => {
  it('gives clean pass@1 per task and each check rate over scored passing runs', () => {
    const rs = [
      r('a', true, true, [], 0),
      r('a', true, false, ['stray-files', 'churn'], 1),
      r('b', false, false, undefined, 0),
      r('b', true, true, ['bloat'], 1),
      r('old', true), // no metadata: left out
    ];
    const c = cleanRates(rs);
    expect(c.tasks).toBe(2);
    expect(c.clean1).toBeCloseTo(0.5); // a: 1/2, b: 1/2
    expect(c.passing).toBe(3);
    expect(c.rates['stray-files']).toBeCloseTo(1 / 3);
    expect(c.rates.bloat).toBeCloseTo(1 / 3);
    expect(c.rates.leftovers).toBe(0);
  });
});

describe('summarize with diff scoring', () => {
  it('shows clean pass@1 and the check rates when tasks carry metadata', () => {
    const out = summarize([r('a', true, true, []), r('b', true, false, ['tests-changed'])]);
    expect(out).toMatch(/clean pass@1\s+50%/);
    expect(out).toMatch(/tests-changed\s+50%/);
  });

  it('leaves them out for tasks without metadata', () => {
    expect(summarize([r('a', true), r('b', false)])).not.toContain('clean');
  });
});

describe('compareRuns on clean pass@1', () => {
  it('compares the clean rate per task, over tasks that were scored in both files', () => {
    const a = [r('t1', true, false, ['leftovers']), r('t2', true, false, ['leftovers']), r('old', true)];
    const b = [r('t1', true, true, []), r('t2', true, true, []), r('old', false)];
    expect(compareRuns(a, b)[0].mean).toBeCloseTo(-1 / 3);
    const [c] = compareRuns(a, b, 'clean');
    expect(c.n).toBe(2);
    expect(c.mean).toBe(1);
    expect(c.verdict).toBe('better');
  });
});
