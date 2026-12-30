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
 * The root's mark in the Quail app: `skipped` while items at rest may be left undrawn, `drawn` while a screen
 * reader needs them all. The stylesheet's rules and drawOnce both go by it. It is on the root in either state so that
 * the browser notes every item's height while all are drawn, and nothing moves when they no longer need be.
 */
export const OFFSCREEN = 'data-offscreen-rows';
const SKIPPED = 'skipped';
const DRAWN = 'drawn';

/**
 * Marks the root `skipped` while the app says that no screen reader is on, and only then: Chromium tells one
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

/** Whether items at rest are left undrawn now, and word of any change to that or to the items. The tests pass their own. */
export interface SkipGate {
  isOpen(): boolean;
  follow(list: Element, fn: () => void): () => void;
}

const pageGate: SkipGate = {
  isOpen: () => document.documentElement.getAttribute(OFFSCREEN) === SKIPPED,
  follow: (list, fn) => {
    const marks = new MutationObserver(fn);
    marks.observe(document.documentElement, { attributeFilter: [OFFSCREEN] });
    // An item comes to rest where it stands. Asking for new items under the list too would hear every word streamed.
    marks.observe(list, { subtree: true, attributeFilter: ['data-rests'] });
    const items = new MutationObserver(fn);
    items.observe(list, { childList: true });
    return () => {
      marks.disconnect();
      items.disconnect();
    };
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
 * How long, in ms, the page must have been still before the next batch: heights that change under a scroll cut it
 * short, and a key typed should find the page free.
 */
const QUIET_MS = 200;

const READER_ACTS = ['wheel', 'keydown', 'touchmove'];
const LETS_GO = ['pointerup', 'pointercancel', 'blur'];

/** When the drawing is done, and how the reader's place is kept through it. The tests pass their own. */
export interface DrawClock {
  idle(fn: () => void): void;
  frame(fn: () => void): void;
  /** Notes the reader's place; what it returns puts them back there. */
  hold(): () => void;
  stop?(): void;
}

/**
 * The page's own idle time, once the page has been still for QUIET_MS: no wheel or key, no button held (a dragged
 * scrollbar), and no scroll of `list` but the one that put the reader back. A key scrolls on for a while after it, and
 * Find, Jump to latest and the follower scroll too.
 */
function browserClock(list: Element): DrawClock {
  const listening = new AbortController();
  let actedAt = Number.NEGATIVE_INFINITY;
  let isHeld = false;
  /** Where the reader was put back last, whose scroll event is not theirs. */
  let putAt: number | undefined;
  const acted = () => {
    actedAt = performance.now();
  };
  const letGo = () => {
    if (isHeld) acted();
    isHeld = false;
  };
  const listen = (type: string, fn: (e: Event) => void) =>
    window.addEventListener(type, fn, { capture: true, passive: true, signal: listening.signal });
  for (const type of READER_ACTS) listen(type, acted);
  for (const type of LETS_GO)
    listen(type, (e) => {
      // An element's blur passes here on its way down; only the window's own says the app lost the focus.
      if (type !== 'blur' || e.target === window) letGo();
    });
  listen('pointerdown', () => {
    isHeld = true;
  });
  // A scrollbar let go of sends no pointerup in Chromium: the next move with no button down says so.
  listen('pointermove', (e) => {
    if ((e as PointerEvent).buttons === 0) letGo();
  });
  listen('scroll', ({ target }) => {
    if (!(target instanceof Element) || !target.contains(list)) return;
    if (putAt === undefined || Math.abs(target.scrollTop - putAt) > 1) acted();
    putAt = undefined;
  });
  const stillFor = () => (isHeld ? 0 : performance.now() - actedAt);
  const idle = (fn: () => void): void => {
    const wait = QUIET_MS - stillFor();
    if (wait > 0) setTimeout(() => idle(fn), wait);
    else requestIdleCallback(() => (stillFor() < QUIET_MS ? idle(fn) : fn()), { timeout: LATEST_MS });
  };
  return {
    idle,
    frame: (fn) => requestAnimationFrame(fn),
    hold: () =>
      holdPlace(list, (top) => {
        putAt = top;
      }),
    stop: () => listening.abort(),
  };
}

/**
 * Notes where the reader is before items above change height, and returns the way to put them back there at once, which
 * tells `onPut` the new scroll position. The browser keeps the place itself (overflow-anchor), but not at the
 * conversation's end, where Astryx turns that off, nor in the first moments after the reader leaves it: one who
 * started up from the end as items were drawn was thrown 566px, measured, and a page left at its end showed one frame
 * as far off.
 */
function holdPlace(list: Element, onPut: (top: number) => void): () => void {
  const scroller = scrollerOf(list);
  if (!scroller) return () => {};
  const { top } = scroller.getBoundingClientRect();
  const inView = [...list.children].findLast((item) => item.getBoundingClientRect().top <= top);
  if (!inView) return () => {};
  const was = inView.getBoundingClientRect().top;
  return () => {
    const moved = inView.getBoundingClientRect().top - was;
    if (moved === 0) return;
    scroller.scrollTop += moved;
    onPut(scroller.scrollTop);
  };
}

/** The box that scrolls `el`. */
function scrollerOf(el: Element): Element | undefined {
  for (let box = el.parentElement; box; box = box.parentElement)
    if (/auto|scroll/.test(getComputedStyle(box).overflowY)) return box;
  return undefined;
}

/**
 * Draws each item at rest once, a few at a time while the page is idle, the newest first, and any that come later;
 * `wake` starts it.
 * An item never drawn has only a guessed height, so the scrollbar and a jump to it would be off; once drawn it keeps
 * its own, on screen or off. (It gains a screen reader nothing: that is what the gate is for.) Nothing is done while
 * the gate is shut, and what is left is drawn once it opens.
 */
export function drawOnce(
  list: Element,
  gate: SkipGate = pageGate,
  clock: DrawClock = browserClock(list),
): { wake(): void; stop(): void } {
  const drawn = new WeakSet<Element>();
  let isDrawing = false;
  let stopped = false;
  const undrawn = () => [...list.querySelectorAll(':scope > [data-rests]')].filter((item) => !drawn.has(item));
  const next = () => {
    const batch = stopped || !gate.isOpen() ? [] : undrawn().slice(-BATCH);
    isDrawing = batch.length > 0;
    if (!isDrawing) return;
    const putBack = clock.hold();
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
  const unfollow = gate.follow(list, wake);
  return {
    wake,
    stop() {
      stopped = true;
      unfollow();
      clock.stop?.();
    },
  };
}
