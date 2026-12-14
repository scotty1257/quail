import { type ReactNode, useEffect, useState } from 'react';
import { FRAME_MS, verbAt } from '../../../src/art/motion';
import { FlowSpinner } from '../pixel/FlowSpinner';
import { FlowText } from '../pixel/FlowText';
import { useFrame } from '../pixel/frame';

/**
 * The line shown while quail works, as the terminal draws it: the braille spinner and a bird word ("Pecking…"), both
 * flowing through the twilight gradient. The word starts at `seed` (busySeed) and moves on every few seconds while
 * the line stays up. A screen reader hears each word once; the spinner and the coloured letters are hidden from it.
 */
export function BusyLine({ seed }: { seed: number }): ReactNode {
  const frame = useFrame(FRAME_MS);
  const [shownAt] = useState(() => Date.now());
  return (
    <p className="busy-line" role="status">
      <FlowSpinner frame={frame} /> <FlowText text={`${verbAt(seed, Date.now() - shownAt)}…`} frame={frame} />
    </p>
  );
}

/**
 * Draws its children only once it has been on the page for `ms`. The busy line is held this way after an answer's
 * last word (see busyLineState): it never flashes before a turn that ends at once, and it does appear when a Stop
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
