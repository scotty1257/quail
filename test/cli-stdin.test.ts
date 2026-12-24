import { PassThrough } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readPiped } from '../src/cli/stdin';

describe('readPiped', () => {
  beforeEach(() => void vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] }));
  afterEach(() => void vi.useRealTimers());

  it('reads everything up to the end, a character split between two chunks included', async () => {
    const input = new PassThrough();
    const read = readPiped(input, 5000);
    const bird = Buffer.from('a 🐦 b');
    input.write(bird.subarray(0, 4));
    input.end(bird.subarray(4));
    expect(await read).toBe('a 🐦 b');
    expect(vi.getTimerCount()).toBe(0);
  });

  it('gives up on an input that stays open and silent, and stops reading it', async () => {
    const input = new PassThrough();
    const read = readPiped(input, 5000);
    await vi.advanceTimersByTimeAsync(5000);
    expect(await read).toBeUndefined();
    expect(input.isPaused()).toBe(true);
  });

  it('waits for the end once text has started to come, however long that takes', async () => {
    const input = new PassThrough();
    const read = readPiped(input, 5000);
    input.write('first ');
    await vi.advanceTimersByTimeAsync(60_000);
    input.end('last');
    expect(await read).toBe('first last');
  });

  it('waits for the first text for as long as it takes when no limit is given, as quail ask does', async () => {
    const input = new PassThrough();
    const read = readPiped(input);
    await vi.advanceTimersByTimeAsync(600_000);
    input.end('late');
    expect(await read).toBe('late');
  });

  it('is empty for an input that ends at once, such as /dev/null', async () => {
    const input = new PassThrough();
    input.end();
    expect(await readPiped(input, 5000)).toBe('');
  });
});
