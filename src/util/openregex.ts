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
  // \1 or \k<name> can mean a group of another alternative: apart, this one would match other names or not be valid.
  if (/\\[1-9k]/.test(pattern)) return [pattern];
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
 * instead, so `ab` becomes `(?:a|$)(?:b|$)`.
 */
function openEnded(pattern: string): string {
  const all = pieces(pattern);
  let out = '';
  for (let i = 0; i < all.length; i++) {
    const piece = all[i];
    if (/^\(\?(?:!|<[=!])/.test(piece)) {
      const end = groupEnd(all, i);
      out += openLook(all.slice(i, end + 1).join(''));
      i = end;
      continue;
    }
    const takesNone = opensGroup(piece) || /^(?:[)|^$]|[*+?]\??|\{\d.*)$/.test(piece);
    out += takesNone ? piece : `(?:${piece}|$)`;
  }
  return out;
}

/** Where the group that opens at `from` closes. */
function groupEnd(all: string[], from: number): number {
  let depth = 0;
  for (let i = from; i < all.length; i++) {
    if (opensGroup(all[i])) depth++;
    else if (all[i] === ')' && --depth === 0) return i;
  }
  return all.length - 1;
}

/**
 * A `(?!…)`, `(?<=…)` or `(?<!…)` for a text that goes on. What it looks for stays as it is, but it counts as met where
 * the rest of the text decides: a look back does at the end, and one that asks for the end itself, as `(?!.*_$)`, does
 * anywhere. So does one with a \b, a group's text or another look in it.
 */
function openLook(look: string): string {
  if (/\$|\\[b1-9k]|\(\?<?[=!]/i.test(look.slice(3))) return `(?:${look}|)`;
  return look.startsWith('(?!') ? look : `(?:${look}|$)`;
}
