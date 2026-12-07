import type { Tool } from 'ollama';
import { z } from 'zod';
import type { Config } from '../config';
import type { Offline } from '../sandbox';

/**
 * safe    — read-only, local: always runs
 * network — reads from the internet: runs unless config.autoApproveNetwork = false
 * write   — changes files: asks unless auto mode
 * exec    — runs a shell command: asks unless auto mode (dangerous commands always ask)
 */
export type Risk = 'safe' | 'network' | 'write' | 'exec';

export interface PlanStep {
  text: string;
  status: 'pending' | 'in_progress' | 'done';
}

export interface ToolContext {
  cwd: string;
  config: Config;
  signal: AbortSignal;
  /** Run shell commands inside the OS sandbox (set for auto-approved commands). */
  sandbox?: boolean;
  /**
   * Set once the conversation is tainted (src/agent/egress.ts): a sandboxed command runs with the network off, and a
   * failed one gets the note saying why and how to let it out.
   */
  offline?: Offline;
  /** The session's plan (the plan tool reads and updates it). */
  plan?: PlanStep[];
  setPlan?: (steps: PlanStep[]) => void;
  /** Run a subagent with a fresh context; resolves to its final report. */
  spawnAgent?: (
    agent: string,
    task: string,
    signal: AbortSignal,
    progress: (text: string) => void,
  ) => Promise<ToolResult>;
  /** Live one-line progress for long tools (shown in place of the spinner label). */
  progress?: (text: string) => void;
  /** True when this exact tool output is still in the conversation (lets read_file skip re-sending a file). */
  inContext?: (tool: string, output: string) => boolean;
  /** True when deny or ask rules cover this file for this tool, so a search leaves it out of what it shows. */
  readBlocked?: (tool: string, abs: string) => boolean;
}

export interface ToolResult {
  /** What the model sees. */
  output: string;
  /** One-line summary for the UI. */
  summary?: string;
  /** Optional rich detail (e.g. a colored diff) for the UI. */
  display?: string;
  isError?: boolean;
  /** Don't show this result in the transcript. */
  hidden?: boolean;
  /**
   * run_command: quail's sandbox blocked a write (and where, when the output said). The session offers to run the
   * command again outside the sandbox; the model never sees this field, only the hint in `output`.
   */
  sandboxBlocked?: { path?: string };
}

export interface ToolDef<S extends z.ZodObject = z.ZodObject> {
  name: string;
  description: string;
  schema: S;
  risk: Risk | ((args: z.infer<S>, ctx: ToolContext) => Risk);
  /** Short human label for the call, e.g. the path or command. */
  label?: (args: z.infer<S>) => string;
  /** Something to show before asking for approval (a diff, the command…). */
  preview?: (args: z.infer<S>, ctx: ToolContext) => Promise<string | undefined>;
  /**
   * The tool can send data off this machine although its risk isn't 'network' (an MCP tool: a remote server, or a
   * local one quail can't see into). The egress guard (src/agent/egress.ts) asks about it once a secret was read.
   */
  sendsOut?: boolean;
  /** The tool reads files quail can't check (an MCP file server): the egress guard counts every call as a taint. */
  readsFiles?: boolean;
  /** Returns a reason when the call must be confirmed even in auto mode. */
  alwaysAsk?: (args: z.infer<S>, ctx: ToolContext) => string | undefined;
  run: (args: z.infer<S>, ctx: ToolContext) => Promise<ToolResult | string>;
  /** Token cap for this tool's output (default: tools.maxOutputTokens). */
  maxOutputTokens?: number;
  /** How the model can see output that was cut, e.g. "read_file again with offset/limit". */
  outputHint?: string;
  /** "extra": not declared to the model up front; reachable through tool_search / call_tool (see tools/meta.ts). */
  tier?: 'core' | 'extra';
}

export function defineTool<S extends z.ZodObject>(def: ToolDef<S>): ToolDef {
  return def as unknown as ToolDef;
}

function clean(schema: unknown): unknown {
  if (Array.isArray(schema)) return schema.map(clean);
  if (!schema || typeof schema !== 'object') return schema;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(schema)) {
    if (k === '$schema' || k === 'additionalProperties') continue;
    if ((k === 'minimum' || k === 'maximum') && Math.abs(v as number) >= Number.MAX_SAFE_INTEGER) continue;
    out[k] = clean(v);
  }
  return out;
}

export function toOllamaTool(t: ToolDef): Tool {
  return {
    type: 'function',
    function: {
      name: t.name,
      description: t.description,
      parameters: clean(z.toJSONSchema(t.schema)) as Tool['function']['parameters'],
    },
  };
}

/**
 * Reads a boolean the way small models write one: Python's True, yes, 1. Anything else comes back unchanged so zod
 * rejects it; reading it as false would quietly drop the flag (run_command background: "True" ran in the foreground).
 */
export function boolFromString(v: string): boolean | string {
  const s = v.trim().toLowerCase();
  if (['true', 'yes', '1'].includes(s)) return true;
  if (['false', 'no', '0'].includes(s)) return false;
  return v;
}

/** Parses a JSON string for an array or object field; anything else comes back unchanged for zod to reject. */
function jsonFromString(v: string, type: 'array' | 'object'): unknown {
  let parsed: unknown;
  try {
    parsed = JSON.parse(v);
  } catch {
    return v;
  }
  if (type === 'array') return Array.isArray(parsed) ? parsed : v;
  const isObject = parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed);
  return isObject ? parsed : v;
}

/**
 * Validate arguments, coercing the usual small-model mistakes: numbers and booleans sent as strings (see
 * boolFromString), and arrays or objects sent as a JSON string. Values that can't be read are left for zod to reject.
 */
export function parseArgs(
  t: ToolDef,
  raw: unknown,
): { ok: true; args: Record<string, unknown> } | { ok: false; error: string } {
  let input = raw;
  if (typeof input === 'string') {
    try {
      input = JSON.parse(input);
    } catch {
      input = {};
    }
  }
  const first = t.schema.safeParse(input ?? {});
  if (first.success) return { ok: true, args: first.data as Record<string, unknown> };

  const shape = t.schema.shape as Record<string, z.ZodType>;
  const coerced: Record<string, unknown> = { ...(input as Record<string, unknown>) };
  for (const [k, v] of Object.entries(coerced)) {
    const field = shape[k];
    if (!field || typeof v !== 'string') continue;
    const type = (z.toJSONSchema(field) as { type?: string }).type;
    if (type === 'number' || type === 'integer') coerced[k] = Number(v);
    else if (type === 'boolean') coerced[k] = boolFromString(v);
    else if (type === 'array' || type === 'object') coerced[k] = jsonFromString(v, type);
  }
  const second = t.schema.safeParse(coerced);
  if (second.success) return { ok: true, args: second.data as Record<string, unknown> };
  const issues = second.error.issues.map((i) => `- ${i.path.join('.') || 'arguments'}: ${i.message}`).join('\n');
  return {
    ok: false,
    error: `Invalid arguments for ${t.name} — nothing was run.\n${issues}\nExpected: ${signature(t)}\nCall it again with corrected arguments.`,
  };
}

/** One-line parameter summary from a tool's schema: name(path: string, offset?: integer, …). */
export function signature(t: ToolDef): string {
  const js = z.toJSONSchema(t.schema) as {
    properties?: Record<string, { type?: string | string[]; enum?: unknown[]; anyOf?: { type?: string }[] }>;
    required?: string[];
  };
  const req = new Set(js.required ?? []);
  const params = Object.entries(js.properties ?? {}).map(([k, v]) => {
    const type = v.enum
      ? v.enum.map((e) => JSON.stringify(e)).join('|')
      : Array.isArray(v.type)
        ? v.type.join('|')
        : (v.type ??
          v.anyOf
            ?.map((a) => a.type)
            .filter(Boolean)
            .join('|') ??
          'any');
    return `${k}${req.has(k) ? '' : '?'}: ${type}`;
  });
  return `${t.name}(${params.join(', ')})`;
}

export function truncate(s: string, max = 12000): string {
  if (s.length <= max) return s;
  const head = s.slice(0, Math.floor(max * 0.6));
  const tail = s.slice(-Math.floor(max * 0.35));
  return `${head}\n\n… [${s.length - head.length - tail.length} characters omitted] …\n\n${tail}`;
}
