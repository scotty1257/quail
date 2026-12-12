/** Animation timing and the sequences the terminal UI and the browser both play. */

/** The UI's frame tick in ms (~8 a second): each tick redraws the frame counter that drives every animation. */
export const FRAME_MS = 120;

/** How often the banner's egg turns a step: with EGG_FRAMES (egg.ts) that is one turn every seven seconds. */
export const EGG_TICK_MS = 110;

/**
 * The gradient position of character `i` of `n` at `frame` for flowing text; `span` is how much of the gradient one
 * line shows. Cyclic.
 */
export const flowT = (i: number, n: number, frame: number, span = 0.6): number => (i / n) * span - frame * 0.04;

/** Characters from the bright band's head that the shimmer covers: a distance below this is lit. */
export const SHIMMER_WIDTH = 3;

/**
 * How far character `i` of `length` is from the shimmer band's head at `frame`; the head sweeps in from 4 left of
 * the text and wraps.
 */
export const shimmerDistance = (i: number, length: number, frame: number): number =>
  Math.abs(i - ((frame % (length + 8)) - 4));

/** The gradient position of the slowly cycling pulse colour at `frame`. Cyclic. */
export const pulseT = (frame: number): number => frame * 0.025;

/** The frames of the live-thinking star. */
export const TWINKLE = ['·', '✢', '✳', '✶', '✻', '✽', '✻', '✶', '✳', '✢'];

/** The frames of the busy spinner. */
export const SPINNER = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏'];

/** The words shown while quail works. */
export const VERBS = [
  'Pecking',
  'Foraging',
  'Scratching around',
  'Fluttering',
  'Preening',
  'Scurrying',
  'Ruffling feathers',
  'Nesting',
  'Hatching ideas',
  'Rustling through the brush',
  'Strutting',
  'Cooing',
];
