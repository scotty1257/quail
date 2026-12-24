/**
 * Telling Python's `...` body (a Protocol method, an @overload, an empty exception class) from a `...` that stands in
 * for code the model left out. Both are a line of three dots, and the edit tools refuse the second (#369).
 */

const HEADER = /^\s*(?:async\s+def|def|class)\s+\w/;
const DOCSTRING = /^[rRuU]?("""|''')(?:(?!\1)[\s\S])*\1$|^[rRuU]?(["'])(?:\\.|(?!\2)[^\\\n])*\2$/;
/** What follows a header with no code in its body, so a `...` there loses nothing. */
const EMPTY_BODY = /^\s*(?:[rRuU]?("""|''')(?:(?!\1).)*\1\s*)?(?:\.{3}|pass\b|raise NotImplementedError\b)/;

const indentWidth = (l: string) => l.length - l.trimStart().length;
const squashed = (s: string) => s.replace(/\s+/g, ' ').trim();

/** How many times `text` has `header` with code in its body. */
const realBodies = (text: string, header: string) =>
  squashed(text)
    .split(squashed(header))
    .slice(1)
    .filter((body) => !EMPTY_BODY.test(body)).length;

/** The line on which the def or class header that starts at `start` ends with its colon, or undefined. */
function headerEnd(lines: string[], start: number): number | undefined {
  let depth = 0;
  for (let i = start; i < lines.length; i++) {
    const code = lines[i].replace(/(["'])(?:\\.|(?!\1)[^\\])*\1/g, "''").replace(/#.*/, '');
    depth += (code.match(/[([{]/g)?.length ?? 0) - (code.match(/[)\]}]/g)?.length ?? 0);
    if (depth <= 0) return /:\s*$/.test(code) ? i : undefined;
  }
}

/**
 * Whether the `...` on line `at` of some Python is the whole body of a def or class, a docstring aside. Not when
 * `oldText`, which `lines` replace, has code under that header that `lines` don't: then the dots stand for that code.
 */
export function isStubBody(lines: string[], at: number, oldText: string): boolean {
  const width = indentWidth(lines[at]);
  const next = lines.slice(at + 1).find((l) => l.trim() !== '');
  if (next !== undefined && indentWidth(next) >= width) return false;
  const start = lines.findLastIndex((l, i) => i < at && HEADER.test(l) && indentWidth(l) < width);
  if (start < 0) return false;
  const end = headerEnd(lines.slice(0, at), start);
  if (end === undefined) return false;
  const above = lines
    .slice(end + 1, at)
    .join('\n')
    .trim();
  if (above && !DOCSTRING.test(above)) return false;
  const header = lines.slice(start, end + 1).join('\n');
  return realBodies(oldText, header) <= realBodies(lines.join('\n'), header);
}
