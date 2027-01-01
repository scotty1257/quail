import {
  allowanceFor,
  type Curve,
  GRAPH_MAX_X,
  GRAPH_MAX_Y,
  isSpan,
  niceTicks,
  type Point,
  type Span,
  sampleCurve,
  tickLabel,
  tickStep,
} from '../../src/interaction/graphmath';
import { rangeText, readOff } from '../../src/interaction/graphwords';
import { type Pinch, type Pixel, type Size, tenth } from './map';
import { type Moves, stepper } from './mapgesture';

/**
 * What the graph card (views/GraphCardView.tsx) draws, worked out from the formulas and the view alone so a test can
 * read it without a browser: the view after a move, each curve as an SVG path, the axes with their numbers, and the
 * values under the crosshair. The drawing fills its box from edge to edge, so a pixel of the one is a pixel of the other.
 */

/** What a graph shows: its x from left to right and its y from the bottom up. */
export interface GraphView {
  x: Span;
  y: Span;
}

const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v));

/** How tall a graph as wide as this is drawn. */
export const graphHeight = (width: number): number => clamp(Math.round(width * 0.52), 220, 360);

/** The x at a pixel from the left. */
export const xAt = (px: number, { x: [lo, hi] }: GraphView, { width }: Size): number => lo + (px / width) * (hi - lo);

/** How many pixels from the left an x stands, as a function of it. */
export const xOn =
  ({ x: [lo, hi] }: GraphView, { width }: Size) =>
  (x: number): number =>
    ((x - lo) / (hi - lo)) * width;

/** How many pixels from the top a y stands, as a function of it. */
export const yOn =
  ({ y: [lo, hi] }: GraphView, { height }: Size) =>
  (y: number): number =>
    ((hi - y) / (hi - lo)) * height;

// ── moving ──────────────────────────────────────────────────────────────────

/** The view, unless it is too far out, too wide or too narrow to draw: a card's own limits. */
const drawable = (view: GraphView): GraphView | undefined =>
  isSpan(view.x, GRAPH_MAX_X) && isSpan(view.y, GRAPH_MAX_Y) ? view : undefined;

function panned({ x, y }: GraphView, dx: number, dy: number, size: Size): GraphView {
  const [across, up] = [(dx / size.width) * (x[1] - x[0]), (dy / size.height) * (y[1] - y[0])];
  return { x: [x[0] - across, x[1] - across], y: [y[0] + up, y[1] + up] };
}

/** `span` shrunk to `part` of itself about the place `share` of the way along it. */
function scaled([lo, hi]: Span, part: number, share: number): Span {
  const held = lo + share * (hi - lo);
  return [held - (held - lo) * part, held + (hi - held) * part];
}

const zoomed = ({ x, y }: GraphView, levels: number, at: Pixel, size: Size): GraphView => ({
  x: scaled(x, 2 ** -levels, at.x / size.width),
  y: scaled(y, 2 ** -levels, 1 - at.y / size.height),
});

/** A span moved to lie within `most` of 0, and cut to that when it is wider. */
function keptWithin([lo, hi]: Span, most: number): Span {
  const width = Math.min(hi - lo, 2 * most);
  const from = clamp(lo, -most, most - width);
  return [from, Math.min(from + width, most)];
}

/** A zoom as far as the limits let it go; undefined for one out that would show no more x. */
function zoomedWithin(view: GraphView, levels: number, at: Pixel, size: Size): GraphView | undefined {
  const { x, y } = zoomed(view, levels, at, size);
  const kept: GraphView = { x: keptWithin(x, GRAPH_MAX_X), y: keptWithin(y, GRAPH_MAX_Y) };
  const isWider = kept.x[1] - kept.x[0] > view.x[1] - view.x[0];
  return levels >= 0 || isWider ? drawable(kept) : undefined;
}

/** How a graph moves, both axes alike. A move to a view that can't be drawn is none. */
export const GRAPH_MOVES: Moves<GraphView> = {
  pan: (view, dx, dy, size) => drawable(panned(view, dx, dy, size)),
  zoom: (view, levels, at, size) => zoomedWithin(view, levels, at, size),
  press: (view, levels, size) => zoomedWithin(view, levels, { x: size.width / 2, y: size.height / 2 }, size),
  pinch: (view, from: Pinch, to: Pinch, size) => {
    const levels = from.distance > 0 && to.distance > 0 ? Math.log2(to.distance / from.distance) : 0;
    const near = zoomed(view, levels, from.centre, size);
    return drawable(panned(near, to.centre.x - from.centre.x, to.centre.y - from.centre.y, size));
  },
};

/** The state of a graph after one input, given the drawing as it is now. */
export const graphStep = stepper(GRAPH_MOVES);

// ── curves ──────────────────────────────────────────────────────────────────

/** How far past the drawing's edge a line is drawn, so that its cut end is out of sight. */
const PAST_EDGE = 4;
/** Further off than any pixel, and near enough that a slope worked out from it is right. */
const FAR = 1e9;

/** The part of the line from `a` to `b` that lies between `top` and `bottom`; undefined when none of it does. */
function clipped(a: Point, b: Point, top: number, bottom: number): [Point, Point] | undefined {
  if (Math.max(a.y, b.y) < top || Math.min(a.y, b.y) > bottom) return undefined;
  const within = (p: Point): Point => {
    const y = clamp(p.y, top, bottom);
    return y === p.y ? p : { x: a.x + ((b.x - a.x) * (y - a.y)) / (b.y - a.y), y };
  };
  return [within(a), within(b)];
}

/** A curve as two SVG paths, either of them empty: its lines, and a point for each value that stands alone, as x! has. */
export interface CurveDrawing {
  line: string;
  dots: string;
}

/**
 * The curves with a point for each pixel across, parted where a curve is and wherever it leaves the drawing. They are
 * cut off here and not by a clipPath, since beside a pole a y can be 1e300, which no browser draws. They share one
 * allowance of points to work out, so that four wild ones don't hold up a drag.
 */
export function curveDrawings(curves: Curve[], view: GraphView, size: Size): CurveDrawing[] {
  const allowance = allowanceFor(curves.length);
  const [xPixel, yPixel] = [xOn(view, size), yOn(view, size)];
  const onDrawing = ({ x, y }: Point): Point => ({ x: xPixel(x), y: clamp(yPixel(y), -FAR, FAR) });
  return curves.map((at) => {
    const runs = sampleCurve(at, view.x, Math.round(size.width) + 1, allowance).map((run) => run.map(onDrawing));
    return {
      line: runs.map((run) => linePath(run, size.height)).join(''),
      dots: runs.map((run) => (run.length === 1 ? dotPath(run[0], size.height) : '')).join(''),
    };
  });
}

const written = ({ x, y }: Point) => `${tenth(x)} ${tenth(y)}`;

/** A line of no length, which the stroke's round ends make a dot (app.css). */
const dotPath = (point: Point, height: number) => (point.y >= 0 && point.y <= height ? `M${written(point)}h0` : '');

/** What of one unbroken run lies on the drawing. */
function linePath(run: Point[], height: number): string {
  let d = '';
  let pen: Point | undefined;
  for (let i = 1; i < run.length; i++) {
    const line = clipped(run[i - 1], run[i], -PAST_EDGE, height + PAST_EDGE);
    if (!line) continue;
    if (pen !== line[0]) d += `M${written(line[0])}`;
    d += `L${written(line[1])}`;
    pen = line[1];
  }
  return d;
}

// ── axes ────────────────────────────────────────────────────────────────────

/** An axis's number on the drawing: where its text is anchored, and the room it takes. */
export interface AxisLabel {
  axis: 'x' | 'y';
  text: string;
  x: number;
  y: number;
  anchor: 'start' | 'middle' | 'end';
  left: number;
  width: number;
}

export interface GraphAxes {
  /** Where the grid's lines stand: those across stand at a y, those down at an x. */
  grid: { x: number[]; y: number[] };
  /** Where x is 0 and where y is 0, while they are in view. */
  zero: { x?: number; y?: number };
  labels: AxisLabel[];
}

/** A digit of an axis's number at the charts' small text size (app.css), and the height of a line of them. */
const DIGIT = 6.6;
const LINE = 14;
/** The least room between a number and the drawing's edge, an axis, or the next number beside it. */
const [FROM_EDGE, FROM_AXIS, BETWEEN] = [4, 6, 16];
/** About how far apart the grid's lines are, across and down. */
const [APART_X, APART_Y] = [80, 56];

interface Tick {
  text: string;
  at: number;
}

const widthOf = (text: string) => text.length * DIGIT;

/** The round numbers of an axis `length` pixels long, about `apart` pixels from one to the next, more for long ones. */
function ticksOf(span: Span, length: number, apart: number, place: (v: number) => number, beside: boolean): Tick[] {
  for (let about = length / apart; ; about /= 2) {
    const step = tickStep(span, about);
    const ticks = niceTicks(span, about).map((v) => ({ text: tickLabel(v, step), at: place(v) }));
    const room = (step / (span[1] - span[0])) * length;
    const needs = beside ? Math.max(0, ...ticks.map((tick) => widthOf(tick.text))) + BETWEEN : LINE;
    if (room >= needs || about <= 1) return ticks;
  }
}

/** A place along an axis, while it is on the drawing. */
const inside = (at: number, length: number) => (at >= 0 && at <= length ? at : undefined);

const isClear = (a: AxisLabel, others: AxisLabel[]) =>
  others.every((b) => Math.abs(a.y - b.y) >= LINE || a.left + a.width + 2 <= b.left || b.left + b.width + 2 <= a.left);

/** The numbers along x, under its axis, over one with no room below, or at the nearer edge while it is out of sight. */
function labelsAcross(ticks: Tick[], zero: GraphAxes['zero'], axisY: number, size: Size): AxisLabel[] {
  const lowest = size.height - FROM_EDGE + 1;
  // A curve that only rises from 0 has its axis this near the edge, and its numbers would be in its way over the line.
  const isOver = zero.y !== undefined && axisY + LINE - 3 > lowest;
  const y = isOver ? axisY - FROM_AXIS : clamp(axisY + LINE, LINE, lowest);
  return ticks.map(({ text, at }) => {
    const width = widthOf(text);
    // With both axes in view their one 0 stands in the corner they make, clear of the line down through it.
    if (text === '0' && zero.x !== undefined && zero.y !== undefined) {
      const x = Math.max(width + FROM_EDGE, zero.x - FROM_AXIS);
      return { axis: 'x', text, x, y, anchor: 'end', left: x - width, width };
    }
    const x = clamp(at, width / 2 + FROM_EDGE, size.width - width / 2 - FROM_EDGE);
    return { axis: 'x', text, x, y, anchor: 'middle', left: x - width / 2, width };
  });
}

/** The numbers along y, left of its axis, or at the nearer edge while there is no room there. */
function labelsDown(ticks: Tick[], zero: GraphAxes['zero'], axisX: number, size: Size): AxisLabel[] {
  const hasBothAxes = zero.x !== undefined && zero.y !== undefined;
  return ticks.flatMap(({ text, at }): AxisLabel[] => {
    const y = at + LINE / 3;
    if ((text === '0' && hasBothAxes) || y < LINE || y > size.height - FROM_EDGE) return [];
    const width = widthOf(text);
    const end = Math.min(axisX, size.width) - FROM_AXIS;
    const base = { axis: 'y', text, y, width } as const;
    if (end - width < FROM_EDGE) return [{ ...base, x: FROM_EDGE, anchor: 'start', left: FROM_EDGE }];
    return [{ ...base, x: end, anchor: 'end', left: end - width }];
  });
}

/** The grid, the axes and their numbers, none of which touches another. */
export function graphAxes(view: GraphView, size: Size): GraphAxes {
  const [axisX, axisY] = [xOn(view, size)(0), yOn(view, size)(0)];
  const zero = { x: inside(axisX, size.width), y: inside(axisY, size.height) };
  const across = ticksOf(view.x, size.width, APART_X, xOn(view, size), true);
  const down = ticksOf(view.y, size.height, APART_Y, yOn(view, size), false);
  const labels: AxisLabel[] = [];
  for (const label of [...labelsAcross(across, zero, axisY, size), ...labelsDown(down, zero, axisX, size)])
    if (isClear(label, labels)) labels.push(label);
  return { grid: { x: across.map((tick) => tick.at), y: down.map((tick) => tick.at) }, zero, labels };
}

// ── reading values ──────────────────────────────────────────────────────────

/** The decimals it takes to tell two numbers `step` apart. */
const placesFor = (step: number) => clamp(Math.ceil(-Math.log10(step) - 1e-9), 0, 100);

/** A round number `of` steps, or the nearest one inside the view: its very edge can have sixteen digits. */
function roundWithin(of: number, step: number, [lo, hi]: Span): number {
  const places = placesFor(step);
  const slack = 1e-6;
  const inView = clamp(Math.round(of), Math.ceil(lo / step - slack), Math.floor(hi / step + slack));
  return Number((inView * step).toFixed(places)) + 0;
}

/** The x under a pixel, rounded as far as a pixel goes: what the crosshair reads there. */
export function readingAt(px: number, view: GraphView, size: Size): number {
  const step = 10 ** -placesFor((view.x[1] - view.x[0]) / size.width);
  return roundWithin(xAt(px, view, size) / step, step, view.x);
}

/** The next x to read to the left (-1) or right (1) of one: a tenth of the grid's step on, and first the middle. */
export function readingBeside(from: number | undefined, way: 1 | -1, view: GraphView, size: Size): number {
  const step = tickStep(view.x, size.width / APART_X) / 10;
  // A reading of a step's own, whatever the division's last digits, is not the next one.
  const slack = 1e-3;
  const steps = (from ?? (view.x[0] + view.x[1]) / 2) / step;
  const next =
    from === undefined ? Math.round(steps) : way > 0 ? Math.floor(steps + slack) + 1 : Math.ceil(steps - slack) - 1;
  return roundWithin(next, step, view.x);
}

/** A curve's value in a few digits, with as many more as it takes to tell two in view apart: "0.333333", "1.2e8". */
export function valueText(v: number, [lo, hi]: Span): string {
  if (!Number.isFinite(v)) return 'no value';
  // What is left of sin(pi) in doubles is 0 on any graph that shows more than that.
  if (Math.abs(v) < 1e-12 * (hi - lo)) return '0';
  const isInView = v >= lo && v <= hi;
  const digits = isInView ? clamp(Math.ceil(Math.log10(Math.abs(v) / (hi - lo))) + 4, 6, 15) : 6;
  const short = Number(v.toPrecision(digits));
  if (Math.abs(short) >= 1e-4 && Math.abs(short) < 1e7) return String(short);
  return short.toExponential().replace('+', '');
}

/** "x from -5 to 5, y from -2 to 2" */
export function viewWords({ x, y }: GraphView): string {
  const ends = (span: Span) => span.map((v) => readOff(v, span)) as [string, string];
  return `${rangeText(ends(x))}, y from ${ends(y).join(' to ')}`;
}
