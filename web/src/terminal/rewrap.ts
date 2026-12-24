/**
 * A new width for a terminal whose pages may have outgrown their room (styles.ts). ghostty wraps the rows again in one
 * call, and moves pages to other blocks of memory as it does, with nobody there to zero them in between (memory.ts):
 * the text came out wrong, or the call never came back. So the rows are read and erased, the empty terminal takes the
 * new width, and the rows are written again, as if the program had printed them now.
 */

import { LINK_END, LINK_START } from './codes';
import { colorCode, colorSlots } from './colors';
import type { Grid, History } from './history';
import { cellText } from './lines';

/** What is read of a cell. */
interface StyledCell {
  codepoint: number;
  width: number;
  grapheme_len: number;
  fg_r: number;
  fg_g: number;
  fg_b: number;
  bg_r: number;
  bg_g: number;
  bg_b: number;
  flags: number;
  hyperlink_id: number;
}

/** What is used of ghostty's terminal, besides what the history follows. */
export interface StyledGrid extends Grid {
  getCursor(): { x: number; y: number };
  getMode(mode: number, ansi?: boolean): boolean;
  getLine(y: number): StyledCell[] | null;
  getScrollbackLine(y: number): StyledCell[] | null;
  getGraphemeString(y: number, x: number): string;
  getScrollbackGraphemeString(y: number, x: number): string;
}

/** The codes for the flags of a cell, by their bit. */
const FLAGS = [1, 3, 4, 9, 7, 8, 5, 2];
const PLAIN = '\x1b[0m';

/** The modes that would change where the text goes, and how each is while it is written. */
const MODES = [
  { mode: 4, ansi: true, wanted: false }, // Text pushes the rest of the row along.
  { mode: 69, ansi: false, wanted: false }, // Margins at the left and right.
  { mode: 7, ansi: false, wanted: true }, // Text goes on in the next row.
  { mode: 6, ansi: false, wanted: false }, // Rows count from the top of the part that scrolls.
];
const ORIGIN = MODES[3];
const switched = (modes: typeof MODES, on: (m: (typeof MODES)[number]) => boolean): string =>
  modes.map((m) => `\x1b[${m.ansi ? '' : '?'}${m.mode}${on(m) ? 'h' : 'l'}`).join('');

const NEW_ROW = '\r\n';
/** More than any page holds: ghostty gives each room for some 46,000. */
const CELLS_PER_PAGE = 60_000;
/** No style, no link, the plain characters. */
const NORMAL = `${PLAIN}${LINK_END}\x1b(B\x0f`;

/** One of the terminal's two screens, as text that can be written again. */
interface Screen {
  /** The rows above the screen. */
  above: string;
  /** The screen up to the cursor, and from there on, less the empty rows at the end. */
  before: string;
  after: string;
  /** Whether the line goes on at the cursor. */
  goesOn: boolean;
  /** Whether the text goes down to the last row. */
  full: boolean;
}

/** Gives the grid a new size. `unfinished` is the escape code that its output ends in the middle of, if it does. */
export function rewrap(
  grid: StyledGrid,
  history: History,
  size: { cols: number; rows: number },
  unfinished = '',
): void {
  const changed = MODES.filter((m) => grid.getMode(m.mode, m.ansi) !== m.wanted);
  // An escape code ends an unfinished one, and changing these modes sends the cursor to the first row.
  moveTo(grid, grid.getCursor(), `\x1b7${switched(changed, (m) => m.wanted)}`);
  let program: { screen: Screen; style: string } | undefined;
  if (grid.isAlternateScreen()) {
    // A full-screen program's own rows don't wrap, and it draws them again at the new size. The shell's are under
    // them, with the cursor where it was saved when the program started. `?47` changes the screen and nothing else.
    program = { screen: takeProgram(grid, size), style: clear(grid) };
    grid.write('\x1b[?47l');
    asSaved(grid);
  }
  const shell = { screen: takeShell(grid, history), style: clear(grid) };
  grid.resize(size.cols, size.rows);
  // A lower screen gives rows to what is above it, empty ones too.
  grid.write('\x1b[H\x1b[J\x1b[3J');
  put(grid, history, shell.screen, shell.style);
  if (program) {
    // The cursor comes along from the shell's screen.
    grid.write(`${NORMAL}\x1b[?47h\x1b[H`);
    put(grid, history, program.screen, program.style);
  }
  if (changed.length > 0)
    moveTo(
      grid,
      grid.getCursor(),
      switched(changed, (m) => !m.wanted),
    );
  if (unfinished) grid.write(unfinished);
}

/** Writes codes, then sends the cursor to a cell. */
function moveTo(grid: StyledGrid, cell: { x: number; y: number }, codes = ''): void {
  grid.write(`${codes}\x1b[${cell.y + 1};${cell.x + 1}H`);
}

/** The cursor, style and characters as they were last saved. That has a say in one of the modes too. */
function asSaved(grid: StyledGrid): void {
  grid.write('\x1b8');
  if (grid.getMode(ORIGIN.mode))
    moveTo(
      grid,
      grid.getCursor(),
      switched([ORIGIN], () => false),
    );
}

/** Reads the shell's screen, and all that is above it. */
function takeShell(grid: StyledGrid, history: History): Screen {
  const kept = grid.getScrollbackLength();
  return take({
    first: 0,
    screen: kept,
    end: kept + grid.rows,
    cursor: { x: grid.getCursor().x, y: kept + grid.getCursor().y },
    read(y) {
      const above = y < kept;
      const cells = (above ? grid.getScrollbackLine(y) : grid.getLine(y - kept)) ?? [];
      const known = above ? history.runsOn(y) : y - kept + 1 < grid.rows && grid.isRowWrapped(y - kept + 1);
      return {
        cells,
        cluster: (x) => (above ? grid.getScrollbackGraphemeString(y, x) : grid.getGraphemeString(y - kept, x)),
        // Where nobody knows, a full row is taken to run on, as `continues` in emulator.ts does.
        runsOn: known ?? isTaken(cells.at(-1)),
      };
    },
  });
}

/** Reads what a full-screen program has drawn, as much of it as there will be room for with the cursor in it. */
function takeProgram(grid: StyledGrid, size: { cols: number; rows: number }): Screen {
  const { x, y } = grid.getCursor();
  const first = Math.max(0, y - size.rows + 1);
  return take({
    first,
    screen: first,
    end: Math.min(grid.rows, first + size.rows),
    cursor: { x: Math.min(x, size.cols - 1), y },
    read: (row) => ({
      cells: (grid.getLine(row) ?? []).slice(0, size.cols),
      cluster: (col) => grid.getGraphemeString(row, col),
      runsOn: false,
    }),
  });
}

/** The rows from `first` to `end` as a screen: `screen` is the row at its top. */
function take(from: {
  first: number;
  screen: number;
  end: number;
  cursor: { x: number; y: number };
  read(y: number): { cells: StyledCell[]; cluster(x: number): string; runsOn: boolean };
}): Screen {
  const text = styledText();
  const whole = (y: number): string => {
    const { cells, cluster, runsOn } = from.read(y);
    return text.row(cells, cluster) + (runsOn ? '' : text.newRow());
  };
  const rows = (start: number, end: number) => Array.from({ length: end - start }, (_, i) => whole(start + i));

  const above = rows(from.first, from.screen).join('');
  const before = rows(from.screen, from.cursor.y).join('');
  const { cells, cluster, runsOn } = from.read(from.cursor.y);
  // On the last cell with a character in it, the cursor waits to go on in the next row, unless the line does already.
  const waits = from.cursor.x === cells.length - 1 && !runsOn && isTaken(cells.at(-1));
  const x = waits ? cells.length : from.cursor.x;
  const left = text.row(cells, cluster, 0, x);
  const right = text.row(cells, cluster, x) + (runsOn ? '' : text.newRow());
  const below = rows(from.cursor.y + 1, from.end);
  const rowsBelow = below.length;
  while (below.at(-1) === NEW_ROW) below.pop();
  const after = right + below.join('');
  return {
    above,
    before: before + left,
    after: after.endsWith(NEW_ROW) ? after.slice(0, -NEW_ROW.length) : after,
    goesOn: runsOn || endOf(cells) > x,
    full: below.length === rowsBelow,
  };
}

/** Empties the screen that shows and what is above it, and returns the codes for the style its cursor has. */
function clear(grid: StyledGrid): string {
  const empty = `${NORMAL}\x1b[r\x1b[H\x1b[J`;
  grid.write(`\x1b7${empty}\x1b[3J`);
  // Only a cell can say what the style is, so one is written with it.
  asSaved(grid);
  grid.write('\x1b[Hx');
  const cell = grid.getLine(0)?.[0];
  // The page that outgrew its room is still there, and the new size would move it. A new page has the usual size, so
  // the screen goes on to one, and the old ones are erased as rows above it.
  grid.write(`${NORMAL}${'\n'.repeat(Math.ceil(CELLS_PER_PAGE / grid.cols) + grid.rows)}`);
  grid.write(`${empty}\x1b[3J`);
  return cell ? styledText().styleOf(cell) : '';
}

/**
 * Writes a screen into the empty grid, with the cursor on the same character. One with empty rows below its text (it
 * was cleared, say) keeps the same text at its top; else the last row stays the last.
 */
function put(grid: StyledGrid, history: History, screen: Screen, style: string): void {
  /** The cursor's row, counted from one that stays the same when the screen moves up. */
  const row = () => history.added() + grid.getCursor().y;
  grid.write(screen.above);
  const top = row();
  grid.write(screen.before);
  const cursor = { x: grid.getCursor().x, row: row() };
  const cells = grid.getLine(grid.getCursor().y) ?? [];
  const waits = cursor.x === grid.cols - 1 && isTaken(cells[cursor.x]);
  grid.write(screen.after);
  const empty = grid.rows - 1 - (row() - top);
  if (screen.above && !screen.full && empty > 0) grid.write(`${NORMAL}${NEW_ROW.repeat(empty)}`);

  const y = Math.max(0, cursor.row - history.added());
  if (waits && !screen.goesOn) {
    // Only a character written on the last cell makes the cursor wait there.
    const last = cells.findLastIndex((cell) => cell.width > 0);
    const text = styledText().row(cells, (x) => grid.getGraphemeString(y, x), last);
    grid.write(`${NORMAL}\x1b[${y + 1};${last + 1}H${text}${NORMAL}${style}`);
  } else {
    asSaved(grid);
    moveTo(grid, waits ? { x: 0, y: Math.min(y + 1, grid.rows - 1) } : { x: cursor.x, y });
  }
  // The shell's cursor is read from here again when a full-screen program is on top.
  grid.write('\x1b7');
}

/** Whether a character is in a cell, or the empty half of a wide one. */
const isTaken = (cell: StyledCell | undefined): boolean =>
  cell !== undefined && (cell.codepoint !== 0 || cell.width === 0);

/** Where the text in a row ends: nothing was written after it. */
const endOf = (cells: StyledCell[]): number => cells.findLastIndex(isTaken) + 1;

const colorOf = (cell: StyledCell): number => (cell.fg_r << 16) | (cell.fg_g << 8) | cell.fg_b;
const backgroundOf = (cell: StyledCell): number => (cell.bg_r << 16) | (cell.bg_g << 8) | cell.bg_b;

/** Turns cells into text with the codes for their styles. It starts without a style and keeps the last one. */
function styledText() {
  const { fgColor, bgColor } = colorSlots();
  let flags = 0;
  let color = fgColor;
  let background = bgColor;
  let linked = false;
  let startsLine = true;

  /** The codes for a cell's style, or nothing when the one before it had the same. */
  const styleOf = (cell: StyledCell): string => {
    let codes = '';
    const [fg, bg] = [colorOf(cell), backgroundOf(cell)];
    if (cell.flags !== flags || fg !== color || bg !== background) {
      [flags, color, background] = [cell.flags, fg, bg];
      const set = FLAGS.filter((_, bit) => flags & (1 << bit));
      codes = `\x1b[${[0, ...set, colorCode(fg, 'color'), colorCode(bg, 'background')].join(';')}m`;
    }
    if (cell.hyperlink_id > 0 !== linked) {
      linked = !linked;
      codes += linked ? LINK_START : LINK_END;
    }
    return codes;
  };

  return {
    styleOf,
    /** The cells from one to before another, less what is empty at the end of the row. */
    row(cells: StyledCell[], cluster: (x: number) => string, from = 0, to = cells.length): string {
      const end = to === cells.length ? endOf(cells) : to;
      const last = cells.at(-1);
      let text = '';
      // A row coloured to its end was erased with that colour, and is again, before the text comes.
      if (startsLine && to === cells.length && end < to && last && backgroundOf(last) !== bgColor) {
        text += `${styleOf(last)}\x1b[K`;
      }
      for (let x = from; x < end; x++) {
        const cell = cells[x];
        if (cell.width > 0) text += styleOf(cell) + cellText(cell, () => cluster(x));
      }
      if (end > from) startsLine = false;
      return text;
    },
    /** A line break, without a style: the new row would take on its background. */
    newRow(): string {
      const plain = flags === 0 && color === fgColor && background === bgColor;
      const codes = `${plain ? '' : PLAIN}${linked ? LINK_END : ''}`;
      [flags, color, background, linked, startsLine] = [0, fgColor, bgColor, false, true];
      return codes + NEW_ROW;
    },
  };
}
