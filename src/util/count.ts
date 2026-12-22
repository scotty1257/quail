/**
 * A count with its noun, singular for one: "1 line", "12 lines", "1 match". `many` is for a noun that does more than
 * take an s. `more` marks a count that stopped early ("200+ matches"), which is never one.
 */
export function countOf(n: number, one: string, many = `${one}s`, more = false): string {
  return more ? `${n}+ ${many}` : `${n} ${n === 1 ? one : many}`;
}
