import type { Cell } from './card';

/** The words that make a column of numbers names rather than amounts. */
const NAME_WORDS = new Set(['id', 'year', 'no', 'number', 'port', 'code', 'zip']);

/** A label's words, lower case: "userID" and "user_id" are both "user" and "id". */
const labelWords = (label: string): string[] =>
  label
    .replace(/([a-z])([A-Z])/g, '$1 $2')
    .toLowerCase()
    .split(/[^a-z]+/);

const isYear = (v: Cell) => Number.isInteger(v) && (v as number) >= 1900 && (v as number) <= 2100;

/**
 * Whether a numeric column holds years or ids, whose digits are never grouped: "2,026" is not a year. Told by a word of
 * the label, or by every value being a whole number from 1900 to 2100; gaps say nothing either way. The page and the
 * terminal both ask here, so a table reads the same in both.
 */
export function isPlainNumberColumn(label: string, values: Cell[]): boolean {
  if (labelWords(label).some((word) => NAME_WORDS.has(word))) return true;
  const given = values.filter((v) => v !== null);
  return given.length > 0 && given.every(isYear);
}

/** What a zone's clock reads at a moment, in whole minutes, as if it were UTC. */
function wallMinutes(at: number, timeZone: string): number {
  const parts = new Intl.DateTimeFormat('en-US', {
    year: 'numeric',
    month: 'numeric',
    day: 'numeric',
    hour: 'numeric',
    minute: 'numeric',
    hourCycle: 'h23',
    calendar: 'gregory',
    timeZone,
  }).formatToParts(at);
  const part = (type: string) => Number(parts.find((p) => p.type === type)?.value);
  return Date.UTC(part('year'), part('month') - 1, part('day'), part('hour'), part('minute')) / 60_000;
}

/**
 * How many minutes `timeZone` is ahead of `than` at a moment; negative when it is behind. Two clock readings are
 * compared by the minute, never one of them with the moment itself, whose seconds would make the difference a minute
 * short.
 */
export const minutesAhead = (at: number, timeZone: string, than: string): number =>
  wallMinutes(at, timeZone) - wallMinutes(at, than);
