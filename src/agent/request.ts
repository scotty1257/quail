import type { Message, Tool, ToolCall } from 'ollama';

/**
 * The only code that turns session state into a request body.
 *
 * A model server can reuse its KV cache only for the part of a prompt that is byte-identical to what it saw
 * before. So the request is assembled from:
 * - a frozen prefix (system prompt + tool schemas), fixed for the life of the session, and
 * - an append-only history whose messages are serialized canonically, so the same state always produces the
 *   same bytes and an earlier message never changes once it has been sent.
 * Volatile facts (time, git status, plan, finished jobs) ride on the newest message as a reminder and then stay
 * in history verbatim.
 */

export type ReasoningReplay = 'preserve' | 'drop';

export interface FrozenPrefix {
  system: string;
  tools: Tool[];
}

export interface RequestState {
  prefix: FrozenPrefix;
  history: readonly Message[];
  reasoning: ReasoningReplay;
}

export interface BuiltRequest {
  messages: Message[];
  tools?: Tool[];
}

/** Pure: same state → same request, byte for byte. */
export function buildRequest(state: RequestState): BuiltRequest {
  const messages: Message[] = [{ role: 'system', content: state.prefix.system }];
  for (const m of state.history) messages.push(canonicalMessage(m, state.reasoning));
  return state.prefix.tools.length ? { messages, tools: state.prefix.tools } : { messages };
}

/** Line endings and control characters a tool can emit that would otherwise make equal results differ. */
// eslint-disable-next-line no-control-regex
const ANSI = /\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[@-Z\\-_]/g;
// eslint-disable-next-line no-control-regex
const CONTROL = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g;

/** Normalize text before it enters history: LF line endings, no terminal escapes or stray control characters. */
export function normalizeText(s: string): string {
  return s.replace(/\r\n?/g, '\n').replace(ANSI, '').replace(CONTROL, '');
}

/**
 * Tool-call arguments as an object, in the order the model wrote them: chat templates iterate the mapping, so
 * sorting (or re-serializing as a string) would render text that differs from what the model generated — and
 * from what the server has cached.
 */
export function canonicalArguments(args: unknown): Record<string, unknown> {
  if (typeof args === 'string') {
    try {
      const parsed = JSON.parse(args) as unknown;
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : {};
    } catch {
      return {};
    }
  }
  return args && typeof args === 'object' && !Array.isArray(args) ? (args as Record<string, unknown>) : {};
}

export function canonicalToolCall(tc: ToolCall): ToolCall {
  return { function: { name: tc.function.name, arguments: canonicalArguments(tc.function.arguments) } };
}

/**
 * One message in canonical form: fixed key order (role, content, thinking, images, tool_calls, tool_name),
 * empty optional fields left out, tool-call arguments as ordered objects.
 */
export function canonicalMessage(m: Message, reasoning: ReasoningReplay = 'preserve'): Message {
  const out: Message = { role: m.role, content: m.content ?? '' };
  if (m.role === 'assistant' && reasoning === 'preserve' && m.thinking) out.thinking = m.thinking;
  if (m.images?.length) out.images = m.images;
  if (m.tool_calls?.length) out.tool_calls = m.tool_calls.map(canonicalToolCall);
  if (m.role === 'tool' && m.tool_name) out.tool_name = m.tool_name;
  return out;
}

/** Deterministic JSON with sorted keys, for hashing state that quail itself authors. */
export function stableStringify(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(stableStringify).join(',')}]`;
  if (v && typeof v === 'object')
    return `{${Object.keys(v as object)
      .sort()
      .filter((k) => (v as Record<string, unknown>)[k] !== undefined)
      .map((k) => `${JSON.stringify(k)}:${stableStringify((v as Record<string, unknown>)[k])}`)
      .join(',')}}`;
  return JSON.stringify(v);
}

/** Deep copy and freeze tool schemas so nothing can change them after the session's first request. */
export function freezeTools(tools: Tool[]): Tool[] {
  const deepFreeze = <T>(o: T): T => {
    if (o && typeof o === 'object') {
      Object.freeze(o);
      for (const v of Object.values(o)) deepFreeze(v);
    }
    return o;
  };
  return deepFreeze(structuredClone(tools));
}
