/**
 * The terminal's scrollbar, beside the text. ghostty-web draws its own on the canvas, over the last columns, once
 * there is scrollback, although its FitAddon already leaves 15 pixels free beside the canvas. This one stands in
 * that room, which is always kept, so nothing is covered and nothing reflows when the first line scrolls away.
 */

/** What the bar reads and moves of the emulator: only emulator.ts imports ghostty-web, whose Terminal fits this. */
interface ScrollingTerminal {
  readonly buffer: { readonly active: { readonly type: 'normal' | 'alternate' } };
  readonly rows: number;
  readonly renderer?: unknown;
  getScrollbackLength(): number;
  getViewportY(): number;
  scrollToLine(line: number): void;
  onScroll(fn: () => void): { dispose(): void };
  onResize(fn: () => void): { dispose(): void };
}

/** The bar, which takes presses, in CSS pixels: narrower than the 15 FitAddon leaves right of the last column. */
const BAR_WIDTH = 12;
const THUMB_WIDTH = 7;
/** A long scrollback still leaves a thumb large enough to grab. */
const MIN_THUMB = 20;

/** Where the scrollback stands: lines above the screen, lines on it, and how many the view is scrolled up. */
export interface ScrollState {
  scrollback: number;
  rows: number;
  up: number;
}

/** The thumb's top and height in a bar `track` high, or undefined with nothing to scroll. */
export function thumbAt(s: ScrollState, track: number): { top: number; height: number } | undefined {
  if (s.scrollback <= 0 || track <= 0) return undefined;
  const height = Math.min(track, Math.max(MIN_THUMB, (s.rows / (s.scrollback + s.rows)) * track));
  return { top: (track - height) * (1 - s.up / s.scrollback), height };
}

/** The lines to be scrolled up by, for a thumb whose top is at `top`. */
export function linesUpAt(top: number, s: ScrollState, track: number): number {
  const free = track - (thumbAt(s, track)?.height ?? track);
  if (free <= 0) return 0;
  return Math.round(s.scrollback * (1 - Math.min(1, Math.max(0, top / free))));
}

/**
 * Turns off ghostty-web's own scrollbar: its drawing, and its claim on a press over the last columns. Both are
 * internals (the library is pinned); call it before `term.open`, which registers the press handler.
 */
export function withoutOwnScrollbar(term: ScrollingTerminal): void {
  (term as unknown as { handleMouseDown: () => void }).handleMouseDown = () => {};
}

/** Draws the bar in `parent`, once `term` is open in it. `update` redraws it after output; `dispose` takes it away. */
export function addScrollbar(
  term: ScrollingTerminal,
  parent: HTMLElement,
): { update: () => void; dispose: () => void } {
  const renderer = term.renderer as unknown as { renderScrollbar?: () => void } | undefined;
  if (renderer) renderer.renderScrollbar = () => {};

  const bar = document.createElement('div');
  const thumb = document.createElement('div');
  bar.className = 'terminal-scrollbar';
  // A picture of the scroll position: the wheel and a screen reader's own commands work without it.
  bar.setAttribute('aria-hidden', 'true');
  bar.contentEditable = 'false';
  Object.assign(parent.style, { position: 'relative' });
  Object.assign(bar.style, { position: 'absolute', top: '0', bottom: '0', right: '0', width: `${BAR_WIDTH}px` });
  Object.assign(bar.style, { cursor: 'default', userSelect: 'none', touchAction: 'none' });
  Object.assign(thumb.style, { position: 'absolute', width: `${THUMB_WIDTH}px`, borderRadius: `${THUMB_WIDTH / 2}px` });
  // ghostty's own grey, which shows on the light and the dark palette.
  Object.assign(thumb.style, { left: `${(BAR_WIDTH - THUMB_WIDTH) / 2}px`, background: 'rgba(128, 128, 128, 0.5)' });
  bar.append(thumb);
  parent.append(bar);

  const state = (): ScrollState => ({
    scrollback: term.buffer.active.type === 'normal' ? term.getScrollbackLength() : 0,
    rows: term.rows,
    up: term.getViewportY(),
  });
  const draw = () => {
    const at = thumbAt(state(), bar.clientHeight);
    thumb.hidden = !at;
    if (at) Object.assign(thumb.style, { top: `${at.top}px`, height: `${at.height}px` });
  };
  // Output arrives in many small writes; one redraw a frame shows them all.
  let frame: number | undefined;
  const update = () => {
    frame ??= requestAnimationFrame(() => {
      frame = undefined;
      draw();
    });
  };

  /** How far below the thumb's top the pointer holds it, while a drag is on. */
  let held: number | undefined;
  const follow = (e: PointerEvent) => {
    if (held === undefined) return;
    const y = e.clientY - bar.getBoundingClientRect().top;
    term.scrollToLine(linesUpAt(y - held, state(), bar.clientHeight));
  };
  bar.addEventListener('pointerdown', (e) => {
    const at = thumbAt(state(), bar.clientHeight);
    if (e.button !== 0 || !at) return;
    const y = e.clientY - bar.getBoundingClientRect().top;
    // A press off the thumb brings its middle to the pointer.
    held = y >= at.top && y <= at.top + at.height ? y - at.top : at.height / 2;
    if (e.isTrusted) bar.setPointerCapture(e.pointerId);
    follow(e);
  });
  bar.addEventListener('pointermove', follow);
  const letGo = () => {
    held = undefined;
  };
  bar.addEventListener('pointerup', letGo);
  bar.addEventListener('pointercancel', letGo);
  // The shell keeps the keyboard while the bar is used, and the press is not the emulator's.
  bar.addEventListener('mousedown', (e) => {
    e.preventDefault();
    e.stopPropagation();
  });

  const listening = [term.onScroll(update), term.onResize(update)];
  draw();
  return {
    update,
    dispose() {
      if (frame !== undefined) cancelAnimationFrame(frame);
      for (const l of listening) l.dispose();
      bar.remove();
    },
  };
}
