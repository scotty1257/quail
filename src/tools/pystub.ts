/**
 * Telling Python's `...` body (a Protocol method, an @overload, an empty exception class) from a `...` that stands in
 * for code the model left out. Both are a line of three dots, and the edit tools refuse the second (#369).
 */

import { indentWidth } from './places';

/** The start of a def or class header: what it is, and its name. */
const HEADER = /^\s*(?:async\s+)?(def|class)\s+(\w+)/;
/** The header of an exception class: its own name, or one that it is based on, says so. */
const EXCEPTION = /^\s*class\s+(?:\w*(?:Error|Exception|Warning)\b|\w+\s*\([^)]*(?:Error|Exception|Warning)\b)/;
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

/**
 * The lines of code, without their indents, in the body of the def or class whose header starts at line `start`: none
 * when it holds no more than a docstring or `...`.
 */
function codeIn(lines: string[], start: number): string[] {
  const end = headerEnd(lines, start);
  if (!end) return [];
  const after = lines.slice(end.line + 1);
  const out = after.findIndex((l) => l.trim() !== '' && indentWidth(l) <= indentWidth(lines[start]));
  const block = after.slice(0, out < 0 ? undefined : out).join('\n');
  const body = end.rest || block.replace(DOCSTRING, '');
  return NO_CODE.test(body) ? [] : body.split('\n').flatMap((l) => l.trim() || []);
}

/** A def or class in some Python: its first line, what it is, its name, the name of the one it is in, and its codeIn. */
type Header = {
  at: number;
  kind: string;
  isException: boolean;
  name: string;
  inside: string | undefined;
  code: string[];
};

/** The defs and classes in `lines`, in order. */
function headersIn(lines: string[]): Header[] {
  const headers: Header[] = [];
  const open: { width: number; name: string }[] = [];
  for (const [at, line] of lines.entries()) {
    const [, kind, name] = HEADER.exec(line) ?? [];
    if (!name) continue;
    const width = indentWidth(line);
    while (open.length && open.at(-1)!.width >= width) open.pop();
    const isException = EXCEPTION.test(line);
    headers.push({ at, kind, isException, name, inside: open.at(-1)?.name, code: codeIn(lines, at) });
    open.push({ width, name });
  }
  return headers;
}

/** How many of `headers` have code, by what they are, their name and the class they are in. */
function countCode(headers: Header[]): (h: Header) => number {
  const counts = new Map<string, number>();
  for (const h of headers) if (h.code.length) counts.set(inClass(h), (counts.get(inClass(h)) ?? 0) + 1);
  return (h) => counts.get(inClass(h)) ?? 0;
}

const inClass = (h: Header) => JSON.stringify([h.kind, h.name, h.inside]);

/**
 * The defs and classes of the `old` text whose code is gone from the text `now`. One that was moved or renamed still has
 * its code when a new one has at least half of its lines, or all of them when its own name is still there with `...`:
 * two short functions easily share a `return x`. Each new one counts for one old one, the one it shares most lines
 * with: with two alike, the code of the first would otherwise hide that the second lost its own.
 */
function withoutTheirCode(now: Header[], old: Header[]): Header[] {
  const [has, had] = [countCode(now), countCode(old)];
  const gone = new Set(old.filter((h) => h.code.length && has(h) < had(h)));
  const added = now.filter((h) => h.code.length && has(h) !== had(h));
  const ofAnyKind = (h: Header) => JSON.stringify([h.name, h.inside]);
  const stubs = new Set(now.filter((h) => !h.code.length).map(ofAnyKind));
  const kept = new Set<string>();
  /** Take the old one of this `kind` that `code`, now under `name`, comes from as kept. */
  const keep = (kind: string, name: string, code: string[]) => {
    const lines = new Set(code);
    const shared = (h: Header) => h.code.filter((l) => lines.has(l)).length;
    const isFrom = (h: Header) => shared(h) >= h.code.length / (h.name !== name && stubs.has(ofAnyKind(h)) ? 1 : 2);
    const from = [...gone].filter((h) => h.kind === kind && isFrom(h)).sort((a, b) => shared(b) - shared(a));
    const best = from.find((h) => h.name === name) ?? from[0];
    if (!best) return;
    gone.delete(best);
    for (const line of code) kept.add(line);
  };
  for (const h of added) keep(h.kind, h.name, h.code);
  // A function can also become a class, its code spread over the methods. What one of them kept is not counted again.
  const classes = added.filter((h) => h.kind === 'class');
  for (const { name, code } of classes) {
    const rest = code.filter((l) => !kept.has(l));
    keep('def', name, rest);
  }
  return [...gone];
}

/**
 * Tells for a def or class of the text `now` whose body is `...` whether the dots stand for code of the `old` text,
 * and whether that had the same name. Only the name counts: a function that is given another parameter, a return type
 * or `async` is still the same one, and one that becomes a class has lost its code all the same (#517). A new name is
 * taken for a new name of any that lost its code in the same class, or outside any. Most exceptions have no code, so a
 * new one is only taken for another exception.
 */
function codeBehind(now: Header[], old: Header[]): (stub: Header) => Stub['codeLost'] {
  const names = [now, old].map((headers) => new Set(headers.map((h) => h.name)));
  const isInBoth = (name: string) => names.every((n) => n.has(name));
  // A class that only one of the texts has may be the other's under a new name, so all of those count as one place.
  const inPlace = (what: string, { inside }: Header) =>
    JSON.stringify([what, inside && isInBoth(inside) ? inside : !!inside]);
  const lost = withoutTheirCode(now, old);
  /** Whether a class is gone but its functions are not: they were taken out of it, and no function stands for it. */
  const isTakenApart = ({ kind, name }: Header) => {
    const functions = old.filter((h) => h.inside === name && h.code.length);
    return kind === 'class' && functions.length > 0 && !functions.some((h) => lost.includes(h));
  };
  const lostInClass = new Set(lost.map(inClass));
  const lostNames = new Set(lost.map((h) => h.name));
  /** The places where `gone` lost code, once for each kind of stub that can stand for it. */
  const placesOf = (gone: Header[]) =>
    new Set(gone.flatMap((h) => (isTakenApart(h) ? ['class'] : ['class', 'def']).map((kind) => inPlace(kind, h))));
  const lostInPlace = placesOf(lost);
  const lostExceptions = placesOf(lost.filter((h) => h.isException));
  const wasInClass = new Set(old.map(inClass));
  const wasStub = new Set(old.filter((h) => !h.code.length).map((h) => inPlace(h.name, h)));
  return (stub) => {
    // One that was there before is only asked about its own code: another of the same name can go with its code.
    if (wasInClass.has(inClass(stub))) return lostInClass.has(inClass(stub)) ? 'same name' : undefined;
    if (lostNames.has(stub.name)) return 'same name';
    // It had no code before either, in a class that has another name now.
    if (wasStub.has(inPlace(stub.name, stub))) return undefined;
    const places = stub.isException ? lostExceptions : lostInPlace;
    return places.has(inPlace(stub.kind, stub)) ? 'other name' : undefined;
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
  if (!newText.includes('...')) return new Map();
  const [lines, oldLines] = [newText, oldText].map((text) => text.split(/\r?\n/));
  const now = headersIn(lines);
  const codeOf = codeBehind(now, headersIn(oldLines));
  const stubs = new Map<number, Stub>();
  for (const [at, line] of lines.entries()) {
    const stub = line.trim() === '...' ? stubAt(lines, now, at) : undefined;
    if (stub) stubs.set(at, { name: stub.name, codeLost: codeOf(stub) });
  }
  // The dots can also stand after the colon: `def f(x) -> int: ...`.
  for (const header of now) {
    const end = headerEnd(lines, header.at);
    if (end?.rest === '...') stubs.set(end.line, { name: header.name, codeLost: codeOf(header) });
  }
  return stubs;
}
