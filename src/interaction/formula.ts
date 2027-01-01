/**
 * The grammar of evaluate() in src/tools/calc.ts as a tree, which calctex.ts writes as TeX and graphmath.ts works out
 * (evaluate() is not imported: it would bring zod to the page). A graph's formula also has an `x`, `²` and `³`, and
 * products written with no sign, as in `2x` and `(x+1)(x-1)`. Front-end-neutral, because the page imports it.
 */

/** A formula as it was read. `juxtaposed` is a product written with no sign, `group` a part in parentheses. */
export type FormulaNode =
  | { kind: 'number'; text: string }
  | { kind: 'constant'; name: string }
  | { kind: 'x' }
  | { kind: 'group'; inner: FormulaNode }
  | { kind: 'signed'; sign: '+' | '-'; of: FormulaNode }
  | { kind: 'binary'; op: BinaryOp; left: FormulaNode; right: FormulaNode }
  | { kind: 'power'; base: FormulaNode; exponent: FormulaNode }
  | { kind: 'factorial'; of: FormulaNode }
  | { kind: 'call'; name: string; args: FormulaNode[] };
export type BinaryOp = '+' | '-' | '*' | '/' | '÷' | '%' | 'juxtaposed';

const ONE: [number, number] = [1, 1];
const ANY: [number, number] = [1, Number.POSITIVE_INFINITY];
/** Every function and how many values it takes, [least, most]. */
const ARITY: Record<string, [number, number]> = {
  sqrt: ONE,
  cbrt: ONE,
  exp: ONE,
  ln: ONE,
  log: [1, 2],
  log10: ONE,
  log2: ONE,
  sin: ONE,
  cos: ONE,
  tan: ONE,
  asin: ONE,
  acos: ONE,
  atan: ONE,
  atan2: [2, 2],
  hypot: ANY,
  abs: ONE,
  round: [1, 2],
  floor: ONE,
  ceil: ONE,
  trunc: ONE,
  min: ANY,
  max: ANY,
  pow: [2, 2],
};
const CONSTANTS: readonly string[] = ['pi', 'tau', 'e'];

/** Longest first, so that `asinx` is not read as starting with an `a`. */
const FUNCTIONS_BY_LENGTH = Object.keys(ARITY).sort((a, b) => b.length - a.length);
/** What can stand in a graph's word of several names, as in `xsin(x)` or `2pix`. */
const FACTORS: readonly string[] = ['tau', 'pi', 'x', 'e'];

/** How a comma inside a number reads, as in src/tools/calc.ts evaluate(): by the function it is an argument of. */
type Commas = 'thousands' | 'decimal' | 'separate';

function commasIn(name: string): Commas {
  if (name === 'round' || name === 'log') return 'decimal';
  return ARITY[name][1] > 1 ? 'separate' : 'thousands';
}

/**
 * How deep a graph's formula may nest: far past what anyone writes, and shallow enough for every walk over the tree.
 * A calculation has no such limit, since whoever reads one catches the overflow.
 */
const MAX_DEPTH = 40;

/** What an equation is refused with; one with a y squared in it is mostly a circle, which has a way. */
export const onlyYOfX = (source: string): string =>
  `Only formulas of the form y = f(x) can be graphed.${
    /y *(?:²|(?:\^|\*\*) *2)/i.test(source) ? ' Write a circle as two halves, such as sqrt(1-x^2); -sqrt(1-x^2).' : ''
  }`;

/** "pow takes 2 values, as in pow(x, 2)." */
function wrongCount(name: string): string {
  const [least, most] = ARITY[name];
  const count = most === least ? String(least) : most === Number.POSITIVE_INFINITY ? `at least ${least}` : '1 or 2';
  return `${name} takes ${count} value${most === 1 ? '' : 's'}, as in ${name}(${most === 1 ? 'x' : 'x, 2'}).`;
}

/**
 * The first name of a word that is several written together, as in `xsin` or `pix`, or undefined when it is not one.
 * Only the last of them can be a function.
 */
function firstFactor(word: string): string | undefined {
  const fits = (rest: string): boolean =>
    rest === '' || Object.hasOwn(ARITY, rest) || FACTORS.some((f) => rest.startsWith(f) && fits(rest.slice(f.length)));
  return FACTORS.find((f) => word.startsWith(f) && fits(word.slice(f.length)));
}

/**
 * Reads an expression, or throws on anything evaluate() refuses. With `graph` it reads a graph's formula, and what it
 * throws is a sentence for whoever wrote it.
 */
export function parseFormula(source: string, { graph = false } = {}): FormulaNode {
  const src = source.replace(/−/g, '-');
  let at = 0;
  let commas: Commas = 'thousands';
  let depth = 0;

  const skip = () => {
    while (src[at] === ' ' || src[at] === '\t') at++;
  };
  const match = (pattern: RegExp): RegExpExecArray | null => {
    skip();
    pattern.lastIndex = at;
    const found = pattern.exec(src);
    if (found) at = pattern.lastIndex;
    return found;
  };
  const eat = (token: string) => {
    skip();
    if (!src.startsWith(token, at)) return false;
    at += token.length;
    return true;
  };
  const ahead = (pattern: RegExp) => {
    skip();
    return pattern.test(src[at] ?? '');
  };

  /** Throws for what stands at `at`, where something else was needed. */
  function unexpected(): never {
    skip();
    const rest = src.slice(at, at + 12).trimEnd();
    if (!rest) throw new Error('This formula stops too early. Write all of it, such as x^2 + 1.');
    if (rest[0] === '|') throw new Error('Write abs(x) in place of |x|.');
    if (rest[0] === ',') throw new Error('Put ";" between formulas, not ",".');
    throw new Error(
      `This formula can’t be read from "${rest}" on. Use numbers, x, + - * / ^, parentheses and functions.`,
    );
  }
  function close(): void {
    if (eat(')')) return;
    skip();
    if (at < src.length) unexpected();
    throw new Error('A parenthesis is not closed in this formula. Add the missing ")".');
  }

  function expression(): FormulaNode {
    let left = term();
    for (;;) {
      const op = match(/[+-]/y)?.[0] as '+' | '-' | undefined;
      if (!op) return left;
      left = { kind: 'binary', op, left, right: term() };
    }
  }
  function term(): FormulaNode {
    let left = unary();
    for (;;) {
      const op = match(/\*(?!\*)|[×/÷%]/y)?.[0];
      if (op) left = { kind: 'binary', op: op === '×' ? '*' : (op as BinaryOp), left, right: unary() };
      else if (graph && ahead(/[a-z_(]/i)) left = { kind: 'binary', op: 'juxtaposed', left, right: power() };
      else return left;
    }
  }
  /** Every way to nest goes through here, so this is where the depth is counted. */
  function unary(): FormulaNode {
    if (graph && depth === MAX_DEPTH) throw new Error('This formula is nested too deeply. Write it in a simpler way.');
    depth++;
    const sign = match(/[+-]/y)?.[0] as '+' | '-' | undefined;
    const node: FormulaNode = sign ? { kind: 'signed', sign, of: unary() } : power();
    depth--;
    return node;
  }
  function power(): FormulaNode {
    const base = postfix();
    const raised = graph && match(/[²³]/y)?.[0];
    if (raised) return { kind: 'power', base, exponent: { kind: 'number', text: raised === '²' ? '2' : '3' } };
    if (!eat('^') && !eat('**')) return base;
    return { kind: 'power', base, exponent: unary() };
  }
  function postfix(): FormulaNode {
    let node = primary();
    while (eat('!')) node = { kind: 'factorial', of: node };
    return node;
  }
  function primary(): FormulaNode {
    if (eat('(')) {
      const outer = commas;
      commas = 'thousands';
      const inner = expression();
      commas = outer;
      close();
      return { kind: 'group', inner };
    }
    const text = grouped() ?? match(/(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?/iy)?.[0];
    return text ? { kind: 'number', text } : named();
  }
  function grouped(): string | undefined {
    if (commas === 'separate') return undefined;
    const from = at;
    const found = match(/\d{1,3}(?:,\d{3})+(?!\d)(\.\d*)?(?:e[+-]?\d+)?/iy);
    if (!found || (commas === 'decimal' && !found[1])) {
      at = from;
      return undefined;
    }
    return found[0];
  }
  function named(): FormulaNode {
    const word = match(/[a-z_][a-z0-9_]*/iy)?.[0];
    if (!word) return unexpected();
    const name = word.toLowerCase();
    if (CONSTANTS.includes(name)) return { kind: 'constant', name };
    if (Object.hasOwn(ARITY, name)) return call(name);
    const factor = graph ? firstFactor(name) : undefined;
    if (!factor) return unknown(word);
    at -= word.length - factor.length;
    return factor === 'x' ? { kind: 'x' } : { kind: 'constant', name: factor };
  }
  function unknown(word: string): never {
    const name = word.toLowerCase();
    if (name === 'y') throw new Error(onlyYOfX(src));
    const times = /^x(\d+)$/.exec(name)?.[1];
    if (times) throw new Error(`Write x^${times} or ${times}x in place of ${word}.`);
    const meant = FUNCTIONS_BY_LENGTH.find((f) => name === `${f}x`);
    if (meant) throw new Error(`Write ${meant} with parentheses, as in ${meant}(x).`);
    if (name.length > 1 && ahead(/\(/))
      throw new Error(`There is no function ${word} here. Use one of ${Object.keys(ARITY).join(', ')}.`);
    throw new Error(`A graph is drawn against x, and this formula uses "${word}". Write it with x.`);
  }
  function call(name: string): FormulaNode {
    if (!eat('(')) {
      const power = match(/(?:\^|\*\*) *(\d+)|[²³]/y);
      if (!power) throw new Error(`Write ${name} with parentheses, as in ${name}(x).`);
      const exponent = power[1] ?? (power[0] === '²' ? '2' : '3');
      throw new Error(`Put the power after the parentheses, as in ${name}(x)^${exponent}.`);
    }
    const list = args(commasIn(name));
    const [least, most] = ARITY[name];
    if (list.length < least || list.length > most) throw new Error(wrongCount(name));
    return { kind: 'call', name, args: list };
  }
  function args(mode: Commas): FormulaNode[] {
    const list: FormulaNode[] = [];
    if (eat(')')) return list;
    const outer = commas;
    commas = mode;
    do list.push(expression());
    while (eat(','));
    commas = outer;
    close();
    return list;
  }

  const node = expression();
  skip();
  if (at < src.length) unexpected();
  return node;
}
