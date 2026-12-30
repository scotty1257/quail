import type { ToolCall } from 'ollama';
import type { Answered } from '../autonomy/actions';
import { refusalIn } from '../interaction/refusals';
import { withoutReminder } from '../interaction/strip';
import { doubtIn } from '../llm/nearjson';
import { resolveToolName } from '../llm/toolnames';
import { resolvePath } from '../pathutil';
import { CALL_TOOL } from '../tools/meta';
import {
  builtinTool,
  parseArgs,
  type Risk,
  type ToolDef,
  type ToolResult,
  traitsOf,
  truncate,
  unreadableArguments,
} from '../tools/registry';
import { inOneLine } from '../util/text';
import type { Approval } from './approval';
import { unwrapCall } from './callargs';
import type { AgentEvent } from './events';
import { classifyCall, type FinishedCall, type ToolOutcome } from './failures';
import { firstIssue } from './refused';
import { RepeatedCalls } from './repeats';

/** What a stored tool result keeps beside its text and pictures (see StoredMessage): never sent to the model. */
export type ShownBeside = Pick<
  ToolResult,
  'map' | 'sources' | 'shownImages' | 'weather' | 'finance' | 'card' | 'effect' | 'effectKey'
> & {
  failed?: boolean;
  shareable?: boolean;
};

/**
 * The parts of running one tool call that don't need the session: deciding whether a call may run at all, pumping a
 * running tool's progress into events, and writing its answer. ToolRunner.run (toolrunner.ts) strings them together
 * with the approval, hooks and checks.
 */

/** What the model is told when the owner said no to a call; `feedback` is their note, when they left one. */
export function declinedResult(name: string, feedback?: string): string {
  return `The user declined this ${name} call.${feedback ? ` The user said: ${feedback}` : ''} Do not retry it unchanged.`;
}

/**
 * The answer to a command, read from the reply's text, that stops inside a quote or a here-doc. The text escapes
 * nothing, so a `</parameter>` in the command itself ends it early, and the shell would run what is left of a here-doc.
 * A here-doc also stays open when a blank stands beside its closing word, so it says how that line has to look.
 */
export const CUT_COMMAND = [
  'Not run: the command stops inside a quote or a here-document, so its end is missing.',
  'Call run_command again with the whole command. Close every quote,',
  'and end a here-document with its closing word alone on a line, with no spaces.',
  "The command can't have </parameter> or </function> in it: they end the call early.",
].join(' ');

/** Comes before what a PostToolUse hook says about a call, at the end of the call's result. */
export const HOOK_FEEDBACK = '\n\n[hook feedback]\n';

/**
 * The call with the owner's changes in it, or why it can't run as they changed it: a value the tool doesn't take, or a
 * change that would be lost on the way (none at all, or an argument the tool doesn't have). Running the call without
 * the change would run what they had just changed.
 */
export function editedCall(
  tool: ToolDef,
  args: Record<string, unknown>,
  edit: Record<string, unknown>,
): { args: Record<string, unknown> } | { problem: string } {
  const changed = Object.keys(edit);
  if (!changed.length) return { problem: 'the change is empty' };
  const edited = parseArgs(tool, { ...args, ...edit });
  if (!edited.ok) return { problem: firstIssue(edited.error) };
  const lost = changed.find((key) => !Object.hasOwn(edited.args, key) && !Object.hasOwn(tool.schema.shape, key));
  return lost === undefined ? { args: edited.args } : { problem: `${tool.name} has no argument named ${lost}` };
}

/** Why the owner's change to a call can't run when a deny rule covers what they made of it. */
export const deniedEdit = (need: Approval): string =>
  `it is not allowed by ${need.deny}${need.denyRule ? `: ${need.denyRule}` : ''}`;

/** Why the owner's change to a call can't run when a PreToolUse hook blocks what they made of it. */
export const hookedEdit = (block: string): string => `a PreToolUse hook blocked it: ${block}`;

/** How much of a change that can't be used the model is shown: enough to see what the owner meant. */
const CHANGE_SHOWN = 1500;

/**
 * What the model is told when the owner changed a call and it can't run that way (editedCall). Unlike a no it says to go
 * on, with the change in it, so the model can make the call they meant. When a rule or a hook `stopped` the changed call,
 * the model isn't asked to make that one again.
 */
export function unusableEditResult(
  name: string,
  edit: Record<string, unknown>,
  problem: string,
  stopped = false,
): string {
  return [
    `The user changed this ${name} call before allowing it, but it can't run as changed (${problem}). Nothing was run, not your call either.`,
    `Their change: ${truncate(JSON.stringify(edit), CHANGE_SHOWN)}`,
    stopped
      ? "This is not a no: go on with the task without what isn't allowed, or ask them."
      : 'This is not a no: make the call again the way they meant it, or ask them.',
  ].join('\n');
}

/** What the model is told of a call stopped before it ran: Esc while a hook ran or the approval was open. */
export const INTERRUPTED_BEFORE_RUN = 'Interrupted before it ran.';

/** The result a call with none is given (danglingResults in conversation.ts): the turn stopped, or quail quit, mid-call. */
export const INTERRUPTED_BY_USER = 'Interrupted by the user.';

/**
 * A stored tool result as the call's answer wrote it. A call made under another harness's name (bash for run_command)
 * has its result led by a line saying which quail tool it was, "(ran as run_command)", and the newest result may have
 * a reminder written after it.
 */
export function asAnswered(result: string): string {
  return withoutReminder(result).replace(/^\(ran as \S+\)\n/, '');
}

/** What leads the answer of a call that the owner changed before it ran: `edit` holds the arguments they changed. */
export const editedNote = (edit: Record<string, unknown>): string =>
  `[The user edited this call before running it: ${JSON.stringify(edit)}]\n`;

/** An answer (asAnswered) without its editedNote, and the arguments that note says the owner changed. */
export function withoutEditedNote(answer: string): { said: string; edit?: Record<string, unknown> } {
  const [note, edit] = /^\[The user edited this call before running it: (\{[^\n]*\})\]\n/.exec(answer) ?? [];
  if (!note) return { said: answer };
  try {
    return { said: answer.slice(note.length), edit: JSON.parse(edit) };
  } catch {
    return { said: answer }; // a command printed something like it
  }
}

/** Whether a stored tool result is declinedResult's: the call never ran. */
export function wasDeclined(result: string): boolean {
  return refusalIn(asAnswered(result))?.summary === 'declined';
}

/**
 * Whether a stored tool result is one quail wrote for a call it interrupted (INTERRUPTED_BEFORE_RUN,
 * INTERRUPTED_BY_USER). Only the whole result counts: a command that printed the words ran.
 */
export function wasInterrupted(result: string): boolean {
  const said = asAnswered(result);
  return said === INTERRUPTED_BEFORE_RUN || said === INTERRUPTED_BY_USER;
}

/**
 * Whether a stored tool result is, whole, the refusal of a name no tool had (admitCall): nothing ran under it. Only
 * tool names may follow its first words, so what a tool read can't pass for one.
 */
export function wasUnknownTool(result: string): boolean {
  return /^Unknown tool "[^"\n]*"\. Available: [\w-]+(?:, [\w-]+)*\.$/.test(result);
}

type Refused = NonNullable<FinishedCall['refused']>;

/** A call quail stops before it can run, and what the model and the transcript are told about it. */
export interface Refusal {
  /** The tool result the model reads. */
  history: string;
  /** How the transcript shows it: a failed call, or (for a repeat) only a notice. `summary` is why, in a few words. */
  shown: { label: string; output: string; summary: string } | { notice: string; summary: string };
  refused: Refused;
  /** Counts towards escalating to the heavy model, with this reason; without one the step still counts as failed. */
  strike?: string;
  /**
   * The strike asks for the heavy model now, not after escalateAfter of them: a model stopped for looping won't get
   * out on its own, and every strike it waits for is another step spent in the loop. escalateAfter 0 still means never.
   */
  escalate?: true;
}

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
 * What the model is told of a call that is `stuck`. src/interaction/refusals.ts knows both, by how they begin and end,
 * when a conversation is opened again.
 */
const REPEATED =
  'You already made this exact call several times. Use the earlier results, try something different, or answer the user.';

/** The same for a click that may have worked out of sight (RepeatedCalls.mayHaveWorkedUnseen). */
const REPEATED_UNSEEN = [
  'You already made this exact call several times.',
  'The last look lists only the first part of its window, so this call may have worked without showing there.',
  'Look at the window again, read further down the list (take a screenshot, or scroll and look), or answer the user.',
].join(' ');

/** The refusal of a call whose arguments don't parse; `error` says what is wrong and what the tool expects. */
const badArguments = (error: string): Refusal => ({
  history: error,
  shown: { label: '', output: error, summary: 'bad arguments' },
  refused: 'invalid_args',
  strike: 'sent invalid tool arguments',
});

/**
 * The tool a call asks for, as admitCall finds it: call_tool unwrapped, and a name spelled another way resolved. A name
 * no tool has comes back as it is.
 */
export function toolAsked(call: ToolCall, byName: Map<string, ToolDef>): string {
  return resolveToolName(unwrapCall(call.function.name, call.function.arguments).name, byName).name;
}

/**
 * The stop for a call made over and over with nothing new to show for it. `unseen`: it may have worked all the same
 * (RepeatedCalls.mayHaveWorkedUnseen).
 */
export function repeatedCall(name: string, unseen = false): Refusal {
  return {
    history: unseen ? REPEATED_UNSEEN : REPEATED,
    shown: { notice: `Stopped a repeated ${inOneLine(name)} call`, summary: 'the same call again and again' },
    refused: 'repeated',
    strike: 'kept repeating the same call',
    escalate: true,
  };
}

/**
 * The checks that need no I/O, in order: the tool exists (call_tool unwrapped), its arguments parse, this agent may
 * use it, and it isn't the same call made over and over. No I/O (a same-output stop only tells the repeat guard it
 * stopped one), so the refusals' wording has a direct test. `unread` is the call's raw argument text when it could not
 * be read as JSON.
 */
export function admitCall(
  call: ToolCall,
  byName: Map<string, ToolDef>,
  allowedTools: Set<string> | undefined,
  repeats: RepeatedCalls,
  unread?: string,
): Admitted | { name: string; refusal: Refusal } {
  const written = call.function.name;
  const callTool = written === CALL_TOOL ? byName.get(CALL_TOOL) : undefined;
  if (unread !== undefined && callTool)
    return { name: written, refusal: badArguments(unreadableArguments(callTool, unread)) };
  const unwrapped =
    unread === undefined ? unwrapCall(written, call.function.arguments) : { name: written, args: unread };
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
  const parsed = parseArgs(tool, raw, doubtIn(call.function.arguments));
  if (!parsed.ok) return { name, refusal: badArguments(parsed.error) };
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
  if (repeats.stuck(name, args)) return { name, refusal: repeatedCall(name, repeats.mayHaveWorkedUnseen(name, args)) };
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
        shown: {
          notice: `Stopped a ${inOneLine(name)} call that kept giving the same output`,
          summary: 'the same output again and again',
        },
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

  /**
   * A call that was handed over (Actions.propose): done, or waiting for its time or for the owner. None of that is a
   * refusal, so nothing counts it as one, and only one that failed ends as an error.
   */
  defer({ output, summary, isError, effect, effectKey }: Answered, ms = 0): AgentEvent {
    this.outcome({ ok: !isError, output, summary });
    const row = effect === undefined ? {} : { effect, effectKey };
    this.answer(output, undefined, { ...(isError && { failed: true }), ...row });
    const failed = isError ? { isError } : {};
    return this.end({ output, summary, ...failed, ...row }, ms);
  }

  /** A call turned down before it ran (permissions, a hook, plan mode, the user): the model reads `history`. */
  refuse(history: string, summary: string, output = history, refused: Refused = 'denied'): AgentEvent {
    this.outcome({ ok: false, refused });
    this.answer(history, undefined, { failed: true });
    return this.end({ output, isError: true, summary });
  }
}

/** What a call answers whose tool threw this. */
export function errorResult(e: unknown): ToolResult {
  const msg = (e as Error)?.message ?? String(e);
  return { output: `Error: ${msg}`, isError: true, summary: msg.slice(0, 80) };
}

/**
 * Run a tool, turning what it reports through `progress` into tool_progress events while it runs, and what it says
 * through `notice` into notices. A tool that throws becomes an error result, unless the turn was cancelled, in which case the error is rethrown.
 */
export async function* runWithProgress(
  start: (progress: (text: string) => void, notice: (text: string) => void) => Promise<ToolResult | string>,
  id: string,
  signal: AbortSignal,
): AsyncGenerator<AgentEvent, ToolResult> {
  const queue: AgentEvent[] = [];
  let wake: (() => void) | undefined;
  let settled: { r?: ToolResult | string; e?: unknown } | undefined;
  const say = (event: AgentEvent) => {
    queue.push(event);
    wake?.();
  };
  start(
    (text) => say({ type: 'tool_progress', id, text }),
    (text) => say({ type: 'notice', text }),
  ).then(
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
    while (queue.length) yield queue.shift()!;
  }
  const done = settled as { r?: ToolResult | string; e?: unknown };
  if ('e' in done) {
    if (signal.aborted) throw done.e;
    return errorResult(done.e);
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
