import { describe, expect, it } from 'vitest';
import { thinkButtonLabel, thinkItems, thinkLine } from '../web/src/thinkmenu';

describe('thinkItems', () => {
  it('labels the four levels and marks the current one', () => {
    expect(thinkItems({ think: 'low', thinkLevels: ['off', 'low', 'medium', 'high'] })).toEqual([
      { level: 'off', label: 'Off', current: false },
      { level: 'low', label: 'Low', current: true },
      { level: 'medium', label: 'Medium', current: false },
      { level: 'high', label: 'High', current: false },
    ]);
  });

  it('calls high "On" when the model only takes off and high', () => {
    expect(thinkItems({ think: false, thinkLevels: ['off', 'high'] })).toEqual([
      { level: 'off', label: 'Off', current: true },
      { level: 'high', label: 'On', current: false },
    ]);
  });

  it('reads think: true as high and think: false as off', () => {
    const levels = ['off', 'high'] as const;
    expect(thinkItems({ think: true, thinkLevels: [...levels] }).find((i) => i.current)?.level).toBe('high');
    expect(thinkItems({ think: false, thinkLevels: [...levels] }).find((i) => i.current)?.level).toBe('off');
  });

  it('is empty without levels, so the menu stays hidden', () => {
    expect(thinkItems({ think: true })).toEqual([]);
    expect(thinkItems({ think: true, thinkLevels: [] })).toEqual([]);
  });
});

describe('thinkLine', () => {
  it('is the /think command for the level', () => {
    expect(thinkLine('low')).toBe('/think low');
    expect(thinkLine('off')).toBe('/think off');
  });
});

describe('thinkButtonLabel', () => {
  it('names the current item', () => {
    const items = thinkItems({ think: 'low', thinkLevels: ['off', 'low', 'high'] });
    expect(thinkButtonLabel(items)).toBe('Thinking: Low');
  });

  it('is plain "Thinking" when no item is current', () => {
    expect(thinkButtonLabel(thinkItems({ think: false, thinkLevels: ['low', 'high'] }))).toBe('Thinking');
  });
});
