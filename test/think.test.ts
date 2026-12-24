import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgentEvent } from '../src/agent/session';
import { isLooping, routeThinking, toggleBrokeCache } from '../src/agent/think';
import { type Config, DEFAULTS } from '../src/config';
import { onTelemetry, type TelemetryRecord } from '../src/telemetry';
import { FakeOllama } from './fake-ollama';

describe('routeThinking', () => {
  const r = (step: Parameters<typeof routeThinking>[0]['step'], o: Partial<Parameters<typeof routeThinking>[0]> = {}) =>
    routeThinking({ enabled: true, step, policy: 'router', toggleUnsafe: false, ...o });
  it('thinks where judgment is needed and not when carrying on', () => {
    expect(['user', 'tool_error', 'check', 'resume', 'retry'].map((s) => r(s as never))).toEqual([
      true,
      true,
      true,
      true,
      true,
    ]);
    expect(r('tool')).toBe(false);
    expect(r('compaction')).toBe(false);
  });
  it('respects the master switch, fixed policy, levels and unsafe models', () => {
    expect(r('user', { enabled: false })).toBe(false);
    expect(r('tool', { policy: 'fixed' })).toBe(true);
    expect(r('tool', { toggleUnsafe: true })).toBe(true);
    expect(r('user', { enabled: 'high' })).toBe('high');
  });
});

describe('detectors', () => {
  it('spots a loop and ignores ordinary text', () => {
    const chunk = 'I need to check the file again to be sure about the exact contents of the function. ';
    expect(isLooping(chunk.repeat(14))).toBe(true);
    expect(isLooping(Array.from({ length: 200 }, (_, i) => `step ${i} looks at line ${i * 7}.`).join(' '))).toBe(false);
  });
  it('flags a think toggle that re-processed old context', () => {
    expect(toggleBrokeCache({ evaluated: 9000, promptTokens: 10_100, prevPromptTokens: 10_000 })).toBe(true);
    expect(toggleBrokeCache({ evaluated: 300, promptTokens: 10_100, prevPromptTokens: 10_000 })).toBe(false);
    expect(toggleBrokeCache({ evaluated: 612, promptTokens: 10_100, prevPromptTokens: 10_000 })).toBe(false); // hybrid checkpoint re-read
  });
});

describe('router and watchdog in the loop', () => {
  const fake = new FakeOllama();
  let records: TelemetryRecord[] = [];
  let off: () => void;
  beforeAll(async () => {
    process.env.QUAIL_DATA_DIR = mkdtempSync(join(tmpdir(), 'quail-think-'));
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

  async function session(patch: Partial<Config> = {}) {
    const { createSession } = await import('../src/modes');
    const cwd = mkdtempSync(join(tmpdir(), 'quail-think-proj-'));
    const config: Config = {
      ...structuredClone(DEFAULTS),
      host: fake.host,
      grounding: 'off',
      checkpoints: false,
      checks: { ...DEFAULTS.checks, auto: 'off', lspDiagnostics: false },
      ...patch,
      models: { ...DEFAULTS.models, code: 'small', fast: 'small' },
    };
    const s = createSession({ config, mode: 'code', cwd, model: 'small' });
    s.think = true;
    return s;
  }
  const go = async (s: Awaited<ReturnType<typeof session>>, text: string) => {
    const evs: AgentEvent[] = [];
    for await (const e of s.run(text, { signal: new AbortController().signal, approve: async () => 'yes' }))
      evs.push(e);
    return evs;
  };
  /** Lets the fake server and the client do their real work until `check` holds, while the timers stand still. */
  async function networkUntil(check: () => boolean) {
    const end = Date.now() + 4000;
    while (!check()) {
      if (Date.now() > end) throw new Error('the reply did not arrive');
      await new Promise((r) => setImmediate(r));
    }
    await new Promise((r) => setImmediate(r));
  }
  const call = (name: string, args: Record<string, unknown>) => ({
    tool_calls: [{ function: { name, arguments: args } }],
  });

  it('thinks after the user message and after a failure, not after a successful read', async () => {
    const s = await session();
    writeFileSync(join(s.cwd, 'a.txt'), 'a');
    fake.script = [
      call('read_file', { path: 'a.txt' }),
      call('read_file', { path: 'missing.txt' }),
      { content: 'done' },
    ];
    await go(s, 'go');
    expect(fake.requests.map((r) => r.think)).toEqual([true, false, true]);
    expect(records.map((r) => r.think)).toEqual([true, false, true]);
  });

  it('fixed policy always thinks', async () => {
    const s = await session({ thinking: { policy: 'fixed', models: {} } });
    writeFileSync(join(s.cwd, 'a.txt'), 'a');
    fake.script = [call('read_file', { path: 'a.txt' }), { content: 'done' }];
    await go(s, 'go');
    expect(fake.requests.map((r) => r.think)).toEqual([true, true]);
  });

  // Its timers are moved on by hand, a word at a time: with real ones a busy Mac let the 0.3 s run out between two
  // words 40 ms apart (#345).
  it('does not time out a request that keeps streaming', async () => {
    const s = await session({ watchdog: { requestSec: 0.3, maxTokens: 0 } });
    const words = 'a b c d e f g h i j k l m n o p q r s t'.split(' ');
    fake.script = [{ content: words.join(' '), delayMs: 40 }]; // 0.8 s, steady
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      let shown = '';
      const evs: AgentEvent[] = [];
      const turn = (async () => {
        for await (const e of s.run('go', { signal: new AbortController().signal, approve: async () => 'yes' })) {
          evs.push(e);
          if (e.type === 'text') shown += e.text;
        }
      })();
      await networkUntil(() => fake.requests.length === 1);
      for (let i = 1; i <= words.length; i++) {
        vi.advanceTimersByTime(40);
        await networkUntil(() => shown.trim() === words.slice(0, i).join(' '));
      }
      await turn;
      expect(evs.some((e) => e.type === 'notice')).toBe(false);
    } finally {
      vi.useRealTimers();
    }
    expect(s.conversation.view.messages.at(-1)!.content).toMatch(/^a b c/);
  });

  it('sends the decode cap and cancels a request that hangs, then retries without thinking', async () => {
    const s = await session({ watchdog: { requestSec: 0.3, maxTokens: 2048 } });
    fake.script = [{ hang: true }, { content: 'recovered' }];
    const evs = await go(s, 'go');
    expect(fake.requests[0].options?.num_predict).toBe(2048);
    expect(fake.requests.map((r) => r.think)).toEqual([true, false]);
    expect(evs.some((e) => e.type === 'notice' && /stalled for 0.3s — retrying without thinking/.test(e.text))).toBe(
      true,
    );
    expect(s.conversation.view.messages.at(-1)).toMatchObject({ role: 'assistant', content: 'recovered' });
    expect(records[0]).toMatchObject({ watchdog: 'timeout', stepType: 'user' });
    expect(records[1].stepType).toBe('retry');
    expect(s.perf.watchdogTrips).toBe(1);
  });

  it('retries when the decode cap ends a reply that was all thinking', async () => {
    const s = await session();
    fake.script = [{ thinking: 'hmm '.repeat(20), doneReason: 'length' }, { content: 'answer' }];
    const evs = await go(s, 'go');
    expect(evs.some((e) => e.type === 'notice' && /token limit while thinking/.test(e.text))).toBe(true);
    expect(records[0].watchdog).toBe('decode_cap');
    expect(s.conversation.view.messages.filter((m) => m.role === 'assistant')).toHaveLength(1);
  });

  it('cuts off a looping reply, and gives up after a second runaway', async () => {
    const s = await session();
    const loop =
      'Let me reconsider the approach and check the same file once more to be certain of it, again and again and again. '.repeat(
        50,
      );
    fake.script = [{ thinking: loop }, { content: loop }];
    const evs = await go(s, 'go');
    const notices = evs.filter((e) => e.type === 'notice').map((e) => (e as { text: string }).text);
    expect(notices[0]).toMatch(/repeating itself — retrying/);
    expect(notices[1]).toMatch(/again — stopped/);
    expect(records.map((r) => r.watchdog)).toEqual(['loop', 'loop']);
  });
});
