/**
 * The rows of ghostty's terminal, read as cells and written as text: what a new width needs, whether the library wraps
 * the rows again itself (reflow.ts) or they are written again (rewrap.ts).
 */

import { LINK_END, LINK_START } from './codes';
import { colorCode, colorSlots } from './colors';
import type { Grid, History } from './history';
import { cellText } from './lines';

/** What is read of a cell. */
export interface StyledCell {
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

/** The modes that would change where the text goes, and how each is while it is written. */
const MODES = [
  { mode: 4, ansi: true, wanted: false }, // Text pushes the rest of the row along.
  { mode: 69, ansi: false, wanted: false }, // Margins at the left and right.
  { mode: 7, ansi: false, wanted: true }, // Text goes on in the next row.
  { mode: 6, ansi: false, wanted: false }, // Rows count from the top of the part that scrolls.
];
/** The one that changes with the saved cursor. */
export const ORIGIN = MODES[3];

/** Those that a program has set another way. */
export const changedModes = (grid: StyledGrid): typeof MODES =>
  MODES.filter((m) => grid.getMode(m.mode, m.ansi) !== m.wanted);

/** The codes that turn modes on or off. */
export const switched = (modes: typeof MODES, on: (m: (typeof MODES)[number]) => boolean): string =>
  modes.map((m) => `\x1b[${m.ansi ? '' : '?'}${m.mode}${on(m) ? 'h' : 'l'}`).join('');

/** A row that was read: its cells, the characters of several code points by their cell, and whether it goes on. */
export interface Row {
  cells: StyledCell[];
  cluster(x: number): string;
  runsOn: boolean;
}

/** The way to read the shell's rows by their number, the oldest above the screen first. */
export function shellRows(grid: StyledGrid, history: History): (y: number) => Row {
  const kept = grid.getScrollbackLength();
  return (y) => {
    const above = y < kept;
    const cells = (above ? grid.getScrollbackLine(y) : grid.getLine(y - kept)) ?? [];
    const known = above ? history.runsOn(y) : y - kept + 1 < grid.rows && grid.isRowWrapped(y - kept + 1);
    return {
      cells,
      cluster: (x) => (above ? grid.getScrollbackGraphemeString(y, x) : grid.getGraphemeString(y - kept, x)),
      // Where nobody knows, a full row is taken to run on, as `continues` in emulator.ts does.
      runsOn: known ?? isTaken(cells.at(-1)),
    };
  };
}

export const NEW_ROW = '\r\n';

/** The codes for the flags of a cell, by their bit. */
const FLAGS = [1, 3, 4, 9, 7, 8, 5, 2];
export const PLAIN = '\x1b[0m';

/** Whether a character is in a cell, or the empty half of a wide one. */
export const isTaken = (cell: StyledCell | undefined): boolean =>
  cell !== undefined && (cell.codepoint !== 0 || cell.width === 0);

/** Where the text in a row ends: nothing was written after it. */
export const endOf = (cells: StyledCell[]): number => cells.findLastIndex(isTaken) + 1;

/** Writes codes, then sends the cursor to a cell. */
export function moveTo(grid: StyledGrid, cell: { x: number; y: number }, codes = ''): void {
  grid.write(`${codes}\x1b[${cell.y + 1};${cell.x + 1}H`);
}

/** The codes for the style that is set. Only a cell can say what it is, so one is overwritten with it. */
export function styleSet(grid: StyledGrid, cell: { x: number; y: number }): string {
  moveTo(grid, cell);
  grid.write('x');
  const styled = grid.getLine(cell.y)?.[cell.x];
  return styled ? styledText().styleOf(styled) : '';
}

/**
 * Leaves the cursor waiting on the last cell of row `y`, full of `cells`, to go on in the next row with what comes:
 * only a character written there makes it wait. `style` has the codes for the style to go on in.
 */
export function waitAfter(grid: StyledGrid, y: number, { cells, cluster }: Omit<Row, 'runsOn'>, style: string): void {
  const x = cells.findLastIndex((cell) => cell.width > 0);
  const code = styledText().styleOf(cells[x]);
  // Each code point is written as it is, though the program may have set the characters for drawing lines.
  const text = [...cellText(cells[x], () => cluster(x))].map((point) => `\x1bN${point}`).join('');
  moveTo(grid, { x, y });
  grid.write(`${PLAIN}${LINK_END}${code}${text}${PLAIN}${LINK_END}${style}`);
}

const colorOf = (cell: StyledCell): number => (cell.fg_r << 16) | (cell.fg_g << 8) | cell.fg_b;
const backgroundOf = (cell: StyledCell): number => (cell.bg_r << 16) | (cell.bg_g << 8) | cell.bg_b;

/** Turns cells into text with the codes for their styles. It starts without a style and keeps the last one. */
export function styledText() {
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
