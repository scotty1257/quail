import { clipToWords } from '../../src/interaction/describe';

/** How much of what a row is about its buttons say: enough to tell two rows apart, short enough to hear on each. */
const SUBJECT_CHARS = 80;

/**
 * The accessible name of a button in a list row: the words it shows, then what the row is about ("Forget: Prefers
 * metric units."). Without it a screen reader's list of buttons says "Forget" once for every fact. The shown words come
 * first and unchanged, since voice control finds a button by them.
 */
export function rowAction(label: string, subject: string): string {
  return `${label}: ${clipToWords(subject.replace(/\s+/g, ' ').trim(), SUBJECT_CHARS)}`;
}
