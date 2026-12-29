import type { Message } from 'ollama';
import { CALL_TOOL } from '../tools/meta';
import type { StoredMessage } from './request';

// Kept apart from request.ts, which imports refusedpicture.ts and through it egress.ts. egress.ts and storedcall.ts use
// these, and importing request.ts from them made a cycle. Its modules wait on src/store/db.ts at load (top-level
// await), and a bundled build (esbuild) hangs before it starts on such a cycle.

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

/**
 * Unwrap call_tool(name, arguments) into the call it stands for. A call_tool without a usable name unwraps to '',
 * which no tool has, so it takes the unknown-tool path.
 */
export function unwrapCall(name: string, args: unknown): { name: string; args: unknown } {
  if (name !== CALL_TOOL) return { name, args };
  const a = canonicalArguments(args);
  return { name: String(a.name ?? ''), args: a.arguments ?? {} };
}

/** `m` with the text and calls that requests to `model` carry for it: its own, unless they were shortened for it. */
export function asSent<M extends Message>(m: M, model: string | undefined): M {
  const { sentTo, ...whole } = m as M & StoredMessage;
  if (!sentTo) return m;
  return { ...whole, ...(model === undefined ? {} : sentTo[model]) } as unknown as M;
}
