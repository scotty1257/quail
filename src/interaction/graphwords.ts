/**
 * What a graph shows, in sentences: for the model, which must not work out points itself, and for a screen reader in
 * place of the drawing. Front-end-neutral, because the page imports it.
 */

import { crossings, type Formula, GRAPH_MAX_FOUND, type Point, type Span, type Study, studyCurves } from './graphmath';

/** A number read off a graph, to about four digits of the range it lies in: 3.142 on -5 to 5, and 0 for 1e-17. */
export function readOff(v: number, [lo, hi]: Span): string {
  const places = Math.max(0, Math.min(100, 4 - Math.floor(Math.log10(hi - lo) + 1e-9)));
  return String(Number(v.toFixed(places)) + 0);
}

const spotText = (p: Point, x: Span, y: Span) => `(${readOff(p.x, x)}, ${readOff(p.y, y)})`;

/** "a", "a and b", "a, b and c"; a list as long as it can be may have left some out. */
function listed(items: string[]): string {
  if (items.length >= GRAPH_MAX_FOUND) return `${items.join(', ')} and maybe more`;
  return items.length > 1 ? `${items.slice(0, -1).join(', ')} and ${items[items.length - 1]}` : items.join('');
}

/** "a low near (0, 0)", "zeros near x = -1 and 1", "no peaks". */
function found(one: string, near: string, items: string[]): string {
  if (items.length === 0) return `no ${one}s`;
  return `${items.length === 1 ? `a ${one}` : `${one}s`} near ${near}${listed(items)}`;
}

/** "x from -5 to 5" */
export const rangeText = ([from, to]: readonly [number | string, number | string]): string => `x from ${from} to ${to}`;

function curveSentence({ text }: Formula, { zeros, peaks, lows }: Study, x: Span, y: Span): string {
  const spots = (points: Point[]) => points.map((p) => spotText(p, x, y));
  const does =
    zeros.length + peaks.length + lows.length === 0
      ? 'no zeros, peaks or lows'
      : [
          found(
            'zero',
            'x = ',
            zeros.map((zero) => readOff(zero, x)),
          ),
          found('peak', '', spots(peaks)),
          found('low', '', spots(lows)),
        ].join('; ');
  return `${text}, for ${rangeText(x)}: ${does}.`;
}

/** One sentence a curve, with its zeros, peaks and lows, then one for each two that cross. */
export function graphSentences(formulas: Formula[], x: Span, y: Span): string[] {
  const studies = studyCurves(
    formulas.map((f) => f.at),
    x,
  );
  const pairs = formulas.flatMap((a, i) => formulas.slice(i + 1).map((b) => [a, b]));
  const meetings = pairs.flatMap(([a, b]) => {
    const places = crossings(a.at, b.at, x).map((p) => spotText(p, x, y));
    return places.length ? [`${a.text} and ${b.text} cross near ${listed(places)}.`] : [];
  });
  return [...formulas.map((formula, i) => curveSentence(formula, studies[i], x, y)), ...meetings];
}
