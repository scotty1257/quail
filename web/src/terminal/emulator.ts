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
  /** The screen, top to bottom, and the scrollback above it, oldest first, as plain text with trailing spaces gone. */
  text(): { screen: string[]; scrollback: string[] };
  /** Clears the screen and scrollback (⌘K). */
  clear(): void;
  focus(): void;
  setColors(colors: TerminalColors): void;
  /**
   * Gives each keydown to `fn` before the emulator: true means the pane took it, and the shell doesn't see it.
   */
  onKey(fn: (e: KeyboardEvent) => boolean): void;
  dispose(): void;
}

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
  term.open(parent);
  return {
    write: (data) => term.write(data),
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
    getSelection: () => term.getSelection(),
    text() {
      // The active buffer: a full-screen program (vim, less) draws on the alternate one, which has no scrollback.
      const buffer = term.buffer.active;
      const lines: string[] = [];
      for (let y = 0; y < buffer.length; y++) lines.push(buffer.getLine(y)?.translateToString(true) ?? '');
      const top = Math.max(0, lines.length - term.rows);
      return { scrollback: lines.slice(0, top), screen: lines.slice(top) };
    },
    clear: () => term.clear(),
    focus: () => term.focus(),
    setColors(colors) {
      // Changing options.theme after open() isn't supported yet; the renderer takes a new palette.
      term.renderer?.setTheme(colors);
    },
    onKey: (fn) => term.attachCustomKeyEventHandler(fn),
    dispose: () => term.dispose(),
  };
}
