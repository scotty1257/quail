import { z } from 'zod';
import { QUAIL_SAID } from '../autonomy/label';
import { buildCalcCard } from '../interaction/card';
import {
  add,
  divide,
  equal,
  exactIf,
  floor,
  fromWhole,
  hasUnits,
  isZero,
  lessThan,
  multiply,
  negate,
  parseValue,
  power,
  remainder,
  showResult,
  toNumber,
  type Value,
} from '../util/fraction';
import { defineTool, traitsFor } from './registry';

const ceil = (v: Value) => negate(floor(negate(v)));
const [ZERO, ONE] = [parseValue('0'), parseValue('1')];
const isNegative = (v: Value) => lessThan(v, ZERO);

/** Functions whose result is exact when their arguments are. */
const EXACT_FUNCS: Record<string, (...a: Value[]) => Value> = {
  abs: (v) => (isNegative(v) ? negate(v) : v),
  round: (v, digits = ZERO) => {
    const scale = power(parseValue('10'), digits);
    return divide(floor(add(multiply(v, scale), parseValue('0.5'))), scale);
  },
  floor,
  ceil,
  trunc: (v) => (isNegative(v) ? ceil(v) : floor(v)),
  min: (...all) => all.reduce((a, b) => (lessThan(b, a) ? b : a)),
  max: (...all) => all.reduce((a, b) => (lessThan(a, b) ? b : a)),
};

const FUNCS: Record<string, (...a: number[]) => number> = {
  sqrt: Math.sqrt,
  cbrt: Math.cbrt,
  exp: Math.exp,
  ln: Math.log,
  log: (x, b) => (b === undefined ? Math.log10(x) : Math.log(x) / Math.log(b)),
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
};
/**
 * Whether `result` is exactly what a function gives for exact arguments, checked by undoing the function. The ones that
 * aren't here (sines, exponentials) give a fraction only where TRIVIAL says so.
 */
const UNDONE: Record<string, (result: Value, ...a: Value[]) => boolean> = {
  sqrt: (r, x) => equal(multiply(r, r), x),
  cbrt: (r, x) => equal(multiply(r, multiply(r, r)), x),
  log: (r, x, base = parseValue('10')) => equal(power(base, r), x),
  log10: (r, x) => equal(power(parseValue('10'), r), x),
  log2: (r, x) => equal(power(parseValue('2'), r), x),
  hypot: (r, ...all) =>
    equal(
      multiply(r, r),
      all.reduce((sum, x) => add(sum, multiply(x, x)), ZERO),
    ),
};
/** The one argument for which each of these has an exact result. */
const TRIVIAL: Record<string, Value> = {
  sin: ZERO,
  cos: ZERO,
  tan: ZERO,
  asin: ZERO,
  atan: ZERO,
  exp: ZERO,
  acos: ONE,
  ln: ONE,
};
const isExact = (name: string, result: Value, args: Value[]) =>
  UNDONE[name]?.(result, ...args) ?? (args.length === 1 && name in TRIVIAL && equal(args[0], TRIVIAL[name]));

/** How many arguments each function takes, [min, max]; the rest are variadic. A wrong count is an error, not a guess. */
const ARITY: Record<string, [number, number]> = {
  round: [1, 2],
  log: [1, 2],
  atan2: [2, 2],
  pow: [2, 2],
  min: [1, Number.POSITIVE_INFINITY],
  max: [1, Number.POSITIVE_INFINITY],
  hypot: [1, Number.POSITIVE_INFINITY],
};
const arityOf = (name: string): [number, number] => ARITY[name] ?? [1, 1];
const CONSTS: Record<string, number> = { pi: Math.PI, e: Math.E, tau: Math.PI * 2 };
/**
 * Every name evaluate() knows. parseFormula (src/interaction/formula.ts) restates the grammar for the page, and the
 * tests of what reads it (calcTex, compileFormula) walk these so that a name added here cannot be missed there.
 */
export const CALC_FUNCTIONS: readonly string[] = [...Object.keys(FUNCS), ...Object.keys(EXACT_FUNCS), 'pow'];
export const CALC_CONSTANTS: readonly string[] = Object.keys(CONSTS);

/**
 * Evaluate an arithmetic expression without eval(). Throws, saying where and why, for one that can't be read or has no
 * real result.
 * Supports + - * / % ^ (or **), parentheses, unary minus, postfix ! and the functions/constants above.
 */
export function evaluate(expr: string): Value {
  const src = expr.replace(/×/g, '*').replace(/÷/g, '/').replace(/−/g, '-');
  let i = 0;
  // How a digit-comma-three-digits group reads here: 'thousands' ("1,200" is 1200; outside a call and inside a
  // one-argument function), 'decimal' (only when a fraction follows, "1,234.5", inside round and log, whose second
  // argument is a small number) or 'separate' (a comma between arguments of min, max, pow: max(100,200) is two numbers).
  type Commas = 'thousands' | 'decimal' | 'separate';
  let commas: Commas = 'thousands';
  const peek = () => {
    while (src[i] === ' ' || src[i] === '\t') i++;
    return src[i];
  };
  const fail = (msg: string): never => {
    throw new Error(`${msg} at position ${i + 1} in "${expr}"`);
  };
  /** `v`, or an error when it is no number that can be worked with. */
  const real = (v: Value): Value => {
    if (typeof v !== 'number' || Number.isFinite(v)) return v;
    return fail(Number.isNaN(v) ? 'This has no real result' : 'The result is too large to calculate');
  };
  const divisor = (v: Value): Value => {
    if (!isZero(v)) return v;
    return fail(
      typeof v === 'number' ? "Can't divide by a number too small to tell from zero" : "Can't divide by zero",
    );
  };
  /** Whether s comes next, after any whitespace. */
  const ahead = (s: string) => {
    peek();
    return src.startsWith(s, i);
  };
  const eat = (s: string) => {
    if (ahead(s)) {
      i += s.length;
      return true;
    }
    return false;
  };

  /** a + b, or an error when all the digits that are known of a large number cancel out. */
  const sum = (a: Value, b: Value): Value => {
    const v = real(add(a, b));
    const [size, larger] = [Math.abs(toNumber(v)), Math.max(...[a, b].map((x) => Math.abs(toNumber(x))))];
    if ((hasUnits(a) && hasUnits(b)) || size > larger * 2 ** -48) return v;
    return fail('These numbers are too large and too close to each other to calculate the difference');
  };

  function expression(): Value {
    let v = term();
    for (;;) {
      if (eat('+')) v = sum(v, term());
      else if (eat('-')) v = sum(v, negate(term()));
      else return v;
    }
  }
  function term(): Value {
    let v = unary();
    for (;;) {
      if (ahead('**')) return v;
      if (eat('*')) v = real(multiply(v, unary()));
      else if (eat('/')) v = real(divide(v, divisor(unary())));
      else if (eat('%')) {
        const by = divisor(unary());
        if (!hasUnits(v) || !hasUnits(divide(v, by))) fail('No remainder can be taken of a number this large');
        v = remainder(v, by);
      } else return v;
    }
  }
  // Unary minus binds looser than ^, so -2^2 = -4.
  function unary(): Value {
    if (eat('-')) return negate(unary());
    if (eat('+')) return unary();
    return powers();
  }
  function powers(): Value {
    const base = postfix();
    if (eat('^') || eat('**')) return raise(base, unary()); // right-associative; allows 2^-1
    return base;
  }
  function raise(base: Value, exponent: Value): Value {
    if (isNegative(exponent)) divisor(base);
    return real(power(base, exponent));
  }
  function postfix(): Value {
    let v = primary();
    while (eat('!')) {
      const n = toNumber(v);
      if (!Number.isInteger(n) || n < 0 || n > 170) fail('Factorial needs an integer 0–170');
      let f = 1n;
      for (let k = 2n; k <= n; k++) f *= k;
      v = fromWhole(f);
    }
    return v;
  }
  function primary(): Value {
    const c = peek();
    if (c === '(') {
      i++;
      const outer = commas;
      commas = 'thousands';
      const v = expression();
      commas = outer;
      if (!eat(')')) fail('Expected ")"');
      return v;
    }
    let grouped = commas === 'separate' ? null : src.slice(i).match(/^\d{1,3}(?:,\d{3})+(?!\d)(\.\d*)?(e[+-]?\d+)?/i);
    if (grouped && commas === 'decimal' && !grouped[1]) grouped = null;
    if (grouped) {
      i += grouped[0].length;
      return real(parseValue(grouped[0].replace(/,/g, '')));
    }
    const num = src.slice(i).match(/^(\d+\.?\d*|\.\d+)(e[+-]?\d+)?/i);
    if (num) {
      i += num[0].length;
      return real(parseValue(num[0]));
    }
    const id = src.slice(i).match(/^[a-z_][a-z0-9_]*/i);
    if (id) {
      i += id[0].length;
      const name = id[0].toLowerCase();
      if (Object.hasOwn(CONSTS, name)) return CONSTS[name];
      if (![FUNCS, EXACT_FUNCS, { pow: true }].some((known) => Object.hasOwn(known, name)))
        fail(`Unknown name "${id[0]}"`);
      if (!eat('(')) fail(`Expected "(" after ${name}`);
      const args: Value[] = [];
      if (!eat(')')) {
        const outer = commas;
        const [, most] = arityOf(name);
        commas = most === 1 ? 'thousands' : name === 'round' || name === 'log' ? 'decimal' : 'separate';
        do args.push(expression());
        while (eat(','));
        commas = outer;
        if (!eat(')')) fail('Expected ")"');
      }
      const [least, most] = arityOf(name);
      if (args.length < least || args.length > most) {
        fail(
          `${name} takes ${least === most ? least : most === Number.POSITIVE_INFINITY ? `at least ${least}` : `${least} or ${most}`} argument${most === 1 ? '' : 's'}`,
        );
      }
      return call(name, args);
    }
    return fail(c === undefined ? 'Unexpected end' : `Unexpected "${c}"`);
  }

  function call(name: string, args: Value[]): Value {
    if (name === 'pow') return raise(args[0], args[1]);
    // The next whole number above or below a double of 0 depends on the tiny number it may stand for.
    if ((name === 'floor' || name === 'ceil') && args[0] === 0)
      fail(`${name} can't work with a number too small to tell from zero`);
    if (Object.hasOwn(EXACT_FUNCS, name)) return real(EXACT_FUNCS[name](...args));
    const numbers = args.map(toNumber);
    if (numbers.some((n, k) => !Number.isFinite(n) || (n === 0 && !isZero(args[k]))))
      fail(`${name} can't work with a number this ${numbers.every(Number.isFinite) ? 'small' : 'large'}`);
    const v = FUNCS[name](...numbers);
    // Infinity is a result past what a double holds, except from a logarithm: ln(0), log(8, 1).
    const none = Number.isNaN(v) || (!Number.isFinite(v) && /^l(n|og)/.test(name));
    return none
      ? fail(`${name} has no real result for ${numbers.join(', ')}`)
      : real(exactIf(v, (exact) => isExact(name, exact, args)));
  }

  const v = expression();
  if (peek() !== undefined) fail(`Unexpected "${src[i]}"`);
  return v;
}

export const calculateTool = defineTool({
  name: 'calculate',
  description:
    'Evaluate math exactly — always use this instead of doing arithmetic in your head. ' +
    'Supports + - * / % ^, parentheses, n!, sqrt, abs, round(x, digits), floor, ceil, exp, ln, log(x[, base]), sin/cos/tan (radians), min, max, pow, pi, e. ' +
    'Several expressions can be separated by ";".',
  schema: z.object({ expression: z.string().describe('e.g. "(1200 * 0.15) + 42" or "sqrt(2); 3^10"') }),
  risk: 'safe',
  traits: traitsFor({ publicResult: () => true, readsOnly: () => true }),
  brings: () => QUAIL_SAID,
  label: (a) => a.expression,
  async run({ expression }) {
    const parts = expression
      .split(';')
      .map((p) => p.trim())
      .filter(Boolean);
    try {
      const answers = parts.map((p) => ({ expression: p, shown: showResult(evaluate(p)) }));
      const results = answers.map((a) => `${a.expression} ${a.shown}`);
      return {
        output: results.join('\n'),
        summary: results.length === 1 ? results[0] : `${results.length} results`,
        // A rounded result keeps its ≈ on the card; an exact one is only the number.
        card: buildCalcCard({
          lines: answers.map((a) => ({ expression: a.expression, result: a.shown.replace(/^= /, '') })),
        }),
      };
    } catch (e) {
      const { message } = e as Error;
      return { output: message, isError: true, summary: message.replace(/ at position \d+ in "[\s\S]*$/, '') };
    }
  },
});
