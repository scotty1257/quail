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
   * A line the program wrapped at the pane's width is one entry, not several.
   */
  text(): { screen: string[]; scrollback: string[] };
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
  /** Lines kept above the screen. */
  scrollback?: number;
}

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
 * The WASM, making terminals whose cells come in the colours `setColors` was last given (colors.ts). The library has
 * no way to change a terminal's palette, but lets a page hand it the `Ghostty` that makes one.
 */
function themeable(
  shared: Ghostty,
  colors: TerminalColors,
): { ghostty: Ghostty; setColors(colors: TerminalColors): void } {
  let recolor = themed(colors);
  const ghostty: Ghostty = Object.create(shared);
  ghostty.createTerminal = (cols, rows, config) => {
    const grid = shared.createTerminal(cols, rows, { ...config, ...colorSlots() });
    const getLine = grid.getLine.bind(grid);
    const getScrollbackLine = grid.getScrollbackLine.bind(grid);
    // Both answer cells of their own each time, so changing them changes nothing the grid keeps.
    grid.getLine = (y) => getLine(y)?.map(recolor) ?? null;
    grid.getScrollbackLine = (y) => getScrollbackLine(y)?.map(recolor) ?? null;
    return grid;
  };
  return {
    ghostty,
    setColors(next) {
      recolor = themed(next);
    },
  };
}

/** Draws a terminal in `parent`, sized to it. */
export async function createEmulator(parent: HTMLElement, o: EmulatorOptions): Promise<Emulator> {
  const palette = themeable(await loadGhostty(), o.colors);
  const term = new Terminal({
    ghostty: palette.ghostty,
    theme: o.colors,
    fontFamily: o.fontFamily,
    fontSize: o.fontSize,
    scrollback: o.scrollback ?? 10_000,
    cursorBlink: !matchMedia('(prefers-reduced-motion: reduce)').matches,
  });
  const fitter = new FitAddon();
  term.loadAddon(fitter);
  withoutOwnScrollbar(term);
  term.open(parent);
  // The library makes the pane editable to hear the keyboard; the browser's caret in it is not the terminal's cursor.
  parent.style.caretColor = 'transparent';
  const selection = addSelection(term, parent, (y) => rowCells(term, y));
  const scrollbar = addScrollbar(term, parent);
  takePastes(term, parent);
  takeInsertedText(term, parent);
  takeWheel(term);
  addLinks(term, parent, { cells: (y) => rowCells(term, y), continues: (y) => continues(term, y) });
  const keys = takeKeys(term, parent);
  const selected = () => {
    const span = selection.span();
    if (!span) return '';
    return selectedText(span.start, span.end, {
      cells: (y, from, to) => rowCells(term, y).slice(from, to).join(''),
      continues: (y) => continues(term, y),
    });
  };
  giveCopies(parent, selected);
  let writing = false;
  const write = (data: string) => {
    const before = { screen: term.buffer.active.type, scrollback: term.getScrollbackLength(), up: term.getViewportY() };
    writing = true;
    term.write(data);
    writing = false;
    const sameScreen = term.buffer.active.type === before.screen;
    const added = term.getScrollbackLength() - before.scrollback;
    // A selection counts its rows from the oldest line kept: once some are dropped, or another screen shows, the same
    // rows hold other text.
    if (!sameScreen || added < 0) selection.clear();
    // ghostty-web goes to the bottom on every write. The view counts from there, so the lines that came are added to
    // stay on the same text. Nothing is drawn in between.
    if (sameScreen && before.up > 0) term.scrollToLine(before.up + Math.max(0, added));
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
      }
      return { cols: term.cols, rows: term.rows };
    },
    hasSelection: () => selection.span() !== undefined,
    getSelection: selected,
    text() {
      // The active buffer: a full-screen program (vim, less) draws on the alternate one, which has no scrollback.
      const buffer = term.buffer.active;
      const rows: Row[] = [];
      for (let y = 0; y < buffer.length; y++) {
        rows.push({ text: rowCells(term, y).join(''), continues: continues(term, y) });
      }
      const top = Math.max(0, rows.length - term.rows);
      const lines = joinRows(rows);
      // A line that starts in the scrollback and runs onto the screen stays in the scrollback.
      const firstOnScreen = lines.findIndex((line) => line.start >= top);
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
      palette.setColors(colors);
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
 * Sends text that comes without a key: dictation, the emoji picker, a replacement. ghostty-web cancels it all. Text
 * with line breaks goes as a paste, so its lines wait for Return too. Text an input method composes comes to
 * ghostty-web when it is done (compositionend).
 */
function takeInsertedText(term: Terminal, parent: HTMLElement): void {
  const insert = (e: InputEvent) => {
    if (e.isComposing || (e.inputType !== 'insertText' && e.inputType !== 'insertReplacementText')) return;
    const text = pastedText(e.data ?? e.dataTransfer?.getData('text/plain') ?? '');
    if (text.includes('\n')) term.paste(text);
    else if (text) term.input(text, true);
  };
  parent.addEventListener('beforeinput', insert, { capture: true });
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
 * Whether row y of the active buffer runs on into the next. On the screen ghostty says so (its `isWrapped` is true
 * for a row that continues the one above, as in xterm.js). It keeps no such flag once a row has scrolled into the
 * scrollback, so there a row is taken to continue when its last cell holds something, or the empty half (width 0) of a
 * wide character that ended there or went to the next row: a line that fills the width exactly and then ends is joined
 * to the next, which is rarer than a long URL wrapped at the pane's edge.
 */
function continues(term: Terminal, y: number): boolean {
  const buffer = term.buffer.active;
  if (buffer.type !== 'normal' || y >= buffer.length - term.rows) return buffer.getLine(y + 1)?.isWrapped === true;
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
