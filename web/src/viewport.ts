/** The CSS height for a visual viewport height, or undefined when the browser reports none. */
export function viewportHeight(height: number | undefined): string | undefined {
  return height === undefined ? undefined : `${height}px`;
}

/** A touch screen: focusing a text field there raises the keyboard over half the page before anything is read. */
export function coarsePointer(): boolean {
  return typeof matchMedia === 'function' && matchMedia('(pointer: coarse)').matches;
}

/** What the page reads of the window to tell whether an on-screen keyboard is up. */
export interface ViewportReading {
  /** The layout viewport's height (window.innerHeight), which a phone's keyboard does not shrink. */
  layoutHeight: number;
  /** The visual viewport's height, which the keyboard does shrink, and so does zooming in. */
  visualHeight: number;
  /** The visual viewport's scale: 1 at rest, more while pinch-zoomed in. */
  scale: number;
  /** Whether the pointer is a finger (`pointer: coarse`): a mouse never meets an on-screen keyboard. */
  coarse: boolean;
}

/**
 * How much shorter than the layout viewport the visual one must be for a keyboard to be the likely cause. A phone's
 * keyboard takes about 300px; a toolbar that hides as the page scrolls takes well under 100.
 */
export const KEYBOARD_GAP_PX = 150;

/**
 * The visual viewport height, in CSS pixels, under which the composer folds while a keyboard is up: a phone has a few
 * hundred pixels left then (a 390×844 phone about 420, the smallest about 360), where the status row would cut a
 * docked approval's buttons off. A tablet with its keyboard up still has room for it.
 */
export const SHORT_VIEWPORT_PX = 560;

/** Past rounding, the visual viewport's scale when pinch-zoomed in. */
const ZOOMED_SCALE = 1.01;

/**
 * Whether the composer folds for an on-screen keyboard: under a finger, at rest (not zoomed in, which shrinks the
 * visual viewport as a keyboard does), with the visual viewport clearly shorter than the layout one and short on its
 * own. A short window without a keyboard (a phone on its side, a small phone's browser) has the two the same height,
 * so it keeps its status row.
 */
export function keyboardFold(v: ViewportReading): boolean {
  return (
    v.coarse &&
    v.scale < ZOOMED_SCALE &&
    v.layoutHeight - v.visualHeight > KEYBOARD_GAP_PX &&
    v.visualHeight < SHORT_VIEWPORT_PX
  );
}

let folded = false;
const watchers = new Set<() => void>();

/** Whether the composer is folded for a keyboard now (keyboardFold), as trackViewport last read it. */
export function isKeyboardFold(): boolean {
  return folded;
}

/** Calls `fn` each time the fold changes, for useSyncExternalStore; returns a function that stops it. */
export function watchKeyboardFold(fn: () => void): () => void {
  watchers.add(fn);
  return () => {
    watchers.delete(fn);
  };
}

/**
 * Keeps --viewport-height at the visual viewport's height, so the composer stays above a phone's on-screen keyboard
 * (100dvh does not shrink for it), and marks the page data-keyboard-up while the composer folds for it
 * (keyboardFold), which a media query can't tell: iOS shrinks the visual viewport for the keyboard, not the layout
 * one. Returns a function that stops tracking; does nothing where visualViewport is missing. It sets a custom property
 * through the CSSOM, which the CSP (style-src 'self') allows.
 */
export function trackViewport(): () => void {
  const viewport = window.visualViewport;
  if (!viewport) return () => {};
  const update = () => {
    const height = viewportHeight(viewport.height);
    const root = document.documentElement;
    if (height) root.style.setProperty('--viewport-height', height);
    const fold = keyboardFold({
      layoutHeight: window.innerHeight,
      visualHeight: viewport.height,
      scale: viewport.scale,
      coarse: window.matchMedia('(pointer: coarse)').matches,
    });
    root.toggleAttribute('data-keyboard-up', fold);
    if (fold === folded) return;
    folded = fold;
    for (const fn of watchers) fn();
  };
  update();
  viewport.addEventListener('resize', update);
  return () => viewport.removeEventListener('resize', update);
}

/**
 * The part of the conversation's scroller that floats the dock: ChatLayout keeps the dock in a child of its own,
 * stuck to the scroller's foot (position: sticky). Undefined when `dock` is not under `scroller`.
 */
export function floatingDock(scroller: Node, dock: Node): Node | undefined {
  for (let n: Node | null = dock; n; n = n.parentNode) if (n.parentNode === scroller) return n;
  return undefined;
}

/**
 * Keeps --quail-dock-height on `conversation` at the height of `box`, the floating dock (floatingDock), so what the
 * keyboard focuses in the transcript is scrolled clear of the composer and any card docked on it (app.css gives the
 * transcript's items that much scroll-margin at their end). The dock floats over the transcript, so an item under it
 * counted as in view, and Tab left its focus ring hidden there. Returns a function that stops measuring and drops the
 * property; does nothing where ResizeObserver is missing. It sets a custom property through the CSSOM, which the CSP
 * (style-src 'self') allows.
 *
 * The height is written in whole pixels and only when it changes: the property is inherited by the whole transcript,
 * so each write restyles it, and the dock resizes on every frame of a card's fold and every new line in the box.
 */
export function trackDockHeight(conversation: HTMLElement, box: Element): () => void {
  if (typeof ResizeObserver === 'undefined') return () => {};
  let written: number | undefined;
  const write = () => {
    const height = Math.round(box.getBoundingClientRect().height);
    if (height === written) return;
    written = height;
    conversation.style.setProperty('--quail-dock-height', `${height}px`);
  };
  const observer = new ResizeObserver(write);
  observer.observe(box);
  write();
  return () => {
    observer.disconnect();
    conversation.style.removeProperty('--quail-dock-height');
  };
}
