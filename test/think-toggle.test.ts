import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { AgentEvent } from '../src/agent/session';
import {
  nextThinkToggle,
  observeThinkToggle,
  storedToggleUnsafe,
  THINK_TOGGLE_TTL_MS,
  thinkToggleMarked,
} from '../src/agent/think';
import { type Config, DEFAULTS } from '../src/config';
import { calibration, resetCalibrationCache, updateCalibration } from '../src/llm/calibration';
import { FakeOllama } from './fake-ollama';

const now = new Date('2026-11-28T12:00:00Z');
const daysAgo = (d: number) => new Date(now.getTime() - d * 86_400_000).toISOString();

describe('remembering models whose template breaks on a think toggle', () => {
  it('marks a model only after two detections', () => {
    const one = nextThinkToggle(undefined, true, now);
    expect(one).toEqual({ breaksCache: false, hits: 1, measuredAt: now.toISOString() });
    expect(thinkToggleMarked(one, now)).toBe(false);
    const two = nextThinkToggle(one, true, now);
    expect(two).toMatchObject({ breaksCache: true, hits: 2 });
    expect(thinkToggleMarked(two, now)).toBe(true);
  });

  it('resets the count after a clean toggle while the model is not yet marked', () => {
    const one = nextThinkToggle(undefined, true, now);
    const clean = nextThinkToggle(one, false, now);
    expect(clean).toMatchObject({ breaksCache: false, hits: 0 });
    expect(nextThinkToggle(clean, true, now)).toMatchObject({ breaksCache: false, hits: 1 });
  });

  it('keeps a marked model marked on a clean toggle until it expires', () => {
    const marked = { breaksCache: true, hits: 2, measuredAt: daysAgo(3) };
    expect(nextThinkToggle(marked, false, now)).toEqual(marked);
  });

  it('forgets a mark after 30 days so the model is measured again', () => {
    expect(THINK_TOGGLE_TTL_MS).toBe(30 * 86_400_000);
    expect(thinkToggleMarked({ breaksCache: true, hits: 2, measuredAt: daysAgo(29) }, now)).toBe(true);
    const old = { breaksCache: true, hits: 2, measuredAt: daysAgo(31) };
    expect(thinkToggleMarked(old, now)).toBe(false);
    expect(nextThinkToggle(old, true, now)).toMatchObject({ breaksCache: false, hits: 1 });
    expect(nextThinkToggle({ breaksCache: false, hits: 1, measuredAt: daysAgo(31) }, true, now)).toMatchObject({
      hits: 1,
    });
  });

  it('a stored mark makes the router keep thinking fixed from the first step', () => {
    resetCalibrationCache();
    expect(storedToggleUnsafe('m-fixed', now)).toBe(false);
    updateCalibration('m-fixed', (c) => ({
      ...c,
      thinkToggle: { breaksCache: true, hits: 2, measuredAt: daysAgo(1) },
    }));
    expect(storedToggleUnsafe('m-fixed', now)).toBe(true);
    expect(storedToggleUnsafe('m-fixed', new Date(now.getTime() + 31 * 86_400_000))).toBe(false);
  });

  it('records each observation in the calibration file and words the notice by outcome', () => {
    resetCalibrationCache();
    const big = { evaluated: 9000, promptTokens: 10_100, prevPromptTokens: 10_000 };
    expect(observeThinkToggle('m-obs', big, now)).toEqual({
      text: 'Switching thinking for one step made m-obs re-read the whole conversation, so thinking stays fixed for the rest of this session. If it happens in another session too, quail keeps thinking fixed for this model.',
      topic: 'thinking',
      chip: 'Thinking changed',
    });
    resetCalibrationCache(); // read back from disk
    expect(calibration('m-obs').thinkToggle).toMatchObject({ breaksCache: false, hits: 1 });
    expect(observeThinkToggle('m-obs', big, now)).toEqual({
      text: 'Switching thinking for one step made m-obs re-read the whole conversation. Thinking stays fixed for this model from now on: quail remembers this for m-obs and checks again in 30 days.',
      topic: 'thinking',
      chip: 'Thinking changed',
    });
    resetCalibrationCache();
    expect(calibration('m-obs').thinkToggle).toMatchObject({ breaksCache: true, hits: 2 });
    expect(observeThinkToggle('m-clean', { ...big, evaluated: 300 }, now)).toBeUndefined();
    resetCalibrationCache();
    expect(calibration('m-clean').thinkToggle).toBeUndefined();
  });

  it("explains the re-read in full, with no chip, when the owner's own switch of thinking caused it", () => {
    resetCalibrationCache();
    const big = { evaluated: 9000, promptTokens: 10_100, prevPromptTokens: 10_000, byUser: true };
    expect(observeThinkToggle('m-user', big, now)).toEqual({
      text: 'Switching thinking made m-user re-read the whole conversation, so thinking stays fixed for the rest of this session. If it happens in another session too, quail keeps thinking fixed for this model.',
      topic: 'thinking',
    });
  });
});

describe('across sessions', () => {
  const fake = new FakeOllama();
  beforeAll(async () => {
    await fake.start();
  });
  afterAll(() => fake.close());
  beforeEach(() => {
    fake.reset();
    resetCalibrationCache();
  });

  async function session(model: string) {
    const { createSession } = await import('../src/modes');
    const cwd = mkdtempSync(join(tmpdir(), 'quail-toggle-proj-'));
    const config: Config = {
      ...structuredClone(DEFAULTS),
      host: fake.host,
      grounding: 'off',
      checkpoints: false,
      checks: { ...DEFAULTS.checks, auto: 'off', lspDiagnostics: false },
      models: { ...DEFAULTS.models, code: model, fast: model },
    };
    const s = createSession({ config, mode: 'code', cwd, model });
    s.think = true;
    writeFileSync(join(cwd, 'a.txt'), 'a');
    return s;
  }

  /** One session: a read, then the answer. Returns the think flag of each request and the events. */
  async function go(model: string) {
    const s = await session(model);
    fake.evict();
    fake.script = [
      { tool_calls: [{ function: { name: 'read_file', arguments: { path: 'a.txt' } } }] },
      { content: 'done' },
    ];
    const start = fake.requests.length;
    const evs: AgentEvent[] = [];
    for await (const e of s.run('go', { signal: new AbortController().signal, approve: async () => 'yes' }))
      evs.push(e);
    const notices = evs.filter((e) => e.type === 'notice').map((e) => (e as { text: string }).text);
    return { think: fake.requests.slice(start).map((r) => r.think), notices };
  }

  it('a template that re-reads on every toggle, twice across two sessions, starts the third fixed', async () => {
    fake.thinkInTemplate = true;
    const first = await go('small');
    expect(first.think).toEqual([true, false]);
    expect(first.notices.join()).toMatch(/rest of this session/);
    expect(calibration('small').thinkToggle).toMatchObject({ breaksCache: false, hits: 1 });
    const second = await go('small');
    expect(second.think).toEqual([true, false]);
    expect(second.notices.join()).toMatch(/remembers this for small/);
    expect(calibration('small').thinkToggle?.breaksCache).toBe(true);
    const third = await go('small');
    expect(third.think).toEqual([true, true]);
  });

  it('a toggle that extends the cache cleanly keeps routing and records nothing', async () => {
    const run = await go('big');
    expect(run.think).toEqual([true, false]);
    expect(calibration('big').thinkToggle).toBeUndefined();
  });
});
