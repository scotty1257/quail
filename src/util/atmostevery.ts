/**
 * Runs `act` soon after it is asked for: once for all who ask meanwhile, and at most once in `ms`. Never at once, since
 * whoever asks may be in the middle of something, such as a transaction. `end` ends it for good. Its timer keeps no
 * process alive.
 */
export function atMostEvery(ms: number, act: () => void): { ask: () => void; end: () => void } {
  let timer: NodeJS.Timeout | undefined;
  let last = 0;
  let hasEnded = false;
  const ask = () => {
    if (timer || hasEnded) return;
    // Never longer than `ms`, also when the clock was set back.
    const wait = Math.min(ms, Math.max(0, last + ms - Date.now()));
    timer = setTimeout(() => {
      timer = undefined;
      last = Date.now();
      act();
    }, wait);
    timer.unref();
  };
  const end = () => {
    hasEnded = true;
    clearTimeout(timer);
  };
  return { ask, end };
}
