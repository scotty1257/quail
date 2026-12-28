import { setImmediate as nextTurn } from 'node:timers/promises';

/** The clock of the keeper (KeeperParts.now and .after), which stands still until a test moves it on. */
export interface FakeClock {
  now(): number;
  /** Calls `fn` once, when `ms` have passed. Gives back what calls it off. */
  after(ms: number, fn: () => void): () => void;
  /** Lets `ms` pass, and what falls due in them happen in its order. What each one started goes on before the next. */
  advance(ms: number): Promise<void>;
}

export function fakeClock(start = Date.UTC(2026, 11, 28, 9)): FakeClock {
  let time = start;
  let timers: { at: number; fn: () => void }[] = [];
  /** The next timer up to `end`; of two for the same moment the one that was set first. */
  const nextUpTo = (end: number) => timers.filter((t) => t.at <= end).sort((a, b) => a.at - b.at)[0];

  return {
    now: () => time,
    after(ms, fn) {
      const timer = { at: time + ms, fn };
      timers.push(timer);
      return () => {
        timers = timers.filter((t) => t !== timer);
      };
    },
    async advance(ms) {
      const end = time + ms;
      for (let next = nextUpTo(end); next; next = nextUpTo(end)) {
        const { at, fn } = next;
        timers = timers.filter((t) => t !== next);
        time = Math.max(time, at);
        fn();
        await nextTurn();
      }
      time = end;
    },
  };
}
