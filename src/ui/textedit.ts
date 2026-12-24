import { controlsWrittenOut } from '../util/text';
import { displayWidth, expandTabs, graphemes, nextBoundary, prevBoundary, TAB_STOP } from './graphemes';

/**
 * The prompt's editing rules as pure functions of (text, cursor), so they can be tested without Ink. Every step
 * is by grapheme cluster: an emoji with a ZWJ or skin tone, a flag or an accented letter moves and deletes as one.
 */

/** Text and cursor after an edit. */
export interface Edit {
  value: string;
  cursor: number;
}

const CHIP_BEFORE = /\[pasted #\d+ · \d+ lines?\]$/;
const CHIP_AFTER = /^\[pasted #\d+ · \d+ lines?\]/;

const isWordGrapheme = (g: string) => /^[\p{L}\p{N}_]/u.test(g);

/** The cursor one grapheme to the left. */
export const cursorLeft = (s: string, c: number) => prevBoundary(s, c);

/** The cursor one grapheme to the right. */
export const cursorRight = (s: string, c: number) => nextBoundary(s, c);

/** Backspace: the grapheme before the cursor, or a whole paste chip ending there. */
export function backspace(s: string, c: number): Edit {
  if (c <= 0) return { value: s, cursor: 0 };
  const chip = CHIP_BEFORE.exec(s.slice(0, c));
  const from = chip ? chip.index : prevBoundary(s, c);
  return { value: s.slice(0, from) + s.slice(c), cursor: from };
}

/** Forward Delete (fn+delete): the grapheme after the cursor, or a whole paste chip starting there. */
export function deleteForward(s: string, c: number): Edit {
  if (c >= s.length) return { value: s, cursor: c };
  const chip = CHIP_AFTER.exec(s.slice(c));
  const to = chip ? c + chip[0].length : nextBoundary(s, c);
  return { value: s.slice(0, c) + s.slice(to), cursor: c };
}

/** The start of the word before the cursor (skipping any spaces and punctuation first). */
export function wordLeft(s: string, c: number): number {
  const gs = graphemes(s.slice(0, c));
  let i = gs.length;
  while (i > 0 && !isWordGrapheme(gs[i - 1])) i--;
  while (i > 0 && isWordGrapheme(gs[i - 1])) i--;
  return gs.slice(0, i).join('').length;
}

/** The end of the word after the cursor (skipping any spaces and punctuation first). */
export function wordRight(s: string, c: number): number {
  const gs = graphemes(s.slice(c));
  let i = 0;
  while (i < gs.length && !isWordGrapheme(gs[i])) i++;
  while (i < gs.length && isWordGrapheme(gs[i])) i++;
  return c + gs.slice(0, i).join('').length;
}

/**
 * Where the line holding `c` starts. At `c` 0 the answer is 0 by definition: `lastIndexOf` clamps a negative start
 * to 0 and would find a newline at index 0 (a text that begins with a blank line), giving 1.
 */
export const lineStart = (s: string, c: number) => (c <= 0 ? 0 : s.lastIndexOf('\n', c - 1) + 1);

/** Where the line holding `c` ends (before its newline). */
export function lineEnd(s: string, c: number): number {
  const i = s.indexOf('\n', c);
  return i === -1 ? s.length : i;
}

/**
 * The cursor one line up (`dir` -1) or down (1), at the same grapheme column or the end of a shorter line.
 * Undefined when there is no line that way.
 */
export function verticalMove(s: string, c: number, dir: -1 | 1): number | undefined {
  const start = lineStart(s, c);
  const col = graphemes(s.slice(start, c)).length;
  let from: number;
  if (dir === -1) {
    if (start === 0) return undefined;
    from = lineStart(s, start - 1);
  } else {
    const end = lineEnd(s, c);
    if (end === s.length) return undefined;
    from = end + 1;
  }
  const line = graphemes(s.slice(from, lineEnd(s, from)));
  return from + line.slice(0, col).join('').length;
}

/**
 * The prompt as shown, split around the cursor. Tabs are expanded to the next tab stop for display only (what is
 * sent keeps them); a tab under the cursor shows its first column highlighted. A newline or the end of the text
 * under the cursor shows as a space. A control character shows as its escape: drawn as it is, it would act on the
 * terminal, and the text would hold something its box doesn't show.
 */
export function inputDisplay(value: string, cursor: number): { before: string; at: string; after: string } {
  const head = value.slice(0, cursor);
  const before = expandTabs(controlsWrittenOut(head));
  const col = displayWidth(before.slice(before.lastIndexOf('\n') + 1));
  const atEnd = nextBoundary(value, cursor);
  const g = value.slice(cursor, atEnd);
  const rest = controlsWrittenOut(value.slice(atEnd));
  if (g === '\t') {
    const width = TAB_STOP - (col % TAB_STOP);
    return { before, at: ' ', after: ' '.repeat(width - 1) + expandTabs(rest, TAB_STOP, col + width) };
  }
  if (!g || g === '\n') return { before, at: ' ', after: g + expandTabs(rest, TAB_STOP, col) };
  const at = controlsWrittenOut(g);
  return { before, at, after: expandTabs(rest, TAB_STOP, col + displayWidth(at)) };
}
