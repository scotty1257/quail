import { EventEmitter } from 'node:events';

/**
 * Mouse-wheel input for the fullscreen transcript.
 *
 * Ink 8 drops SGR mouse reports (ESC [ < b ; x ; y M) before they reach useInput, so they are
 * taken out of stdin here, ahead of Ink's parser: `stdin.read()` is wrapped so each chunk comes
 * back without its mouse reports, and wheel ticks are emitted on `wheel` instead.
 */
export const wheel = new EventEmitter<{ scroll: [lines: number] }>();

// eslint-disable-next-line no-control-regex
const SGR_MOUSE = /\x1b\[<(\d+);\d+;\d+[Mm]/g;
const LINES_PER_TICK = 3;

/** Strip mouse reports from a chunk; returns the rest and the wheel delta (+ up, − down). */
export function takeMouse(text: string): { rest: string; delta: number } {
  let delta = 0;
  const rest = text.replace(SGR_MOUSE, (_, b: string) => {
    // 64 = wheel up, 65 = wheel down; +4/8/16 for shift/meta/ctrl. Clicks and drags are dropped.
    const button = Number(b) & ~28;
    if (button === 64) delta += LINES_PER_TICK;
    else if (button === 65) delta -= LINES_PER_TICK;
    return '';
  });
  return { rest, delta };
}

let installed = false;

/** Wrap stdin.read so mouse reports become `wheel` events. Call once, before Ink renders. */
export function captureMouse(stdin: NodeJS.ReadStream) {
  if (installed) return;
  installed = true;
  const read = stdin.read.bind(stdin);
  stdin.read = ((size?: number) => {
    const chunk = read(size) as Buffer | string | null;
    if (chunk === null || !chunk.includes('\x1b[<')) return chunk;
    const { rest, delta } = takeMouse(chunk.toString());
    if (delta) wheel.emit('scroll', delta);
    return typeof chunk === 'string' ? rest : Buffer.from(rest);
  }) as typeof stdin.read;
}
