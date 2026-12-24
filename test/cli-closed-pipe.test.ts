import { EventEmitter } from 'node:events';
import { describe, expect, it, vi } from 'vitest';
import { onClosedPipe } from '../src/cli/closedpipe';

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
