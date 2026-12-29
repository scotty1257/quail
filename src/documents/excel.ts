import { countOf } from '../util/count';
import { type NumberFormat, numberFormat, shownNumber } from './numberformat';
import type { OfficePackage } from './package';
import { type Raise, RaisedText, raiseOf } from './raised';
import { cellText, type DocumentText, MAX_TEXT_CHARS, TextLines } from './text';
import { type Attributes, type Handlers, isOn } from './xml';

/** The most characters Excel itself lets a cell hold: a longer one is not from Excel, and is cut. */
const MAX_CELL_CHARS = 32_767;
/** The columns a sheet has, A to XFD. */
const MAX_COLUMNS = 16_384;
/** A longer run of empty cells is counted instead of written out. */
const MAX_BLANKS = 20;

interface Sheet {
  name: string;
  isHidden: boolean;
  /** The part it is in, and whether that is a sheet that holds only a chart; undefined when the file has none. */
  part?: string;
  isChart: boolean;
}

/** What the cells of every sheet need to be read. */
interface Workbook {
  sheets: Sheet[];
  is1904: boolean;
  /** The texts that cells name by their number. */
  strings: string[];
  /** What each cell style makes of a number. */
  formats: (NumberFormat | undefined)[];
}

/** A text as a cell holds it. A character that XML can't hold is written `_x000D_` in the file. */
function storedText(written: string): string {
  const text = written.replace(/_x([\da-f]{4})_/gi, (_, code) => String.fromCharCode(Number.parseInt(code, 16)));
  // Nothing but blanks is nothing: many cells may name this one, and each would look through all of them.
  if (!text.trim()) return '';
  return text.length > MAX_CELL_CHARS ? `${text.slice(0, MAX_CELL_CHARS)}… (the rest of this cell is left out)` : text;
}

/** Reads the text of a cell, which can have parts with a look of their own (`r`), some above or below the line. */
class CellText {
  private readonly raised = new RaisedText();
  private raise: Raise | undefined;
  private inText = false;

  open(name: string, a: Attributes): void {
    if (name === 'r') this.raise = undefined;
    if (name === 'vertAlign') this.raise = raiseOf(a.get('val'));
    this.inText = name === 't';
  }

  text(text: string): void {
    if (this.inText) this.raised.write(text, this.raise);
  }

  close(): void {
    this.inText = false;
  }

  whole(): string {
    return this.raised.whole();
  }
}

/** The shared texts, in order. How a text is spoken (`rPh`, in Japanese) isn't a part of it. */
function readStrings(pack: OfficePackage, part: string): string[] {
  const strings: string[] = [];
  let text = new CellText();
  pack.read(part, {
    skip: new Set(['rPh']),
    open: (name, a) => {
      if (name === 'si') text = new CellText();
      else text.open(name, a);
    },
    text: (t) => text.text(t),
    close: (name) => {
      text.close();
      if (name === 'si') strings.push(storedText(text.whole()));
    },
  });
  return strings;
}

/** What each cell style makes of a number, by the style's number. */
function readFormats(pack: OfficePackage, part: string): (NumberFormat | undefined)[] {
  const codes = new Map<string, string>();
  const formats: string[] = [];
  let group = ''; // styles list formats in other places too, for other uses
  pack.read(part, {
    open: (name, a) => {
      if (name === 'numFmts' || name === 'cellXfs') group = name;
      if (group === 'numFmts' && name === 'numFmt') codes.set(a.get('numFmtId') ?? '', a.get('formatCode') ?? '');
      if (group === 'cellXfs' && name === 'xf') formats.push(a.get('numFmtId') ?? '0');
    },
    close: (name) => {
      if (name === group) group = '';
    },
  });
  // Thousands of styles can share a format, so each is read once.
  const read = new Map([...new Set(formats)].map((id) => [id, numberFormat(Number(id), codes.get(id))]));
  return formats.map((id) => read.get(id));
}

function readWorkbook(pack: OfficePackage, main: string): Workbook {
  const relations = pack.relations(main);
  const parts = new Map(relations.map((r) => [r.id, r]));
  const partOf = (type: string) => relations.find((r) => r.type === type)?.part;
  const sheets: Sheet[] = [];
  let is1904 = false;
  pack.read(main, {
    open: (name, a) => {
      if (name === 'workbookPr') is1904 = isOn(a.get('date1904'));
      if (name !== 'sheet') return;
      const found = parts.get(a.relation() ?? '');
      const isHidden = /hidden/i.test(a.get('state') ?? '');
      sheets.push({
        name: a.get('name') ?? '',
        isHidden,
        part: found?.part,
        isChart: found?.type === 'chartsheet',
      });
    },
  });
  const [strings, styles] = [partOf('sharedStrings'), partOf('styles')];
  return {
    sheets,
    is1904,
    strings: strings ? readStrings(pack, strings) : [],
    formats: styles ? readFormats(pack, styles) : [],
  };
}

/** A cell while it is read: its type, its style, and the texts of its value and its formula. */
interface Cell {
  type: string;
  style: number;
  value: string;
  /** The text that is written in the cell itself (`is`). */
  own?: CellText;
  formula?: string;
}

/** What a cell shows: a text, a number as its format has it, TRUE or an error, and of a formula its last value. */
function shownCell(cell: Cell, book: Workbook): string {
  const { type } = cell;
  const value = cell.own?.whole() ?? cell.value;
  if (value === '') {
    // A program that isn't Excel may save a formula without working it out. One that gave no text says so in its type.
    if (cell.formula === undefined || type === 'str') return '';
    return cell.formula ? `=${cell.formula}` : '(formula without a saved value)';
  }
  if (type === 's') return book.strings[Number(value)] ?? '';
  if (type === 'b') return value === '1' ? 'TRUE' : 'FALSE';
  if (type === 'd') return value.replace('T', ' ');
  if (type !== 'n') return storedText(value); // a text of its own, or an error such as #N/A
  return shownNumber(value, book.formats[cell.style], book.is1904);
}

/** The column in a cell's name, counted from 0: 27 for `AB12`. Undefined for a name that isn't one. */
function columnOf(cell: string): number | undefined {
  const letters = /^([A-Z]{1,3})\d+$/.exec(cell)?.[1];
  if (!letters) return undefined;
  const column = [...letters].reduce((n, letter) => n * 26 + letter.charCodeAt(0) - 64, 0) - 1;
  return column < MAX_COLUMNS ? column : undefined;
}

/** One row while it is read: its cells in their columns, with the empty ones in between. */
class Row {
  readonly number: number;
  private readonly cells: string[] = [];
  private next = 0;
  private size = 0;

  constructor(number: number) {
    this.number = number;
  }

  /** Puts `text` in `column`, after the ones it has. */
  add(column: number, text: string): void {
    if (column >= MAX_COLUMNS) return;
    const at = Math.max(column, this.next);
    const blanks = at - this.next;
    this.next = at + 1;
    // One long shared text in every cell of a row would come to more than a string can hold.
    if (this.size > MAX_TEXT_CHARS) return;
    if (blanks > MAX_BLANKS) this.cells.push(`(${blanks} empty cells)`);
    else for (let i = 0; i < blanks; i++) this.cells.push('');
    this.cells.push(cellText(text));
    this.size += text.length;
  }

  /** The row as a line, with its number, since empty rows are left out; undefined for one of those. */
  line(): string | undefined {
    return this.cells.length ? `${this.number}: ${this.cells.join(' | ')}` : undefined;
  }
}

/** Reads the cells of a sheet, and gives each row to `out`. */
class SheetReader implements Handlers {
  readonly skip = new Set(['rPh']);
  private readonly book: Workbook;
  private readonly out: TextLines;
  /** What else is on the sheet, which quail doesn't show. */
  readonly leftOut = new Set<string>();
  hasRows = false;
  private row = new Row(0);
  private cell: Cell | undefined;
  private column = -1;
  private inside = '';

  constructor(book: Workbook, out: TextLines) {
    this.book = book;
    this.out = out;
  }

  isDone = () => this.out.isFull;

  open: Handlers['open'] = (name, a) => {
    this.inside = name;
    // A row and a cell may leave out where they are: then they follow the last one.
    if (name === 'row') {
      this.row = new Row(Number(a.get('r')) || this.row.number + 1);
      this.column = -1;
    }
    if (name === 'c') {
      this.cell = { type: a.get('t') ?? 'n', style: Number(a.get('s') ?? 0), value: '' };
      this.column = columnOf(a.get('r') ?? '') ?? this.column + 1;
    }
    if (name === 'f' && this.cell) this.cell.formula = '';
    if (name === 'is' && this.cell) this.cell.own = new CellText();
    else this.cell?.own?.open(name, a);
    if (name === 'drawing') this.leftOut.add('charts or pictures');
    if (name === 'legacyDrawing') this.leftOut.add('comments');
  };

  text = (text: string) => {
    if (!this.cell) return;
    this.cell.own?.text(text);
    if (this.inside === 'v') this.cell.value += text;
    if (this.inside === 'f') this.cell.formula += text;
  };

  close = (name: string) => {
    this.inside = '';
    this.cell?.own?.close();
    if (name === 'c' && this.cell) {
      const text = shownCell(this.cell, this.book);
      if (text.trim()) this.row.add(this.column, text);
      this.cell = undefined;
    }
    if (name !== 'row') return;
    const line = this.row.line();
    if (line === undefined) return;
    this.hasRows = true;
    this.out.add(line);
  };
}

/** What a sheet has besides its cells, as a line; undefined when that is nothing. */
const leftOutLine = (leftOut: ReadonlySet<string>) =>
  leftOut.size ? `(This sheet also has ${[...leftOut].join(' and ')}, which quail doesn't show.)` : undefined;

function addSheet(pack: OfficePackage, sheet: Sheet, book: Workbook, out: TextLines): void {
  const reader = new SheetReader(book, out);
  const isThere = sheet.part !== undefined && pack.read(sheet.part, reader);
  if (!isThere) out.add('(This sheet is missing from the file.)');
  else if (sheet.isChart) out.add("(This sheet is a chart, which quail doesn't show.)");
  else if (!reader.hasRows) out.add('(This sheet has no values.)');
  const leftOut = sheet.isChart ? undefined : leftOutLine(reader.leftOut);
  if (leftOut) out.add(leftOut);
}

/** The sheets of a workbook in their order: a line for each, then its rows with the row's number and its cells. */
export function readExcel(pack: OfficePackage, main: string): DocumentText {
  const book = readWorkbook(pack, main);
  const out = new TextLines();
  for (const [i, sheet] of book.sheets.entries()) {
    if (out.isFull) break;
    const hidden = sheet.isHidden ? ' (hidden)' : '';
    out.add(`── sheet ${i + 1} of ${book.sheets.length}: ${sheet.name}${hidden} ──`);
    addSheet(pack, sheet, book, out);
  }
  return { what: `an Excel workbook with ${countOf(book.sheets.length, 'sheet')}`, lines: out.all() };
}
