import { useCallback, useSyncExternalStore } from 'react';

/** The frame for a time since the clock started; 0 when the owner asked for reduced motion. */
export const frameAt = (elapsedMs: number, tickMs: number, reduced: boolean): number =>
  reduced ? 0 : Math.floor(elapsedMs / tickMs);

const REDUCED = '(prefers-reduced-motion: reduce)';

/** Every animation counts from this instant, so they all run in phase. */
const START = typeof performance === 'undefined' ? 0 : performance.now();
const listeners = new Set<() => void>();
let raf: number | undefined;
let query: MediaQueryList | undefined;

const reducedMotion = (): boolean => {
  if (typeof matchMedia !== 'function') return false;
  query ??= matchMedia(REDUCED);
  return query.matches;
};

/** One requestAnimationFrame loop for the page, alive only while something subscribes. */
function loop(): void {
  for (const fn of [...listeners]) fn();
  raf = listeners.size > 0 ? requestAnimationFrame(loop) : undefined;
}

function subscribe(fn: () => void): () => void {
  listeners.add(fn);
  if (typeof requestAnimationFrame === 'function' && raf === undefined) raf = requestAnimationFrame(loop);
  reducedMotion();
  query?.addEventListener('change', fn);
  return () => {
    listeners.delete(fn);
    query?.removeEventListener('change', fn);
    if (listeners.size === 0 && raf !== undefined) {
      cancelAnimationFrame(raf);
      raf = undefined;
    }
  };
}

/**
 * The current frame of the page's shared clock at one frame per `tickMs`. Subscribers are woken every animation frame
 * but React re-renders one only when its frame number changes. 0 when `active` is false or motion is reduced.
 */
export function useFrame(tickMs: number, active = true): number {
  const snapshot = useCallback(
    () => (active ? frameAt(performance.now() - START, tickMs, reducedMotion()) : 0),
    [tickMs, active],
  );
  return useSyncExternalStore(subscribe, snapshot, () => 0);
}
