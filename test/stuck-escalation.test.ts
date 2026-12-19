import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { RepeatedCalls } from '../src/agent/repeats';
import type { AgentEvent } from '../src/agent/session';
import { admitCall } from '../src/agent/toolcall';
import { TurnState } from '../src/agent/turnstate';
import { type Config, DEFAULTS } from '../src/config';
import { DEFAULT_PROVIDERS, setProviders } from '../src/llm/providers';
import { readFileTool } from '../src/tools/fs';
import type { ToolDef } from '../src/tools/registry';
import { runCommandTool } from '../src/tools/shell';
import { FakeOpenAI } from './fake-openai';

/**
 * A model stuck in a loop (the same output over and over, the exact same call, or edits that keep failing the same
 * tests) won't get out on its own: waiting for escalateAfter ordinary strikes only spends more steps. These stops hand
 * the turn to the heavy model at once, and the same-output stop names the first error so the model reads the code.
 */

const FAILURE = [
  'FAIL test/app.test.js',
  "  ● renders › TypeError: Cannot read properties of undefined (reading 'then')",
  '      at useEffect (src/App.js:10:15)',
  '      at renderWithHooks (node_modules/react-dom/cjs/react-dom.development.js:14985:18)',
].join('\n');

describe('the first error of a same-output streak', () => {
  it('is the first line that looks like an error, trimmed', () => {
    const r = new RepeatedCalls();
    r.ran('run_command', { command: 'npm test' }, true, false, false, false, `> app@1 test\n${FAILURE}`);
    expect(r.firstError('run_command')).toBe('FAIL test/app.test.js');
  });

  it('skips a line that only says there were no errors', () => {
    const r = new RepeatedCalls();
    const out = `Found 0 errors. Watching for file changes.\n${'x'.repeat(80)}\nTypeError: total is undefined`;
    r.ran('run_command', { command: 'x' }, true, false, false, false, out);
    expect(r.firstError('run_command')).toBe('TypeError: total is undefined');
  });

  it('is cut to 200 characters', () => {
    const r = new RepeatedCalls();
    r.ran('run_command', { command: 'x' }, true, false, false, false, `Error: ${'x'.repeat(400)}`);
    expect(r.firstError('run_command')).toHaveLength(200);
  });

  it('is undefined when no line looks like an error, or the streak ended', () => {
    const r = new RepeatedCalls();
    r.ran('run_command', { command: 'x' }, true, false, false, false, 'all good here '.repeat(10));
    expect(r.firstError('run_command')).toBeUndefined();
    r.ran('run_command', { command: 'y' }, true, false, false, false, FAILURE);
    r.ran('edit_file', { path: 'a.js' }, true);
    expect(r.firstError('run_command')).toBeUndefined();
  });
});

const tools = (...defs: ToolDef[]) => new Map(defs.map((t) => [t.name, t]));
const callOf = (command: string) => ({ function: { name: 'run_command', arguments: { command } } });

describe('the refusals that escalate', () => {
  it('the same-output stop says what to read, and escalates', () => {
    const r = new RepeatedCalls();
    for (let n = 0; n < 3; n++) r.ran('run_command', { command: `${n}` }, true, false, false, false, FAILURE);
    const admitted = admitCall(callOf('npm test'), tools(runCommandTool, readFileTool), undefined, r);
    if (!('refusal' in admitted)) throw new Error('expected a refusal');
    expect(admitted.refusal.escalate).toBe(true);
    expect(admitted.refusal.history).toMatch(
      /The output's first error is: FAIL test\/app\.test\.js\. Read the code it points at with read_file\.$/,
    );
  });

  it('the same-output stop names no read_file when the agent has none', () => {
    const r = new RepeatedCalls();
    for (let n = 0; n < 3; n++) r.ran('run_command', { command: `${n}` }, true, false, false, false, FAILURE);
    const admitted = admitCall(callOf('npm test'), tools(runCommandTool), undefined, r);
    if (!('refusal' in admitted)) throw new Error('expected a refusal');
    expect(admitted.refusal.history).toMatch(
      /first error is: FAIL test\/app\.test\.js\. Read the code it points at\.$/,
    );
  });

  it('the exact-repeat stop escalates', () => {
    const r = new RepeatedCalls();
    r.ran('run_command', { command: 'ls' }, false);
    r.ran('run_command', { command: 'ls' }, false);
    const admitted = admitCall(callOf('ls'), tools(runCommandTool), undefined, r);
    if (!('refusal' in admitted)) throw new Error('expected a refusal');
    expect(admitted.refusal.refused).toBe('repeated');
    expect(admitted.refusal.escalate).toBe(true);
  });

  it('a strike that escalates at once still never escalates with escalateAfter 0, or twice', () => {
    const t = new TurnState(new Map());
    expect(t.strike(0, true)).toBe(false);
    expect(t.strike(3, true)).toBe(true);
    t.escalated = true;
    expect(t.strike(3, true)).toBe(false);
  });
});

const fake = new FakeOpenAI('llama');
beforeAll(async () => {
  await fake.start();
});
afterAll(() => {
  fake.close();
  setProviders(DEFAULT_PROVIDERS);
});
beforeEach(() => {
  fake.reset();
  setProviders({ ...DEFAULT_PROVIDERS, fake: { baseUrl: `${fake.base}/v1`, apiKey: 'k' } });
});

/** Runs a code-mode turn on fake/small with fake/heavy as the heavy model; the model makes `calls` in order. */
async function turn(
  calls: { name: string; arguments: Record<string, unknown> }[],
  opts: { escalateAfter?: number; stuckNudge?: boolean } = {},
) {
  const { createSession } = await import('../src/modes');
  const cwd = mkdtempSync(join(tmpdir(), 'quail-stuck-escalation-'));
  writeFileSync(join(cwd, 'log.txt'), `${FAILURE}\n`);
  const config: Config = {
    ...structuredClone(DEFAULTS),
    grounding: 'off',
    checkpoints: false,
    sandbox: false,
    escalateAfter: opts.escalateAfter ?? 3,
    // These tests are about the handover; a consult (the default) is test/consult.test.ts's.
    escalation: 'handover',
    checks: { ...DEFAULTS.checks, auto: 'off', lspDiagnostics: false, stuckNudge: !!opts.stuckNudge },
    models: { ...DEFAULTS.models, code: 'fake/small', chat: 'fake/small', heavy: 'fake/heavy', fast: 'fake/small' },
  };
  const s = createSession({ config, mode: 'code', cwd, model: 'fake/small' });
  s.auto = true;
  fake.script = [...calls.map((c) => ({ tool_calls: [{ function: c }] })), { content: 'done' }];
  const evs: AgentEvent[] = [];
  for await (const e of s.run('make the tests pass', {
    signal: new AbortController().signal,
    approve: async () => 'yes',
  }))
    evs.push(e);
  s.close();
  return evs;
}

const command = (c: string) => ({ name: 'run_command', arguments: { command: c } });
const escalations = (evs: AgentEvent[]) => evs.filter((e) => e.type === 'escalated');
/** The model each request went to, in order. */
const models = () => fake.requests.map((r) => r.model);

describe('a stuck model gets the heavy model at once', () => {
  it('a same-output stop escalates at once', async () => {
    // Three successful runs strike nothing; the stopped fourth is one strike of three, and still escalates.
    const evs = await turn([1, 2, 3, 4].map((n) => command(`cat log.txt; : ${n}`)));
    expect(escalations(evs)).toEqual([
      { type: 'escalated', from: 'fake/small', to: 'fake/heavy', reason: 'kept getting the same output' },
    ]);
    expect(models()).toEqual(['small', 'small', 'small', 'small', 'heavy']);
    const sent = fake.requests[4].messages as { content: string }[];
    expect(sent.at(-1)?.content).toContain(
      "The output's first error is: FAIL test/app.test.js. Read the code it points at with read_file.",
    );
  }, 20_000);

  it('the exact-repeat stop escalates', async () => {
    const read = { name: 'read_file', arguments: { path: 'log.txt' } };
    const evs = await turn([read, read, read]);
    expect(escalations(evs)).toMatchObject([{ reason: 'kept repeating the same call' }]);
    expect(models()).toEqual(['small', 'small', 'small', 'heavy']);
  }, 20_000);

  it('a StuckWatch firing escalates', async () => {
    const write = (n: number) => ({ name: 'write_file', arguments: { path: 'a.js', content: `x = ${n}\n` } });
    // Each failure is followed by a clean step, so the ordinary strikes never reach escalateAfter.
    const evs = await turn([write(1), command('exit 1'), write(2), command('exit 1')], { stuckNudge: true });
    expect(escalations(evs)).toMatchObject([{ reason: 'kept failing the same tests after edits' }]);
    expect(models().at(-1)).toBe('heavy');
  }, 20_000);

  it('nothing escalates with escalateAfter 0', async () => {
    const read = { name: 'read_file', arguments: { path: 'log.txt' } };
    const evs = await turn([...[1, 2, 3, 4].map((n) => command(`cat log.txt; : ${n}`)), read, read, read], {
      escalateAfter: 0,
    });
    expect(escalations(evs)).toEqual([]);
    expect(models().every((m) => m === 'small')).toBe(true);
  }, 20_000);
});
