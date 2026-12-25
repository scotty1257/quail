/**
 * A shell that draws the line being typed again after a new width. Told of one, zsh and bash go up to where the line
 * started, by as many rows as it had at the old width, and write the prompt and the command from there. The rows have
 * been wrapped again by then: wider, the shell went too far up and ate the output there, and narrower, not far enough,
 * which left a copy of the command behind. So its moves are taken in the rows it knows, and made to where these are.
 */

import type { Grid } from './history';

/** A row of the screen: the line it is in, counted from the cursor's, and its place among that line's rows. */
interface Place {
  line: number;
  row: number;
}

/** Where a row of the program's is on the screen now: its first character, and the end of the line it is in. */
interface Rows {
  first: number;
  last: number;
}

export interface Redraw {
  /** Does `change`, which gives the grid a new size: the program goes on in the rows of before. */
  resized(change: () => void): void;
  /** The output with its moves by rows changed, until the program writes something: from there on it knows the rows. */
  follow(output: string): string;
}

/** What a program may send before it writes: moves by rows, and codes that leave the cursor in its row. */
const STEP = new RegExp(
  [
    /(?<lineFeed>\n)|\x1b\[(?<by>\d*)(?:(?<up>A)|(?<down>B))/,
    /(?<toLeft>\r|\x1b\[1?G)|[\b\x0e\x0f]/,
    /\x1b\[[\d;:]*[CDJKm]/,
    // Bracketed pastes, the arrows' codes, the cursor's look, a frame drawn at once.
    /\x1b\[\?(?:1|12|25|2004|2026)[hl]/,
    // The cursor's shape, and how keys are sent (kitty's way).
    /\x1b\[\d* q|\x1b\[[<>=][\d;]*u/,
    /\x1b[=>]/,
    // A title, or a mark for the prompt.
    /\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/,
  ]
    .map((step) => step.source)
    .join('|'),
  'y',
);

type RowsGrid = Grid & { getCursor(): { y: number } };

/** Follows the output of one terminal. Codes have to come whole (codes.ts). */
export function followRedraw(grid: RowsGrid): Redraw {
  /** The rows the program knows, from the top of the screen, and the cursor's, while it hasn't written since. */
  let known: { places: Place[]; cols: number; cursor: number } | undefined;
  /** Where each of them is now, if it is on the screen. */
  let now: (Rows | undefined)[] = [];
  /** The cursor's row as the program counts, and on the screen. */
  let counted = 0;
  let row = 0;

  /** Sends the cursor to the row the program means, or undefined when that isn't one it knows. */
  const move = (by: number, down = '\x1b[B'): string | undefined => {
    const to = now[counted + by]?.first;
    if (to === undefined) return undefined;
    const code = to < row ? `\x1b[${row - to}A` : down.repeat(to - row);
    counted += by;
    row = to;
    return code;
  };

  return {
    resized(change) {
      if (known?.cursor !== counted) known = undefined;
      const before = known ?? { places: placesOn(grid), cols: grid.cols, cursor: grid.getCursor().y };
      change();
      known = grid.isAlternateScreen() ? undefined : before;
      counted = before.cursor;
      row = grid.getCursor().y;
      now = rowsNow(before, grid);
    },
    follow(output) {
      let followed = '';
      let start = 0;
      while (known && start < output.length) {
        STEP.lastIndex = start;
        const step = STEP.exec(output);
        const { lineFeed, down, up, by, toLeft } = step?.groups ?? {};
        const rows = Math.max(1, Number(by ?? 0));
        let code = step?.[0];
        if (up) code = move(-rows);
        if (down) code = move(rows);
        // At the last row of the screen this one scrolls.
        if (lineFeed) code = move(1, '\n');
        // The left edge of a row that is two rows now is that of the first.
        if (toLeft) code = `${move(0) ?? ''}\r`;
        if (step && code !== undefined) {
          followed += code;
          start = STEP.lastIndex;
        } else {
          known = undefined;
          // The program knows no row below this one, so the line feed has to come after all that its line takes now.
          if (lineFeed) followed += '\x1b[B'.repeat((now[counted]?.last ?? row) - row);
        }
      }
      return followed + output.slice(start);
    },
  };
}

/** The place of each row on the screen. A line that starts above the screen counts from the top of it. */
function placesOn(grid: RowsGrid): Place[] {
  const places: Place[] = [{ line: 0, row: 0 }];
  for (let y = 1; y < grid.rows; y++) {
    const { line, row } = places[y - 1];
    places.push(grid.isRowWrapped(y) ? { line, row: row + 1 } : { line: line + 1, row: 0 });
  }
  const cursors = places[grid.getCursor().y]?.line ?? 0;
  return places.map(({ line, row }) => ({ line: line - cursors, row }));
}

function rowsNow(before: { places: Place[]; cols: number }, grid: RowsGrid): (Rows | undefined)[] {
  const lines = placesOn(grid).map(({ line }) => line);
  return before.places.map(({ line, row }) => {
    const start = lines.indexOf(line);
    // A line above the cursor's that isn't there went off the top.
    if (start < 0) return line < 0 ? { first: 0, last: 0 } : undefined;
    const last = lines.lastIndexOf(line);
    return { first: Math.min(start + Math.floor((row * before.cols) / grid.cols), last), last };
  });
}
