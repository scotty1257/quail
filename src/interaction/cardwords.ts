/**
 * The words and number rules the terminal's and the page's tool cards share. Front-end-neutral, because the page
 * imports it: no Node built-ins.
 */

import type { Cell } from './card';

/** What a zone's clock reads at `at`, to the minute, as minutes ahead of UTC. */
function utcOffset(at: number, timeZone: string): number {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone,
    hourCycle: 'h23',
    year: 'numeric',
    month: 'numeric',
    day: 'numeric',
    hour: 'numeric',
    minute: 'numeric',
  }).formatToParts(at);
  const part = (type: Intl.DateTimeFormatPartTypes) => Number(parts.find((p) => p.type === type)?.value);
  const wall = Date.UTC(part('year'), part('month') - 1, part('day'), part('hour'), part('minute'));
  // The parts have no seconds, so the moment must lose its own too, or half a minute rounds a whole one away.
  return (wall - Math.floor(at / 60_000) * 60_000) / 60_000;
}

/** How many minutes a clock in `timeZone` is ahead of one in `than` at `at`; behind is negative. */
export function minutesAhead(at: number, timeZone: string, than: string): number {
  return utcOffset(at, timeZone) - utcOffset(at, than);
}

/** A column labelled with one of these holds names that happen to be numbers. */
const NAMING_WORDS = new Set(['id', 'year', 'no', 'number', 'port', 'code', 'zip']);

/** The label's words, lower case: "userId", "user_id" and "User ID" are all user and id. */
const wordsOf = (label: string) =>
  label
    .replace(/(\p{Ll})(\p{Lu})/gu, '$1 $2')
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u);

const isYear = (v: Cell) => Number.isInteger(v) && (v as number) >= 1900 && (v as number) <= 2100;

/**
 * Whether a table column's numbers are written without thousands separators, because they are years or ids: the
 * label says so, or every number in it is a whole one from 1900 to 2100.
 */
export function isPlainNumberColumn(label: string, values: Cell[]): boolean {
  if (wordsOf(label).some((word) => NAMING_WORDS.has(word))) return true;
  const set = values.filter((v) => v !== null);
  return set.length > 0 && set.every(isYear);
}
