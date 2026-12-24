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

import { FitAddon, Ghostty, Terminal } from 'ghostty-web';
import wasm from 'ghostty-web/ghostty-vt.wasm';
import { colorSlots, themed } from './colors';
import { followRows, type History } from './history';
import { arrowKeys, encodeKey, pastedText, wheelRows } from './input';
import { cellText, clearSequence, joinRows, type Row, selectedText } from './lines';
import { addLinks } from './links';
import { addScrollbar, withoutOwnScrollbar } from './scrollbar';
import { addSelection } from './selection';
import type { TerminalColors } from './theme';

/** What the pane needs from an emulator. */
export interface Emulator {
  /** Shell output, as the pty wrote it. */
  write(data: string): void;
  /** Calls `fn` with what the owner types or pastes, encoded for the shell; returns the way to stop. */
  onData(fn: (data: string) => void): () => void;
  /** Sizes the grid to its element and returns the size, in cells. */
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
}

/**
 * What a line of scrollback takes of ghostty, which counts its limit in bytes: about 13 for each column, used or not,
 * so this is a line in a pane 300 columns wide. In one 80 wide the same room holds four times as many.
 */
const BYTES_PER_LINE = 4000;

let ghostty: Promise<Ghostty> | undefined;

/** The WASM, compiled once per page and shared by every terminal in it. */
function loadGhostty(): Promise<Ghostty> {
  ghostty ??= WebAssembly.instantiate(wasm as Uint8Array<ArrayBuffer>, {
    // The library's debug log, which a release build doesn't write; nothing reads it here.
    env: { log: () => {} },
  }).then(({ instance }) => new Ghostty(instance));
  return ghostty;
}

/**
 * The WASM, making a terminal whose cells come in the colours `setColors` was last given (colors.ts) and whose rows
 * are followed into the scrollback (history.ts). The library can do neither, but lets a page hand it the `Ghostty`
 * that makes its terminal, which it does as it opens.
 */
function ownGrid(
  shared: Ghostty,
  colors: TerminalColors,
): { ghostty: Ghostty; setColors(colors: TerminalColors): void; history(): History } {
  let recolor = themed(colors);
  let history: History | undefined;
  const ghostty: Ghostty = Object.create(shared);
  ghostty.createTerminal = (cols, rows, config) => {
    const grid = shared.createTerminal(cols, rows, { ...config, ...colorSlots() });
    const getLine = grid.getLine.bind(grid);
    const getScrollbackLine = grid.getScrollbackLine.bind(grid);
    // Both answer cells of their own each time, so changing them changes nothing the grid keeps.
    grid.getLine = (y) => getLine(y)?.map(recolor) ?? null;
    grid.getScrollbackLine = (y) => getScrollbackLine(y)?.map(recolor) ?? null;
    history = followRows(grid);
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

/** Draws a terminal in `parent`, sized to it. */
export async function createEmulator(parent: HTMLElement, o: EmulatorOptions): Promise<Emulator> {
  const grid = ownGrid(await loadGhostty(), o.colors);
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
  term.open(parent);
  // The library makes the pane editable to hear the keyboard; the browser's caret in it is not the terminal's cursor.
  parent.style.caretColor = 'transparent';
  const history = grid.history();
  const selection = addSelection(term, parent, (y) => rowCells(term, y));
  const scrollbar = addScrollbar(term, parent);
  drawOnlyWhileShown(term, parent, scrollbar.update);
  takePastes(term, parent);
  takeInsertedText(term, parent);
  takeWheel(term);
  addLinks(term, parent, {
    cells: (y) => rowCells(term, y),
    continues: (y) => continues(term, history, y),
    guessed: (y) => inScrollback(term, y) && history.runsOn(y) === undefined,
  });
  const keys = takeKeys(term, parent);
  const selected = () => {
    const span = selection.span();
    if (!span) return '';
    return selectedText(span.start, span.end, {
      cells: (y, from, to) => rowCells(term, y).slice(from, to).join(''),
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
    write,
    onData(fn) {
      const listening = term.onData(fn);
      return () => listening.dispose();
    },
    fit() {
      // FitAddon.fit ignores calls for 50 ms after a resize, which drops the last of a run of resize events: size it
      // directly from the addon's proposal instead.
      const wanted = fitter.proposeDimensions();
      if (wanted && wanted.cols > 0 && wanted.rows > 0 && (wanted.cols !== term.cols || wanted.rows !== term.rows)) {
        term.resize(wanted.cols, wanted.rows);
        followDropped();
      }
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
        rows.push({ text: rowCells(term, y).join(''), continues: continues(term, history, y) });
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
      write(
        clearSequence({
          rows: term.rows,
          lineStart: start - top,
          lineEnd: end - top,
          cursor: { row: buffer.cursorY, col: buffer.cursorX },
        }),
      );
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
      term.dispose();
    },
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
      const data = e.isComposing || e.keyCode === 229 ? undefined : encodeKey(e);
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
 * Lets the renderer work only while `parent` is in the page. ghostty-web asks it to draw on every frame, and scrolled
 * up it draws every row each time, though the terminal of another conversation shows nowhere. Once back in the page,
 * everything is drawn, since only the rows that changed would be, and `shown` is called.
 */
function drawOnlyWhileShown(term: Terminal, parent: HTMLElement, shown: () => void): void {
  const renderer = term.renderer;
  if (!renderer) return;
  const render = renderer.render.bind(renderer);
  let missed = false;
  renderer.render = (grid, all, ...view) => {
    if (!parent.isConnected) {
      missed = true;
      return;
    }
    render(grid, all || missed, ...view);
    if (missed) shown();
    missed = false;
  };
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
