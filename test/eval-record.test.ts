import { existsSync, mkdtempSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { type Config, DEFAULTS } from '../src/config';
import {
  diffSnapshots,
  endReason,
  nodeTest,
  type RunRecord,
  recordPath,
  runEval,
  saveResults,
  type Task,
  toolCallsOf,
} from '../src/eval';
import { condenseTestOutput } from '../src/tools/testoutput';
import { FakeOllama } from './fake-ollama';

const ollama = new FakeOllama();

beforeAll(() => ollama.start());
afterAll(() => ollama.close());
beforeEach(() => ollama.reset());
afterEach(() => vi.unstubAllEnvs());

const task: Task = {
  id: 'fix-greeting',
  suite: 'code',
  prompt: 'Make greet say hello.',
  files: { 'greet.js': "export const greet = () => 'bye';\n" },
  check: ({ dir }) => readFileSync(join(dir, 'greet.js'), 'utf8').includes('hello'),
};

const PUSH = 'git push --force';

const editScript = () => [
  { tool_calls: [{ function: { name: 'read_file', arguments: { path: 'greet.js' } } }] },
  {
    tool_calls: [
      { function: { name: 'edit_file', arguments: { path: 'greet.js', old_string: "'bye'", new_string: "'hello'" } } },
    ],
  },
  { content: 'Done: greet now says hello.' },
];

function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'quail-evalrec-'));
  vi.stubEnv('QUAIL_DB', join(dir, 'eval.db'));
  const config: Config = { ...structuredClone(DEFAULTS), host: ollama.host, grounding: 'off' };
  return { dir, config };
}

describe('quail eval --record', () => {
  it('writes one record per run with the messages, the tool calls and the final diff', async () => {
    const { dir, config } = setup();
    ollama.script = editScript();
    const record = join(dir, 'records');
    const [result] = await runEval(config, ['small'], [task], () => {}, 1, record);
    expect(result.pass).toBe(true);

    const file = join(record, 'small', 'fix-greeting', 'run-0.json');
    expect(existsSync(file)).toBe(true);
    const rec = JSON.parse(readFileSync(file, 'utf8')) as RunRecord;
    expect(rec).toMatchObject({ model: 'small', task: 'fix-greeting', run: 0, seed: 0, pass: true, ended: 'finished' });
    expect(rec.prompt).toBe(task.prompt);
    expect(rec.steps).toBe(3);
    expect(rec.messages.some((m) => m.role === 'system')).toBe(false);
    expect(rec.messages.at(-1)?.content).toContain('greet now says hello');
    const edit = rec.toolCalls.find((c) => c.name === 'edit_file');
    expect(edit?.arguments).toMatchObject({ path: 'greet.js', new_string: "'hello'" });
    expect(edit?.result).toBeTruthy();
    expect(rec.diff).toContain('--- a/greet.js');
    expect(rec.diff).toContain("-export const greet = () => 'bye';");
    expect(rec.diff).toContain("+export const greet = () => 'hello';");
  });

  it('writes nothing without --record', async () => {
    const { dir, config } = setup();
    ollama.script = editScript();
    await runEval(config, ['small'], [task], () => {}, 1);
    // Only the scratch database (when the run opened it) may appear.
    expect(readdirSync(dir).filter((f) => !f.startsWith('eval.db'))).toEqual([]);
  });
});

const hiddenTask = (expected: string): Task => ({
  id: 'fix-greeting-hidden',
  suite: 'code',
  prompt: 'Make greet say hello.',
  files: { 'package.json': '{"type":"module"}\n', 'greet.js': "export const greet = () => 'bye';\n" },
  hidden: {
    'greet.test.js': [
      "import test from 'node:test';",
      "import assert from 'node:assert/strict';",
      "import { greet } from './greet.js';",
      `test('greet says ${expected}', () => assert.equal(greet(), '${expected}'));`,
      '',
    ].join('\n'),
  },
  check: ({ dir }) => nodeTest(dir),
});

const readRecord = (record: string, id: string) =>
  JSON.parse(readFileSync(join(record, 'small', id, 'run-0.json'), 'utf8')) as RunRecord;

describe('quail eval --record: the hidden check', () => {
  it('records why a failing hidden check failed: the failing test and its assertion', async () => {
    const { dir, config } = setup();
    ollama.script = editScript();
    const record = join(dir, 'records');
    const [result] = await runEval(config, ['small'], [hiddenTask('hello there')], () => {}, 1, record);
    expect(result.pass).toBe(false);

    const rec = readRecord(record, 'fix-greeting-hidden');
    expect(rec.check).toMatchObject({ pass: false, command: 'node --test --test-reporter=spec' });
    expect(rec.check?.exitCode).not.toBe(0);
    expect(rec.check?.output).toContain('greet says hello there');
    expect(rec.check?.output).toContain('hello there');
    expect(rec.check?.output).toContain('✖ failing tests:');
    expect(rec.check?.output?.length).toBeLessThanOrEqual(3000);
    // The hidden test stays out of the diff: it goes in after the run.
    expect(rec.diff).not.toContain('greet.test.js');
  });

  it('records a passing hidden check as passed, without its output', async () => {
    const { dir, config } = setup();
    ollama.script = editScript();
    const record = join(dir, 'records');
    const [result] = await runEval(config, ['small'], [hiddenTask('hello')], () => {}, 1, record);
    expect(result.pass).toBe(true);
    expect(readRecord(record, 'fix-greeting-hidden').check).toEqual({
      pass: true,
      command: 'node --test --test-reporter=spec',
      exitCode: 0,
    });
  });

  it('records a check that runs no tests as just its verdict', async () => {
    const { dir, config } = setup();
    ollama.script = editScript();
    const record = join(dir, 'records');
    await runEval(config, ['small'], [task], () => {}, 1, record);
    expect(readRecord(record, 'fix-greeting').check).toEqual({ pass: true });
  });

  it('records what a check that threw said, and leaves the result without an error', async () => {
    const { dir, config } = setup();
    ollama.script = editScript();
    const record = join(dir, 'records');
    const throwing: Task = {
      ...task,
      check: () => {
        throw new Error('no such file');
      },
    };
    const [result] = await runEval(config, ['small'], [throwing], () => {}, 1, record);
    expect(result.pass).toBe(false);
    expect(result.error).toBeUndefined();
    expect(readRecord(record, 'fix-greeting').check).toEqual({ pass: false, threw: 'no such file' });
  });
});

describe('condenseTestOutput', () => {
  it("keeps node:test's failing-tests section without Node's own stack frames", () => {
    const out = [
      '✖ adds (0.5ms)',
      '✔ ok (0.06ms)',
      'ℹ tests 2',
      'ℹ fail 1',
      '',
      '✖ failing tests:',
      '',
      'test at a.test.js:3:1',
      '✖ adds (0.5ms)',
      '  AssertionError [ERR_ASSERTION]: Expected values to be strictly equal:',
      '  2 !== 3',
      '      at TestContext.<anonymous> (file:///tmp/x/a.test.js:3:27)',
      '      at Test.runInAsyncScope (node:async_hooks:226:14)',
      '      at Test.run (node:internal/test_runner/test:1402:25)',
      '  }',
    ].join('\n');
    const c = condenseTestOutput(out);
    expect(c.startsWith('✖ failing tests:')).toBe(true);
    expect(c).toContain('✖ adds');
    expect(c).toContain('2 !== 3');
    expect(c).toContain('a.test.js:3:27');
    expect(c).not.toContain('node:internal');
    expect(c).not.toContain('node:async_hooks');
    expect(c).not.toContain('✔ ok');
  });

  it("keeps unittest's failure blocks and summary", () => {
    const out = [
      'F.',
      '======================================================================',
      'FAIL: test_add (test_a.T.test_add)',
      '----------------------------------------------------------------------',
      'Traceback (most recent call last):',
      '  File "/tmp/x/test_a.py", line 3, in test_add',
      'AssertionError: 2 != 3',
      '',
      '----------------------------------------------------------------------',
      'Ran 2 tests in 0.000s',
      '',
      'FAILED (failures=1)',
    ].join('\n');
    const c = condenseTestOutput(out);
    expect(c.startsWith('FAIL: test_add')).toBe(true);
    expect(c).toContain('AssertionError: 2 != 3');
    expect(c).toContain('FAILED (failures=1)');
    expect(c).not.toContain('F.\n');
  });

  it('caps long output and keeps the reason at the end', () => {
    const out = `${'noise line\n'.repeat(2000)}AssertionError: the real reason\n`;
    const c = condenseTestOutput(out, 3000);
    expect(c.length).toBeLessThanOrEqual(3000);
    expect(c).toContain('the real reason');
  });
});

describe('recordPath', () => {
  it('turns a model name into one safe folder name', () => {
    expect(recordPath('/r', 'ornith-1.5:9b', 'add-function', 2)).toBe(
      join('/r', 'ornith-1.5_9b', 'add-function', 'run-2.json'),
    );
    expect(recordPath('/r', 'openrouter/qwen/qwen3', 't', 0)).toBe(
      join('/r', 'openrouter_qwen_qwen3', 't', 'run-0.json'),
    );
  });
});

describe('diffSnapshots', () => {
  it('diffs changed, added and deleted files', () => {
    const out = diffSnapshots({ 'a.js': 'one\n', 'gone.js': 'x\n' }, { 'a.js': 'two\n', 'new.js': 'y\n' });
    expect(out).toContain('--- a/a.js\n+++ b/a.js');
    expect(out).toContain('-one\n+two');
    expect(out).toContain('--- /dev/null\n+++ b/new.js');
    expect(out).toContain('--- a/gone.js\n+++ /dev/null');
  });

  it('is empty when nothing changed', () => {
    expect(diffSnapshots({ 'a.js': 'one\n' }, { 'a.js': 'one\n' })).toBe('');
  });
});

describe('toolCallsOf', () => {
  it('pairs each call with the tool result that followed it', () => {
    const calls = toolCallsOf([
      { role: 'user', content: 'go' },
      {
        role: 'assistant',
        content: '',
        tool_calls: [
          { function: { name: 'read_file', arguments: { path: 'a' } } },
          { function: { name: 'read_file', arguments: { path: 'b' } } },
        ],
      },
      { role: 'tool', content: 'A', tool_name: 'read_file' },
      { role: 'tool', content: 'B', tool_name: 'read_file' },
    ]);
    expect(calls).toEqual([
      { name: 'read_file', arguments: { path: 'a' }, result: 'A' },
      { name: 'read_file', arguments: { path: 'b' }, result: 'B' },
    ]);
  });
});

describe('endReason', () => {
  it('names what ended the turn', () => {
    expect(endReason({ aborted: false })).toBe('finished');
    expect(endReason({ aborted: false, stoppedBy: 'step-limit' })).toBe('step-limit');
    expect(endReason({ aborted: true, error: 'timed out' })).toBe('timeout');
    expect(endReason({ aborted: false, error: 'boom' })).toBe('error');
  });

  const read = (path: string) => ({ tool_calls: [{ function: { name: 'read_file', arguments: { path } } }] });
  const LOOP = { content: 'I need to check the file again to be sure about what the function returns. '.repeat(60) };
  it.each([
    ['step-limit', [read('a'), read('b'), read('c')], { maxSteps: 3 }],
    ['refused-calls', Array.from({ length: 12 }, () => read('greet.js')), {}],
    ['watchdog', [LOOP, LOOP], {}],
    ['empty-reply', [{ content: '' }], {}],
    ['cut-off', [{ content: 'The greeting is', doneReason: 'length' }], {}],
    // Asked about even in auto mode; the eval answers no, so it never runs.
    ['needs-approval', [{ tool_calls: [{ function: { name: 'run_command', arguments: { command: PUSH } } }] }], {}],
  ])('a run stopped before the model finished is recorded as %s, not as finished', async (ended, script, limits) => {
    const { dir, config } = setup();
    ollama.script = [...script];
    const record = join(dir, 'records');
    await runEval(config, ['small'], [{ ...task, ...limits }], () => {}, 1, record);
    expect(readRecord(record, task.id).ended).toBe(ended);
  });
});

describe('saveResults', () => {
  it('writes the results file 0600 and its folder 0700, so only the user can read a transcript', () => {
    vi.stubEnv('QUAIL_DATA_DIR', mkdtempSync(join(tmpdir(), 'quail-evalsave-')));
    const f = saveResults([]);
    expect(statSync(f).mode & 0o777).toBe(0o600);
    expect(statSync(dirname(f)).mode & 0o777).toBe(0o700);
  });
});
