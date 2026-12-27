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

  it("doesn't count a call named after another harness's tool as a parse failure", async () => {
    const s = await session();
    fake.script = [call('Read', { path: 'a.txt' }), { content: 'ok' }];
    await go(s, 'x');
    expect(records[0].parseFailures).toBe(0);
  });

  it('says on the next record which tools the step ran and why each one failed', async () => {
    const s = await session();
    writeFileSync(join(s.cwd, 'a.txt'), 'hello');
    fake.script = [
      {
        tool_calls: [
          { function: { name: 'edit_file', arguments: { path: 'a.txt', old_string: 'goodbye', new_string: 'hi' } } },
          { function: { name: 'read_file', arguments: { path: 'a.txt' } } },
        ],
      },
      call('call_tool', { name: 'no_such_tool', arguments: {} }),
      { content: 'done' },
    ];
    await go(s, 'edit a.txt');
    expect(records[0].tools).toBeUndefined();
    expect(records[1].tools).toEqual([
      { tool: 'edit_file', ok: false, kind: 'no_match' },
      { tool: 'read_file', ok: true },
    ]);
    expect(records[2].tools).toEqual([{ tool: 'no_such_tool', ok: false, kind: 'unknown_tool' }]);
    expect(readTelemetry({ session: s.id })[1]).toMatchObject({ tools: records[1].tools });
  });

  it('records a call the user declined as denied', async () => {
    const s = await session();
    fake.script = [call('write_file', { path: 'b.txt', content: 'x' }), { content: 'ok' }];
    await drain(s.run('write b', { signal: new AbortController().signal, approve: async () => ({ feedback: 'no' }) }));
    expect(records[1].tools).toEqual([{ tool: 'write_file', ok: false, kind: 'denied' }]);
  });

  it("doesn't carry a turn's outcomes to the next turn when it ends early", async () => {
    const s = await session();
    writeFileSync(join(s.cwd, 'a.txt'), 'hello');
    fake.script = [
      {
        tool_calls: [
          { function: { name: 'read_file', arguments: { path: 'a.txt' } } },
          { function: { name: 'write_file', arguments: { path: 'b.txt', content: 'x' } } },
        ],
      },
      { content: 'ok' },
    ];
    const ac = new AbortController();
    // The user interrupts while the second call waits for approval.
    const approve = async () => {
      ac.abort();
      return 'no' as const;
    };
    await drain(s.run('read then write', { signal: ac.signal, approve })).catch(() => {});
    await go(s, 'next');
    expect(records.at(-1)!.stepType).toBe('user');
    expect(records.at(-1)!.tools).toBeUndefined();
  });

  it('starts a cleared conversation without old outcomes', async () => {
    const s = await session();
    writeFileSync(join(s.cwd, 'a.txt'), 'hello');
    fake.script = [call('read_file', { path: 'a.txt' }), call('write_file', { path: 'b.txt', content: 'x' })];
    await drain(s.run('x', { signal: new AbortController().signal, approve: async () => 'no' }));
    s.clear();
    fake.script = [{ content: 'ok' }];
    await go(s, 'fresh');
    expect(records.at(-1)!.tools).toBeUndefined();
  });

  it('cannot change history under the cache: a sent message is frozen (the recorder test covers breaks)', async () => {
    const s = await session();
    fake.script = [{ content: 'one' }];
    await go(s, 'first');
    const sent = s.conversation.view.messages as unknown as { content: string }[];
    expect(() => {
      sent[0].content = 'edited behind the cache';
    }).toThrow();
  });

  it('does not count deliberate rewrites (rewind) as prefix breaks', async () => {
    const s = await session();
    fake.script = [{ content: 'one' }, { content: 'two' }];
    await go(s, 'first');
    s.cutTo(0);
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

describe('a provider that reports nothing about its cache', () => {
  /** A request to a hosted provider: `cached` is what it said came from its cache, nothing by default. */
  const hosted = (cached?: number) =>
    ({
      session: 's',
      stepType: 'user',
      backend: 'corp',
      model: 'corp/big',
      promptTokens: 1000,
      cachedTokens: cached ?? 0,
      cachedEstimated: cached === undefined,
      evaluatedTokens: 1000 - (cached ?? 0),
      prefillMs: 500,
      ttftMs: 500,
      decodeTokens: 10,
      decodeMs: 100,
      reasoningTokens: 0,
      wallMs: 600,
      parseFailures: 0,
      recoveredCalls: 0,
    }) as TelemetryRecord;

  it('is said in /perf, which gives a share only once a request reported one', async () => {
    const { perfReport } = await import('../src/telemetry/perf');
    const s = await session();
    s.perf.add(hosted());
    s.perf.add(hosted());
    expect(perfReport(s)).toContain("| Prompt tokens | 2,000 · the provider doesn't report what came from its cache |");
    expect(perfReport(s)).not.toContain('% from cache');
    s.perf.add(hosted(1000));
    expect(perfReport(s)).toContain('| Prompt tokens | 3,000 · **33% from cache** |');
  });

  it('still reads 0% when the provider reported that nothing came from it', async () => {
    const { perfReport } = await import('../src/telemetry/perf');
    const s = await session();
    s.perf.add(hosted(0));
    expect(perfReport(s)).toContain('**0% from cache**');
  });

  it('is said in quail stats, with no share for a client to show', async () => {
    const { statsByModel, statsReport } = await import('../src/telemetry/perf');
    const [silent] = statsByModel([hosted(), hosted()]);
    expect(silent.reuse).toBeUndefined();
    expect(statsReport([silent], 7)).toMatch(/^corp\/big · corp · 2 requests in 1 session\n {2}cache {3}not reported/);
    expect(statsByModel([hosted(), hosted(500)])[0].reuse).toBeCloseTo(0.25);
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
    const { statsByModel, statsReport } = await import('../src/telemetry/perf');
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

describe('tool failures in quail stats', () => {
  const rec = (model: string, tools?: TelemetryRecord['tools']) =>
    ({ model, backend: 'ollama', session: 's', stepType: 'tool', ...(tools ? { tools } : {}) }) as TelemetryRecord;

  it('counts calls, failures and kinds per tool, most failures first', async () => {
    const { toolFailureStats } = await import('../src/telemetry/perf');
    const stats = toolFailureStats([
      rec('m', [
        { tool: 'edit_file', ok: false, kind: 'no_match' },
        { tool: 'read_file', ok: true },
      ]),
      rec('m'),
      rec('m', [
        { tool: 'edit_file', ok: false, kind: 'no_match' },
        { tool: 'edit_file', ok: false, kind: 'not_found' },
        { tool: 'edit_file', ok: true },
        { tool: 'run_command', ok: false, kind: 'command_failed' },
        { tool: 'read_file', ok: true },
        { tool: 'read_file', ok: true },
      ]),
    ]);
    expect(stats).toEqual([
      {
        tool: 'edit_file',
        calls: 4,
        failed: 3,
        kinds: [
          ['no_match', 2],
          ['not_found', 1],
        ],
      },
      { tool: 'run_command', calls: 1, failed: 1, kinds: [['command_failed', 1]] },
      { tool: 'read_file', calls: 3, failed: 0, kinds: [] },
    ]);
    expect(toolFailureStats([rec('m')])).toBeUndefined();
  });

  it('shows a tool failures section per model, and says when there is no tool data yet', async () => {
    const { statsByModel, statsReport } = await import('../src/telemetry/perf');
    const base = { promptTokens: 0, cachedTokens: 0, decodeMs: 0, decodeTokens: 0, parseFailures: 0 };
    const rs = [
      ...Array.from({ length: 5 }, (_, i) => ({
        ...rec('m', [{ tool: 'edit_file', ok: i > 0, ...(i ? {} : { kind: 'no_match' as const }) }]),
        ...base,
      })),
      { ...rec('m', [{ tool: 'read_file', ok: true }]), ...base },
      { ...rec('old'), ...base },
    ] as TelemetryRecord[];
    const text = statsReport(statsByModel(rs), 7);
    expect(text).toContain(
      '  Tool failures\n    edit_file  5 calls · 1 failed (20%) · no_match 1\n    read_file  1 call · none failed',
    );
    expect(text).toMatch(/^old [\s\S]*Tool failure details start with this version\.$/m);
  });
});

describe('HTTP codes in quail stats', () => {
  it('lists the codes behind http_status failures, most common first', async () => {
    const { statsByModel, statsReport, toolFailureStats } = await import('../src/telemetry/perf');
    const base = { promptTokens: 0, cachedTokens: 0, decodeMs: 0, decodeTokens: 0, parseFailures: 0 };
    const rs = [
      {
        model: 'm',
        backend: 'ollama',
        session: 's',
        stepType: 'tool',
        ...base,
        tools: [
          { tool: 'fetch_url', ok: false, kind: 'http_status', status: 404 },
          { tool: 'fetch_url', ok: false, kind: 'http_status', status: 403 },
          { tool: 'fetch_url', ok: false, kind: 'http_status', status: 404 },
          { tool: 'fetch_url', ok: false, kind: 'http_status', status: 404 },
          { tool: 'fetch_url', ok: false, kind: 'timeout' },
          { tool: 'fetch_url', ok: true },
        ],
      },
    ] as TelemetryRecord[];
    expect(toolFailureStats(rs)?.[0].statuses).toEqual([
      [404, 3],
      [403, 1],
    ]);
    expect(statsReport(statsByModel(rs), 7)).toContain(
      'fetch_url  6 calls · 5 failed (83%) · http_status 4 (404 ×3, 403 ×1), timeout 1',
    );
  });
});

describe('full re-read detection', () => {
  it('flags a request that re-read a prompt that had only grown', async () => {
    const s = await session();
    fake.script = [{ content: 'one' }, { content: 'two' }];
    await go(s, `first ${'context '.repeat(1000)}`);
    fake.evict();
    await go(s, 'second');
    expect(records[1].prefixBreak).toBeUndefined();
    expect(records[1].fullReprocess).toBe(true);
    expect(s.perf.fullReprocesses).toBe(1);
  });
});
