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
import { pastedText } from './input';
import { clearSequence, joinRows, type Row, selectedText } from './lines';
import { addScrollbar, withoutOwnScrollbar } from './scrollbar';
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

/** Draws a terminal in `parent`, sized to it. */
export async function createEmulator(parent: HTMLElement, o: EmulatorOptions): Promise<Emulator> {
  const term = new Terminal({
    ghostty: await loadGhostty(),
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
  const scrollbar = addScrollbar(term, parent);
  takePastes(term, parent);
  return {
    write(data) {
      term.write(data);
      scrollbar.update();
    },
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
    hasSelection: () => term.hasSelection(),
    getSelection() {
      const range = selectionRange(term);
      if (!range) return term.getSelection();
      const buffer = term.buffer.active;
      return selectedText(range.start, range.end, {
        cells: (y, from, to) => buffer.getLine(y)?.translateToString(false, from, to) ?? '',
        continues: (y) => continues(term, y),
      });
    },
    text() {
      // The active buffer: a full-screen program (vim, less) draws on the alternate one, which has no scrollback.
      const buffer = term.buffer.active;
      const rows: Row[] = [];
      for (let y = 0; y < buffer.length; y++) {
        const wraps = continues(term, y);
        rows.push({ text: buffer.getLine(y)?.translateToString(!wraps) ?? '', continues: wraps });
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
      term.write(
        clearSequence({
          rows: term.rows,
          lineStart: start - top,
          lineEnd: end - top,
          cursor: { row: buffer.cursorY, col: buffer.cursorX },
        }),
      );
      scrollbar.update();
    },
    focus: () => term.focus(),
    setColors(colors) {
      // Changing options.theme after open() isn't supported yet; the renderer takes a new palette.
      term.renderer?.setTheme(colors);
    },
    onKey(fn) {
      // ghostty-web's own hook (attachCustomKeyEventHandler) prevents the default of every key it is told to skip, and
      // Electron gives the menu only keys whose default was left alone. So keys are sorted ahead of its listener.
      const sort = (e: KeyboardEvent) => {
        const owner = fn(e);
        if (owner === 'shell') return;
        e.stopImmediatePropagation();
        if (owner === 'pane') e.preventDefault();
      };
      parent.addEventListener('keydown', sort, { capture: true });
    },
    dispose() {
      scrollbar.dispose();
      term.dispose();
    },
  };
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
 * Whether row y of the active buffer runs on into the next. On the screen ghostty says so (its `isWrapped` is true
 * for a row that continues the one above, as in xterm.js). It keeps no such flag once a row has scrolled into the
 * scrollback, so there a row is taken to continue when its last cell holds something: a line that fills the width
 * exactly and then ends is joined to the next, which is rarer than a long URL wrapped at the pane's edge.
 */
function continues(term: Terminal, y: number): boolean {
  const buffer = term.buffer.active;
  if (buffer.type !== 'normal' || y >= buffer.length - term.rows) return buffer.getLine(y + 1)?.isWrapped === true;
  const last = buffer.getLine(y)?.getCell(term.cols - 1);
  return (last?.getCodepoint() ?? 0) !== 0;
}

/**
 * The selection as cells of the active buffer, or undefined when it can't be read that way. ghostty-web's
 * getSelectionPosition is relative to the viewport and cut off at its edges, so a selection reaching into the
 * scrollback is read from the selection manager's absolute rows (an internal; the library is pinned, and any other
 * shape falls back to its own getSelection, which breaks lines at the pane's width).
 */
function selectionRange(term: Terminal): { start: Cell; end: Cell } | undefined {
  if (term.buffer.active.type !== 'normal') return undefined;
  const manager = (term as unknown as { selectionManager?: { selectionStart?: unknown; selectionEnd?: unknown } })
    .selectionManager;
  const a = asCell(manager?.selectionStart);
  const b = asCell(manager?.selectionEnd);
  if (!a || !b) return undefined;
  return a.row > b.row || (a.row === b.row && a.col > b.col) ? { start: b, end: a } : { start: a, end: b };
}

type Cell = { col: number; row: number };

function asCell(value: unknown): Cell | undefined {
  if (typeof value !== 'object' || value === null) return undefined;
  const { col, absoluteRow } = value as Record<string, unknown>;
  return Number.isInteger(col) && Number.isInteger(absoluteRow)
    ? { col: col as number, row: absoluteRow as number }
    : undefined;
}
