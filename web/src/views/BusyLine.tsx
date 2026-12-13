import { Spinner } from '@astryxdesign/core/Spinner';
import type { ReactNode } from 'react';

/** The line shown while quail works: a small spinner, "Working" and which turn of the conversation it is on. */
export function BusyLine({ turn }: { turn: number }): ReactNode {
  return (
    <p className="busy-line" role="status">
      <Spinner size="sm" aria-label="Working" />
      <span>{turn > 0 ? `Working · turn ${turn}` : 'Working'}</span>
    </p>
  );
}
