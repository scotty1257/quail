import { stripVTControlCharacters } from 'node:util';
import wrapAnsi from 'wrap-ansi';
import { listWindow } from './viewport';

/**
 * What the prompt box shows of its text, apart from Ink so a test can call it: the text as screen rows, and the few
 * of them that fit, following the cursor.
 */
export interface InputView {
  rows: string[];
  /** The first row shown. Hand it back for the next frame, so the text moves only when the cursor leaves the box. */
  top: number;
  /** How many rows are out of sight above and below. */
  above: number;
  below: number;
}

/**
 * `styled` (the text as the box colours it) wrapped to `width` columns, at most `max` rows of it. `before` is the
 * plain text in front of the cursor, as it is drawn.
 */
export function inputView(styled: string, before: string, o: { width: number; max: number; top: number }): InputView {
  const { rows, cursor } = wrapInput(styled, before, o.width);
  const top = listWindow(o.top, cursor, rows.length, o.max);
  const shown = rows.slice(top, top + o.max);
  return { rows: shown, top, above: top, below: rows.length - top - shown.length };
}

/** The screen rows of the text, and the one the cursor is on. */
export function wrapInput(styled: string, before: string, width: number): { rows: string[]; cursor: number } {
  const lead = before.split('\n');
  const rows: string[] = [];
  let cursor = 0;
  styled.split('\n').forEach((line, i) => {
    // The same wrapping as Ink's own, so a row is never wrapped again when it is drawn.
    const wrapped = wrapAnsi(line, Math.max(1, width), { hard: true, trim: false }).split('\n');
    // It also composes accents (a file name from macOS has them apart), so the count to compare is the composed one.
    if (i === lead.length - 1) cursor = rows.length + rowHolding(wrapped, lead[i].normalize().length);
    rows.push(...wrapped);
  });
  return { rows, cursor };
}

/** Which of a line's rows has the character at `column`: wrapping without trimming keeps every character. */
function rowHolding(rows: string[], column: number): number {
  let end = 0;
  const at = rows.findIndex((row) => {
    end += stripVTControlCharacters(row).length;
    return column < end;
  });
  return at < 0 ? rows.length - 1 : at;
}
