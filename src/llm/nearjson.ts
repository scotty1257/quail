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
 * JSON.parse, or, when that fails, JSON.parse of the repaired text (see repairJson). Throws when both fail. Exported
 * for the OpenAI-compatible backend, which reads streamed tool-call arguments the same way.
 */
export function parseNearJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return JSON.parse(repairJson(text));
  }
}

/** A control character as JSON writes it inside a string: a newline as `\n`. */
const escaped = (c: string) => JSON.stringify(c).slice(1, -1);

/**
 * Turns the near-JSON small models write into JSON: a comma before `}` or `]`, Python's True/False/None, braces
 * doubled as a template escapes them (`{{"name": …}}`), and a raw newline, tab or other control character inside a
 * string, which is escaped. Other text inside double quotes is copied untouched, so `"x, }"` stays as written. Single quotes are left alone: ToolCallFilter only holds back an object whose
 * first key is double-quoted, so a single-quoted call would show on screen and then run, and swapping quotes would turn
 * an escaped apostrophe in a string into a double quote.
 */
function repairJson(text: string): string {
  const word = /[A-Za-z_]\w*/y;
  const literals: Record<string, string> = { True: 'true', False: 'false', None: 'null' };
  /** The braces open here, innermost last; true for the outer one of a doubled pair, which is dropped at both ends. */
  const doubled: boolean[] = [];
  let out = '';
  let inStr = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (inStr) {
      if (c < ' ') out += escaped(c);
      // A backslash before a raw newline is the shell's line continuation, not an escape: both are the string's text.
      else if (c === '\\' && text[i + 1] < ' ') out += '\\\\';
      else if (c === '\\') out += c + (text[++i] ?? '');
      else out += c;
      if (c === '"') inStr = false;
      continue;
    }
    // A comma with nothing but space before the closing bracket is a trailing comma: drop it.
    if (c === ',' && /[}\]]/.test(text[nextNonSpace(text, i + 1)] ?? '')) continue;
    if (c === '"') {
      inStr = true;
      out += c;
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
