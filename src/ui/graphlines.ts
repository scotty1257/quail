import type { GraphCard } from '../interaction/card';
import {
  type Allowance,
  allowanceFor,
  type Formula,
  niceTicks,
  type Point,
  type Span,
  sampleCurve,
  tickLabel,
  tickStep,
} from '../interaction/graphmath';
import { latexToUnicode } from '../util/latex';
import { displayText } from '../util/text';
import { brailleCell, DotGrid } from './braille';
import type { CardLine, CardSeg, CardTone } from './cardlines';
import { displayWidth } from './graphemes';
import { wrappedLines } from './questionbox';

/**
 * A graph card's picture in the terminal: a legend, then the curves in braille dots between two axes with their
 * numbers. cardlines.ts draws it, or sentences where there is no room for it.
 */

/** The widest a graph gets: past this it is too flat to read a slope from. */
const GRAPH_MAX = 80;
/** The fewest cells across in which a curve still has a shape. */
const PLOT_MIN = 16;
const [ROWS_MIN, ROWS_MAX] = [8, 16];
/** Cells across for each row: a cell is about twice as tall as it is wide, and a graph is wider than it is tall. */
const CELLS_A_ROW = 4;
/** Cells across, and rows down, for each number on an axis. */
const [CELLS_A_TICK, ROWS_A_TICK] = [10, 3];

const TONES: readonly CardTone[] = ['curve1', 'curve2', 'curve3', 'curve4'];
const MARK = '━━ ';

const seg = (text: string, tone: CardTone): CardSeg => ({ text, tone });
const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v));

/** A number on an axis and the cell it stands at. */
interface Tick {
  label: string;
  cell: number;
}

function ticksOf(span: Span, about: number, cellAt: (v: number) => number): Tick[] {
  const step = tickStep(span, about);
  return niceTicks(span, about).map((v) => ({ label: tickLabel(v, step), cell: cellAt(v) }));
}

/** The formulas beside their colours, as many on a line as fit. */
function legend(formulas: Formula[], width: number): CardLine[] {
  const lines: CardLine[] = [];
  let room = 0;
  formulas.forEach((formula, i) => {
    const text = displayText(latexToUnicode(formula.tex));
    const needs = displayWidth(MARK + text);
    if (lines.length && needs + 3 <= room) {
      lines[lines.length - 1].push(seg('   ', 'text'), seg(MARK, TONES[i]), seg(text, 'text'));
      room -= needs + 3;
      return;
    }
    wrappedLines(text, width - MARK.length).forEach((part, n) => {
      lines.push([n === 0 ? seg(MARK, TONES[i]) : seg(' '.repeat(MARK.length), 'text'), seg(part, 'text')]);
      room = width - displayWidth(MARK + part);
    });
  });
  return lines;
}

/** Further off than any dot, and near enough that a slope worked out from it is right. */
const FAR = 1e9;

/** The part of a line between two points, in dots, that lies from 0 to `bottom`; undefined when none of it does. */
function clipped(a: Point, b: Point, bottom: number): [Point, Point] | undefined {
  if (Math.max(a.y, b.y) < 0 || Math.min(a.y, b.y) > bottom) return undefined;
  const within = (p: Point): Point => {
    const y = clamp(p.y, 0, bottom);
    return y === p.y ? p : { x: a.x + ((b.x - a.x) * (y - a.y)) / (b.y - a.y), y };
  };
  return [within(a), within(b)];
}

/** One curve in dots. */
function plotted({ at }: Formula, { x, y }: GraphCard, width: number, rows: number, allowance: Allowance): DotGrid {
  const grid = new DotGrid(width, rows);
  const [right, bottom] = [width * 2 - 1, rows * 4 - 1];
  const dotAt = (p: Point): Point => ({
    x: ((p.x - x[0]) / (x[1] - x[0])) * right,
    y: clamp(((y[1] - p.y) / (y[1] - y[0])) * bottom, -FAR, FAR),
  });
  // Two points a dot, so that a bend between two dots still shows.
  for (const run of sampleCurve(at, x, right * 2 + 1, allowance)) {
    const dots = run.map(dotAt);
    dots.forEach((dot, i) => {
      const line = clipped(dots[Math.max(0, i - 1)], dot, bottom);
      if (line)
        grid.line(...(line.flatMap((p) => [Math.round(p.x), Math.round(p.y)]) as [number, number, number, number]));
    });
  }
  return grid;
}

/** Cells of one tone after one another as one piece. */
function joined(cells: CardSeg[]): CardLine {
  const line: CardLine = [];
  for (const cell of cells) {
    const last = line.at(-1);
    if (last?.tone === cell.tone) last.text += cell.text;
    else line.push({ ...cell });
  }
  return line;
}

/** The numbers under the plot, each in the middle under its tick, leaving out one that would touch the one before. */
function numbersUnder(ticks: Tick[], indent: number, width: number): CardLine {
  let text = '';
  for (const { label, cell } of ticks) {
    const from = clamp(indent + cell - Math.floor(label.length / 2), 0, width - label.length);
    if (from > text.length || text === '') text = text.padEnd(from) + label;
  }
  return [seg(text, 'muted')];
}

/** The graph in at most `width` columns, or undefined when that is too few to draw one in. */
export function graphDrawing(card: GraphCard, formulas: Formula[], width: number): CardLine[] | undefined {
  const { x, y } = card;
  const wide = Math.min(width, GRAPH_MAX);
  const rows = clamp(Math.round(wide / CELLS_A_ROW), ROWS_MIN, ROWS_MAX);
  const bottom = rows * 4 - 1;
  const rowAt = (v: number) => Math.round(((y[1] - v) / (y[1] - y[0])) * bottom) >> 2;
  const down = ticksOf(y, rows / ROWS_A_TICK, rowAt);
  const gutter = Math.max(...down.map((tick) => tick.label.length)) + 1;
  const plot = wide - gutter - 1;
  if (plot < PLOT_MIN) return undefined;

  const columnAt = (v: number) => Math.round(((v - x[0]) / (x[1] - x[0])) * (plot * 2 - 1)) >> 1;
  const across = ticksOf(x, Math.max(2, plot / CELLS_A_TICK), columnAt);
  const isInside = ([lo, hi]: Span) => lo < 0 && hi > 0;
  const zeroRow = isInside(y) ? rowAt(0) : undefined;
  const zeroColumn = isInside(x) ? columnAt(0) : undefined;
  const allowance = allowanceFor(formulas.length);
  const grids = formulas.map((formula) => plotted(formula, card, plot, rows, allowance));

  const cellAt = (row: number, column: number): CardSeg => {
    const on = grids.findIndex((grid) => grid.cells[row][column]);
    // Where curves share a cell its dots are all of theirs, and its colour the first one's.
    if (on >= 0) return seg(brailleCell(grids.reduce((bits, grid) => bits | grid.cells[row][column], 0)), TONES[on]);
    if (row === zeroRow) return seg(column === zeroColumn ? '┼' : '─', 'faint');
    return seg(column === zeroColumn ? '│' : ' ', 'faint');
  };
  const drawn = Array.from({ length: rows }, (_, row): CardLine => {
    const tick = down.find((t) => t.cell === row);
    const cells = Array.from({ length: plot }, (_, column) => cellAt(row, column));
    return [seg((tick?.label ?? '').padStart(gutter - 1), 'muted'), seg(tick ? ' ┤' : ' │', 'faint'), ...joined(cells)];
  });
  const marks = Array.from({ length: plot }, (_, i) => (across.some((tick) => tick.cell === i) ? '┬' : '─')).join('');
  return [
    ...legend(formulas, width),
    ...drawn,
    [seg(`${' '.repeat(gutter)}└${marks}`, 'faint')],
    numbersUnder(across, gutter + 1, wide),
  ];
}
