/**
 * What ghostty doesn't say about the rows that have scrolled off the screen: which of them ran on into the next, and
 * how many came and went. It tells a wrapped row only while the row is on the screen, and drops old rows a page (some
 * hundreds) at a time without a word, so a write that drops some and adds more looks like one that only added. So
 * output is written here in pieces that move the screen by a row at most, and each row is looked at just before it can
 * leave the screen. 64 KB of a log take 1.5 ms that way instead of 0.7, and as much of `yes` 12 ms instead of 2.
 */

/** What is read and wrapped of ghostty's terminal: only emulator.ts imports ghostty-web, whose grid fits this. */
export interface Grid {
  readonly cols: number;
  readonly rows: number;
  write(data: string | Uint8Array): void;
  resize(cols: number, rows: number): void;
  isAlternateScreen(): boolean;
  getScrollbackLength(): number;
  /** Whether a row of the screen continues the one above it. */
  isRowWrapped(row: number): boolean;
}

/** The rows above the screen, as far as they could be followed. */
export interface History {
  /**
   * Whether row `y` of the scrollback runs on into the next. Undefined where nobody can say: a new width has wrapped
   * the row again since, or several rows went up at once.
   */
  runsOn(y: number): boolean | undefined;
  /** How many rows have gone up into the scrollback so far. Like `dropped`, for telling what one write did. */
  added(): number;
  /** How many rows have gone for good so far, the oldest first. More than there were when nobody can say which. */
  dropped(): number;
}

/** A code that could do more than colour or link text or erase a line: scroll by many rows, say. A piece can cut one. */
const OTHER_CODE = /\x1b(?!\[[\d;]*(?:[mK]|$)|\]8;|\\|$)/;

/** Follows the rows of a new, empty terminal by standing in for its `write` and its `resize`. */
export function followRows(grid: Grid): History {
  /** For each row of the scrollback, whether it runs on. */
  let rows: (boolean | undefined)[] = [];
  let added = 0;
  let dropped = 0;
  const write = grid.write.bind(grid);
  const resize = grid.resize.bind(grid);

  /** Keeps the count of rows, but nothing about them. */
  const forget = () => {
    // The other screen has no scrollback, and doesn't say how long this one's is.
    const kept = grid.isAlternateScreen() ? rows.length : grid.getScrollbackLength();
    rows = new Array(kept).fill(undefined);
  };
  /** For when nobody can say where a row is now, those on the screen among them. */
  const lose = () => {
    dropped += rows.length + grid.rows;
    forget();
  };

  const writePiece = (piece: string) => {
    const wasAlternate = grid.isAlternateScreen();
    const runsOn = grid.rows > 1 ? grid.isRowWrapped(1) : undefined;
    write(piece);
    if (grid.isAlternateScreen()) return;
    const kept = grid.getScrollbackLength();
    if (kept === rows.length) return;
    if (kept > rows.length && !wasAlternate) {
      added += kept - rows.length;
      rows.push(runsOn);
      // Only a code that scrolls by many rows gets here.
      while (rows.length < kept) rows.push(undefined);
      return;
    }
    // Fewer rows than before: the scrollback was cleared, or one row came and the oldest page went.
    if (wasAlternate || kept === 0 || OTHER_CODE.test(piece)) return lose();
    added += 1;
    dropped += rows.length + 1 - kept;
    rows = [...rows, runsOn].slice(-kept);
  };

  grid.write = (data) => {
    if (typeof data === 'string') {
      for (const piece of piecesOf(data, grid.cols)) writePiece(piece);
      return;
    }
    write(data);
    lose();
  };

  grid.resize = (cols, height) => {
    const sameWidth = cols === grid.cols;
    const higher = height >= grid.rows;
    const onScreen = Array.from({ length: grid.rows - 1 }, (_, y) => grid.isRowWrapped(y + 1));
    resize(cols, height);
    if (!sameWidth || grid.isAlternateScreen()) return forget();
    const kept = grid.getScrollbackLength();
    if (!higher && kept < rows.length) return lose();
    // A lower screen gives its top rows to the scrollback, a higher one takes the newest back.
    rows = [...rows, ...onScreen].slice(0, kept);
  };

  return { runsOn: (y) => rows[y], added: () => added, dropped: () => dropped };
}

const isLowSurrogate = (code: number): boolean => code >= 0xdc00 && code <= 0xdfff;

/**
 * Output in pieces that move the screen up by one row at most: up to `cols` characters, with their line feed where
 * they are sure to fit in one row. A piece never ends within a character.
 */
export function* piecesOf(data: string, cols: number): Generator<string> {
  let from = 0;
  let cells = 0;
  /** Whether the piece starts at the left edge and holds no code, or tab, that could move the cursor further. */
  let fits = false;
  for (let i = 0; i < data.length; i++) {
    const code = data.charCodeAt(i);
    // The vertical tab and the form feed move down a row too.
    const lineFeed = code >= 0x0a && code <= 0x0c;
    // Every wide character is among these, and a narrow one counted as two only makes a piece shorter.
    const width = code < 0x1100 ? 1 : 2;
    const full = cells + width > cols && !isLowSurrogate(code);
    if (cells > 0 && (lineFeed ? !fits : full)) {
      yield data.slice(from, i);
      from = i;
      cells = 0;
      fits = false;
    }
    if (lineFeed) {
      yield data.slice(from, i + 1);
      from = i + 1;
      cells = 0;
      fits = data[i - 1] === '\r';
    } else {
      cells += width;
      if (code < 0x20 && code !== 0x0d) fits = false;
    }
  }
  if (from < data.length) yield data.slice(from);
}
