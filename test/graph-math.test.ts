import katex from 'katex';
import { describe, expect, it } from 'vitest';
import {
  type Curve,
  compileFormula,
  crossings,
  fitY,
  GRAPH_MAX_FORMULA,
  GRAPH_MAX_X,
  GRAPH_MAX_Y,
  isSpan,
  niceTicks,
  type Run,
  type Span,
  sampleCurve,
  studyCurves,
  tickLabel,
  tickStep,
} from '../src/interaction/graphmath';
import { CALC_CONSTANTS, CALC_FUNCTIONS, evaluate } from '../src/tools/calc';
import { toNumber } from '../src/util/fraction';
import { latexToUnicode } from '../src/util/latex';

const at = (formula: string): Curve => compileFormula(formula).at;
const refusal = (formula: string): string => {
  try {
    compileFormula(formula);
  } catch (e) {
    return (e as Error).message;
  }
  return 'no refusal';
};
const TEN: Span = [-10, 10];
/** What the calculator makes of an expression, or NaN where it has no result. */
const calculated = (expression: string) => {
  try {
    const value = toNumber(evaluate(expression));
    // The calculator has exact results past what a double holds.
    return Number.isFinite(value) ? value : Number.NaN;
  } catch {
    return Number.NaN;
  }
};
const expectSame = (got: number, want: number, of: string) => {
  if (Number.isNaN(want)) expect(got, of).toBeNaN();
  else
    expect(Math.abs(got - want), `${of}: ${got}, not ${want}`).toBeLessThanOrEqual(1e-9 * Math.max(1, Math.abs(want)));
};

describe('reading a formula', () => {
  it.each([
    ['y = 2x', '2x', 3, 6],
    ['f(x) = (x+1)(x-1)', '(x+1)(x-1)', 3, 8],
    ['G(X)=X^2', 'X^2', 3, 9],
    ['3sin(x)', '3sin(x)', 2, 3 * Math.sin(2)],
    ['2pi x', '2pi x', 2, 4 * Math.PI],
    ['2πx', '2πx', 2, 4 * Math.PI],
    ['X^2', 'X^2', -3, 9],
    ['x²', 'x²', -3, 9],
    ['-x³', '-x³', 2, -8],
    ['−x', '−x', 2, -2],
    ['-x^2', '-x^2', 3, -9],
    ['2^x^2', '2^x^2', 3, 512],
    ['2x^2', '2x^2', 3, 18],
    ['e^2x', 'e^2x', 3, Math.E ** 2 * 3],
    ['1/2x', '1/2x', 4, 2],
    ['xsin(x)', 'xsin(x)', 2, 2 * Math.sin(2)],
    ['xe^x', 'xe^x', 2, 2 * Math.E ** 2],
    ['x(x+1)', 'x(x+1)', 2, 6],
    ['sin(x)cos(x)', 'sin(x)cos(x)', 2, Math.sin(2) * Math.cos(2)],
    ['2·x × 3 ÷ 4', '2·x × 3 ÷ 4', 2, 3],
    ['1,200x', '1,200x', 2, 2400],
    ['2e3x', '2e3x', 2, 4000],
    ['  x \n +\t1 ', 'x + 1', 2, 3],
    ['7', '7', 2, 7],
  ])('reads %j', (formula, text, x, y) => {
    const read = compileFormula(formula);
    expect(read.text).toBe(text);
    expect(read.at(x)).toBeCloseTo(y, 9);
  });

  it.each([
    ['2x', '2x', '2x'],
    ['2pi x', '2\\pi x', '2πx'],
    ['x^2/4', '\\frac{x^{2}}{4}', 'x²/4'],
    ['(x+1)(x-1)', '\\left(x + 1\\right)\\left(x - 1\\right)', '(x + 1)(x - 1)'],
    ['3sin(x)', '3\\sin\\left(x\\right)', '3 sin(x)'],
    ['-x²', '-x^{2}', '-x²'],
    ['xe^x', 'xe^{x}', 'xeˣ'],
  ])('typesets %s', (formula, tex, line) => {
    expect(compileFormula(formula).tex).toBe(tex);
    expect(() => katex.renderToString(tex, { throwOnError: true, strict: 'error' })).not.toThrow();
    expect(latexToUnicode(tex)).toBe(line);
  });

  it.each([
    ['x^2+t', 'A graph is drawn against x, and this formula uses "t". Write it with x.'],
    ['a*x^2', 'A graph is drawn against x, and this formula uses "a". Write it with x.'],
    ...['x^2+y^2=1', 'y² = 4 - x²', 'x^2 + y ** 2'].map((f) => [
      f,
      'Only formulas of the form y = f(x) can be graphed. Write a circle as two halves, such as sqrt(1-x^2); -sqrt(1-x^2).',
    ]),
    ['x = y', 'Only formulas of the form y = f(x) can be graphed.'],
    ['x = 3', 'Only formulas of the form y = f(x) can be graphed.'],
    ['y > x', 'Only formulas of the form y = f(x) can be graphed.'],
    ['', 'There is no formula to graph. Write one, such as x^2.'],
    ['y =', 'There is no formula to graph. Write one, such as x^2.'],
    ['x^2 +', 'This formula stops too early. Write all of it, such as x^2 + 1.'],
    ['sin(x', 'A parenthesis is not closed in this formula. Add the missing ")".'],
    ['sin x', 'Write sin with parentheses, as in sin(x).'],
    ['sin^2(x)', 'Put the power after the parentheses, as in sin(x)^2.'],
    ['cos ³ (2x)', 'Put the power after the parentheses, as in cos(x)^3.'],
    ['x2', 'Write x^2 or 2x in place of x2.'],
    ['4X3 + 1', 'Write x^3 or 3x in place of X3.'],
    ['cosx', 'Write cos with parentheses, as in cos(x).'],
    ['pow(x)', 'pow takes 2 values, as in pow(x, 2).'],
    ['|x|', 'Write abs(x) in place of |x|.'],
    ['sin(x), x^2', 'Put ";" between formulas, not ",".'],
    ['x $ 2', 'This formula can’t be read from "$ 2" on. Use numbers, x, + - * / ^, parentheses and functions.'],
    ['x²²', 'This formula can’t be read from "²" on. Use numbers, x, + - * / ^, parentheses and functions.'],
    ['x 2', 'This formula can’t be read from "2" on. Use numbers, x, + - * / ^, parentheses and functions.'],
  ])('refuses %j in a sentence', (formula, sentence) => {
    expect(refusal(formula)).toBe(sentence);
  });

  it('names the functions there are when it has none of that name', () => {
    expect(refusal('foo(x)')).toMatch(/^There is no function foo here\. Use one of sqrt, .*\bpow\b.*\.$/);
    for (const name of ['constructor', '__proto__', 'hasOwnProperty'])
      expect(refusal(`${name}(x)`)).toMatch(/^There is/);
  });

  it.each([
    ['10,000 nested parentheses', '('.repeat(10_000)],
    ['a formula of a megabyte', '1+'.repeat(500_000)],
    ['a megabyte of spaces', ' '.repeat(1_000_000)],
  ])('refuses %s at once', (_name, formula) => {
    const from = performance.now();
    expect(refusal(formula)).toBe(`This formula is too long. Keep it to ${GRAPH_MAX_FORMULA} characters.`);
    expect(performance.now() - from).toBeLessThan(100);
  });

  it('refuses nesting that no one would write, in parentheses, signs or powers', () => {
    const sentence = 'This formula is nested too deeply. Write it in a simpler way.';
    expect(refusal(`${'('.repeat(99)}x${')'.repeat(99)}`)).toBe(sentence);
    expect(refusal(`${'-'.repeat(199)}x`)).toBe(sentence);
    expect(refusal(Array(100).fill('x').join('^'))).toBe(sentence);
    expect(at(`${'('.repeat(20)}x${')'.repeat(20)}`)(3)).toBe(3);
  });
});

describe('the value of a formula', () => {
  const VALUES = ['-2.5', '-1', '0', '0.3', '1', '2', '3.7', '200'];

  it.each(CALC_FUNCTIONS)('is what the calculator has for %s', (name) => {
    let read = 0;
    for (const count of [0, 1, 2, 3])
      for (const a of VALUES)
        for (const b of count > 1 ? VALUES : ['']) {
          const given = (first: string) => `${name}(${[first, b, '2'].slice(0, count).join(', ')})`;
          const graph = (() => {
            try {
              return at(given('x'));
            } catch {
              return undefined;
            }
          })();
          if (graph) read++;
          expectSame(graph?.(Number(a)) ?? Number.NaN, calculated(given(a)), given(a));
        }
    expect(read).toBeGreaterThan(0);
  });

  it.each(CALC_CONSTANTS)('is what the calculator has for %s', (name) => {
    expectSame(at(name)(1), calculated(name), name);
  });

  it.each([
    'x + 2 * 3 - 4 / 8',
    '-x^2 + 2^-x',
    '2^x^0.5',
    'x % 3',
    '-x % 3 * 2',
    'x! + 3!',
    '(x + 1)! / 2',
    '1 / x',
    '1 / (1 / x)',
    '(1 / x)^0',
    '0^x',
    'x^(1/3)',
    'sqrt(x)! - abs(-x)',
    'round(x / 7, 2)',
    'max(x, 2, 1)',
    'hypot(x, 1 / x)',
    'ln(x) + log(x) + log(8, x)',
    'exp(x^3)',
    'x ** 2 ÷ 4 × 3',
  ])('follows its precedence and its gaps in %s', (expression) => {
    for (const x of VALUES) {
      const sum = expression.replace(/\bx\b/g, `(${x})`);
      expectSame(at(expression)(Number(x)), calculated(sum), sum);
    }
  });
});

const ends = (run: Run) => [run[0], run[run.length - 1]];

describe('sampling a curve', () => {
  it('is one run from end to end where nothing breaks', () => {
    const [run, ...more] = sampleCurve(at('sin(x)'), TEN, 101);
    expect(more).toEqual([]);
    expect(run).toHaveLength(101);
    expect(ends(run).map((p) => p.x)).toEqual(TEN);
  });

  it('starts where the function does', () => {
    const [run, ...more] = sampleCurve(at('sqrt(x)'), [-7, 10], 100);
    expect(more).toEqual([]);
    expect(run[0].x).toBeCloseTo(0, 12);
    expect(run[0].y).toBeCloseTo(0, 6);
    const [inside] = sampleCurve(at('sqrt(4-x^2)'), TEN, 77);
    expect(ends(inside).map((p) => p.x)).toEqual([expect.closeTo(-2, 12), expect.closeTo(2, 12)]);
  });

  it.each([
    ['1/x', 2],
    ['1/x^2', 2],
    ['1/(x-0.27)^2', 2],
    ['ln(abs(x-0.1))', 2],
    ['ln(abs(sin(x)))', 8],
    ['abs(x)/x', 2],
    ['tan(x)', 7],
    ['floor(x/4)', 6],
    ['1/(x^2-4)', 3],
  ])('breaks %s into its %i runs, however the points fall', (formula, runs) => {
    for (const count of [60, 101, 119, 200, 1001])
      expect(sampleCurve(at(formula), TEN, count), `${count} points`).toHaveLength(runs);
  });

  it('parts a pole that a point only just misses', () => {
    expect(sampleCurve(at('ln(abs(x))'), [-3.3, 6.6], 100)).toHaveLength(2);
    expect(sampleCurve(at('ln(abs(x))'), [-0.1, 0.2], 1000)).toHaveLength(2);
  });

  it.each([
    'cbrt(x)',
    'sqrt(abs(x-0.1))',
    'abs(x-0.1)',
    'x^9',
    'atan(1000x)',
    'sin(x)^2+cos(x)^2',
    'sin(40x)',
    'exp(-10x^2)',
    'x^2+10^6',
  ])('keeps %s whole', (formula) => {
    for (const count of [60, 101, 1000]) expect(sampleCurve(at(formula), TEN, count)).toHaveLength(1);
  });

  it.each<[string, Span, number, number]>([
    ['1/(1+(x-3.3)^2)', [-10_000, 10_000], 3.3, 1],
    ['-1/(1+(x-3.3)^2)', [-10_000, 10_000], 3.3, -1],
    ['1/(1+1e6x^2)', [-7.3, 11.1], 0, 1],
    ['1/(1e-9+x^2)', [-7.3, 11.1], 0, 1e9],
  ])('keeps the top of the narrow peak of %s on %j', (formula, x, place, height) => {
    for (const count of [1001, 2001]) {
      const runs = sampleCurve(at(formula), x, count);
      expect(runs).toHaveLength(1);
      const top = runs[0].reduce((a, b) => (Math.abs(b.y) > Math.abs(a.y) ? b : a));
      expect(top.x).toBeCloseTo(place, 5);
      expect(top.y / height).toBeCloseTo(1, 6);
      const [lo, hi] = fitY(runs);
      expect(height > 0 ? hi : -lo).toBeGreaterThan(Math.abs(height));
    }
    const { peaks, lows } = studyCurves([at(formula)], x)[0];
    expect([...peaks, ...lows]).toEqual([{ x: expect.closeTo(place, 5), y: expect.closeTo(height, 1) }]);
  });

  it('parts a pole wherever it lies between two points', () => {
    for (const formula of ['1/(x-P)', '1/(x-P)^2', '1/(x-P)^4', 'ln(abs(x-P))'])
      for (let i = 0; i < 200; i++) {
        const pole = -9.9 + 19.8 * ((i * 0.6180339887498949) % 1);
        expect(sampleCurve(at(formula.replace('P', `(${pole})`)), TEN, 317), `${formula}, ${pole}`).toHaveLength(2);
      }
  });

  it('has the whole numbers of a curve with a value at them alone, however the points fall', () => {
    const points = (formula: string, x: Span, count: number) => sampleCurve(at(formula), x, count).flat();
    const factorials = [1, 1, 2, 6, 24, 120].map((y, x) => ({ x, y }));
    for (const count of [60, 223, 1001]) expect(points('x!', [0, 5], count)).toEqual(factorials);
    expect(points('(-2)^x', [0.5, 3.5], 100)).toEqual([1, 2, 3].map((x) => ({ x, y: (-2) ** x })));
  });

  it('has no run where there is no value, and is quick with a function that never settles', () => {
    expect(sampleCurve(at('sqrt(-1-x^2)'), TEN, 100)).toEqual([]);
    expect(sampleCurve(at('ln(-x^2)'), TEN, 101)).toEqual([]);
    const from = performance.now();
    sampleCurve(at('sin(10^9*x)'), TEN, 1000);
    studyCurves([at('sin(10^9*x)')], TEN);
    expect(performance.now() - from).toBeLessThan(1000);
  });
});

describe('the height of a graph', () => {
  const heightOf = (...formulas: string[]) => fitY(formulas.flatMap((f) => sampleCurve(at(f), TEN, 1001)));

  it('takes in every value, with a little room', () => {
    expect(heightOf('x')).toEqual([-11, 11]);
    expect(heightOf('sin(x)', 'x^2/4')).toEqual([expect.closeTo(-2.3, 2), expect.closeTo(26.3, 2)]);
  });

  it.each(['1/x', '1/x^2', 'tan(x)', 'ln(abs(x))', '1/x; sin(x)'])(
    'is not flattened by the poles of %s',
    (formulas) => {
      const [lo, hi] = heightOf(...formulas.split(';'));
      expect(hi - lo).toBeLessThan(40);
      expect(hi - lo).toBeGreaterThan(1);
    },
  );

  it('keeps a peak that is narrow but has a top', () => {
    const [lo, hi] = heightOf('exp(-20x^2)');
    expect(lo).toBeCloseTo(-0.05, 2);
    expect(hi).toBeCloseTo(1.05, 2);
  });

  it('shows every point of a curve that is only points', () => {
    const [lo, hi] = fitY(sampleCurve(at('x!'), [0, 5], 1001));
    expect(lo).toBeLessThan(1);
    expect(hi).toBeGreaterThan(120);
    expect(hi).toBeLessThan(130);
    const both = fitY(sampleCurve(at('(-2)^x'), [0, 5], 1001));
    expect(both).toEqual([expect.closeTo(-34.4, 5), expect.closeTo(18.4, 5)]);
  });

  it('gives a flat curve one either side', () => {
    expect(heightOf('3')).toEqual([2, 4]);
    expect(heightOf('sin(x)^2+cos(x)^2')).toEqual([expect.closeTo(0, 9), expect.closeTo(2, 9)]);
    expect(fitY([])).toEqual([-1, 1]);
  });

  it.each(['x^40', '-x^300', '10^200', '10^-200*x', '10^12+sin(x)', 'exp(x^2)', '1/x^90', 'x!', '5000'])(
    'is a span a card can carry for %s',
    (formula) => {
      const span = heightOf(formula);
      expect(isSpan(span, GRAPH_MAX_Y), String(span)).toBe(true);
    },
  );
});

describe('what a curve does', () => {
  const study = (formula: string, x: Span = TEN) => studyCurves([at(formula)], x)[0];
  const near = (points: number[]) => points.map((v) => expect.closeTo(v, 5));
  const spots = (...points: [number, number][]) =>
    points.map(([x, y]) => ({ x: expect.closeTo(x, 5), y: expect.closeTo(y, 5) }));

  it('finds the zeros, peaks and lows of a wave', () => {
    const { PI } = Math;
    expect(study('sin(x)', [-5, 5])).toEqual({
      zeros: near([-PI, 0, PI]),
      peaks: spots([-1.5 * PI, 1], [PI / 2, 1]),
      lows: spots([-PI / 2, -1], [1.5 * PI, -1]),
    });
  });

  it.each([
    ['x^2', [0]],
    ['(x-0.3)^2', [0.3]],
    ['-abs(x-0.3)', [0.3]],
    ['(x-0.3)(x-0.3001)', [0.3, 0.3001]],
    ['x^3', [0]],
    ['sqrt(x)', [0]],
    ['sqrt(x^2-2)', [-Math.SQRT2, Math.SQRT2]],
    ['x^2+10^-6', []],
    ['1/x', []],
    ['floor(x)+0.5', []],
    ['tan(x/4)', [0]],
    ['x*ln(x)', [1]],
    ['sin(x)/x', [-3, -2, -1, 1, 2, 3].map((n) => n * Math.PI)],
    ['max(0, x)', []],
    ['0', []],
    ['x-10', [10]],
    // A value too small for a double is no zero, but x^40 has one among them.
    ['exp(1/x)', []],
    ['exp(1/(x-pi))', []],
    ['exp(-1/x^2)', []],
    ['exp(-10x^2)', []],
    ['x^2+2x+1', [-1]],
    ['x^3-3x^2+3x-1', [1]],
    ['cos(x)-1', [-2 * Math.PI, 0, 2 * Math.PI]],
    ['x^40', [0]],
    ['x^40*sqrt(x)', [0]],
  ])('finds the zeros of %s', (formula, zeros) => {
    expect(study(formula).zeros).toEqual(near(zeros));
  });

  it.each<[string, Span[] | undefined]>([
    ['max(x,0)', [[-10, 0]]],
    ['floor(x)', [[0, 1]]],
    ['trunc(x)', [[-1, 1]]],
    ['0', [[-10, 10]]],
    ['max(abs(x)-3, 0)-max(abs(x)-5, 0)', [[-3, 3]]],
    ['x^2', undefined],
    ['x^2+2x+1', undefined],
    ['cos(x)-1', undefined],
    ['exp(-10x^2)', undefined],
    ['exp(1/x)', undefined],
  ])('finds where %s lies on 0', (formula, along) => {
    expect(study(formula).along).toEqual(along?.map(near));
  });

  it('gives at most six of each, the first ones', () => {
    const { zeros, peaks, lows } = study('sin(5x)');
    expect([zeros.length, peaks.length, lows.length]).toEqual([6, 6, 6]);
    expect(zeros[0]).toBeCloseTo((-15 * Math.PI) / 5, 5);
  });

  it('calls no end of the range, pole or flat stretch a peak', () => {
    for (const formula of ['x', '1/x^2', 'tan(x)', 'ln(abs(x-0.1))', 'floor(x)', 'min(x, 2)', '3', 'sin(x)^2+cos(x)^2'])
      expect(study(formula), formula).toMatchObject({ peaks: [], lows: [] });
    expect(study('abs(x-1)').lows).toEqual(spots([1, 0]));
  });

  it('finds where two curves cross or touch', () => {
    expect(crossings(at('x^2'), at('x+2'), TEN)).toEqual(spots([-1, 1], [2, 4]));
    expect(crossings(at('x^2'), at('0'), TEN)).toEqual(spots([0, 0]));
    expect(crossings(at('1/x'), at('x'), TEN)).toEqual(spots([-1, -1], [1, 1]));
    expect(crossings(at('1/x'), at('0'), TEN)).toEqual([]);
    expect(crossings(at('x'), at('x'), TEN)).toEqual([]);
    expect(crossings(at('sin(x)^2+cos(x)^2'), at('1'), TEN)).toEqual([]);
  });

  it.each([
    ['(x+1)^2', 'x^2+2x+1'],
    ['(x-1)^2', 'x^2-2x+1'],
    ['(x+1)^3', 'x^3+3x^2+3x+1'],
    ['cos(x)^2', '1-sin(x)^2'],
    ['cos(2x)', '2cos(x)^2-1'],
    ['sin(x+pi)', '-sin(x)'],
    ['tan(x)', 'sin(x)/cos(x)'],
    ['1/(x-1)-1/(x+1)', '2/(x^2-1)'],
    ['(x^2-1)/(x-1)', 'x+1'],
    ['2^x', 'e^(x*ln(2))'],
  ])('finds no crossing of %s and %s, which are one curve', (a, b) => {
    for (const x of [TEN, [-5, 5], [0, 7], [-1, 1.3]] as Span[])
      expect(crossings(at(a), at(b), x), x.join(' to ')).toEqual([]);
  });

  it.each([
    ['x^2', 'x^2+x/10^6', [0]],
    ['(x+1)^2', 'x^2+2.000001x+1', [0]],
    ['10^10+x', '10^10', [0]],
    ['sin(x)', 'sin(x)+(x-1)(x-2)/10^6', [1, 2]],
    ['1/x', '1/x+(x-3)/10^6', [3]],
    ['x^2', '2x-1', [1]],
    ['cos(x)', '1', [-2 * Math.PI, 0, 2 * Math.PI]],
  ])('still finds where %s and %s cross, which are close', (a, b, places) => {
    expect(crossings(at(a), at(b), TEN).map((p) => p.x)).toEqual(places.map((v) => expect.closeTo(v, 3)));
  });
});

describe('ticks', () => {
  const labels = (span: Span, about: number) => niceTicks(span, about).map((v) => tickLabel(v, tickStep(span, about)));

  it.each<[Span, number, string[]]>([
    [[-10, 10], 5, ['-10', '-5', '0', '5', '10']],
    [[-1.1, 1.1], 5, ['-1.0', '-0.5', '0', '0.5', '1.0']],
    [[0, 0.7], 4, ['0', '0.2', '0.4', '0.6']],
    [[0, 1e6], 5, ['0', '2e5', '4e5', '6e5', '8e5', '1e6']],
    [[0, 5e-8], 5, ['0', '1e-8', '2e-8', '3e-8', '4e-8', '5e-8']],
    [[999_999, 1_000_001], 2, ['999999', '1000000', '1000001']],
  ])('of %j are round', (span, about, want) => {
    expect(labels(span, about)).toEqual(want);
  });

  it('stay inside the span and are told apart by their labels at any zoom', () => {
    for (const centre of [0, 0.3, -7.77, 12345.6, -GRAPH_MAX_X * 0.9])
      for (let half = 1e5; half > 1e-9; half /= 3) {
        const span: Span = [centre - half, centre + half];
        if (!isSpan(span, GRAPH_MAX_X)) continue;
        const ticks = niceTicks(span, 5);
        expect(ticks.length).toBeGreaterThanOrEqual(3);
        expect(ticks.length).toBeLessThanOrEqual(9);
        expect(new Set(labels(span, 5)).size, String(span)).toBe(ticks.length);
        for (const tick of ticks) expect(Math.abs(tick - centre)).toBeLessThanOrEqual(half * (1 + 1e-6));
      }
  });
});

describe('a span', () => {
  it.each([[[0, 1]], [[-GRAPH_MAX_X, GRAPH_MAX_X]], [[1, 1.0001]]])('can be %j', (v) => {
    expect(isSpan(v, GRAPH_MAX_X)).toBe(true);
  });
  it.each([
    [[1, 0]],
    [[1, 1]],
    [[0, GRAPH_MAX_X * 2]],
    [[0, Number.POSITIVE_INFINITY]],
    [[Number.NaN, 1]],
    [[0]],
    [[0, 1, 2]],
    [['0', 1]],
    [[1e5, 1e5 + 1e-6]],
    [null],
  ])('can’t be %j', (v) => {
    expect(isSpan(v, GRAPH_MAX_X)).toBe(false);
  });
});
