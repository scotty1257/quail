import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { tellIfLong, within } from '../src/util/within';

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

describe('tellIfLong', () => {
  beforeEach(() => void vi.useFakeTimers());
  afterEach(() => void vi.useRealTimers());

  it('tells once when the work takes longer than that, and waits for it all the same', async () => {
    const tell = vi.fn();
    let done = (_: string) => {};
    const waited = tellIfLong(1_000, new Promise<string>((resolve) => (done = resolve)), tell);
    await vi.advanceTimersByTimeAsync(999);
    expect(tell).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(tell).toHaveBeenCalledOnce();
    done('done');
    expect(await waited).toBe('done');
  });

  it('tells nothing of work that is over by then, however it ended', async () => {
    const tell = vi.fn();
    expect(await tellIfLong(1_000, Promise.resolve('done'), tell)).toBe('done');
    await expect(tellIfLong(1_000, Promise.reject(new Error('broke')), tell)).rejects.toThrow('broke');
    await vi.advanceTimersByTimeAsync(10_000);
    expect(tell).not.toHaveBeenCalled();
  });
});
