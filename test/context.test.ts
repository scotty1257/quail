import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildContext, effectiveBudget, fillerCorpus, probeDepth, saveBudget } from '../src/bench/context';
import { type Config, DEFAULTS } from '../src/config';
import { calibration, resetCalibrationCache } from '../src/llm/calibration';
import { FakeOllama } from './fake-ollama';

const fake = new FakeOllama();
beforeAll(async () => {
  process.env.QUAIL_DATA_DIR = mkdtempSync(join(tmpdir(), 'quail-ctx-'));
  resetCalibrationCache();
  await fake.start();
});
afterAll(() => fake.close());

/** A fake model that recalls facts only while the prompt is shorter than `limit` characters. */
function recallUpTo(limit: number) {
  fake.responder = (r) => {
    const text = r.messages.at(-1)!.content;
    const grab = (re: RegExp) => text.match(re)?.[1] ?? '?';
    const ok = text.length < limit;
    const person = grab(/on-call engineer for \w+ is ([A-Z][a-z]+ [A-Z][a-z]+)\./);
    return {
      content: JSON.stringify({
        key: ok ? grab(/deploy key for the \w+ service is (\S+)\./) : '?',
        port: ok ? grab(/listens on port (\d+)\./) : '?',
        flag: ok ? grab(/pipeline is (\w+)\./) : '?',
        hop: ok ? grab(new RegExp(`${person}'s desk extension is (\\d+)\\.`)) : '?',
      }),
    };
  };
}

describe('effective context', () => {
  const cfg = (): Config => ({ ...structuredClone(DEFAULTS), host: fake.host });
  const corpus = fillerCorpus(false);

  it('builds real filler of about the requested size with the facts planted in order', () => {
    expect(corpus.text.length).toBeGreaterThan(50_000);
    const { text, planted } = buildContext(8192, corpus.text, 'm');
    expect(text.length).toBeGreaterThan(8192 * 2.5);
    const pos = planted.facts.map((f) => text.indexOf(f.text));
    expect(pos.every((p) => p > 0)).toBe(true);
    expect([...pos].sort((a, b) => a - b)).toEqual(pos);
    expect(buildContext(8192, corpus.text, 'm').planted).toEqual(planted); // deterministic per depth
  });

  it('finds the deepest depth that holds and saves it as the compaction budget', async () => {
    recallUpTo(70_000); // ~16k tokens of this filler
    const results = [];
    for (const d of [4096, 8192, 16384, 32768]) results.push(await probeDepth(cfg(), 'small', d, corpus));
    expect(results.map((r) => r.correct)).toEqual([4, 4, 4, 0]);
    const budget = effectiveBudget(results);
    expect(budget).toBe(results[2].promptTokens);
    expect(saveBudget('small', results)).toBe(budget);
    expect(calibration('small').contextBudget?.tokens).toBe(budget);
    expect(calibration('small').contextBudget?.depths['32768']).toBe(0);
  });

  it('stops at the first depth that fails, even if a deeper one passes by luck', () => {
    const r = (depth: number, correct: number) => ({
      depth,
      promptTokens: depth,
      correct,
      total: 4,
      prefillMs: 0,
      answers: {},
    });
    expect(effectiveBudget([r(8192, 4), r(16384, 2), r(32768, 4)])).toBe(8192);
    expect(effectiveBudget([r(8192, 1)])).toBeUndefined();
    expect(effectiveBudget([r(8192, 3)])).toBe(8192); // one miss of four still holds
  });
});
