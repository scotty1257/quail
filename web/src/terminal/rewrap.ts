/**
 * A terminal's rows and settings, taken out of one instance of the library and put into another: for a new width, and
 * to be rid of memory the library has lost. Both concern terminals whose pages may have outgrown their room (styles.ts).
 * ghostty wraps the rows again in one call, and moves such pages to other blocks of memory as it does, with nobody
 * there to zero them in between (memory.ts): the text came out wrong, or the call never came back. And when such a page
 * goes, being the oldest, most of its block is never used again: 66 MB for 40,000 lines. A new width then dropped rows
 * too, since the lost blocks count as scrollback. So the rows are written again, as if the program had printed them now.
 */

import {
  changedModes,
  endOf,
  isWaiting,
  type Mode,
  moveTo,
  NEW_ROW,
  ORIGIN,
  PLAIN,
  type Row,
  type StyledGrid,
  shellRows,
  styledText,
  switched,
  waitAfter,
} from './cells';
import { LINK_END } from './codes';
import type { History } from './history';

/** The modes a new terminal has to be told of, besides those for text: all that ghostty can tell, less the screens. */
const MODES: Mode[] = [
  ...[2, 12, 20].map((mode) => ({ mode, ansi: true })),
  ...[1, 4, 5, 8, 9, 12, 25, 45, 66, 1000, 1002, 1003, 1004, 1005, 1006, 1007, 1015, 1016].map(decMode),
  ...[1035, 1036, 1039, 1045, 2004, 2026, 2027, 2031, 2048].map(decMode),
];
function decMode(mode: number): Mode {
  return { mode, ansi: false };
}

/** More than any page holds: ghostty gives each room for some 46,000. */
const CELLS_PER_PAGE = 60_000;
/** No style, no link, the plain characters. */
const NORMAL = `${PLAIN}${LINK_END}\x1b(B\x0f`;

interface Size {
  cols: number;
  rows: number;
}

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
  /** The codes for the style and the characters that come at the cursor. */
  pen: string;
}

interface Cursor {
  x: number;
  y: number;
  /** Whether it waits on the last cell to go on in the next row. */
  waits: boolean;
}

const cursorOf = (grid: StyledGrid): Cursor => ({ ...grid.getCursor(), waits: isWaiting(grid) });

/** What only a terminal of the same size keeps: at a new one ghostty lets it all scroll and has the usual tab stops. */
interface Layout {
  /** The cursor's column. */
  x: number;
  /** The first and the last row of the part that scrolls. */
  scrolls: { top: number; bottom: number };
  /** The codes for the tab stops, if a program has set its own. */
  tabs: string;
  /** The cursor that a program has saved to come back to. */
  saved: { x: number; y: number; pen: string };
}

/** All that was taken out of a terminal. */
export interface Taken {
  shell: Screen;
  /** What a full-screen program has drawn over the shell's screen. */
  program?: Screen;
  /** How many rows were above the shell's screen. */
  kept: number;
  /** The modes that are on, and those for text that are as the program set them. */
  modes: Mode[];
  textModes: ReturnType<typeof changedModes>;
  layout?: Layout;
  /** The escape code that the output ends in the middle of, if it does. */
  unfinished: string;
}

/** Takes everything out of a terminal, for one of `size`. What is left in it is no use until it is emptied. */
export function take(grid: StyledGrid, history: History, size: Size, unfinished: string): Taken {
  const modes = MODES.filter((m) => grid.getMode(m.mode, m.ansi));
  const textModes = changedModes(grid);
  let cursor = cursorOf(grid);
  // An escape code ends an unfinished one, and changing these modes sends the cursor to the first row.
  moveTo(
    grid,
    cursor,
    switched(textModes, (m) => m.wanted),
  );
  const sameSize = size.cols === grid.cols && size.rows === grid.rows;
  let program: Screen | undefined;
  let layout: Layout | undefined;
  const takeLayout = () => {
    toSaved(grid);
    layout = {
      x: cursor.x,
      saved: { ...grid.getCursor(), pen: penOf(grid) },
      scrolls: scrollsOf(grid),
      tabs: tabsOf(grid),
    };
  };
  if (grid.isAlternateScreen()) {
    // A full-screen program's own rows don't wrap, and it draws them again at a new size. The shell's are under them,
    // with the cursor where it was saved when the program started. `?47` changes the screen and nothing else.
    program = { ...takeProgram(grid, cursor, size), pen: penOf(grid) };
    if (sameSize) takeLayout();
    grid.write('\x1b[?47l');
    toSaved(grid);
    cursor = cursorOf(grid);
  }
  const kept = grid.getScrollbackLength();
  const shell = { ...takeShell(grid, cursor, history, size), pen: penOf(grid) };
  if (sameSize && !program) takeLayout();
  return { shell, program, kept, modes, textModes, layout, unfinished };
}

/** Writes what was taken into an empty terminal. */
export function put(grid: StyledGrid, history: History, taken: Taken): void {
  const { shell, program, modes, textModes, layout } = taken;
  const others = MODES.filter((m) => grid.getMode(m.mode, m.ansi) !== modes.includes(m));
  grid.write(`${switched(others, (m) => modes.includes(m))}${layout?.tabs ?? ''}\x1b[H`);
  putScreen(grid, history, shell, program ? undefined : layout);
  if (program) {
    // The cursor comes along from the shell's screen.
    grid.write(`${NORMAL}\x1b[?47h\x1b[H`);
    putScreen(grid, history, program, layout);
  }
  const { x, y } = grid.getCursor();
  grid.write(switched(textModes, (m) => !m.wanted));
  // This one sends the cursor to the first row it can be in, and rows count from there.
  if (textModes.includes(ORIGIN)) moveTo(grid, { x, y: Math.max(0, y - (layout?.scrolls.top ?? 0)) });
  if (taken.unfinished) grid.write(taken.unfinished);
}

/** Empties a terminal that was taken and gives it a size, for when there is no memory for another one. */
export function empty(grid: StyledGrid, size: Size): void {
  const erased = `${NORMAL}\x1b[r\x1b[H\x1b[J\x1b[3J`;
  // The page that outgrew its room is still there, and the new size would move it. A new page has the usual size, so
  // the screen goes on to one, and the old ones are erased as rows above it.
  const scrolled = '\n'.repeat(Math.ceil(CELLS_PER_PAGE / grid.cols) + grid.rows);
  for (const screen of ['\x1b[?47h', '\x1b[?47l']) grid.write(`${screen}${erased}${scrolled}${erased}`);
  grid.resize(size.cols, size.rows);
  // A lower screen gives rows to what is above it, empty ones too.
  grid.write(erased);
}

/** Sends the cursor to where it was last saved, with its style and characters. One of the modes is saved with it. */
function toSaved(grid: StyledGrid): void {
  grid.write('\x1b8');
  if (grid.getMode(ORIGIN.mode))
    moveTo(
      grid,
      grid.getCursor(),
      switched([ORIGIN], () => false),
    );
}

/**
 * The codes for the style and the characters that are set. Only a cell can say what they are, so the screen's first is
 * overwritten: `x` is a line where the characters for drawing lines are set, in either of the two sets or both.
 */
function penOf(grid: StyledGrid): string {
  const written = (choice: string) => {
    moveTo(grid, { x: 0, y: 0 });
    grid.write(`${choice}x`);
    return grid.getLine(0)?.[0];
  };
  const now = written('');
  const drawsLines = [now, written('\x0f'), written('\x0e')].map((cell) => cell?.codepoint !== 'x'.charCodeAt(0));
  const [first, second] = drawsLines.slice(1).map((lines) => (lines ? '0' : 'B'));
  const chosen = drawsLines[0] === drawsLines[1] ? '\x0f' : '\x0e';
  return `${NORMAL}${now ? styledText().styleOf(now) : ''}\x1b(${first}\x1b)${second}${chosen}`;
}

/** The part of the screen that scrolls: in one of the modes the cursor can't leave it. */
function scrollsOf(grid: StyledGrid): Layout['scrolls'] {
  const cursorAt = (code: string) => {
    grid.write(code);
    return grid.getCursor().y;
  };
  const scrolls = { top: cursorAt('\x1b[?6h\x1b[H'), bottom: cursorAt(`\x1b[${grid.rows}H`) };
  grid.write('\x1b[?6l');
  return scrolls;
}

/** The codes for the tab stops, or nothing when they are the usual ones. */
function tabsOf(grid: StyledGrid): string {
  const stops: number[] = [];
  grid.write('\x1b[H\t');
  for (let { x } = grid.getCursor(); x < grid.cols - 1; { x } = grid.getCursor()) {
    stops.push(x);
    grid.write('\t');
  }
  const usual = Array.from({ length: Math.ceil(grid.cols / 8) }, (_, i) => (i + 1) * 8).filter(
    (x) => x < grid.cols - 1,
  );
  if (stops.join() === usual.join()) return '';
  return `\x1b[3g${stops.map((x) => `\x1b[${x + 1}G\x1bH`).join('')}`;
}

type Rows = Omit<Screen, 'pen'>;

/** Reads the shell's screen, and all that is above it. */
function takeShell(grid: StyledGrid, cursor: Cursor, history: History, size: Size): Rows {
  const kept = grid.getScrollbackLength();
  return takeRows({
    sameWidth: size.cols === grid.cols,
    first: 0,
    screen: kept,
    end: kept + grid.rows,
    cursor: { ...cursor, y: kept + cursor.y },
    read: shellRows(grid, history),
  });
}

/** Reads what a full-screen program has drawn, as much of it as there will be room for with the cursor in it. */
function takeProgram(grid: StyledGrid, { x, y, waits }: Cursor, size: Size): Rows {
  const first = Math.max(0, y - size.rows + 1);
  const sameSize = size.cols === grid.cols && size.rows === grid.rows;
  return takeRows({
    sameWidth: size.cols === grid.cols,
    first,
    screen: first,
    end: Math.min(grid.rows, first + size.rows),
    cursor: { x: Math.min(x, size.cols - 1), y, waits: waits && x < size.cols },
    read: (row) => ({
      cells: (grid.getLine(row) ?? []).slice(0, size.cols),
      cluster: (col) => grid.getGraphemeString(row, col),
      runsOn: sameSize && row + 1 < grid.rows && grid.isRowWrapped(row + 1),
    }),
  });
}

/** The rows from `first` to `end` as a screen: `screen` is the row at its top. */
function takeRows(from: {
  sameWidth: boolean;
  first: number;
  screen: number;
  end: number;
  cursor: Cursor;
  read(y: number): Row;
}): Rows {
  const text = styledText(from.sameWidth);
  const whole = (y: number): string => {
    const row = from.read(y);
    return text.row(row) + (row.runsOn ? '' : text.newRow());
  };
  const rows = (start: number, end: number) => Array.from({ length: end - start }, (_, i) => whole(start + i));

  const above = rows(from.first, from.screen).join('');
  const before = rows(from.screen, from.cursor.y).join('');
  const own = from.read(from.cursor.y);
  const { cells, runsOn } = own;
  const x = from.cursor.waits ? cells.length : from.cursor.x;
  const left = text.row(own, 0, x);
  const right = text.row(own, x) + (runsOn ? '' : text.newRow());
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

/**
 * Writes a screen into the empty one, with the cursor on the same character. One with empty rows below its text (it
 * was cleared, say) keeps the same text at its top; else the last row stays the last.
 */
function putScreen(grid: StyledGrid, history: History, screen: Screen, layout?: Layout): void {
  /** The cursor's row, counted from one that stays the same when the screen moves up. */
  const row = () => history.added() + grid.getCursor().y;
  grid.write(screen.above);
  // A screen can start in the middle of a line. The cursor is then still at the end of the row above, which is full or
  // has a last cell that was too narrow for a wide character.
  const top = row() + (grid.getCursor().x === grid.cols - 1 ? 1 : 0);
  grid.write(screen.before);
  const cursor = { x: grid.getCursor().x, row: row() };
  const cells = grid.getLine(grid.getCursor().y) ?? [];
  const waits = cursor.x === grid.cols - 1 && endOf(cells) === cells.length;
  grid.write(screen.after);
  const empty = grid.rows - 1 - (row() - top);
  if (screen.above && !screen.full && empty > 0) grid.write(`${NORMAL}${NEW_ROW.repeat(empty)}`);

  const y = Math.max(0, cursor.row - history.added());
  if (layout) {
    const { scrolls, saved } = layout;
    if (scrolls.bottom - scrolls.top < grid.rows - 1) grid.write(`\x1b[${scrolls.top + 1};${scrolls.bottom + 1}r`);
    moveTo(grid, saved);
    grid.write(`${saved.pen}\x1b7`);
  }
  // At a new width the next character of the line is where it goes on, and at the same one the cursor stays.
  if (waits && (layout || !screen.goesOn))
    waitAfter(grid, y, { cells, cluster: (x) => grid.getGraphemeString(y, x) }, screen.pen);
  else {
    moveTo(grid, waits ? { x: 0, y: Math.min(y + 1, grid.rows - 1) } : { x: layout?.x ?? cursor.x, y });
    grid.write(screen.pen);
  }
  // The shell's cursor is read from here again when a full-screen program is on top.
  if (!layout) grid.write('\x1b7');
}
