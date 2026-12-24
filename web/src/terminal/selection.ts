/**
 * The terminal's selection. ghostty-web makes one of its own, but copies whatever a click, a drag or a double-click
 * selects, with no option to stop it, and a click to focus the terminal would replace the clipboard with a letter. So
 * a clear layer over the text takes the mouse, ghostty-web's selection never starts, and this one is drawn through
 * the renderer's own `setSelectionManager`. Nothing here touches the clipboard.
 */

/** A cell of the active buffer: `row` counts from the oldest line of the scrollback. */
export interface Cell {
  col: number;
  row: number;
}

/** The cells from `start` to `end` in reading order, both included. */
export interface Span {
  start: Cell;
  end: Cell;
}

/** What the selection reads and moves of the emulator: only emulator.ts imports ghostty-web, whose Terminal fits this. */
interface SelectableTerminal {
  readonly cols: number;
  readonly rows: number;
  readonly renderer?: {
    getMetrics(): { width: number; height: number };
    /** `never`, because the library's type is its own class; what the renderer calls on it is `drawn` below. */
    setSelectionManager(manager: never): void;
  };
  getScrollbackLength(): number;
  getViewportY(): number;
  scrollLines(lines: number): void;
  onResize(fn: (size: { cols: number }) => void): { dispose(): void };
}

/** While the pointer is held above or below the text, the view scrolls this many lines each SCROLL_EVERY_MS. */
const SCROLL_LINES = 3;
const SCROLL_EVERY_MS = 50;

/** Two cells as a span, whichever was reached first. */
export function inOrder(a: Cell, b: Cell): Span {
  const backwards = a.row > b.row || (a.row === b.row && a.col > b.col);
  return backwards ? { start: b, end: a } : { start: a, end: b };
}

/** The cell at a point of the grid, or the nearest one to a point outside it. `top` is the first row in view. */
export function cellAt(
  point: { x: number; y: number },
  grid: { cols: number; rows: number; cellWidth: number; cellHeight: number; top: number },
): Cell {
  const within = (n: number, count: number) => Math.max(0, Math.min(count - 1, Math.floor(n)));
  return {
    col: within(point.x / grid.cellWidth, grid.cols),
    row: grid.top + within(point.y / grid.cellHeight, grid.rows),
  };
}

/** The part of a span in view, in the renderer's terms (rows from the top of the view), or undefined for none of it. */
export function spanInView(
  span: Span,
  view: { top: number; rows: number; cols: number },
): { startCol: number; startRow: number; endCol: number; endRow: number } | undefined {
  const bottom = view.top + view.rows - 1;
  if (span.end.row < view.top || span.start.row > bottom) return undefined;
  const start = span.start.row < view.top ? { col: 0, row: view.top } : span.start;
  const end = span.end.row > bottom ? { col: view.cols - 1, row: bottom } : span.end;
  return { startCol: start.col, startRow: start.row - view.top, endCol: end.col, endRow: end.row - view.top };
}

/** Whether a cell is part of a word. The second half of a wide character is empty, and goes with the first. */
const inWord = (cell: string | undefined): boolean => cell === '' || /[\p{L}\p{M}\p{N}_-]/u.test(cell ?? ' ');

/** The columns of the word at `col` in a row of cells, or undefined when there is none there. */
export function wordAround(cells: string[], col: number): { from: number; to: number } | undefined {
  if (!inWord(cells[col])) return undefined;
  let from = col;
  while (from > 0 && inWord(cells[from - 1])) from--;
  let to = col;
  while (to < cells.length - 1 && inWord(cells[to + 1])) to++;
  return { from, to };
}

/** The owner's selection: what is selected now, and the way to drop it. */
export interface TerminalSelection {
  span(): Span | undefined;
  clear(): void;
  dispose(): void;
}

/**
 * Lets the mouse select in `parent`, once `term` is open in it: a drag selects, past the top or the bottom too, a
 * double-click takes the word, and a click there or elsewhere on the page drops the selection. `cellsOf` is the text
 * of a row, a string for each cell.
 */
export function addSelection(
  term: SelectableTerminal,
  parent: HTMLElement,
  cellsOf: (row: number) => string[],
): TerminalSelection {
  let span: Span | undefined;
  /** The rows in view whose highlight is out of date; the renderer redraws them and empties this. */
  const stale = new Set<number>();
  const top = () => term.getScrollbackLength() - Math.floor(term.getViewportY());
  const inView = () => span && spanInView(span, { top: top(), rows: term.rows, cols: term.cols });
  const markStale = () => {
    const shown = inView();
    if (shown) for (let row = shown.startRow; row <= shown.endRow; row++) stale.add(row);
  };
  const select = (next: Span | undefined) => {
    markStale();
    span = next;
  };
  const drawn = {
    hasSelection: () => span !== undefined,
    getSelectionCoords: () => inView() ?? null,
    getDirtySelectionRows: () => stale,
    clearDirtySelectionRows: () => stale.clear(),
  };
  term.renderer?.setSelectionManager(drawn as never);

  const layer = document.createElement('div');
  layer.setAttribute('aria-hidden', 'true');
  layer.contentEditable = 'false';
  Object.assign(layer.style, { position: 'absolute', inset: '0', userSelect: 'none' });
  parent.append(layer);

  const canvas = parent.querySelector('canvas');
  const pointOf = (e: MouseEvent) => {
    const grid = canvas?.getBoundingClientRect();
    return { x: e.clientX - (grid?.left ?? 0), y: e.clientY - (grid?.top ?? 0) };
  };
  const cellUnder = (point: { x: number; y: number }): Cell => {
    const cell = term.renderer?.getMetrics() ?? { width: 1, height: 1 };
    return cellAt(point, {
      cols: term.cols,
      rows: term.rows,
      cellWidth: cell.width,
      cellHeight: cell.height,
      top: top(),
    });
  };

  let anchor: Cell | undefined;
  let pointer = { x: 0, y: 0 };
  let scrolling: ReturnType<typeof setInterval> | undefined;
  const stopScrolling = () => {
    clearInterval(scrolling);
    scrolling = undefined;
  };
  const extend = () => {
    if (!anchor) return;
    const head = cellUnder(pointer);
    // A press that never left its cell is a click, which selects nothing.
    if (!span && head.col === anchor.col && head.row === anchor.row) return;
    select(inOrder(anchor, head));
  };
  const scrollOn = () => {
    const below = pointer.y >= (canvas?.clientHeight ?? 0);
    term.scrollLines(below ? SCROLL_LINES : -SCROLL_LINES);
    extend();
  };
  const onMove = (e: MouseEvent) => {
    pointer = pointOf(e);
    extend();
    const outside = pointer.y < 0 || pointer.y >= (canvas?.clientHeight ?? 0);
    if (outside) scrolling ??= setInterval(scrollOn, SCROLL_EVERY_MS);
    else stopScrolling();
  };
  /** True from a release outside the pane until the click it ends in, which is not a click elsewhere. */
  let draggedOut = false;
  const onUp = (e: MouseEvent) => {
    draggedOut = !parent.contains(e.target as Node);
    stopDragging();
  };
  const stopDragging = () => {
    anchor = undefined;
    stopScrolling();
    document.removeEventListener('mousemove', onMove);
    document.removeEventListener('mouseup', onUp);
  };

  layer.addEventListener('mousedown', (e) => {
    // The keyboard goes to the emulator's own element, and stays there: the press would move it to the page.
    e.preventDefault();
    parent.focus();
    if (e.button !== 0) return;
    select(undefined);
    anchor = cellUnder(pointOf(e));
    document.addEventListener('mousemove', onMove);
    document.addEventListener('mouseup', onUp);
  });
  layer.addEventListener('dblclick', (e) => {
    const { col, row } = cellUnder(pointOf(e));
    const word = wordAround(cellsOf(row), col);
    if (word) select({ start: { col: word.from, row }, end: { col: word.to, row } });
  });
  const onClick = (e: MouseEvent) => {
    if (!draggedOut && !parent.contains(e.target as Node)) select(undefined);
    draggedOut = false;
  };
  document.addEventListener('click', onClick);

  // A new width wraps the lines again, so the cells hold other text; a new height only shows more or fewer of them.
  let cols = term.cols;
  const resizes = term.onResize((size) => {
    if (size.cols !== cols) select(undefined);
    cols = size.cols;
  });

  return {
    span: () => span,
    clear: () => select(undefined),
    dispose() {
      stopDragging();
      document.removeEventListener('click', onClick);
      resizes.dispose();
      layer.remove();
    },
  };
}
