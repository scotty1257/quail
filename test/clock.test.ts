import { describe, expect, it } from 'vitest';
import { nowString, todayString } from '../src/clock';

describe('clock', () => {
  const morning = new Date(2026, 2, 14, 9, 5);
  const evening = new Date(2026, 2, 14, 21, 40);

  it('gives the same date for any time on one day, so the system prompt stays cacheable', () => {
    expect(todayString(morning)).toBe(todayString(evening));
    expect(todayString(morning)).toContain('2026');
    expect(todayString(new Date(2026, 2, 15))).not.toBe(todayString(morning));
  });

  it('gives the time of day after the date, and changes with it', () => {
    expect(nowString(morning).startsWith(`${todayString(morning)}, `)).toBe(true);
    expect(nowString(morning)).not.toBe(nowString(evening));
    expect(nowString(morning)).toMatch(/\(.+\)$/);
  });

  it('defaults to the current time', () => {
    expect(todayString()).toBe(todayString(new Date()));
  });
});
