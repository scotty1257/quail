/**
 * Which of the transcript's items the browser may leave undrawn while they are off screen (content-visibility, in
 * app.css). With every item drawn, the browser styled, laid out and looked over a whole conversation of 300 exchanges
 * at a change of the window's width, and looked it over at every frame of a scroll.
 */

import { type DesktopBridge, desktopBridge } from './desktop';
import type { ToolPiece, TranscriptPart, TranscriptRow } from './rows';

/**
 * The items at rest: the messages by their id and the turns by theirs. The newest exchange never rests, since the page
 * follows its end and it is what grows and moves; nor does an earlier turn something is still happening in, nor the
 * rows before the first message, which are few.
 */
export function itemsAtRest(parts: readonly TranscriptPart[]): ReadonlySet<string> {
  const newest = parts.findLastIndex((p) => p.kind === 'message');
  return new Set(
    parts.slice(0, Math.max(0, newest)).flatMap((part) => {
      if (part.kind === 'message') return [part.row.id];
      return part.kind === 'turn' && part.rows.every(isSettled) ? [part.id] : [];
    }),
  );
}

/** Whether nothing more happens in a row by itself: it streams nothing, runs nothing and waits for no answer. */
function isSettled(row: TranscriptRow): boolean {
  switch (row.kind) {
    case 'assistant':
      return !row.block.streaming;
    case 'thinking':
      return !row.streaming;
    case 'approval':
      return row.block.answer !== undefined;
    case 'activity':
      return row.phase === 'done' && row.steps.every(isSettled);
    case 'tools':
      return row.pieces.every((p) => callsOf(p).every((call) => call.state !== 'running' && !call.waiting));
    default:
      return true;
  }
}

const callsOf = (piece: ToolPiece) =>
  piece.kind === 'call' ? [piece.call] : piece.steps.flatMap((s) => (s.kind === 'call' ? [s.call] : []));

/**
 * The root's mark in the Quail app: `skipped` while items at rest may be left undrawn, `drawn` while an assistive tool
 * needs them all. The stylesheet's rules and drawOnce both go by it. It is on the root in either state so that the
 * browser notes every item's height while all are drawn, and nothing moves when they no longer need be.
 */
export const OFFSCREEN = 'data-offscreen-rows';
const SKIPPED = 'skipped';
const DRAWN = 'drawn';

/**
 * Marks the root `skipped` while the app says that no assistive tool is on, and only then: Chromium tells such a tool
 * nothing of an item it never drew. A browser or an older app gives no answer and gets no mark, so every item is
 * drawn; so it is for an answer that is no plain `false`. Returns the way to stop listening.
 */
export function followAssistive(
  root: Pick<Element, 'setAttribute' | 'removeAttribute'>,
  bridge: Pick<DesktopBridge, 'onAssistive'> | undefined,
): () => void {
  root.removeAttribute(OFFSCREEN);
  const stop = bridge?.onAssistive?.((isOn) => root.setAttribute(OFFSCREEN, isOn === false ? SKIPPED : DRAWN));
  return stop ?? (() => {});
}

/** Whether items at rest are left undrawn now, and word of every change. The tests pass their own. */
export interface SkipGate {
  isOpen(): boolean;
  follow(fn: () => void): () => void;
}

const pageGate: SkipGate = {
  isOpen: () => document.documentElement.getAttribute(OFFSCREEN) === SKIPPED,
  follow: (fn) => {
    const changes = new MutationObserver(fn);
    changes.observe(document.documentElement, { attributeFilter: [OFFSCREEN] });
    return () => changes.disconnect();
  },
};

/**
 * Whether this page ever leaves items undrawn, so that drawOnce has work: in the Quail app, where the browser can by
 * the stylesheet's own condition.
 */
export const maySkip = (): boolean =>
  desktopBridge()?.onAssistive !== undefined &&
  CSS.supports('content-visibility', 'auto') &&
  CSS.supports('overflow-anchor', 'auto');

/** Marks an item at rest that is to be drawn all the same: the stylesheet leaves it out of its rule. */
export const DRAWING = 'data-drawing';

/** How many items are drawn at a time: about 10 ms of work for messages with code and tables. */
const BATCH = 12;

/** How long, in ms, a busy page may put off the next batch. */
const LATEST_MS = 500;

/**
 * How long, in ms, after the reader's last wheel, key or press the next batch waits. Heights that change under a
 * scroll cut it short, and a key typed should find the page free.
 */
const QUIET_MS = 200;

const READER_ACTS = ['wheel', 'keydown', 'pointerdown', 'touchmove'];

/** When the drawing is done: the browser's idle time and its frames. The tests pass their own. */
export interface DrawClock {
  idle(fn: () => void): void;
  frame(fn: () => void): void;
  stop?(): void;
}

/** The page's own idle time, once the reader has been quiet for QUIET_MS. */
function browserClock(): DrawClock {
  let actedAt = Number.NEGATIVE_INFINITY;
  const acted = () => {
    actedAt = performance.now();
  };
  for (const type of READER_ACTS) window.addEventListener(type, acted, { capture: true, passive: true });
  const idle = (fn: () => void) => {
    const quietIn = actedAt + QUIET_MS - performance.now();
    if (quietIn > 0) setTimeout(() => idle(fn), quietIn);
    else requestIdleCallback(() => (performance.now() - actedAt < QUIET_MS ? idle(fn) : fn()), { timeout: LATEST_MS });
  };
  return {
    idle,
    frame: (fn) => requestAnimationFrame(fn),
    stop: () => {
      for (const type of READER_ACTS) window.removeEventListener(type, acted, { capture: true });
    },
  };
}

/**
 * Notes where the reader is before items above change height, and returns the way to put them back there at once. The
 * browser keeps the place itself (overflow-anchor), but not at the conversation's end, where Astryx turns that off,
 * nor in the first moments after the reader leaves it: one who started up from the end as items were drawn was thrown
 * 566px, measured, and a page left at its end showed one frame as far off.
 */
export function holdPlace(list: Element): () => void {
  const scroller = scrollerOf(list);
  if (!scroller) return () => {};
  const { top } = scroller.getBoundingClientRect();
  const inView = [...list.children].findLast((item) => item.getBoundingClientRect().top <= top);
  if (!inView) return () => {};
  const was = inView.getBoundingClientRect().top;
  return () => {
    const moved = inView.getBoundingClientRect().top - was;
    if (moved !== 0) scroller.scrollTop += moved;
  };
}

/** The box that scrolls `el`. */
function scrollerOf(el: Element): Element | undefined {
  for (let box = el.parentElement; box; box = box.parentElement)
    if (/auto|scroll/.test(getComputedStyle(box).overflowY)) return box;
  return undefined;
}

/**
 * Draws each item at rest once, a few at a time while the page is idle, the newest first; `wake` looks for new ones.
 * An item never drawn has only a guessed height, so the scrollbar and a jump to it would be off; once drawn it keeps
 * its own, on screen or off. (It gains a screen reader nothing: that is what the gate is for.) Nothing is done while
 * the gate is shut, and what is left is drawn once it opens.
 */
export function drawOnce(
  list: Element,
  gate: SkipGate = pageGate,
  clock: DrawClock = browserClock(),
  hold: (list: Element) => () => void = holdPlace,
): { wake(): void; stop(): void } {
  const drawn = new WeakSet<Element>();
  let isDrawing = false;
  let stopped = false;
  const undrawn = () => [...list.querySelectorAll(':scope > [data-rests]')].filter((item) => !drawn.has(item));
  const next = () => {
    const batch = stopped || !gate.isOpen() ? [] : undrawn().slice(-BATCH);
    isDrawing = batch.length > 0;
    if (!isDrawing) return;
    const putBack = hold(list);
    for (const item of batch) {
      drawn.add(item);
      item.setAttribute(DRAWING, '');
    }
    putBack();
    // The first frame draws them, and the browser has noted their heights by the second.
    clock.frame(() =>
      clock.frame(() => {
        for (const item of batch) item.removeAttribute(DRAWING);
        clock.idle(next);
      }),
    );
  };
  const wake = () => {
    if (isDrawing || stopped || !gate.isOpen()) return;
    isDrawing = true;
    clock.idle(next);
  };
  const unfollow = gate.follow(wake);
  return {
    wake,
    stop() {
      stopped = true;
      unfollow();
      clock.stop?.();
    },
  };
}
