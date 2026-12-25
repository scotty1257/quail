import { EventEmitter } from 'node:events';
import { shutdown } from '../shutdown';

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

/** What a terminal puts round a paste. Between them is text, whatever it looks like. */
const [PASTE_START, PASTE_END] = ['\x1b[200~', '\x1b[201~'];

/**
 * takeMouse across reads: a report cut off at the end of one chunk ("ESC[<64;1") is held back and finished with
 * the next. Only an unambiguous mouse prefix (ESC [ <) is held, so a lone ESC (the esc key) is never delayed.
 *
 * A paste passes as it is. The terminal puts no report inside one, so what looks like one there was pasted, and taking
 * it out would join the text on both sides of it, which can end the paste early: the rest would be read as keys.
 */
export function mouseFilter() {
  let held = '';
  let pasting = false;
  /** The last few characters that were passed on: one of the paste's marks can begin in one read and end in the next. */
  let before = '';
  return (chunk: string): { rest: string; delta: number } => {
    const text = before + held + chunk;
    let passed = before.length;
    let rest = '';
    let delta = 0;
    const passTo = (end: number) => {
      const part = text.slice(passed, end);
      const taken = pasting ? { rest: part, delta: 0 } : takeMouse(part);
      rest += taken.rest;
      delta += taken.delta;
      passed = end;
    };
    for (;;) {
      const mark = pasting ? PASTE_END : PASTE_START;
      const at = text.indexOf(mark, Math.max(0, passed - mark.length + 1));
      if (at < 0) break;
      passTo(at + mark.length);
      pasting = !pasting;
    }
    // eslint-disable-next-line no-control-regex
    held = pasting ? '' : (/\x1b\[<[\d;]*$/.exec(text.slice(passed))?.[0] ?? '');
    passTo(text.length - held.length);
    before = text.slice(Math.max(0, passed - PASTE_START.length + 1), passed);
    return { rest, delta };
  };
}

let installed = false;

/** Wrap stdin.read so mouse reports become `wheel` events. Call once, before Ink renders. */
export function captureMouse(stdin: NodeJS.ReadStream) {
  if (installed) return;
  installed = true;
  const read = stdin.read.bind(stdin);
  const filter = mouseFilter();
  stdin.read = ((size?: number) => {
    const chunk = read(size) as Buffer | string | null;
    if (chunk === null) return chunk;
    // Bytes stay bytes: a character can be cut in two at the end of a read.
    const { rest, delta } = filter(typeof chunk === 'string' ? chunk : chunk.toString('latin1'));
    if (delta) wheel.emit('scroll', delta);
    return typeof chunk === 'string' ? rest : Buffer.from(rest, 'latin1');
  }) as typeof stdin.read;
}

let reporting = false;

/** Turn wheel reporting on or off (SGR 1000 + 1006). Remembers the state so a pause can restore it. */
export function setMouseReporting(on: boolean, out: NodeJS.WriteStream = process.stdout) {
  out.write(on ? '\x1b[?1000h\x1b[?1006h' : '\x1b[?1006l\x1b[?1000l');
  reporting = on;
  shutdown.setTerminalMode('mouse', on);
}

/** Run `fn` with wheel reporting off (an editor or the shell has the terminal), then restore it. */
export async function withoutMouse<T>(fn: () => T | Promise<T>, out: NodeJS.WriteStream = process.stdout): Promise<T> {
  const was = reporting;
  if (was) setMouseReporting(false, out);
  try {
    return await fn();
  } finally {
    if (was) setMouseReporting(true, out);
  }
}
