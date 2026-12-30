import type { Message, ToolCall } from 'ollama';
import type { AgentEvent } from '../agent/events';
import { commandStatus } from '../agent/failures';
import { isHarnessMessage, isOwnerMessage } from '../agent/kind';
import {
  type StoredMessage,
  saidAt,
  shownCard,
  shownEffect,
  shownFinance,
  shownImages,
  shownMap,
  shownSources,
  shownText,
  shownWeather,
} from '../agent/request';
import { RERUN_DECLINED } from '../agent/rerun';
import { isCompacted, proposedAs, ranTool, refusedAs, storedResults } from '../agent/storedcall';
import { asAnswered, HOOK_FEEDBACK, INTERRUPTED_BY_USER, wasInterrupted, withoutEditedNote } from '../agent/toolcall';
import { imageIds } from '../store/images';
import { ASK_USER } from '../tools/ask';
import { type Risk, savedArgs, type ToolDef, type ToolResult } from '../tools/registry';
import { type ControllerLine, replayedTurnId, unwrappedCall } from './blocks';
import { keptCard } from './card';
import { isUntyped } from './pipedtext';
import { answerSummary } from './question';
import { replyShown } from './strip';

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

/** A stored call as the transcript draws it: the tool it ran, what it was called on, and its risk. */
export interface ReplayedCall {
  name: string;
  label: string;
  risk: Risk;
}

/**
 * The calls of the assistant message at `index`, in order, each as the tool it ran and with the arguments that tool
 * was given (savedArgs): history keeps `bash {"cmd": …}` as the model wrote it, and the live row said run_command and
 * the command. The label is '' when the tool is gone or its label function can't read the arguments, so a replay still
 * shows the call.
 */
function replayedCalls(messages: readonly Message[], index: number, byName: Map<string, ToolDef>): ReplayedCall[] {
  const results = storedResults(messages, index);
  return (messages[index]?.tool_calls ?? []).map((raw, k) => {
    const name = ranTool(raw, results[k]?.content) || raw.function.name;
    const tool = byName.get(name);
    const args = givenArguments(tool, unwrappedCall(raw).args);
    let label = '';
    try {
      label = tool?.label?.(args as never) ?? '';
    } catch {}
    return { name, label, risk: replayedRisk(tool, args) };
  });
}

/**
 * The calls of the assistant message at `index` as a reopened transcript draws them: each one that had its turn, and
 * how it ended. A step runs its calls one after another, so when the turn stopped at one, those after it had no row.
 */
export function replayedStep(
  messages: readonly Message[],
  index: number,
  byName: Map<string, ToolDef>,
): { call: ReplayedCall; result: ToolResult }[] {
  const results = replayedResults(messages, index);
  return replayedCalls(messages, index, byName)
    .slice(0, reachedCalls(messages, index))
    .map((call, k) => ({ call, result: results[k] }));
}

/**
 * How many calls of the assistant message at `index` had their turn. Those that didn't end have the result the session
 * gives when it repairs a step (INTERRUPTED_BY_USER), and they are the last ones: a call before one with a result of
 * its own ran, whatever it answered. The first of them is the one that was running when the turn was stopped or quail
 * quit, unless the session noted that it never started, or, in an older save, the call before it is where the turn
 * stopped; the rest never started.
 */
function reachedCalls(messages: readonly Message[], index: number): number {
  const calls = messages[index]?.tool_calls ?? [];
  const results = storedResults(messages, index);
  const open = results.findLastIndex((r) => !r || asAnswered(r.content) !== INTERRUPTED_BY_USER) + 1;
  if (open === calls.length || (results[open] as StoredMessage).unstarted) return open;
  const before = results[open - 1];
  return before && stoppedTurn(calls[open - 1], before.content) ? open : open + 1;
}

/**
 * Whether the turn stopped at a call with this result: the owner pressed Stop, or said no to it without words. A no
 * with words sends the model on.
 */
function stoppedTurn(call: ToolCall, result: string): boolean {
  if (wasInterrupted(result) || commandFailure(call, result) === 'interrupted') return true;
  const said = asAnswered(result);
  if (said.endsWith(RERUN_DECLINED)) return true;
  const refused = refusedAs(call, result);
  return refused === 'plan rejected' || (refused === 'declined' && !said.includes(' The user said: '));
}

/**
 * What a command that did not end well had on its row, less what only its output told: its exit code, the time limit,
 * "interrupted", or a no to running it outside the sandbox. Undefined for one that ended well, and for another tool's
 * call. Only quail's own words at the end of the result are read, since a command can print any of them.
 */
function commandFailure(call: ToolCall, result: string): string | undefined {
  if (ranTool(call, result) !== 'run_command') return;
  const said = asAnswered(result);
  const status = said.includes(HOOK_FEEDBACK) ? statusBesideHook(said) : commandStatus(said);
  if (status) return status === 'exit 0' ? undefined : status;
  if (said.includes(HOOK_FEEDBACK)) return;
  if (said.startsWith(JOB_STARTED)) {
    // Its first output is in the middle, and nothing in there is quail's.
    const job = FAILED_JOB.exec(said);
    return job ? `job #${job[1]} · ${job[2]}` : undefined;
  }
  const declined = said.lastIndexOf(RERUN_DECLINED);
  if (declined < 0 || !commandStatus(said.slice(0, declined))) return;
  return AFTER_DECLINED.test(said.slice(declined + RERUN_DECLINED.length))
    ? 'blocked by the sandbox · declined'
    : undefined;
}

/** What may follow a no to running a command outside the sandbox: the owner's words, or quail's own notes. */
const AFTER_DECLINED = /^(?:$| The user said: |\n\[Full output \(|\n\n\[quail\] The command failed again after )/;

/**
 * How a command ended whose result has a hook's words in it, or printed what quail puts before them. Quail's line is
 * then right before one of those places or at the very end, and nothing says which, so it counts only when every line
 * that could be it says the same. A background command and a no to a rerun have no such line, so for them it could
 * only be a hook's.
 */
function statusBesideHook(said: string): string | undefined {
  if (said.startsWith(JOB_STARTED) || said.includes(RERUN_DECLINED)) return;
  const found = new Set(said.split(HOOK_FEEDBACK).flatMap((part) => commandStatus(`\n${part}`) ?? []));
  return found.size === 1 ? [...found][0] : undefined;
}

/** How run_command's result for a background command begins. */
const JOB_STARTED = 'Started background job #';

/** run_command's whole result for a background command that had already failed when the call returned. */
const FAILED_JOB =
  /^Started background job #(\d+) \((exited with code (?!0\))\w+)\)\.[\s\S]*\nRead more with jobs action=output id=\1; stop it with action=kill\.$/;

/** A stored call's arguments as `tool` was given them; as they are stored when it can't read them. */
function givenArguments(tool: ToolDef | undefined, stored: Record<string, unknown>): Record<string, unknown> {
  try {
    return (tool && savedArgs(tool, stored).at(-1)) ?? stored;
  } catch {
    return stored;
  }
}

/**
 * How a reopened transcript ends each call of the assistant message at `index`, in the order of its calls. A call that
 * never ran ends as it did live (ToolRunner.run's refusals: a failed call that says "declined" or "interrupted"), since
 * its saved result says so (refusedAs, wasInterrupted); a call cut off mid-run, which the session gave a result when
 * it was repaired, reads as interrupted too. A command that failed, timed out or was stopped ends failed, and says
 * which (commandFailure). A call quail refused (its arguments, a rule, a hook) ends failed, with the
 * reason the model was given (refusedAs). An edit or a write ends as its saved result says it did (replayedEdit), so a
 * reopened transcript names only the files its turns changed. A question the user answered ends with the answer, as it
 * did live (replayedAnswer), and an act the owner hadn't answered yet as it stood then (proposedAs). Every other call
 * ends as "earlier", with no output, because what a tool printed is not kept, and with the map a place result found,
 * the sources a search found, the pictures a tool made, the forecast a weather result fetched, the card a finance
 * result carries and its display card. A call whose result is missing ends as "earlier" too. A call that ends failed
 * keeps only a card that survives a failure, as it did live.
 */
export function replayedResults(messages: readonly Message[], index: number): ToolResult[] {
  const calls = messages[index]?.tool_calls ?? [];
  return storedResults(messages, index).map((result, k) => withEffect(endedAs(calls[k], result), result));
}

/**
 * The ending with the row of what the call did for the owner, whatever else it says: a page asks that row what came of
 * it, so a call that was undone last week says so today.
 */
function withEffect(ended: ToolResult, result: Message | undefined): ToolResult {
  const effect = result && shownEffect(result);
  return effect === undefined ? ended : { ...ended, effect };
}

/** How one call of a reopened transcript ends, from its stored result (replayedResults). */
function endedAs(call: ToolCall, result: Message | undefined): ToolResult {
  const card = result && shownCard(result);
  const failedCard = keptCard(card, true);
  const whenFailed = failedCard ? { card: failedCard } : {};
  if (result && wasInterrupted(result.content))
    return { output: asAnswered(result.content), isError: true, summary: 'interrupted', ...whenFailed };
  const failure = result && commandFailure(call, result.content);
  if (failure) return { output: '', isError: true, summary: `${failure} · earlier`, ...whenFailed };
  // Compaction took the words that would say so, and left what the session noted beside them.
  if (result && isCompacted(result.content) && (result as StoredMessage).failed)
    return { output: '', isError: true, summary: 'earlier', ...whenFailed };
  const refused = result && refusedAs(call, result.content);
  if (refused) {
    const output = refused === 'declined' ? refused : asAnswered(result.content);
    return { output, isError: true, summary: refused, ...whenFailed };
  }
  const proposed = result && proposedAs(call, result.content);
  if (proposed) return { output: asAnswered(result.content), ...proposed };
  if (result && FILE_TOOLS.has(ranTool(call, result.content))) return replayedEdit(result.content);
  const answered = result && ranTool(call, result.content) === ASK_USER && replayedAnswer(result.content);
  if (answered) return answered;
  const map = result ? shownMap(result) : undefined;
  const sources = result ? shownSources(result) : undefined;
  const images = result ? shownImages(result) : undefined;
  const weather = result ? shownWeather(result) : undefined;
  const finance = result ? shownFinance(result) : undefined;
  return {
    output: '',
    summary: 'earlier',
    ...(map ? { map } : {}),
    ...(sources ? { sources } : {}),
    ...(images ? { shownImages: images } : {}),
    ...(weather ? { weather } : {}),
    ...(finance ? { finance } : {}),
    ...(card ? { card } : {}),
  };
}

/**
 * The messages of a conversation whose turn is running, without the calls of its last step that have no result yet.
 * Those are still to run, and each gets its row from the events to come: replayed as well, it had two.
 */
export function withoutOpenCalls(messages: readonly Message[]): readonly Message[] {
  const at = messages.findLastIndex((m) => m.role !== 'tool');
  const calls = messages[at]?.tool_calls ?? [];
  const answered = messages.length - at - 1;
  if (calls.length <= answered) return messages;
  return messages.with(at, { ...messages[at], tool_calls: calls.slice(0, answered) });
}

const FILE_TOOLS: ReadonlySet<string> = new Set(['edit_file', 'write_file']);

/**
 * How an edit_file or write_file call ends when reopened, read from the first words of its saved result, which are the
 * tools' own (src/tools/edit.ts): "Edited", "Created", "Wrote" or "Appended" (write_file with append) for a call that
 * changed its file, which ends as "earlier"; "This change is already in" or "Nothing changed: line" for an edit sent
 * again, and "already has exactly this content" for such a write, which end "already applied" as they did live; and
 * anything else (not found, no match, a refused rewrite, a failed write) for one that changed nothing, which ends
 * failed. The lines it changed are not kept: "Edited" names none, and "Created", "Wrote" and "Appended" give line
 * counts, not what changed. A result that was compacted says none of it, and ends as "earlier": one that failed never
 * gets here (StoredMessage.failed).
 */
function replayedEdit(content: string): ToolResult {
  const { said } = withoutEditedNote(asAnswered(content));
  if (/^(?:Edited|Created|Wrote|Appended) /.test(said) || isCompacted(content))
    return { output: '', summary: 'earlier' };
  if (/^This change is already in |^Nothing changed: line |^.+ already has exactly this content, so /.test(said))
    return { output: '', summary: 'already applied' };
  return { output: '', isError: true, summary: 'earlier' };
}

/**
 * How an ask_user call the user answered ends when reopened: as it ended live, with the answer for the row to show
 * after the question. Its saved result is the sentence the model read, which holds the answer whole (answerSummary),
 * so unlike what another tool printed it is kept. Undefined for a result that is no answer, which ends as any earlier
 * call. Display only: nothing here is sent to the model.
 */
function replayedAnswer(content: string): ToolResult | undefined {
  const said = asAnswered(content);
  const summary = answerSummary(said);
  return summary === undefined ? undefined : { output: said, summary };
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
 * A stored conversation as the event lines the app folds into its transcript, so a resumed session shows what was said
 * before. Each user message opens a turn (`saved-1`, `saved-2`, …) and the next one closes it. Tool calls replay as a
 * start and an end with no output (`summary: 'earlier'`), because the stored conversation doesn't keep what a tool
 * printed; what it does keep for the transcript rides on the end: a place result's map, a search's sources, the
 * pictures a tool made, the answer to a question quail asked, and that the call never ran because the owner declined
 * it, it was interrupted or quail refused it (see replayedResults). Tool-role messages are not replayed on their own:
 * the calls stand for them. The owner's message and quail's text carry the time their message was saved with; a message
 * saved without one gets none, never a guess. The owner's message also names the images it was sent with, and says how
 * many are gone; and one they typed no words of says so.
 *
 * The turn of a message the owner typed ends with the message's number (`turn` on turn.ended, where a live turn says it
 * too), counted on from `turnsBefore`, the messages compaction already summarised away (the conversation's
 * numbering.turns). The numbers are the ones the live turns carried, so a client can name a message to session.revise
 * whether it saw the turn run or only its replay. A `!` shell run has no number.
 */
export function replayFrames(messages: readonly Message[], tools: ToolDef[], turnsBefore = 0): ReplayBody[] {
  const out: ReplayBody[] = [];
  const byName = new Map(tools.map((t) => [t.name, t]));
  let turns = 0;
  let typed = turnsBefore;
  /** The number of the message the turn being replayed started with; a `!` shell run has none. */
  let number: number | undefined;
  let turnId: string | undefined;
  messages.forEach((m, index) => {
    if (isHarnessMessage(m)) {
      out.push({ turnId, body: { event: { type: 'notice', text: firstLine(m.content, NOTICE_MAX) } } });
    } else if (m.role === 'user') {
      if (turnId !== undefined) out.push(turnEnded(turnId, number));
      number = undefined;
      turns += 1;
      turnId = replayedTurnId(turns);
      if (isOwnerMessage(m)) number = ++typed;
      const untyped = isUntyped(m as StoredMessage) ? { untyped: true as const } : {};
      const started: ControllerLine = {
        kind: 'turn.started',
        turnId,
        input: shownText(m),
        ...sentImages(m),
        ...untyped,
      };
      out.push({ turnId, ...timeOf(m), body: { controller: started } });
    } else if (m.role === 'assistant') {
      const { text, stopped } = replyShown(m.content);
      if (text.trim()) out.push({ turnId, ...timeOf(m), body: { event: { type: 'text', text } } });
      for (const [k, { call, result }] of replayedStep(messages, index, byName).entries())
        out.push(...replayedToolCall(call, turnId, k, index, result));
      if (stopped) out.push({ turnId, body: { event: { type: 'notice', text: stopped } } });
    }
  });
  if (turnId !== undefined) out.push(turnEnded(turnId, number));
  return out;
}

/** The images a message was sent with, by id, and how many of them are gone; nothing for a message without any. */
function sentImages(m: Message): { images?: string[]; imagesGone?: number } {
  const { imagesGone } = m as StoredMessage;
  return { ...(m.images?.length ? { images: imageIds(m.images) } : {}), ...(imagesGone ? { imagesGone } : {}) };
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
  call: ReplayedCall,
  turnId: string | undefined,
  k: number,
  index: number,
  result: ToolResult,
): ReplayBody[] {
  const id = `${turnId ?? 'saved'}-${k}-${index}`;
  const start: AgentEvent = { type: 'tool_start', id, name: call.name, label: call.label, risk: call.risk };
  const end: AgentEvent = {
    type: 'tool_end',
    id,
    name: call.name,
    label: call.label,
    risk: call.risk,
    result,
    ms: 0,
  };
  return [
    { turnId, body: { event: start } },
    { turnId, body: { event: end } },
  ];
}
