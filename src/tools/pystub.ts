/**
 * Telling Python's `...` body (a Protocol method, an @overload, an empty exception class) from a `...` that stands in
 * for code the model left out. Both are a line of three dots, and the edit tools refuse the second (#369).
 */

/** The start of a def or class header: what it is, and its name. */
const HEADER = /^\s*(?:async\s+)?(def|class)\s+(\w+)/;
/** A docstring at the start of a body. */
const DOCSTRING = /^\s*[rRuU]?(?:("""|''')(?:(?!\1)[\s\S])*\1|(["'])(?:\\.|(?!\2)[^\\\n])*\2)/;
/** What a body without code holds, its docstring aside, so a `...` in its place loses nothing. */
const NO_CODE = /^\s*(?:$|\.{3}|pass\b|raise NotImplementedError\b)/;

const indentWidth = (l: string) => l.length - l.trimStart().length;

/** Where the def or class header that starts at line `start` ends: after its colon, on `line`, before `rest`. */
function headerEnd(lines: string[], start: number): { line: number; rest: string } | undefined {
  let depth = 0;
  for (let line = start; line < lines.length; line++) {
    const code = lines[line].replace(/(["'])(?:\\.|(?!\1)[^\\])*\1/g, "''").replace(/#.*/, '');
    for (const { 0: mark, index } of code.matchAll(/[([{)\]}:]/g)) {
      if (mark === ':' && depth === 0) return { line, rest: code.slice(index + 1).trim() };
      if (mark !== ':') depth += '([{'.includes(mark) ? 1 : -1;
    }
  }
}

/** Whether the def or class whose header starts at line `start` has code in its body: more than a docstring or `...`. */
function hasCode(lines: string[], start: number): boolean {
  const end = headerEnd(lines, start);
  if (!end) return false;
  if (end.rest) return !NO_CODE.test(end.rest);
  const after = lines.slice(end.line + 1);
  const out = after.findIndex((l) => l.trim() !== '' && indentWidth(l) <= indentWidth(lines[start]));
  const body = after.slice(0, out < 0 ? undefined : out).join('\n');
  return !NO_CODE.test(body.replace(DOCSTRING, ''));
}

/**
 * How many defs, or classes, called `name` have code in their body. Only the kind and the name count: a function that
 * is given another parameter, a return type or `async` is still the same one.
 */
const realBodies = (lines: string[], kind: string, name: string) =>
  lines.filter((l, i) => {
    const header = HEADER.exec(l);
    return header?.[1] === kind && header[2] === name && hasCode(lines, i);
  }).length;

/**
 * Whether the `...` on line `at` of some Python is the whole body of a def or class, a docstring aside. Not when
 * `oldText`, which `lines` replace, has code in a def or class of that name that `lines` don't: then the dots stand for
 * that code.
 */
export function isStubBody(lines: string[], at: number, oldText: string): boolean {
  const width = indentWidth(lines[at]);
  const next = lines.slice(at + 1).find((l) => l.trim() !== '');
  if (next !== undefined && indentWidth(next) >= width) return false;
  const start = lines.findLastIndex((l, i) => i < at && HEADER.test(l) && indentWidth(l) < width);
  if (start < 0) return false;
  const end = headerEnd(lines.slice(0, at), start);
  if (!end || end.rest) return false;
  const above = lines.slice(end.line + 1, at).join('\n');
  if (above.replace(DOCSTRING, '').trim()) return false;
  const [, kind, name] = HEADER.exec(lines[start])!;
  return realBodies(oldText.split(/\r?\n/), kind, name) <= realBodies(lines, kind, name);
}
