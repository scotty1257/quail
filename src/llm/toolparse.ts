import type { ToolCall } from 'ollama';
import { type KnownTools, renameAliases, resolveToolName, type ToolParameters } from './toolnames';

/**
 * Recover tool calls that a small model wrote as plain text, e.g.
 *   <tool_call>{"name":"read_file","arguments":{"path":"a.ts"}}</tool_call>
 *   ```json\n{"name": "read_file", "arguments": {...}}\n```
 *   {"tool": "read_file", "parameters": {...}}
 * Only a name that stands for a tool in `known` is accepted (resolveToolName, as for a native call), and the call gets
 * that tool's name. An answer can hold JSON with such a name that is no call (a package.json, an example): see
 * `isMade`. `before` is the reply up to `text`, when `text` is only its end.
 */
export function extractToolCalls(text: string, known: KnownTools, before = ''): { calls: ToolCall[]; rest: string } {
  const xml = extractFunctionCalls(text, known, before);
  const calls: ToolCall[] = [...xml.calls];
  let rest = '';
  let kept = 0;

  // The JSON scan runs on the text without the XML calls, so a parameter value that looks like JSON is not a call.
  const source = xml.rest;
  for (const { start, end } of jsonObjects(source)) {
    const place = () => placeOf(before + source, before.length + start, before.length + end);
    const found = callsAt(source, start, end, known, place);
    if (!found.length) continue;
    calls.push(...found);
    rest += source.slice(kept, start);
    kept = end;
  }
  rest += source.slice(kept);

  if (calls.length) rest = stripWrappers(rest);
  return { calls, rest };
}

/** The calls the JSON at `text[start, end)` makes; none when it is not a call. `place` is how it stands in the reply. */
function callsAt(text: string, start: number, end: number, known: KnownTools, place: () => Place): ToolCall[] {
  let obj: unknown;
  try {
    obj = parseNearJson(text.slice(start, end));
  } catch {
    return [];
  }
  const candidates = callCandidates(obj);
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

/** How a possible call stands in the text around it. */
interface Place {
  /** A marker says it is a call: `<tool_call>` before it, or a code block labelled `tool_call` around it. */
  marked: boolean;
  /** What it stands in. A sentence doesn't count for a call behind a marker: that one is on a line of its own. */
  within: 'inline code' | 'code block' | 'sentence' | 'own line';
  /** Whether words follow it, or follow the run of calls it is in. While the reply streams, they may still come. */
  wordsFollow: boolean;
}

/** A marker right before the call, with the code block it may put the call in, or one the call starts with. */
const MARKER_BEFORE =
  /(?:<\|?tool_calls?(?:_start|_begin)?\|?>|\[TOOL_CALLS\]|<function_calls?>)\s*(?:(?:`{3,}|~{3,})[\w-]*\s*)?$/i;
const MARKER_WITHIN = '<function=';
/** The end markers of a call. */
const MARKER_AFTER = /^(?:\s*(?:<[/|][^>\n]*>|\[\/TOOL_CALLS\]))+/;
/** The start of a marker, of which too little has arrived to tell which one. */
const PARTIAL_MARKER = /^(?:<tool_call>\s*)?(?:<[^>\s]*|\[\/\w*)$/;
/** The labels of a code block that holds calls. */
const CALL_LABEL = /^(?:tool_calls?|tool_code)$/i;

/** How the possible call at `text[start, end)` stands in `text`. */
function placeOf(text: string, start: number, end: number): Place {
  const before = text.slice(0, start);
  const lead = before.replace(MARKER_BEFORE, '');
  const line = lead.slice(lead.lastIndexOf('\n') + 1);
  const block = openBlock(lead);
  const labelled = CALL_LABEL.test(block.label);
  const marked = labelled || lead !== before || text.startsWith(MARKER_WITHIN, start);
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
  const xml = /^(?:<tool_call>\s*)?<function=[^>\s]+>(?:[\s\S]*?(<\/function>))?/.exec(s);
  if (xml) return xml[1] ? xml[0].length : 'wait';
  const verdict = verdictAt(s, 0);
  if (verdict !== 'maybe') return verdict === 'wait' ? 'wait' : 0;
  const start = jsonStart(s, 0);
  if (typeof start === 'object') return 0;
  const end = start === 'wait' ? -1 : jsonEnd(s, start);
  return end < 0 ? 'wait' : end;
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

const FUNCTION_BLOCK = /<function=([^>\s]+)>([\s\S]*?)<\/function>/g;

/**
 * Recover calls in the Qwen-style XML shape, `<function=name><parameter=key>value</parameter>…</function>`, with or
 * without a `<tool_call>` wrapper (which stripWrappers removes). Values stay strings: the markup carries no types.
 * A block that names no known tool is left in the text, and so is one the answer only quotes.
 */
function extractFunctionCalls(text: string, known: KnownTools, before: string): { calls: ToolCall[]; rest: string } {
  const calls: ToolCall[] = [];
  const rest = text.replace(FUNCTION_BLOCK, (block, written: string, body: string, at: number) => {
    const { name, calledAs } = resolveToolName(written, known);
    if (!known.has(name)) return block;
    const start = before.length + at;
    if (isQuoted(placeOf(before + text, start, start + block.length), !!calledAs)) return block;
    calls.push({ function: { name, arguments: parameters(body) } });
    return '';
  });
  return { calls, rest };
}

/** The `<parameter=key>value</parameter>` pairs of a function block, as strings. */
function parameters(body: string): Record<string, string> {
  const pairs = [...body.matchAll(/<parameter=([^>\s]+)>([\s\S]*?)<\/parameter>/g)];
  return Object.fromEntries(pairs.map(([, key, value]) => [key, value.replace(/^\n/, '').replace(/\n$/, '')]));
}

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
  'arguments',
  'parameters',
]);
/** Markers that start a tool call; `<tool_call` covers `<tool_call>` and `<tool_calls>`. */
const CALL_MARKERS = ['<tool_call', '<|tool_call', '[TOOL_CALLS]', '<function_call'];

/** 'maybe': a call may start here, hold it back; 'wait': too little has arrived to tell; 'text': show it. */
type Verdict = 'maybe' | 'wait' | 'text';

/** The index of the first non-whitespace character at or after `j` (s.length when there is none). */
function nextNonSpace(s: string, j: number): number {
  while (j < s.length && /\s/.test(s[j])) j++;
  return j;
}

/** Could a JSON object at `s[i]` (a `{`) be a tool call? 'wait' until its first key has arrived. */
function objectVerdict(s: string, i: number): Verdict {
  const j = nextNonSpace(s, i + 1);
  if (j === s.length) return 'wait';
  if (s[j] !== '"') return 'text';
  const head = s.slice(j, j + 40);
  const key = /^"([^"]*)"\s*:/.exec(head);
  if (key) return CALL_KEYS.has(key[1]) ? 'maybe' : 'text';
  return head.length < 40 ? 'wait' : 'text';
}

/** Could a tool call start at `s[i]`? Never copies the tail. `lineStart` says whether `s` itself starts a line. */
function verdictAt(s: string, i: number, lineStart = true): Verdict {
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
  if ((c === '`' || c === '~') && (i === 0 ? lineStart : s[i - 1] === '\n')) {
    const head = s.slice(i, i + 40);
    const opener = /^(?:`{3,}|~{3,})([^\n]*)\n/.exec(head);
    if (!opener) return head.length < 40 && /^(?:`{1,2}|~{1,2}|(?:`{3}|~{3})[^\n]*)$/.test(head) ? 'wait' : 'text';
    if (!/^(?:json|tool_calls?|tool_code)?$/i.test(opener[1].trim())) return 'text';
    const j = nextNonSpace(s, i + opener[0].length);
    if (j === s.length) return 'wait';
    return s[j] === '{' || s[j] === '[' ? verdictAt(s, j) : 'text';
  }
  return 'text';
}

/**
 * Where the JSON of a held candidate starts: the candidate itself, the first line of its fence, or what follows its
 * marker. 'wait' until that has arrived; a number past the marker when no JSON follows it (it was only a mention).
 */
function jsonStart(s: string, h: number): number | 'wait' | { release: number } {
  let end: number;
  if (s.startsWith('[TOOL_CALLS]', h)) end = h + '[TOOL_CALLS]'.length;
  else if (s[h] === '{' || s[h] === '[') return h;
  else if (s[h] === '`' || s[h] === '~') end = s.indexOf('\n', h) + 1;
  else {
    const gt = s.indexOf('>', h);
    if (gt < 0) return s.length - h < 40 ? 'wait' : { release: h + 1 };
    end = gt + 1;
  }
  const j = nextNonSpace(s, end);
  if (j === s.length) return 'wait';
  return s[j] === '{' || s[j] === '[' ? j : { release: end };
}

/**
 * Holds back streamed reply text where a tool call written as text may begin, so its wrapper and JSON never reach
 * the screen when the call is recovered from the reply. Once the held JSON is complete it is either a call to a
 * known tool (held to the end of the reply, whose text after the call is then shown cleaned) or not, and then it
 * is shown at once and streaming carries on. JSON that only might be a call shows when its last brace arrives.
 *
 * What was shown is kept apart from what wasn't. As one string, each piece returned was a slice of the reply so far, and
 * a slice keeps the string it was cut from in memory: halfway through 480 KB of answer, that was 600 MB of copies.
 */
export class ToolCallFilter {
  /** The reply as shown so far, and the rest of it, which is all that is searched. */
  private shown = '';
  private tail = '';
  /** Whether `tail` starts a line of the reply. */
  private lineStart = true;
  /** A call may start where `tail` does. */
  private held = false;
  /** The held candidate's JSON, scanned incrementally: where it starts and ends, how far the scan got, and its state. */
  private json = { start: -1, end: -1, at: 0, depth: 0, inStr: false };
  /** A call to a known tool was found: all of `tail` waits for the end of the reply. */
  private call = false;

  constructor(private readonly known: KnownTools) {}

  /** Add a streamed chunk; returns the text that can be shown now. */
  push(chunk: string): string {
    this.tail += chunk;
    let out = '';
    while (!this.call) {
      if (this.held) {
        const r = this.resolve();
        if (r === 'wait') break;
        out += this.release(r);
        continue;
      }
      const s = this.tail;
      let i = 0;
      let v: Verdict = 'text';
      for (; i < s.length; i++) {
        v = verdictAt(s, i, this.lineStart);
        if (v !== 'text') break;
      }
      out += this.release(i);
      if (v !== 'maybe') break;
      this.held = true;
    }
    return out;
  }

  /**
   * The reply ended; `recovered` says whether calls were recovered from its text. Returns what is left to show:
   * the held text as it was, or, after a recovered call, the held part's text without the call and its wrapper.
   */
  finish(recovered: boolean): string {
    const { shown, tail } = this;
    this.shown += tail;
    this.tail = '';
    if (!recovered) return tail;
    const r = extractToolCalls(tail, this.known, shown);
    return r.calls.length ? r.rest : tail;
  }

  /** Take the first `until` characters off `tail`, to show them. */
  private release(until: number): string {
    const out = this.tail.slice(0, until);
    this.tail = this.tail.slice(until);
    this.shown += out;
    if (out) this.lineStart = out.endsWith('\n');
    this.held = false;
    this.json.start = -1;
    return out;
  }

  /** The held candidate: still open ('wait'), a call (held from now on), or not a call (show up to the index). */
  private resolve(): number | 'wait' {
    const s = this.tail;
    if (this.json.start < 0) {
      const j = jsonStart(s, 0);
      if (j === 'wait') return 'wait';
      if (typeof j === 'object') return j.release;
      this.json = { start: j, end: -1, at: j, depth: 0, inStr: false };
    }
    if (this.json.end < 0) this.json.end = this.scan();
    const { start, end } = this.json;
    if (end < 0) return 'wait';
    const before = this.shown.length;
    const place = placeOf(this.shown + s, before + start, before + end);
    const isCall = (wordsFollow: boolean) =>
      callsAt(s, start, end, this.known, () => ({ ...place, wordsFollow })).length > 0;
    if (!isCall(place.wordsFollow)) return end;
    // A call so far. It stays held for good, unless words after it would make it one the answer only shows.
    this.call = isCall(true);
    return 'wait';
  }

  /** Continue the bracket scan of the held JSON; the index after its closing bracket, or -1 while it is open. */
  private scan(): number {
    const s = this.tail;
    const st = this.json;
    for (; st.at < s.length; st.at++) {
      const c = s[st.at];
      if (st.inStr) {
        if (c === '\\') st.at++;
        else if (c === '"') st.inStr = false;
      } else if (c === '"') st.inStr = true;
      else if (c === '{' || c === '[') st.depth++;
      else if ((c === '}' || c === ']') && --st.depth === 0) return ++st.at;
    }
    return -1;
  }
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
 * Turns the near-JSON small models write into JSON: a comma before `}` or `]`, Python's True/False/None, and a raw
 * newline, tab or other control character inside a string, which is escaped. Other text inside double quotes is copied
 * untouched, so `"x, }"` stays as written. Single quotes are left alone: ToolCallFilter only holds back an object whose
 * first key is double-quoted, so a single-quoted call would show on screen and then run, and swapping quotes would turn
 * an escaped apostrophe in a string into a double quote.
 */
function repairJson(text: string): string {
  const word = /[A-Za-z_]\w*/y;
  const literals: Record<string, string> = { True: 'true', False: 'false', None: 'null' };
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
    } else {
      out += c;
    }
  }
  return out;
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
  const written = fn.name ?? fn.tool ?? fn.tool_name;
  if (typeof written !== 'string') return;
  const { name, calledAs } = resolveToolName(written, known);
  if (!known.has(name)) return;
  const stated = fn.arguments ?? fn.parameters ?? fn.args ?? fn.input ?? undefined;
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

/** The index after the bracket that closes the one at `s[start]`, respecting strings, or -1 while it is open. */
function jsonEnd(s: string, start: number): number {
  let depth = 0;
  let inStr = false;
  for (let i = start; i < s.length; i++) {
    const c = s[i];
    if (inStr) {
      if (c === '\\') i++;
      else if (c === '"') inStr = false;
    } else if (c === '"') inStr = true;
    else if (c === '{' || c === '[') depth++;
    else if ((c === '}' || c === ']') && --depth === 0) return i + 1;
  }
  return -1;
}

/** Yield balanced top-level {...} or [...] spans. */
function* jsonObjects(s: string): Generator<{ start: number; end: number }> {
  for (let start = 0; start < s.length; start++) {
    if (s[start] !== '{' && s[start] !== '[') continue;
    const end = jsonEnd(s, start);
    if (end < 0) continue;
    yield { start, end };
    start = end - 1;
  }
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
