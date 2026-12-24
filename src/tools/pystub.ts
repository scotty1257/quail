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

/** A def or class in some Python: the line it starts on, what it is, its name, and the name of the one it is in. */
type Header = { at: number; kind: string; name: string; inside: string | undefined };

/** The defs and classes in `lines`, in order. */
function headersIn(lines: string[]): Header[] {
  const headers: Header[] = [];
  const open: { width: number; name: string }[] = [];
  for (const [at, line] of lines.entries()) {
    const [, kind, name] = HEADER.exec(line) ?? [];
    if (!name) continue;
    const width = indentWidth(line);
    while (open.length && open.at(-1)!.width >= width) open.pop();
    headers.push({ at, kind, name, inside: open.at(-1)?.name });
    open.push({ width, name });
  }
  return headers;
}

/** Tells whether another def or class is of the same kind and has the same name. */
const isSame = (a: Header) => (b: Header) => a.kind === b.kind && a.name === b.name;

/**
 * Whether the def or class `stub` of `lines`, whose body is `...`, had code in `oldLines`. Only the kind and the name
 * count: a function that is given another parameter, a return type or `async` is still the same one. A new name is
 * taken for a new name of an old one when more of them with code are gone from the same class, or from outside any,
 * than there are new ones with code. The class can have a new name as well.
 */
function hadCode(stub: Header, lines: string[], oldLines: string[]): boolean {
  const [old, now] = [headersIn(oldLines), headersIn(lines)];
  const isCode = (h: Header) => hasCode(lines, h.at);
  const wasCode = (h: Header) => hasCode(oldLines, h.at);
  const namesakes = old.filter(isSame(stub));
  if (namesakes.length) return namesakes.filter(wasCode).length > now.filter(isSame(stub)).filter(isCode).length;
  const isInBoth = (name: string) => [old, now].every((headers) => headers.some((h) => h.name === name));
  // A class that only one of the texts has may be the other's under a new name, so all of those count as one place.
  const placeOf = ({ inside }: Header) => (inside === undefined || isInBoth(inside) ? inside : null);
  const isBeside = (h: Header) => h.kind === stub.kind && placeOf(h) === placeOf(stub);
  const gone = old.filter((h) => isBeside(h) && !now.some(isSame(h)) && wasCode(h));
  // Reading every new body for every stub would take seconds in a new file with thousands of them.
  if (gone.length === 0) return false;
  const added = now.filter((h) => isBeside(h) && !old.some(isSame(h)) && isCode(h));
  return gone.length > added.length;
}

/** The def or class whose whole body, a docstring aside, is the `...` on line `at`. */
function stubAt(lines: string[], at: number): Header | undefined {
  const width = indentWidth(lines[at]);
  const next = lines.slice(at + 1).find((l) => l.trim() !== '');
  if (next !== undefined && indentWidth(next) >= width) return undefined;
  const start = lines.findLastIndex((l, i) => i < at && HEADER.test(l) && indentWidth(l) < width);
  if (start < 0) return undefined;
  const end = headerEnd(lines.slice(0, at), start);
  if (!end || end.rest) return undefined;
  const above = lines.slice(end.line + 1, at).join('\n');
  if (above.replace(DOCSTRING, '').trim()) return undefined;
  return headersIn(lines).find((h) => h.at === start);
}

/**
 * Whether the `...` on line `at` of some Python is the whole body of a def or class. Not when that def or class has
 * code in `oldText`, which `lines` replace: then the dots stand for that code.
 */
export function isStubBody(lines: string[], at: number, oldText: string): boolean {
  const stub = stubAt(lines, at);
  return stub !== undefined && !hadCode(stub, lines, oldText.split(/\r?\n/));
}

/**
 * The name of a def or class in `newText` that isStubBody takes for an old one under a new name. It can also be a new
 * stub in an edit that removes the old one on purpose, which looks the same.
 */
export function renamedStub(newText: string, oldText: string): string | undefined {
  const [lines, oldLines] = [newText.split('\n'), oldText.split(/\r?\n/)];
  const old = headersIn(oldLines);
  const stubs = lines.flatMap((l, at) => (l.trim() === '...' ? (stubAt(lines, at) ?? []) : []));
  return stubs.find((stub) => !old.some(isSame(stub)) && hadCode(stub, lines, oldLines))?.name;
}
