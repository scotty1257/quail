/*
 * What a regular expression could match, for a name of which only the start is known: JavaScript can only say whether it
 * matches a whole text.
 */

/** The pieces of a pattern: an escape, a class, the start of a group, how often, or one character. */
const PIECE =
  /\\(?:u\{[^}]*\}|u[\da-f]{4}|x[\da-f]{2}|c[a-z]|k<[^>]*>|p\{[^}]*\}|\d+|[\s\S])|\[(?:\\[\s\S]|[^\]\\])*\]|\(\?(?:[a-z-]*:|[=!]|<[=!]|<[^>]*>)|[*+?]\??|\{\d+(?:,\d*)?\}\??|[\s\S]/gi;

const pieces = (pattern: string): string[] => pattern.match(PIECE) ?? [];

const opensGroup = (piece: string) => piece === '(' || piece.startsWith('(?');

/** The alternatives of `pattern`, a valid one: `a|(b|c)` has two. Empty ones are left out. */
export function alternatives(pattern: string): string[] {
  const out = [''];
  let depth = 0;
  for (const piece of pieces(pattern)) {
    if (opensGroup(piece)) depth++;
    else if (piece === ')') depth--;
    if (piece === '|' && depth === 0) out.push('');
    else out[out.length - 1] += piece;
  }
  return out.filter(Boolean);
}

/**
 * Whether `pattern`, a valid one, could match some text that begins with `start`: `fs_(read|write)` could from `fs_`.
 * When in doubt it says it could: for a \b past the start, or a kind of piece it doesn't know.
 */
export function matchesFrom(pattern: string, start: string): boolean {
  try {
    return new RegExp(`^(?:${openEnded(pattern)})$`).test(start);
  } catch {
    return true;
  }
}

/**
 * `pattern` changed so that the text may end before the pattern does: each piece that takes a character may find the end
 * instead, so `ab` becomes `(?:a|$)(?:b|$)`. What a (?!…) or (?<=…) looks for stays as it is.
 */
function openEnded(pattern: string): string {
  let kept = 0; // how many groups are open since one that stays as it is
  return pieces(pattern)
    .map((piece) => {
      if (kept || /^\(\?(?:!|<[=!])/.test(piece)) {
        if (opensGroup(piece)) kept++;
        else if (piece === ')') kept--;
        return piece;
      }
      const takesNone = opensGroup(piece) || /^(?:[)|^$]|[*+?]\??|\{\d.*)$/.test(piece);
      return takesNone ? piece : `(?:${piece}|$)`;
    })
    .join('');
}
