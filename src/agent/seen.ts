import { realTarget, resolvePath } from '../pathutil';
import { builtinTool, type ToolDef, traitsOf } from '../tools/registry';
import { normalizeText } from '../util/text';
import { canonicalArguments, type StoredMessage, unwrapCall } from './request';
import { ranTool, storedResults } from './storedcall';

/** The number a tool puts before a line: read_file's `12│`, edit_file's `   12  ` and the tab of `cat -n`. */
const LINE_NUMBER = /^\s*\d+(?:│| {2}|\t)/;

/** A command that only prints the file its last word names; what any other prints may be from anywhere. */
const PRINTS_FILE = /^\s*(?:cat|head|tail|nl|sed\s+-n)\s(?:[^;|&<>()$`\n]*\s)?(['"]?)([^\s'"]+)\1\s*$/;

/** The texts in a tool call's arguments: what the model wrote itself counts as seen. */
function textsIn(value: unknown): string[] {
  if (typeof value === 'string') return [value];
  return value && typeof value === 'object' ? Object.values(value).flatMap(textsIn) : [];
}

/** The path a call read or wrote, as its tool took it: its `path`, or the file its command prints. */
function pathOf(tool: ToolDef | undefined, args: Record<string, unknown>): string | undefined {
  if (traitsOf(tool).runsCommand) return PRINTS_FILE.exec(String(args.command ?? ''))?.[2];
  if (typeof args.path !== 'string') return;
  const { path } = tool?.fixArgs ? tool.fixArgs(args as never) : args;
  return typeof path === 'string' ? path : undefined;
}

/** The files attached to a user's message (expandMentions), each with its text. */
const attachedFiles = (content: string) =>
  [...content.matchAll(/<file path="([^"\n]*)">\n([\s\S]*?)\n<\/file>/g)].map(([, path, text]) => ({ path, text }));

/**
 * What `messages` hold of the file at real path `abs`: attached by the user, answered by a tool that was given its
 * path, or written there by the model. The same lines from another file or a script say nothing about this one: the
 * model doesn't know that they are in it (#489).
 */
export function textsOfFile(
  abs: string,
  messages: readonly StoredMessage[],
  cwd: string,
  tools: ReadonlyMap<string, ToolDef>,
): string[] {
  const isIt = (path: string | undefined) => path !== undefined && realTarget(resolvePath(cwd, path)) === abs;
  const texts: string[] = [];
  for (const [i, m] of messages.entries()) {
    if (m.role === 'user') texts.push(...attachedFiles(m.content).flatMap((f) => (isIt(f.path) ? [f.text] : [])));
    else if (m.role === 'assistant') {
      const results = storedResults(messages, i);
      for (const [k, call] of (m.tool_calls ?? []).entries()) {
        const args = canonicalArguments(unwrapCall(call.function.name, call.function.arguments).args);
        const result = results[k]?.content;
        const name = ranTool(call, result);
        if (isIt(pathOf(tools.get(name) ?? builtinTool(name), args))) texts.push(...textsIn(args), result ?? '');
      }
    }
  }
  return texts;
}

/**
 * The first line (1-based) of a file's `text` that `shown` doesn't hold in full, or undefined when it holds them all.
 * It goes by what is in the conversation now, so a line cut short, a result capped on its way there and a part lost to
 * compaction are not seen. A line that repeats has to be there as often as in the file; blank lines don't count.
 */
export function firstUnseenLine(text: string, shown: readonly string[]): number | undefined {
  const seen = new Map<string, number>();
  const note = (line: string) => seen.set(line, (seen.get(line) ?? 0) + 1);
  for (const line of normalizeText(shown.join('\n')).split('\n')) {
    note(line.trimEnd());
    if (LINE_NUMBER.test(line)) note(line.replace(LINE_NUMBER, '').trimEnd());
  }
  const lines = normalizeText(text).split('\n');
  const at = lines.findIndex((raw) => {
    const line = raw.trimEnd();
    if (!line) return false;
    const left = seen.get(line) ?? 0;
    seen.set(line, left - 1);
    return left <= 0;
  });
  return at < 0 ? undefined : at + 1;
}
