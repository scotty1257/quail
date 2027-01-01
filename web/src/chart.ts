/**
 * The geometry of the finance cards' charts: paths, scales, label places and where the crosshair goes, as pure functions
 * of numbers. The components in views/ draw what these return.
 */

/** The values at the bottom and the top of a drawing. */
export interface Extent {
  lo: number;
  hi: number;
}

const isValue = (v: number | null): v is number => v !== null;

/** How far down a height of `h` a value sits; the middle when the scale has no height of its own. */
export const yOn = (scale: Extent, h: number) => (v: number) =>
  scale.hi === scale.lo ? h / 2 : ((scale.hi - v) / (scale.hi - scale.lo)) * h;

/** How far along a width of `w` the point at `i` of `count` sits. */
export const xOf = (i: number, w: number, count: number) => (count > 1 ? (i / (count - 1)) * w : 0);

const round = (n: number) => Math.round(n * 10) / 10;

/**
 * An SVG path through `values`, evenly spaced over a box `w` by `h`, on `scale` or else on the values' own. Equal
 * values and a single one are a flat line through the middle, and none is no path. A null is a place with no value,
 * which the line passes over.
 */
export function linePath(values: readonly (number | null)[], w: number, h: number, scale?: Extent): string {
  const known = values.filter(isValue);
  if (known.length === 0) return '';
  const y = yOn(scale ?? { lo: Math.min(...known), hi: Math.max(...known) }, h);
  if (values.length === 1) return `M0 ${round(y(known[0]))}L${round(w)} ${round(y(known[0]))}`;
  const points = values.flatMap((v, i) => (isValue(v) ? [`${round(xOf(i, w, values.length))} ${round(y(v))}`] : []));
  return `M${points.join('L')}`;
}

/** Which of `count` evenly spaced points is nearest to `x` on a width of `w`; 0 when there is nothing to choose from. */
export function nearestIndex(x: number, w: number, count: number): number {
  if (count < 2 || w <= 0) return 0;
  return Math.min(count - 1, Math.max(0, Math.round((x / w) * (count - 1))));
}

/** Which of `places` (shares of the width, lowest first) is nearest to `share`; 0 when there are none. */
export function nearestPlace(share: number, places: readonly number[]): number {
  let best = 0;
  for (let i = 1; i < places.length; i++) if (Math.abs(places[i] - share) < Math.abs(places[best] - share)) best = i;
  return best;
}

/** How many points an arrow key moves with Shift held. */
const BIG_STEP = 10;

/** The point a key moves the crosshair to from `from`, or undefined for a key that is not the chart's. */
export function keyedIndex(key: string, big: boolean, from: number, count: number): number | undefined {
  const step = big ? BIG_STEP : 1;
  const to = {
    ArrowLeft: from - step,
    ArrowDown: from - step,
    ArrowRight: from + step,
    ArrowUp: from + step,
    Home: 0,
    End: count - 1,
  }[key];
  return to === undefined ? undefined : Math.min(count - 1, Math.max(0, to));
}

/** The digits after the point it takes to write a step of a scale: 0 for 5, 1 for 0.5, 2 for 0.25. */
function digitsOf(step: number): number {
  for (let d = 0; d < 8; d++) if (Math.abs(step * 10 ** d - Math.round(step * 10 ** d)) < 1e-6) return d;
  return 8;
}

/** The round step at or over `raw`, which is above zero: 1, 2, 2.5 or 5 times a power of ten. */
export function roundStep(raw: number): number {
  const magnitude = 10 ** Math.floor(Math.log10(raw));
  return [1, 2, 2.5, 5, 10].map((k) => k * magnitude).find((s) => s >= raw * (1 - 1e-9)) ?? 10 * magnitude;
}

/** Round values to rule across a chart from `lo` to `hi`, about `n` of them, and the digits their steps need. */
export function scaleTicks(lo: number, hi: number, n: number): { values: number[]; digits: number } {
  const raw = (hi - lo) / n;
  if (!(raw > 0) || !Number.isFinite(raw)) return { values: [], digits: 0 };
  const step = roundStep(raw);
  const digits = digitsOf(step);
  const first = Math.ceil(lo / step - 1e-9);
  const last = Math.floor(hi / step + 1e-9);
  // Rounded to the step's digits, so 0.1 + 0.2 is 0.3; adding 0 turns -0 into 0.
  const values = Array.from({ length: Math.max(0, last - first + 1) }, (_, i) => {
    return Number(((first + i) * step).toFixed(digits)) + 0;
  });
  return { values, digits };
}

/** Where an axis's words change, thinned evenly to at most `n`: the points that get a date under them. */
export function axisIndexes(words: readonly string[], n: number): number[] {
  const changes = words.flatMap((word, i) => (i > 0 && word !== words[i - 1] ? [i] : []));
  const step = Math.ceil(changes.length / n);
  return changes.filter((_, i) => i % step === Math.floor(step / 2));
}

/**
 * Where a label `width` wide fits beside a line ruled across a chart at `ruledY`: the place, over or under the rule,
 * that leaves the most room to the price line through `points`. In a fixed place it would sit on the price.
 */
export function labelSpot(
  points: readonly { x: number; y: number }[],
  ruledY: number,
  width: number,
  to: number,
): { x: number; y: number } {
  const [ABOVE, BELOW, CAP, STEP, CLEAR] = [-6, 15, 10, 12, 6];
  let best = { x: CLEAR, y: ruledY + ABOVE, room: Number.NEGATIVE_INFINITY };
  for (let x = CLEAR; x + width <= to; x += STEP) {
    const near = points.filter((p) => p.x >= x - CLEAR && p.x <= x + width + CLEAR);
    for (const offset of [ABOVE, BELOW]) {
      const y = ruledY + offset;
      const [top, bottom] = [y - CAP, y + 3];
      const gap = (at: number) => (at < top ? top - at : at > bottom ? at - bottom : -1);
      const room = Math.min(...near.map((p) => gap(p.y)));
      // A little more room is not worth moving the label for.
      if (room > best.room + 4) best = { x, y, room };
    }
  }
  return { x: best.x, y: best.y };
}

/** Labels' places down a chart `h` tall, `gap` apart at least and in the order given (top first), each near its own. */
export function spreadLabels(ys: readonly number[], h: number, gap: number): number[] {
  const out = [...ys];
  for (let i = 1; i < out.length; i++) out[i] = Math.max(out[i], out[i - 1] + gap);
  for (let i = out.length - 1; i >= 0; i--) out[i] = Math.min(out[i], h - (out.length - 1 - i) * gap);
  return out;
}

/** The value at `i`, or the last before it; undefined before the first. */
export const readAt = (values: readonly (number | null)[], i: number): number | undefined =>
  values.slice(0, i + 1).findLast(isValue);

/** How each of up to four lines on one chart is dashed, in order: solid, dashed, dotted, and dash and dot. */
export const LINE_DASHES: readonly string[] = ['none', '7 4', '2 3', '9 3 2 3'];
