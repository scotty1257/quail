/**
 * Reads a number token from a text STL, OBJ or PLY. NaN and infinities spelled out are let through (weld drops the
 * triangles that use them, as it does a binary NaN); any other word where a number belongs returns undefined, so the
 * reader can say where the file went wrong.
 */
export function parseNumber(token: string | undefined): number | undefined {
  if (token === undefined) return undefined;
  const value = Number(token);
  if (!Number.isNaN(value)) return value;
  return /^[+-]?(nan|inf(inity)?)$/i.test(token) ? Number.NaN : undefined;
}
