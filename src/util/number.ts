/**
 * A number typed on the command line: digits only, from `min` to `max`, otherwise undefined. Number() alone reads an
 * empty value as 0, and `1e3` and `0x10` as numbers nobody typed on purpose.
 */
export function wholeNumber(text: string | undefined, min: number, max = Number.MAX_SAFE_INTEGER): number | undefined {
  if (text === undefined || !/^\d+$/.test(text)) return undefined;
  const n = Number(text);
  return n >= min && n <= max ? n : undefined;
}
