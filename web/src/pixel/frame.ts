import { useCallback, useSyncExternalStore } from 'react';

/** The frame for a time since the clock started; 0 when the owner asked for reduced motion. */
export const frameAt = (elapsedMs: number, tickMs: number, reduced: boolean): number =>
  reduced ? 0 : Math.floor(elapsedMs / tickMs);

const REDUCED = '(prefers-reduced-motion: reduce)';

/** Every animation counts from this instant, so the spinners, shimmers and the egg all run in phase. */
const START = typeof performance === 'undefined' ? 0 : performance.now();
const listeners = new Set<() => void>();
let raf: number | undefined;
/** The reduced-motion query, held while anything listens so a change of preference can wake the listeners. */
let query: MediaQueryList | undefined;

const reducedMotion = (): boolean =>
  (query ?? (typeof matchMedia === 'function' ? matchMedia(REDUCED) : undefined))?.matches ?? false;

/** Wakes every listener once per animation frame; React re-renders one only when its frame number changes. */
function tick(): void {
  raf = undefined;
  for (const fn of [...listeners]) fn();
  run();
}

/** Starts the loop when something listens and motion is allowed; under reduced motion everything holds frame 0. */
function run(): void {
  if (raf !== undefined || listeners.size === 0 || reducedMotion()) return;
  if (typeof requestAnimationFrame === 'function') raf = requestAnimationFrame(tick);
}

function stop(): void {
  if (raf !== undefined) cancelAnimationFrame(raf);
  raf = undefined;
}

/** The owner turned reduced motion on or off: redraw at the right frame, and start or stop the loop to match. */
function motionChanged(): void {
  stop();
  for (const fn of [...listeners]) fn();
  run();
}

/**
 * Listens to the page's one requestAnimationFrame loop, which runs only while something listens. Returns the
 * function that stops listening; the last one to go stops the loop.
 */
export function subscribeFrame(fn: () => void): () => void {
  listeners.add(fn);
  if (listeners.size === 1 && typeof matchMedia === 'function') {
    query = matchMedia(REDUCED);
    query.addEventListener('change', motionChanged);
  }
  run();
  return () => {
    listeners.delete(fn);
    if (listeners.size > 0) return;
    stop();
    query?.removeEventListener('change', motionChanged);
    query = undefined;
  };
}

const subscribeNever = (): (() => void) => () => {};

/** The clock while `active`; otherwise a subscription that never fires, so a finished row costs nothing. */
export const frameSubscriber = (active: boolean): ((fn: () => void) => () => void) =>
  active ? subscribeFrame : subscribeNever;

/**
 * The current frame of the page's shared clock at one frame per `tickMs`. 0 when `active` is false, when motion is
 * reduced, and on the server.
 */
export function useFrame(tickMs: number, active = true): number {
  const snapshot = useCallback(
    () => (active ? frameAt(performance.now() - START, tickMs, reducedMotion()) : 0),
    [tickMs, active],
  );
  return useSyncExternalStore(frameSubscriber(active), snapshot, () => 0);
}

export const subscribeReduced = (fn: () => void): (() => void) => {
  if (typeof matchMedia !== 'function') return () => {};
  const media = matchMedia(REDUCED);
  media.addEventListener('change', fn);
  return () => media.removeEventListener('change', fn);
};

/**
 * Whether the owner asked for reduced motion, for a component that draws something other than frame 0 then. A
 * server render (a test) reads the same query, so what it renders is what a reduced-motion browser would show.
 */
export const useReducedMotion = (): boolean => useSyncExternalStore(subscribeReduced, reducedMotion, reducedMotion);
