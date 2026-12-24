/**
 * A count with its noun, singular for one: "1 line", "12 lines", "1 match". `many` is for a noun that does more than
 * take an s. `more` marks a count that stopped early ("200+ matches"), which is never one.
 */
export function countOf(n: number, one: string, many = `${one}s`, more = false): string {
  return more ? `${n}+ ${many}` : `${n} ${n === 1 ? one : many}`;
}

/** The first `max` lines and, when that isn't all of them, a last line with how many more there are: "… and 4 more notes". */
export function firstLines(lines: string[], max: number, one: string, many = `${one}s`): string[] {
  const left = lines.length - max;
  return left > 0 ? [...lines.slice(0, max), `… and ${left} more ${left === 1 ? one : many}`] : lines;
}
