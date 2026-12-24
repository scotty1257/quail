import { normalizeText } from '../util/text';
import type { StoredMessage } from './request';

/** The number a tool puts before a line: read_file's `12│`, edit_file's `   12  ` and the tab of `cat -n`. */
const LINE_NUMBER = /^\s*\d+(?:│| {2}|\t)/;

/** The texts in a tool call's arguments: what the model wrote itself counts as seen. */
function textsIn(value: unknown): string[] {
  if (typeof value === 'string') return [value];
  return value && typeof value === 'object' ? Object.values(value).flatMap(textsIn) : [];
}

/**
 * The first line (1-based) of a file's `text` that `messages` don't hold in full, or undefined when they hold them all:
 * read in one go or in parts, attached by the user, printed by a command or written by the model. It goes by what is in
 * the conversation now, so a line cut short, a result capped on its way there and a part lost to compaction are not
 * seen. A line that repeats has to be there as often as in the file; blank lines don't count.
 */
export function firstUnseenLine(text: string, messages: readonly StoredMessage[]): number | undefined {
  const seen = new Map<string, number>();
  const note = (line: string) => seen.set(line, (seen.get(line) ?? 0) + 1);
  const shown = messages.flatMap((m) => [m.content ?? '', ...textsIn(m.tool_calls)]);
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
