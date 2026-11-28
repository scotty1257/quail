import { describe, expect, it } from 'vitest';
import { type Config, DEFAULTS, keepAlive, numCtx, reasoningReplay } from '../src/config';

describe('per-model config lookups', () => {
  const bare = { context: {}, keepAlive: {}, reasoning: { replay: {} } } as unknown as Config;

  it('fall back to the values in DEFAULTS when a config has no default entry', () => {
    expect(numCtx(bare, 'm')).toBe(DEFAULTS.context.default);
    expect(keepAlive(bare, 'm')).toBe(DEFAULTS.keepAlive.default);
    expect(reasoningReplay(bare, 'm')).toBe(DEFAULTS.reasoning.replay.default);
  });

  it('prefer the model entry, then the configured default', () => {
    const c = structuredClone(DEFAULTS);
    c.context = { default: 4096, m: 2048 };
    expect(numCtx(c, 'm')).toBe(2048);
    expect(numCtx(c, 'other')).toBe(4096);
  });
});
