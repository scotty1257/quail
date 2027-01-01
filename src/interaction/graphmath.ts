/**
 * The maths of a graph card: reading a formula in x, choosing its points, and finding what its curve does. Every
 * surface works out its own points from the formulas on the card, so a pan or a zoom never runs out of them. It
 * computes with doubles: a graph needs thousands of values, and a dot on a screen is no finer. Front-end-neutral,
 * because the page imports it: no Node built-ins, no zod.
 */

import { formulaTex } from './calctex';
import { type FormulaNode, ONLY_Y_OF_X, parseFormula } from './formula';

/** The most curves on one graph: each needs a colour of its own that is easy to tell apart. */
export const GRAPH_MAX_CURVES = 4;
/** The longest formula, in UTF-16 units. */
export const GRAPH_MAX_FORMULA = 200;
/** How far from 0 a graph's x may go. */
export const GRAPH_MAX_X = 1e6;
/** How far from 0 a graph's y may go: far enough for anything worth drawing, with room to multiply two of them. */
export const GRAPH_MAX_Y = 1e100;

/** The two ends of a range, the lower first. */
export type Span = [number, number];
export interface Point {
  x: number;
  y: number;
}
/** The y of a curve at an x: NaN where it has none. */
export type Curve = (x: number) => number;
/** Points to join into one unbroken line, from left to right. */
export type Run = Point[];

// ── reading a formula ───────────────────────────────────────────────────────

/** A formula that can be drawn. `text` is as it was written, without any `y =` in front of it. */
export interface Formula {
  text: string;
  tex: string;
  at: Curve;
}

const Y_EQUALS = /^(?:y|[a-z] ?\( ?x ?\)) ?= ?/i;
/** Signs people write for the ones the grammar has. */
const WRITTEN_AS: Record<string, string> = { '·': '*', '⋅': '*', '–': '-', π: ' pi ' };

/** Reads a formula in x, or throws a sentence that says why it can't be drawn. */
export function compileFormula(text: string): Formula {
  if (text.length > GRAPH_MAX_FORMULA)
    throw new Error(`This formula is too long. Keep it to ${GRAPH_MAX_FORMULA} characters.`);
  const formula = text.replace(/\s+/g, ' ').trim().replace(Y_EQUALS, '');
  if (!formula) throw new Error('There is no formula to graph. Write one, such as x^2.');
  if (/[=<>≤≥≠]/.test(formula)) throw new Error(ONLY_Y_OF_X);
  const tree = parseFormula(
    formula.replace(/[·⋅–π]/g, (sign) => WRITTEN_AS[sign]),
    { graph: true },
  );
  return { text: formula, tex: formulaTex(tree), at: curveOf(tree) };
}

const factorial = (n: number): number => {
  if (!Number.isInteger(n) || n < 0 || n > 170) return Number.NaN;
  let product = 1;
  for (let k = 2; k <= n; k++) product *= k;
  return product;
};

/** What each function comes to, as evaluate() in src/tools/calc.ts has it; test/graph-math.test.ts compares them. */
const FUNCTIONS: Record<string, (...values: number[]) => number> = {
  sqrt: Math.sqrt,
  cbrt: Math.cbrt,
  exp: Math.exp,
  ln: Math.log,
  log: (v, base) => (base === undefined ? Math.log10(v) : Math.log(v) / Math.log(base)),
  log10: Math.log10,
  log2: Math.log2,
  sin: Math.sin,
  cos: Math.cos,
  tan: Math.tan,
  asin: Math.asin,
  acos: Math.acos,
  atan: Math.atan,
  atan2: Math.atan2,
  hypot: Math.hypot,
  abs: Math.abs,
  round: (v, digits = 0) => Math.floor(v * 10 ** digits + 0.5) / 10 ** digits,
  floor: Math.floor,
  ceil: Math.ceil,
  trunc: Math.trunc,
  min: Math.min,
  max: Math.max,
  pow: (v, exponent) => v ** exponent,
};
const CONSTANTS: Record<string, number> = { pi: Math.PI, e: Math.E, tau: Math.PI * 2 };
const OPERATORS: Record<string, (a: number, b: number) => number> = {
  '+': (a, b) => a + b,
  '-': (a, b) => a - b,
  '*': (a, b) => a * b,
  juxtaposed: (a, b) => a * b,
  '/': (a, b) => a / b,
  '÷': (a, b) => a / b,
  '%': (a, b) => a % b,
};

/**
 * `work` on the values of the parts, with NaN for a result that is no number and wherever a part has none. Both have to
 * be seen to at every step: 1/(1/0) would be 0, and NaN^0 is 1.
 */
function worked(work: (...values: number[]) => number, ...parts: Curve[]): Curve {
  return (x) => {
    const values = parts.map((part) => part(x));
    const result = values.some(Number.isNaN) ? Number.NaN : work(...values);
    return Number.isFinite(result) ? result : Number.NaN;
  };
}

/** The tree as functions in one another, so that a point costs no walk over it. */
function curveOf(node: FormulaNode): Curve {
  switch (node.kind) {
    case 'x':
      return (x) => x;
    case 'number': {
      const value = Number(node.text.replaceAll(',', ''));
      return worked(() => value);
    }
    case 'constant': {
      const value = CONSTANTS[node.name];
      return () => value;
    }
    case 'group':
      return curveOf(node.inner);
    case 'signed':
      return node.sign === '-' ? worked((v) => -v, curveOf(node.of)) : curveOf(node.of);
    case 'factorial':
      return worked(factorial, curveOf(node.of));
    case 'power':
      return worked(FUNCTIONS.pow, curveOf(node.base), curveOf(node.exponent));
    case 'binary':
      return worked(OPERATORS[node.op], curveOf(node.left), curveOf(node.right));
    case 'call':
      return worked(FUNCTIONS[node.name], ...node.args.map(curveOf));
  }
}

// ── spans ───────────────────────────────────────────────────────────────────

/** How narrow a span may be beside the numbers in it: any narrower and doubles are too coarse to draw it. */
const NARROWEST = 1e-9;
/** And how narrow in itself, so that what is divided by it stays a number. */
const THINNEST = 1e-100;

/** Whether `v` is a range that can be drawn: two numbers in order, `most` from 0 at the furthest, and apart. */
export function isSpan(v: unknown, most: number): v is Span {
  if (!Array.isArray(v) || v.length !== 2 || !v.every(Number.isFinite)) return false;
  const [lo, hi] = v as Span;
  const size = Math.max(Math.abs(lo), Math.abs(hi));
  return size <= most && hi - lo >= Math.max(NARROWEST * size, THINNEST);
}

// ── choosing the points ─────────────────────────────────────────────────────

const pointAt = (at: Curve, x: number): Point => ({ x, y: at(x) });
const isDrawn = (p: Point) => !Number.isNaN(p.y);

/** More halvings than it takes to bring any step down to two doubles side by side, except beside 0. */
const MAX_HALVINGS = 80;
/** The point halfway, or undefined when there is no double between the two. */
function halfway(at: Curve, a: Point, b: Point): Point | undefined {
  const x = a.x + (b.x - a.x) / 2;
  return x === a.x || x === b.x ? undefined : pointAt(at, x);
}

/** The last point with a value on the way from `drawn`, which has one, to `gap`, which has none. */
function edgeOf(at: Curve, drawn: Point, gap: Point): Point {
  let [inside, outside] = [drawn, gap];
  for (let i = 0; i < MAX_HALVINGS; i++) {
    const middle = halfway(at, inside, outside);
    if (!middle) break;
    if (isDrawn(middle)) inside = middle;
    else outside = middle;
  }
  return inside;
}

/** A place where a curve is broken: the last point before it and the first one after it. */
interface Gap {
  left: Point;
  right: Point;
}

/** A change that has fallen to this part of the largest one seen on the way is one that goes on falling. */
const SETTLED = 0.3;
/** A change this small beside the values is only the noise of their last digits. */
const NOISE = 1e-9;
/**
 * The points looked at inside one step, and inside all the steps of a curve: finding a pole takes a few hundred, and a
 * curve that has not settled by then, such as sin(10^9*x), is too wild for its steps to be read.
 */
const MAX_LOOKS = 2000;
const MAX_LOOKS_IN_ALL = 60_000;

/**
 * The break between two points that both have a value, or undefined where the curve goes on. Halving the step halves
 * the change along a smooth curve, leaves a jump as it is and makes the climb to a pole larger. Both halves are looked
 * at, the larger change first, and each by the point in its middle: 1/x^2 is as high on one side of its pole as on the
 * other, so the ends of a half can't show that the pole is in it.
 */
function gapBetween(at: Curve, a: Point, b: Point, looksLeft: { all: number }): Gap | undefined {
  let looks = Math.min(MAX_LOOKS, looksLeft.all);
  looksLeft.all -= looks;
  const search = (from: Point, to: Point, seen: number, depth: number): Gap | undefined => {
    if (looks === 0) return undefined;
    looks--;
    const middle = depth < MAX_HALVINGS ? halfway(at, from, to) : undefined;
    if (!middle) return { left: from, right: to };
    if (!isDrawn(middle)) return { left: edgeOf(at, from, middle), right: edgeOf(at, to, middle) };
    const [before, after] = [Math.abs(middle.y - from.y), Math.abs(to.y - middle.y)];
    const change = Math.max(before, after);
    const scale = Math.max(Math.abs(from.y), Math.abs(to.y), Math.abs(middle.y));
    if (change <= SETTLED * seen || change <= NOISE * scale) return undefined;
    const halves: [Point, Point][] = [
      [from, middle],
      [middle, to],
    ];
    if (after > before) halves.reverse();
    for (const [start, end] of halves) {
      const gap = search(start, end, Math.max(seen, change), depth + 1);
      if (gap || looks === 0) return gap;
    }
    return undefined;
  };
  const gap = search(a, b, Math.abs(b.y - a.y), 0);
  looksLeft.all += looks;
  return gap;
}

/**
 * A curve as the lines to draw between `count` evenly spaced points, parted where it has no value (sqrt(x) below 0) or
 * jumps (tan(x), floor(x)). Each run reaches to the very edge of its break, so beside a pole its last y can be
 * enormous: clip the line to the plot before drawing it.
 */
export function sampleCurve(at: Curve, [from, to]: Span, count: number): Run[] {
  const steps = Math.max(1, Math.floor(count) - 1);
  const runs: Run[] = [];
  let run: Run = [];
  const add = (p: Point) => {
    if (isDrawn(p) && run.at(-1)?.x !== p.x) run.push(p);
  };
  const part = ({ left, right }: Gap) => {
    add(left);
    if (run.length) runs.push(run);
    run = [];
    add(right);
  };
  // Without the noise of its last digits: a point meant for 0.1 would have a value right beside the pole there.
  const places = clamp(13 - Math.ceil(Math.log10(to - from)), 0, 100);
  const xOf = (i: number) => Number((from + ((to - from) * i) / steps).toFixed(places));
  const looksLeft = { all: MAX_LOOKS_IN_ALL };
  let before = pointAt(at, from);
  add(before);
  for (let i = 1; i <= steps; i++) {
    const next = pointAt(at, i === steps ? to : xOf(i));
    if (isDrawn(before) && isDrawn(next)) {
      const gap = gapBetween(at, before, next, looksLeft);
      if (gap) part(gap);
    } else if (isDrawn(before)) part({ left: edgeOf(at, before, next), right: next });
    else if (isDrawn(next)) part({ left: before, right: edgeOf(at, next, before) });
    add(next);
    before = next;
  }
  if (run.length) runs.push(run);
  return runs.flatMap((whole) => partedAtPoles(at, whole));
}

/** How many times further than its points a curve has to reach at a peak for that to be a pole. */
const POLE_REACH = 4;

/**
 * A run parted at the poles that gapBetween() can't tell from a peak: a logarithm's climbs so slowly that it looks
 * settled. Followed to its top it goes far past the points beside it, which even the sharpest peak does not.
 */
function partedAtPoles(at: Curve, run: Run): Run[] {
  const poles = [...turnsIn(at, run, 1), ...turnsIn(at, run, -1)].filter(({ top, sampled, before, after }) => {
    const climb = Math.max(Math.abs(sampled.y - before.y), Math.abs(sampled.y - after.y));
    return Math.abs(top.y - sampled.y) > POLE_REACH * climb;
  });
  const parts: Run[] = [];
  let rest = run;
  for (const { top } of poles.sort((a, b) => a.top.x - b.top.x)) {
    const isBefore = (p: Point) => p.x < top.x;
    parts.push([...rest.filter(isBefore), top]);
    rest = [top, ...rest.filter((p) => !isBefore(p))];
  }
  return [...parts, rest];
}

// ── the height ──────────────────────────────────────────────────────────────

/** The room left above and below the curves, as a part of their height. */
const ROOM = 0.05;
/** The part of the curves at either end that may run off the graph when they have a pole. */
const TAIL = 0.05;
/** How much taller than its middle a graph has to be before a pole is cut short. */
const SPIKE = 4;
/** What is shown past the middle, as a part of its height. */
const PAST_MIDDLE = 0.25;
/** A change smaller than this beside the values is a flat curve with noise in its last digits. */
const FLAT = 1e-8;

const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v));

/** The y that the curves are below, and above, for all but a TAIL of their way, by how far along x each y holds. */
function middleOf(runs: Run[]): Span {
  const parts = runs.flatMap((run) =>
    run.map(({ y }, i) => ({ y, wide: (run[i + 1] ?? run[i]).x - (run[i - 1] ?? run[i]).x })),
  );
  parts.sort((a, b) => a.y - b.y);
  const whole = parts.reduce((sum, p) => sum + p.wide, 0);
  const reached = (share: number) => {
    let passed = 0;
    return parts.find((p) => (passed += p.wide) >= share * whole) ?? parts[parts.length - 1];
  };
  return [reached(TAIL).y, reached(1 - TAIL).y];
}

/**
 * The y range that shows the curves: every value with a little room, unless a few of them are so far out that the rest
 * would lie flat. Then the ends are cut to just past the middle 90%, but only an end that a curve runs off at, as 1/x
 * does at 0. A peak with a top, however narrow, is what the graph is of, and stays. It is always a span a card can
 * carry (isSpan with GRAPH_MAX_Y).
 */
export function fitY(runs: Run[]): Span {
  // Half of the most, so that the room around it stays within the most.
  const most = GRAPH_MAX_Y / 2;
  const within = runs.map((run) => run.map(({ x, y }) => ({ x, y: clamp(y, -most, most) })));
  let [lo, hi] = [Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY];
  for (const { y } of within.flat()) [lo, hi] = [Math.min(lo, y), Math.max(hi, y)];
  if (lo > hi) return [-1, 1];
  const [low, high] = middleOf(within);
  if (hi - lo > SPIKE * (high - low)) {
    const past = PAST_MIDDLE * (high - low);
    const runsOffAt = (y: number) => within.some((run) => run[0].y === y || run[run.length - 1].y === y);
    [lo, hi] = [runsOffAt(lo) ? Math.max(lo, low - past) : lo, runsOffAt(hi) ? Math.min(hi, high + past) : hi];
  }
  const size = Math.max(Math.abs(lo), Math.abs(hi));
  const isFlat = hi - lo <= Math.max(FLAT * size, 2 * THINNEST);
  const room = isFlat ? Math.max(1, size * 1e-6) : ROOM * (hi - lo);
  return [lo - room, hi + room];
}

// ── what a curve does ───────────────────────────────────────────────────────

/** The most zeros, peaks, lows or crossings that are worth saying. */
export const GRAPH_MAX_FOUND = 6;
/** How many points a curve is searched with. */
const STUDY_POINTS = 2001;
/** A value this small beside the ones around it is the curve touching 0. */
const TOUCHES = 1e-6;
/** The least a point stands out from its neighbours for it to be a peak and not noise. */
const STANDS_OUT = 1e-12;

/** What a curve does within a span, each list from left to right and at most GRAPH_MAX_FOUND long. */
export interface Study {
  zeros: number[];
  peaks: Point[];
  lows: Point[];
}

/** The x between two points on either side of 0 where the curve passes it. */
function zeroBetween(at: Curve, a: Point, b: Point): number {
  let [low, high] = [a, b];
  for (let i = 0; i < MAX_HALVINGS; i++) {
    const middle = halfway(at, low, high);
    if (!middle) break;
    if (middle.y === 0) return middle.x;
    if (middle.y < 0 === a.y < 0) low = middle;
    else high = middle;
  }
  return Math.abs(low.y) < Math.abs(high.y) ? low.x : high.x;
}

const GOLDEN = (Math.sqrt(5) - 1) / 2;

/** The highest point between two, or with `way` -1 the lowest, by golden section. */
function turnBetween(at: Curve, from: number, to: number, way: 1 | -1): Point {
  const higher = (p: Point, q: Point) => way * (p.y - q.y) > 0;
  let [a, b] = [from, to];
  let p = pointAt(at, b - GOLDEN * (b - a));
  let q = pointAt(at, a + GOLDEN * (b - a));
  for (let i = 0; i < MAX_HALVINGS; i++) {
    if (higher(p, q)) {
      b = q.x;
      q = p;
      p = pointAt(at, b - GOLDEN * (b - a));
    } else {
      a = p.x;
      p = q;
      q = pointAt(at, a + GOLDEN * (b - a));
    }
  }
  return higher(p, q) ? p : q;
}

/** A turn of a curve: its very top, the point of its run nearest to it, and the points on either side. */
interface Turn {
  top: Point;
  sampled: Point;
  before: Point;
  after: Point;
}

/** Every peak inside a run, or with `way` -1 every low. Neither the run's ends nor a flat stretch is one. */
function turnsIn(at: Curve, run: Run, way: 1 | -1): Turn[] {
  const climbs = (a: Point, b: Point) => way * (b.y - a.y) > STANDS_OUT * Math.max(Math.abs(a.y), Math.abs(b.y));
  const isLevel = (a: Point, b: Point) => !climbs(a, b) && !climbs(b, a);
  const turns: Turn[] = [];
  for (let i = 1; i < run.length - 1; i++) {
    // Two equal points can stand either side of a top, as at the middle of x^2.
    const last = isLevel(run[i], run[i + 1]) ? i + 1 : i;
    const [before, after] = [run[i - 1], run[last + 1]];
    if (!after || !climbs(before, run[i]) || !climbs(after, run[last])) continue;
    const found = turnBetween(at, before.x, after.x, way);
    // A point that was sampled is often the very top, which golden section only comes near.
    const top = way * (found.y - run[i].y) > 0 ? found : run[i];
    turns.push({ top, sampled: run[i], before, after });
  }
  return turns;
}

/**
 * The 0 at the edge of a break, as sqrt(x) has one at 0. A curve that only comes near 0 there, as x*ln(x) does, has
 * none: the edge is then a short number, which the function has no value at.
 */
function zeroAtEnd(at: Curve, end: Point, beside: Point | undefined): number[] {
  if (end.y === 0 || !beside || Math.abs(end.y) > TOUCHES * Math.abs(beside.y)) return [];
  const short = Math.abs(end.x) < Number.EPSILON ? 0 : Number(end.x.toPrecision(7));
  const isShort = Math.abs(short - end.x) <= 1e-12 * Math.max(1, Math.abs(end.x));
  return isShort && Number.isNaN(at(short)) ? [] : [end.x];
}

function zerosIn(at: Curve, run: Run, turns: Turn[]): number[] {
  const zeros = [...zeroAtEnd(at, run[0], run[1]), ...zeroAtEnd(at, run[run.length - 1], run[run.length - 2])];
  run.forEach((p, i) => {
    const next = run[i + 1];
    // A stretch along 0 has no one zero.
    if (p.y === 0 && run[i - 1]?.y !== 0 && next?.y !== 0) zeros.push(p.x);
    if (next && p.y * next.y < 0) zeros.push(zeroBetween(at, p, next));
  });
  for (const { top, before, after } of turns) {
    if (run.some((p) => p.x === top.x && p.y === 0) || before.y * after.y <= 0) continue;
    // Between two points on one side of 0, the curve touches 0, or passes it and comes back.
    if (top.y * before.y < 0) zeros.push(zeroBetween(at, before, top), zeroBetween(at, top, after));
    else if (Math.abs(top.y) <= TOUCHES * Math.max(Math.abs(before.y), Math.abs(after.y))) zeros.push(top.x);
  }
  return zeros;
}

/** The first few zeros, each once: one that fell on a point can be found on both sides of it. */
function firstZeros(xs: number[], [from, to]: Span): number[] {
  const sorted = xs.sort((a, b) => a - b);
  const apart = sorted.filter((x, i) => i === 0 || x - sorted[i - 1] > (to - from) * 1e-9);
  // + 0 for the -0 a search can end on.
  return apart.slice(0, GRAPH_MAX_FOUND).map((x) => x + 0);
}

function studyCurve(at: Curve, x: Span): Study {
  const study: Study = { zeros: [], peaks: [], lows: [] };
  for (const run of sampleCurve(at, x, STUDY_POINTS)) {
    const [peaks, lows] = [turnsIn(at, run, 1), turnsIn(at, run, -1)];
    study.zeros.push(...zerosIn(at, run, [...peaks, ...lows]));
    study.peaks.push(...peaks.map((turn) => turn.top));
    study.lows.push(...lows.map((turn) => turn.top));
  }
  return {
    zeros: firstZeros(study.zeros, x),
    peaks: study.peaks.slice(0, GRAPH_MAX_FOUND),
    lows: study.lows.slice(0, GRAPH_MAX_FOUND),
  };
}

/** What each curve does within a span, as near as doubles have it. The ends of the span are no peaks. */
export const studyCurves = (curves: Curve[], x: Span): Study[] => curves.map((at) => studyCurve(at, x));

/** Where two curves meet within a span, at most GRAPH_MAX_FOUND places. Curves that lie on each other meet at none. */
export function crossings(a: Curve, b: Curve, x: Span): Point[] {
  const apart: Curve = (at) => {
    const [ya, yb] = [a(at), b(at)];
    // Two ways to write one curve differ by the noise in their last digits.
    return Math.abs(ya - yb) <= STANDS_OUT * Math.max(Math.abs(ya), Math.abs(yb)) ? 0 : ya - yb;
  };
  return studyCurve(apart, x).zeros.map((at) => pointAt(a, at));
}

// ── ticks ───────────────────────────────────────────────────────────────────

/** A tick step as its two parts: 1, 2 or 5, and the power of ten it is of. */
function stepParts([lo, hi]: Span, about: number): { lead: number; power: number } {
  const rough = (hi - lo) / Math.max(1, about);
  const power = Math.floor(Math.log10(rough));
  const lead = rough / 10 ** power;
  if (lead >= 7.5) return { lead: 1, power: power + 1 };
  return { lead: lead < 1.5 ? 1 : lead < 3.5 ? 2 : 5, power };
}

/** `n` steps. A small step is divided by, since 3 * 0.1 is not 0.3. */
const steps = (n: number, { lead, power }: { lead: number; power: number }) =>
  power < 0 ? (n * lead) / 10 ** -power : n * lead * 10 ** power;

/** How far apart niceTicks() puts its ticks, which tickLabel() needs to write one. */
export const tickStep = (span: Span, about: number): number => steps(1, stepParts(span, about));

/** Round numbers inside a span, about `about` of them, at steps of 1, 2 or 5 times a power of ten. */
export function niceTicks(span: Span, about: number): number[] {
  const step = stepParts(span, about);
  const size = steps(1, step);
  // A tick on the very end of the span counts, whatever the division's last digit.
  const [first, last] = [Math.ceil(span[0] / size - 1e-6), Math.floor(span[1] / size + 1e-6)];
  return Array.from({ length: Math.max(0, last - first + 1) }, (_, i) => steps(first + i, step) + 0);
}

/** A tick's number, with the decimals its step needs to tell it from the next: "0.5", "-20", "2e6". */
export function tickLabel(value: number, step: number): string {
  if (value === 0) return '0';
  const power = Math.floor(Math.log10(step) + 1e-9);
  const size = Math.floor(Math.log10(Math.abs(value)) + 1e-9);
  if (power < 5 && (power > -6 || size >= -3)) return value.toFixed(Math.max(0, -power));
  const [digits, exponent] = value.toExponential(clamp(size - power, 0, 20)).split('e');
  return `${digits.includes('.') ? digits.replace(/\.?0+$/, '') : digits}e${exponent.replace('+', '')}`;
}
