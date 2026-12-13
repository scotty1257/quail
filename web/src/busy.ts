import { VERBS } from '../../src/art/motion';

/**
 * The terminal's own busy word for a turn ("Pecking", "Foraging", …), wrapping round the list and tolerating
 * negatives. The terminal picks one at random each turn; the browser picks by turn, so a redraw keeps the same word.
 */
export const busyVerb = (turn: number): string => VERBS[((turn % VERBS.length) + VERBS.length) % VERBS.length];
