import { jsonEnd, nextNonSpace, parseNearJson } from './nearjson';
import { type ToolParameters, takesArgument } from './toolnames';

/**
 * Tool calls in the XML shape Qwen models write, `<function=name><parameter=key>value</parameter>…</function>`, and
 * Llama's, `<function=name>{"key": "value"}</function>`. The markup escapes nothing, so a value can hold the very tags
 * that end it; and small models forget end tags. So a block is read twice: first as if every tag were there, which
 * finds the end of a value that shows such markup, and only when that fails with end tags missing.
 */

/** How a block opens. The name runs to the bracket: one with a space in it is prose. */
export const FUNCTION_TAG = '<function=';
const OPENING = /<function=([^>\s]+)>/y;
const PARAMETER = /<parameter=([^>\s]+)>/y;
const PARAMETER_END = '</parameter>';
const FUNCTION_END = '</function>';

/** The name a block at `s[start]` calls, and where the tag that says it ends. */
export function functionTag(s: string, start: number): { name: string; end: number } | undefined {
  OPENING.lastIndex = start;
  const tag = OPENING.exec(s);
  return tag ? { name: tag[1], end: start + tag[0].length } : undefined;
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

/** The block at `s[start]` with every end tag in place; undefined for any other. */
export function closedXmlCall(s: string, start: number): XmlCall | undefined {
  return readBlock(s, start, (from) => closedValue(s, from), false);
}

/**
 * The block at `s[start]`, end tags missing or not. `takes` tells a parameter that starts from a line of the value
 * before it. A block without `</function>` ends at the next marker, or, when the model `ended` the reply itself, with
 * it: a reply cut short may lack more than the tag. Undefined when it can't be read without guessing at a value.
 */
export function xmlCall(
  s: string,
  start: number,
  o: { takes?: ToolParameters; ended?: boolean } = {},
): XmlCall | undefined {
  const closed = closedXmlCall(s, start);
  return closed ?? readBlock(s, start, (from, given) => openValue(s, from, given, o.takes), true, o.ended);
}

function readBlock(s: string, start: number, read: ReadValue, repair: boolean, ended = false): XmlCall | undefined {
  const tag = functionTag(s, start);
  if (!tag) return;
  let at = nextNonSpace(s, tag.end);
  if (s[at] === '{') return repair ? undefined : jsonBlock(s, tag.name, at);
  const args: Record<string, unknown> = {};
  for (let key = parameterAt(s, at); key !== undefined; key = parameterAt(s, at)) {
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

/** A value that ends at its own `</parameter>`, counting the parameters it shows in its text. */
function closedValue(s: string, from: number): ReturnType<ReadValue> {
  let open = 1;
  for (const tag of s.slice(from).matchAll(/<parameter=[^>\s]+>|<\/parameter>/g)) {
    open += tag[0] === PARAMETER_END ? -1 : 1;
    if (open) continue;
    const end = from + tag.index;
    return { end, next: end + PARAMETER_END.length };
  }
}

/**
 * A value whose end tag may be missing. It ends at the first `</parameter>`, at a line that starts another parameter
 * the tool takes, or at the end of the block when no `</parameter>` follows in it. A parameter the tool doesn't take,
 * or one it already has, is the value's own text; when nothing closes the value after that, its end is a guess.
 */
function openValue(
  s: string,
  from: number,
  given: Record<string, unknown>,
  takes: ToolParameters | undefined,
): ReturnType<ReadValue> {
  const tags = /\n[ \t]*<parameter=([^>\s]+)>|<\/parameter>|<\/function>|<\/tool_call>/g;
  let showsParameter = false;
  for (const tag of s.slice(from).matchAll(tags)) {
    const end = from + tag.index;
    if (tag[0] === PARAMETER_END) return { end, next: end + PARAMETER_END.length };
    const key = tag[1];
    if (key === undefined) {
      if (closesLater(s, end)) continue;
      return showsParameter ? undefined : { end, next: end };
    }
    if (!Object.hasOwn(given, key) && takesArgument(takes, key)) return { end: end + 1, next: end + 1 };
    showsParameter = true;
  }
}

/** Whether a `</parameter>` follows before the next call, so that an end tag at `at` is text in a value. */
function closesLater(s: string, at: number): boolean {
  const end = s.indexOf(PARAMETER_END, at);
  const nextCall = s.indexOf(FUNCTION_TAG, at);
  return end >= 0 && (nextCall < 0 || end < nextCall);
}

function objectIn(json: string): Record<string, unknown> | undefined {
  try {
    const value = parseNearJson(json);
    return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
  } catch {
    return undefined;
  }
}
