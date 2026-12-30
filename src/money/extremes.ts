/*
 * Math.min and Math.max for numbers that come from rows: spread into a call, some 125,000 of them overflow the stack,
 * and a statement can have more.
 */

/** The smallest of them; Infinity without any. */
export function smallest(numbers: Iterable<number>): number {
  let least = Number.POSITIVE_INFINITY;
  for (const number of numbers) if (number < least) least = number;
  return least;
}

/** The largest of them; -Infinity without any. */
export function largest(numbers: Iterable<number>): number {
  let most = Number.NEGATIVE_INFINITY;
  for (const number of numbers) if (number > most) most = number;
  return most;
}
