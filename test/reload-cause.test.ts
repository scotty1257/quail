import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { AgentEvent } from '../src/agent/session';
import { type Config, DEFAULTS } from '../src/config';
import { onTelemetry, type TelemetryRecord } from '../src/telemetry';
import { FakeOllama } from './fake-ollama';

const fake = new FakeOllama();
let records: TelemetryRecord[] = [];
let off: () => void;

const saved = { QUAIL_DATA_DIR: process.env.QUAIL_DATA_DIR, QUAIL_DB: process.env.QUAIL_DB };
beforeAll(async () => {
  process.env.QUAIL_DATA_DIR = mkdtempSync(join(tmpdir(), 'quail-reload-'));
  process.env.QUAIL_DB = join(process.env.QUAIL_DATA_DIR, 't.db');
  await fake.start();
  off = onTelemetry((r) => records.push(r));
});
afterAll(() => {
  off();
  fake.close();
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
});
beforeEach(() => {
  fake.reset();
  records = [];
});

async function session(patch: Partial<Config> = {}) {
  const { createSession } = await import('../src/modes');
  const config: Config = {
    ...structuredClone(DEFAULTS),
    host: fake.host,
    grounding: 'off',
    checkpoints: false,
    sandbox: false,
    checks: { ...DEFAULTS.checks, auto: 'off', lspDiagnostics: false },
    ...patch,
    models: { ...DEFAULTS.models, code: 'small', chat: 'small', heavy: 'big', fast: 'small' },
  };
  return createSession({
    config,
    mode: 'code',
    cwd: mkdtempSync(join(tmpdir(), 'quail-reload-proj-')),
    model: 'small',
  });
}

async function turn(s: Awaited<ReturnType<typeof session>>, input = 'look around') {
  const evs: AgentEvent[] = [];
  for await (const e of s.run(input, { signal: new AbortController().signal, approve: async () => 'yes' })) evs.push(e);
  return evs;
}

const notices = (evs: AgentEvent[]) => evs.flatMap((e) => (e.type === 'notice' ? [e.text] : []));
const reloadNotices = (evs: AgentEvent[]) => notices(evs).filter((t) => /reloaded mid-turn/.test(t));
const list = { tool_calls: [{ function: { name: 'list_dir', arguments: { path: '.' } } }] };

describe('a model reload caused by another program', () => {
  it('says so once per session and records the cause as other', async () => {
    const s = await session();
    fake.ps = ['small', 'qwen3.5:4b'];
    fake.script = [list, { ...list, loadMs: 8300 }, { content: 'done', loadMs: 5000 }];
    const first = await turn(s);
    expect(reloadNotices(first)).toEqual([
      'small was reloaded mid-turn (8.3 s): another program is using Ollama with qwen3.5:4b. Each step reloads while both run. Close the other program, or set OLLAMA_MAX_LOADED_MODELS=2 if both fit in memory.',
    ]);
    expect(records.map((r) => r.reloadCause)).toEqual([undefined, 'other', 'other']);
    expect(fake.psCalls).toBe(2);

    fake.script = [list, { content: 'done', loadMs: 9000 }];
    expect(reloadNotices(await turn(s))).toEqual([]);
    // The notice is for the user only: the conversation the model sees never mentions it.
    expect(JSON.stringify(s.messages)).not.toContain('reloaded mid-turn');
  });

  it("doesn't ask Ollama on the turn's first request", async () => {
    const s = await session();
    fake.ps = ['small', 'qwen3.5:4b'];
    fake.script = [{ content: 'done', loadMs: 9000 }];
    expect(reloadNotices(await turn(s))).toEqual([]);
    expect(fake.psCalls).toBe(0);
    expect(records[0]).toMatchObject({ reloaded: true, reloadCause: 'unknown' });
  });

  it("doesn't ask Ollama after a quick reload", async () => {
    const s = await session();
    fake.ps = ['small', 'qwen3.5:4b'];
    fake.script = [list, { content: 'done', loadMs: 1500 }];
    expect(reloadNotices(await turn(s))).toEqual([]);
    expect(fake.psCalls).toBe(0);
    expect(records[1].reloadCause).toBe('unknown');
  });

  it('shows nothing and records unknown when /api/ps fails', async () => {
    const s = await session();
    fake.ps = 'error';
    fake.script = [list, { content: 'done', loadMs: 8000 }];
    expect(reloadNotices(await turn(s))).toEqual([]);
    expect(fake.psCalls).toBe(1);
    expect(records[1].reloadCause).toBe('unknown');
  });

  it('records unknown when only the models quail used are loaded', async () => {
    const s = await session();
    fake.ps = ['small:latest'];
    fake.script = [list, { content: 'done', loadMs: 8000 }];
    expect(reloadNotices(await turn(s))).toEqual([]);
    expect(records[1].reloadCause).toBe('unknown');
  });

  it("records own and says nothing after quail's own switch to the heavy model", async () => {
    const s = await session({ escalateAfter: 2 });
    fake.ps = ['big', 'other:7b'];
    fake.script = [
      { tool_calls: [{ function: { name: 'read_file', arguments: { path: 'missing1.txt' } } }] },
      { tool_calls: [{ function: { name: 'read_file', arguments: { path: 'missing2.txt' } } }] },
      { content: 'done', loadMs: 12000 },
    ];
    const evs = await turn(s);
    expect(evs.some((e) => e.type === 'escalated')).toBe(true);
    expect(reloadNotices(evs)).toEqual([]);
    expect(records.at(-1)).toMatchObject({ model: 'big', reloadCause: 'own' });
    expect(fake.psCalls).toBe(1); // only makeRoomFor's, before the handover
  });
});

describe('reload causes in quail stats', () => {
  it('splits the reloads count by cause when records carry one', async () => {
    const { statsByModel, statsReport } = await import('../src/perf');
    const rec = (reloaded: boolean, reloadCause?: TelemetryRecord['reloadCause']) =>
      ({
        model: 'm',
        backend: 'ollama',
        session: 's',
        stepType: 'tool',
        promptTokens: 0,
        cachedTokens: 0,
        decodeMs: 0,
        decodeTokens: 0,
        parseFailures: 0,
        reloaded,
        ...(reloadCause ? { reloadCause } : {}),
      }) as TelemetryRecord;
    const rs = [rec(true, 'other'), rec(true, 'other'), rec(true, 'own'), rec(true), rec(false)];
    expect(statsReport(statsByModel(rs), 7)).toContain('4 reloads (2 other, 1 own) · ');
    expect(statsReport(statsByModel([rec(true), rec(true)]), 7)).toContain('2 reloads · ');
  });
});
