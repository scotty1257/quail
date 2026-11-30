import { existsSync, mkdtempSync, readdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { type Config, DEFAULTS } from '../src/config';
import { diffSnapshots, endReason, type RunRecord, recordPath, runEval, type Task, toolCallsOf } from '../src/eval';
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
    expect(endReason({ aborted: false, stepLimit: false })).toBe('finished');
    expect(endReason({ aborted: false, stepLimit: true })).toBe('step-limit');
    expect(endReason({ aborted: true, stepLimit: false, error: 'timed out' })).toBe('timeout');
    expect(endReason({ aborted: false, stepLimit: false, error: 'boom' })).toBe('error');
  });
});
