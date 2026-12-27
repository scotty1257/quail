import { type ReactNode, useEffect, useState } from 'react';
import { FRAME_MS, verbAt } from '../../../src/art/motion';
import { READING_LABEL, type Reading } from '../../../src/interaction/reading';
import { Egg } from '../pixel/Egg';
import { useFrame } from '../pixel/frame';
import { Shimmer } from '../pixel/Shimmer';
import { LiveDots } from './LiveDots';
import { ReadingBar } from './ReadingBar';

/**
 * The line shown while quail works: the egg speckling in, then a bird word ("Pecking…") with a light sweeping across
 * it from muted to ink. The word starts at `seed` (the phase's busyLine, src/phase.ts) and moves on every few seconds while the line stays up.
 * A screen reader hears each word once; the egg and the lit letters are hidden from it.
 *
 * While the model reads a long prompt (`reading`) the line says so instead, and the bar follows it: outside the live
 * region, or every step of it would be announced.
 */
export function BusyLine({ seed, reading }: { seed: number; reading?: Reading }): ReactNode {
  const frame = useFrame(FRAME_MS);
  const [shownAt] = useState(() => Date.now());
  const words = reading ? READING_LABEL : `${verbAt(seed, Date.now() - shownAt)}…`;
  return (
    <>
      <p className="busy-line" role="status">
        <Egg className="egg-busy" mode="busy" /> <Shimmer text={words} frame={frame} />
      </p>
      {reading && <ReadingBar reading={reading} />}
    </>
  );
}

/** The busy line while the model writes a tool call: live thinking's dots, then what it writes ("Writing a.ts…"). */
export function DraftLine({ text }: { text: string }): ReactNode {
  return (
    <p className="draft-line" role="status">
      <LiveDots />
      <span className="activity-text" title={text}>
        {text}
      </span>
    </p>
  );
}

/**
 * Draws its children only once it has been on the page for `ms`. The busy line is held this way after an answer's
 * last word (see busyLineOf in web/src/phase.ts): it never flashes before a turn that ends at once, and it does appear when a Stop
 * hook or a check keeps the turn running.
 */
export function Held({ ms, children }: { ms: number; children?: ReactNode }): ReactNode {
  const [due, setDue] = useState(false);
  useEffect(() => {
    const timer = setTimeout(() => setDue(true), ms);
    return () => clearTimeout(timer);
  }, [ms]);
  return due ? children : null;
}
