import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { foreignModels, keepAliveMs, type ReloadFacts, reloadVerdict, SLOW_RELOAD_MS } from '../src/agent/reloadcause';
import type { AgentEvent } from '../src/agent/session';
import { type Config, DEFAULTS } from '../src/config';
import type { RequestMetrics } from '../src/llm/backend';
import { complete } from '../src/llm/client';
import { lastModelUse, modelsUsed, modelsUsedSince, noteModelUse, resetModelUse } from '../src/llm/modeluse';
import { DEFAULT_PROVIDERS, localProvider, setProviders } from '../src/llm/providers';
import { onTelemetry, type TelemetryRecord } from '../src/telemetry';
import { FakeOllama, held } from './fake-ollama';
import { FakeOpenAI } from './fake-openai';

const fake = new FakeOllama();
let records: TelemetryRecord[] = [];
let off: () => void;
let dataDir = '';

beforeAll(async () => {
  dataDir = mkdtempSync(join(tmpdir(), 'quail-reload-'));
  await fake.start();
  off = onTelemetry((r) => records.push(r));
});
afterAll(() => {
  off();
  fake.close();
});
beforeEach(() => {
  vi.stubEnv('QUAIL_DATA_DIR', dataDir);
  vi.stubEnv('QUAIL_DB', join(dataDir, 't.db'));
  fake.reset();
  resetModelUse();
  records = [];
});
afterEach(() => {
  vi.unstubAllEnvs();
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
    // These tests are about the handover; a consult (the default) is test/consult.test.ts's.
    escalation: 'handover',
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
    expect(JSON.stringify(s.conversation.view.messages)).not.toContain('reloaded mid-turn');
  });

  it('still says so when quail used a model on its own llama-server in between', async () => {
    const router = await new FakeOpenAI('llama').start();
    const s = await session();
    setProviders({ ...DEFAULT_PROVIDERS, local: localProvider(Number(new URL(router.base).port)) });
    try {
      const used = held();
      fake.ps = ['small', 'qwen3.5:4b'];
      fake.responder = () => {
        if (fake.requests.length > 1) return { content: 'done', loadMs: 8300 };
        // A job of another conversation, while this turn's first step is answered.
        const job = complete(fake.host, {
          model: 'local/ornith',
          messages: [{ role: 'user', content: 'sum up' }],
          carries: undefined,
          holdsMoney: false,
        });
        void job.finally(used.release);
        return { ...list, until: used.until };
      };
      expect(reloadNotices(await turn(s))).toHaveLength(1);
      expect(router.requests).toHaveLength(1);
      expect(records.map((r) => r.reloadCause)).toEqual([undefined, 'other']);
      expect(fake.psCalls).toBe(1);
    } finally {
      setProviders(DEFAULT_PROVIDERS);
      router.close();
    }
  });

  it("doesn't ask Ollama on the turn's first request", async () => {
    const s = await session();
    fake.script = [{ content: 'hi' }];
    await turn(s);
    fake.ps = ['small', 'qwen3.5:4b'];
    fake.script = [{ content: 'done', loadMs: 9000 }];
    expect(reloadNotices(await turn(s))).toEqual([]);
    expect(fake.psCalls).toBe(0);
    expect(records.at(-1)).toMatchObject({ reloaded: true, reloadCause: 'unknown' });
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

  it("doesn't blame another program once the model's keep_alive has run out", async () => {
    const s = await session({ keepAlive: { default: '0' } }); // expired by the time the next step is sent
    fake.ps = ['small', 'idle:1b'];
    fake.script = [list, { content: 'done', loadMs: 8000 }];
    expect(reloadNotices(await turn(s))).toEqual([]);
    expect(fake.psCalls).toBe(0);
    expect(records[1].reloadCause).toBe('unknown');
  });

  it('counts a model quail used in an earlier turn as its own', async () => {
    const s = await session();
    fake.script = [{ content: 'hi' }];
    await turn(s);
    noteModelUse(fake.host, 'qwen3.5:4b'); // e.g. a fast-model title job after the first turn
    fake.ps = ['small', 'qwen3.5:4b'];
    fake.script = [list, { content: 'done', loadMs: 8000 }];
    expect(reloadNotices(await turn(s))).toEqual([]);
    expect(records.at(-1)?.reloadCause).toBe('unknown');
  });
});

describe('reload cause logic', () => {
  const metrics = (loadMs: number): RequestMetrics =>
    ({ backend: 'ollama', loadMs, reloaded: loadMs > 500 }) as RequestMetrics;
  const facts = (patch: Partial<ReloadFacts> = {}): ReloadFacts => {
    const host = 'h';
    return {
      model: 'm',
      metrics: metrics(SLOW_RELOAD_MS + 1),
      step: 1,
      prevUse: lastModelUse(host, 'm'),
      sentAt: Date.now(),
      keepAlive: '30m',
      usedSince: (seq) => modelsUsedSince(host, seq),
      ...patch,
    };
  };

  it('asks Ollama about a slow mid-turn reload when nothing else of quail ran since', () => {
    noteModelUse('h', 'm');
    expect(reloadVerdict(facts())).toBe('ask');
    expect(reloadVerdict(facts({ metrics: metrics(1) }))).toBeUndefined();
    expect(reloadVerdict(facts({ step: 0 }))).toBe('unknown');
    expect(reloadVerdict(facts({ metrics: { ...metrics(9000), backend: 'llama-server' } }))).toBe('unknown');
  });

  it("is unknown for a model's first request when quail used no other on its server", () => {
    resetModelUse();
    noteModelUse('elsewhere', 'other');
    noteModelUse('h', 'm'); // the request itself
    expect(reloadVerdict(facts({ prevUse: undefined }))).toBe('unknown');
  });

  it('calls a reload own after an embedding or fast-model request since the previous one', () => {
    noteModelUse('h', 'm');
    const prevUse = lastModelUse('h', 'm');
    noteModelUse('h', 'nomic-embed-text');
    expect(reloadVerdict(facts({ prevUse }))).toBe('own');
    noteModelUse('h', 'm');
    noteModelUse('h', 'fast:4b');
    expect(reloadVerdict(facts({ prevUse: lastModelUse('h', 'm') }))).toBe('own');
    expect(reloadVerdict(facts({ prevUse: undefined }))).toBe('own'); // a model quail never sent: a handover
  });

  it('calls a reload own after an unload the owner asked for, or a start of the server by quail', () => {
    noteModelUse('h', 'm', 5_000);
    const prevUse = lastModelUse('h', 'm');
    expect(reloadVerdict(facts({ prevUse, unloadedAt: 5_001 }))).toBe('own');
    expect(reloadVerdict(facts({ prevUse, unloadedAt: 4_999, sentAt: 6_000 }))).toBe('ask');
    expect(reloadVerdict(facts({ prevUse, serverStarted: true }))).toBe('own');
  });

  it('records unknown once the keep_alive since the previous request has run out', () => {
    noteModelUse('h', 'm', 1_000);
    const prevUse = lastModelUse('h', 'm');
    expect(reloadVerdict(facts({ prevUse, sentAt: 1_000 + 3 * 60_000, keepAlive: '3m' }))).toBe('unknown');
    expect(reloadVerdict(facts({ prevUse, sentAt: 1_000 + 2 * 60_000, keepAlive: '3m' }))).toBe('ask');
    expect(reloadVerdict(facts({ prevUse, sentAt: 1_000 + 99 * 60_000, keepAlive: '-1' }))).toBe('ask');
  });

  it('reads keep_alive values as Ollama does', () => {
    expect(keepAliveMs('30m')).toBe(1_800_000);
    expect(keepAliveMs('1h30m')).toBe(5_400_000);
    expect(keepAliveMs('300')).toBe(300_000);
    expect(keepAliveMs('0')).toBe(0);
    expect(keepAliveMs('-1')).toBe(Number.POSITIVE_INFINITY);
    expect(keepAliveMs('forever')).toBeUndefined();
  });

  it("doesn't call a pinned profile's base, or a model from an earlier turn, foreign", () => {
    const aliases = { 'ornith-1.5:9b': 'quail/ornith-1.5-9b:128k' };
    expect(foreignModels(['ornith-1.5:9b', 'qwen3.5:4b'], ['quail/ornith-1.5-9b:128k'], aliases)).toEqual([
      'qwen3.5:4b',
    ]);
    noteModelUse('h', 'heavy:20b'); // an earlier turn's handover, still loaded
    noteModelUse('h', 'm');
    expect(foreignModels(['m:latest', 'heavy:20b', 'other:7b'], modelsUsed('h'))).toEqual(['other:7b']);
  });
});

describe('reload causes in quail stats', () => {
  it('splits the reloads count by cause when records carry one', async () => {
    const { statsByModel, statsReport } = await import('../src/telemetry/perf');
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
