/**
 * The web addresses in the terminal's text, opened with a ⌘-click and underlined under the pointer. ghostty-web looks
 * for them a row at a time, so one that wraps opened cut off at the pane's edge, and its second row was no link. Here
 * the rows of a wrapped line are read as one.
 */

import { type Cell, cellUnder, type GridTerminal, type Span, spanInView, topRow } from './selection';

/** An address, and the cells it takes. */
export interface Link extends Span {
  url: string;
}

/** The rows of the active buffer. */
export interface LinkRows {
  /** A row's text, a string for each cell. */
  cells(row: number): string[];
  /** Whether a row runs on into the next. */
  continues(row: number): boolean;
  /** Whether that is only a guess, from a row that is full to its last cell. */
  guessed(row: number): boolean;
}

/** A web address that is no part of a longer word, less the punctuation that ends the sentence around it. */
const ADDRESS = /(?<!\w)https?:\/\/[\w\-.~:/?#@!$&*+,;=%]+/gi;
const SENTENCE_END = /[.,;!?)\]]+$/;

/** How many rows above and below the pointer a line is read: longer than any address, and quick on every move. */
const MAX_ROWS = 100;

/**
 * The address at a cell, whole, whichever of its rows the cell is on. Undefined too when it is only a guess that the
 * address goes on in the next row: half an address, or one with the next line's first word on its end, is another one.
 */
export function linkAt(at: Cell, rows: LinkRows): Link | undefined {
  let first = at.row;
  while (first > 0 && at.row - first < MAX_ROWS && rows.continues(first - 1)) first--;
  let last = at.row;
  while (last - at.row < MAX_ROWS && rows.continues(last)) last++;

  let line = '';
  // The cell each character of the line is in, since one cell may hold several or none.
  const cellOf: Cell[] = [];
  for (let row = first; row <= last; row++) {
    rows.cells(row).forEach((text, col) => {
      line += text;
      for (let i = 0; i < text.length; i++) cellOf.push({ col, row });
    });
  }
  const pointed = cellOf.findIndex((cell) => cell.col === at.col && cell.row === at.row);
  if (pointed < 0) return undefined;
  for (const match of line.matchAll(ADDRESS)) {
    const url = match[0].replace(SENTENCE_END, '');
    const end = match.index + url.length - 1;
    if (pointed < match.index || pointed > end) continue;
    const link = { url, start: cellOf[match.index], end: cellOf[end] };
    for (let row = link.start.row; row < link.end.row; row++) if (rows.guessed(row)) return undefined;
    return link;
  }
  return undefined;
}

/** What the links use of the emulator, whose renderer underlines the one under the pointer. */
interface LinkedTerminal extends GridTerminal {
  readonly renderer?: GridTerminal['renderer'] & {
    setHoveredLinkRange(range: { startX: number; startY: number; endX: number; endY: number } | null): void;
  };
}

/**
 * Underlines the address under the pointer in `parent` and opens it on a ⌘-click. Its listeners run ahead of
 * ghostty-web's own, which would underline and open what one row holds.
 */
export function addLinks(term: LinkedTerminal, parent: HTMLElement, rows: LinkRows): void {
  const linkUnder = (e: MouseEvent) => linkAt(cellUnder(term, parent, e), rows);
  const hover = (e: MouseEvent) => {
    e.stopImmediatePropagation();
    const link = linkUnder(e);
    const shown = link && spanInView(link, { top: topRow(term), rows: term.rows, cols: term.cols });
    term.renderer?.setHoveredLinkRange(
      shown ? { startX: shown.startCol, startY: shown.startRow, endX: shown.endCol, endY: shown.endRow } : null,
    );
    parent.style.cursor = link ? 'pointer' : 'text';
  };
  const open = (e: MouseEvent) => {
    if (!e.metaKey && !e.ctrlKey) return;
    e.stopImmediatePropagation();
    const link = linkUnder(e);
    if (!link) return;
    e.preventDefault();
    // The app opens it in the browser, if it is an address it opens at all (guardNavigation in electron/main.ts).
    window.open(link.url, '_blank', 'noopener,noreferrer');
  };
  parent.addEventListener('mousemove', hover, { capture: true });
  parent.addEventListener('click', open, { capture: true });
}
