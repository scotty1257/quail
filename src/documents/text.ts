import { normalizeText, splitsPair } from '../util/text';

/**
 * Why a document can't be read, and what to do about it. The message is for the model as it stands, and starts with the
 * file's name.
 */
export class DocumentError extends Error {
  override name = 'DocumentError';
}

/** What every reader makes of a document: a few words on what it is (`a PDF with 3 pages`), and its text in lines. */
export interface DocumentText {
  what: string;
  lines: string[];
}

/**
 * The most text taken from one document, about a thousand times what one answer of read_file shows. A small file can
 * hold far more than its size says: a workbook may name one long shared text in every cell.
 */
export const MAX_TEXT_CHARS = 5_000_000;

/**
 * The longest line. A paragraph or a row is one line, but one longer than this goes on in the next: a line has to fit
 * in one answer of read_file (4,000 tokens unless the owner set more), or `offset` could never reach all of it.
 */
const MAX_LINE_CHARS = 2000;

/** Breaks that end a line on the page but not in a text file: vertical tab, form feed, U+0085, U+2028 and U+2029. */
// eslint-disable-next-line no-control-regex
const OTHER_BREAKS = /[\x0b\x0c\x85\u2028\u2029]/g;

/** `line` in pieces of up to MAX_LINE_CHARS, each cut at a space where there is one in its last part. */
function pieces(line: string): string[] {
  const out: string[] = [];
  let rest = line;
  while (rest.length > MAX_LINE_CHARS) {
    const space = rest.lastIndexOf(' ', MAX_LINE_CHARS);
    let end = space > MAX_LINE_CHARS / 2 ? space : MAX_LINE_CHARS;
    if (splitsPair(rest, end)) end--;
    out.push(rest.slice(0, end));
    rest = rest.slice(end).trimStart();
  }
  return [...out, rest];
}

/** Gathers a document's text in lines that are fit to show, and stops at MAX_TEXT_CHARS. */
export class TextLines {
  private readonly gathered: string[] = [];
  private size = 0;

  /** There is no room for more: a reader can stop, and what it still adds is left out. */
  get isFull(): boolean {
    return this.size >= MAX_TEXT_CHARS;
  }

  /** Adds `text`, which may be several lines. Blank ones are left out: they would only cost the model tokens. */
  add(text: string): void {
    if (this.isFull) return;
    const room = MAX_TEXT_CHARS - this.size;
    for (const line of normalizeText(text.slice(0, room).replace(OTHER_BREAKS, '\n')).split('\n'))
      if (line.trim()) this.gathered.push(...pieces(line.trimEnd()));
    this.size += text.length + 1;
  }

  /** The lines, with a last one that says so when the document has more. */
  all(): string[] {
    if (!this.isFull) return this.gathered;
    const most = MAX_TEXT_CHARS.toLocaleString('en-US');
    return [...this.gathered, `(The rest is left out: quail reads the first ${most} characters of a document.)`];
  }
}

/** The text of a table's cell, on one line and without a bar that would look like the end of the cell. */
export const cellText = (text: string): string =>
  text
    .trim()
    .replace(/\s*\n\s*/g, '<br>')
    .replace(/\|/g, '\\|');

/** A table's rows as Markdown, the first of them as its head. */
export function tableLines(rows: readonly (readonly string[])[]): string[] {
  const lines = rows.map((cells) => `| ${cells.join(' | ')} |`);
  return lines.length ? [lines[0], `|${' --- |'.repeat(rows[0].length)}`, ...lines.slice(1)] : [];
}
