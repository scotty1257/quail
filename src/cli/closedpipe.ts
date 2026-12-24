import type { EventEmitter } from 'node:events';
import type { Writable } from 'node:stream';

/**
 * Calls `gone` when whatever reads `stream` goes away, as `head` does once it has its lines (`quail -p … | head -2`).
 * Without a listener that failed write is an uncaught exception, and quail ended in a stack trace. Any other write
 * error is thrown, so it still stops quail with its stack.
 */
export function onClosedPipe(stream: EventEmitter, gone: () => void): void {
  stream.on('error', (e: NodeJS.ErrnoException) => {
    if (e.code !== 'EPIPE') throw e;
    gone();
  });
}

/** How often lookForReader looks: soon enough to stop a command nobody waits for, and next to no work. */
const LOOK_MS = 500;

/**
 * Finds out that whatever reads `stream` has gone when there is nothing to write, as while a silent command runs: on
 * macOS an empty write to a closed pipe fails like any other, which onClosedPipe hears, and puts nothing in an open
 * one. Linux lets it succeed, so there only a write with something in it finds out. It goes on until the reader leaves
 * or quail does, and never keeps quail running.
 */
export function lookForReader(stream: Writable): void {
  const timer = setInterval(() => {
    // What still waits to be written finds out by itself.
    if (!stream.writableLength) stream.write('');
  }, LOOK_MS);
  timer.unref();
  // Node's stdout is never destroyed, so its error is the only sign.
  for (const over of ['error', 'close']) stream.once(over, () => clearInterval(timer));
}
