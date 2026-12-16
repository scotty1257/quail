import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import { calibration, resetCalibrationCache } from '../src/llm/calibration';
import { calibrateTokens, charsPerToken, classify, estimateTokens } from '../src/llm/tokens';

beforeAll(() => {
  process.env.QUAIL_DATA_DIR = mkdtempSync(join(tmpdir(), 'quail-tok-'));
  resetCalibrationCache();
});

describe('estimates', () => {
  it('classifies content', () => {
    expect(classify('{"a": [1, 2, 3]}')).toBe('json');
    expect(classify('function f(x) { return x[0] + g(y); }\nconst a = (b) => { c(); };')).toBe('code');
    expect(classify('The quick brown fox jumps over the lazy dog, as foxes do.')).toBe('prose');
  });

  it('estimates with headroom and learns a model’s ratio from real counts', () => {
    const text = 'word '.repeat(400);
    const before = estimateTokens(text, { model: 'm', headroom: 0 });
    expect(estimateTokens(text, { model: 'm' })).toBe(Math.ceil((text.length / charsPerToken('prose', 'm')) * 1.15));
    for (let i = 0; i < 30; i++) calibrateTokens('m', 10_000, 2000); // this model: 5 chars per token
    expect(calibration('m').charsPerToken?.prose?.ratio).toBeCloseTo(5, 1);
    expect(estimateTokens(text, { model: 'm', headroom: 0 })).toBeLessThan(before);
    calibrateTokens('m', 100, 10); // too small to trust
    calibrateTokens('m', 10_000, 100); // implausible ratio
    expect(calibration('m').charsPerToken?.prose?.samples).toBe(30);
  });
});
