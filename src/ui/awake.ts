/** How often quail looks at the clock while a key may be held down, in ms. */
const TICK_MS = 25;

/** How long it goes on after a key: longer than the longest wait for a repeat that a Mac can be set to (1.8 s). */
const WATCH_MS = 2000;

/** The time quail has stood still so far, up to the last tick, in ms. */
let stood = 0;
let ticked = 0;
let watchUntil = 0;
let timer: NodeJS.Timeout | undefined;

/** The time since the start, from a clock of its own: a test moves performance.now() on without standing still. */
const uptime = () => process.uptime() * 1000;

/** What a tick at `now` is late by: quail did nothing meanwhile. */
const late = (now: number) => Math.max(0, now - ticked - 2 * TICK_MS);

function tick(): void {
  const now = uptime();
  stood += late(now);
  ticked = now;
  if (now - stood < watchUntil) return;
  clearInterval(timer);
  timer = undefined;
}

/** Notices for the next two seconds that quail stands still: called with each key. */
export function watchStill(): void {
  if (!timer) {
    ticked = uptime();
    timer = setInterval(tick, TICK_MS);
    timer.unref();
  }
  watchUntil = uptime() - stoodStill() + WATCH_MS;
}

/**
 * How long quail has stood still in all while a key may have been held down (a long redraw, a Mac short of memory, a
 * stopped process), in ms. No key is read then, so that time says nothing about whether one was let go.
 */
export function stoodStill(): number {
  return stood + (timer ? late(uptime()) : 0);
}
