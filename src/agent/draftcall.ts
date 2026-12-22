import type { DraftedCall } from '../llm/backend';
import { type ToolDef, traitsOf } from '../tools/registry';
import type { AgentEvent } from './events';
import { resolveToolName } from './toolcall';

/** The `path` argument at the head of unfinished argument JSON, once its closing quote has arrived. */
const PATH_ARGUMENT = /"path"\s*:\s*("(?:[^"\\]|\\.)*")/;

/** How far into the arguments a path is looked for: a model that writes the file first is not searched for ever. */
const HEAD_CHARS = 2000;

/** What the drafts of one reply have already said. */
interface Told {
  index: number;
  label: boolean;
}

/**
 * Turns the calls a reply is writing (the backend's progress events, one per token) into tool_draft events: one when a
 * call's name is known, and one more when its file is. Every other token gives nothing, so a long file does not flood
 * the clients. One per request.
 */
export class DraftedCalls {
  private told?: Told;

  constructor(private readonly byName: Map<string, ToolDef>) {}

  /** The event this progress is worth, if any. */
  next(call: DraftedCall | undefined): AgentEvent | undefined {
    // Some servers send a name in pieces: it is whole once the arguments start.
    if (!call?.name || !call.args) return undefined;
    const isNew = this.told?.index !== call.index;
    if (!isNew && (this.told?.label || call.args.length > HEAD_CHARS)) return undefined;
    const { name } = resolveToolName(call.name, this.byName);
    const label = draftLabel(this.byName.get(name), call.args);
    if (!isNew && label === undefined) return undefined;
    this.told = { index: call.index, label: label !== undefined };
    return { type: 'tool_draft', name, ...(label === undefined ? {} : { label }) };
  }
}

/** The label a file tool's row will have, read from its unfinished arguments; undefined until the path is whole. */
function draftLabel(tool: ToolDef | undefined, args: string): string | undefined {
  if (!tool || !traitsOf(tool).writesPath) return undefined;
  const written = PATH_ARGUMENT.exec(args.slice(0, HEAD_CHARS))?.[1];
  if (!written) return undefined;
  try {
    return tool.label?.({ path: JSON.parse(written) } as never) || undefined;
  } catch {
    return undefined;
  }
}
