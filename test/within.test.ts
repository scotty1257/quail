import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { within } from '../src/util/within';

describe('within', () => {
  beforeEach(() => void vi.useFakeTimers());
  afterEach(() => void vi.useRealTimers());

  it('gives the result and leaves no timer behind', async () => {
    expect(await within(15_000, Promise.resolve('done'))).toBe('done');
    expect(vi.getTimerCount()).toBe(0);
  });

  it('passes a failure on and leaves no timer behind', async () => {
    await expect(within(15_000, Promise.reject(new Error('broke')))).rejects.toThrow('broke');
    expect(vi.getTimerCount()).toBe(0);
  });

  it('gives undefined once the time is up', async () => {
    const waited = within(15_000, new Promise(() => {}));
    await vi.advanceTimersByTimeAsync(15_000);
    expect(await waited).toBeUndefined();
  });
});
