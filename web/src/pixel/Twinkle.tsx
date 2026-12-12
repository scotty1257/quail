import { TWINKLE } from '../../../src/art/motion';

/** The live-thinking star at an animation frame. */
export function Twinkle({ frame }: { frame: number }) {
  return (
    <span className="twinkle" aria-hidden="true">
      {TWINKLE[frame % TWINKLE.length]}
    </span>
  );
}
