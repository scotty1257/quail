import { EventEmitter } from 'node:events';
import { Writable } from 'node:stream';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { lookForReader, onClosedPipe } from '../src/cli/closedpipe';

describe('onClosedPipe', () => {
  const failing = (code: string) => Object.assign(new Error(`write ${code}`), { code });

  it('reports a reader that went away instead of throwing', () => {
    const stream = new EventEmitter();
    const gone = vi.fn();
    onClosedPipe(stream, gone);
    stream.emit('error', failing('EPIPE'));
    expect(gone).toHaveBeenCalledOnce();
  });

  it('throws any other write error, so a real crash still prints its stack', () => {
    const stream = new EventEmitter();
    const gone = vi.fn();
    onClosedPipe(stream, gone);
    expect(() => stream.emit('error', failing('ENOSPC'))).toThrow('write ENOSPC');
    expect(gone).not.toHaveBeenCalled();
  });
});

describe('lookForReader', () => {
  afterEach(() => void vi.useRealTimers());

  it('writes nothing at all, and stops once the reader has gone', async () => {
    vi.useFakeTimers();
    const written: string[] = [];
    let closed = false;
    const stream = new Writable({
      decodeStrings: false,
      write(chunk, _encoding, done) {
        written.push(chunk);
        done(closed ? Object.assign(new Error('write EPIPE'), { code: 'EPIPE' }) : null);
      },
    });
    const gone = vi.fn();
    onClosedPipe(stream, gone);
    lookForReader(stream);
    await vi.advanceTimersByTimeAsync(2000);
    expect(written.length).toBeGreaterThan(1);
    expect(written.join('')).toBe('');
    expect(gone).not.toHaveBeenCalled();
    closed = true;
    await vi.advanceTimersByTimeAsync(1000);
    expect(gone).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  });

  // process.stdout is one: Node keeps it usable after a failed write.
  it('stops at the first failed write of a stream that is never destroyed', async () => {
    vi.useFakeTimers();
    const stream = Object.assign(new EventEmitter(), { writableLength: 0, destroyed: false, write: vi.fn() });
    onClosedPipe(stream, () => {});
    lookForReader(stream as unknown as Writable);
    stream.write.mockImplementation(() => stream.emit('error', Object.assign(new Error('EPIPE'), { code: 'EPIPE' })));
    await vi.advanceTimersByTimeAsync(2000);
    expect(stream.write).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('leaves a stream alone that still has something to write', async () => {
    vi.useFakeTimers();
    const write = vi.fn();
    const stream = new Writable({ write });
    stream.write('an answer nobody has taken yet');
    lookForReader(stream);
    await vi.advanceTimersByTimeAsync(2000);
    expect(write).toHaveBeenCalledOnce();
    stream.destroy();
  });
});
