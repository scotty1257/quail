import type { ToolCall } from 'ollama';
import { resolvePath } from '../pathutil';
import { CALL_TOOL } from '../tools/meta';
import { builtinTool, parseArgs, type Risk, type ToolDef, type ToolResult, traitsOf } from '../tools/registry';
import type { AgentEvent } from './events';
import { classifyCall, type FinishedCall, type ToolOutcome } from './failures';
import { RepeatedCalls } from './repeats';
import { unwrapCall } from './request';

/** What a stored tool result keeps for the transcript only (see StoredMessage): never sent to the model. */
export type ShownBeside = Pick<ToolResult, 'map' | 'sources' | 'shownImages' | 'weather' | 'finance' | 'card'>;

/**
 * The parts of running one tool call that don't need the session: deciding whether a call may run at all, pumping a
 * running tool's progress into events, and writing its answer. ToolRunner.run (toolrunner.ts) strings them together
 * with the approval, hooks and checks.
 */

/** What the model is told when the owner said no to a call; `feedback` is their note, when they left one. */
export function declinedResult(name: string, feedback?: string): string {
  return `The user declined this ${name} call.${feedback ? ` The user said: ${feedback}` : ''} Do not retry it unchanged.`;
}

/** What the model is told of a call stopped before it ran: Esc while a hook ran or the approval was open. */
export const INTERRUPTED_BEFORE_RUN = 'Interrupted before it ran.';

/** The result a call with none is given (danglingResults in conversation.ts): the turn stopped, or quail quit, mid-call. */
export const INTERRUPTED_BY_USER = 'Interrupted by the user.';

/**
 * A stored tool result as the call's answer wrote it: a call made under another harness's name (bash for
 * run_command) has its result led by a line saying which quail tool it was, "(ran as run_command)".
 */
export function asAnswered(result: string): string {
  return result.replace(/^\(ran as \S+\)\n/, '');
}

/** Whether a stored tool result is declinedResult's: the call never ran. */
export function wasDeclined(result: string): boolean {
  return /^The user declined this \S+ call\./.test(asAnswered(result));
}

/**
 * Whether a stored tool result is one quail wrote for a call it interrupted (INTERRUPTED_BEFORE_RUN,
 * INTERRUPTED_BY_USER). Only the whole result counts: a command that printed the words ran.
 */
export function wasInterrupted(result: string): boolean {
  const said = asAnswered(result);
  return said === INTERRUPTED_BEFORE_RUN || said === INTERRUPTED_BY_USER;
}

type Refused = NonNullable<FinishedCall['refused']>;

/** A call quail stops before it can run, and what the model and the transcript are told about it. */
export interface Refusal {
  /** The tool result the model reads. */
  history: string;
  /** How the transcript shows it: a failed call, or (for a repeat) only a notice. */
  shown: { label: string; output: string; summary: string } | { notice: string };
  refused: Refused;
  /** Counts towards escalating to the heavy model, with this reason; without one the step still counts as failed. */
  strike?: string;
  /**
   * The strike asks for the heavy model now, not after escalateAfter of them: a model stopped for looping won't get
   * out on its own, and every strike it waits for is another step spent in the loop. escalateAfter 0 still means never.
   */
  escalate?: true;
}

/**
 * Names other harnesses give the same tools, mapped to quail's tool. Models fine-tuned on those harnesses' traces fall
 * back to them, and a refusal costs a step and a strike towards the heavy-model handover, so quail runs the matching
 * tool instead. Keys are lower-case; an alias only resolves when its target is in the caller's tool set.
 */
export const TOOL_ALIASES: Record<string, string> = {
  bash: 'run_command',
  shell: 'run_command',
  sh: 'run_command',
  exec: 'run_command',
  execute: 'run_command',
  execute_command: 'run_command',
  run_shell_command: 'run_command',
  run: 'run_command',
  terminal: 'run_command',
  command: 'run_command',
  read: 'read_file',
  cat: 'read_file',
  view: 'read_file',
  open: 'read_file',
  open_file: 'read_file',
  view_file: 'read_file',
  readfile: 'read_file',
  ls: 'list_dir',
  list: 'list_dir',
  list_files: 'list_dir',
  list_directory: 'list_dir',
  listdir: 'list_dir',
  search: 'grep',
  rg: 'grep',
  ripgrep: 'grep',
  grep_search: 'grep',
  search_files: 'grep',
  find_in_files: 'grep',
  edit: 'edit_file',
  str_replace: 'edit_file',
  replace: 'edit_file',
  apply_edit: 'edit_file',
  replace_in_file: 'edit_file',
  editfile: 'edit_file',
  write: 'write_file',
  create_file: 'write_file',
  write_to_file: 'write_file',
  create: 'write_file',
  writefile: 'write_file',
};

/** A call that may go on to the permission checks, with its arguments parsed. */
export interface Admitted {
  name: string;
  tool: ToolDef;
  args: Record<string, unknown>;
  label: string;
  /** The name the model used, when it named another harness's tool and quail ran the tool it stands for. */
  calledAs?: string;
  /** How quail repaired the call's shape before running it (see admitCall). Absent when it needed no repair. */
  repairs?: string[];
}

/**
 * The repairs telemetry counts for one call: the tool alias, the argument renames and coercions from parseArgs, and
 * the fixArgs hook's change (the path:line split, the only one today).
 */
function repairList(name: string, calledAs: string | undefined, parsed: string[], fixed: boolean): string[] {
  const out = calledAs ? [`${calledAs}→${name}`] : [];
  out.push(...parsed);
  if (fixed) out.push(name === 'read_file' ? 'path:line' : `${name} args`);
  return out;
}

/**
 * The tool a call's name stands for: the name itself, the same name in another case, or an alias from TOOL_ALIASES.
 * An alias counts only when its target is in `byName`, and the alias name is returned only for that case.
 * Telemetry uses this too, so a call quail ran is never counted as a parse failure for a name it resolved.
 */
export function resolveToolName(name: string, byName: Map<string, ToolDef>): { name: string; calledAs?: string } {
  if (name === CALL_TOOL || byName.has(name)) return { name };
  const lower = name.toLowerCase();
  const sameName = [...byName.keys()].find((k) => k.toLowerCase() === lower);
  if (sameName) return { name: sameName };
  const target = Object.hasOwn(TOOL_ALIASES, lower) ? TOOL_ALIASES[lower] : undefined;
  if (target && byName.has(target)) return { name: target, calledAs: name };
  return { name };
}

/**
 * The checks that need no I/O, in order: the tool exists (call_tool unwrapped), its arguments parse, this agent may
 * use it, and it isn't the same call made over and over. No I/O (a same-output stop only tells the repeat guard it
 * stopped one), so the refusals' wording has a direct test.
 */
export function admitCall(
  call: ToolCall,
  byName: Map<string, ToolDef>,
  allowedTools: Set<string> | undefined,
  repeats: RepeatedCalls,
): Admitted | { name: string; refusal: Refusal } {
  const unwrapped = unwrapCall(call.function.name, call.function.arguments);
  const resolved = resolveToolName(unwrapped.name, byName);
  const name = resolved.name;
  const raw = unwrapped.args;
  const calledAs = resolved.calledAs ? { calledAs: resolved.calledAs } : {};
  const tool = name === CALL_TOOL ? undefined : byName.get(name);
  if (!tool) {
    const available = [...byName.keys()].filter((n) => n !== CALL_TOOL).join(', ');
    return {
      name,
      refusal: {
        history: `Unknown tool "${name}". Available: ${available}.`,
        shown: { label: '', output: 'unknown tool', summary: 'unknown tool' },
        refused: 'unknown_tool',
        strike: 'called a tool that does not exist',
      },
    };
  }
  const parsed = parseArgs(tool, raw);
  if (!parsed.ok)
    return {
      name,
      refusal: {
        history: parsed.error,
        shown: { label: '', output: parsed.error, summary: 'bad arguments' },
        refused: 'invalid_args',
        strike: 'sent invalid tool arguments',
      },
    };
  // Repaired before the label and the permission checks, so they see the arguments the tool will run with.
  const args = tool.fixArgs ? tool.fixArgs(parsed.args as never) : parsed.args;
  const repairs = repairList(
    name,
    resolved.calledAs,
    parsed.repairs ?? [],
    JSON.stringify(args) !== JSON.stringify(parsed.args),
  );
  const label = tool.label?.(args as never) ?? '';
  if (allowedTools && !allowedTools.has(name))
    return {
      name,
      refusal: {
        history: `${name} isn't available to this agent. Use: ${[...allowedTools].join(', ')}.`,
        shown: { label, output: 'not available to this agent', summary: 'not available here' },
        refused: 'unknown_tool',
      },
    };
  if (repeats.stuck(name, args))
    return {
      name,
      refusal: {
        history:
          'You already made this exact call several times. Use the earlier results, try something different, or answer the user.',
        shown: { notice: `Stopped a repeated ${name} call` },
        refused: 'repeated',
        strike: 'kept repeating the same call',
        escalate: true,
      },
    };
  if (repeats.sameOutput(name)) {
    const error = repeats.firstError(name);
    const canRead = byName.has('read_file') && (!allowedTools || allowedTools.has('read_file'));
    repeats.excuse(name);
    return {
      name,
      refusal: {
        history: [
          `Your last ${RepeatedCalls.SAME_OUTPUT} ${name} calls all returned the same output, so another variation won't show anything new. Use the output you have: change the code, try a different approach, or tell the user what is blocking you.`,
          ...(error ? [readTheError(error, canRead)] : []),
        ].join(' '),
        shown: { notice: `Stopped a ${name} call that kept giving the same output` },
        refused: 'repeated',
        strike: 'kept getting the same output',
        escalate: true,
      },
    };
  }
  return { name, tool, args, label, ...calledAs, ...(repairs.length ? { repairs } : {}) };
}

/**
 * The same-output stop's pointer at the error the model kept getting back: it varied the command instead of reading
 * the code the error names. read_file is named only when this agent has it (a shell-only agent reads with the shell).
 */
function readTheError(error: string, hasReadFile: boolean): string {
  const line = error.replace(/\.+$/, '');
  return `The output's first error is: ${line}. Read the code it points at${hasReadFile ? ' with read_file' : ''}.`;
}

/**
 * One call's answer: the tool result the model reads, the transcript's tool_end event, and the outcome the next
 * request's telemetry record carries.
 */
export class CallAnswer {
  /** What the transcript shows next to the tool name; set once the arguments are known (and again if edited). */
  label = '';
  /** The call's risk, once the session has decided it; the transcript colours the call by it. */
  risk?: Risk;
  /** How quail repaired the call before running it; set by the session from the admitted call, recorded in outcome(). */
  repairs?: string[];

  constructor(
    readonly id: string,
    /** The tool as the model meant it (unwrapped from call_tool). */
    readonly name: string,
    private readonly write: (content: string, images?: string[], shown?: ShownBeside) => void,
    private readonly outcomes: ToolOutcome[],
  ) {}

  /**
   * Write the tool result the model reads, with any images it should see alongside (a screenshot). `shown` (a map,
   * sources, pictures, a forecast, a card) is kept beside the stored result for a reopened transcript to draw; the
   * model never sees it.
   */
  answer(content: string, images?: string[], shown?: ShownBeside) {
    this.write(content, images, shown);
  }

  /** How the call ended, for telemetry (classified before checks and hooks add to the text). */
  outcome(c: Omit<FinishedCall, 'tool'>): ToolOutcome {
    const o = classifyCall({ tool: this.name, ...c });
    if (this.repairs?.length) o.repairs = this.repairs;
    this.outcomes.push(o);
    return o;
  }

  /** The transcript event for a finished call. */
  end(result: ToolResult, ms = 0): AgentEvent {
    const ev: AgentEvent = { type: 'tool_end', id: this.id, name: this.name, label: this.label, ms, result };
    return this.risk ? { ...ev, risk: this.risk } : ev;
  }

  /** The transcript event for a call that starts running. */
  start(): AgentEvent {
    return { type: 'tool_start', id: this.id, name: this.name, label: this.label, risk: this.risk };
  }

  /** A call turned down before it ran (permissions, a hook, plan mode, the user): the model reads `history`. */
  refuse(history: string, summary: string, output = history, refused: Refused = 'denied'): AgentEvent {
    this.outcome({ ok: false, refused });
    this.answer(history);
    return this.end({ output, isError: true, summary });
  }
}

/**
 * Run a tool, turning what it reports through `progress` into tool_progress events while it runs. A tool that throws
 * becomes an error result, unless the turn was cancelled, in which case the error is rethrown.
 */
export async function* runWithProgress(
  start: (progress: (text: string) => void) => Promise<ToolResult | string>,
  id: string,
  signal: AbortSignal,
): AsyncGenerator<AgentEvent, ToolResult> {
  const queue: string[] = [];
  let wake: (() => void) | undefined;
  let settled: { r?: ToolResult | string; e?: unknown } | undefined;
  start((t) => {
    queue.push(t);
    wake?.();
  }).then(
    (r) => {
      settled = { r };
      wake?.();
    },
    (e) => {
      settled = { e };
      wake?.();
    },
  );
  while (!settled) {
    await new Promise<void>((res) => {
      wake = res;
      if (settled || queue.length) res();
    });
    wake = undefined;
    while (queue.length) yield { type: 'tool_progress', id, text: queue.shift()! };
  }
  const done = settled as { r?: ToolResult | string; e?: unknown };
  if ('e' in done) {
    if (signal.aborted) throw done.e;
    const msg = (done.e as Error)?.message ?? String(done.e);
    return { output: `Error: ${msg}`, isError: true, summary: msg.slice(0, 80) };
  }
  return typeof done.r === 'string' ? { output: done.r } : done.r!;
}

/**
 * The path a call's approval covers, when the user approved it after it asked: ask rules then no longer hide what is
 * inside it (see readBlocked). A folder tool (grep, list_dir) without a path covers the project folder. `tool` is the
 * call's, by default the built-in of that name.
 */
export function approvedPathFor(
  name: string,
  args: Record<string, unknown>,
  cwd: string,
  asked: boolean,
  tool: Pick<ToolDef, 'traits'> | undefined = builtinTool(name),
) {
  if (!asked || (typeof args.path !== 'string' && traitsOf(tool).pathIs !== 'folder')) return undefined;
  return resolvePath(cwd, typeof args.path === 'string' ? args.path : '.');
}
