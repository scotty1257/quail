import { diffArrays } from 'diff';

/**
 * How a document's text is written on disk, apart from its words. The page's editor is a textarea, which holds every
 * line ending as LF, and its Markdown takes a byte-order mark for a letter before the first heading, so the page gets
 * the text with LF and no mark (`pageText`) and a save puts the file's own form back (`fileText`): an edit to one line
 * must not rewrite the others.
 */

/** The byte-order mark some Windows editors start a UTF-8 file with. */
const MARK = '\ufeff';

/** Every way a line ends in a file: Windows, old Mac and Unix. */
const LINE_ENDING = /\r\n|\r|\n/;

/** Past this many changed lines the lines are paired by position instead of diffed, which would take seconds. */
const MAX_CHANGED_LINES = 2_000;

/** A file's text as the page holds it: every line ending is LF, with no byte-order mark. */
export function pageText(onDisk: string): string {
  const text = onDisk.startsWith(MARK) ? onDisk.slice(MARK.length) : onDisk;
  return text.split(LINE_ENDING).join('\n');
}

/**
 * The page's text as it goes to disk: it starts with a byte-order mark when `onDisk`, the text being replaced, does,
 * and each line keeps the ending it has there. A changed line keeps the ending of the line it replaces, and a new one
 * takes the ending of the line above it.
 */
export function fileText(text: string, onDisk: string): string {
  if (onDisk.startsWith(MARK)) return MARK + withEndingsOf(text, onDisk.slice(MARK.length));
  return withEndingsOf(text, onDisk);
}

function withEndingsOf(text: string, onDisk: string): string {
  const lines = pageText(text).split('\n');
  const old = linesOf(onDisk);
  const kinds = new Set(old.endings);
  if (kinds.size === 0) return lines.join('\n');
  if (kinds.size === 1) return lines.join(old.endings[0]);
  const kept = keptEndings(old, lines);
  let ending = old.endings[0] as string;
  return lines
    .map((line, i) => {
      if (i === lines.length - 1) return line;
      const own = kept[i] ?? ending;
      // A blank line's LF straight after a CR would read as one CRLF, and the blank line would be gone.
      if (line !== '' || own !== '\n' || ending !== '\r') ending = own;
      return line + ending;
    })
    .join('');
}

/** A text's lines and the ending after each; the last line has none, so there is one ending fewer. */
interface Lines {
  lines: string[];
  endings: string[];
}

function linesOf(text: string): Lines {
  const parts = text.split(/(\r\n|\r|\n)/);
  return { lines: parts.filter((_, i) => i % 2 === 0), endings: parts.filter((_, i) => i % 2 === 1) };
}

/** For each of `lines`, the ending of the old line it is or replaces; undefined for one that is new. */
function keptEndings(old: Lines, lines: string[]): (string | undefined)[] {
  const changes = diffArrays(old.lines, lines, { maxEditLength: MAX_CHANGED_LINES });
  if (!changes) return old.endings;
  const kept: (string | undefined)[] = [];
  let at = 0;
  let replaced: (string | undefined)[] = [];
  for (const change of changes) {
    const endings = change.added ? replaced : old.endings.slice(at, at + change.count);
    if (!change.added) at += change.count;
    if (change.removed) {
      replaced = endings;
      continue;
    }
    for (let i = 0; i < change.count; i++) kept.push(endings[i]);
    replaced = [];
  }
  return kept;
}
