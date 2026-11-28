import stringWidth from 'string-width';

/**
 * Text measured the way a terminal shows it. A user-perceived character (a grapheme cluster: an emoji with a ZWJ
 * or skin tone, a flag, a letter with combining accents) can be several UTF-16 units, so cutting or stepping by
 * string index splits it; width is by column, where CJK and most emoji take 2 and combining marks 0.
 */

const segmenter = new Intl.Segmenter(undefined, { granularity: 'grapheme' });

/** The grapheme clusters of `s`, in order. */
export function graphemes(s: string): string[] {
  return Array.from(segmenter.segment(s), (g) => g.segment);
}

/** The index of the grapheme boundary before `at` (0 at the start). */
export function prevBoundary(s: string, at: number): number {
  if (at <= 0) return 0;
  let prev = 0;
  for (const { index } of segmenter.segment(s)) {
    if (index >= at) break;
    prev = index;
  }
  return prev;
}

/** The index of the grapheme boundary after `at` (`s.length` at the end). */
export function nextBoundary(s: string, at: number): number {
  if (at >= s.length) return s.length;
  for (const { index, segment } of segmenter.segment(s)) if (index + segment.length > at) return index + segment.length;
  return s.length;
}

/** Columns `s` takes in a terminal. Tabs count as 0, so expand them first. */
export const displayWidth = (s: string) => stringWidth(s);

/** At most `width` columns, cut at the end with an ellipsis, never inside a grapheme. */
export function truncateEnd(s: string, width: number, ellipsis = '…'): string {
  if (displayWidth(s) <= width) return s;
  const room = width - displayWidth(ellipsis);
  if (room <= 0) return width > 0 ? ellipsis : '';
  let out = '';
  let used = 0;
  for (const g of graphemes(s)) {
    const w = displayWidth(g);
    if (used + w > room) break;
    out += g;
    used += w;
  }
  return out + ellipsis;
}

/** At most `width` columns, cut at the start with an ellipsis (paths keep their tail). */
export function truncateStart(s: string, width: number, ellipsis = '…'): string {
  if (displayWidth(s) <= width) return s;
  const room = width - displayWidth(ellipsis);
  if (room <= 0) return width > 0 ? ellipsis : '';
  const gs = graphemes(s);
  let out = '';
  let used = 0;
  for (let i = gs.length - 1; i >= 0; i--) {
    const w = displayWidth(gs[i]);
    if (used + w > room) break;
    out = gs[i] + out;
    used += w;
  }
  return ellipsis + out;
}

/** SGR colour codes and OSC 8 links, kept whole by `split` (the group) so they can be passed through. */
const ANSI = /(\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\))/;

/** Columns between tab stops when tabs are shown as spaces. */
export const TAB_STOP = 4;

/**
 * Tabs as spaces up to the next tab stop, column by column on each line, so pasted tables stay aligned. This is
 * for display only: what is sent keeps its tabs.
 */
export function expandTabs(s: string, stop = TAB_STOP, startColumn = 0): string {
  if (!s.includes('\t')) return s;
  let out = '';
  let col = startColumn;
  for (const part of s.split(ANSI)) {
    // Colour codes and links take no columns.
    if (part.startsWith('\x1b')) {
      out += part;
      continue;
    }
    for (const g of graphemes(part)) {
      if (g === '\t') {
        const n = stop - (col % stop);
        out += ' '.repeat(n);
        col += n;
      } else if (g === '\n' || g === '\r\n') {
        out += g;
        col = 0;
      } else {
        out += g;
        col += displayWidth(g);
      }
    }
  }
  return out;
}

/** A session title from `/rename`'s arguments: inner spacing kept as typed, the ends trimmed, at most 120 characters. */
export function sessionTitle(args: string): string {
  return graphemes(args.trim()).slice(0, 120).join('');
}
