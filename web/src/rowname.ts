import { clipToWords } from '../../src/interaction/describe';

/** How much of what a row is about its buttons say: enough to tell two rows apart, short enough to hear on each. */
const SUBJECT_CHARS = 80;

const oneLine = (text: string): string => text.replace(/\s+/g, ' ').trim();

/**
 * The accessible name of a button in a list row: the words it shows, then what the row is about ("Forget: Prefers
 * metric units."). Without it a screen reader's list of buttons says "Forget" once for every fact. The shown words come
 * first and unchanged, since voice control finds a button by them. `subject` is one of the list's rowSubjects.
 */
export const rowAction = (label: string, subject: string): string => `${label}: ${subject}`;

/**
 * What the buttons of each row in a list say it is about, no two the same: the start of its name, and only for rows
 * that share that, `more` (a date, a path), or the whole name of a row that has none. Rows still alike are numbered.
 */
export function rowSubjects(rows: readonly { name: string; more?: string }[]): string[] {
  const short = rows.map(({ name }) => clipToWords(oneLine(name), SUBJECT_CHARS));
  const shared = counted(short);
  const told = rows.map(({ name, more }, i) => {
    if (shared.get(short[i]) === 1) return short[i];
    return more ? `${short[i]}, ${more}` : oneLine(name);
  });
  const alike = counted(told);
  const seen = new Map<string, number>();
  return told.map((subject) => {
    const of = alike.get(subject) ?? 1;
    if (of === 1) return subject;
    const nth = (seen.get(subject) ?? 0) + 1;
    seen.set(subject, nth);
    return `${subject}, ${nth} of ${of}`;
  });
}

/** How many times each text is in the list. */
function counted(texts: readonly string[]): Map<string, number> {
  const counts = new Map<string, number>();
  for (const text of texts) counts.set(text, (counts.get(text) ?? 0) + 1);
  return counts;
}
