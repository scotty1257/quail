/**
 * The maths of a graph card: reading a formula in x, choosing its points, and finding what its curve does. Every
 * surface works out its own points from the formulas on the card, so a pan or a zoom never runs out of them. It
 * computes with doubles: a graph needs thousands of values, and a dot on a screen is no finer. Front-end-neutral,
 * because the page imports it: no Node built-ins, no zod.
 */

import { formulaTex } from './calctex';
import { type FormulaNode, onlyYOfX, parseFormula } from './formula';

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
  if (/[=<>≤≥≠]/.test(formula)) throw new Error(onlyYOfX(formula));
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

/** `value`, or NaN for an infinity, which has no place on a graph. */
const orNone = (value: number) => (Number.isFinite(value) ? value : Number.NaN);

/**
 * `work` on the values of the parts, with NaN for a result that is no number and wherever a part has none. Both have to
 * be seen to at every step: 1/(1/0) would be 0, and NaN^0 is 1. One and two parts, as nearly every step has, go without
 * a list: a long formula is worked out a hundred thousand times for one graph.
 */
function worked(work: (...values: number[]) => number, ...parts: Curve[]): Curve {
  const [one, two] = parts;
  if (parts.length === 1)
    return (x) => {
      const value = one(x);
      return Number.isNaN(value) ? value : orNone(work(value));
    };
  if (parts.length === 2)
    return (x) => {
      const [a, b] = [one(x), two(x)];
      return Number.isNaN(a) || Number.isNaN(b) ? Number.NaN : orNone(work(a, b));
    };
  return (x) => {
    const values = parts.map((part) => part(x));
    return values.some(Number.isNaN) ? Number.NaN : orNone(work(...values));
  };
}

/** The tree as functions in one another, so that a point costs no walk over it. */
function curveOf(node: FormulaNode): Curve {
  switch (node.kind) {
    case 'x':
      return (x) => x;
    case 'number': {
      const value = orNone(Number(node.text.replaceAll(',', '')));
      return () => value;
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

// ── how long to look ────────────────────────────────────────────────────────

/** How many more points a curve may be looked at, past the evenly spaced ones. */
interface Looks {
  left: number;
}
/** The looks that the curves of one graph share, and how many shares are still to be taken. */
export interface Allowance extends Looks {
  shares: number;
}

/**
 * The looks at a curve, and at all the curves of one graph. Finding a pole takes a few hundred. A curve that has not
 * settled by then, such as sin(10^9*x), is too wild to be read, and with no end to it four of them held quail up for 4
 * seconds.
 */
const LOOKS_A_CURVE = 60_000;
const LOOKS_A_GRAPH = 100_000;

/** An allowance for so many curves to be sampled or studied. A crossing is two: it works out both its curves. */
export const allowanceFor = (shares: number): Allowance => ({
  left: Math.min(LOOKS_A_CURVE * shares, LOOKS_A_GRAPH),
  shares,
});

/** `work` with an even part of what is left, for one curve or for `curves` worked out together. It gives back the rest. */
function withShare<T>(allowance: Allowance, curves: number, work: (looks: Looks) => T): T {
  const given = Math.floor(allowance.left / Math.max(curves, allowance.shares));
  const looks = { left: given };
  const result = work(looks);
  allowance.left -= (given - looks.left) * curves;
  allowance.shares -= curves;
  return result;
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
/** A value this small is on its way to being too small for a double: a 0 beside it is no real one, and no jump. */
const UNDERFLOWS = 1e-150;
/** The most looks inside one step. */
const MAX_LOOKS = 2000;

/**
 * The break between two points that both have a value, or undefined where the curve goes on. Halving the step halves
 * the change along a smooth curve, leaves a jump as it is and makes the climb to a pole larger. Both halves are looked
 * at, the larger change first, and each by the point in its middle: 1/x^2 is as high on one side of its pole as on the
 * other, so the ends of a half can't show that the pole is in it.
 */
function gapBetween(at: Curve, a: Point, b: Point, allowed: Looks): Gap | undefined {
  let looks = Math.min(MAX_LOOKS, allowed.left);
  allowed.left -= looks;
  const search = (from: Point, to: Point, seen: number, depth: number): Gap | undefined => {
    if (looks === 0) return undefined;
    looks--;
    const middle = depth < MAX_HALVINGS ? halfway(at, from, to) : undefined;
    if (!middle) return { left: from, right: to };
    if (!isDrawn(middle)) return { left: edgeOf(at, from, middle), right: edgeOf(at, to, middle) };
    const [before, after] = [Math.abs(middle.y - from.y), Math.abs(to.y - middle.y)];
    const change = Math.max(before, after);
    const scale = Math.max(Math.abs(from.y), Math.abs(to.y), Math.abs(middle.y));
    if (change <= SETTLED * seen || change <= Math.max(NOISE * scale, UNDERFLOWS)) return undefined;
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
  allowed.left += looks;
  return gap;
}

/**
 * A curve as the lines to draw between `count` evenly spaced points, parted where it has no value (sqrt(x) below 0) or
 * jumps (tan(x), floor(x)). Each run reaches to the very edge of its break, so beside a pole its last y can be
 * enormous: clip the line to the plot before drawing it. A peak too narrow for the points has its top put in.
 */
export function sampleCurve(at: Curve, x: Span, count: number, allowance = allowanceFor(1)): Run[] {
  return withShare(allowance, 1, (looks) => runsOf(at, x, count, looks));
}

function runsOf(at: Curve, [from, to]: Span, count: number, looks: Looks): Run[] {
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
  let before = pointAt(at, from);
  add(before);
  for (let i = 1; i <= steps; i++) {
    const next = pointAt(at, i === steps ? to : xOf(i));
    if (isDrawn(before) && isDrawn(next)) {
      const gap = gapBetween(at, before, next, looks);
      if (gap) part(gap);
    } else if (isDrawn(before)) part({ left: edgeOf(at, before, next), right: next });
    else if (isDrawn(next)) part({ left: before, right: edgeOf(at, next, before) });
    add(next);
    before = next;
  }
  if (run.length) runs.push(run);
  if (runs.every((whole) => whole.length === 1)) return atWholeNumbers(at, [from, to], steps) ?? runs;
  return runs.flatMap((whole) => withTops(at, whole, looks));
}

/** A curve with a value at the whole numbers alone, as x! and (-2)^x have, or undefined where that shows nothing. */
function atWholeNumbers(at: Curve, [from, to]: Span, most: number): Run[] | undefined {
  const first = Math.ceil(from);
  const count = Math.floor(to) - first + 1;
  if (count < 1 || count > most) return undefined;
  const points = Array.from({ length: count }, (_, i) => pointAt(at, first + i + 0)).filter(isDrawn);
  return points.length ? points.map((p) => [p]) : undefined;
}

/** How near to the top of a turn its height is compared, beside the x there: a little more than doubles are apart. */
const NEAREST = 1e-13;
/** The part of its first climb that a curve still makes right beside a pole. A logarithm makes all of it. */
const STILL_CLIMBS = 0.5;

/**
 * Whether a turn is a pole that gapBetween() can't tell from a peak: a logarithm's climbs so slowly that it looks
 * settled. Going a thousand times nearer to a pole climbs as much beside its top as it does a step away, where even the
 * sharpest peak has gone flat.
 */
function isPole(at: Curve, { before, after }: Turn, top: Point): boolean {
  const step = Math.min(top.x - before.x, after.x - top.x);
  const nearest = NEAREST * Math.max(Math.abs(top.x), step);
  const closer = Math.min(1000, step / (10 * nearest));
  if (!(closer > 10)) return false;
  const climb = (near: number, far: number) =>
    Math.max(...[-1, 1].map((side) => Math.abs(at(top.x + side * near) - at(top.x + side * far))));
  const last = climb(nearest, nearest * closer);
  return last > NOISE * Math.abs(top.y) && last > STILL_CLIMBS * climb(step / closer, step);
}

/** How much further than its points a curve has to reach at a peak, beside the climb to them, for the peak to be cut. */
const CUT_OFF = 0.5;

/** A run parted at the poles in it, and with the top of each peak that its points cut off. */
function withTops(at: Curve, run: Run, looks: Looks): Run[] {
  const turns = [...turnsIn(run, 1), ...turnsIn(run, -1)].sort((a, b) => a.sampled.x - b.sampled.x);
  const parts: Run[] = [];
  let rest = run;
  for (const turn of turns) {
    if (looks.left <= 0) break;
    const { sampled, before, after } = turn;
    const top = topOf(at, turn, looks);
    const pole = isPole(at, turn, top);
    const climb = Math.max(Math.abs(sampled.y - before.y), Math.abs(sampled.y - after.y));
    if (!pole && Math.abs(top.y - sampled.y) <= CUT_OFF * climb) continue;
    const upTo = [...rest.filter((p) => p.x < top.x), top];
    const onwards = rest.filter((p) => p.x > top.x);
    if (pole) parts.push(upTo);
    rest = pole ? [top, ...onwards] : [...upTo, ...onwards];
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
  // A curve of single points, such as x!, has no middle: every one of them is what the graph is of.
  const isPoints = within.every((run) => run.length === 1);
  if (!isPoints && hi - lo > SPIKE * (high - low)) {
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

/** An x beside which a curve runs off without end, and which way on each side: 1 is up and -1 is down. */
export interface Pole {
  x: number;
  left: 1 | -1;
  right: 1 | -1;
}

/** What a curve does within a span, each list from left to right and at most GRAPH_MAX_FOUND long. */
export interface Study {
  zeros: number[];
  peaks: Point[];
  lows: Point[];
  /** The stretches where the curve lies on 0, as max(x, 0) does. They are left out when there are none. */
  along?: Span[];
  /** Where the curve runs off on both sides, as 1/x does at 0. They are left out when there are none. */
  poles?: Pole[];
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

/** A turn of a curve: the point of its run nearest to it and those on either side. `way` is 1 at a peak, -1 at a low. */
interface Turn {
  way: 1 | -1;
  sampled: Point;
  before: Point;
  after: Point;
}

/** The very top of a turn, or the bottom of a low, by golden section. */
function topOf(at: Curve, { way, sampled, before, after }: Turn, looks: Looks = { left: MAX_HALVINGS }): Point {
  const higher = (p: Point, q: Point) => way * (p.y - q.y) > 0;
  const size = Math.max(Math.abs(before.y), Math.abs(after.y));
  let [a, b] = [before, after];
  let p = pointAt(at, b.x - GOLDEN * (b.x - a.x));
  let q = pointAt(at, a.x + GOLDEN * (b.x - a.x));
  for (let i = 0; i < MAX_HALVINGS && looks.left > 0; i++) {
    const isAsNearAsCanBe = !(a.x < p.x && p.x < q.x && q.x < b.x);
    const isLevel = Math.max(a.y, p.y, q.y, b.y) - Math.min(a.y, p.y, q.y, b.y) <= Number.EPSILON * size;
    if (isAsNearAsCanBe || isLevel) break;
    looks.left--;
    if (higher(p, q)) {
      [b, q] = [q, p];
      p = pointAt(at, b.x - GOLDEN * (b.x - a.x));
    } else {
      [a, p] = [p, q];
      q = pointAt(at, a.x + GOLDEN * (b.x - a.x));
    }
  }
  const found = higher(p, q) ? p : q;
  // A point that was sampled is often the very top, which golden section only comes near.
  return higher(found, sampled) ? found : sampled;
}

/** Every peak inside a run, or with `way` -1 every low. Neither the run's ends nor a flat stretch is one. */
function turnsIn(run: Run, way: 1 | -1): Turn[] {
  const climbs = (a: Point, b: Point) => way * (b.y - a.y) > STANDS_OUT * Math.max(Math.abs(a.y), Math.abs(b.y));
  const isLevel = (a: Point, b: Point) => !climbs(a, b) && !climbs(b, a);
  const turns: Turn[] = [];
  for (let i = 1; i < run.length - 1; i++) {
    // Two equal points can stand either side of a top, as at the middle of x^2.
    const last = isLevel(run[i], run[i + 1]) ? i + 1 : i;
    const [before, after] = [run[i - 1], run[last + 1]];
    if (after && climbs(before, run[i]) && climbs(after, run[last]))
      turns.push({ way, sampled: run[i], before, after });
  }
  return turns;
}

/** The short number that an end of a run is at, but for the last digits of a search. */
function shortOf(x: number): number | undefined {
  const short = Math.abs(x) < Number.EPSILON ? 0 : Number(x.toPrecision(7));
  return Math.abs(short - x) <= 1e-12 * Math.max(1, Math.abs(x)) ? short : undefined;
}

/**
 * The 0 at the edge of a break, as sqrt(x) has one at 0. A curve that only comes near 0 there, as x*ln(x) does, has
 * none: the edge is then a short number, which the function has no value at.
 */
function zeroAtEnd(at: Curve, end: Point, beside: Point | undefined): number[] {
  if (end.y === 0 || !beside || Math.abs(end.y) > TOUCHES * Math.abs(beside.y)) return [];
  const short = shortOf(end.x);
  return short !== undefined && Number.isNaN(at(short)) ? [] : [end.x];
}

/** Where a curve is 0: at places, or along a stretch. */
interface Rest {
  zeros: number[];
  along?: Span;
}

/** The last x at which a curve is still 0, on the way from a point where it is to one where it is not. */
function edgeOfRest(at: Curve, resting: Point, moving: Point): number {
  let [inside, outside] = [resting, moving];
  for (let i = 0; i < MAX_HALVINGS; i++) {
    const middle = halfway(at, inside, outside);
    if (!middle) break;
    if (middle.y === 0) inside = middle;
    else outside = middle;
  }
  return inside.x;
}

/** An end of a run that is a 0 this close to other values is a real one, as the 0 of sqrt(x) is. */
const SHARP = 1e-7;

/**
 * What the points `first` to `last` of a run are, which are all 0: a stretch when it is wider than `step`, the way from
 * one point to the next, and one zero when not. x^2+2x+1 is 0 in every double around -1, by its last digits.
 */
function restBetween(at: Curve, run: Run, first: number, last: number, step: number): Rest {
  const [before, after] = [run[first - 1], run[last + 1]] as (Point | undefined)[];
  const [from, to] = [run[first].x, run[last].x];
  const along: Span = [
    before ? edgeOfRest(at, run[first], before) : from,
    after ? edgeOfRest(at, run[last], after) : to,
  ];
  const wide = along[1] - along[0];
  if (wide > step) {
    // exp(-x^2) is never 0, though far out it reads so.
    const beside = [before && at(along[0] - step * 1e-6), after && at(along[1] + step * 1e-6)];
    return beside.some((y) => y && Math.abs(y) < UNDERFLOWS) ? { zeros: [] } : { zeros: [], along };
  }
  if (wide <= SHARP * step || (!before && !after)) return { zeros: [from] };
  if (before && after) return { zeros: [(along[0] + along[1]) / 2] };
  // Beside a break, as exp(1/x) has at 0, it may only be too small a number.
  const end = shortOf(before ? to : from);
  return { zeros: end !== undefined && at(end) === 0 ? [end] : [] };
}

/** The zeros a curve has where it turns towards 0 between two points on one side of it: it touches it, or passes twice. */
function zerosAtTurn(at: Curve, turn: Turn, looks: Looks): number[] {
  const { way, sampled, before, after } = turn;
  const top = topOf(at, turn, looks);
  // restBetween() has seen to a point that is 0 itself.
  if (top === sampled && top.y === 0) return [];
  if (way * top.y > 0) return [zeroBetween(at, before, top), zeroBetween(at, top, after)];
  return Math.abs(top.y) <= TOUCHES * Math.max(Math.abs(before.y), Math.abs(after.y)) ? [top.x] : [];
}

/** Every place in a run where the curve may be 0, by the x from which on it is, with the search that says. */
function placesToLook(
  at: Curve,
  run: Run,
  turns: Turn[],
  step: number,
  looks: Looks,
): { from: number; look: () => Rest }[] {
  const places: { from: number; look: () => Rest }[] = [];
  const add = (p: Point, zeros: () => number[]) => places.push({ from: p.x, look: () => ({ zeros: zeros() }) });
  const end = run[run.length - 1];
  add(run[0], () => zeroAtEnd(at, run[0], run[1]));
  add(end, () => zeroAtEnd(at, end, run[run.length - 2]));
  run.forEach((p, i) => {
    const next = run[i + 1];
    if (p.y === 0 && run[i - 1]?.y !== 0) {
      let last = i;
      while (run[last + 1]?.y === 0) last++;
      places.push({ from: p.x, look: () => restBetween(at, run, i, last, step) });
    }
    if (next && Math.sign(p.y) * Math.sign(next.y) < 0) add(p, () => [zeroBetween(at, p, next)]);
  });
  for (const turn of turns) if (turn.way * turn.sampled.y <= 0) add(turn.before, () => zerosAtTurn(at, turn, looks));
  return places.sort((a, b) => a.from - b.from);
}

/** The first few zeros, each once: one that fell on a point can be found on both sides of it. */
function firstZeros(xs: number[], [from, to]: Span): number[] {
  const sorted = [...xs].sort((a, b) => a - b);
  const apart = sorted.filter((x, i) => i === 0 || x - sorted[i - 1] > (to - from) * 1e-9);
  // + 0 for the -0 a search can end on.
  return apart.slice(0, GRAPH_MAX_FOUND).map((x) => x + 0);
}

/** How many times its usual height a curve reaches beside a pole, where sampleCurve() goes as near as doubles can. */
const RUNS_OFF = 1e6;

/** The first few breaks where the curve runs off on both sides. A step's ends are as high as the rest of the curve. */
function polesOf(runs: Run[], step: number): Pole[] {
  const heights = runs.flatMap((run) => run.map((p) => Math.abs(p.y))).sort((a, b) => a - b);
  const usual = heights[heights.length >> 1] ?? 0;
  const runsOff = (p: Point) => Math.abs(p.y) > RUNS_OFF * usual && Math.abs(p.y) > 1;
  const wayOf = (p: Point) => (p.y > 0 ? 1 : -1);
  return runs
    .slice(1)
    .map((run, i) => [runs[i][runs[i].length - 1], run[0]])
    .filter(([left, right]) => right.x - left.x < step && runsOff(left) && runsOff(right))
    .slice(0, GRAPH_MAX_FOUND)
    .map(([left, right]) => ({ x: (left.x + right.x) / 2, left: wayOf(left), right: wayOf(right) }));
}

/** What a curve does. Only what is said of it is worked out to its last digit: a wild curve turns a thousand times. */
function studyCurve(at: Curve, x: Span, looks: Looks): Study {
  const runs = runsOf(at, x, STUDY_POINTS, looks);
  const turns = runs.map((run) => ({ run, peaks: turnsIn(run, 1), lows: turnsIn(run, -1) }));
  const tops = (found: Turn[]) => found.slice(0, GRAPH_MAX_FOUND).map((turn) => topOf(at, turn));
  let zeros: number[] = [];
  const along: Span[] = [];
  const step = (x[1] - x[0]) / (STUDY_POINTS - 1);
  const places = turns.flatMap(({ run, peaks, lows }) => placesToLook(at, run, [...peaks, ...lows], step, looks));
  for (const { look } of places) {
    const rest = look();
    if (rest.zeros.length) zeros = firstZeros([...zeros, ...rest.zeros], x);
    if (rest.along) along.push(rest.along);
    if (zeros.length + along.length >= GRAPH_MAX_FOUND) break;
  }
  const poles = polesOf(runs, step);
  return {
    zeros,
    peaks: tops(turns.flatMap(({ peaks }) => peaks)),
    lows: tops(turns.flatMap(({ lows }) => lows)),
    ...(along.length && { along }),
    ...(poles.length && { poles }),
  };
}

/** What each curve does within a span, as near as doubles have it. The ends of the span are no peaks. */
export const studyCurves = (curves: Curve[], x: Span, allowance = allowanceFor(curves.length)): Study[] =>
  curves.map((at) => withShare(allowance, 1, (looks) => studyCurve(at, x, looks)));

/** How far apart two ways to write one curve can lie by their last digits, beside the height of the curve. */
const SAME = 1e-11;
/** The same for two values by themselves, where curves lie on each other for a part of the way, as abs(x) and x do. */
const SAME_VALUE = 1e-14;

/**
 * Whether two curves are one, such as (x+1)^2 and x^2+2x+1, whose last digits cross all the time. A difference counts
 * beside the height the curves mostly have: near a zero it is large beside the value, and a pole would hide any.
 */
function isOneCurve(a: Curve, b: Curve, [from, to]: Span): boolean {
  const pairs = Array.from({ length: STUDY_POINTS }, (_, i) => {
    const x = from + ((to - from) * i) / (STUDY_POINTS - 1);
    return [a(x), b(x)];
  }).filter(([ya, yb]) => !Number.isNaN(ya) && !Number.isNaN(yb));
  const heights = pairs.map(([ya, yb]) => Math.max(Math.abs(ya), Math.abs(yb)));
  const usual = [...heights].sort((p, q) => p - q)[heights.length >> 1];
  return pairs.length > 0 && pairs.every(([ya, yb], i) => Math.abs(ya - yb) <= SAME * (heights[i] + usual));
}

/** Where two curves meet within a span, at most GRAPH_MAX_FOUND places. Curves that lie on each other meet at none. */
export function crossings(a: Curve, b: Curve, x: Span, allowance = allowanceFor(2)): Point[] {
  const apart: Curve = (at) => {
    const [ya, yb] = [a(at), b(at)];
    return Math.abs(ya - yb) <= SAME_VALUE * Math.max(Math.abs(ya), Math.abs(yb)) ? 0 : ya - yb;
  };
  return withShare(allowance, 2, (looks) => {
    if (isOneCurve(a, b, x)) return [];
    return studyCurve(apart, x, looks).zeros.map((at) => pointAt(a, at));
  });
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
