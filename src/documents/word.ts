import { drawingMark, graphicMark } from './drawings';
import { ListNumbers, MAX_LEVELS } from './lists';
import type { OfficePackage } from './package';
import { cellText, type DocumentText, TextLines, tableLines } from './text';
import { type ParagraphLook, readLook, WordStyles } from './wordstyles';
import type { Attributes, Handlers } from './xml';

/** Markdown has six levels of headings, and Word nine. */
const MAX_HEADING = 6;
/** A table in Word has at most 63 columns, so a cell can't go over more. */
const MAX_COLUMNS = 63;

/**
 * What is passed over with all that is in it: text that was deleted or moved away with changes tracked, how something
 * looked before such a change, the second copy of a drawing for programs that don't know the first, and how a word is
 * spoken (`rt`, in Japanese).
 */
const PASSED_OVER = new Set([
  'del',
  'moveFrom',
  'pPrChange',
  'rPrChange',
  'tblPrChange',
  'tblPrExChange',
  'tblGridChange',
  'trPrChange',
  'tcPrChange',
  'sectPrChange',
  'Fallback',
  'rt',
]);

interface Paragraph extends ParagraphLook {
  text: string;
  style?: string;
}

interface Table {
  rows: string[][][];
  /** The cells of the row being read, each with its lines. */
  row: string[][];
  isDeleted: boolean;
  /** The lines of the cell being read, and how many columns it goes over. */
  cell: string[];
  span: number;
}

/** The rows of a table as lines. One with a single column is only a frame around its text, so that stays as it is. */
function linesOfTable(rows: string[][][]): string[] {
  if (rows.every((cells) => cells.length === 1)) return rows.flat(2);
  return tableLines(rows.map((cells) => cells.map((lines) => cellText(lines.join('\n')))));
}

/**
 * Reads the text of a Word part as lines of Markdown. Paragraphs and tables can be inside each other (a table in a
 * cell, a text box in a paragraph), so the ones that are open are kept in a stack, the innermost last.
 */
class WordReader implements Handlers {
  readonly skip = PASSED_OVER;
  private readonly paragraphs: Paragraph[] = [];
  private readonly tables: Table[] = [];
  private inProperties = false;
  private inRowProperties = false;
  private inText = false;
  private description: string | undefined;
  /** The footnote or endnote being read, with its lines; without an id when it isn't one of the author's. */
  private note: { id?: string; lines: string[] } | undefined;

  constructor(
    private readonly styles: WordStyles,
    private readonly lists: ListNumbers,
    private readonly out: TextLines,
  ) {}

  isDone = () => this.out.isFull;

  private get paragraph(): Paragraph | undefined {
    return this.paragraphs.at(-1);
  }

  private write(text: string): void {
    if (this.paragraph) this.paragraph.text += text;
  }

  /** Puts a finished line where it belongs: in the cell or the note it is in, else in the document. */
  private put(line: string): void {
    const table = this.tables.at(-1);
    if (table) table.cell.push(line);
    else if (this.note) this.note.lines.push(line);
    else this.out.add(line);
  }

  open = (name: string, a: Attributes): void => {
    if (name === 'pPr') this.inProperties = true;
    if (this.inProperties) this.openProperty(name, a);
    else if (!this.openTable(name, a)) this.openContent(name, a);
  };

  private openProperty(name: string, a: Attributes): void {
    const { paragraph } = this;
    if (!paragraph) return;
    if (name === 'pStyle') paragraph.style = a.get('val');
    else readLook(paragraph, name, a);
  }

  /** Whether the element is one of a table. */
  private openTable(name: string, a: Attributes): boolean {
    if (name === 'tbl') this.tables.push({ rows: [], row: [], isDeleted: false, cell: [], span: 1 });
    const table = this.tables.at(-1);
    if (!table) return false;
    if (name === 'tr') {
      table.row = [];
      table.isDeleted = false;
    } else if (name === 'tc') {
      table.cell = [];
      table.span = 1;
    } else if (name === 'trPr') this.inRowProperties = true;
    else if (name === 'gridSpan') table.span = Math.min(Number(a.get('val')) || 1, MAX_COLUMNS);
    // A row deleted with changes tracked says so with an empty element in its properties.
    else if (name === 'del' && this.inRowProperties) table.isDeleted = true;
    else return name === 'tbl';
    return true;
  }

  private openContent(name: string, a: Attributes): void {
    if (name === 'p') this.paragraphs.push({ text: '' });
    else if (name === 't') this.inText = true;
    else if (name === 'tab') this.write('\t');
    else if (name === 'br' || name === 'cr') this.write('\n');
    else if (name === 'noBreakHyphen') this.write('-');
    else if (name === 'sym') this.write('[symbol]');
    else if (name === 'footnoteReference') this.write(`[^${a.get('id')}]`);
    else if (name === 'endnoteReference') this.write(`[^e${a.get('id')}]`);
    else if (name === 'footnote' || name === 'endnote') this.openNote(name, a);
    else if (name === 'docPr') this.description = a.get('descr');
    else if (name === 'graphicData') this.write(graphicMark(a.get('uri'), this.description) ?? '');
    else if (name === 'imagedata') this.write(drawingMark('picture', a.get('title')));
  }

  private openNote(name: string, a: Attributes): void {
    // The line that divides notes from the text is itself a note, with a type.
    const isAuthors = (a.get('type') ?? 'normal') === 'normal';
    this.note = { lines: [], ...(isAuthors && { id: `${name === 'endnote' ? 'e' : ''}${a.get('id')}` }) };
  }

  text = (text: string): void => {
    if (this.inText) this.write(text);
  };

  close = (name: string): void => {
    if (name === 'pPr') this.inProperties = false;
    if (name === 'trPr') this.inRowProperties = false;
    if (name === 't') this.inText = false;
    if (name === 'p') this.closeParagraph();
    if (name === 'footnote' || name === 'endnote') this.closeNote();
    this.closeTable(name);
  };

  private closeNote(): void {
    const { note } = this;
    this.note = undefined;
    if (note?.id !== undefined && note.lines.length) this.out.add(`[^${note.id}]: ${note.lines.join(' ')}`);
  }

  private closeParagraph(): void {
    const paragraph = this.paragraphs.pop();
    if (!paragraph) return;
    const look = this.styles.look(paragraph.style);
    const level = Math.min(Math.max(paragraph.level ?? look.level ?? 0, 0) || 0, MAX_LEVELS - 1);
    // Asked for an empty paragraph too: Word numbers it, and the ones after it count on.
    const label = this.lists.next(paragraph.list ?? look.list ?? '', level);
    const text = paragraph.text.trim();
    if (!text) return;
    const heading = paragraph.heading ?? look.heading;
    if (heading) this.put(`${'#'.repeat(Math.min(heading, MAX_HEADING))} ${numberOf(label)}${text}`);
    else this.put(label === undefined ? text : `${'  '.repeat(level)}${label} ${text}`);
  }

  private closeTable(name: string): void {
    const table = this.tables.at(-1);
    if (!table) return;
    if (name === 'tc') {
      table.row.push(table.cell, ...Array.from({ length: Math.max(table.span - 1, 0) }, () => []));
      table.cell = [];
    }
    if (name === 'tr' && !table.isDeleted && table.row.length) table.rows.push(table.row);
    if (name !== 'tbl') return;
    this.tables.pop();
    for (const line of linesOfTable(table.rows)) this.put(line);
  }
}

/** The number of a heading in a list, before its text. A heading with a bullet is only a heading. */
const numberOf = (label: string | undefined) => (label && label !== '-' ? `${label} ` : '');

/** A Word document as Markdown: its headings, lists and tables, then its footnotes and endnotes. */
export function readWord(pack: OfficePackage, main: string): DocumentText {
  const relations = pack.relations(main);
  const partOf = (type: string) => relations.find((r) => r.type === type)?.part;
  const styles = new WordStyles(pack, partOf('styles'));
  const lists = new ListNumbers(pack, partOf('numbering'));
  const out = new TextLines();
  const reader = () => new WordReader(styles, lists, out);
  pack.read(main, reader());
  for (const notes of [partOf('footnotes'), partOf('endnotes')]) if (notes) pack.read(notes, reader());
  if (partOf('comments')) out.add("(This document also has comments, which quail doesn't show.)");
  return { what: 'a Word document', lines: out.all() };
}
