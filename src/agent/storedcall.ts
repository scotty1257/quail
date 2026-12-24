import type { ToolCall } from 'ollama';
import { resolveToolName } from '../llm/toolnames';
import { registeredTools } from '../tools/traits';
import { unwrapCall } from './request';
import { wasInterrupted } from './toolcall';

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
 * (see asAnswered). Undefined when it says nothing.
 */
export const ranAs = (result: string): string | undefined => /^\(ran as (\S+)\)\n/.exec(result)?.[1];

/**
 * The tool a stored call ran, `result` being its saved result if it has one. The call's own name, unless its result
 * says another (ranAs) or it spells quail's tool another way (`Edit_File`). An MCP tool can have an alias's name
 * (`open_file`), and its result says nothing first; so an alias without that line stands for quail's tool only when
 * nothing the tool said is left: the call was interrupted, or its output was compacted.
 */
export function ranTool(call: ToolCall, result: string | undefined): string {
  const said = result === undefined ? undefined : ranAs(result);
  if (said) return said;
  const { name } = unwrapCall(call.function.name, call.function.arguments);
  const spelled = resolveToolName(name, registeredTools());
  const toolAnswered = result !== undefined && !wasInterrupted(result) && !isCompacted(result);
  return spelled.calledAs && toolAnswered ? name : spelled.name;
}
