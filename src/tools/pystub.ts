/**
 * Telling Python's `...` body (a Protocol method, an @overload, an empty exception class) from a `...` that stands in
 * for code the model left out. Both are a line of three dots, and the edit tools refuse the second (#369).
 */

import { indentWidth } from './places';

/** The start of a def or class header: what it is, and its name. */
const HEADER = /^\s*(?:async\s+)?(def|class)\s+(\w+)/;
/** A docstring at the start of a body. */
const DOCSTRING = /^\s*[rRuU]?(?:("""|''')(?:(?!\1)[\s\S])*\1|(["'])(?:\\.|(?!\2)[^\\\n])*\2)/;
/** What a body without code holds, its docstring aside, so a `...` in its place loses nothing. */
const NO_CODE = /^\s*(?:$|\.{3}|pass\b|raise NotImplementedError\b)/;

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

/** A def or class in some Python: its first line, what it is, its name, the name of the one it is in, and hasCode. */
type Header = { at: number; kind: string; name: string; inside: string | undefined; isCode: boolean };

/** The defs and classes in `lines`, in order. */
function headersIn(lines: string[]): Header[] {
  const headers: Header[] = [];
  const open: { width: number; name: string }[] = [];
  for (const [at, line] of lines.entries()) {
    const [, kind, name] = HEADER.exec(line) ?? [];
    if (!name) continue;
    const width = indentWidth(line);
    while (open.length && open.at(-1)!.width >= width) open.pop();
    headers.push({ at, kind, name, inside: open.at(-1)?.name, isCode: hasCode(lines, at) });
    open.push({ width, name });
  }
  return headers;
}

/** By `keyOf`, how many more defs and classes with code there are in `old` than in `now`. */
function codeLost(now: Header[], old: Header[], keyOf: (h: Header) => string): (h: Header) => number {
  const lost = new Map<string, number>();
  const add = (headers: Header[], n: number) => {
    for (const h of headers) if (h.isCode) lost.set(keyOf(h), (lost.get(keyOf(h)) ?? 0) + n);
  };
  add(old, 1);
  add(now, -1);
  return (h) => lost.get(keyOf(h)) ?? 0;
}

/**
 * Tells for a def or class of the text `now` whose body is `...` whether the dots stand for code of the `old` text,
 * and whether that had the same name. Only the kind and the name count: a function that is given another parameter, a
 * return type or `async` is still the same one. A new name is taken for a new name of an old one when more of them with
 * code are gone from the same class, or from outside any, than there are new ones with code.
 */
function codeBehind(now: Header[], old: Header[]): (stub: Header) => Stub['codeLost'] {
  const names = [now, old].map((headers) => new Set(headers.map((h) => h.name)));
  const isInBoth = (name: string) => names.every((n) => n.has(name));
  // A class that only one of the texts has may be the other's under a new name, so all of those count as one place.
  const byPlace = ({ kind, inside }: Header) => JSON.stringify([kind, inside && isInBoth(inside) ? inside : !!inside]);
  const byName = (h: Header) => `${h.kind} ${h.name}`;
  const byClass = (h: Header) => `${byName(h)} in ${h.inside}`;
  const byNameAndPlace = (h: Header) => `${byName(h)} in ${byPlace(h)}`;
  const [lostName, lostInClass] = [byName, byClass].map((keyOf) => codeLost(now, old, keyOf));

  const [here, before] = [now, old].map((headers) => new Set(headers.map(byNameAndPlace)));
  const gone = old.filter((h) => !here.has(byNameAndPlace(h)) && lostName(h) > 0);
  const added = now.filter((h) => !before.has(byNameAndPlace(h)) && lostName(h) < 0);
  const lostInPlace = codeLost(added, gone, byPlace);

  const wasInClass = new Set(old.map(byClass));
  return (stub) => {
    // Another of the same name can go with its code, or take over the code of this one.
    if (wasInClass.has(byClass(stub))) return lostName(stub) > 0 && lostInClass(stub) > 0 ? 'same name' : undefined;
    if (lostName(stub) > 0) return 'same name';
    return lostInPlace(stub) > 0 ? 'other name' : undefined;
  };
}

/** The def or class of `headers` whose whole body, a docstring aside, is the `...` on line `at`. */
function stubAt(lines: string[], headers: Header[], at: number): Header | undefined {
  const width = indentWidth(lines[at]);
  const next = lines.slice(at + 1).find((l) => l.trim() !== '');
  if (next !== undefined && indentWidth(next) >= width) return undefined;
  const header = headers.findLast((h) => h.at < at && indentWidth(lines[h.at]) < width);
  if (!header) return undefined;
  const end = headerEnd(lines.slice(0, at), header.at);
  if (!end || end.rest) return undefined;
  const above = lines.slice(end.line + 1, at).join('\n');
  return above.replace(DOCSTRING, '').trim() ? undefined : header;
}

/**
 * A def or class whose whole body is `...`. With `codeLost`, the dots stand for code of the old text that had this name
 * or another one. With another one it can also be a new stub in an edit that removes the old code on purpose, which
 * looks the same.
 */
export type Stub = { name: string; codeLost?: 'same name' | 'other name' };

/** The stubs in the Python `newText` that is to replace `oldText`, by the line of their `...`. */
export function stubsIn(newText: string, oldText: string): Map<number, Stub> {
  const [lines, oldLines] = [newText, oldText].map((text) => text.split(/\r?\n/));
  const now = headersIn(lines);
  const codeOf = codeBehind(now, headersIn(oldLines));
  const stubs = new Map<number, Stub>();
  for (const [at, line] of lines.entries()) {
    const stub = line.trim() === '...' ? stubAt(lines, now, at) : undefined;
    if (stub) stubs.set(at, { name: stub.name, codeLost: codeOf(stub) });
  }
  return stubs;
}
