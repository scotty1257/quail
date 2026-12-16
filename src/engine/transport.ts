import { finished, type Readable, type Writable } from 'node:stream';
import { decodeFrame, type Frame, LineSplitter, MAX_FRAME_BYTES, type SplitResult } from './protocol';

/**
 * Why a line could not be read or a frame could not be sent. `code` is a transport failure, not a protocol error
 * code: the helper reports it to the app as a log line or a reply, never as a thrown exception.
 */
export type TransportError = {
  code: 'tooLarge' | 'invalid' | 'incompatible' | 'overflow' | 'unencodable';
  message: string;
};

export interface TransportOptions {
  input: Readable;
  output: Writable;
  /** Frames waiting for the output to drain before send() refuses more. Default 1000. */
  maxQueue?: number;
  onFrame: (frame: Frame) => void;
  onError: (e: TransportError) => void;
  /** The input ended or errored: the app is gone. Called once. */
  onClose: () => void;
}

const DEFAULT_MAX_QUEUE = 1000;

const ignore = (): void => {};

/**
 * Carries protocol frames over a byte stream, one JSON object per line. Stdout is protocol only: nothing else may be
 * written to the output, or the app reads the stray text as a frame and refuses it.
 *
 * Writing waits for `drain` when the output's buffer is full, and frames queue in a bounded array behind it. A blocked
 * pipe therefore slows the helper down instead of growing memory, and a send past the bound is refused with an error
 * the caller can see.
 */
export class FrameTransport {
  private readonly input: Readable;
  private readonly output: Writable;
  private readonly maxQueue: number;
  private readonly onFrame: (frame: Frame) => void;
  private readonly onError: (e: TransportError) => void;
  private readonly onClose: () => void;
  private readonly splitter = new LineSplitter();
  private readonly outgoing: string[] = [];
  private waitingForDrain = false;
  private inputClosed = false;
  private closing: Promise<void> | undefined;
  private resolveClose: (() => void) | undefined;

  constructor(options: TransportOptions) {
    this.input = options.input;
    this.output = options.output;
    this.maxQueue = options.maxQueue ?? DEFAULT_MAX_QUEUE;
    this.onFrame = options.onFrame;
    this.onError = options.onError;
    this.onClose = options.onClose;
    this.input.on('data', this.handleData);
    this.input.on('end', this.handleInputEnd);
    this.input.on('error', this.handleInputEnd);
    // A write to a pipe the app has closed fails with EPIPE. Unhandled, that error would crash the helper; it means
    // the app is gone, the same as the input ending.
    this.output.on('error', this.handleOutputError);
  }

  /** Frames waiting behind the output; zero once every frame has been handed to the output. */
  get queued(): number {
    return this.outgoing.length;
  }

  /**
   * Queues a frame for the output. False, with an onError, when the frame is not valid protocol (so the app would
   * refuse it), when the queue is full, or never with an error once closed. Never throws.
   */
  send(frame: Frame): boolean {
    if (this.closing !== undefined) return false;
    const line = encodeLine(frame);
    if (!line.ok) {
      this.onError({ code: 'unencodable', message: line.message });
      return false;
    }
    if (this.outgoing.length >= this.maxQueue) {
      this.onError({
        code: 'overflow',
        message: 'The helper is sending faster than the app reads. Wait for the app, then try again.',
      });
      return false;
    }
    this.outgoing.push(line.text);
    this.pump();
    return true;
  }

  /**
   * Stops reading, writes what is queued, then ends the output. Resolves once the output has finished writing the
   * last frame (or failed); later calls return the same promise.
   */
  close(): Promise<void> {
    if (this.closing !== undefined) return this.closing;
    this.stopReading();
    this.closing = new Promise<void>((resolve) => {
      this.resolveClose = resolve;
    });
    this.pump();
    return this.closing;
  }

  /**
   * Hands queued lines to the output while it accepts them. When write() returns false the rest waits for 'drain', so
   * order is kept and the output's own buffer stays bounded.
   */
  private pump(): void {
    while (!this.waitingForDrain && this.outgoing.length > 0) {
      const line = this.outgoing.shift() as string;
      if (!this.output.write(line)) {
        this.waitingForDrain = true;
        this.output.once('drain', this.handleDrain);
      }
    }
    if (this.closing !== undefined && !this.waitingForDrain && this.outgoing.length === 0) {
      this.finishOutput();
    }
  }

  private finishOutput(): void {
    if (this.resolveClose === undefined) return;
    const resolve = this.resolveClose;
    this.resolveClose = undefined;
    // Resolve once the output has written everything (or failed), not when it was merely handed the last frame: on
    // macOS a pipe write is asynchronous, and the helper exits right after close() resolves.
    finished(this.output, () => resolve());
    this.output.end();
  }

  /** The output failed (the app closed its end): stop writing, drop the queue and report the app as gone. */
  private readonly handleOutputError = (): void => {
    this.outgoing.length = 0;
    this.waitingForDrain = false;
    this.closing ??= Promise.resolve();
    this.resolveClose?.();
    this.resolveClose = undefined;
    this.handleInputEnd();
  };

  private readonly handleDrain = (): void => {
    this.waitingForDrain = false;
    this.pump();
  };

  private readonly handleData = (chunk: Uint8Array): void => {
    for (const result of this.splitter.push(chunk)) this.deliver(result);
  };

  /**
   * The input ended or failed. The end and the error can both fire for one stream, so only the first one counts.
   */
  private readonly handleInputEnd = (): void => {
    if (this.inputClosed) return;
    this.inputClosed = true;
    this.stopReading();
    for (const result of this.splitter.end()) this.deliver(result);
    this.onClose();
  };

  private deliver(result: SplitResult): void {
    if ('error' in result) {
      this.onError({ code: 'tooLarge', message: `A frame may be at most ${MAX_FRAME_BYTES} bytes.` });
      return;
    }
    const decoded = decodeFrame(result.line);
    if (!decoded.ok) {
      this.onError({ code: decoded.code, message: decoded.message });
      return;
    }
    this.dispatch(decoded.frame);
  }

  /**
   * A frame whose handler throws is reported and the next one still read: one bad frame must not end a session that
   * has an approval open.
   */
  private dispatch(frame: Frame): void {
    try {
      this.onFrame(frame);
    } catch {
      this.onError({ code: 'invalid', message: 'The helper failed to handle a frame.' });
    }
  }

  /**
   * Detaches from the input. The error listener stays, as a no-op: an input that fails after close() would otherwise
   * be an unhandled 'error' event and take the helper down with it.
   */
  private stopReading(): void {
    this.input.off('data', this.handleData);
    this.input.off('end', this.handleInputEnd);
    this.input.off('error', this.handleInputEnd);
    this.input.on('error', ignore);
    this.input.pause();
  }
}

/** One frame as an output line, or why it can't be sent. Validated with the app's own decoder so the two agree. */
function encodeLine(frame: Frame): { ok: true; text: string } | { ok: false; message: string } {
  let json: string;
  try {
    json = JSON.stringify(frame);
  } catch {
    return { ok: false, message: 'The frame could not be turned into JSON.' };
  }
  const check = decodeFrame(json);
  if (!check.ok) return { ok: false, message: check.message };
  return { ok: true, text: `${json}\n` };
}
