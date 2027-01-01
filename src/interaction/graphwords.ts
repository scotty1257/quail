/**
 * What a graph shows, in sentences: for the model, which must not work out points itself, and for a screen reader in
 * place of the drawing. Front-end-neutral, because the page imports it.
 */

import {
  allowanceFor,
  crossings,
  type Formula,
  GRAPH_MAX_FOUND,
  type Point,
  type Pole,
  type Span,
  type Study,
  studyCurves,
} from './graphmath';

/** A number read off a graph, to about four digits of the range it lies in: 3.142 on -5 to 5, and 0 for 1e-17. */
export function readOff(v: number, [lo, hi]: Span): string {
  const places = Math.max(0, Math.min(100, 4 - Math.floor(Math.log10(hi - lo) + 1e-9)));
  return String(Number(v.toFixed(places)) + 0);
}

const spotText = (p: Point, x: Span, y: Span) => `(${readOff(p.x, x)}, ${readOff(p.y, y)})`;

/** "a", "a and b", "a, b and c". A list as long as it can be may have left some out. What reads the same is said once. */
function listed(items: string[]): string {
  const each = [...new Set(items)];
  if (items.length >= GRAPH_MAX_FOUND) return `${each.join(', ')} and maybe more`;
  return each.length > 1 ? `${each.slice(0, -1).join(', ')} and ${each[each.length - 1]}` : each.join('');
}

/** "a low near (0, 0)", "zeros near x = -1 and 1", "no peaks". */
function found(one: string, near: string, items: string[]): string {
  if (items.length === 0) return `no ${one}s`;
  return `${new Set(items).size === 1 ? `a ${one}` : `${one}s`} near ${near}${listed(items)}`;
}

/** "x from -5 to 5" */
export const rangeText = ([from, to]: readonly [number | string, number | string]): string => `x from ${from} to ${to}`;

const WAY = { 1: 'up', [-1]: 'down' } as const;
const waysText = ({ left, right }: Pole) =>
  left === right ? `${WAY[left]} on both sides` : `${WAY[left]} on the left and ${WAY[right]} on the right`;

/** "; runs off at x = 2, down on the left and up on the right", with the poles that go the same ways named together. */
function runsOffText(poles: Pole[], x: Span): string {
  if (poles.length === 0) return '';
  const groups = [...new Set(poles.map(waysText))].map((ways) => {
    const places = poles.filter((pole) => waysText(pole) === ways).map((pole) => readOff(pole.x, x));
    return `at x = ${listed(places)}, ${ways}`;
  });
  return `; runs off ${groups.join(', and ')}`;
}

function curveSentence({ text }: Formula, study: Study, x: Span, y: Span): string {
  const { zeros, peaks, lows, along = [], poles = [] } = study;
  const spots = (points: Point[]) => points.map((p) => spotText(p, x, y));
  const onZero = along.map(([from, to]) => `from x = ${readOff(from, x)} to ${readOff(to, x)}`);
  const zerosAt = zeros.map((zero) => readOff(zero, x));
  const does =
    zeros.length + peaks.length + lows.length + along.length === 0
      ? 'no zeros, peaks or lows'
      : [
          ...(along.length ? [`on 0 ${listed(onZero)}`] : []),
          ...(along.length && !zeros.length ? [] : [found('zero', 'x = ', zerosAt)]),
          found('peak', '', spots(peaks)),
          found('low', '', spots(lows)),
        ].join('; ');
  return `${text}, for ${rangeText(x)}: ${does}${runsOffText(poles, x)}.`;
}

/** The shares of an allowance that graphSentences() takes for so many formulas: one each, and two for each pair. */
export const sharesToSay = (formulas: number): number => formulas ** 2;

/** One sentence a curve, with its zeros, peaks and lows, then one for each two that cross. */
export function graphSentences(
  formulas: Formula[],
  x: Span,
  y: Span,
  allowance = allowanceFor(sharesToSay(formulas.length)),
): string[] {
  const studies = studyCurves(
    formulas.map((f) => f.at),
    x,
    allowance,
  );
  const pairs = formulas.flatMap((a, i) => formulas.slice(i + 1).map((b) => [a, b]));
  const meetings = pairs.flatMap(([a, b]) => {
    const places = crossings(a.at, b.at, x, allowance).map((p) => spotText(p, x, y));
    return places.length ? [`${a.text} and ${b.text} cross near ${listed(places)}.`] : [];
  });
  return [...formulas.map((formula, i) => curveSentence(formula, studies[i], x, y)), ...meetings];
}
