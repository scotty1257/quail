import { drawingMark, graphicMark } from './drawings';
import { Equation } from './equations';
import { ListNumbers, MAX_LEVELS } from './lists';
import type { OfficePackage } from './package';
import { type Raise, RaisedText, raiseOf } from './raised';
import { cellText, type DocumentText, TextLines, tableLines } from './text';
import { type ParagraphLook, readLook, WordStyles } from './wordstyles';
import type { Attributes, Handlers } from './xml';

/** Markdown has six levels of headings, and Word nine. */
const MAX_HEADING = 6;
/** A table in Word has at most 63 columns, so a cell can't go over more. */
const MAX_COLUMNS = 63;
/** Tables inside each other further than this are read as the text of the cell they are in. */
const MAX_TABLE_DEPTH = 5;
/** What a cell comes to at least in a line of Markdown: the bar and the blanks around it. */
const CELL_CHARS = 3;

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
  text: RaisedText;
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
  /** How many columns the row being read ends before the last. */
  after: number;
}

/** A number of columns that a file gives: 0 for none or for nonsense. */
const columns = (a: Attributes) => Math.min(Math.max(Number(a.get('val')) || 0, 0), MAX_COLUMNS);
const emptyCells = (count: number): string[][] => Array.from({ length: count }, () => []);

/**
 * The rows of a table as lines. One with a single column is only a frame around its text, so that stays as it is. One
 * inside another table has its cells split by bars, which the cell around it escapes with its own: only once, or every
 * table further out would add to them.
 */
function linesOfTable(rows: string[][][], isInside: boolean): string[] {
  if (rows.every((cells) => cells.length === 1)) return rows.flat(2);
  if (isInside) return rows.map((cells) => cells.map((lines) => lines.join(' ')).join(' | '));
  return tableLines(rows.map((cells) => cells.map((lines) => cellText(lines.join('\n')))));
}

/**
 * Reads the text of a Word part as lines of Markdown. Paragraphs and tables can be inside each other (a table in a
 * cell, a text box in a paragraph), so the ones that are open are kept in a stack, the innermost last.
 */
class WordReader implements Handlers {
  readonly skip = PASSED_OVER;
  private readonly styles: WordStyles;
  private readonly lists: ListNumbers;
  private readonly out: TextLines;
  private readonly paragraphs: Paragraph[] = [];
  private readonly tables: Table[] = [];
  /** How many tables deep it is past MAX_TABLE_DEPTH. */
  private deeper = 0;
  private inProperties = false;
  private inRowProperties = false;
  private inText = false;
  /** Where the run being read stands. */
  private raise: Raise | undefined;
  private equation: Equation | undefined;
  private description: string | undefined;
  /** The footnote or endnote being read, with its lines; without an id when it isn't one of the author's. */
  private note: { id?: string; lines: string[] } | undefined;

  constructor(styles: WordStyles, lists: ListNumbers, out: TextLines) {
    this.styles = styles;
    this.lists = lists;
    this.out = out;
  }

  isDone = () => this.out.isFull;

  private get paragraph(): Paragraph | undefined {
    return this.paragraphs.at(-1);
  }

  private write(text: string, raise?: Raise): void {
    this.paragraph?.text.write(text, raise);
    this.out.hold(text.length);
  }

  /** Puts a finished line where it belongs: in the cell or the note it is in, else in the document. */
  private put(line: string): void {
    const table = this.tables.at(-1);
    if (table) table.cell.push(line);
    else if (this.note) this.note.lines.push(line);
    else this.out.add(line);
  }

  open = (name: string, a: Attributes): void => {
    if (name === 'oMath') this.equation ??= new Equation();
    if (this.equation) {
      this.equation.open(name, a);
      return;
    }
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
    if (name === 'tbl') {
      if (this.tables.length === MAX_TABLE_DEPTH) this.deeper++;
      else this.tables.push({ rows: [], row: [], isDeleted: false, cell: [], span: 1, after: 0 });
      return true;
    }
    const table = this.tables.at(-1);
    if (!table || this.deeper) return false;
    if (name === 'tr') Object.assign(table, { row: [], isDeleted: false, after: 0 });
    else if (name === 'tc') Object.assign(table, { cell: [], span: 1 });
    else if (name === 'trPr') this.inRowProperties = true;
    else if (name === 'gridSpan') table.span = Math.max(columns(a), 1);
    else if (this.inRowProperties) this.openRowProperty(table, name, a);
    else return false;
    return true;
  }

  private openRowProperty(table: Table, name: string, a: Attributes): void {
    // The columns that the row leaves out at its start and its end.
    if (name === 'gridBefore') this.addCells(table, emptyCells(columns(a)));
    if (name === 'gridAfter') table.after = columns(a);
    // A row deleted with changes tracked says so with an empty element in its properties.
    if (name === 'del') table.isDeleted = true;
  }

  private addCells(table: Table, cells: string[][]): void {
    for (const cell of cells) table.row.push(cell);
    this.out.hold(cells.length * CELL_CHARS);
  }

  private openContent(name: string, a: Attributes): void {
    if (name === 'p') this.paragraphs.push({ text: new RaisedText() });
    else if (name === 'r') this.raise = undefined;
    else if (name === 'rStyle') this.raise = this.styles.raise(a.get('val'));
    else if (name === 'vertAlign') this.raise = raiseOf(a.get('val'));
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
    else if (name === 'altChunk') this.put("[content from another file, which quail doesn't show]");
  }

  private openNote(name: string, a: Attributes): void {
    // The line that divides notes from the text is itself a note, with a type.
    const isAuthors = (a.get('type') ?? 'normal') === 'normal';
    this.note = { lines: [], ...(isAuthors && { id: `${name === 'endnote' ? 'e' : ''}${a.get('id')}` }) };
  }

  text = (text: string): void => {
    if (this.equation) this.equation.text(text);
    else if (this.inText) this.write(text, this.raise);
  };

  close = (name: string): void => {
    if (this.equation) {
      if (this.equation.close()) this.closeEquation(this.equation);
      return;
    }
    if (name === 'pPr') this.inProperties = false;
    if (name === 'trPr') this.inRowProperties = false;
    if (name === 't') this.inText = false;
    if (name === 'p') this.closeParagraph();
    if (name === 'footnote' || name === 'endnote') this.closeNote();
    this.closeTable(name);
  };

  private closeEquation(equation: Equation): void {
    this.equation = undefined;
    const text = equation.whole();
    this.paragraph?.text.writeEquation(text);
    this.out.hold(text.length);
  }

  private closeNote(): void {
    const { note } = this;
    this.note = undefined;
    this.release();
    if (note?.id !== undefined && note.lines.length) this.out.add(`[^${note.id}]: ${note.lines.join(' ')}`);
  }

  /** What was held goes into the document now, when nothing is open that is still to come. */
  private release(): void {
    if (!this.tables.length && !this.note) this.out.release();
  }

  private closeParagraph(): void {
    const paragraph = this.paragraphs.pop();
    if (!paragraph) return;
    const look = this.styles.look(paragraph.style);
    const level = Math.min(Math.max(paragraph.level ?? look.level ?? 0, 0) || 0, MAX_LEVELS - 1);
    // Asked for an empty paragraph too: Word numbers it, and the ones after it count on.
    const label = this.lists.next(paragraph.list ?? look.list ?? '', level);
    const text = paragraph.text.whole().trim();
    this.release();
    if (!text) return;
    const heading = paragraph.heading ?? look.heading;
    if (heading) this.put(`${'#'.repeat(Math.min(heading, MAX_HEADING))} ${numberOf(label)}${text}`);
    else this.put(label === undefined ? text : `${'  '.repeat(level)}${label} ${text}`);
  }

  private closeTable(name: string): void {
    const table = this.tables.at(-1);
    if (!table) return;
    if (this.deeper) {
      if (name === 'tbl') this.deeper--;
      return;
    }
    if (name === 'tc') {
      this.addCells(table, [table.cell, ...emptyCells(table.span - 1)]);
      table.cell = [];
    }
    if (name === 'tr') this.closeRow(table);
    if (name !== 'tbl') return;
    this.tables.pop();
    this.release();
    for (const line of linesOfTable(table.rows, this.tables.length > 0)) this.put(line);
  }

  private closeRow(table: Table): void {
    this.addCells(table, emptyCells(table.after));
    if (!table.isDeleted && table.row.length) table.rows.push(table.row);
    table.row = [];
  }

  /** Gives what is still open. Reading stops in the middle of a table when there is no room for more. */
  finish(): void {
    while (this.paragraphs.length) this.closeParagraph();
    this.deeper = 0;
    for (const table of this.tables) if (table.row.length) this.closeRow(table);
    while (this.tables.length) this.closeTable('tbl');
    this.closeNote();
  }
}

/** The number of a heading in a list, before its text. A heading with a bullet is only a heading. */
const numberOf = (label: string | undefined) => (label && label !== '-' ? `${label} ` : '');

/** Reads the part `name` into `out`. */
type ReadPart = (name: string, out: TextLines) => void;

/** The headers or footers among `parts`, each different one once: every section names its own, mostly all the same. */
function addAround(kind: 'Header' | 'Footer', parts: string[], read: ReadPart, out: TextLines): void {
  const seen = new Set<string>();
  for (const part of new Set(parts)) {
    if (out.isFull) return;
    const around = new TextLines();
    read(part, around);
    const lines = around.all();
    const text = lines.join('\n');
    if (!text || seen.has(text)) continue;
    seen.add(text);
    if (lines.length === 1) out.add(`${kind}: ${text}`);
    else for (const line of [`${kind}:`, ...lines]) out.add(line);
  }
}

/** A Word document as Markdown: its headings, lists and tables, then its notes, headers and footers. */
export function readWord(pack: OfficePackage, main: string): DocumentText {
  const relations = pack.relations(main);
  const partsOf = (type: string) => relations.filter((r) => r.type === type).map((r) => r.part);
  const styles = new WordStyles(pack, partsOf('styles')[0]);
  const lists = new ListNumbers(pack, partsOf('numbering')[0]);
  const read: ReadPart = (part, into) => {
    const reader = new WordReader(styles, lists, into);
    pack.read(part, reader);
    reader.finish();
  };
  const out = new TextLines();
  read(main, out);
  for (const notes of [partsOf('footnotes')[0], partsOf('endnotes')[0]]) if (notes) read(notes, out);
  addAround('Header', partsOf('header'), read, out);
  addAround('Footer', partsOf('footer'), read, out);
  if (partsOf('comments').length) out.add("(This document also has comments, which quail doesn't show.)");
  return { what: 'a Word document', lines: out.all() };
}
