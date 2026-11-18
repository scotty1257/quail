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

  if (calls.length) {
    rest = rest
      .replace(/<\/?tool_call>/g, '')
      .replace(/```(?:json|tool_call)?\s*```/g, '')
      .trim();
  }
  return { calls, rest };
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
