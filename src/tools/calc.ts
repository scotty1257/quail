import { z } from 'zod';
import { buildCalcCard } from '../interaction/card';
import { defineTool, traitsFor } from './registry';

const FUNCS: Record<string, (...a: number[]) => number> = {
  sqrt: Math.sqrt,
  cbrt: Math.cbrt,
  abs: Math.abs,
  round: (x, d = 0) => Math.round(x * 10 ** d) / 10 ** d,
  floor: Math.floor,
  ceil: Math.ceil,
  trunc: Math.trunc,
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
  min: Math.min,
  max: Math.max,
  pow: Math.pow,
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
 * Every name evaluate() knows. calcTex (src/interaction/calctex.ts) restates the grammar for the page, and its test
 * walks these so that a name added here cannot be missed there.
 */
export const CALC_FUNCTIONS: readonly string[] = Object.keys(FUNCS);
export const CALC_CONSTANTS: readonly string[] = Object.keys(CONSTS);

/**
 * Evaluate an arithmetic expression without eval().
 * Supports + - * / % ^ (or **), parentheses, unary minus, postfix ! and the functions/constants above.
 */
export function evaluate(expr: string): number {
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

  function expression(): number {
    let v = term();
    for (;;) {
      if (eat('+')) v += term();
      else if (eat('-')) v -= term();
      else return v;
    }
  }
  function term(): number {
    let v = unary();
    for (;;) {
      if (ahead('**')) return v;
      if (eat('*')) v *= unary();
      else if (eat('/')) v /= unary();
      else if (eat('%')) v %= unary();
      else return v;
    }
  }
  // Unary minus binds looser than ^, so -2^2 = -4.
  function unary(): number {
    if (eat('-')) return -unary();
    if (eat('+')) return unary();
    return power();
  }
  function power(): number {
    const base = postfix();
    if (eat('^') || eat('**')) return base ** unary(); // right-associative; allows 2^-1
    return base;
  }
  function postfix(): number {
    let v = primary();
    while (eat('!')) {
      if (!Number.isInteger(v) || v < 0 || v > 170) fail('Factorial needs an integer 0–170');
      let f = 1;
      for (let k = 2; k <= v; k++) f *= k;
      v = f;
    }
    return v;
  }
  function primary(): number {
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
      return Number(grouped[0].replace(/,/g, ''));
    }
    const num = src.slice(i).match(/^(\d+\.?\d*|\.\d+)(e[+-]?\d+)?/i);
    if (num) {
      i += num[0].length;
      return Number(num[0]);
    }
    const id = src.slice(i).match(/^[a-z_][a-z0-9_]*/i);
    if (id) {
      i += id[0].length;
      const name = id[0].toLowerCase();
      if (name in CONSTS) return CONSTS[name];
      const fn = FUNCS[name];
      if (!fn) fail(`Unknown name "${id[0]}"`);
      if (!eat('(')) fail(`Expected "(" after ${name}`);
      const args: number[] = [];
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
      return fn(...args);
    }
    return fail(c === undefined ? 'Unexpected end' : `Unexpected "${c}"`);
  }

  const v = expression();
  if (peek() !== undefined) fail(`Unexpected "${src[i]}"`);
  return v;
}

function format(n: number): string {
  if (!Number.isFinite(n)) return String(n);
  if (Number.isInteger(n) && Math.abs(n) < Number.MAX_SAFE_INTEGER) return n.toString();
  return Number(n.toPrecision(12)).toString();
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
      const lines = parts.map((p) => ({ expression: p, result: format(evaluate(p)) }));
      const results = lines.map((l) => `${l.expression} = ${l.result}`);
      return {
        output: results.join('\n'),
        summary: results.length === 1 ? results[0] : `${results.length} results`,
        card: buildCalcCard({ lines }),
      };
    } catch (e) {
      return { output: (e as Error).message, isError: true, summary: 'invalid expression' };
    }
  },
});
