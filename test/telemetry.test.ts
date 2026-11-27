import { existsSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { AgentEvent } from '../src/agent/session';
import { type Config, DEFAULTS } from '../src/config';
import { onTelemetry, readTelemetry, SessionPerf, type TelemetryRecord, telemetryDir } from '../src/telemetry';
import { FakeOllama } from './fake-ollama';

const fake = new FakeOllama();
let records: TelemetryRecord[] = [];
let off: () => void;

beforeAll(async () => {
  process.env.QUAIL_DATA_DIR = mkdtempSync(join(tmpdir(), 'quail-tel-'));
  process.env.QUAIL_DB = join(process.env.QUAIL_DATA_DIR, 't.db');
  await fake.start();
  off = onTelemetry((r) => records.push(r));
});
afterAll(() => {
  off();
  fake.close();
});
beforeEach(() => {
  fake.reset();
  records = [];
});

async function session() {
  const { createSession } = await import('../src/modes');
  const cwd = mkdtempSync(join(tmpdir(), 'quail-tel-proj-'));
  const config: Config = {
    ...structuredClone(DEFAULTS),
    host: fake.host,
    grounding: 'off',
    checkpoints: false,
    checks: { ...DEFAULTS.checks, auto: 'off', lspDiagnostics: false },
    models: { ...DEFAULTS.models, code: 'small', fast: 'small' },
  };
  return createSession({ config, mode: 'code', cwd, model: 'small' });
}
const call = (name: string, args: Record<string, unknown>) => ({
  tool_calls: [{ function: { name, arguments: args } }],
});
async function drain(g: AsyncGenerator<AgentEvent>) {
  for await (const _ of g);
}
const go = (s: Awaited<ReturnType<typeof session>>, text: string) =>
  drain(s.run(text, { signal: new AbortController().signal, approve: async () => 'yes' }));

describe('telemetry', () => {
  it('writes one record per request with step types, reuse and a JSONL file', async () => {
    const s = await session();
    writeFileSync(join(s.cwd, 'a.txt'), 'hello');
    fake.script = [call('read_file', { path: 'a.txt' }), { content: 'done' }];
    await go(s, 'read a.txt');
    expect(records.map((r) => r.stepType)).toEqual(['user', 'tool']);
    expect(records.map((r) => r.step)).toEqual([0, 1]);
    expect(records[0].cachedTokens).toBe(0);
    expect(records[1].cachedTokens).toBeGreaterThan(0);
    expect(records[1].reuse).toBeGreaterThan(0.5);
    expect(records[1].prefixBreak).toBeUndefined();
    expect(records[0].ownPromptTokens).toBeGreaterThan(0);
    expect(records[0].templateHash === undefined || /^[0-9a-f]+$/.test(records[0].templateHash)).toBe(true);
    const files = readdirSync(telemetryDir());
    expect(files.some((f) => f.endsWith('.jsonl'))).toBe(true);
    expect(readTelemetry({ session: s.id }).length).toBe(2);
    expect(s.perf.requests).toBe(2);
    expect(s.perf.reuse).toBeGreaterThan(0);
  });

  it('counts parse failures and marks the next step as a tool error', async () => {
    const s = await session();
    fake.script = [call('no_such_tool', {}), { content: 'ok' }];
    await go(s, 'x');
    expect(records[0].parseFailures).toBe(1);
    expect(records[1].stepType).toBe('tool_error');
  });

  it('pinpoints a prefix break when history changes under the cache', async () => {
    const s = await session();
    fake.script = [{ content: 'one' }, { content: 'two' }];
    await go(s, 'first');
    s.messages[0] = { ...s.messages[0], content: 'edited behind the cache' };
    await go(s, 'second');
    expect(records[1].prefixBreak).toBe(1);
    expect(s.perf.prefixBreaks).toBe(1);
  });

  it('does not count deliberate rewrites (rewind) as prefix breaks', async () => {
    const s = await session();
    fake.script = [{ content: 'one' }, { content: 'two' }];
    await go(s, 'first');
    s.truncate(0);
    await go(s, 'again');
    expect(records[1].prefixBreak).toBeUndefined();
  });

  it('can be switched off', async () => {
    process.env.QUAIL_TELEMETRY = '0';
    const { setTelemetry } = await import('../src/telemetry');
    setTelemetry(true);
    const dir = join(process.env.QUAIL_DATA_DIR!, 'telemetry');
    const before = existsSync(dir)
      ? readdirSync(dir)
          .map((f) => readFileSync(join(dir, f), 'utf8'))
          .join('').length
      : 0;
    const s = await session();
    fake.script = [{ content: 'x' }];
    await go(s, 'hi');
    const after = existsSync(dir)
      ? readdirSync(dir)
          .map((f) => readFileSync(join(dir, f), 'utf8'))
          .join('').length
      : 0;
    expect(after).toBe(before);
    expect(records.length).toBe(1); // in-process observers still see it
    delete process.env.QUAIL_TELEMETRY;
    setTelemetry(true);
  });
});

describe('SessionPerf', () => {
  it('aggregates reuse and estimates time saved', () => {
    const p = new SessionPerf();
    const base = {
      v: 1,
      ts: '',
      session: 's',
      turn: 1,
      step: 0,
      stepType: 'user',
      backend: 'ollama',
      model: 'm',
      requestHash: '',
      ownPromptTokens: 0,
      cachedEstimated: false,
      decodeTokens: 10,
      decodeMs: 100,
      reasoningTokens: 0,
      loadMs: 0,
      reloaded: false,
      wallMs: 1000,
      ttftMs: 10,
      parseFailures: 0,
      recoveredCalls: 0,
    } as const;
    p.add({ ...base, promptTokens: 1000, cachedTokens: 0, evaluatedTokens: 1000, reuse: 0, prefillMs: 1000 });
    p.add({
      ...base,
      promptTokens: 1100,
      cachedTokens: 1000,
      evaluatedTokens: 100,
      reuse: 1000 / 1100,
      prefillMs: 100,
    });
    expect(p.reuse).toBeCloseTo(1000 / 2100);
    expect(p.savedMs).toBeCloseTo(1000, -1);
    expect(p.lastReuse).toBeCloseTo(1000 / 1100);
  });
});

describe('tool-call validation', () => {
  it('returns a short structured error with the expected signature', async () => {
    const { parseArgs, signature } = await import('../src/tools/registry');
    const { editFileTool } = await import('../src/tools/edit');
    const r = parseArgs(editFileTool, { old_string: 1 });
    expect(r.ok).toBe(false);
    const err = (r as { error: string }).error;
    expect(err).toMatch(/^Invalid arguments for edit_file — nothing was run\.\n- /);
    expect(err).toMatch(/Expected: edit_file\(path: string/);
    expect(signature(editFileTool)).toMatch(/^edit_file\(path: string/);
  });
});

describe('statsByModel', () => {
  it('aggregates reuse, failures and trips per model', async () => {
    const { statsByModel, statsReport } = await import('../src/perf');
    const base = {
      v: 1,
      ts: '',
      turn: 1,
      step: 0,
      backend: 'ollama',
      requestHash: '',
      ownPromptTokens: 0,
      cachedEstimated: false,
      decodeMs: 100,
      reasoningTokens: 5,
      loadMs: 0,
      reloaded: false,
      wallMs: 1000,
      ttftMs: 10,
      recoveredCalls: 0,
      evaluatedTokens: 0,
      reuse: 0,
      prefillMs: 50,
      decodeTokens: 10,
    } as const;
    const rs = [
      { ...base, session: 'a', model: 'm', stepType: 'user', promptTokens: 1000, cachedTokens: 0, parseFailures: 1 },
      {
        ...base,
        session: 'a',
        model: 'm',
        stepType: 'tool',
        promptTokens: 1100,
        cachedTokens: 1000,
        parseFailures: 0,
        watchdog: 'loop',
      },
      {
        ...base,
        session: 'b',
        model: 'n',
        stepType: 'user',
        promptTokens: 10,
        cachedTokens: 0,
        parseFailures: 0,
        reloaded: true,
      },
    ] as TelemetryRecord[];
    const [m, n] = statsByModel(rs);
    expect(m).toMatchObject({ model: 'm', requests: 2, sessions: 1, watchdogTrips: 1, parseFailureRate: 0.5 });
    expect(m.toolReuse).toBeCloseTo(1000 / 1100);
    expect(n.reloads).toBe(1);
    expect(statsReport([m, n], 7)).toMatch(
      /^m · ollama · 2 requests in 1 session\n {2}cache {3}48% of prompt tokens \(after tool calls 91%\)/,
    );
  });
});

describe('full re-read detection', () => {
  it('flags a request that re-read a prompt that had only grown', async () => {
    const s = await session();
    fake.script = [{ content: 'one' }, { content: 'two' }];
    await go(s, `first ${'context '.repeat(1000)}`);
    // Simulate an evicted slot: the server forgets everything.
    (fake as unknown as { lastPrompt: string }).lastPrompt = '';
    await go(s, 'second');
    expect(records[1].prefixBreak).toBeUndefined();
    expect(records[1].fullReprocess).toBe(true);
    expect(s.perf.fullReprocesses).toBe(1);
  });
});
