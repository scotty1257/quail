import { describe, expect, it, vi } from 'vitest';
import { unlessStopped } from '../src/util/unlessstopped';

describe('unlessStopped', () => {
  const never = () => new Promise<string>(() => {});

  it('starts nothing after a stop that came first', async () => {
    const work = vi.fn(async () => 'the briefing');
    expect(await unlessStopped(AbortSignal.abort(), work)).toBeUndefined();
    expect(work).not.toHaveBeenCalled();
  });

  it('waits no longer once it is stopped', async () => {
    const stop = new AbortController();
    const waiting = unlessStopped(stop.signal, never);
    stop.abort();
    expect(await waiting).toBeUndefined();
  });

  it('gives the result, or the failure, of work that was not stopped', async () => {
    const { signal } = new AbortController();
    expect(await unlessStopped(signal, async () => 'done')).toBe('done');
    await expect(unlessStopped(signal, () => Promise.reject(new Error('no calendar')))).rejects.toThrow('no calendar');
  });
});
