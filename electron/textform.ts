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

/** Past this many changed lines in one place they are paired by position instead of diffed, which would take seconds. */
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
  const kinds = new Set(old.endings.slice(0, -1));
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

/** A text's lines and the ending after each, which is undefined after the last. */
interface Lines {
  lines: string[];
  endings: (string | undefined)[];
}

function linesOf(text: string): Lines {
  const parts = text.split(/(\r\n|\r|\n)/);
  const lines = parts.filter((_, i) => i % 2 === 0);
  return { lines, endings: lines.map((_, i) => parts[2 * i + 1]) };
}

/**
 * For each of `lines`, the ending of the old line it is or replaces; undefined for one that is new. The lines each text
 * has exactly once pair up first, so that a paste of any size leaves the lines around it paired with themselves, and
 * the lines between two of those pairs are compared with each other.
 */
function keptEndings(old: Lines, lines: string[]): (string | undefined)[] {
  const kept: (string | undefined)[] = [];
  let from = 0;
  for (const [was, is] of [...pairedLines(old.lines, lines), [old.lines.length, lines.length]]) {
    const between = { lines: old.lines.slice(from, was), endings: old.endings.slice(from, was) };
    for (const ending of endingsBetween(between, lines.slice(kept.length, is))) kept.push(ending);
    kept.push(old.endings[was]);
    from = was + 1;
  }
  return kept;
}

/** The lines both texts have exactly once and in the same order, as [old index, new index]. */
function pairedLines(old: string[], lines: string[]): [number, number][] {
  const was = linesHadOnce(old);
  const is = linesHadOnce(lines);
  const inBoth = (a: Map<string, number>, b: Map<string, number>) => [...a.keys()].filter((line) => b.has(line));
  const changes = diffArrays(inBoth(was, is), inBoth(is, was), { maxEditLength: MAX_CHANGED_LINES }) ?? [];
  return changes
    .filter((change) => !change.added && !change.removed)
    .flatMap((change) => change.value.map((line): [number, number] => [was.get(line) ?? 0, is.get(line) ?? 0]));
}

/** The lines a text has exactly once, each with its index, in order. */
function linesHadOnce(lines: string[]): Map<string, number> {
  const at = new Map<string, number>();
  const repeated = new Set<string>();
  lines.forEach((line, i) => {
    if (at.has(line)) repeated.add(line);
    else at.set(line, i);
  });
  for (const line of repeated) at.delete(line);
  return at;
}

/**
 * keptEndings between two pairs. Lines that are the same at the start and at the end are themselves: a diff may pair an
 * edited line with a neighbour that says the same, and swap their endings.
 */
function endingsBetween(old: Lines, lines: string[]): (string | undefined)[] {
  const most = Math.min(old.lines.length, lines.length);
  let head = 0;
  while (head < most && old.lines[head] === lines[head]) head++;
  let tail = 0;
  while (tail < most - head && old.lines.at(-1 - tail) === lines.at(-1 - tail)) tail++;
  const to = old.lines.length - tail;
  const middle = { lines: old.lines.slice(head, to), endings: old.endings.slice(head, to) };
  return [
    ...old.endings.slice(0, head),
    ...changedEndings(middle, lines.slice(head, lines.length - tail)),
    ...old.endings.slice(to),
  ];
}

function changedEndings(old: Lines, lines: string[]): (string | undefined)[] {
  const changes = diffArrays(old.lines, lines, { maxEditLength: MAX_CHANGED_LINES });
  if (!changes) return lines.map((_, i) => old.endings[i]);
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
