import type { ToolCall } from 'ollama';
import { type JsonScan, missing, nextNonSpace, parseNearJson, scanFrom, scanJson } from './nearjson';
import { type KnownTools, renameAliases, resolveToolName, type ToolParameters } from './toolnames';
import { closedXmlCall, FUNCTION_TAG, functionTag, xmlCall } from './xmlcall';

/**
 * Recover tool calls that a small model wrote as plain text, e.g.
 *   <tool_call>{"name":"read_file","arguments":{"path":"a.ts"}}</tool_call>
 *   ```json\n{"name": "read_file", "arguments": {...}}\n```
 *   {"tool": "read_file", "parameters": {...}}
 *   <function=read_file><parameter=path>a.ts</parameter></function>
 * Only a name that stands for a tool in `known` is accepted (resolveToolName, as for a native call), and the call gets
 * that tool's name. An answer can hold JSON with such a name that is no call (a package.json, an example): see
 * `isMade`. `before` is the reply up to `text`, when `text` is only its end. `ended` says the model ended the reply
 * itself: a call at its very end that lacks a last bracket or end tag is then whole, and otherwise it was cut short.
 */
export function extractToolCalls(
  text: string,
  known: KnownTools,
  o: { before?: string; ended?: boolean } = {},
): { calls: ToolCall[]; rest: string } {
  const before = o.before ?? '';
  const reply = before + text;
  const calls: ToolCall[] = [];
  let rest = '';
  let kept = before.length;
  let from = before.length;
  // One pass over both shapes, so what one holds in a string or a parameter is never taken for a call in the other.
  // A scan that reaches the end of the reply says which brackets stay open. Scanning again from each of them would take
  // seconds in a long run of them, and only one right after a marker can still be a call.
  const unclosed = new Set<number>();
  for (const { index } of reply.matchAll(CALL_START)) {
    if (index < from) continue;
    if (unclosed.has(index) && !MARKER_BEFORE.test(reply.slice(Math.max(0, index - 80), index))) continue;
    const read =
      reply[index] === '<' ? readXml(reply, index, known, o.ended) : readJson(reply, index, known, { ended: o.ended });
    from = read.end;
    for (const at of read.unclosed ?? []) unclosed.add(at);
    if (!read.calls.length) continue;
    calls.push(...read.calls);
    rest += reply.slice(kept, index);
    kept = read.end;
  }
  rest += reply.slice(kept);

  if (calls.length) rest = stripWrappers(rest);
  return { calls, rest };
}

/** Where a call may start: a bracket, or a tag of the XML shape. */
const CALL_START = /[{[]|<function=/g;

/** The calls that start at an index of a reply, and where to look for the next one. */
interface Read {
  calls: ToolCall[];
  end: number;
  /** The brackets in it that nothing in the reply closes. */
  unclosed?: number[];
}

/**
 * The calls the JSON at `s[start]` makes. `wordsFollow` asks what it would be if words came after it, whatever does.
 */
function readJson(
  s: string,
  start: number,
  known: KnownTools,
  o: { ended?: boolean; wordsFollow?: boolean } = {},
): Read {
  const scan = scanFrom(start);
  const found = scanJson(s, scan);
  const unclosed = found < 0 ? scan.open.map((bracket) => bracket.at) : [];
  if (found < 0 && (!o.ended || scan.inString)) return { calls: [], end: start + 1, unclosed };
  const end = found < 0 ? s.length : found;
  const lacks = missing(scan);
  let place: Place | undefined;
  const placed = () => {
    place ??= placeOf(s, start, end);
    return o.wordsFollow ? { ...place, wordsFollow: true } : place;
  };
  // Brackets the model forgot are added only behind a marker, which says this is a call it had finished.
  const value = lacks && !placed().marked ? undefined : nearJson(s.slice(start, end) + lacks);
  const calls = value === undefined ? [] : callsIn(value, known, placed);
  // Text in brackets that is not JSON may hold a call, as in "the { bug: <function=…".
  const isText = !!lacks || (value === undefined && s.slice(start, end).includes(FUNCTION_TAG));
  return { calls, end: !calls.length && isText ? start + 1 : end, unclosed };
}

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

/** The call the XML at `s[start]` makes (see xmlcall.ts). */
function readXml(s: string, start: number, known: KnownTools, ended: boolean | undefined): Read {
  const written = functionTag(s, start);
  if (!written) return { calls: [], end: start + 1 };
  const { name, calledAs } = resolveToolName(written.name, known);
  const call = xmlCall(s, start, { takes: known.get?.(name), ended });
  // Only the tag, in an answer about it. With parameters it is a call cut short, and the rest of the reply is its text.
  if (!call)
    return { calls: [], end: s.startsWith('<parameter=', nextNonSpace(s, written.end)) ? s.length : written.end };
  const made = known.has(name) && !isQuoted(placeOf(s, start, call.end), !!calledAs);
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

/** A marker right before the call, with the code block it may put the call in. The XML shape is a marker itself. */
const MARKER_BEFORE =
  /(?:<\|?tool_calls?(?:_start|_begin)?\|?>|\[TOOL_CALLS\]|<function_calls?>)\s*(?:(?:`{3,}|~{3,})[\w-]*\s*)?$/i;
/** The end markers of a call. */
const MARKER_AFTER = /^(?:\s*(?:<[/|][^>\n]*>|\[\/TOOL_CALLS\]))+/;
/** The start of an end marker, of which too little has arrived to tell. */
const PARTIAL_MARKER = /^(?:<[^>\s]*|\[\/\w*)$/;
/** The labels of a code block that holds calls. */
const CALL_LABEL = /^(?:tool_calls?|tool_code)$/i;

/** How the possible call at `text[start, end)` stands in `text`. */
function placeOf(text: string, start: number, end: number): Place {
  const before = text.slice(0, start);
  const lead = before.replace(MARKER_BEFORE, '');
  const line = lead.slice(lead.lastIndexOf('\n') + 1);
  const block = openBlock(lead);
  const labelled = CALL_LABEL.test(block.label);
  const marked = labelled || lead !== before || text.startsWith(FUNCTION_TAG, start);
  const wordsFollow = wordsAfter(text.slice(end), block.fence);
  if (endsInInlineCode(line)) return { marked, within: 'inline code', wordsFollow };
  if (block.fence && !labelled) return { marked, within: 'code block', wordsFollow };
  return { marked, within: marked || !line.trim() ? 'own line' : 'sentence', wordsFollow };
}

/**
 * The code block still open at the end of `text`: its fence, of three or more backticks or tildes, and its label. Both
 * are empty when none is open. A block ends at a fence of its own kind and at least its own length, so one that shows
 * Markdown can hold others.
 */
function openBlock(text: string): { fence: string; label: string } {
  let open = { fence: '', label: '' };
  for (const [, fence, after] of text.matchAll(/^[ \t]*(`{3,}|~{3,})([^\n]*)$/gm)) {
    const label = after.trim();
    if (!open.fence) open = label.includes('`') ? open : { fence, label };
    else if (!label && fence.startsWith(open.fence)) open = { fence: '', label: '' };
  }
  return open;
}

/** Whether inline code is still open at the end of `line`: a run of one or two backticks, or `<code>`, with no other. */
function endsInInlineCode(line: string): boolean {
  const ticks = line.replace(/`{3,}/g, '').match(/`+/g) ?? [];
  return ticks.length % 2 === 1 || /<code\b[^>]*>\s*$/i.test(line);
}

/**
 * Whether words come after a call, given the `text` after it and the fence of the code block it is in. Calls that
 * follow it belong to the same run, so what comes after the last one decides. A code block that holds no call is part
 * of what the answer says. False while too little has arrived to tell.
 */
function wordsAfter(text: string, fence: string): boolean {
  let next = text;
  for (;;) {
    next = next.replace(MARKER_AFTER, '').trimStart();
    const closing = /^(`{3,}|~{3,})[ \t]*(?=\n|$)/.exec(next);
    if (fence && closing?.[1].startsWith(fence)) {
      next = next.slice(closing[0].length).trimStart();
      fence = '';
    }
    if (!next || PARTIAL_MARKER.test(next)) return false;
    const length = callLength(next);
    if (length === 'wait') return false;
    if (!length) return true;
    fence = /^(?:`{3,}|~{3,})/.exec(next)?.[0] ?? fence;
    next = next.slice(length);
  }
}

/** How much of `s` the call it opens with takes, its marker or fence included: 0 when it opens with none. */
function callLength(s: string): number | 'wait' {
  const verdict = verdictAt(s, 0);
  if (verdict !== 'maybe') return verdict === 'wait' ? 'wait' : 0;
  const start = callStart(s, 0);
  if (start === 'wait') return 'wait';
  if (typeof start === 'object') return 0;
  const end = s[start] === '<' ? closedXmlCall(s, start)?.end : scanJson(s, scanFrom(start));
  return end === undefined || end < 0 ? 'wait' : end;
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
  const blocks = /^[ \t]*(`{3,}|~{3,})[\w-]*[ \t]*\n([\s\S]*?)^[ \t]*\1[ \t]*$/gm;
  return text.replace(blocks, (block, _fence, body: string) => (body.trim() ? block : ''));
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

/** The keys models put a call's arguments under. */
const ARGUMENT_KEYS = ['arguments', 'parameters', 'params', 'args', 'input', 'tool_input'];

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

/** Could a tool call start at `s[i]`? Never copies the tail. */
function verdictAt(s: string, i: number): Verdict {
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
  if ((c === '`' || c === '~') && (i === 0 || s[i - 1] === '\n')) {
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
  if (s[h] === '{' || (s[h] === '[' && !s.startsWith('[TOOL_CALLS]', h)) || s.startsWith(FUNCTION_TAG, h)) return h;
  const close = s[h] === '<' ? '>' : s[h] === '[' ? ']' : '\n';
  const end = s.indexOf(close, h) + 1;
  if (!end) return s.length - h < 40 ? 'wait' : { release: h + 1 };
  const j = nextNonSpace(s, end);
  if (j === s.length) return 'wait';
  if (s[j] === '{') return j;
  const next = verdictAt(s, j);
  return next === 'maybe' ? callStart(s, j) : next === 'wait' ? 'wait' : { release: end };
}

/** A held call at `start` that has not been read yet; -1 for none. */
const unread = (start: number) => ({ start, end: -1, scan: scanFrom(Math.max(start, 0)), isCall: false });

/** What can follow the tag that opens a call in the XML shape. */
const BODY_STARTS = ['<parameter=', '</function>', '{'];

/**
 * Holds back streamed reply text where a tool call written as text may begin, so its wrapper and JSON never reach
 * the screen when the call is recovered from the reply. Once the held JSON is complete it is either a call to a
 * known tool (held to the end of the reply, whose text after the call is then shown cleaned) or not, and then it
 * is shown at once and streaming carries on. JSON that only might be a call shows when its last brace arrives.
 */
export class ToolCallFilter {
  private content = '';
  private shown = 0;
  /** Where the held candidate starts, while one is held. */
  private hold = -1;
  /**
   * The held candidate's call: where it starts and ends, -1 until known, how far the scan of its JSON got, and whether
   * it is a call as far as the reply goes.
   */
  private held: { start: number; end: number; scan: JsonScan; isCall: boolean } = unread(-1);
  /** A call to a known tool was found: everything from `hold` on waits for the end of the reply. */
  private call = false;

  constructor(private readonly known: KnownTools) {}

  /** Add a streamed chunk; returns the text that can be shown now. */
  push(chunk: string): string {
    this.content += chunk;
    let out = '';
    while (!this.call) {
      if (this.hold >= 0) {
        const r = this.resolve();
        if (r === 'wait') break;
        out += this.release(r);
        continue;
      }
      const s = this.content;
      let i = this.shown;
      let v: Verdict = 'text';
      for (; i < s.length; i++) {
        v = verdictAt(s, i);
        if (v !== 'text') break;
      }
      out += this.release(i);
      if (v !== 'maybe') break;
      this.hold = i;
    }
    return out;
  }

  /**
   * The reply ended; `recovered` says whether calls were recovered from its text, and `ended` whether the model ended
   * it (see extractToolCalls). Returns what is left to show: the held text as it was, or, after a recovered call, the
   * held part's text without the call and its wrapper.
   */
  finish(recovered: boolean, ended = false): string {
    const shown = this.content.slice(0, this.shown);
    const unshown = this.content.slice(this.shown);
    this.shown = this.content.length;
    if (!recovered) return unshown;
    const r = extractToolCalls(unshown, this.known, { before: shown, ended });
    return r.calls.length ? r.rest : unshown;
  }

  private release(until: number): string {
    // Copied: a slice keeps the whole string it was cut from in memory, which halfway through 480 KB of answer was
    // 600 MB. As utf16le, a piece that ends in the middle of an emoji stays as it is.
    const out = Buffer.from(this.content.slice(this.shown, until), 'utf16le').toString('utf16le');
    this.shown = until;
    this.hold = -1;
    this.held = unread(-1);
    return out;
  }

  /** The held candidate: still open ('wait'), a call (held from now on), or not a call (show up to the index). */
  private resolve(): number | 'wait' {
    const s = this.content;
    if (this.held.start < 0) {
      const start = callStart(s, this.hold);
      if (start === 'wait') return 'wait';
      if (typeof start === 'object') return start.release;
      this.held = unread(start);
    }
    return s[this.held.start] === '<' ? this.resolveXml() : this.resolveJson();
  }

  private resolveJson(): number | 'wait' {
    const { start, scan } = this.held;
    if (this.held.end < 0) this.held.end = scanJson(this.content, scan);
    if (this.held.end < 0) return 'wait';
    // Once it is a call, only words after it can still make it one the answer shows: no need to read it again.
    if (this.held.isCall && !placeOf(this.content, start, this.held.end).wordsFollow) return 'wait';
    const read = readJson(this.content, start, this.known);
    if (!read.calls.length) return read.end;
    this.held.isCall = true;
    // Held for good when words after it would change nothing.
    this.call = readJson(this.content, start, this.known, { wordsFollow: true }).calls.length > 0;
    return 'wait';
  }

  /** A block in the XML shape is known for a call by its tag and what follows it, before its parameters arrive. */
  private resolveXml(): number | 'wait' {
    const s = this.content;
    const { start } = this.held;
    const tag = functionTag(s, start);
    if (!tag) return /^\S{0,80}$/.test(s.slice(start)) ? 'wait' : start + 1;
    const { name, calledAs } = resolveToolName(tag.name, this.known);
    const body = s.slice(nextNonSpace(s, tag.end));
    if (!this.known.has(name) || !BODY_STARTS.some((b) => body.startsWith(b) || b.startsWith(body))) return tag.end;
    if (!BODY_STARTS.some((b) => body.startsWith(b))) return 'wait';
    const end = closedXmlCall(s, start)?.end;
    const place = placeOf(s, start, end ?? s.length);
    if (end !== undefined && isQuoted(place, !!calledAs)) return end;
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
 */
export function extractEditBlocks(text: string): { calls: ToolCall[]; rest: string } {
  const re = /^[ \t]*<{5,9} ?SEARCH[^\n]*\n([\s\S]*?)^[ \t]*={5,9}[ \t]*\n([\s\S]*?)^[ \t]*>{5,9} ?REPLACE[^\n]*$/gm;
  const calls: ToolCall[] = [];
  let rest = text;
  for (let m = re.exec(text); m; m = re.exec(text)) {
    const before = text.slice(0, m.index).split('\n').reverse();
    const pathLine = before.find((l) => l.trim() && !/^\s*```/.test(l))?.trim();
    const path = pathLine?.replace(/^[#*`>\s-]+|[*`:\s]+$/g, '').replace(/^(?:file|path):\s*/i, '');
    if (!path || /\s/.test(path) || !/[./]/.test(path)) continue;
    calls.push({ function: { name: 'edit_file', arguments: { path, old_string: m[1], new_string: m[2] } } });
    rest = rest.replace(m[0], '');
  }
  if (calls.length) rest = dropEmptyFences(rest).trim();
  return { calls, rest };
}
