import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { mergePinned, parsePinned, renderPinned } from '../src/agent/compaction';
import type { AgentEvent } from '../src/agent/session';
import { type Config, DEFAULTS } from '../src/config';
import { onTelemetry, type TelemetryRecord } from '../src/telemetry';
import { FakeOllama } from './fake-ollama';

describe('pinned facts', () => {
  it('parses the model’s JSON, even fenced, and merges with what was pinned', () => {
    const a = parsePinned(
      '```json\n{"task":"add login","constraints":["use bcrypt"],"decisions":["JWT in cookies"],"files":[{"path":"auth.ts","note":"new"}],"progress":"half"}\n```',
    )!;
    expect(a.task).toBe('add login');
    const b = parsePinned(
      '{"task":"","constraints":["Use bcrypt","no new deps"],"decisions":[],"files":[{"path":"auth.ts","note":"tests added"}],"progress":"done"}',
    )!;
    const m = mergePinned(a, b);
    expect(m).toEqual({
      task: 'add login',
      constraints: ['use bcrypt', 'no new deps'],
      decisions: ['JWT in cookies'],
      files: [{ path: 'auth.ts', note: 'tests added' }],
      progress: 'done',
    });
    expect(renderPinned(m)).toMatch(
      /^Task: add login\nConstraints:\n- use bcrypt\n- no new deps\nDecisions:\n- JWT in cookies\nFiles:\n- auth.ts — tests added\nProgress: done$/,
    );
    expect(parsePinned('not json')).toBeUndefined();
  });
});

describe('compaction in the loop', () => {
  const fake = new FakeOllama();
  let records: TelemetryRecord[] = [];
  let off: () => void;
  beforeAll(async () => {
    process.env.QUAIL_DATA_DIR = mkdtempSync(join(tmpdir(), 'quail-cmp-'));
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

  const facts = (task: string, constraint: string) => ({
    content: JSON.stringify({
      task,
      constraints: [constraint],
      decisions: [],
      files: [{ path: 'big.txt', note: 'read' }],
      progress: 'reading',
    }),
  });
  const isCompaction = (r: { messages: { content: string }[] }) =>
    r.messages.at(-1)!.content.startsWith('[compaction]');

  async function session() {
    const { createSession } = await import('../src/modes');
    const cwd = mkdtempSync(join(tmpdir(), 'quail-cmp-proj-'));
    writeFileSync(join(cwd, 'big.txt'), 'lorem ipsum dolor sit amet '.repeat(300));
    const config: Config = {
      ...structuredClone(DEFAULTS),
      host: fake.host,
      grounding: 'off',
      checkpoints: false,
      context: { default: 6000 },
      watchdog: { requestSec: 0, maxTokens: 1000 },
      compaction: { trigger: 0.5, target: 0.3, cooldownSteps: 3 },
      checks: { ...DEFAULTS.checks, auto: 'off', lspDiagnostics: false },
      models: { ...DEFAULTS.models, code: 'small', fast: 'small' },
    };
    const s = createSession({ config, mode: 'code', cwd, model: 'small' });
    s.think = false;
    return s;
  }
  const go = async (s: Awaited<ReturnType<typeof session>>, text: string) => {
    const evs: AgentEvent[] = [];
    for await (const e of s.run(text, { signal: new AbortController().signal, approve: async () => 'yes' }))
      evs.push(e);
    return evs;
  };
  const read = { tool_calls: [{ function: { name: 'read_file', arguments: { path: 'big.txt' } } }] };
  const grep = (p: string) => ({ tool_calls: [{ function: { name: 'grep', arguments: { pattern: p } } }] });

  it('summarizes as a continuation, pins the facts, and keeps the prefix stable afterwards', async () => {
    const s = await session();
    fake.script = [{ content: 'ok' }];
    await go(s, 'please keep answers short');
    fake.responder = (r) => (isCompaction(r) ? facts('summarize big.txt', 'keep answers short') : undefined);
    // A long tool chain pushes the context past the trigger.
    fake.script = [read, grep('lorem'), grep('ipsum'), grep('dolor'), grep('amet'), { content: 'done' }];
    const evs = await go(s, 'look at big.txt');
    expect(evs.some((e) => e.type === 'compacted')).toBe(true);
    const at = fake.requests.findIndex(isCompaction);
    expect(at).toBeGreaterThan(0);
    const cmp = fake.requests[at];
    // A continuation: everything before the instruction is the previous request, byte for byte.
    const prev = fake.requests[at - 1].messages.map((m) => JSON.stringify(m));
    expect(cmp.messages.slice(0, prev.length).map((m) => JSON.stringify(m))).toEqual(
      prev.slice(0, cmp.messages.length - 1).length === prev.length ? prev : prev,
    );
    expect(cmp.model).toBe('small');
    expect(cmp.think).toBe(false);
    expect(cmp.format).toBeTruthy();
    expect(cmp.options?.num_ctx).toBe(fake.requests[0].options?.num_ctx);
    expect(records.find((r) => r.stepType === 'compaction')).toBeTruthy();
    // Pinned facts lead the kept history; the system prompt is untouched.
    expect(s.messages[0].content).toMatch(
      /^<conversation_summary>\nTask: summarize big\.txt\nConstraints:\n- keep answers short/,
    );
    expect(fake.requests.at(-1)!.messages[0].content).toBe(fake.requests[0].messages[0].content);
    // After the compaction, requests extend each other again.
    const after = records.filter((r) => r.stepType !== 'compaction').slice(-1)[0];
    expect(after.prefixBreak).toBeUndefined();
  });

  it("leaves the tool outcomes to the model's next step, not the compaction request", async () => {
    const s = await session();
    fake.responder = (r) => (isCompaction(r) ? facts('summarize big.txt', 'none') : undefined);
    fake.script = [read, grep('lorem'), grep('ipsum'), grep('dolor'), grep('amet'), { content: 'done' }];
    const evs = await go(s, 'look at big.txt');
    expect(evs.some((e) => e.type === 'compacted')).toBe(true);
    expect(records.filter((r) => r.stepType === 'compaction').every((r) => r.tools === undefined)).toBe(true);
    const steps = records.filter((r) => r.stepType === 'tool');
    expect(steps.length).toBe(5);
    for (const r of steps) expect(r.tools).toHaveLength(1);
  });

  it('never fires twice within the cooldown, and pinned facts survive a second compaction', async () => {
    const s = await session();
    let n = 0;
    fake.responder = (r) =>
      isCompaction(r) ? (n++ === 0 ? facts('first task', 'rule one') : facts('', 'rule two')) : undefined;
    fake.script = [read, grep('a'), read, grep('b'), read, grep('c'), read, grep('d'), read, { content: 'done' }];
    await go(s, 'go');
    const at = fake.requests.map((r, i) => (isCompaction(r) ? i : -1)).filter((i) => i >= 0);
    expect(at.length).toBeGreaterThanOrEqual(1);
    expect(at.length).toBeGreaterThanOrEqual(2);
    // Requests between compactions: at least the cooldown (3), counting only the conversation's own requests.
    for (let k = 1; k < at.length; k++) expect(at[k] - at[k - 1] - 1).toBeGreaterThanOrEqual(3);
    expect(s.pinned.constraints).toEqual(['rule one', 'rule two']);
    expect(s.pinned.task).toBe('first task');
    expect(s.messages[0].content).toMatch(/- rule one\n- rule two/);
  });

  it('drops older tool output from the kept turns, keeping the newest result', async () => {
    const s = await session();
    for (const f of ['a', 'b', 'c', 'd']) writeFileSync(join(s.cwd, `${f}.txt`), `${f} `.repeat(1500));
    const readF = (f: string) => ({
      tool_calls: [{ function: { name: 'read_file', arguments: { path: `${f}.txt` } } }],
    });
    s.config.compaction = { trigger: 0.99, target: 0.3, cooldownSteps: 3 }; // no automatic compaction here
    fake.script = [readF('a'), readF('b'), readF('c'), readF('d'), { content: 'done' }];
    await go(s, 'read them all');
    fake.responder = (r) => (isCompaction(r) ? facts('read files', 'none') : undefined);
    expect(await s.compact()).toBe('compacted');
    const tools = s.messages.filter((m) => m.role === 'tool');
    expect(tools[0].content).toMatch(/^\[output removed/);
    expect(tools.at(-1)!.content).toMatch(/d d d/);
  });
});
