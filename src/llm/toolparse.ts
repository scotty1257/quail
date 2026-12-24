import type { ToolCall } from 'ollama';
import { CodeReader } from './markdown';
import {
  doubtIn,
  type JsonScan,
  markDoubt,
  missing,
  nextNonSpace,
  parseCut,
  parseNearJson,
  scanFrom,
  scanJson,
} from './nearjson';
import { finder, lastPossibleClose, type Span, taggedReasoning } from './thinktag';
import { ARGUMENT_KEYS, type KnownTools, renameAliases, resolveToolName, type ToolParameters } from './toolnames';
import { closedXmlCall, FUNCTION_TAG, functionTag, isMention, type ValueEnds, valueEnds, xmlCall } from './xmlcall';

/**
 * Recover tool calls that a small model wrote as plain text, e.g.
 *   <tool_call>{"name":"read_file","arguments":{"path":"a.ts"}}</tool_call>
 *   ```json\n{"name": "read_file", "arguments": {...}}\n```
 *   {"tool": "read_file", "parameters": {...}}
 *   <function=read_file><parameter=path>a.ts</parameter></function>
 * Only a name that stands for a tool in `known` is accepted (resolveToolName, as for a native call), and the call gets
 * that tool's name. An answer can hold JSON with such a name that is no call (a package.json, an example): see
 * `isMade`. `before` is the reply up to `text`, when `text` is only its end. `ended` says the model ended the reply
 * itself: a call at its very end that lacks a last bracket or end tag is then whole, and otherwise it was cut short
 * and is in neither the calls nor the rest (see cutCall).
 * `mayReason` says that `text` may hold the model's reasoning, since none was found apart from it (see notReasoned).
 */
export function extractToolCalls(
  text: string,
  known: KnownTools,
  o: { before?: string; ended?: boolean; mayReason?: boolean } = {},
): { calls: ToolCall[]; rest: string } {
  const before = o.before ?? '';
  const reply = new ReplyText(before + text);
  const made = wholeCalls(reply, before.length, known, o);
  const calls = made.flatMap((m) => m.calls);
  const cut = calls.length && !o.ended ? cutCall(reply.text, before.length, made.at(-1)!.end, known) : undefined;

  let rest = '';
  let kept = before.length;
  for (const { start, end } of cut ? [...made, cut] : made) {
    rest += reply.text.slice(kept, start);
    kept = end;
  }
  rest += reply.text.slice(kept);
  return { calls, rest: calls.length ? stripWrappers(rest) : rest };
}

/**
 * The end of a reply that was cut short and whose calls don't run, without those calls: the whole ones, and one that
 * was cut short itself. `before` and `mayReason` are as for extractToolCalls. Nobody knows what would have come after
 * the cut, so a call that words after it could make an example, as in a code block, stays, as does all else that may be
 * the answer's own.
 */
export function withoutCalls(
  text: string,
  known: KnownTools,
  o: { before?: string; mayReason?: boolean } = {},
): string {
  const before = o.before ?? '';
  const reply = new ReplyText(before + text);
  const s = reply.text;
  const whole = wholeCalls(reply, before.length, known, { ...o, wordsFollow: true });
  const taken = whole.map((call) => withWrapper(s, call));
  const cut = cutCall(s, before.length, taken.at(-1)?.end ?? 0, known);
  if (cut) taken.push(cut);
  if (!taken.length) return text;

  let left = '';
  let kept = before.length;
  for (const { start, end } of taken) {
    left = joined(left, s.slice(kept, Math.max(kept, start)));
    kept = Math.max(kept, end);
  }
  return joined(left, s.slice(kept)).trimEnd();
}

/** Two pieces of an answer that a call stood between. One that is blank keeps its line breaks: words may stand before. */
const joined = (a: string, b: string) => (a.trim() && b.trim() ? `${a.trimEnd()}\n\n${b.trimStart()}` : a + b);

/** The calls from `from` on that a reply makes. One pass over both shapes: see readJson for `wordsFollow`. */
function wholeCalls(
  reply: ReplyText,
  from: number,
  known: KnownTools,
  o: { ended?: boolean; mayReason?: boolean; wordsFollow?: boolean },
): MadeCalls[] {
  const made: MadeCalls[] = [];
  // Both shapes at once, so what one holds in a string or a parameter is never taken for a call in the other.
  for (const { index } of reply.text.matchAll(CALL_START)) {
    if (index < from) continue;
    if (reply.isHopeless) break;
    const read = reply.text[index] === '<' ? readXml(reply, index, known, o) : readJson(reply, index, known, o);
    from = read.end;
    if (read.calls.length) made.push({ ...read, start: index });
  }
  return notReasoned(made, reply.text, o.mayReason);
}

/** The end marker of a call, or the end of its code block, that a cut reply has only begun. */
const CUT_AFTER = /\s*(?:<\/?\|?[^>\s]{0,80}|\[\/\w{0,80}|`{1,2}|~{1,2})$/y;
/** The fence of a code block that is labelled as a call, right before the call. */
const CALL_BLOCK = /(?:`{3,}|~{3,})(?:tool_calls?|tool_code)[ \t]*\n\s*$/i;
/** A marker that a cut reply has only begun, on a line of its own, as far as it can be nothing else. */
const CUT_MARKER = /(?:^|\n)[ \t]*((?:<\|?tool_c|\[TOOL_|<function_c)[\w|]{0,20})$/;

/** What says that a call before it had ended, or was only thought of: what follows is the answer's own. */
const CALL_ENDED =
  /<\/(?:function|tool_calls?|function_calls?|think)>|<\|\/tool_call|<\|tool_call_end|\[\/TOOL_CALLS\]/g;

/** A call with the markers around it, or the code block that is labelled as a call. */
function withWrapper(s: string, call: Span): Span {
  const start = wrapperStart(s, call.start);
  let end = call.end + (matchAt(MARKER_AFTER, s, call.end)?.[0].length ?? 0);
  const fence = nextNonSpace(s, end);
  if (CALL_BLOCK.test(s.slice(start, call.start))) end = fence + (matchAt(CLOSING_FENCE, s, fence)?.[0].length ?? 0);
  return { start, end: end + (matchAt(CUT_AFTER, s, end)?.[0].length ?? 0) };
}

/** Where the markers before a call that starts at `at` start, or the code block that is labelled as a call. */
function wrapperStart(s: string, at: number): number {
  for (const wrapper of [MARKER_BEFORE, CALL_BLOCK])
    at -= wrapper.exec(s.slice(Math.max(0, at - MARKER_LENGTH), at))?.[0].length ?? 0;
  return at;
}

/**
 * The call that the end of a reply cut short, with its markers: from `from` on, `passed` being where the last whole
 * call ends. Undefined when there is none, or when it isn't clear that it is one: a call that can't be read, with its
 * end after it, may have the rest of the answer behind it.
 */
function cutCall(text: string, from: number, passed: number, known: KnownTools): Span | undefined {
  const reply = new ReplyText(text);
  const { length } = text;
  const cutAt = (at: number) => ({ start: Math.max(from, wrapperStart(text, at)), end: length });
  const lastEnded = [...text.matchAll(CALL_ENDED)].at(-1)?.index ?? -1;
  const wordsAfter = { json: WORDS.test(text.slice(text.lastIndexOf('"') + 1)), xml: goesOnInWords(text) };
  let next = Math.max(from, passed);
  for (const { index } of text.matchAll(CALL_START)) {
    if (index < next) continue;
    if (reply.isHopeless) return;
    if (text[index] === '<') {
      if (index > lastEnded && !wordsAfter.xml && isCutXml(reply, index, known)) return cutAt(index);
      continue;
    }
    if (reply.leftOpen(index) !== undefined && !reply.isMarked(index)) continue;
    const scan = scanFrom(index);
    const end = reply.scan(scan);
    if (end >= 0) next = end;
    else if (index > lastEnded && (scan.inString || !wordsAfter.json) && isCutJson(reply, scan, index, known))
      return cutAt(index);
  }
  // Only the marker had come, or a part of it.
  const begun = CUT_MARKER.exec(text.slice(-MARKER_LENGTH))?.[1].length ?? 0;
  const isMarker = begun ? reply.placeOf(length - begun, length).within === 'own line' : reply.isMarked(length);
  return isMarker && opensLine(reply, length - begun) ? cutAt(length - begun) : undefined;
}

/** Whether a call at `at`, or its marker, starts a line of the answer, in no code: where a model makes its calls. */
function opensLine(reply: ReplyText, at: number): boolean {
  const { within } = reply.placeOf(at, reply.text.length);
  return within === 'own line' && /(?:^|\n)[ \t]*$/.test(reply.text.slice(0, wrapperStart(reply.text, at)));
}

/** Words, where JSON has none but `true`, `false` and `null`. */
const WORDS = /\p{L}\s+\p{L}|[a-z]{6}|(?![a-z])\p{L}/iu;
/** Arguments that are one line. When the model forgot the end of one, what follows a line break is its answer. */
const ONE_LINE = new Set(['path', 'file_path', 'url', 'pattern', 'query']);

/** Whether such an argument has words on a line below its own. */
function goesOnBelow(key: string, value: string): boolean {
  if (!ONE_LINE.has(key)) return false;
  const lines = value.split('\n').filter((line) => line.trim());
  return lines.slice(1).some((line) => !line.trimStart().startsWith('<'));
}

/** Whether the last parameter that a text in the XML shape gives a value has words after it that can't be a call's. */
function goesOnInWords(text: string): boolean {
  const [, key, value] = /^<parameter=([^<>\s]+)>([\s\S]*)$/.exec(text.slice(text.lastIndexOf('<parameter='))) ?? [];
  if (value === undefined) return false;
  const end = value.lastIndexOf('</parameter>');
  if (end >= 0) return /^\s*[^\s<]/.test(value.slice(end + '</parameter>'.length));
  return goesOnBelow(key, value);
}

/** The name in the JSON of a call. */
const CALL_NAME = /"(?:name|tool|tool_name|function)"\s*:\s*"([^"]*)"/;

/** The key of a call that has one for its arguments. */
const STATES_ARGUMENTS = new RegExp(`"(?:${ARGUMENT_KEYS.join('|')})"\\s*:`);

/** Whether the JSON at `start`, which `scan` found open at the reply's end, is a call. */
function isCutJson(reply: ReplyText, scan: JsonScan, start: number, known: KnownTools): boolean {
  const json = reply.text.slice(start);
  const place = { ...reply.placeOf(start, reply.text.length), wordsFollow: true };
  const written = CALL_NAME.exec(json)?.[1];
  if (place.marked && written === undefined) return opensLine(reply, start);
  const { name, calledAs } = resolveToolName(written ?? '', known);
  const calls = callsIn(parseCut(json, scan), known, () => place);
  const given = calls.flatMap((call) => Object.entries(call.function.arguments));
  if (given.some(([key, value]) => goesOnBelow(key, String(value)))) return false;
  if (place.marked) return known.has(name) && !isQuoted(place, !!calledAs);
  // A plan or a route as JSON has a name and steps too, and the key that would tell may not have come.
  if (!name.includes('_') && !STATES_ARGUMENTS.test(json)) return false;
  // Of a definition, no more than the names of the arguments may have come.
  const mayDefine = /"(?:parameters|input_schema)"\s*:/.test(json);
  return calls.some((call) => !mayDefine || !Object.values(call.function.arguments).every(isObject));
}

/** Whether the block in the XML shape at `start`, which has no end, is a call. */
function isCutXml(reply: ReplyText, start: number, known: KnownTools): boolean {
  const s = reply.text;
  const tag = functionTag(s, start);
  if (!tag) return !/[<>\s]/.test(s.slice(start + FUNCTION_TAG.length)) && opensLine(reply, start);
  const { name, calledAs } = resolveToolName(tag.name, known);
  const body = s.slice(nextNonSpace(s, tag.end));
  if (!known.has(name) || !BODY_STARTS.some((b) => body.startsWith(b) || b.startsWith(body))) return false;
  if (isQuoted({ ...reply.placeOf(start, s.length), wordsFollow: true }, !!calledAs)) return false;
  const showsTags = isMention(s, tag.end) ?? /^<parameter=[^<>\s]+>(?:[ \t]+[^\s<]|[,.;:!?)])/.test(body);
  return !showsTags && (body.includes('>') || opensLine(reply, start));
}

/** Calls and where in the reply they are written. */
interface MadeCalls extends Read {
  start: number;
}

/**
 * Those of a reply's calls that the model didn't only think of: none inside a `<think>` of the reply's own, and, when it
 * `mayReason` elsewhere too, none that a `</think>` follows.
 */
function notReasoned<T extends { start: number; end: number }>(made: T[], text: string, mayReason = false): T[] {
  if (!made.length) return made;
  const close = mayReason ? lastPossibleClose(text, made) : -1;
  const reasoningAt = finder(taggedReasoning(text, made, !mayReason));
  return made.filter(({ start }) => !reasoningAt(start) && start > close);
}

/** Where a call may start: a bracket, or a tag of the XML shape. */
const CALL_START = /[{[]|<function=/g;

/** The calls that start at an index of a reply, and where to look for the next one. */
interface Read {
  calls: ToolCall[];
  end: number;
}

/**
 * The calls the JSON at `start` makes. `wordsFollow` asks what it would be if words came after it, whatever does.
 */
function readJson(
  reply: ReplyText,
  start: number,
  known: KnownTools,
  o: { ended?: boolean; wordsFollow?: boolean } = {},
): Read {
  const notOne = { calls: [], end: start + 1 };
  // One that lacks a bracket can only be a call behind a marker.
  if (reply.leftOpen(start) !== undefined && !reply.isMarked(start)) return notOne;
  const s = reply.text;
  const scan = scanFrom(start);
  const found = reply.scan(scan);
  if (found < 0 && (!o.ended || scan.inString)) return notOne;
  const end = found < 0 ? s.length : found;
  const lacks = missing(scan);
  let place: Place | undefined;
  const placed = () => {
    place ??= reply.placeOf(start, end);
    return o.wordsFollow ? { ...place, wordsFollow: true } : place;
  };
  // Brackets the model forgot are added only behind a marker, which says this is a call it had finished.
  const value = lacks && !placed().marked ? undefined : nearJson(s.slice(start, end) + lacks);
  if (endsEarly(s, start, end)) markDoubt(value, { text: s.slice(start), escapes: ['\\\\'], anywhere: true });
  const calls = value === undefined ? [] : callsIn(value, known, placed);
  // Text in brackets that is not JSON may hold a call, as in "the { bug: <function=…".
  const isText = !!lacks || (value === undefined && s.slice(start, end).includes(FUNCTION_TAG));
  if (calls.length || !isText) return { calls, end };
  reply.countInVain(end - start);
  return notOne;
}

/**
 * Whether the value at `s[start, end)` may stop inside a string: at a quote whose own backslash the model forgot
 * (`echo \"${x}\"` written as `echo \\"${x}\\"`), with the string's real end still to come.
 */
const endsEarly = (s: string, start: number, end: number): boolean =>
  /\\\\"[\s}\]]*$/.test(s.slice(start, end)) && /"\s*[}\]]/.test(s.slice(end));

/** What near-JSON text says; undefined when it can't be read. */
function nearJson(text: string): unknown {
  try {
    return parseNearJson(text);
  } catch {
    return undefined;
  }
}

/** The calls a JSON value makes; none when it is not a call. `place` is how it stands in the reply. */
function callsIn(value: unknown, known: KnownTools, place: () => Place): ToolCall[] {
  const candidates = callCandidates(value);
  // A list with a tool's definition in it is data the answer shows, even when another entry reads as a call.
  if (candidates.length > 1 && candidates.some(isDefinition) && !place().marked) return [];
  return candidates
    .map((candidate) => normalize(candidate, known, place))
    .filter((call): call is ToolCall => call !== undefined);
}

/** Whether an entry of a list defines a tool: it describes itself, or has a schema where a call has values. */
function isDefinition(entry: unknown): boolean {
  if (!isObject(entry)) return false;
  const tool = isObject(entry.function) ? entry.function : entry;
  const takes = tool.parameters ?? tool.input_schema;
  if (!isObject(takes)) return false;
  if ('description' in tool || (takes.type === 'object' && 'properties' in takes)) return true;
  const values = Object.values(takes);
  return values.every(isObject) && values.some(isSchema);
}

const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);

/** The call the XML at `start` makes (see xmlcall.ts). */
function readXml(
  reply: ReplyText,
  start: number,
  known: KnownTools,
  o: { ended?: boolean; wordsFollow?: boolean } = {},
): Read {
  const s = reply.text;
  const written = functionTag(s, start);
  if (!written) return { calls: [], end: start + 1 };
  const { name, calledAs } = resolveToolName(written.name, known);
  const call = xmlCall(s, start, { ends: reply.valueEnds, takes: known.get?.(name), ended: o.ended });
  // Only the tag, in an answer about it. With parameters it is a call cut short, and the rest of the reply is its text.
  if (!call)
    return { calls: [], end: s.startsWith('<parameter=', nextNonSpace(s, written.end)) ? s.length : written.end };
  const place = reply.placeOf(start, call.end);
  const made = known.has(name) && !isQuoted(o.wordsFollow ? { ...place, wordsFollow: true } : place, !!calledAs);
  return { calls: made ? [{ function: { name, arguments: call.args } }] : [], end: call.end };
}

/** How a possible call stands in the text around it. */
interface Place {
  /** A marker says it is a call: `<tool_call>` before it, or a code block labelled `tool_call` around it. */
  marked: boolean;
  /** What it stands in. A sentence doesn't count for a call behind a marker: that one is on a line of its own. */
  within: 'inline code' | 'code block' | 'sentence' | 'own line';
  /** Whether words follow it, or follow the run of calls it is in. While the reply streams, they may still come. */
  wordsFollow: boolean;
}

/** How far before a call its marker can start. */
const MARKER_LENGTH = 80;
/** A marker right before the call, with the code block it may put the call in. The XML shape is a marker itself. */
const MARKER_BEFORE =
  /(?:<\|?tool_calls?(?:_start|_begin)?\|?>|\[TOOL_CALLS\]|<function_calls?>)\s*(?:(?:`{3,}|~{3,})[\w-]*\s*)?$/i;
/** The end markers of a call. */
const MARKER_AFTER = /(?:\s*(?:<[/|][^>\n]{0,80}>|\[\/TOOL_CALLS\]))+/y;
/** The start of an end marker, of which too little has arrived to tell. */
const PARTIAL_MARKER = /(?:<[^>\s]{0,80}|\[\/\w{0,80})$/y;
const FENCE = /`{3,}|~{3,}/y;
/** A fence that can close a code block. */
const CLOSING_FENCE = /(`{3,}|~{3,})[ \t]*(?=\n|$)/y;
/** The labels of a code block that holds calls. */
const CALL_LABEL = /^(?:tool_calls?|tool_code)$/i;

/** The text a sticky `pattern` matches at `s[at]`. */
function matchAt(pattern: RegExp, s: string, at: number): RegExpExecArray | null {
  pattern.lastIndex = at;
  return pattern.exec(s);
}

/** What was found out about a text of some length. More text can change it. */
const nothingFound = (length: number) => ({
  length,
  /** The brackets a scan passed that nothing closed, and where it stopped: at a marker, or -1 for the reply's end. */
  leftOpen: new Map<number, number>(),
  /** Whether words follow the run of calls that goes on at a place, in a code block with some fence. */
  wordsAfter: new Map<string, boolean>(),
  valueEnds: undefined as ValueEnds | undefined,
});

/**
 * A reply as far as it has arrived, with what reading it for calls found out. In a long run of calls, or of text that
 * looks like them, each would otherwise go over all that stands before and after it: 1 MB of them took minutes.
 */
class ReplyText {
  /** Reads what stands before a call, up to `codeRead`. */
  private readonly code = new CodeReader();
  private codeRead = 0;
  private found = nothingFound(0);
  private readInVain = 0;

  constructor(public text = '') {}

  private get facts() {
    if (this.found.length !== this.text.length) this.found = nothingFound(this.text.length);
    return this.found;
  }

  get valueEnds(): ValueEnds {
    const { facts } = this;
    facts.valueEnds ??= valueEnds(this.text);
    return facts.valueEnds;
  }

  /**
   * Whether so much of it was read as JSON for nothing that the rest is taken for text. A bracket in one that can't be
   * read is tried by itself, over and over in a reply that is broken all through.
   */
  get isHopeless(): boolean {
    return this.readInVain > 1_000_000 + 5 * this.text.length;
  }

  countInVain(length: number): void {
    this.readInVain += length;
  }

  /** Scans a JSON value, as scanJson does, and notes the brackets left open. */
  scan(scan: JsonScan): number {
    const from = scan.at;
    const end = scanJson(this.text, scan);
    for (const { at } of scan.open) this.facts.leftOpen.set(at, end);
    if (end < 0) this.countInVain(this.text.length - from);
    return end;
  }

  /** Where a scan that passed the bracket at `start` stopped without closing it; undefined when none did. */
  leftOpen(start: number): number | undefined {
    return this.facts.leftOpen.get(start);
  }

  /** Whether a marker says that what starts at `start` is a call (see Place). To be asked in the order they come in. */
  isMarked(start: number): boolean {
    const marker = MARKER_BEFORE.exec(this.text.slice(Math.max(0, start - MARKER_LENGTH), start))?.[0] ?? '';
    this.readCode(start - marker.length);
    return !!marker || CALL_LABEL.test(this.code.open.label) || this.text.startsWith(FUNCTION_TAG, start);
  }

  /** How the possible call at `[start, end)` stands in the reply. To be asked in the order they come in. */
  placeOf(start: number, end: number): Place {
    const marked = this.isMarked(start);
    const { open: block, inInlineCode, lineHasText } = this.code;
    const wordsFollow = this.wordsAfter(end, block.fence);
    if (inInlineCode) return { marked, within: 'inline code', wordsFollow };
    if (block.fence && !CALL_LABEL.test(block.label)) return { marked, within: 'code block', wordsFollow };
    return { marked, within: marked || !lineHasText ? 'own line' : 'sentence', wordsFollow };
  }

  private readCode(until: number): void {
    this.code.read(this.text.slice(this.codeRead, until));
    this.codeRead = Math.max(this.codeRead, until);
  }

  /** Lets go of the text no call from `at` on needs, and returns it. The rest then starts at 0. */
  dropBefore(at: number): string {
    const until = Math.max(0, at - MARKER_LENGTH);
    this.readCode(until);
    this.codeRead -= until;
    const dropped = this.text.slice(0, until);
    this.text = this.text.slice(until);
    this.found = nothingFound(this.text.length);
    return dropped;
  }

  /**
   * Whether words come after a call that ends at `end`, in a code block with this `fence`. Calls that follow it belong
   * to the same run, so what comes after the last one decides. A code block that holds no call is part of what the
   * answer says. False while too little has arrived to tell.
   */
  private wordsAfter(end: number, fence: string): boolean {
    const { wordsAfter } = this.facts;
    const passed: string[] = [];
    let next: { at: number; fence: string } | boolean = { at: end, fence };
    while (typeof next === 'object') {
      const place: string = `${next.at} ${next.fence}`;
      passed.push(place);
      next = wordsAfter.get(place) ?? this.nextInRun(next.at, next.fence);
    }
    for (const place of passed) wordsAfter.set(place, next);
    return next;
  }

  /** Where the call that comes next in a run ends, and the fence it is in; or, when none does, whether words do. */
  private nextInRun(at: number, fence: string): { at: number; fence: string } | boolean {
    const s = this.text;
    let i = nextNonSpace(s, at + (matchAt(MARKER_AFTER, s, at)?.[0].length ?? 0));
    const closing = matchAt(CLOSING_FENCE, s, i);
    if (fence && closing?.[1].startsWith(fence)) {
      i = nextNonSpace(s, i + closing[0].length);
      fence = '';
    }
    if (i === s.length || matchAt(PARTIAL_MARKER, s, i)) return false;
    const end = this.callEnd(i);
    if (end === 'wait') return false;
    if (end === undefined) return true;
    return { at: end, fence: matchAt(FENCE, s, i)?.[0] ?? fence };
  }

  /** Where the call that opens at `at`, with its marker or fence, ends; undefined when none does. */
  private callEnd(at: number): number | 'wait' | undefined {
    const s = this.text;
    const verdict = verdictAt(s, at, true);
    if (verdict !== 'maybe') return verdict === 'wait' ? 'wait' : undefined;
    const start = callStart(s, at);
    if (start === 'wait') return 'wait';
    if (typeof start === 'object') return;
    const end =
      s[start] === '<'
        ? closedXmlCall(s, start, this.valueEnds)?.end
        : (this.leftOpen(start) ?? this.scan(scanFrom(start)));
    return end === undefined || end < 0 ? 'wait' : end;
  }
}
/**
 * Whether the answer only shows the call: in inline code, or in a sentence or a code block that words follow. After a
 * call on a line of its own, words are the model talking on, unless the call uses another harness's name (bash, Read):
 * quail never taught the model that one, so words after it are likely to be about it.
 */
function isQuoted(place: Place, foreign: boolean): boolean {
  if (place.within === 'inline code') return true;
  if (place.within === 'own line') return foreign && !place.marked && place.wordsFollow;
  return place.wordsFollow;
}

/** Where a call says its arguments: under a key of their own, or beside its name. */
type Shape = 'stated' | 'flat';

/**
 * Whether JSON that names a tool is a call being made, not data that shares the name or a call the answer shows:
 * - One the answer quotes never is.
 * - One behind a marker always is: if its arguments are wrong, the tool's answer says so.
 * - One with a description beside its name is a tool's definition, unless the tool takes a description there.
 * - Another harness's name for a tool (bash, Read) is a common word, which a menu or a task list can hold too, so such
 *   a call has to state its arguments.
 * - Any other has to fit what the tool `takes`.
 */
function isMade(call: {
  args: Record<string, unknown>;
  shape: Shape;
  /** The name is another harness's, not a spelling of quail's own. */
  foreign: boolean;
  describesItself: boolean;
  takes: ToolParameters | undefined;
  place: Place;
}): boolean {
  const { args, shape, foreign, takes, place } = call;
  if (isQuoted(place, foreign)) return false;
  if (place.marked) return true;
  if (call.describesItself && (shape === 'stated' || !takes?.properties?.description)) return false;
  if (foreign && shape === 'flat') return false;
  return fits(args, shape, takes);
}

/**
 * Whether `args` can be the arguments of a tool with these parameters, by their keys. Stated ones need one the tool
 * takes, since a model may add others or forget one. Flat ones sit among whatever else the object holds, so they have
 * to be the tool's, all the required ones among them. A tool's definition holds a schema where a call has its values.
 */
function fits(args: Record<string, unknown>, shape: Shape, takes: ToolParameters | undefined): boolean {
  if (Array.isArray(args)) return false;
  const properties = takes?.properties;
  if (args.type === 'object' && 'properties' in args && !properties?.properties) return false;
  if (!properties) return true;
  const required = takes.required ?? [];
  const sent = renameAliases(args, properties, new Set(required));
  const keys = Object.keys(sent);
  const taken = keys.filter((k) => Object.hasOwn(properties, k));
  // A definition gives no argument a value. A call may pass one object where text belongs: it runs, and is told so.
  if (taken.some((k) => isSchemaFor(properties[k], sent[k])) && taken.every((k) => isObject(sent[k]))) return false;
  if (shape === 'stated') return taken.length > 0 || !keys.length || !Object.keys(properties).length;
  return taken.length > 0 && taken.length === keys.length && required.every((k) => k in sent);
}

/** The types a JSON Schema can name. */
const SCHEMA_TYPES = new Set(['string', 'number', 'integer', 'boolean', 'array', 'object', 'null']);

/** Whether `value` reads as a schema: an object that names a type. */
const isSchema = (value: unknown): boolean =>
  isObject(value) && 'type' in value && [value.type].flat().every((type) => SCHEMA_TYPES.has(String(type)));

/** Whether `value` describes an argument rather than being one: a schema where the tool takes a string or a number. */
const isSchemaFor = (argument: { type?: string | string[] }, value: unknown): boolean =>
  isSchema(value) && ['string', 'number', 'integer', 'boolean'].includes(String(argument.type));

/**
 * The objects inside a parsed reply that may each be one call: the items of an array, the items of a
 * `{"tool_calls": [...]}` wrapper, the body of a `{"function_call": {...}}` wrapper, or the object itself. OpenAI-trained
 * models write the wire shape as text, so these wrappers are the common way a call reaches us in prose.
 */
function callCandidates(obj: unknown): unknown[] {
  if (Array.isArray(obj)) return obj;
  if (!obj || typeof obj !== 'object') return [obj];
  const r = obj as Record<string, unknown>;
  if (Array.isArray(r.tool_calls)) return r.tool_calls;
  if (r.function_call && typeof r.function_call === 'object') return [r.function_call];
  return [obj];
}

/**
 * Drop code blocks with nothing in them (what is left when a call's fence lost its call). Blocks are paired from the
 * top, so the closing fence of one block and the opening fence of the next are never taken for an empty block.
 */
function dropEmptyFences(text: string): string {
  const lines = text.split('\n');
  const fences = lines.map((line) => /^[ \t]*(`{3,}|~{3,})([\w-]*)[ \t]*\r?$/.exec(line));
  // The line that closes the block each fence opens: the next one with the same fence and no label.
  const closing: (number | undefined)[] = [];
  const next = new Map<string, number>();
  for (let i = lines.length - 1; i >= 0; i--) {
    const [, fence, label] = fences[i] ?? [];
    if (fence === undefined) continue;
    closing[i] = next.get(fence);
    if (!label) next.set(fence, i);
  }
  const kept: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    const end = closing[i];
    if (end === undefined) {
      kept.push(lines[i]);
      continue;
    }
    const isEmpty = lines.slice(i + 1, end).every((line) => !line.trim());
    if (isEmpty) kept.push('');
    else for (const line of lines.slice(i, end + 1)) kept.push(line);
    i = end;
  }
  return kept.join('\n');
}

/**
 * The text around a recovered call, without the markers that wrapped it: `<tool_call>`, Phi and Granite's
 * `<|tool_call|>…<|/tool_call|>`, LFM's `<|tool_call_start|>…<|tool_call_end|>`, Mistral's `[TOOL_CALLS]`,
 * `<function_call>`, and the code fence the JSON sat in (any language tag), once it is empty.
 */
function stripWrappers(text: string): string {
  const bare = text
    .replace(/<\|?\/?tool_calls?(?:_start|_end|_begin)?\|?>/gi, '')
    .replace(/\[\/?TOOL_CALLS\]/g, '')
    .replace(/<\/?function_calls?>/g, '');
  return dropEmptyFences(bare)
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/**
 * First keys that can open a tool call written as JSON: the ones `normalize` reads a name from, and the keys models
 * put before the name (`{"type":"function","function":…}`, `{"id":…,"name":…}`, `{"arguments":…,"name":…}`).
 */
const CALL_KEYS = new Set([
  'name',
  'tool',
  'tool_name',
  'function',
  'function_call',
  'tool_calls',
  'type',
  'id',
  ...ARGUMENT_KEYS,
]);
/** Markers that start a tool call; `<tool_call` covers `<tool_call>` and `<tool_calls>`. */
const CALL_MARKERS = ['<tool_call', '<|tool_call', '[TOOL_CALLS]', '<function_call', FUNCTION_TAG];

/** 'maybe': a call may start here, hold it back; 'wait': too little has arrived to tell; 'text': show it. */
type Verdict = 'maybe' | 'wait' | 'text';

/** Could a JSON object at `s[i]` (a `{`, maybe doubled) be a tool call? 'wait' until its first key has arrived. */
function objectVerdict(s: string, i: number, doubled = false): Verdict {
  const j = nextNonSpace(s, i + 1);
  if (j === s.length) return 'wait';
  if (s[j] === '{' && !doubled) return objectVerdict(s, j, true);
  if (s[j] !== '"') return 'text';
  const head = s.slice(j, j + 40);
  const key = /^"([^"]*)"\s*:/.exec(head);
  if (key) return CALL_KEYS.has(key[1]) ? 'maybe' : 'text';
  return head.length < 40 ? 'wait' : 'text';
}

/** Could a tool call start at `s[i]`? A code block that may hold one starts at the start of a line. */
function verdictAt(s: string, i: number, startsLine = i === 0 || s[i - 1] === '\n'): Verdict {
  const c = s[i];
  if (!'<[{`~'.includes(c)) return 'text';
  for (const m of CALL_MARKERS) {
    if (s.startsWith(m, i)) return 'maybe';
    if (s.length - i < m.length && m.startsWith(s.slice(i))) return 'wait';
  }
  if (c === '{') return objectVerdict(s, i);
  if (c === '[') {
    const j = nextNonSpace(s, i + 1);
    if (j === s.length) return 'wait';
    return s[j] === '{' ? objectVerdict(s, j) : 'text';
  }
  if ((c === '`' || c === '~') && startsLine) {
    const head = s.slice(i, i + 40);
    const opener = /^(?:`{3,}|~{3,})([^\n]*)\n/.exec(head);
    if (!opener) return head.length < 40 && /^(?:`{1,2}|~{1,2}|(?:`{3}|~{3})[^\n]*)$/.test(head) ? 'wait' : 'text';
    if (!/^(?:json|xml|tool_calls?|tool_code)?$/i.test(opener[1].trim())) return 'text';
    const j = nextNonSpace(s, i + opener[0].length);
    if (j === s.length) return 'wait';
    // A fence in a fence: a block that shows another one, or an empty one.
    return s[j] === '`' || s[j] === '~' ? 'text' : verdictAt(s, j);
  }
  return 'text';
}

/**
 * Where the call of a held candidate starts, its JSON or its XML tag: the candidate itself, or what follows its fence
 * and its markers. 'wait' until that has arrived; a number past them when no call follows (it was only a mention).
 */
function callStart(s: string, h: number): number | 'wait' | { release: number } {
  let at = h;
  for (;;) {
    if (s[at] === '{' || (s[at] === '[' && !s.startsWith('[TOOL_CALLS]', at)) || s.startsWith(FUNCTION_TAG, at))
      return at;
    const close = s[at] === '<' ? '>' : s[at] === '[' ? ']' : '\n';
    const end = s.indexOf(close, at) + 1;
    if (!end) return s.length - at < 40 ? 'wait' : { release: at + 1 };
    const next = nextNonSpace(s, end);
    if (next === s.length) return 'wait';
    if (s[next] === '{') return next;
    const verdict = verdictAt(s, next);
    if (verdict !== 'maybe') return verdict === 'wait' ? 'wait' : { release: end };
    at = next;
  }
}

/** A held call at `start` that has not been read yet; -1 for none. */
const unread = (start: number) => ({ start, end: -1, scan: scanFrom(Math.max(start, 0)), isCall: false });

/** What can follow the tag that opens a call in the XML shape. */
const BODY_STARTS = ['<parameter=', '</function>', '{'];

/** How much shown text the filter keeps before it lets go of it: a chunk costs as much as the text it is added to. */
const MUCH_SHOWN = 65_536;

/**
 * `text` as a string of its own: a slice keeps the whole string it was cut from in memory, which halfway through 480 KB
 * of answer was 600 MB. As utf16le, a piece that ends in the middle of an emoji stays as it is.
 */
const copied = (text: string) => Buffer.from(text, 'utf16le').toString('utf16le');

/**
 * Holds back streamed reply text where a tool call written as text may begin, so its wrapper and JSON never reach
 * the screen when the call is recovered from the reply. Once the held JSON is complete it is either a call to a
 * known tool (held to the end of the reply, whose text after the call is then shown cleaned) or not, and then it
 * is shown at once and streaming carries on. JSON that only might be a call shows when its last brace arrives.
 */
export class ToolCallFilter {
  private readonly reply = new ReplyText();
  /** The start of what was shown, which `reply` has let go of. */
  private dropped = '';
  /** How much of `reply` was shown. */
  private shown = 0;
  /** Whether a candidate starts there, which is held. */
  private holds = false;
  /**
   * The held candidate's call: where it starts and ends, -1 until known, how far the scan of its JSON got, and whether
   * it is a call as far as the reply goes.
   */
  private held = unread(-1);
  /** A call to a known tool was found: everything from `shown` on waits for the end of the reply. */
  private call = false;
  /** How long `reply` has to be before what waits is looked at again. */
  private lookAgainAt = 0;

  constructor(private readonly known: KnownTools) {}

  /** Add a streamed chunk; returns the text that can be shown now. */
  push(chunk: string): string {
    this.reply.text += chunk;
    const { length } = this.reply.text;
    if (this.call || length < this.lookAgainAt) return '';
    const from = this.shown;
    while (!this.call && this.showMore());
    const out = copied(this.reply.text.slice(from, this.shown));
    // Long text that waits is gone over again when it has grown by a part, not for every chunk of a few characters.
    this.lookAgainAt = length + Math.floor((length - this.shown) / 16);
    if (!this.holds && this.shown > MUCH_SHOWN) this.letGo();
    return out;
  }

  /**
   * The reply ended; `recovered` says whether calls were recovered from its text, and `ended` and `mayReason` are as for
   * extractToolCalls. Returns what is left to show: the held text as it was, or, after a recovered call or when the
   * reply was cut short, the held part's text without the calls and their wrappers.
   */
  finish(recovered: boolean, ended = false, mayReason = false): string {
    this.lookAgainAt = 0;
    const last = this.push('');
    const { text } = this.reply;
    const before = this.dropped + text.slice(0, this.shown);
    const unshown = text.slice(this.shown);
    this.shown = text.length;
    if (!recovered) return last + (ended ? unshown : withoutCalls(unshown, this.known, { before, mayReason }));
    const r = extractToolCalls(unshown, this.known, { before, ended, mayReason });
    return last + (r.calls.length ? r.rest : unshown);
  }

  private letGo(): void {
    const dropped = this.reply.dropBefore(this.shown);
    this.dropped += dropped;
    this.shown -= dropped.length;
    this.lookAgainAt -= dropped.length;
  }

  /** Shows what comes before the next candidate, or a held one that is no call. False when more has to arrive first. */
  private showMore(): boolean {
    const s = this.reply.text;
    if (this.reply.isHopeless) {
      this.shown = s.length;
      this.holds = false;
      return false;
    }
    if (this.holds) {
      const until = this.resolve();
      if (until === 'wait') return false;
      this.shown = until;
      this.holds = false;
      return true;
    }
    let verdict: Verdict = 'text';
    for (; this.shown < s.length; this.shown++) {
      verdict = verdictAt(s, this.shown);
      if (verdict !== 'text') break;
    }
    if (verdict !== 'maybe') return false;
    this.holds = true;
    this.held = unread(-1);
    return true;
  }

  /** The held candidate: still open ('wait'), a call (held from now on), or not a call (show up to the index). */
  private resolve(): number | 'wait' {
    const s = this.reply.text;
    if (this.held.start < 0) {
      const start = callStart(s, this.shown);
      if (start === 'wait') return 'wait';
      if (typeof start === 'object') return start.release;
      this.held = unread(start);
    }
    return s[this.held.start] === '<' ? this.resolveXml() : this.resolveJson();
  }

  private resolveJson(): number | 'wait' {
    const { reply, held } = this;
    const { start } = held;
    if (held.end < 0) held.end = reply.leftOpen(start) ?? scanJson(reply.text, held.scan);
    if (held.end < 0) return 'wait';
    // Once it is a call, only words after it can still make it one the answer shows: no need to read it again.
    if (held.isCall && !reply.placeOf(start, held.end).wordsFollow) return 'wait';
    const read = readJson(reply, start, this.known);
    if (!read.calls.length) return read.end;
    held.isCall = true;
    // Held for good when words after it would change nothing.
    this.call = readJson(reply, start, this.known, { wordsFollow: true }).calls.length > 0;
    return 'wait';
  }

  /** A block in the XML shape is known for a call by its tag and what follows it, before its parameters arrive. */
  private resolveXml(): number | 'wait' {
    const s = this.reply.text;
    const { start } = this.held;
    const tag = functionTag(s, start);
    if (!tag) return /^\S{0,80}$/.test(s.slice(start)) ? 'wait' : start + 1;
    const { name, calledAs } = resolveToolName(tag.name, this.known);
    const body = nextNonSpace(s, tag.end);
    if (!this.known.has(name)) return tag.end;
    if (!BODY_STARTS.some((b) => s.startsWith(b, body)))
      return BODY_STARTS.some((b) => b.startsWith(s.slice(body, body + b.length))) ? 'wait' : tag.end;
    const end = closedXmlCall(s, start, this.reply.valueEnds)?.end;
    const place = this.reply.placeOf(start, end ?? s.length);
    if (end !== undefined && isQuoted(place, !!calledAs)) return end;
    if (end === undefined) {
      if (place.within === 'inline code') return tag.end;
      // A marker before the tag says that this is a call.
      const isShown = start === this.shown ? isMention(s, tag.end) : false;
      if (isShown !== false) return isShown ? tag.end : 'wait';
    }
    this.call = !isQuoted({ ...place, wordsFollow: true }, !!calledAs);
    return 'wait';
  }
}

/** Keys that name a call or describe its wrapper, so they are not arguments when a call's arguments are written flat. */
const NON_ARGUMENT_KEYS = new Set(['name', 'tool', 'tool_name', 'function']);
/** What `type` says of a call on the wire; any other type is a value, and tells a call from other JSON. */
const WIRE_TYPES = new Set<unknown>(['function', 'function_call', 'tool_call', 'tool_use']);

/**
 * The arguments of a call that has no arguments key and writes them beside its name, as `{"name":"grep","pattern":"x"}`.
 * Small models do this often; without it the call would run with no arguments and fail validation.
 */
function flatArguments(fn: Record<string, unknown>): Record<string, unknown> {
  // Tools that take an `id` (jobs, memory, flags) take a number; a wire-format call id is a string like "call_1".
  const isWire = (key: string, v: unknown) =>
    NON_ARGUMENT_KEYS.has(key) || (key === 'type' && WIRE_TYPES.has(v)) || (key === 'id' && typeof v !== 'number');
  return Object.fromEntries(Object.entries(fn).filter(([key, v]) => !isWire(key, v)));
}

/** The call `o` makes, under the name of the tool it stands for; undefined when it is not a call. */
function normalize(o: unknown, known: KnownTools, place: () => Place): ToolCall | undefined {
  if (!o || typeof o !== 'object') return;
  const r = o as Record<string, unknown>;
  const fn = (r.function && typeof r.function === 'object' ? r.function : r) as Record<string, unknown>;
  const written = fn.name ?? fn.tool ?? fn.tool_name ?? fn.function;
  if (typeof written !== 'string') return;
  const { name, calledAs } = resolveToolName(written, known);
  if (!known.has(name)) return;
  const stated = ARGUMENT_KEYS.map((key) => fn[key]).find((value) => value !== undefined && value !== null);
  const shape: Shape = stated === undefined ? 'flat' : 'stated';
  let args: unknown = stated ?? flatArguments(fn);
  if (typeof args === 'string') {
    try {
      args = parseNearJson(args);
    } catch {
      return;
    }
  }
  if (typeof args !== 'object' || args === null) return;
  // Arguments that stood in a string, or beside the name, are another object than the one that was read.
  markDoubt(args, doubtIn(o));
  const made = isMade({
    args: args as Record<string, unknown>,
    shape,
    foreign: !!calledAs,
    describesItself: 'description' in fn,
    takes: known.get?.(name),
    place: place(),
  });
  if (!made) return;
  return { function: { name, arguments: args as Record<string, unknown> } };
}

/**
 * Recover Aider-style edit blocks a model wrote as text instead of calling edit_file:
 *
 *   src/a.ts
 *   <<<<<<< SEARCH
 *   old
 *   =======
 *   new
 *   >>>>>>> REPLACE
 *
 * `mayReason` is as for extractToolCalls.
 */
export function extractEditBlocks(text: string, mayReason = false): { calls: ToolCall[]; rest: string } {
  const lines = text.split('\n');
  const written = (from: number, until: number) => lines.slice(from, until).map((line) => `${line}\n`);
  const blocks: { start: number; end: number; first: number; last: number; call: ToolCall }[] = [];
  let next = 0;
  let offset = 0;
  for (;;) {
    const search = findLine(lines, next, /^[ \t]*<{5,9} ?SEARCH/);
    const middle = findLine(lines, search + 1, /^[ \t]*={5,9}[ \t]*$/);
    const end = findLine(lines, middle + 1, /^[ \t]*>{5,9} ?REPLACE/);
    // Without one of them here, no block can follow either.
    if (search < 0 || middle < 0 || end < 0) break;
    const path = pathAbove(lines, search);
    const isEdit = path && !/\s/.test(path) && /[./]/.test(path);
    const start = offset + written(next, search).join('').length;
    offset = start + written(search, end + 1).join('').length;
    next = end + 1;
    if (!isEdit) continue;
    const [old_string, new_string] = [written(search + 1, middle).join(''), written(middle + 1, end).join('')];
    const call = { function: { name: 'edit_file', arguments: { path, old_string, new_string } } };
    blocks.push({ start, end: offset, first: search, last: end, call });
  }
  const meant = notReasoned(blocks, text, mayReason);
  if (!meant.length) return { calls: [], rest: text };
  let rest = '';
  let from = 0;
  for (const { first, last } of meant) {
    rest += `${written(from, first).join('')}\n`;
    from = last + 1;
  }
  rest += lines.slice(from).join('\n');
  return { calls: meant.map((b) => b.call), rest: dropEmptyFences(rest).trim() };
}

/** The index of the first line from `from` on that `pattern` matches, or -1. */
function findLine(lines: string[], from: number, pattern: RegExp): number {
  for (let i = from; i < lines.length; i++) if (pattern.test(lines[i])) return i;
  return -1;
}

/** The path a model writes above an edit block, before the code fence if it opened one. */
function pathAbove(lines: string[], at: number): string | undefined {
  let i = at - 1;
  while (i >= 0 && (!lines[i].trim() || /^\s*```/.test(lines[i]))) i--;
  const line = lines[i]?.trim();
  if (!line || line.length > 1000) return;
  return line.replace(/^[#*`>\s-]+|[*`:\s]+$/g, '').replace(/^(?:file|path):\s*/i, '');
}
