import type { Message, ToolCall } from 'ollama';
import { proposalIn, refusalIn } from '../interaction/refusals';
import { resolveToolName } from '../llm/toolnames';
import { effectTool } from '../tools/assistant/effecttools';
import { CALL_TOOL } from '../tools/meta';
import { registeredTools } from '../tools/traits';
import { asSent, canonicalArguments, unwrapCall } from './callargs';
import { asAnswered, wasInterrupted, withoutEditedNote } from './toolcall';

/**
 * Reading a call back from history, which keeps what the model wrote: `Write` for a call that ran write_file. Whoever
 * asks what a stored call did goes by the tool that ran, so all of them read it here.
 */

export const REMOVED_MARK = '[output removed';
export const DIGEST_MARK = '[earlier output of ';

/**
 * Whether a tool result was already compacted (a digest or a removal note). Both are checked by their marker, not by
 * size: a digest is capped well under the size tests, but a model that writes long ones must not get them digested
 * again, which would lose the original line count and pile one header on another.
 */
export function isCompacted(content: string): boolean {
  return content.startsWith(REMOVED_MARK) || content.startsWith(DIGEST_MARK);
}

/**
 * The tool a stored result says it ran, for a call made under another harness's name: "(ran as edit_file)" leads it
 * (see asAnswered). Undefined when it says nothing. `written` is the name the call was made by. A tool's own output can
 * begin with these words, so they count only when that name stands for the tool they name, which is when quail writes
 * them. Behind call_tool the name isn't known here, and they count.
 */
export function ranAs(result: string, written: string): string | undefined {
  const tool = /^\(ran as (\S+)\)\n/.exec(result)?.[1];
  if (!tool || written === CALL_TOOL) return tool;
  return resolveToolName(written, new Set([tool])).calledAs ? tool : undefined;
}

/**
 * The saved tool result of each call of the assistant message at `index`, in the order of its calls. Messages carry
 * no call ids, but the session writes one result per call, in order, so the k-th result answers the k-th call. A
 * result is taken only when every call has one and its tool name is the call's, so a conversation cut off between
 * the two (or edited) gives none rather than another call's.
 */
export function storedResults(messages: readonly Message[], index: number): (Message | undefined)[] {
  const calls = messages[index]?.tool_calls ?? [];
  const results = messages.slice(index + 1, index + 1 + calls.length);
  const answered = results.length === calls.length && results.every((m) => m.role === 'tool');
  return calls.map((call, k) => (answered && results[k].tool_name === call.function.name ? results[k] : undefined));
}

/**
 * The tool a stored call ran, `result` being its saved result if it has one. The call's own name, unless its result
 * says another (ranAs) or it spells quail's tool another way (`Edit_File`). An MCP tool can have an alias's name
 * (`open_file`), and its result says nothing first; so an alias without that line stands for quail's tool only when
 * nothing the tool said is left: the call was interrupted, or its output was compacted.
 */
export function ranTool(call: ToolCall, result: string | undefined): string {
  const { name } = unwrapCall(call.function.name, call.function.arguments);
  const said = result === undefined ? undefined : ranAs(result, name);
  if (said) return said;
  const spelled = resolveToolName(name, registeredTools());
  const toolAnswered = result !== undefined && !wasInterrupted(result) && !isCompacted(result);
  return spelled.calledAs && toolAnswered ? name : spelled.name;
}

/**
 * The summary of the refusal a stored call's result is, or undefined for a call that quail didn't refuse. The tool the
 * refusal names must be the one that was called, however the model spelled it: an MCP tool that reads a log may answer
 * with the refusal of another call. An interrupted call has its own test (wasInterrupted).
 */
export function refusedAs(call: ToolCall, result: string): string | undefined {
  const refusal = refusalIn(asAnswered(result));
  if (!refusal?.tool) return refusal?.summary;
  const written = unwrapCall(call.function.name, call.function.arguments).name || call.function.name;
  return resolveToolName(written, new Set([refusal.tool])).name === refusal.tool ? refusal.summary : undefined;
}

/**
 * What the row of a stored call said when it was an act that waits for the owner, goes out later, or was proposed
 * before. Undefined for any other result, and for a tool that leaves nothing behind: a page or a file can hold the
 * same words.
 */
export function proposedAs(call: ToolCall, result: string): ReturnType<typeof proposalIn> {
  return effectTool(ranTool(call, result))?.effect && proposalIn(withoutEditedNote(asAnswered(result)).said);
}

/**
 * Whether an earlier result of `tool` still holds this output, whatever name the model called the tool by. Reminders
 * may be appended to a stored result, so only its beginning is compared, and of what requests to `model` carry (asSent). A call of
 * the step being run counts too, though the calls after it have no results yet.
 */
export function heldInContext(messages: readonly Message[], tool: string, output: string, model: string): boolean {
  return messages.some((m, at) =>
    m.tool_calls?.some((call, k) => {
      const result = messages[at + 1 + k];
      if (result?.role !== 'tool' || !asAnswered(asSent(result, model).content).startsWith(output)) return false;
      return ranTool(call, result.content) === tool;
    }),
  );
}

/**
 * The messages with each call under the name of the tool that ran, for a document someone else reads: `Read` and
 * `call_tool` name none of quail's tools. The arguments of a call made through call_tool are the ones it passed on.
 */
export function namedAsRan(messages: readonly Message[]): Message[] {
  return messages.map((m, index) => {
    if (!m.tool_calls?.length) return m;
    const results = storedResults(messages, index);
    const tool_calls = m.tool_calls.map((call, k): ToolCall => {
      const written = unwrapCall(call.function.name, call.function.arguments);
      const name = ranTool(call, results[k]?.content) || call.function.name;
      return { function: { name, arguments: canonicalArguments(written.args) } };
    });
    return { ...m, tool_calls };
  });
}
