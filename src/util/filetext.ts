import { plainFileChunks } from './plainfile';

/**
 * Text files as quail shows them to the model. They are UTF-8 unless they start with a UTF-16 byte-order mark, as
 * files saved by Windows tools do (PowerShell's `>`, Excel, Notepad).
 */

/** The encoding of a file that starts with `head`: a byte-order mark names UTF-16, and anything else is UTF-8. */
export function textEncoding(head: Buffer): 'utf-8' | 'utf-16le' | 'utf-16be' {
  if (head[0] === 0xff && head[1] === 0xfe) return 'utf-16le';
  if (head[0] === 0xfe && head[1] === 0xff) return 'utf-16be';
  return 'utf-8';
}

/** `bytes` as text, without a byte-order mark. Bytes that are no character become U+FFFD. */
export const decodeText = (bytes: Buffer): string => new TextDecoder(textEncoding(bytes)).decode(bytes);

/** A run of lines from a text file. */
export interface LineRange {
  lines: string[];
  /** How many lines the file has; undefined when reading stopped before its end. */
  total?: number;
}

/** `count` lines of `text` from line `start` (1-based). */
export function linesIn(text: string, start: number, count: number): LineRange {
  if (text === '') return { lines: [], total: 0 };
  // A file's final newline ends its last line; it doesn't start an empty one (that would count as line N+1).
  const lines = text.endsWith('\n') ? text.slice(0, -1).split('\n') : text.split('\n');
  return { lines: lines.slice(start - 1, start - 1 + count), total: lines.length };
}

/** Ends a line that is longer than everything one read may return. */
const LINE_CUT = '… [the rest of this line is left out: use grep with a pattern that matches the part you need]';

/**
 * linesIn for a file too big to load: it reads from the top, keeps only the lines asked for, and stops after them.
 * They fit in `room` characters, counting `perLine` more for each, so no line is cut in the middle, except a first
 * line that is longer than that on its own. Undefined for a binary file (a NUL character in the part read).
 */
export async function linesInFile(
  path: string,
  o: { start: number; count: number; room: number; perLine: number; signal: AbortSignal },
): Promise<LineRange | undefined> {
  const lines: string[] = [];
  let room = o.room;
  let number = 1; // of the line being read
  let line = ''; // what is kept of it: one character more than fits is enough to know that it doesn't
  let started = false;
  let decoder: TextDecoder | undefined;

  /** Keeps the line just read when it was asked for; false when there is no room for it. */
  const keep = (): boolean => {
    if (number < o.start) return true;
    const fits = line.length + o.perLine <= room;
    if (!fits && lines.length) return false;
    lines.push(fits ? line : line.slice(0, room - o.perLine - LINE_CUT.length) + LINE_CUT);
    room -= line.length + o.perLine;
    return true;
  };

  for await (const chunk of plainFileChunks(path)) {
    o.signal.throwIfAborted();
    decoder ??= new TextDecoder(textEncoding(chunk));
    const text = decoder.decode(chunk, { stream: true });
    if (text.includes('\u0000')) return undefined;
    for (let from = 0; from < text.length; ) {
      if (lines.length === o.count) return { lines };
      const newline = text.indexOf('\n', from);
      const end = newline < 0 ? text.length : newline;
      if (number >= o.start) line += text.slice(from, Math.min(end, from + o.room + 1 - line.length));
      started = newline < 0;
      if (started) break;
      if (!keep()) return { lines };
      number++;
      line = '';
      from = end + 1;
    }
  }
  if (started && !keep()) return { lines };
  return { lines, total: started ? number : number - 1 };
}
