import { PassThrough } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readPiped } from '../src/cli/stdin';

describe('readPiped', () => {
  beforeEach(() => void vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] }));
  afterEach(() => void vi.useRealTimers());

  it('reads everything up to the end, a character split between two chunks included', async () => {
    const input = new PassThrough();
    const read = readPiped(input, { waitMs: 5000 });
    const bird = Buffer.from('a 🐦 b');
    input.write(bird.subarray(0, 4));
    input.end(bird.subarray(4));
    expect(await read).toEqual({ text: 'a 🐦 b', cut: false });
    expect(vi.getTimerCount()).toBe(0);
  });

  it('gives up on an input that stays open and silent, and stops reading it', async () => {
    const input = new PassThrough();
    const read = readPiped(input, { waitMs: 5000 });
    await vi.advanceTimersByTimeAsync(5000);
    expect(await read).toBeUndefined();
    expect(input.isPaused()).toBe(true);
  });

  it('waits for the end once text has started to come, however long that takes', async () => {
    const input = new PassThrough();
    const read = readPiped(input, { waitMs: 5000 });
    input.write('first ');
    await vi.advanceTimersByTimeAsync(60_000);
    input.end('last');
    expect(await read).toEqual({ text: 'first last', cut: false });
  });

  it('waits for the first text for as long as it takes when no limit is given, as quail ask does', async () => {
    const input = new PassThrough();
    const read = readPiped(input);
    await vi.advanceTimersByTimeAsync(600_000);
    input.end('late');
    expect(await read).toEqual({ text: 'late', cut: false });
  });

  it('is empty for an input that ends at once, such as /dev/null', async () => {
    const input = new PassThrough();
    input.end();
    expect(await readPiped(input, { waitMs: 5000 })).toEqual({ text: '', cut: false });
  });

  describe('with a limit', () => {
    const start = (input: PassThrough, maxChars: number) => readPiped(input, { waitMs: 5000, maxChars });

    it('stops reading once it has enough, for an input that never ends (`yes | quail cmd …`)', async () => {
      const input = new PassThrough();
      const read = start(input, 10);
      input.write('y\n'.repeat(20));
      expect(await read).toEqual({ text: 'y\ny\ny\ny\ny', cut: true });
      expect(input.isPaused()).toBe(true);
      expect(input.listenerCount('data')).toBe(0);
    });

    it('stops at blank lines without end too', async () => {
      const input = new PassThrough();
      const read = start(input, 10);
      input.write('\n'.repeat(100_000));
      expect(await read).toEqual({ text: '', cut: true });
    });

    it('never cuts an emoji in half', async () => {
      const input = new PassThrough();
      const read = start(input, 10);
      input.end('123456789🐦 and more');
      expect(await read).toEqual({ text: '123456789', cut: true });
      const joined = new PassThrough();
      const second = start(joined, 10);
      joined.end('1234567👩‍💻 and more');
      expect(await second).toEqual({ text: '1234567', cut: true });
    });

    it('has not cut a text that fits but for the line break at its end', async () => {
      const input = new PassThrough();
      const read = start(input, 10);
      input.end('1234567890\n');
      expect(await read).toEqual({ text: '1234567890', cut: false });
    });
  });
});
