import type { Message } from 'ollama';
import type { AgentEvent } from '../agent/events';
import { saidAt, shownMap } from '../agent/request';
import { isOwnerMessage } from '../agent/revise';
import { isHarnessMessage } from '../attachments';
import type { Risk, ToolDef } from '../tools/registry';
import { type ControllerLine, replayedTurnId } from './blocks';
import type { MapDisplay } from './map';

/**
 * A stored call's risk, decided as the session decided it when it ran (run_command's comes from the command). A tool
 * that no longer exists, or arguments its risk function can't read, show as exec.
 */
export function replayedRisk(tool: ToolDef | undefined, args: Record<string, unknown>): Risk {
  if (!tool) return 'exec';
  if (typeof tool.risk === 'string') return tool.risk;
  try {
    // The risk functions read only the arguments; a replay has no live tool context to give them.
    return tool.risk(args as never, undefined as never);
  } catch {
    return 'exec';
  }
}

/**
 * A stored tool call as the tool it ran: `call_tool(name, arguments)` stands for `name`. The label is '' when the
 * tool is gone or its label function can't read the arguments, so a replay still shows the call.
 */
export function replayedCall(
  raw: NonNullable<Message['tool_calls']>[number],
  byName: Map<string, ToolDef>,
): { name: string; label: string; risk: Risk; args: Record<string, unknown> } {
  const a = raw.function.arguments as { name?: unknown; arguments?: unknown };
  const unwrapped =
    raw.function.name === 'call_tool' && typeof a?.name === 'string'
      ? { name: a.name, args: (a.arguments ?? {}) as Record<string, unknown> }
      : { name: raw.function.name, args: raw.function.arguments };
  const tool = byName.get(unwrapped.name);
  let label = '';
  try {
    label = tool?.label?.(unwrapped.args as never) ?? '';
  } catch {}
  return { name: unwrapped.name, label, risk: replayedRisk(tool, unwrapped.args), args: unwrapped.args };
}

/**
 * The map each call of the assistant message at `index` found, in the order of its calls, read from the tool results
 * saved after it. The session writes one result per call, in order, so the k-th result answers the k-th call; a
 * result is taken only when every call has one and its tool name is the call's, so a conversation cut off between
 * the two (or edited) shows no map rather than one under the wrong call.
 */
export function storedMaps(messages: Message[], index: number): (MapDisplay | undefined)[] {
  const calls = messages[index]?.tool_calls ?? [];
  const results = messages.slice(index + 1, index + 1 + calls.length);
  const answered = results.length === calls.length && results.every((m) => m.role === 'tool');
  return calls.map((call, k) =>
    answered && results[k].tool_name === call.function.name ? shownMap(results[k]) : undefined,
  );
}

/**
 * One line for the app to replay: an agent event or a controller line, the turn it belongs to when it has one, and
 * when the message it stands for was said, when the saved message says (see StoredMessage).
 */
export type ReplayBody = {
  turnId?: string;
  at?: number;
  body: { event: AgentEvent } | { controller: ControllerLine };
};

/** A harness notice shows its first line, cut to this many characters. */
const NOTICE_MAX = 160;

/**
 * A stored conversation as the event lines the app folds into its transcript, so a resumed session shows what was
 * said before. Each user message opens a turn (`saved-1`, `saved-2`, …) and the next one closes it. Tool calls
 * replay as a start and an end with no output (`summary: 'earlier'`), because the stored conversation doesn't keep
 * what a tool printed; the one thing it does keep for the transcript is a place result's map (see storedMaps), which
 * rides on the end. Tool-role messages are skipped: the calls already stand for them. The owner's message and
 * quail's text carry the time their message was saved with; a message saved without one gets none, never a guess.
 *
 * The turn of a message the owner typed ends with the message's number (`turn` on turn.ended, where a live turn
 * says it too), counted on from `turnsBefore`, the messages compaction already summarised away
 * (Session.compactedTurns). The numbers are the ones the live turns carried, so a client can name a message to
 * session.revise whether it saw the turn run or only its replay. A `!` shell run has no number.
 */
export function replayFrames(messages: Message[], tools: ToolDef[], turnsBefore = 0): ReplayBody[] {
  const out: ReplayBody[] = [];
  const byName = new Map(tools.map((t) => [t.name, t]));
  let turns = 0;
  let typed = turnsBefore;
  /** The number of the message the turn being replayed started with; a `!` shell run has none. */
  let number: number | undefined;
  let turnId: string | undefined;
  messages.forEach((m, index) => {
    if (m.role === 'user' && isHarnessMessage(m.content)) {
      out.push({ turnId, body: { event: { type: 'notice', text: firstLine(m.content, NOTICE_MAX) } } });
    } else if (m.role === 'user') {
      if (turnId !== undefined) out.push(turnEnded(turnId, number));
      number = undefined;
      turns += 1;
      turnId = replayedTurnId(turns);
      if (isOwnerMessage(m)) number = ++typed;
      out.push({ turnId, ...timeOf(m), body: { controller: { kind: 'turn.started', turnId, input: m.content } } });
    } else if (m.role === 'assistant') {
      if (m.content.trim()) out.push({ turnId, ...timeOf(m), body: { event: { type: 'text', text: m.content } } });
      const maps = storedMaps(messages, index);
      for (const [k, raw] of (m.tool_calls ?? []).entries()) {
        out.push(...replayedToolCall(raw, byName, turnId, k, index, maps[k]));
      }
    }
  });
  if (turnId !== undefined) out.push(turnEnded(turnId, number));
  return out;
}

function timeOf(m: Message): { at?: number } {
  const at = saidAt(m);
  return at === undefined ? {} : { at };
}

function turnEnded(turnId: string, turn?: number): ReplayBody {
  const numbered = turn === undefined ? {} : { turn };
  return { turnId, body: { controller: { kind: 'turn.ended', turnId, outcome: 'done', ...numbered } } };
}

/** The first line of a harness message, cut to `max` characters with an ellipsis when it is longer. */
function firstLine(text: string, max: number): string {
  const line = text.split('\n')[0] ?? '';
  return line.length > max ? `${line.slice(0, max - 1)}…` : line;
}

function replayedToolCall(
  raw: NonNullable<Message['tool_calls']>[number],
  byName: Map<string, ToolDef>,
  turnId: string | undefined,
  k: number,
  index: number,
  map: MapDisplay | undefined,
): ReplayBody[] {
  const call = replayedCall(raw, byName);
  const id = `${turnId ?? 'saved'}-${k}-${index}`;
  const start: AgentEvent = { type: 'tool_start', id, name: call.name, label: call.label, risk: call.risk };
  const end: AgentEvent = {
    type: 'tool_end',
    id,
    name: call.name,
    label: call.label,
    risk: call.risk,
    result: { output: '', summary: 'earlier', ...(map ? { map } : {}) },
    ms: 0,
  };
  return [
    { turnId, body: { event: start } },
    { turnId, body: { event: end } },
  ];
}
