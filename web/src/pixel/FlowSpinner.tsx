import { SPINNER } from '../../../src/art/motion';

/**
 * The terminal's braille spinner at an animation frame, in the muted text colour (app.css). With a `label` it is a
 * progress indicator named for a screen reader (a running tool), its glyph hidden inside as Astryx's Spinner hides
 * its drawing, so only the name is announced; without one it is decoration beside words that say the same.
 */
export function FlowSpinner({ frame, label }: { frame: number; label?: string }) {
  const glyph = SPINNER[frame % SPINNER.length];
  return label ? (
    <span role="progressbar" aria-label={label} className="flow-spinner">
      <span aria-hidden="true">{glyph}</span>
    </span>
  ) : (
    <span aria-hidden="true" className="flow-spinner">
      {glyph}
    </span>
  );
}
