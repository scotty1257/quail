import { countOf } from '../util/count';
import { drawingMark, graphicMark } from './drawings';
import { Equation } from './equations';
import type { OfficePackage } from './package';
import { type Raise, RaisedText } from './raised';
import { cellText, type DocumentText, TextLines, tableLines } from './text';
import { type Handlers, isOn } from './xml';

/** The deepest a bullet can be. */
const MAX_LEVEL = 8;
/** What a cell comes to at least in a line of Markdown: the bar and the blanks around it. */
const CELL_CHARS = 3;

/**
 * Reads the text of one slide, or of its notes, as lines: the title as a heading, bullets below others indented, and
 * tables as Markdown. `shows` says which boxes count, by the kind of placeholder each fills (undefined for none).
 */
class SlideReader implements Handlers {
  /** Which boxes to give the text of, by the placeholder they fill. */
  private readonly shows: (box: string | undefined) => boolean;
  private readonly out: TextLines;
  /** The second copy of a drawing, for programs that don't know the first. */
  readonly skip = new Set(['Fallback']);
  private readonly lines: string[] = [];
  isHidden = false;
  private box: string | undefined;
  private paragraph: { text: RaisedText; level: number } | undefined;
  private inText = false;
  /** Where the run being read stands. */
  private raise: Raise | undefined;
  private equation: Equation | undefined;
  private description: string | undefined;
  private rows: string[][] = [];
  private cell: string[] | undefined;

  constructor(shows: (box: string | undefined) => boolean, out: TextLines) {
    this.shows = shows;
    this.out = out;
  }

  isDone = () => this.out.isFull;

  open: Handlers['open'] = (name, a) => {
    if (name === 'oMath') this.equation ??= new Equation();
    if (this.equation) this.equation.open(name, a);
    else if (name === 'sld') this.isHidden = a.get('show') !== undefined && !isOn(a.get('show'));
    else if (name === 'sp') this.box = undefined;
    else if (name === 'ph') this.box = a.get('type') ?? 'body';
    else if (name === 'cNvPr') this.description = a.get('descr');
    else if (name === 'graphicData') this.put(graphicMark(a.get('uri'), this.description) ?? '');
    else if (name === 'tbl') this.rows = [];
    else if (name === 'tr') this.rows.push([]);
    else if (name === 'tc') this.cell = [];
    else this.openText(name, a);
  };

  private openText: NonNullable<Handlers['open']> = (name, a) => {
    if (name === 'p') this.paragraph = { text: new RaisedText(), level: 0 };
    if (!this.paragraph) return;
    if (name === 'pPr') this.paragraph.level = Math.min(Math.max(Number(a.get('lvl')) || 0, 0), MAX_LEVEL);
    if (name === 'br') this.paragraph.text.write('\n');
    if (name === 'r' || name === 'fld') this.raise = undefined;
    // How far above the line, as a share of the height of the letters; below it when negative.
    const baseline = name === 'rPr' ? Number.parseFloat(a.get('baseline') ?? '') || 0 : 0;
    if (baseline) this.raise = baseline > 0 ? '^' : '_';
    if (name === 't') this.inText = true;
  };

  text = (text: string): void => {
    if (this.equation) this.equation.text(text);
    else if (this.inText) this.paragraph?.text.write(text, this.raise);
    this.out.hold(text.length);
  };

  close = (name: string): void => {
    if (this.equation) {
      if (!this.equation.close()) return;
      this.paragraph?.text.writeEquation(this.equation.whole());
      this.equation = undefined;
      return;
    }
    if (name === 't') this.inText = false;
    if (name === 'p') this.closeParagraph();
    if (name === 'tc' && this.cell) {
      this.rows.at(-1)?.push(cellText(this.cell.join('\n')));
      this.cell = undefined;
      this.out.hold(CELL_CHARS);
    }
    if (name === 'tbl') this.closeTable();
    if (name === 'pic') this.put(drawingMark('picture', this.description)); // now that its description was read
    if (name === 'sp') this.box = undefined;
  };

  private closeTable(): void {
    for (const line of tableLines(this.rows)) this.lines.push(line);
    this.rows = [];
  }

  /** The lines, with the rows of a table that reading stopped in the middle of when there was no room for more. */
  whole(): string[] {
    this.closeTable();
    return this.lines;
  }

  private closeParagraph(): void {
    const { paragraph } = this;
    this.paragraph = undefined;
    const text = paragraph?.text.whole().trim();
    if (!text || !this.shows(this.box)) return;
    if (this.box === 'title' || this.box === 'ctrTitle') this.put(`# ${text}`);
    else this.put(paragraph?.level ? `${'  '.repeat(paragraph.level)}- ${text}` : text);
  }

  private put(line: string): void {
    if (!line) return;
    (this.cell ?? this.lines).push(line);
    this.out.hold(line.length);
  }
}

/** The notes of a slide, without the small picture of the slide and the page number that are on the same page. */
function notesOf(pack: OfficePackage, slide: string, out: TextLines): string[] {
  const part = pack.relations(slide).find((r) => r.type === 'notesSlide')?.part;
  const reader = new SlideReader((box) => box === 'body', out);
  if (part !== undefined) pack.read(part, reader);
  return reader.whole();
}

/** The parts of the slides, in the order they are shown; undefined for one the file doesn't have. */
function slideParts(pack: OfficePackage, main: string): (string | undefined)[] {
  const parts = new Map(pack.relations(main).map((r) => [r.id, r.part]));
  const slides: (string | undefined)[] = [];
  pack.read(main, {
    open: (name, a) => {
      if (name === 'sldId') slides.push(parts.get(a.relation() ?? ''));
    },
  });
  return slides;
}

/** The slides of a presentation in their order: a line for each, then its text and its notes. */
export function readPowerPoint(pack: OfficePackage, main: string): DocumentText {
  const slides = slideParts(pack, main);
  const out = new TextLines();
  for (const [i, part] of slides.entries()) {
    if (out.isFull) break;
    // The number of the slide is in the line above it already.
    const reader = new SlideReader((box) => box !== 'sldNum', out);
    const isThere = part !== undefined && pack.read(part, reader);
    out.add(`── slide ${i + 1} of ${slides.length}${reader.isHidden ? ' (hidden)' : ''} ──`);
    if (!isThere) out.add('(This slide is missing from the file.)');
    const lines = reader.whole();
    if (isThere && !lines.length) out.add('(This slide has no text.)');
    for (const line of lines) out.add(line);
    out.release();
    const notes = isThere ? notesOf(pack, part, out) : [];
    if (notes.length) out.add('Notes:');
    for (const line of notes) out.add(line);
    out.release();
  }
  return { what: `a PowerPoint presentation with ${countOf(slides.length, 'slide')}`, lines: out.all() };
}
