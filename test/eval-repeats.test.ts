import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { type Config, DEFAULTS } from '../src/config';
import {
  compareRuns,
  loadEvalHistory,
  namedTasks,
  runEval,
  selectTasks,
  suggestModels,
  summarize,
  TASKS,
  type Task,
  type TaskResult,
} from '../src/eval';
import type { ChatRequest } from '../src/llm/backend';
import { OllamaBackend } from '../src/llm/ollama';
import { OpenAIBackend } from '../src/llm/openai';
import { FakeOllama } from './fake-ollama';
import { FakeOpenAI } from './fake-openai';

const ollama = new FakeOllama();
const openai = new FakeOpenAI('openai');

beforeAll(async () => {
  await ollama.start();
  await openai.start();
});
afterAll(() => {
  ollama.close();
  openai.close();
});
beforeEach(() => {
  ollama.reset();
  openai.reset();
});
afterEach(() => vi.unstubAllEnvs());

const request = (seed?: number): ChatRequest => ({
  model: 'small',
  messages: [{ role: 'user', content: 'hi' }],
  ...(seed !== undefined ? { seed } : {}),
});

async function drain(gen: AsyncIterable<unknown>) {
  for await (const _ of gen);
}

const openaiBackend = () =>
  new OpenAIBackend({
    provider: 'fake',
    kind: 'openai',
    id: 'm',
    baseUrl: `${openai.base}/v1`,
    apiKey: 'k',
    keyHint: '',
    headers: {},
    body: {},
  });

describe('the seed on a request', () => {
  it('reaches Ollama as options.seed only when set', async () => {
    await drain(new OllamaBackend(ollama.host).chat(request(3)));
    await drain(new OllamaBackend(ollama.host).chat(request()));
    expect(ollama.requests[0].options?.seed).toBe(3);
    expect(ollama.requests[1].options).not.toHaveProperty('seed');
  });

  it('reaches an OpenAI-compatible server as seed only when set', async () => {
    await drain(openaiBackend().chat(request(0)));
    await drain(openaiBackend().chat(request()));
    expect(openai.requests[0].seed).toBe(0);
    expect(openai.requests[1]).not.toHaveProperty('seed');
  });
});

describe('runEval with repeats', () => {
  it('runs each task K times with seeds 0..K-1 at the configured temperature', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'quail-evalrep-'));
    vi.stubEnv('QUAIL_DB', join(dir, 'eval.db'));
    const config: Config = { ...structuredClone(DEFAULTS), host: ollama.host, grounding: 'off' };
    ollama.script = [{ content: '391' }, { content: 'no idea' }, { content: '391' }];
    const tasks = TASKS.filter((t) => t.id === 'arithmetic');
    const results = await runEval(config, ['small'], tasks, () => {}, 3);
    expect(results.map((r) => [r.run, r.seed, r.pass])).toEqual([
      [0, 0, true],
      [1, 1, false],
      [2, 2, true],
    ]);
    expect(ollama.requests.map((r) => r.options?.seed)).toEqual([0, 1, 2]);
    expect(ollama.requests.map((r) => r.options?.temperature)).toEqual([0.6, 0.6, 0.6]);
  });
});

const r = (model: string, task: string, pass: boolean, run = 0, suite = 'code', seconds = 10): TaskResult => ({
  model,
  task,
  suite,
  pass,
  seconds,
  tokens: 0,
  run,
  seed: run,
});

describe('summarize', () => {
  it('reports k/K per task, pass@1 and pass^K when tasks ran more than once', () => {
    const out = summarize([r('m', 'a', true, 0), r('m', 'a', true, 1), r('m', 'b', true, 0), r('m', 'b', false, 1)]);
    expect(out).toContain('2/2');
    expect(out).toContain('1/2');
    expect(out).toMatch(/pass@1\s+75%/);
    expect(out).toMatch(/pass\^2\s+50%/);
  });

  it('keeps the single-run summary as it was', () => {
    const out = summarize([r('m', 'a', true), r('m', 'b', false)]);
    expect(out).not.toContain('pass@1');
    expect(out).toContain('1/2');
  });
});

describe('namedTasks', () => {
  const task = (id: string): Task => ({ id, suite: 'code', prompt: '', check: () => true });
  const all = [task('a'), task('b'), task('c')];

  it('picks the tasks named, in their own order, and every one when none is', () => {
    expect(namedTasks(all, 'c, a')).toEqual({ tasks: [all[0], all[2]], unknown: [] });
    expect(namedTasks(all, undefined)).toEqual({ tasks: all, unknown: [] });
  });

  it('hands back the names no task has, an empty one included', () => {
    expect(namedTasks(all, 'a,nope,').unknown).toEqual(['nope', '']);
  });
});

describe('selectTasks', () => {
  const live: Task[] = [{ id: 'live-1', suite: 'code', prompt: '', check: () => true }];
  it('picks the live coding tasks for --suite live, alongside other suites', () => {
    expect(selectTasks(['live'], { live }).map((t) => t.id)).toEqual(['live-1']);
    const mixed = selectTasks(['live', 'ask'], { live });
    expect(mixed[0].id).toBe('live-1');
    expect(mixed.slice(1).every((t) => t.suite === 'ask')).toBe(true);
  });
  it('runs every eval task when no suite is given', () => {
    expect(selectTasks(undefined, { live })).toEqual(TASKS);
  });
});

describe('compareRuns', () => {
  it('computes the mean difference and a 95% interval over shared tasks', () => {
    // Per-task pass rates: a = [0, 0.5, 1, 0.5], b = [1, 1, 1, 1] → diffs [1, 0.5, 0, 0.5]; x is only in a.
    const a = [
      r('m', 't1', false, 0),
      r('m', 't1', false, 1),
      r('m', 't2', true, 0),
      r('m', 't2', false, 1),
      r('m', 't3', true, 0),
      r('m', 't3', true, 1),
      r('m', 't4', false, 0),
      r('m', 't4', true, 1),
      r('m', 'x', true, 0),
      r('only-a', 't1', true, 0),
    ];
    const b = ['t1', 't2', 't3', 't4', 'y'].flatMap((t) => [r('m', t, true, 0), r('m', t, true, 1)]);
    const [c] = compareRuns(a, b);
    expect(c.model).toBe('m');
    expect(c.n).toBe(4);
    expect(c.mean).toBeCloseTo(0.5);
    // sd = sqrt(((0.5)^2 + 0 + (0.5)^2 + 0) / 3) = sqrt(1/6); half-width = 1.96 * sd / 2
    const half = (1.96 * Math.sqrt(1 / 6)) / 2;
    expect(c.low).toBeCloseTo(0.5 - half);
    expect(c.high).toBeCloseTo(0.5 + half);
    expect(c.verdict).toBe('better');
    expect(c.moved.map((m) => m.task)).toEqual(['t1', 't2', 't4']);
    expect(c.onlyA).toEqual(['x']);
    expect(c.onlyB).toEqual(['y']);
  });

  it('says "no clear change" when the interval spans zero, and "worse" when it is below', () => {
    const tasks = ['t1', 't2', 't3'];
    const a = tasks.map((t) => r('m', t, true));
    const mixed = [r('m', 't1', false), r('m', 't2', true), r('m', 't3', true)];
    expect(compareRuns(a, mixed)[0].verdict).toBe('no clear change');
    const allFail = tasks.map((t) => r('m', t, false));
    const [worse] = compareRuns(a, allFail);
    expect(worse.mean).toBe(-1);
    expect(worse.verdict).toBe('worse'); // every task dropped by the same amount: sd = 0, interval [-1, -1]
  });

  it('cannot call a change from a single shared task', () => {
    const [c] = compareRuns([r('m', 't1', false)], [r('m', 't1', true)]);
    expect(c.n).toBe(1);
    expect(c.verdict).toBe('no clear change');
  });

  it('leaves out models that are not in both files', () => {
    expect(compareRuns([r('a', 't', true)], [r('b', 't', true)])).toEqual([]);
  });
});

describe('suggestModels with repeats', () => {
  it('averages every run in the latest saved file that has the pair', () => {
    const dir = mkdtempSync(join(tmpdir(), 'qe-rep-'));
    // big passed once in an old file, then 1 of 4 in the newest one; small passed 3 of 4 in the middle file.
    writeFileSync(join(dir, '2026-01-01.json'), JSON.stringify([r('big', 'a', true)]));
    writeFileSync(join(dir, '2026-01-02.json'), JSON.stringify([0, 1, 2, 3].map((i) => r('small', 'a', i !== 0, i))));
    writeFileSync(join(dir, '2026-01-03.json'), JSON.stringify([0, 1, 2, 3].map((i) => r('big', 'a', i === 0, i))));
    const [code] = suggestModels(loadEvalHistory(dir), { code: 'small', chat: 'small', ask: 'small' });
    expect(code.scores.find((s) => s.model === 'big')?.pass).toBeCloseTo(0.25);
    expect(code.scores.find((s) => s.model === 'small')?.pass).toBeCloseTo(0.75);
    expect(code.pick).toBeUndefined();
  });
});

describe('suggestModels once live results exist', () => {
  const evalCode = ['fix-off-by-one', 'add-function', 'rename-across-files'];
  const liveOnly = ['l1', 'l2', 'l3', 'l4', 'l5', 'l6', 'l7'];
  const current = { code: 'y', chat: 'y', ask: 'y' };

  it("scores a candidate over the current model's tasks, not its own larger set", () => {
    // x: all 3 eval code tasks pass, 6 of 7 live ones (90% overall); y: 2 of the 3 eval code tasks (67%).
    const h = [
      ...evalCode.map((t) => r('x', t, true)),
      ...liveOnly.map((t, i) => r('x', t, i > 0)),
      ...evalCode.map((t, i) => r('y', t, i > 0)),
    ];
    const [code] = suggestModels(h, current);
    expect(code.pick).toBe('x');
    expect(code.reason).toContain('100% vs 67%');
    expect(code.scores.find((s) => s.model === 'x')).toMatchObject({ pass: 1, tasks: 3 });
  });

  it("keeps the current model when it beats the candidate on the current model's tasks", () => {
    const h = [
      ...evalCode.map((t, i) => r('x', t, i > 0)),
      ...liveOnly.map((t) => r('x', t, true)),
      ...evalCode.map((t) => r('y', t, true)),
    ];
    const [code] = suggestModels(h, current);
    expect(code.pick).toBeUndefined();
    expect(code.reason).toContain('already the best');
  });

  it("doesn't pick a candidate that misses one of the current model's tasks", () => {
    const h = [...evalCode.slice(0, 2).map((t) => r('x', t, true)), ...evalCode.map((t) => r('y', t, false))];
    expect(suggestModels(h, current)[0].pick).toBeUndefined();
  });

  it('needs full coverage of the role when the current model is untested', () => {
    const h = [
      ...evalCode.map((t) => r('partial', t, true)),
      ...[...evalCode, ...liveOnly].map((t, i) => r('full', t, i > 0)),
    ];
    const [code] = suggestModels(h, { code: 'untested', chat: 'untested', ask: 'untested' });
    expect(code.pick).toBe('full');
  });
});

describe('summarize with uneven repeats', () => {
  it('labels pass^all when tasks ran a different number of times', () => {
    const out = summarize([r('m', 'a', true, 0), r('m', 'a', true, 1), r('m', 'b', true, 0)]);
    expect(out).toMatch(/pass\^all\s+100%/);
  });
});
