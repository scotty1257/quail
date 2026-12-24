import type { EventEmitter } from 'node:events';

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
