/**
 * Terminal rows to text, kept apart from the emulator so a test can call it without ghostty. A line wider than the
 * pane is drawn on several rows, but it is one line to the owner and to the model reading an attached URL or path,
 * so rows the program did not end with a line break are joined back together.
 */

/** One row of the grid. */
export interface Row {
  /** The row's cells as text, with the spaces at its end kept: a space that falls at the wrap belongs to the line. */
  text: string;
  /** True when the line goes on in the next row (it was soft-wrapped, not ended by a line break). */
  continues: boolean;
}

/** What cellText reads of a cell of ghostty's grid. */
interface GridCell {
  /** The character, or its first code point; 0 when nothing was written there. */
  codepoint: number;
  /** Columns it takes: 2 for a wide character, 0 for the second of them or a last column one did not fit in. */
  width: number;
  /** Code points after the first, for a letter with a combining accent or a joined emoji. */
  grapheme_len: number;
}

/**
 * A cell as text. One that a tab or a cursor move skipped is a space, or the columns of `ls` and of every table run
 * together; the empty half of a wide character is nothing. `cluster` reads the whole of a character of several code
 * points, which the cell holds only the first of.
 */
export function cellText(cell: GridCell, cluster: () => string): string {
  if (cell.width === 0) return '';
  if (cell.codepoint === 0) return ' ';
  return cell.grapheme_len > 0 ? cluster() : String.fromCodePoint(cell.codepoint);
}

/** A line and the index of the row it starts on. */
export interface JoinedLine {
  text: string;
  start: number;
}

/** The rows as lines: a row that continues is glued to the next, and each line loses its trailing spaces. */
export function joinRows(rows: Row[]): JoinedLine[] {
  const lines: JoinedLine[] = [];
  let open: JoinedLine | undefined;
  rows.forEach((row, i) => {
    open ??= { text: '', start: i };
    open.text += row.text;
    if (row.continues && i < rows.length - 1) return;
    lines.push({ text: open.text.trimEnd(), start: open.start });
    open = undefined;
  });
  return lines;
}

/**
 * The text between two cells of the grid, `start` and `end` inclusive (a column and an absolute row), as the owner
 * sees it: a soft wrap inside the selection is not a line break. `cells(y, from, to)` is the text of row y between
 * two columns (`to` exclusive; both left out for the whole row) and `continues(y)` says whether row y runs on into
 * the next.
 */
export function selectedText(
  start: { col: number; row: number },
  end: { col: number; row: number },
  rows: { cells(y: number, from?: number, to?: number): string; continues(y: number): boolean },
): string {
  const picked: Row[] = [];
  for (let y = start.row; y <= end.row; y++) {
    const from = y === start.row ? start.col : undefined;
    const to = y === end.row ? end.col + 1 : undefined;
    picked.push({ text: rows.cells(y, from, to), continues: y < end.row && rows.continues(y) });
  }
  return joinRows(picked)
    .map((line) => line.text)
    .join('\n');
}

/**
 * What ⌘K writes to the emulator so the line being typed stays and everything else goes: the rows above the line
 * scroll off the top, the scrollback is erased (ESC[3J; ghostty-web's own clear() leaves it, and also the line), and
 * what is below the line is erased. The line keeps its colours because it is moved, not redrawn. `lineStart` and
 * `lineEnd` are the screen rows (from 0) the cursor's line covers, and `cursor` is where the cursor is.
 */
export function clearSequence(o: {
  rows: number;
  lineStart: number;
  lineEnd: number;
  cursor: { row: number; col: number };
}): string {
  const top = Math.max(0, o.lineStart);
  const height = o.lineEnd - top + 1;
  return [
    top > 0 ? `\x1b[${top}S` : '',
    '\x1b[3J',
    height < o.rows ? `\x1b[${height + 1};1H\x1b[J` : '',
    `\x1b[${o.cursor.row - top + 1};${o.cursor.col + 1}H`,
  ].join('');
}
