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

/** How often the web's busy egg gains a speckle: the spec's 0.35 s. */
export const SPECKLE_TICK_MS = 350;

/**
 * The busy egg's cycle in speckle steps: bare, then a speckle a step, then bare again, eight steps (the spec's 2.8 s,
 * --quail-speckle-cycle in astryx.css). The egg wobbles once a cycle, near its end.
 */
export const SPECKLE_STEPS = 8;

/** How long the web's shimmer takes to sweep once across a word. */
export const SHIMMER_PASS_MS = 2200;

/**
 * The shimmer's step at the UI frame `frame` (FRAME_MS each) for a word of `length` characters, so that one pass of
 * the head (length + 8 steps, see shimmerDistance) takes SHIMMER_PASS_MS whatever the word's length.
 */
export const shimmerStep = (frame: number, length: number): number =>
  Math.floor((frame * FRAME_MS) / (SHIMMER_PASS_MS / (length + 8)));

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

/**
 * The words shown while quail works. Thirty-four of them, a count no small stride divides, so a seed that steps by
 * turn (see busySeed in web/src/phase.ts) visits every word before it repeats.
 */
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
  'Chirping',
  'Warbling',
  'Roosting',
  'Fledging',
  'Gliding',
  'Soaring',
  'Swooping',
  'Hopping',
  'Bobbing',
  'Perching',
  'Wading',
  'Dust-bathing',
  'Puffing up',
  'Gathering twigs',
  'Following the flock',
  'Migrating',
  'Molting',
  'Brooding',
  'Trilling',
  'Flocking',
  'Whistling',
  'Tail-flicking',
];

/** How long one busy word stays before the next takes its place, in ms: a long turn walks through several. */
export const VERB_MS = 4500;

/**
 * The busy word `elapsedMs` into a busy spell that started on word `seed`: one step along VERBS every VERB_MS,
 * wrapping round, with any integer seed (negatives too).
 */
export function verbAt(seed: number, elapsedMs: number): string {
  const i = seed + Math.floor(Math.max(0, elapsedMs) / VERB_MS);
  return VERBS[((i % VERBS.length) + VERBS.length) % VERBS.length];
}
