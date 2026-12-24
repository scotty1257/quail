import { jsonEnd, nextNonSpace, parseNearJson } from './nearjson';
import { hasRequired, type ToolParameters, takesArgument } from './toolnames';

/**
 * Tool calls in the XML shape Qwen models write, `<function=name><parameter=key>value</parameter>…</function>`, and
 * Llama's, `<function=name>{"key": "value"}</function>`. The markup escapes nothing, so a value can hold the very tags
 * that end it; and small models forget end tags. So a block is read twice: first as if every tag were there, which
 * finds the end of a value that shows such markup, and only when that fails with end tags missing. A block that can be
 * read two ways is not read at all: the wrong one would run a piece of a command.
 */

/** How a block opens. The name runs to the bracket: one with a space or another tag in it is prose. */
export const FUNCTION_TAG = '<function=';
const OPENING = /<function=([^<>\s]+)>/y;
const PARAMETER = /<parameter=([^<>\s]+)>/y;
const PARAMETER_END = '</parameter>';
const FUNCTION_END = '</function>';
/** More parameters than any tool takes: a block with so many is no call. */
const MANY_PARAMETERS = 100;

/** The name a block at `s[start]` calls, and where the tag that says it ends. */
export function functionTag(s: string, start: number): { name: string; end: number } | undefined {
  OPENING.lastIndex = start;
  const tag = OPENING.exec(s);
  return tag ? { name: tag[1], end: start + tag[0].length } : undefined;
}

/**
 * Whether an answer only mentions the tags that open a block, whose name tag ends at `at`: "`<function=…><parameter=…>`
 * and then the value." The first value then starts with a blank or a mark, and its line ends without an end tag, nor
 * has the next line one first. Undefined until enough has arrived to tell. For what to show while a reply streams, not
 * for what to run: a value can look like this too.
 */
export function isMention(s: string, at: number): boolean | undefined {
  const body = nextNonSpace(s, at);
  const from = s.indexOf('>', body) + 1;
  if (!from && s.startsWith('<parameter=', body)) return;
  if (parameterAt(s, body) === undefined) return false;
  if (/^(?:[ \t]*|[,.;:!?)]+)$/.test(s.slice(from, from + 80))) return;
  if (!/^(?:[ \t]+[^\s<]|[,.;:!?)]+\s)/.test(s.slice(from, from + 80))) return false;
  const lineEnd = s.indexOf('\n', from);
  if (/<\/(?:parameter|function|tool_call)>/.test(s.slice(from, lineEnd < 0 ? s.length : lineEnd))) return false;
  const next = nextNonSpace(s, lineEnd);
  if (lineEnd < 0 || next === s.length || s.slice(next) === '<') return;
  return !s.startsWith('</', next);
}

export interface XmlCall {
  name: string;
  /** Strings for parameters: the markup carries no types. */
  args: Record<string, unknown>;
  /** The index after the block. */
  end: number;
}

/** Reads a parameter's value from `from`: where its text ends, and where to read on. Undefined when it has no end. */
type ReadValue = (from: number, given: Record<string, unknown>) => { end: number; next: number } | undefined;

/** Where the values of the parameters in a text end. */
export interface ValueEnds {
  /** By where the value starts: at its own `</parameter>`, counting the parameters it shows in its text. */
  ends: Map<number, number>;
  /** The last `</parameter>` that ends no value, or -1: a value that seems to end before it may go on to there. */
  lastStray: number;
}

/**
 * The ValueEnds of `s`, less the values without an end. They are found for all blocks at once: in a long run of blocks
 * without end tags, each would look for its own through the rest of the reply.
 */
export function valueEnds(s: string): ValueEnds {
  const ends = new Map<number, number>();
  let lastStray = -1;
  const open: number[] = [];
  for (const { 0: tag, index } of s.matchAll(/<parameter=[^<>\s]+>|<\/parameter>/g)) {
    if (tag !== PARAMETER_END) open.push(index + tag.length);
    else if (open.length) ends.set(open.pop()!, index);
    else lastStray = index;
  }
  return { ends, lastStray };
}

/** The block at `s[start]` with every end tag in place; undefined for any other. `ends` are the valueEnds of `s`. */
export function closedXmlCall(s: string, start: number, { ends }: ValueEnds): XmlCall | undefined {
  const closedValue: ReadValue = (from) => {
    const end = ends.get(from);
    return end === undefined ? undefined : { end, next: end + PARAMETER_END.length };
  };
  return readBlock(s, start, closedValue, false);
}

/**
 * The block at `s[start]`, end tags missing or not. `takes` tells a parameter that starts from a line of the value
 * before it. A block without `</function>` ends at the next marker, or, when the model `ended` the reply itself, with
 * it: a reply cut short may lack more than the tag. Undefined when it can't be read without guessing at a value, or
 * reads two ways.
 */
export function xmlCall(
  s: string,
  start: number,
  o: { ends: ValueEnds; takes?: ToolParameters; ended?: boolean },
): XmlCall | undefined {
  const closed = closedXmlCall(s, start, o.ends);
  if (closed) return ENDS_AGAIN.test(s.slice(closed.end, nextCall(s, closed.end))) ? undefined : closed;
  const call = readBlock(s, start, (from, given) => openValue(s, from, given, o.takes), true, o.ended);
  // A tag a value was cut at may be the value's own text, unless the tool can't do without the parameter it starts.
  const whole = call && readBlock(s, start, (from) => wholeValue(s, from), true, o.ended);
  const readsTwoWays = whole && hasRequired(o.takes, whole.args) && !sameArguments(whole, call);
  return readsTwoWays || (call && (endTagsAfter(s, call.end) || mayHoldNext(s, call.end, o.ends))) ? undefined : call;
}

/**
 * Whether a block without its `</function>`, which ends at `end` because another call starts there, may hold that call
 * in its value: on the same line, or with a `</parameter>` left over after it.
 */
function mayHoldNext(s: string, end: number, { lastStray }: ValueEnds): boolean {
  if (!/^<(?:tool_call|function=)/.test(s.slice(end, end + FUNCTION_TAG.length))) return false;
  return lastStray > end || !/\n\s*$/.test(s.slice(Math.max(0, end - 80), end));
}

/** The end tags of a value and its block. After a block that has its own, a value may have held the first. */
const ENDS_AGAIN = /<\/parameter>\s*<\/function>/;

/**
 * Whether an end tag is left over between a repaired block, which ends at `end`, and the next call. The one the block
 * was ended at may then be a value's own text: `echo "</function>"; true`, with a `</function>` after it.
 */
function endTagsAfter(s: string, end: number): boolean {
  const after = s.slice(end, nextCall(s, end)).replace(/^\s*<\/tool_call>/, '');
  let inCall = false; // a call in JSON has tags of its own
  for (const [tag] of after.matchAll(/<tool_call>|<\/(?:parameter|function|tool_call)>/g)) {
    if (tag !== '<tool_call>' && !(inCall && tag === '</tool_call>')) return true;
    inCall = !inCall;
  }
  return false;
}

const sameArguments = (a: XmlCall, b: XmlCall) => JSON.stringify(a.args) === JSON.stringify(b.args);

function readBlock(s: string, start: number, read: ReadValue, repair: boolean, ended = false): XmlCall | undefined {
  const tag = functionTag(s, start);
  if (!tag) return;
  let at = nextNonSpace(s, tag.end);
  if (s[at] === '{') return repair ? undefined : jsonBlock(s, tag.name, at);
  const args: Record<string, unknown> = {};
  for (let key = parameterAt(s, at); key !== undefined; key = parameterAt(s, at)) {
    if (Object.hasOwn(args, key) || Object.keys(args).length === MANY_PARAMETERS) return;
    const from = at + `<parameter=${key}>`.length;
    const value = read(from, { ...args, [key]: '' });
    if (!value) return;
    args[key] = s.slice(from, value.end).replace(/^\n/, '').replace(/\n$/, '');
    at = nextNonSpace(s, value.next);
  }
  if (s.startsWith(FUNCTION_END, at)) return { name: tag.name, args, end: at + FUNCTION_END.length };
  const endsHere = at === s.length ? ended : /^<(?:\/?tool_call|function=)/.test(s.slice(at, at + 12));
  return repair && endsHere && Object.keys(args).length ? { name: tag.name, args, end: at } : undefined;
}

/** A block whose body, at `s[at]`, is one JSON object of arguments. */
function jsonBlock(s: string, name: string, at: number): XmlCall | undefined {
  const jsonStop = jsonEnd(s, at);
  if (jsonStop < 0) return;
  const args = objectIn(s.slice(at, jsonStop));
  const end = nextNonSpace(s, jsonStop);
  return args && s.startsWith(FUNCTION_END, end) ? { name, args, end: end + FUNCTION_END.length } : undefined;
}

function parameterAt(s: string, at: number): string | undefined {
  PARAMETER.lastIndex = at;
  return PARAMETER.exec(s)?.[1];
}

/**
 * A value whose end tag may be missing. It ends at the first `</parameter>`, at a line that starts another parameter
 * the tool takes, or at the end of the block when no `</parameter>` follows in it. A parameter the tool doesn't take,
 * or one it already has, is the value's own text; when nothing closes the value after that, its end is a guess. So it
 * is when such a parameter starts in the middle of a line, or another call starts in the value.
 */
function openValue(
  s: string,
  from: number,
  given: Record<string, unknown>,
  takes: ToolParameters | undefined,
): ReturnType<ReadValue> {
  const tags = /(\n[ \t]*)?<parameter=([^<>\s]+)>|<\/parameter>|<\/function>|<\/tool_call>|<function=/g;
  // An end tag with a `</parameter>` after it, before the next call, is text in the value.
  const isClosed = s.slice(from, nextCall(s, from)).includes(PARAMETER_END);
  let showsParameter = false;
  for (const tag of s.slice(from).matchAll(tags)) {
    const end = from + tag.index;
    if (tag[0] === PARAMETER_END) return { end, next: end + PARAMETER_END.length };
    if (tag[0] === FUNCTION_TAG) return;
    const [, newLine, key] = tag;
    if (key === undefined) {
      if (isClosed) continue;
      return showsParameter || !endsLine(s, end) ? undefined : { end, next: end };
    }
    const starts = !Object.hasOwn(given, key) && takesArgument(takes, key);
    if (starts) return newLine ? { end: end + 1, next: end + 1 } : undefined;
    showsParameter = true;
  }
}

/** A value read with every parameter in it as its text: to the first `</parameter>`, or else to the end of the block. */
function wholeValue(s: string, from: number): ReturnType<ReadValue> {
  const block = s.slice(from, nextCall(s, from));
  const end = block.indexOf(PARAMETER_END);
  if (end >= 0) return { end: from + end, next: from + end + PARAMETER_END.length };
  const last = block.search(/<\/function>|<\/tool_call>/);
  return last < 0 ? undefined : { end: from + last, next: from + last };
}

/** A tag that opens a call, not one a text only mentions. */
const CALL = /<function=[^<>\s]+>\s*(?:<parameter=|\{|<\/function>)/g;

/** Where the next call starts at or after `at`, or the end of the text. */
function nextCall(s: string, at: number): number {
  CALL.lastIndex = at;
  return CALL.exec(s)?.index ?? s.length;
}

/** Whether the end tag at `at` ends its line, but for a marker or a fence. In the middle of one it is a value's text. */
function endsLine(s: string, at: number): boolean {
  const next = nextCall(s, at);
  const after = s.slice(at, next).replace(/^<\/\w+>/, '');
  if (/^[ \t]*$/.test(after)) return next === s.length;
  return /^[ \t]*(?:\r?\n|<\/?tool_call|`{3})/.test(after);
}

function objectIn(json: string): Record<string, unknown> | undefined {
  try {
    const value = parseNearJson(json);
    return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
  } catch {
    return undefined;
  }
}
