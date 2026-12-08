import { EventEmitter } from 'node:events';
import { PassThrough, Writable } from 'node:stream';
import { describe, expect, it, vi } from 'vitest';
import type { Frame } from '../src/desktop/protocol';
import { FrameTransport, type TransportError } from '../src/desktop/transport';

const LOG: Frame = { kind: 'log', level: 'info', text: 'hi' };
const REPLY: Frame = { kind: 'reply', requestId: 'r1', ok: true, result: {} };
const BAD_EVENT_SEQ: Frame = {
  kind: 'event',
  sessionId: 's',
  seq: 0,
  event: { type: 'text', text: 'x' },
} as unknown as Frame;

/** A writable whose write() returns what the test says, so backpressure can be driven by hand. */
class FakeOutput extends EventEmitter {
  written: string[] = [];
  accept = true;
  ended = false;
  write = vi.fn((chunk: string) => {
    this.written.push(chunk);
    return this.accept;
  });
  // A real Writable emits finish once end() has flushed; close() waits for it.
  end = vi.fn(() => {
    this.ended = true;
    this.emit('finish');
  });
}

function harness(overrides: { maxQueue?: number; output?: unknown } = {}) {
  const input = new PassThrough();
  const output = (overrides.output ?? new FakeOutput()) as FakeOutput;
  const frames: Frame[] = [];
  const errors: TransportError[] = [];
  const onClose = vi.fn();
  const transport = new FrameTransport({
    input,
    output: output as unknown as Writable,
    maxQueue: overrides.maxQueue,
    onFrame: (frame) => frames.push(frame),
    onError: (e) => errors.push(e),
    onClose,
  });
  return { input, output, frames, errors, onClose, transport };
}

const tick = () => new Promise((resolve) => setImmediate(resolve));

describe('FrameTransport reading', () => {
  it('delivers two frames from one chunk, and a split frame whole', async () => {
    const { input, frames } = harness();
    input.write(`${JSON.stringify(LOG)}\n${JSON.stringify(REPLY)}\n`);
    await tick();
    expect(frames).toEqual([LOG, REPLY]);

    const line = JSON.stringify(LOG);
    const bytes = Buffer.from(`${line}\n`);
    input.write(bytes.subarray(0, 5));
    input.write(bytes.subarray(5, 12));
    input.write(bytes.subarray(12));
    await tick();
    expect(frames).toEqual([LOG, REPLY, LOG]);
  });

  it('reassembles a codepoint split between its two bytes', async () => {
    const { input, frames } = harness();
    const frame: Frame = { kind: 'log', level: 'info', text: 'café' };
    const bytes = Buffer.from(`${JSON.stringify(frame)}\n`);
    const splitAt = bytes.indexOf(Buffer.from('é')) + 1;
    input.write(bytes.subarray(0, splitAt));
    input.write(bytes.subarray(splitAt));
    await tick();
    expect(frames).toEqual([frame]);
  });

  it('reports a bad line once and still delivers the next good frame', async () => {
    const { input, frames, errors } = harness();
    input.write(`{oops\n${JSON.stringify(LOG)}\n`);
    await tick();
    expect(errors.map((e) => e.code)).toEqual(['invalid']);
    expect(frames).toEqual([LOG]);
  });

  it('keeps reading when onFrame throws, and reports it as invalid', async () => {
    const input = new PassThrough();
    const frames: Frame[] = [];
    const errors: TransportError[] = [];
    let first = true;
    new FrameTransport({
      input,
      output: new FakeOutput() as unknown as Writable,
      onFrame: (frame) => {
        if (first) {
          first = false;
          throw new Error('boom');
        }
        frames.push(frame);
      },
      onError: (e) => errors.push(e),
      onClose: () => {},
    });
    input.write(`${JSON.stringify(LOG)}\n${JSON.stringify(REPLY)}\n`);
    await tick();
    expect(errors).toEqual([{ code: 'invalid', message: 'The helper failed to handle a frame.' }]);
    expect(frames).toEqual([REPLY]);
  });

  it('calls onClose exactly once when input ends', async () => {
    const { input, onClose } = harness();
    input.end();
    await tick();
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('calls onClose exactly once when input errors', async () => {
    const { input, onClose } = harness();
    input.destroy(new Error('gone'));
    await tick();
    input.emit('end');
    input.emit('close');
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});

describe('FrameTransport writing', () => {
  it('holds later frames while write() returns false, then writes them in order on drain', async () => {
    const output = new FakeOutput();
    output.accept = false;
    const { transport } = harness({ output });
    expect(transport.send(LOG)).toBe(true);
    expect(transport.send(REPLY)).toBe(true);
    expect(transport.send(LOG)).toBe(true);
    expect(output.write).toHaveBeenCalledTimes(1);
    expect(transport.queued).toBe(2);

    output.accept = true;
    output.emit('drain');
    expect(output.written).toEqual([
      `${JSON.stringify(LOG)}\n`,
      `${JSON.stringify(REPLY)}\n`,
      `${JSON.stringify(LOG)}\n`,
    ]);
    expect(transport.queued).toBe(0);
  });

  it('refuses a send past maxQueue with an overflow error', () => {
    const output = new FakeOutput();
    output.accept = false;
    const { transport, errors } = harness({ maxQueue: 2, output });
    // The first frame is handed to write() at once, so the queue holds at most maxQueue frames after it.
    expect(transport.send(LOG)).toBe(true);
    expect(transport.send(LOG)).toBe(true);
    expect(transport.send(LOG)).toBe(true);
    expect(transport.queued).toBe(2);
    expect(transport.send(LOG)).toBe(false);
    expect(errors.map((e) => e.code)).toEqual(['overflow']);
  });

  it('refuses a frame that is not valid protocol, writing nothing', () => {
    const { transport, errors, output } = harness();
    expect(transport.send(BAD_EVENT_SEQ)).toBe(false);
    expect(errors.map((e) => e.code)).toEqual(['unencodable']);
    expect(output.written).toEqual([]);
  });

  it('flushes queued frames on close, ends the output, and refuses later sends', async () => {
    const output = new FakeOutput();
    output.accept = false;
    const { transport } = harness({ output });
    transport.send(LOG);
    transport.send(REPLY);
    const closing = transport.close();
    output.accept = true;
    output.emit('drain');
    await closing;
    expect(output.written).toEqual([`${JSON.stringify(LOG)}\n`, `${JSON.stringify(REPLY)}\n`]);
    expect(output.end).toHaveBeenCalledTimes(1);
    expect(transport.send(LOG)).toBe(false);
    expect(transport.close()).toBe(closing);
  });

  it('treats an output error (EPIPE after the app quits) as the app going away, without throwing', () => {
    const input = new PassThrough();
    const output = new PassThrough();
    const onClose = vi.fn();
    const onError = vi.fn();
    const transport = new FrameTransport({ input, output, onFrame: () => {}, onError, onClose });
    output.emit('error', Object.assign(new Error('write EPIPE'), { code: 'EPIPE' }));
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(transport.send({ kind: 'log', level: 'info', text: 'hi' })).toBe(false);
  });

  it('resolves close() only once the last frame has been written, so an exit right after cannot drop it', async () => {
    // On macOS a pipe write is asynchronous: the helper sends reject and exits, and the app must still read reject.
    const written: string[] = [];
    const output = new Writable({
      write(chunk, _encoding, callback) {
        setTimeout(() => {
          written.push(chunk.toString());
          callback();
        }, 40);
      },
    });
    const transport = new FrameTransport({
      input: new PassThrough(),
      output,
      onFrame: () => {},
      onError: () => {},
      onClose: () => {},
    });
    transport.send({ kind: 'log', level: 'info', text: 'last words' });
    let closed = false;
    const closing = transport.close().then(() => {
      closed = true;
    });
    await new Promise((r) => setTimeout(r, 5));
    expect(closed).toBe(false);
    await closing;
    expect(written).toHaveLength(1);
  });
});
