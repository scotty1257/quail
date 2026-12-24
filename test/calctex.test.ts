import katex from 'katex';
import { describe, expect, it } from 'vitest';
import { calcTex } from '../src/interaction/calctex';
import { CALC_CONSTANTS, CALC_FUNCTIONS, evaluate } from '../src/tools/calc';
import { latexToUnicode } from '../src/ui/latex';

/** Throws when KaTeX would not typeset it. */
const typeset = (tex: string) => katex.renderToString(tex, { throwOnError: true, strict: 'error' });

describe('typesetting a calculation', () => {
  it('keeps the parentheses of an exponent only when they are not the whole of it', () => {
    expect(calcTex('2^(1)!')).toBe('2^{\\left(1\\right)!}');
    expect(calcTex('2^(1)^(2)')).toBe('2^{\\left(1\\right)^{2}}');
    expect(calcTex('1e-5')).toBe('1\\mathrm{e}{-}5');
  });

  it.each([
    ['2*3', '2 \\times 3', '2 × 3'],
    ['sqrt(2)', '\\sqrt{2}', '√2'],
    ['3^10', '3^{10}', '3¹⁰'],
    ['2**(-1)', '2^{-1}', '2⁻¹'],
    ['2*pi', '2 \\times \\pi', '2 × π'],
    ['1,200.5 + 1', '1{,}200.5 + 1', '1,200.5 + 1'],
    ['max(100,200)', '\\max\\left(100, 200\\right)', 'max(100, 200)'],
    ['7 % 3', '7 \\bmod 3', '7 mod 3'],
    ['-5!', '-5!', '-5!'],
    ['6 ÷ 2 − 1 × 3', '\\frac{6}{2} - 1 \\times 3', '6/2 - 1 × 3'],
  ])('writes %s', (expression, tex, unicode) => {
    expect(calcTex(expression)).toBe(tex);
    expect(latexToUnicode(tex)).toBe(unicode);
  });

  const EVERYTHING = [
    'sqrt(2) + cbrt(8) - abs(-3)',
    'round(1,234.567, 2) + floor(1.5) * ceil(1.5) / trunc(2.5)',
    'exp(1) + ln(e) + log(100) + log(8, 2) + log10(10) + log2(8)',
    'sin(pi) + cos(tau) + tan(1) + asin(1) + acos(0) + atan(1) + atan2(1, 2)',
    'MIN(1,2,3) + max(1) + pow(2, 3) + hypot(3, 4)',
    '2^3^2 + 2^-1 + (1+2)! + 3!! + +4',
    '1e5 + 1.5E-3 + .5 + 5. + 1,000,000',
    '((2)) ^ (pi)',
  ];
  it.each(EVERYTHING)('typesets all of %s', (expression) => {
    expect(() => evaluate(expression)).not.toThrow();
    const tex = calcTex(expression);
    expect(tex).not.toContain('\\text{');
    expect(() => katex.renderToString(tex, { throwOnError: true, strict: 'error' })).not.toThrow();
    expect(latexToUnicode(tex)).not.toContain('\\');
  });

  it.each([
    '2 +',
    'foo(1)',
    '2pi',
    'pow(1)',
    'a_b $ 5% #1 & ~x ^ {y} \\href{javascript:alert(1)}{z}',
    '('.repeat(100_000),
  ])('puts what it cannot read in text, harmlessly (%#)', (expression) => {
    const tex = calcTex(expression);
    expect(tex.startsWith('\\text{')).toBe(true);
    if (expression.length > 1000) return;
    const html = katex.renderToString(tex, { throwOnError: true, trust: false });
    expect(html).not.toContain('href=');
    expect(latexToUnicode(tex)).toBe(expression);
  });

  const reads = (expression: string) => {
    try {
      evaluate(expression);
      return true;
    } catch {
      return false;
    }
  };

  it.each(CALC_FUNCTIONS)('knows the calculator function %s and how many arguments it takes', (name) => {
    for (const count of [0, 1, 2, 3]) {
      const expression = `${name}(${Array(count).fill('1').join(', ')})`;
      const tex = calcTex(expression);
      expect(!tex.startsWith('\\text{'), expression).toBe(reads(expression));
      expect(() => typeset(tex)).not.toThrow();
      if (reads(expression)) expect(latexToUnicode(tex)).not.toContain('\\');
    }
  });

  it.each(CALC_CONSTANTS)('knows the calculator constant %s', (name) => {
    expect(calcTex(name)).not.toContain('\\text{');
  });
});

describe('stacking a division', () => {
  it.each([
    ['a whole product over a number', '86.40 * 1.18 / 4', '\\frac{86.40 \\times 1.18}{4}', '(86.40 × 1.18)/4'],
    ['on the left first', '8 / 4 / 2', '\\frac{\\frac{8}{4}}{2}', '(8/4)/2'],
    ['before a later product', '8 / 4 * 2', '\\frac{8}{4} \\times 2', '8/4 × 2'],
    ['before a later remainder', '8 / 4 % 3', '\\frac{8}{4} \\bmod 3', '8/4 mod 3'],
    ['after a remainder', '7 % 4 / 2', '\\frac{7 \\bmod 4}{2}', '(7 mod 4)/2'],
    ['without the parentheses round a whole part', '((1 + 2)) / (3 + 4)', '\\frac{1 + 2}{3 + 4}', '(1 + 2)/(3 + 4)'],
    [
      'keeping the parentheses round part of one',
      '(1 + 2) * 3 / 4',
      '\\frac{\\left(1 + 2\\right) \\times 3}{4}',
      '((1 + 2) × 3)/4',
    ],
    ['keeping a minus outside its parentheses', '-(1 + 2) / 3', '\\frac{-\\left(1 + 2\\right)}{3}', '(-(1 + 2))/3'],
    ['of a fraction under a number', '1 / (2 / 3)', '\\frac{1}{\\frac{2}{3}}', '1/(2/3)'],
    ['with parentheses round one multiplied', '2 * (3 / 4)', '2 \\times \\left(\\frac{3}{4}\\right)', '2 × (3/4)'],
    ['with parentheses round one raised', '(3 / 4)^2', '\\left(\\frac{3}{4}\\right)^{2}', '(3/4)²'],
    ['with parentheses round a factorial of one', '(6 / 2)!', '\\left(\\frac{6}{2}\\right)!', '(6/2)!'],
    ['inline in an exponent', '2^(1 / 2)', '2^{1 / 2}', '2^(1 / 2)'],
    [
      'inline deep in an exponent',
      '2^-((1 + 1) / 4)',
      '2^{-\\left(\\left(1 + 1\\right) / 4\\right)}',
      '2^(-((1 + 1) / 4))',
    ],
  ])('writes it %s', (_name, expression, tex, unicode) => {
    expect(calcTex(expression)).toBe(tex);
    expect(() => typeset(tex)).not.toThrow();
    expect(latexToUnicode(tex)).toBe(unicode);
  });

  it('uses a slash rather than a third bar', () => {
    expect(calcTex('16 / 2 / 2 / 2')).toBe('\\frac{\\frac{16}{2}}{2} / 2');
    // The third bar up is the one drawn as a slash, wherever it falls.
    expect(calcTex('1 / (2 / (3 / 4))')).toBe('1 / \\left(\\frac{2}{\\frac{3}{4}}\\right)');
    expect(calcTex('sqrt(1 / 2 / 3) / 4')).toBe('\\sqrt{\\frac{\\frac{1}{2}}{3}} / 4');
  });

  /** The terminal's line back in the calculator's notation, so both can be worked out and compared. */
  const workedOut = (line: string) =>
    evaluate(
      line
        .replace(/\bmod\b/g, '%')
        .replace(/²/g, '^2')
        .replace(/³/g, '^3'),
    );

  /** A repeatable random number below `n`. */
  let seed = 7;
  const below = (n: number) => {
    seed = (seed * 48271) % 2147483647;
    return seed % n;
  };
  const random = (depth: number): string => {
    if (depth === 0 || below(3) === 0) return String(1 + below(9));
    if (below(8) === 0) return `-${random(depth - 1)}`;
    const inner = `${random(depth - 1)} ${['+', '-', '*', '/', '/', '/', '%'][below(7)]} ${random(depth - 1)}`;
    return below(2) === 0 ? `(${inner})` : inner;
  };

  it('reads in the terminal as the same sum it was', () => {
    for (let i = 0; i < 2000; i++) {
      const expression = random(5);
      const tex = calcTex(expression);
      expect(() => typeset(tex), expression).not.toThrow();
      expect(workedOut(latexToUnicode(tex)), `${expression} read as ${latexToUnicode(tex)}`).toBe(evaluate(expression));
    }
  }, 30_000);
});
