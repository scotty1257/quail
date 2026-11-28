import type { ToolCall } from 'ollama';

/**
 * Recover tool calls that a small model wrote as plain text, e.g.
 *   <tool_call>{"name":"read_file","arguments":{"path":"a.ts"}}</tool_call>
 *   ```json\n{"name": "read_file", "arguments": {...}}\n```
 *   {"tool": "read_file", "parameters": {...}}
 * Only names in `known` are accepted, so ordinary JSON in an answer is left alone.
 */
export function extractToolCalls(text: string, known: Set<string>): { calls: ToolCall[]; rest: string } {
  const calls: ToolCall[] = [];
  let rest = text;

  for (const { start, end, json } of jsonObjects(text)) {
    let obj: unknown;
    try {
      obj = JSON.parse(json);
    } catch {
      continue;
    }
    for (const candidate of Array.isArray(obj) ? obj : [obj]) {
      const call = normalize(candidate, known);
      if (call) {
        calls.push(call);
        rest = rest.replace(text.slice(start, end), '');
      }
    }
  }

  if (calls.length) rest = stripWrappers(rest);
  return { calls, rest };
}

/**
 * The text around a recovered call, without the markers that wrapped it: `<tool_call>`, Phi and Granite's
 * `<|tool_call|>…<|/tool_call|>`, LFM's `<|tool_call_start|>…<|tool_call_end|>`, Mistral's `[TOOL_CALLS]`,
 * `<function_call>`, and the code fence the JSON sat in (any language tag), once it is empty.
 */
function stripWrappers(text: string): string {
  return text
    .replace(/<\|?\/?tool_calls?(?:_start|_end|_begin)?\|?>/gi, '')
    .replace(/\[\/?TOOL_CALLS\]/g, '')
    .replace(/<\/?function_calls?>/g, '')
    .replace(/```[\w-]*\s*```/g, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/** Keys that open a tool call written as JSON (the ones `normalize` reads a name from). */
const CALL_KEYS = new Set(['name', 'tool', 'tool_name', 'function']);
/** Markers that only ever start a tool call. */
const CALL_MARKERS = ['<tool_call>', '<|tool_call', '[TOOL_CALLS]', '<function_call'];

type Verdict = 'call' | 'wait' | 'text';

/** The index of the first non-whitespace character at or after `j` (s.length when there is none). */
function nextNonSpace(s: string, j: number): number {
  while (j < s.length && /\s/.test(s[j])) j++;
  return j;
}

/** Does a JSON object at `s[i]` (a `{`) look like a tool call? 'wait' until its first key has arrived. */
function objectVerdict(s: string, i: number): Verdict {
  const j = nextNonSpace(s, i + 1);
  if (j === s.length) return 'wait';
  if (s[j] !== '"') return 'text';
  const head = s.slice(j, j + 40);
  const key = /^"([^"]*)"\s*:/.exec(head);
  if (key) return CALL_KEYS.has(key[1]) ? 'call' : 'text';
  return head.length < 40 ? 'wait' : 'text';
}

/** Could a tool call start at `s[i]`? 'wait' while too little of it has arrived to tell. Never copies the tail. */
function verdictAt(s: string, i: number): Verdict {
  const c = s[i];
  if (c !== '<' && c !== '[' && c !== '{' && c !== '`') return 'text';
  for (const m of CALL_MARKERS) {
    if (s.startsWith(m, i)) return 'call';
    if (s.length - i < m.length && m.startsWith(s.slice(i))) return 'wait';
  }
  if (c === '{') return objectVerdict(s, i);
  if (c === '[') {
    const j = nextNonSpace(s, i + 1);
    if (j === s.length) return 'wait';
    return s[j] === '{' ? objectVerdict(s, j) : 'text';
  }
  if (c === '`' && (i === 0 || s[i - 1] === '\n')) {
    if (s.length - i < 3) return '```'.startsWith(s.slice(i)) ? 'wait' : 'text';
    if (!s.startsWith('```', i)) return 'text';
    const nl = s.indexOf('\n', i);
    if (nl < 0) return s.length - i < 40 ? 'wait' : 'text';
    if (!/^(?:json|tool_call|tool_code)?$/i.test(s.slice(i + 3, nl).trim())) return 'text';
    const j = nextNonSpace(s, nl + 1);
    if (j === s.length) return 'wait';
    return s[j] === '{' || s[j] === '[' ? verdictAt(s, j) : 'text';
  }
  return 'text';
}

/**
 * Holds back streamed reply text from the point where a tool call written as text may begin, so the wrapper and
 * the JSON never reach the screen when the call is recovered from the reply. Text before that point streams as
 * usual; held text is shown at the end of the reply when it turned out not to be a call. The price: a JSON code
 * block in an ordinary answer appears when the reply ends rather than while it streams.
 */
export class ToolCallFilter {
  private content = '';
  private shown = 0;
  private holding = false;

  /** Add a streamed chunk; returns the text that can be shown now. */
  push(chunk: string): string {
    this.content += chunk;
    if (this.holding) return '';
    const s = this.content;
    let until = s.length;
    for (let i = this.shown; i < s.length; i++) {
      const v = verdictAt(s, i);
      if (v === 'text') continue;
      until = i;
      if (v === 'call') this.holding = true;
      break;
    }
    const out = s.slice(this.shown, until);
    this.shown = until;
    return out;
  }

  /**
   * The reply ended. `rest` is the reply without the recovered calls, or undefined when none was recovered.
   * Returns what is left to show: the held text, or the part of `rest` that wasn't shown yet.
   */
  finish(rest?: string): string {
    if (rest === undefined) {
      const out = this.content.slice(this.shown);
      this.shown = this.content.length;
      return out;
    }
    // What was shown is the start of the reply, so it is the start of `rest` too, give or take whitespace.
    const before = this.content.slice(0, this.shown).trim();
    return rest.startsWith(before) ? rest.slice(before.length) : '';
  }
}

function normalize(o: unknown, known: Set<string>): ToolCall | undefined {
  if (!o || typeof o !== 'object') return;
  const r = o as Record<string, unknown>;
  const fn = (r.function && typeof r.function === 'object' ? r.function : r) as Record<string, unknown>;
  const name = (fn.name ?? fn.tool ?? fn.tool_name) as string | undefined;
  if (!name || !known.has(name)) return;
  let args = fn.arguments ?? fn.parameters ?? fn.args ?? fn.input ?? {};
  if (typeof args === 'string') {
    try {
      args = JSON.parse(args);
    } catch {
      return;
    }
  }
  if (typeof args !== 'object' || args === null) return;
  return { function: { name, arguments: args as Record<string, unknown> } };
}

/** Yield balanced top-level {...} or [...] spans, respecting strings. */
function* jsonObjects(s: string): Generator<{ start: number; end: number; json: string }> {
  for (let i = 0; i < s.length; i++) {
    const open = s[i];
    if (open !== '{' && open !== '[') continue;
    let depth = 0;
    let inStr = false;
    for (let j = i; j < s.length; j++) {
      const c = s[j];
      if (inStr) {
        if (c === '\\') j++;
        else if (c === '"') inStr = false;
        continue;
      }
      if (c === '"') inStr = true;
      else if (c === '{' || c === '[') depth++;
      else if (c === '}' || c === ']') {
        depth--;
        if (depth === 0) {
          yield { start: i, end: j + 1, json: s.slice(i, j + 1) };
          i = j;
          break;
        }
      }
    }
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
  if (calls.length) rest = rest.replace(/```[\w-]*\s*```/g, '').trim();
  return { calls, rest };
}
