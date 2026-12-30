import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { atMostEvery } from '../src/util/atmostevery';

beforeEach(() => void vi.useFakeTimers());
afterEach(() => void vi.useRealTimers());

it('runs once for all who ask meanwhile, and never at once', () => {
  const act = vi.fn();
  const { ask } = atMostEvery(500, act);
  for (let i = 0; i < 3; i++) ask();
  expect(act).not.toHaveBeenCalled();
  vi.advanceTimersByTime(1);
  expect(act).toHaveBeenCalledTimes(1);
  ask();
  vi.advanceTimersByTime(490);
  expect(act).toHaveBeenCalledTimes(1);
  vi.advanceTimersByTime(10);
  expect(act).toHaveBeenCalledTimes(2);
});

it('waits no longer than that when the clock was set back', () => {
  const act = vi.fn();
  const { ask } = atMostEvery(500, act);
  ask();
  vi.advanceTimersByTime(1);
  vi.setSystemTime(Date.now() - 3_600_000);
  ask();
  vi.advanceTimersByTime(500);
  expect(act).toHaveBeenCalledTimes(2);
});

it('runs no more once it ended', () => {
  const act = vi.fn();
  const { ask, end } = atMostEvery(500, act);
  ask();
  end();
  ask();
  vi.advanceTimersByTime(10_000);
  expect(act).not.toHaveBeenCalled();
});
