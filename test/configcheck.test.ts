import { describe, expect, it } from 'vitest';
import { DEFAULTS } from '../src/config';
import { validateConfig } from '../src/configcheck';

const check = (raw: Record<string, unknown>) => {
  const copy = structuredClone(raw);
  return { issues: validateConfig(copy, DEFAULTS as unknown as Record<string, unknown>), cleaned: copy };
};

describe('validateConfig', () => {
  it('accepts the defaults and a typical config', () => {
    expect(check(structuredClone(DEFAULTS) as unknown as Record<string, unknown>).issues).toEqual([]);
    expect(check({ models: { code: 'ornith-1.5:9b' }, context: { 'ornith-1.5:9b': 32768 }, ui: { fullscreen: false } }).issues).toEqual([]);
  });
  it('flags unknown keys with a suggestion', () => {
    const { issues } = check({ ui: { mosue: true }, groundng: 'auto' });
    expect(issues.map((i) => i.path)).toEqual(['ui.mosue', 'groundng']);
    expect(issues[0].message).toContain('ui.mouse');
    expect(issues[1].message).toContain('grounding');
  });
  it('drops values of the wrong type so the default applies', () => {
    const { issues, cleaned } = check({ maxSteps: '30', ui: { fullscreen: 'yes' }, context: { m: '8k' } });
    expect(issues.map((i) => i.path)).toEqual(['maxSteps', 'ui.fullscreen', 'context.m']);
    expect(cleaned).toEqual({ ui: {}, context: {} });
  });
  it('checks enums, ranges and hooks', () => {
    const { issues, cleaned } = check({ grounding: 'sometimes', compaction: { trigger: 5 }, hooks: [{ event: 'Before', command: 'x' }, { event: 'Stop' }], reasoning: { replay: { m: 'keep' } } });
    expect(issues.map((i) => i.path)).toEqual(['grounding', 'compaction.trigger', 'hooks[0].event', 'hooks[1]', 'reasoning.replay.m']);
    expect(cleaned.grounding).toBeUndefined();
  });
});
