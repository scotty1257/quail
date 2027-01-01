import { z } from 'zod';
import { QUAIL_SAID } from '../autonomy/label';
import { buildGraphCard } from '../interaction/card';
import {
  type Allowance,
  allowanceFor,
  compileFormula,
  type Formula,
  fitY,
  GRAPH_MAX_CURVES,
  GRAPH_MAX_X,
  isSpan,
  type Span,
  sampleCurve,
} from '../interaction/graphmath';
import { graphSentences, rangeText, sharesToSay } from '../interaction/graphwords';
import { defineTool, traitsFor } from './registry';

/** The x a graph has unless the call says otherwise. */
const USUAL_X: Span = [-10, 10];
/** How many points the height of a graph is chosen from. */
const FIT_POINTS = 1001;

/** The formulas as they were sent: with ";" between them, or a line each. */
function readFormulas(sent: string): Formula[] {
  const parts = sent
    .split(/[;\n]/)
    .map((part) => part.trim())
    .filter(Boolean);
  if (parts.length > GRAPH_MAX_CURVES)
    throw new Error(
      `A graph has room for ${GRAPH_MAX_CURVES} formulas, and these are ${parts.length}. Leave some out, or call graph again for the rest.`,
    );
  // compileFormula says what is wrong with no formula at all.
  if (parts.length < 2) return [compileFormula(parts[0] ?? '')];
  return parts.map((part) => {
    try {
      return compileFormula(part);
    } catch (e) {
      const named = part.length > 60 ? `${part.slice(0, 60)}…` : part;
      throw new Error(`In "${named}": ${(e as Error).message}`);
    }
  });
}

/**
 * The range of x a call asks for. One end alone keeps the usual other one where that leaves a range, and 0 for both is
 * a model that filled in what it doesn't use.
 */
function readRange(from: number | undefined, to: number | undefined): Span {
  if (from === to && !from) return USUAL_X;
  const wide = USUAL_X[1] - USUAL_X[0];
  const [low, high] = USUAL_X;
  const start = from ?? (to !== undefined && to <= low ? to - wide : low);
  const end = to ?? (start >= high ? start + wide : high);
  const x: Span = [Math.min(start, end), Math.max(start, end)];
  if (Math.max(-x[0], x[1]) > GRAPH_MAX_X)
    throw new Error(`from and to can be from -${GRAPH_MAX_X} to ${GRAPH_MAX_X}. Set them within that.`);
  if (!isSpan(x, GRAPH_MAX_X)) throw new Error('from and to are too close together. Set them further apart.');
  return x;
}

/** The height that shows the curves, or an error that names one with nothing to show. */
function heightOf(formulas: Formula[], x: Span, allowance: Allowance): Span {
  const curves = formulas.map(({ text, at }) => {
    const runs = sampleCurve(at, x, FIT_POINTS, allowance);
    if (runs.length === 0)
      throw new Error(
        `${text} has no value for ${rangeText(x)}, so there is nothing to draw. Graph another range with from and to, or another formula.`,
      );
    return runs;
  });
  return fitY(curves.flat());
}

export const graphTool = defineTool({
  name: 'graph',
  description:
    'Draw a graph of functions of x for the user, as a picture in the answer. ' +
    'Write formulas as for calculate, with x as the variable: "x^2/4", "sin(x)", "2x + 1". ' +
    `Up to ${GRAPH_MAX_CURVES} formulas separated by ";" share one graph. ` +
    'A circle is two halves: radius 2 is "sqrt(4-x^2); -sqrt(4-x^2)". ' +
    'The result says where the zeros, peaks, lows and crossings are.',
  schema: z.object({
    formulas: z.string().describe('e.g. "sin(x); x^2/4"'),
    from: z.number().optional().describe(`where x starts (default ${USUAL_X[0]})`),
    to: z.number().optional().describe(`where x ends (default ${USUAL_X[1]})`),
  }),
  risk: 'safe',
  traits: traitsFor({ publicResult: () => true, readsOnly: () => true }),
  brings: () => QUAIL_SAID,
  label: (a) => a.formulas,
  async run({ formulas: sent, from, to }) {
    try {
      const formulas = readFormulas(sent);
      const x = readRange(from, to);
      const allowance = allowanceFor(formulas.length + sharesToSay(formulas.length));
      const y = heightOf(formulas, x, allowance);
      const shown =
        'The graph is already on the user’s screen. Don’t call graph for it again. Answer now, in a sentence or two, without naming colours.';
      return {
        output: [...graphSentences(formulas, x, y, allowance), shown].join('\n'),
        summary: rangeText(x),
        card: buildGraphCard({ formulas: formulas.map((f) => f.text), x, y }),
      };
    } catch (e) {
      const { message } = e as Error;
      return { output: message, isError: true, summary: message };
    }
  },
});
