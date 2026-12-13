import type { ReactNode } from 'react';
import { FRAME_MS } from '../../../src/art/motion';
import { busyVerb } from '../busy';
import { FlowSpinner } from '../pixel/FlowSpinner';
import { FlowText } from '../pixel/FlowText';
import { useFrame } from '../pixel/frame';

/**
 * The line shown while quail works, as the terminal draws it: the braille spinner and the turn's verb ("Pecking…"),
 * both flowing through the twilight gradient. A screen reader hears the verb once; the spinner and the coloured
 * letters are hidden from it.
 */
export function BusyLine({ turn }: { turn: number }): ReactNode {
  const frame = useFrame(FRAME_MS);
  return (
    <p className="busy-line" role="status">
      <FlowSpinner frame={frame} /> <FlowText text={`${busyVerb(turn)}…`} frame={frame} />
    </p>
  );
}
