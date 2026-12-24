/// <reference path="../env.d.ts" />
/**
 * The terminal emulator behind one adapter: the only module that imports ghostty-web (Coder's WASM build of
 * libghostty-vt, pre-1.0 and pinned), so xterm.js could take its place by changing this file alone. It is an esbuild
 * entry of its own (/terminal.js, scripts/web-build.mjs) that the pane loads by path: app.js carries none of it.
 *
 * ghostty-web's own loader fetches its WASM from a data: URL, which the page's `connect-src 'self'` refuses, and
 * then from paths the quail:// scheme isn't registered to fetch. So the WASM is bundled here as bytes (esbuild's
 * binary loader) and instantiated directly, which needs only `script-src 'wasm-unsafe-eval'`.
 */

import { isImeKeyEvent } from '@astryxdesign/core/utils';
import { FitAddon, Ghostty, type GhosttyTerminal, Terminal } from 'ghostty-web';
import wasm from 'ghostty-web/ghostty-vt.wasm';
import type { StyledGrid } from './cells';
import { type Clusters, clusterTable, type LaidOut } from './clusters';
import { wholeCodes } from './codes';
import { colorSlots, themed } from './colors';
import { frozenPicture } from './frozen';
import { followRows, type History } from './history';
import { arrowKeys, encodeKey, pastedText, wheelRows } from './input';
import { cellText, clearSequence, joinRows, type Row, selectedText } from './lines';
import { addLinks } from './links';
import { type Allocator, zeroAsWritten } from './memory';
import { followRedraw } from './redraw';
import { reflow } from './reflow';
import { rewrap } from './rewrap';
import { addScrollbar, withoutOwnScrollbar } from './scrollbar';
import { addSelection } from './selection';
import { outgrowth } from './styles';
import type { TerminalColors } from './theme';

/** What the pane needs from an emulator. */
export interface Emulator {
  /** Shell output, as the pty wrote it. */
  write(data: string): void;
  /** Calls `fn` with what the owner types or pastes, encoded for the shell; returns the way to stop. */
  onData(fn: (data: string) => void): () => void;
  /** Sizes the grid to its element and returns the size, in cells. After a failure it brings the newest rows into view. */
  fit(): { cols: number; rows: number };
  hasSelection(): boolean;
  getSelection(): string;
  /**
   * The screen, top to bottom, and the scrollback above it, oldest first, as plain text with trailing spaces gone.
   * A line the program wrapped at the pane's width is one entry, not several. `above` is how many lines of the
   * scrollback to read, the newest: all of them can take half a second.
   */
  text(above?: number): { screen: string[]; scrollback: string[] };
  /** Clears the scrollback and the screen above the line being typed, which moves to the top (⌘K). */
  clear(): void;
  focus(): void;
  setColors(colors: TerminalColors): void;
  /** Asks `fn` whose each keydown is, before the emulator sees it; only the shell's reach the shell. */
  onKey(fn: (e: KeyboardEvent) => KeyOwner): void;
  dispose(): void;
}

/** Whose a key is: the pane took it, the app's menu should have it, or it is typed into the shell. */
export type KeyOwner = 'pane' | 'app' | 'shell';

export interface EmulatorOptions {
  colors: TerminalColors;
  fontFamily: string;
  fontSize: number;
  /** Lines to keep above the screen, at least: the oldest go some hundreds at a time. */
  scrollback?: number;
  /** Called once when the library fails: the emulator then shows what it last drew, and does nothing any more. */
  onFail(e: unknown): void;
}

/**
 * What a line of scrollback takes of ghostty, which counts its limit in bytes: about 13 for each column, used or not,
 * so this is a line in a pane 300 columns wide. In one 80 wide the same room holds four times as many.
 */
const BYTES_PER_LINE = 4000;

/** Does `load` once in the page and keeps what it gives, but not its failure: Restart tries again. */
function once<T>(load: () => Promise<T>): () => Promise<T> {
  let loaded: Promise<T> | undefined;
  return () => {
    loaded ??= load().catch((e: unknown) => {
      loaded = undefined;
      throw e;
    });
    return loaded;
  };
}

const compiled = once(() => WebAssembly.compile(wasm as Uint8Array<ArrayBuffer>));

/** An instance of the library's WASM, and what is used of its exports directly. */
interface Library {
  ghostty: Ghostty;
  wasm: Allocator;
}

/**
 * The WASM, compiled once per page, in an instance for one terminal. In a shared one the library gives a new terminal
 * the memory of a closed one as it was: it showed the closed one's text, and failed for good on an emoji.
 */
async function loadGhostty(): Promise<Library> {
  // The library's debug log, which a release build doesn't write; nothing reads it here.
  const instance = await WebAssembly.instantiate(await compiled(), { env: { log: () => {} } });
  return { ghostty: new Ghostty(instance), wasm: instance.exports as unknown as Allocator };
}

/** The stand-ins for characters of several code points, the same for every terminal in the page (clusters.ts). */
const loadClusters = once(async () => clusterTable(layOut((await loadGhostty()).ghostty)));

/** What ghostty makes of a few characters at the start of a row, tried in a small terminal that nobody sees. */
function layOut(ghostty: Ghostty): (text: string) => LaidOut[] | undefined {
  const cols = 200;
  const grid = ghostty.createTerminal(cols, 2);
  return (text) => {
    // At two columns for each code point it is sure to fit.
    if (text.length * 2 >= cols) return undefined;
    grid.write(`\x1b[2J\x1b[H${text}`);
    const cells = grid.getLine(0)?.slice(0, grid.getCursor().x) ?? [];
    const whole = cells.map((cell, x) => ({
      text: cellText(cell, () => grid.getGraphemeString(0, x)),
      width: cell.width,
    }));
    return whole.filter((cell) => cell.width > 0);
  };
}

/**
 * The WASM, making a terminal whose cells come in the colours `setColors` was last given (colors.ts) and which is kept
 * from the library's faults (`guarded`). The library can do neither, but lets a page hand it the `Ghostty` that makes
 * its terminal, which it does as it opens.
 */
function ownGrid(
  library: Library,
  clusters: Clusters,
  colors: TerminalColors,
): { ghostty: Ghostty; setColors(colors: TerminalColors): void; history(): History } {
  let recolor = themed(colors);
  let history: History | undefined;
  const ghostty: Ghostty = Object.create(library.ghostty);
  ghostty.createTerminal = (cols, rows, config) => {
    const grid = library.ghostty.createTerminal(cols, rows, { ...config, ...colorSlots() });
    history = guarded(grid, library.wasm, clusters);
    const getLine = grid.getLine.bind(grid);
    const getScrollbackLine = grid.getScrollbackLine.bind(grid);
    // Both answer cells of their own each time, so changing them changes nothing the grid keeps.
    grid.getLine = (y) => getLine(y)?.map(recolor) ?? null;
    grid.getScrollbackLine = (y) => getScrollbackLine(y)?.map(recolor) ?? null;
    return grid;
  };
  return {
    ghostty,
    history() {
      if (!history) throw new Error('The terminal is not open yet.');
      return history;
    },
    setColors(next) {
      recolor = themed(next);
    },
  };
}

/**
 * Stands in for a new grid's `write` and `resize`, and returns the history of its rows (history.ts). Some characters go
 * to it as stand-ins (clusters.ts) and links without their addresses (codes.ts). Once a page may have outgrown its room
 * (styles.ts), freed memory is zeroed after each write (memory.ts) and a new width writes the rows again (rewrap.ts).
 */
function guarded(grid: GhosttyTerminal, wasm: Allocator, clusters: Clusters): History {
  const zeroFreed = zeroAsWritten(grid, wasm);
  const history = followRows(grid);
  const inner = styledGrid(grid, clusters);
  const whole = wholeCodes();
  const outgrowing = outgrowth();
  const standIns = clusters.writer();
  const redraw = followRedraw(grid);
  let outgrown = false;
  grid.write = (data) => {
    if (typeof data !== 'string') return inner.write(data);
    const output = standIns.write(redraw.follow(whole(data)));
    outgrown = outgrowing(output, standIns.leftOver());
    if (outgrown) zeroFreed();
    inner.write(output);
  };
  grid.resize = (cols, rows) => {
    const size = { cols, rows };
    redraw.resized(() => {
      if (cols === grid.cols) inner.resize(cols, rows);
      else if (outgrown) rewrap(inner, history, size, standIns.unfinished());
      else reflow(inner, history, size);
    });
  };
  return history;
}

/** The grid as it is now, whatever stands in for its methods later. Its joined characters come as stand-ins. */
function styledGrid(grid: GhosttyTerminal, clusters: Clusters): StyledGrid {
  return {
    get cols() {
      return grid.cols;
    },
    get rows() {
      return grid.rows;
    },
    write: grid.write.bind(grid),
    resize: grid.resize.bind(grid),
    getLine: grid.getLine.bind(grid),
    getScrollbackLine: grid.getScrollbackLine.bind(grid),
    getCursor: () => grid.getCursor(),
    getMode: (mode, ansi) => grid.getMode(mode, ansi),
    isAlternateScreen: () => grid.isAlternateScreen(),
    getScrollbackLength: () => grid.getScrollbackLength(),
    isRowWrapped: (y) => grid.isRowWrapped(y),
    getGraphemeString: (y, x) => clusters.standIn(grid.getGraphemeString(y, x)),
    getScrollbackGraphemeString: (y, x) => clusters.standIn(grid.getScrollbackGraphemeString(y, x)),
  };
}

/** Draws a terminal in `parent`, sized to it. */
export async function createEmulator(parent: HTMLElement, o: EmulatorOptions): Promise<Emulator> {
  const clusters = await loadClusters();
  const grid = ownGrid(await loadGhostty(), clusters, o.colors);
  const term = new Terminal({
    ghostty: grid.ghostty,
    theme: o.colors,
    fontFamily: o.fontFamily,
    fontSize: o.fontSize,
    scrollback: (o.scrollback ?? 10_000) * BYTES_PER_LINE,
    cursorBlink: !matchMedia('(prefers-reduced-motion: reduce)').matches,
  });
  const fitter = new FitAddon();
  term.loadAddon(fitter);
  withoutOwnScrollbar(term);
  const forgetListeners = documentListeners(() => term.open(parent));
  // The library makes the pane editable to hear the keyboard; the browser's caret in it is not the terminal's cursor.
  parent.style.caretColor = 'transparent';
  let failed = false;
  let showFrozen = () => {};
  /** Does what the library may fail at. Once it has, its memory holds anything, so it is asked for nothing more. */
  const attempt = (what: () => void): void => {
    if (failed) return;
    try {
      what();
    } catch (e) {
      failed = true;
      o.onFail(e);
      showFrozen = frozenPicture(parent);
    }
  };
  const history = grid.history();
  const cellsOf = (y: number) => rowCells(term, y).map(clusters.restore);
  drawClusters(parent, clusters);
  const selection = addSelection(term, parent, cellsOf);
  const scrollbar = addScrollbar(term, parent);
  drawOnlyWhileShown(term, parent, attempt, scrollbar.update);
  takePastes(term, parent);
  takeInsertedText(term, parent);
  takeWheel(term);
  addLinks(term, parent, {
    cells: cellsOf,
    continues: (y) => continues(term, history, y),
    guessed: (y) => inScrollback(term, y) && history.runsOn(y) === undefined,
  });
  const keys = takeKeys(term, parent);
  const selected = () => {
    const span = selection.span();
    if (!span) return '';
    return selectedText(span.start, span.end, {
      cells: (y, from, to) => cellsOf(y).slice(from, to).join(''),
      continues: (y) => continues(term, history, y),
    });
  };
  giveCopies(parent, selected);
  let dropped = 0;
  /** A selection counts its rows from the oldest one kept, so it moves up by those that were dropped. */
  const followDropped = () => {
    selection.rowsDropped(history.dropped() - dropped);
    dropped = history.dropped();
  };
  let writing = false;
  const write = (data: string) => {
    const before = { screen: term.buffer.active.type, added: history.added(), up: term.getViewportY() };
    writing = true;
    term.write(data);
    writing = false;
    const sameScreen = term.buffer.active.type === before.screen;
    // Another screen has other text in the same rows.
    if (!sameScreen) selection.clear();
    followDropped();
    // ghostty-web goes to the bottom on every write. The view counts from there, so the rows that came are added to
    // stay on the same text. Nothing is drawn in between.
    if (sameScreen && before.up > 0) term.scrollToLine(before.up + history.added() - before.added);
    scrollbar.update();
  };
  // What is sent while output is written is the emulator's answer to a program, and not the owner's typing.
  term.onData(() => {
    if (!writing) term.scrollToBottom();
  });
  return {
    write: (data) => attempt(() => write(data)),
    onData(fn) {
      const listening = term.onData(fn);
      return () => listening.dispose();
    },
    fit() {
      // FitAddon.fit ignores calls for 50 ms after a resize, which drops the last of a run of resize events: size it
      // directly from the addon's proposal instead.
      const wanted = fitter.proposeDimensions();
      if (wanted && wanted.cols > 0 && wanted.rows > 0 && (wanted.cols !== term.cols || wanted.rows !== term.rows)) {
        attempt(() => {
          term.resize(wanted.cols, wanted.rows);
          followDropped();
        });
      }
      showFrozen();
      return { cols: term.cols, rows: term.rows };
    },
    hasSelection: () => selection.span() !== undefined,
    getSelection: selected,
    text(above = Number.POSITIVE_INFINITY) {
      // The active buffer: a full-screen program (vim, less) draws on the alternate one, which has no scrollback.
      const buffer = term.buffer.active;
      const top = Math.max(0, buffer.length - term.rows);
      let first = top;
      for (let lines = 0; first > 0 && lines < above; ) {
        first--;
        if (first === 0 || !continues(term, history, first - 1)) lines++;
      }
      const rows: Row[] = [];
      for (let y = first; y < buffer.length; y++) {
        rows.push({ text: cellsOf(y).join(''), continues: continues(term, history, y) });
      }
      const lines = joinRows(rows);
      // A line that starts in the scrollback and runs onto the screen stays in the scrollback.
      const firstOnScreen = lines.findIndex((line) => first + line.start >= top);
      const split = firstOnScreen < 0 ? lines.length : firstOnScreen;
      return {
        scrollback: lines.slice(0, split).map((l) => l.text),
        screen: lines.slice(split).map((l) => l.text),
      };
    },
    clear() {
      const buffer = term.buffer.active;
      // A full-screen program owns the screen, and what it drew is not the owner's to wipe; it redraws itself.
      if (buffer.type !== 'normal') return;
      const top = buffer.length - term.rows;
      const cursorRow = top + buffer.cursorY;
      let start = cursorRow;
      while (start > top && buffer.getLine(start)?.isWrapped) start--;
      let end = cursorRow;
      while (end < buffer.length - 1 && buffer.getLine(end + 1)?.isWrapped) end++;
      const sequence = clearSequence({
        rows: term.rows,
        lineStart: start - top,
        lineEnd: end - top,
        cursor: { row: buffer.cursorY, col: buffer.cursorX },
      });
      attempt(() => write(sequence));
    },
    focus: () => term.focus(),
    setColors(colors) {
      grid.setColors(colors);
      // Changing options.theme after open() isn't supported yet; the renderer takes a new one for the cursor and the
      // selection, and draws every row again.
      term.renderer?.setTheme(colors);
      if (term.wasmTerm) term.renderer?.render(term.wasmTerm, true, term.getViewportY(), term);
    },
    onKey(fn) {
      keys.ownerOf = fn;
    },
    dispose() {
      selection.dispose();
      scrollbar.dispose();
      forgetListeners();
      try {
        term.dispose();
      } catch (e) {
        // After a failure the library may fail again as it frees its memory, which goes with the terminal anyway.
        if (!failed) throw e;
      }
    },
  };
}

/**
 * Does `open`, and returns the way to take back the listeners it adds to the document. ghostty-web leaves two of them
 * there when it is disposed, and each keeps the closed terminal with all its memory.
 */
function documentListeners(open: () => void): () => void {
  const added: Parameters<typeof document.removeEventListener>[] = [];
  document.addEventListener = (...listener: Parameters<typeof document.addEventListener>) => {
    added.push(listener);
    EventTarget.prototype.addEventListener.apply(document, listener);
  };
  try {
    open();
  } finally {
    // Its own method again, from its prototype.
    Reflect.deleteProperty(document, 'addEventListener');
  }
  return () => {
    for (const listener of added) document.removeEventListener(...listener);
  };
}

/**
 * Sorts each keydown by whose it is (`ownerOf`, which the pane sets) and sends the shell's that ghostty-web would
 * encode wrongly or drop (encodeKey); the rest of the shell's go on to it.
 *
 * ghostty-web's own hook (attachCustomKeyEventHandler) prevents the default of every key it is told to skip, and
 * Electron gives the menu only keys whose default was left alone. So keys are sorted ahead of its listener.
 */
function takeKeys(term: Terminal, parent: HTMLElement): { ownerOf: (e: KeyboardEvent) => KeyOwner } {
  const keys = { ownerOf: (_e: KeyboardEvent): KeyOwner => 'shell' };
  const sort = (e: KeyboardEvent) => {
    const owner = keys.ownerOf(e);
    if (owner === 'shell') {
      // 229 is a key the input method took, as is every key while it composes.
      const data = isImeKeyEvent(e) ? undefined : encodeKey(e);
      if (data === undefined) return;
      term.input(data, true);
    }
    e.stopImmediatePropagation();
    if (owner !== 'app') e.preventDefault();
  };
  parent.addEventListener('keydown', sort, { capture: true });
  return keys;
}

/**
 * Sends text that comes without a key: dictation, the emoji picker, a replacement, and what an input method composed.
 * Text with line breaks goes as a paste, so in a program that asked for bracketed pastes (zsh, vim) its lines wait for
 * Return too. ghostty-web cancels the first three, and sends composed text as typed keys, control characters and all.
 */
function takeInsertedText(term: Terminal, parent: HTMLElement): void {
  const send = (inserted: string) => {
    const text = pastedText(inserted);
    if (text.includes('\r')) term.paste(text);
    else if (text) term.input(text, true);
  };
  const insert = (e: InputEvent) => {
    if (e.isComposing || (e.inputType !== 'insertText' && e.inputType !== 'insertReplacementText')) return;
    send(e.data ?? e.dataTransfer?.getData('text/plain') ?? '');
  };
  const composed = (e: CompositionEvent) => {
    if (!e.data) return;
    e.stopImmediatePropagation();
    send(e.data);
    // ghostty-web still has to hear that the composing is over, or it ignores every key from here on.
    parent.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true }));
  };
  parent.addEventListener('beforeinput', insert, { capture: true });
  parent.addEventListener('compositionend', composed, { capture: true });
}

/**
 * Scrolls by whole rows with the wheel: the scrollback, or a full-screen program, which gets a press of an arrow key
 * for each row and no more than a screenful for one flick. ghostty-web's own sends arrows most of these programs did
 * not ask for, and none for a slow step; in the scrollback it stops between two rows and leaves one of them undrawn.
 */
function takeWheel(term: Terminal): void {
  const counted = wheelRows();
  term.attachCustomWheelEventHandler((e) => {
    const rowHeight = term.renderer?.getMetrics().height ?? 1;
    // A mouse may count in lines or pages instead of pixels.
    const units: Record<number, number> = {
      [WheelEvent.DOM_DELTA_LINE]: rowHeight,
      [WheelEvent.DOM_DELTA_PAGE]: rowHeight * term.rows,
    };
    const rows = counted(e.deltaY * (units[e.deltaMode] ?? 1), rowHeight);
    if (term.buffer.active.type === 'normal') term.scrollLines(rows);
    else {
      const sent = Math.max(-term.rows, Math.min(term.rows, rows));
      if (sent !== 0) term.input(arrowKeys(sent, term.getMode(1)), true);
    }
    return true;
  });
}

/**
 * Gives a paste to `term.paste`, which brackets it for a program that asked (zsh, vim), so its lines wait for Return.
 * ghostty-web's own listener on the pane sends the clipboard's text bare, and each line break would run a command.
 */
function takePastes(term: Terminal, parent: HTMLElement): void {
  const paste = (e: ClipboardEvent) => {
    e.preventDefault();
    e.stopImmediatePropagation();
    const text = pastedText(e.clipboardData?.getData('text/plain') ?? '');
    if (text) term.paste(text);
  };
  parent.addEventListener('paste', paste, { capture: true });
}

/**
 * Answers a copy the owner asked for (Edit ▸ Copy) with the selection, which the page can't see: it is drawn on a
 * canvas. ⌘C comes to the pane first (terminalKeyAction).
 */
function giveCopies(parent: HTMLElement, selected: () => string): void {
  parent.addEventListener('copy', (e) => {
    const text = selected();
    if (!text) return;
    e.preventDefault();
    e.clipboardData?.setData('text/plain', text);
  });
}

/**
 * Lets the renderer work only while `parent` is in the page, and through `attempt`. ghostty-web asks it to draw on
 * every frame, and scrolled up it draws every row each time, though the terminal of another conversation shows nowhere.
 * Once back in the page, everything is drawn, since only the rows that changed would be, and `shown` is called.
 */
function drawOnlyWhileShown(
  term: Terminal,
  parent: HTMLElement,
  attempt: (what: () => void) => void,
  shown: () => void,
): void {
  const renderer = term.renderer;
  if (!renderer) return;
  const render = renderer.render.bind(renderer);
  let missed = false;
  renderer.render = (grid, all, ...view) => {
    if (!parent.isConnected) {
      missed = true;
      return;
    }
    attempt(() => {
      render(grid, all || missed, ...view);
      if (missed) shown();
      missed = false;
    });
  };
}

/** Has the renderer, which draws a cell at a time, draw the characters themselves in place of their stand-ins. */
function drawClusters(parent: HTMLElement, clusters: Clusters): void {
  const context = parent.querySelector('canvas')?.getContext('2d');
  if (!context) return;
  const { fillText } = CanvasRenderingContext2D.prototype;
  context.fillText = (text, ...at) => fillText.call(context, clusters.restore(text), ...at);
}

/** Whether row y of the active buffer is above the screen. A full-screen program's has no such rows. */
function inScrollback(term: Terminal, y: number): boolean {
  const buffer = term.buffer.active;
  return buffer.type === 'normal' && y < buffer.length - term.rows;
}

/**
 * Whether row y of the active buffer runs on into the next. On the screen ghostty says so (its `isWrapped` is true
 * for a row that continues the one above, as in xterm.js), and `history` says it for the scrollback. Where that can't,
 * a row is taken to run on when its last cell holds something, or the empty half (width 0) of a wide character that
 * ended there or went to the next row: a line that fills the width exactly and then ends is joined to the next, which
 * is rarer than a long line wrapped at the pane's edge.
 */
function continues(term: Terminal, history: History, y: number): boolean {
  const buffer = term.buffer.active;
  if (!inScrollback(term, y)) return buffer.getLine(y + 1)?.isWrapped === true;
  const known = history.runsOn(y);
  if (known !== undefined) return known;
  const last = buffer.getLine(y)?.getCell(term.cols - 1);
  return last !== undefined && (last.getCodepoint() !== 0 || last.getWidth() === 0);
}

/**
 * Row y of the active buffer as the text of each of its cells. It reads the grid itself: a buffer line's own
 * translateToString skips the cells nothing was written to, and knows only the first code point of a joined emoji.
 */
function rowCells(term: Terminal, y: number): string[] {
  const grid = term.wasmTerm;
  if (!grid) return [];
  const row = y - (term.buffer.active.length - term.rows);
  if (row >= 0) return (grid.getLine(row) ?? []).map((c, x) => cellText(c, () => grid.getGraphemeString(row, x)));
  return (grid.getScrollbackLine(y) ?? []).map((c, x) => cellText(c, () => grid.getScrollbackGraphemeString(y, x)));
}
