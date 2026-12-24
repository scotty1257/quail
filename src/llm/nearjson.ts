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

/**
 * Escapes in a repaired text that may be JSON's or may be backslashes of the text's own, as `\n` in `'\s\n'`: a model
 * that forgot to double one backslash may have forgotten them all.
 */
export interface Doubt {
  /** The text they are in, as the model wrote it. */
  text: string;
  escapes: string[];
  /** Too doubtful for the arguments of any tool; otherwise only for a command, where a near miss is another command. */
  anywhere: boolean;
}

/**
 * The doubt about each object read from a repaired text. Kept beside the value, because whether it matters depends on
 * the tool, and a call written as text names its tool in the same JSON.
 */
const doubts = new WeakMap<object, Doubt>();

/** The doubt about a value parseNearJson or readArguments gave, or about an object inside it. */
export const doubtIn = (value: unknown): Doubt | undefined =>
  value && typeof value === 'object' ? doubts.get(value) : undefined;

/** The one that keeps more from running. */
export const strongerDoubt = (a: Doubt | undefined, b: Doubt | undefined): Doubt | undefined =>
  b?.anywhere ? b : (a ?? b);

/** Says that `value`, and all that is in it, was read from a text with this doubt. */
export function markDoubt(value: unknown, doubt: Doubt | undefined): void {
  if (!doubt || !value || typeof value !== 'object') return;
  doubts.set(value, strongerDoubt(doubts.get(value), doubt) ?? doubt);
  for (const inner of Object.values(value)) markDoubt(inner, doubt);
}

/** What a text says, with the doubt about it: a string can't be marked. */
interface Reading {
  value: unknown;
  doubt?: Doubt;
}

/**
 * What a JSON value that its text's end cut short was going to say, `scan` having read it to there: its open string and
 * brackets are closed, and an entry that had only begun is left out. Undefined when it can't be read. To tell what it
 * was, never to run it: the last value in it is a part of one.
 */
export function parseCut(text: string, scan: JsonScan): unknown {
  const close = missing(scan);
  const whole = scan.inString ? `${text.replace(/(?<!\\)((?:\\\\)*)\\(?:u[\da-f]{0,3})?$/i, '$1')}"` : text;
  const upToLastEntry = /^[\s\S]*[,{[]/.exec(text)?.[0].replace(/,$/, '');
  for (const read of [whole, upToLastEntry ?? '']) {
    try {
      return parseNearJson(read + close);
    } catch {}
  }
  return undefined;
}

/** JSON.parse, or, when that fails, JSON.parse of the repaired text (see repairJson). Throws when both fail. */
export const parseNearJson = (text: string): unknown => readNearJson(text).value;

function readNearJson(text: string): Reading {
  try {
    return { value: JSON.parse(text) };
  } catch {
    return readRepaired(text);
  }
}

function readRepaired(text: string, o: { singleQuotes?: boolean } = {}): Reading {
  const { json, doubt } = repairJson(text, o);
  const value = JSON.parse(json);
  markDoubt(value, doubt);
  return { value, doubt };
}

/**
 * The JSON object in a reply that was asked for as JSON (a summary, a report), tolerating a code fence or stray text
 * around it and near-JSON (parseNearJson). Undefined when there is none, or when the reply was cut off inside it: not
 * even a last bracket is added, as readArguments does, because half a summary would be stored as a whole one. A
 * second object that was cut off counts too: the model had more to say than the first.
 */
export function jsonObjectIn(reply: string): Record<string, unknown> | undefined {
  const start = reply.indexOf('{');
  const end = reply.lastIndexOf('}');
  if (start < 0 || end <= start || reply.includes('{', end)) return undefined;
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
 * never closed, because its value was cut off, and finishing it would write half a file as if it were whole. Escapes
 * too doubtful for any tool are not guessed at (doubtAbout names them); doubtIn tells of those a command can't have.
 */
export function readArguments(raw: string): Record<string, unknown> | undefined {
  const { args, doubt } = argumentsIn(raw);
  return doubt?.anywhere ? undefined : args;
}

/** What keeps the raw text of a tool call's arguments from having one meaning, when it can be read at all. */
export const doubtAbout = (raw: string): Doubt | undefined => argumentsIn(raw).doubt;

function argumentsIn(raw: string): { args?: Record<string, unknown>; doubt?: Doubt } {
  const text = raw.trim();
  if (!text) return { args: {} };
  const { value, doubt } = firstRead(text, [readNearJson, readUnclosed, readRepeated, readSingleQuoted]);
  if (value === null) return { args: {} };
  if (typeof value === 'string') {
    const { args, doubt: inner } = /^\s*\{/.test(value) ? argumentsIn(value) : {};
    markDoubt(args, doubt);
    return args ? { args, doubt: strongerDoubt(inner, doubt) } : {};
  }
  return typeof value === 'object' && !Array.isArray(value) ? { args: value as Record<string, unknown>, doubt } : {};
}

/** What the first reader that can read `text` makes of it. */
function firstRead(text: string, readers: ((text: string) => Reading)[]): Reading {
  for (const read of readers) {
    try {
      return read(text);
    } catch {}
  }
  return { value: undefined };
}

function readUnclosed(text: string): Reading {
  const scan = scanFrom(0);
  scanJson(text, scan);
  return readNearJson(text + missing(scan));
}

/** The one object a text of several whole ones says: it is there twice, or beside empty ones. Throws otherwise. */
function readRepeated(text: string): Reading {
  const objects = new Map<string, unknown>();
  for (let at = 0; at < text.length; at = nextNonSpace(text, at)) {
    const end = text[at] === '{' ? jsonEnd(text, at) : -1;
    if (end < 0) throw new SyntaxError('Text that is not a whole object');
    const written = parseNearJson(text.slice(at, end)) as object;
    if (Object.keys(written).length) objects.set(JSON.stringify(written), written);
    at = end;
  }
  if (objects.size > 1) throw new SyntaxError('Several different objects');
  const value = [...objects.values()][0] ?? {};
  return { value, doubt: doubtIn(value) };
}

const readSingleQuoted = (text: string): Reading => readRepaired(text, { singleQuotes: true });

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
function repairJson(text: string, o: { singleQuotes?: boolean }): { json: string; doubt?: Doubt } {
  const word = /[A-Za-z_]\w*/y;
  const literals: Record<string, string> = { True: 'true', False: 'false', None: 'null' };
  /** The braces open here, innermost last; true for the outer one of a doubled pair, which is dropped at both ends. */
  const doubled: boolean[] = [];
  const unsure = { command: new Set<string>(), anywhere: new Set<string>() };
  let out = '';
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    // A comma with nothing but space before the closing bracket is a trailing comma: drop it.
    if (c === ',' && /[}\]]/.test(text[nextNonSpace(text, i + 1)] ?? '')) continue;
    if (c === '"' || (c === "'" && o.singleQuotes)) {
      const end = stringEnd(text, i);
      // One left open gets no closing quote, so it still doesn't parse.
      out += `"${repairString(text.slice(i + 1, end), unsure)}${end < text.length ? '"' : ''}`;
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
  const escapes = [...unsure.anywhere, ...unsure.command];
  return { json: out, ...(escapes.length ? { doubt: { text, escapes, anywhere: unsure.anywhere.size > 0 } } : {}) };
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
 * What stands after a line break or tab that a string or a regex in the text spells out (`'\n'`, `[\r\n]+`, `/\n/`),
 * and seldom at the start of a line; `//` and `/*` start a comment there. Of 363 edits of quail's own files that are
 * right but for a `\d` or `\s` not doubled, doubting every `\n` lost all, and doubting these loses 4.
 */
const AFTER_SPELLED_OUT = /^(?:\\?["'`]|[\]|)+*?{]|\/(?![/*]))/;

/**
 * The text of a string with what JSON doesn't allow in one written as it does: a raw newline, tab or other control
 * character, a bare double quote, and a backslash that starts no JSON escape. That one is the string's own (a regex's
 * `\d`, a shell's line continuation, a Windows path), and in such a string `\b`, `\f` and `\/` are too: a regex means a
 * word boundary, not a backspace. `\'` is an apostrophe, as other languages have it.
 *
 * Whoever wrote one thing as it is may have written the rest so, and then an escape JSON does have is not one. Those go
 * into `unsure`: `anywhere` for a line break or tab beside a raw line break, or beside a backslash of the string's own
 * when what follows says that it may be spelled out (AFTER_SPELLED_OUT); `command` for the rest, whose usual reading
 * does for a file or a pattern, which the owner sees before it is written. `\"` is never unsure: JSON has no other way
 * to write a quote.
 */
function repairString(body: string, unsure: { command: Set<string>; anywhere: Set<string> }): string {
  const escapes = [...body.matchAll(/\\(u[0-9a-fA-F]{4}|[\s\S])/g)].map(({ 0: all, 1: e, index }) => {
    const after = index + all.length;
    return { e, spelledOut: AFTER_SPELLED_OUT.test(body.slice(after, after + 2)) };
  });
  const ownBackslashes = escapes.some(({ e }) => e !== "'" && !JSON_ESCAPE.test(e));
  const asItIs = ownBackslashes || /[\u0000-\u001f]/.test(body);
  for (const { e, spelledOut } of escapes) {
    if (e === "'") unsure.command.add("\\'");
    else if (!asItIs || !JSON_ESCAPE.test(e) || /^["bf]$/.test(e) || (e === '/' && ownBackslashes)) continue;
    else if (/^[nrt]$/.test(e) && (body.includes('\n') || (ownBackslashes && spelledOut)))
      unsure.anywhere.add(`\\${e}`);
    else unsure.command.add(`\\${e}`);
  }
  // The quote after it may be the string's own, its backslash forgotten: then the text goes on where this one ends.
  if (escapes.at(-1)?.e === '\\' && body.endsWith('\\\\')) unsure.command.add('\\\\');
  const own = (e: string) => !JSON_ESCAPE.test(e) || (asItIs && /^[bf]$/.test(e)) || (ownBackslashes && e === '/');
  return body.replace(/\\(u[0-9a-fA-F]{4}|[\s\S])|["\u0000-\u001f]/g, (all, after?: string) => {
    if (after === undefined) return escaped(all);
    if (after === "'") return after;
    return own(after) ? `\\\\${after < ' ' ? escaped(after) : after}` : all;
  });
}
