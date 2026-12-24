import { z } from 'zod';
import {
  add,
  divide,
  floor,
  fromWhole,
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
const isNegative = (v: Value) => lessThan(v, 0);

/** Functions whose result is exact when their arguments are. */
const EXACT_FUNCS: Record<string, (...a: Value[]) => Value> = {
  abs: (v) => (isNegative(v) ? negate(v) : v),
  round: (v, digits = parseValue('0')) => {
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
  const divisor = (v: Value): Value => (isZero(v) ? fail('Division by zero') : v);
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

  function expression(): Value {
    let v = term();
    for (;;) {
      if (eat('+')) v = real(add(v, term()));
      else if (eat('-')) v = real(add(v, negate(term())));
      else return v;
    }
  }
  function term(): Value {
    let v = unary();
    for (;;) {
      if (ahead('**')) return v;
      if (eat('*')) v = real(multiply(v, unary()));
      else if (eat('/')) v = real(divide(v, divisor(unary())));
      else if (eat('%')) v = remainder(v, divisor(unary()));
      else return v;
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
    if (Object.hasOwn(EXACT_FUNCS, name)) return real(EXACT_FUNCS[name](...args));
    const numbers = args.map(toNumber);
    const v = FUNCS[name](...numbers);
    // Infinity is a result past what a double holds, except from a logarithm: ln(0), log(8, 1).
    const none = Number.isNaN(v) || (!Number.isFinite(v) && /^l(n|og)/.test(name));
    return none ? fail(`${name} has no real result for ${numbers.join(', ')}`) : real(v);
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
  traits: traitsFor({}),
  label: (a) => a.expression,
  async run({ expression }) {
    const parts = expression
      .split(';')
      .map((p) => p.trim())
      .filter(Boolean);
    try {
      const results = parts.map((p) => `${p} ${showResult(evaluate(p))}`);
      return { output: results.join('\n'), summary: results.length === 1 ? results[0] : `${results.length} results` };
    } catch (e) {
      return { output: (e as Error).message, isError: true, summary: 'invalid expression' };
    }
  },
});
