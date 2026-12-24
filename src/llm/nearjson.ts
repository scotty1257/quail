/**
 * Reading the JSON small models write: where a value ends in the text around it, and the slips that keep it from
 * parsing. A repair never makes up or completes a value.
 */

/** The index of the first non-whitespace character at or after `j` (s.length when there is none). */
export function nextNonSpace(s: string, j: number): number {
  while (j < s.length && /\s/.test(s[j])) j++;
  return j;
}

/** Where a scan of a JSON value has got to, so that it can go on when more of a streamed reply arrives. */
export interface JsonScan {
  at: number;
  /** The brackets still open, innermost last: where each is, and what would close it. */
  open: { at: number; close: '}' | ']' }[];
  inString: boolean;
}

export const scanFrom = (start: number): JsonScan => ({ at: start, open: [], inString: false });

/**
 * Markers that end a call written as text, or start the next one. JSON never holds one outside a string, so a value
 * ends there at the latest.
 */
const MARKERS = [
  '</tool_call',
  '<|/tool_call',
  '<|tool_call',
  '</function_call',
  '[/TOOL_CALLS]',
  '<tool_call',
  '<function',
];

/**
 * Scans on through a JSON value, to the index after its last bracket. A marker before that stops it too: then
 * `missing` says which brackets the model forgot. -1 while neither has arrived.
 */
export function scanJson(s: string, scan: JsonScan): number {
  for (; scan.at < s.length; scan.at++) {
    const c = s[scan.at];
    if (scan.inString) {
      if (c === '\\') scan.at++;
      else if (c === '"') scan.inString = false;
      continue;
    }
    if (c === '<' || c === '[') {
      const left = s.slice(scan.at, scan.at + 20);
      if (MARKERS.some((m) => left.startsWith(m))) return scan.at;
      if (scan.open.length && MARKERS.some((m) => m.startsWith(left))) return -1;
    }
    if (c === '"') scan.inString = true;
    else if (c === '{') scan.open.push({ at: scan.at, close: '}' });
    else if (c === '[') scan.open.push({ at: scan.at, close: ']' });
    else if (c === '}' || c === ']') {
      scan.open.pop();
      if (!scan.open.length) return ++scan.at;
    }
  }
  return -1;
}

/** The brackets a value lacks where its scan stopped; none when it closed. */
export const missing = (scan: JsonScan) =>
  scan.open
    .map((bracket) => bracket.close)
    .reverse()
    .join('');

/** The index after the bracket that closes the one at `s[start]`, or -1 when it is not closed. */
export function jsonEnd(s: string, start: number): number {
  const scan = scanFrom(start);
  const end = scanJson(s, scan);
  return scan.open.length ? -1 : end;
}

/** JSON.parse, or, when that fails, JSON.parse of the repaired text (see repairJson). Throws when both fail. */
export function parseNearJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return JSON.parse(repairJson(text));
  }
}

/**
 * The JSON object in a reply that was asked for as JSON (a summary, a report), tolerating a code fence or stray text
 * around it and near-JSON (parseNearJson). Undefined when there is none, or when the reply was cut off inside it: not
 * even a last bracket is added, as readArguments does, because half a summary would be stored as a whole one.
 */
export function jsonObjectIn(reply: string): Record<string, unknown> | undefined {
  const start = reply.indexOf('{');
  const end = reply.lastIndexOf('}');
  if (start < 0 || end <= start) return undefined;
  try {
    return parseNearJson(reply.slice(start, end + 1)) as Record<string, unknown>;
  } catch {
    return undefined;
  }
}

/**
 * The arguments object in the raw text of a tool call, or undefined when it can't be read without guessing: the model
 * is then told, and shown what it wrote. Read here, beside near-JSON: an object in a string, a last bracket left out,
 * the same object written twice, an empty one before the real one, and Python's single quotes. A string left open is
 * never closed, because its value was cut off, and finishing it would write half a file as if it were whole.
 */
export function readArguments(raw: string): Record<string, unknown> | undefined {
  const text = raw.trim();
  if (!text) return {};
  const value = firstRead(text, [parseNearJson, parseUnclosed, parseRepeated, parseSingleQuoted]);
  if (value === null) return {};
  if (typeof value === 'string') return /^\s*\{/.test(value) ? readArguments(value) : undefined;
  return typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}

/** What the first reader that can read `text` makes of it. */
function firstRead(text: string, readers: ((text: string) => unknown)[]): unknown {
  for (const read of readers) {
    try {
      return read(text);
    } catch {}
  }
  return undefined;
}

function parseUnclosed(text: string): unknown {
  const scan = scanFrom(0);
  scanJson(text, scan);
  return parseNearJson(text + missing(scan));
}

/** The one object a text of several whole ones says: it is there twice, or beside empty ones. Throws otherwise. */
function parseRepeated(text: string): unknown {
  const objects = new Map<string, unknown>();
  for (let at = 0; at < text.length; at = nextNonSpace(text, at)) {
    const end = text[at] === '{' ? jsonEnd(text, at) : -1;
    if (end < 0) throw new SyntaxError('Text that is not a whole object');
    const written = parseNearJson(text.slice(at, end)) as object;
    if (Object.keys(written).length) objects.set(JSON.stringify(written), written);
    at = end;
  }
  if (objects.size > 1) throw new SyntaxError('Several different objects');
  return [...objects.values()][0] ?? {};
}

const parseSingleQuoted = (text: string): unknown => JSON.parse(repairJson(text, { singleQuotes: true }));

/** A control character as JSON writes it inside a string: a newline as `\n`. */
const escaped = (c: string) => JSON.stringify(c).slice(1, -1);

/**
 * Turns the near-JSON small models write into JSON: a comma before `}` or `]`, Python's True/False/None, braces
 * doubled as a template escapes them (`{{"name": …}}`), and the slips repairString knows. Other text inside double
 * quotes is copied untouched, so `"x, }"` stays as written.
 *
 * `singleQuotes` reads strings in single quotes too, as Python prints them. Only for the arguments of a native call:
 * ToolCallFilter holds back an object in a reply's text only when its first key is double-quoted, so a single-quoted
 * call would show on screen and then run.
 */
function repairJson(text: string, o: { singleQuotes?: boolean } = {}): string {
  const word = /[A-Za-z_]\w*/y;
  const literals: Record<string, string> = { True: 'true', False: 'false', None: 'null' };
  /** The braces open here, innermost last; true for the outer one of a doubled pair, which is dropped at both ends. */
  const doubled: boolean[] = [];
  let out = '';
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    // A comma with nothing but space before the closing bracket is a trailing comma: drop it.
    if (c === ',' && /[}\]]/.test(text[nextNonSpace(text, i + 1)] ?? '')) continue;
    if (c === '"' || (c === "'" && o.singleQuotes)) {
      const end = stringEnd(text, i);
      // One left open gets no closing quote, so it still doesn't parse.
      out += `"${repairString(text.slice(i + 1, end))}${end < text.length ? '"' : ''}`;
      i = end;
    } else if (/[A-Za-z_]/.test(c)) {
      word.lastIndex = i;
      const w = word.exec(text)?.[0] ?? c;
      out += literals[w] ?? w;
      i += w.length - 1;
    } else if (c === '{') {
      doubled.push(text[nextNonSpace(text, i + 1)] === '{');
      if (!doubled.at(-1)) out += c;
    } else if (c !== '}' || !doubled.pop()) {
      out += c;
    }
  }
  return out;
}

/** The index of the quote that closes the string opened at `text[start]`; text.length when none does. */
function stringEnd(text: string, start: number): number {
  let i = start + 1;
  while (i < text.length && text[i] !== text[start]) i += text[i] === '\\' ? 2 : 1;
  return Math.min(i, text.length);
}

/** An escape JSON has. */
const JSON_ESCAPE = /^(?:["\\/bfnrt]|u[0-9a-fA-F]{4})$/;

/**
 * The text of a string with what JSON doesn't allow in one written as it does: a raw newline, tab or other control
 * character, a bare double quote, and a backslash that starts no JSON escape. That one is the string's own (a regex's
 * `\d`, a shell's line continuation, a Windows path), and in such a string `\b` and `\f` are too: a regex means a word
 * boundary, not a backspace. `\'` is an apostrophe, as other languages have it.
 */
function repairString(body: string): string {
  const escapes = [...body.matchAll(/\\(u[0-9a-fA-F]{4}|[\s\S])/g)].map((m) => m[1]);
  const hasOwnBackslashes = escapes.some((e) => e !== "'" && !JSON_ESCAPE.test(e));
  return body.replace(/\\(u[0-9a-fA-F]{4}|[\s\S])|["\u0000-\u001f]/g, (all, after?: string) => {
    if (after === undefined) return escaped(all);
    if (after === "'") return after;
    if (!JSON_ESCAPE.test(after)) return `\\\\${after < ' ' ? escaped(after) : after}`;
    return hasOwnBackslashes && /[bf]/.test(after) ? `\\\\${after}` : all;
  });
}
