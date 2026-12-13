import { flowT, SPINNER } from '../../../src/art/motion';
import { bandIndex } from './bands';

/**
 * The terminal's braille spinner at an animation frame, in the twilight band its one cell flows through. With a
 * `label` it is a progress indicator named for a screen reader (a running tool), its glyph hidden inside as Astryx's
 * Spinner hides its drawing, so only the name is announced; without one it is decoration beside words that say the
 * same (the busy line).
 */
export function FlowSpinner({ frame, label }: { frame: number; label?: string }) {
  const className = `flow-spinner tw-${bandIndex(flowT(0, 1, frame))}`;
  const glyph = SPINNER[frame % SPINNER.length];
  return label ? (
    <span role="progressbar" aria-label={label} className={className}>
      <span aria-hidden="true">{glyph}</span>
    </span>
  ) : (
    <span aria-hidden="true" className={className}>
      {glyph}
    </span>
  );
}
