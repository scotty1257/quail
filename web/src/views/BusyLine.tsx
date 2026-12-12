import type { ReactNode } from 'react';
import { FRAME_MS, flowT, SPINNER } from '../../../src/art/motion';
import { busyVerb } from '../busy';
import { bandIndex } from '../pixel/bands';
import { FlowText } from '../pixel/FlowText';
import { useFrame } from '../pixel/frame';

/** The line shown while quail works: a spinner and the turn's verb, both flowing through the twilight gradient. */
export function BusyLine({ turn }: { turn: number }): ReactNode {
  const frame = useFrame(FRAME_MS);
  return (
    <p className="busy-line" role="status">
      <span aria-hidden="true" className={`tw-${bandIndex(flowT(0, 1, frame))}`}>
        {SPINNER[frame % SPINNER.length]}
      </span>{' '}
      <FlowText text={`${busyVerb(turn)}…`} frame={frame} />
    </p>
  );
}
