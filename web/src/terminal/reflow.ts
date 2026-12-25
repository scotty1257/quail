/**
 * A new width for a terminal whose pages keep to their room (styles.ts). ghostty wraps the rows again by itself, in a
 * few milliseconds however many there are, and gets the text right. But in a line of several rows it often leaves the
 * cursor on another character, where what the program writes next then lands. So the cursor is sent back to its own.
 */

import { changedModes, endOf, isWaiting, moveTo, type StyledGrid, shellRows, styleSet, waitAfter } from './cells';
import type { History } from './history';

/** Gives the grid a new size. `unfinished` is the escape code that the output ends in the middle of, if it does. */
export function reflow(
  grid: StyledGrid,
  history: History,
  size: { cols: number; rows: number },
  unfinished: string,
): void {
  // A full-screen program's rows don't wrap, and one that has changed where text goes counts its rows another way.
  const lost = !grid.isAlternateScreen() && changedModes(grid).length === 0;
  const line = lost ? cursorsLine(grid, history) : undefined;
  grid.resize(size.cols, size.rows);
  if (!line) return;
  placeCursor(grid, line);
  // The codes that sent the cursor there have ended it.
  if (unfinished) grid.write(unfinished);
}

/** The line that the cursor is in: how wide its characters are, and how many of them come before the cursor. */
interface Line {
  widths: number[];
  before: number;
  /** The empty cells between the last character and the cursor. */
  gap: number;
}

function cursorsLine(grid: StyledGrid, history: History): Line {
  const row = shellRows(grid, history);
  const { x, y } = grid.getCursor();
  const cursors = grid.getScrollbackLength() + y;
  const line: Line = { widths: [], before: 0, gap: 0 };
  let first = cursors;
  while (first > 0 && row(first - 1).runsOn) first--;
  for (let y = first, runsOn = true; runsOn; y++) {
    const { cells, ...rest } = row(y);
    const end = rest.runsOn ? cells.length : endOf(cells);
    const widthsOf = (from: number, to: number) =>
      cells
        .slice(from, to)
        .map((cell) => cell.width)
        .filter((width) => width > 0);
    if (y === cursors) {
      const waits = isWaiting(grid);
      line.before = line.widths.length + widthsOf(0, waits ? end : Math.min(x, end)).length;
      line.gap = waits ? 0 : Math.max(0, x - end);
    }
    line.widths.push(...widthsOf(0, end));
    runsOn = rest.runsOn;
  }
  return line;
}

/** Where the text ends that has characters of these widths: a row of the line, and the first free column in it. */
function endAt(widths: number[], cols: number): { x: number; row: number } {
  let [x, row] = [0, 0];
  for (const width of widths) {
    if (x + width > cols) [x, row] = [0, row + 1];
    x += width;
  }
  return { x, row };
}

/** Sends the cursor to its character. The library has left it in the right line, whose end is sure to be on the screen. */
function placeCursor(grid: StyledGrid, { widths, before, gap }: Line): void {
  const { cols } = grid;
  let last = grid.getCursor().y;
  while (last + 1 < grid.rows && grid.isRowWrapped(last + 1)) last++;
  while (last > 0 && grid.isRowWrapped(last) && endOf(grid.getLine(last) ?? []) === 0) last--;
  const end = endAt(widths, cols);
  const at = endAt(widths.slice(0, before), cols);
  if (before < widths.length && at.x + widths[before] > cols) Object.assign(at, { x: 0, row: at.row + 1 });
  const y = Math.max(0, last - end.row + at.row);
  if (at.x < cols) moveTo(grid, { x: Math.min(at.x + gap, cols - 1), y });
  else {
    const row = { cells: grid.getLine(y) ?? [], cluster: (x: number) => grid.getGraphemeString(y, x) };
    waitAfter(grid, y, row, styleSet(grid, { x: cols - 1, y }));
  }
}
