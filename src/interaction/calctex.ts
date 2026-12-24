/**
 * A calculator expression as TeX, for a calc card (src/interaction/card.ts): KaTeX typesets it on the page and
 * latexToUnicode writes it as one line in the terminal. Front-end-neutral, because the page imports it.
 */

import { plainLabel } from './plainline';

/** The functions TeX has a name of its own for; any other is set upright by \operatorname. */
const TEX_FUNCTIONS: Record<string, string> = {
  exp: '\\exp',
  ln: '\\ln',
  log: '\\log',
  log10: '\\log_{10}',
  log2: '\\log_{2}',
  sin: '\\sin',
  cos: '\\cos',
  tan: '\\tan',
  asin: '\\arcsin',
  acos: '\\arccos',
  atan: '\\arctan',
  min: '\\min',
  max: '\\max',
};
const OPERATOR_NAMES = new Set(['round', 'trunc', 'atan2', 'pow', 'hypot']);
/** How many arguments a function takes, [least, most], where that is not exactly one. */
const ARITY: Record<string, [number, number]> = {
  round: [1, 2],
  log: [1, 2],
  atan2: [2, 2],
  pow: [2, 2],
  min: [1, Number.POSITIVE_INFINITY],
  max: [1, Number.POSITIVE_INFINITY],
  hypot: [1, Number.POSITIVE_INFINITY],
};
const TEX_CONSTANTS: Record<string, string> = { pi: '\\pi', tau: '\\tau', e: 'e' };
/** The functions drawn as a shape around their one argument. */
const WRAPPED: Record<string, [string, string]> = {
  sqrt: ['\\sqrt{', '}'],
  cbrt: ['\\sqrt[3]{', '}'],
  abs: ['\\left|', '\\right|'],
  floor: ['\\left\\lfloor ', '\\right\\rfloor'],
  ceil: ['\\left\\lceil ', '\\right\\rceil'],
};
/** The most fraction bars stacked on each other; one more would be too small to read, so it is a slash. */
const MAX_BARS = 2;

/** How a comma inside a number reads, as in src/tools/calc.ts evaluate(): by the function it is an argument of. */
type Commas = 'thousands' | 'decimal' | 'separate';

function commasIn(name: string): Commas {
  if (name === 'round' || name === 'log') return 'decimal';
  return ['min', 'max', 'pow', 'atan2', 'hypot'].includes(name) ? 'separate' : 'thousands';
}

/** Part of an expression as TeX. `bars` is how many fraction bars it stacks. */
interface Part {
  tex: string;
  bars: number;
  /** What is inside, when the part is exactly one parenthesised group. */
  inner?: Part;
}

const leaf = (tex: string): Part => ({ tex, bars: 0 });
/** New TeX around existing parts, as tall as the tallest of them. */
const around = (tex: string, ...parts: Part[]): Part => ({ tex, bars: Math.max(0, ...parts.map((p) => p.bars)) });
/** A part without the parentheses it was written in, for a place that groups by its position. */
const ungrouped = (part: Part): Part => (part.inner ? ungrouped(part.inner) : part);

/**
 * A division as a stacked fraction, which needs no parentheses round a whole numerator or denominator. Inline (in an
 * exponent) or past MAX_BARS it stays as written, with its sign and its parentheses.
 */
function divided(top: Part, bottom: Part, sign: string, inline: boolean): Part {
  const bars = 1 + Math.max(top.bars, bottom.bars);
  if (inline || bars > MAX_BARS) return around(`${top.tex} ${sign} ${bottom.tex}`, top, bottom);
  return { tex: `\\frac{${ungrouped(top).tex}}{${ungrouped(bottom).tex}}`, bars };
}

/**
 * The grammar of evaluate() in src/tools/calc.ts, writing TeX where that computes a number (it is not imported: it
 * would bring zod to the page). Throws on anything that grammar refuses.
 */
function toTex(source: string): string {
  const src = source.replace(/−/g, '-');
  let at = 0;
  let commas: Commas = 'thousands';
  let inExponent = false;

  const match = (pattern: RegExp): RegExpExecArray | null => {
    while (src[at] === ' ' || src[at] === '\t') at++;
    pattern.lastIndex = at;
    const found = pattern.exec(src);
    if (found) at = pattern.lastIndex;
    return found;
  };
  const eat = (token: string) => {
    while (src[at] === ' ' || src[at] === '\t') at++;
    if (!src.startsWith(token, at)) return false;
    at += token.length;
    return true;
  };
  const expect = (token: string) => {
    if (!eat(token)) throw new Error(`Expected ${token}`);
  };

  function expression(): Part {
    let part = term();
    for (;;) {
      const sign = match(/[+-]/y)?.[0];
      if (!sign) return part;
      const next = term();
      part = around(`${part.tex} ${sign} ${next.tex}`, part, next);
    }
  }
  function term(): Part {
    let part = unary();
    for (;;) {
      const op = match(/\*(?!\*)|[×/÷%]/y)?.[0];
      if (!op) return part;
      const next = unary();
      if (op === '/' || op === '÷') {
        part = divided(part, next, op === '/' ? '/' : '\\div', inExponent);
      } else {
        part = around(`${part.tex} ${op === '%' ? '\\bmod' : '\\times'} ${next.tex}`, part, next);
      }
    }
  }
  function unary(): Part {
    const sign = match(/[+-]/y)?.[0];
    if (!sign) return power();
    const operand = unary();
    return around(`${sign}${operand.tex}`, operand);
  }
  function power(): Part {
    const base = postfix();
    if (!eat('^') && !eat('**')) return base;
    const outer = inExponent;
    inExponent = true;
    const exponent = unary();
    inExponent = outer;
    // The superscript groups its exponent, so parentheses written round it say nothing more.
    return around(`${base.tex}^{${(exponent.inner ?? exponent).tex}}`, base, exponent);
  }
  function postfix(): Part {
    let part = primary();
    while (eat('!')) part = around(`${part.tex}!`, part);
    return part;
  }
  function primary(): Part {
    if (eat('(')) {
      const outer = commas;
      commas = 'thousands';
      const inner = expression();
      commas = outer;
      expect(')');
      return { tex: `\\left(${inner.tex}\\right)`, bars: inner.bars, inner };
    }
    const number = grouped() ?? match(/(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?/iy)?.[0];
    return number ? leaf(numberTex(number)) : named();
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
  function named(): Part {
    const word = match(/[a-z_][a-z0-9_]*/iy)?.[0];
    if (!word) throw new Error('Unexpected input');
    const name = word.toLowerCase();
    if (Object.hasOwn(TEX_CONSTANTS, name)) return leaf(TEX_CONSTANTS[name]);
    const operator = OPERATOR_NAMES.has(name) ? `\\operatorname{${name}}` : undefined;
    const head = Object.hasOwn(TEX_FUNCTIONS, name) ? TEX_FUNCTIONS[name] : operator;
    if (!head && !Object.hasOwn(WRAPPED, name)) throw new Error(`Unknown name ${word}`);
    expect('(');
    const list = args(commasIn(name));
    const [least, most] = Object.hasOwn(ARITY, name) ? ARITY[name] : [1, 1];
    if (list.length < least || list.length > most) throw new Error(`Wrong number of arguments for ${name}`);
    const inside = list.map((part) => part.tex).join(', ');
    if (!head) return around(`${WRAPPED[name][0]}${inside}${WRAPPED[name][1]}`, ...list);
    return around(`${head}\\left(${inside}\\right)`, ...list);
  }
  function args(mode: Commas): Part[] {
    const list: Part[] = [];
    if (eat(')')) return list;
    const outer = commas;
    commas = mode;
    do list.push(expression());
    while (eat(','));
    commas = outer;
    expect(')');
    return list;
  }

  const { tex } = expression();
  if (at < src.trimEnd().length) throw new Error('Unexpected input');
  return tex;
}

/** A number as written: braces keep TeX from spacing a thousands comma, and an exponent's sign from being a minus. */
function numberTex(number: string): string {
  return number.replace(/,/g, '{,}').replace(/e([+-]?)(\d+)$/i, (_, sign, digits) => {
    return `\\mathrm{e}${sign ? `{${sign}}` : ''}${digits}`;
  });
}

/** The characters TeX reads as commands in text, each written as itself. */
const TEX_ESCAPES: Record<string, string> = {
  '\\': '\\textbackslash{}',
  '^': '\\^{}',
  '~': '\\~{}',
};
const escapeTex = (text: string) => text.replace(/[\\{}$&#^_%~]/g, (c) => TEX_ESCAPES[c] ?? `\\${c}`);

/** A result as a card draws it: `≈` stands before one the calculator rounded, and any other is the very value. */
export const calcResult = (result: string): { sign: '=' | '≈'; value: string } =>
  result.startsWith('≈ ') ? { sign: '≈', value: result.slice(2) } : { sign: '=', value: result };

/**
 * A calculator expression as TeX, for KaTeX on the page and latexToUnicode in the terminal. One evaluate() would
 * refuse is returned whole as text, escaped so that nothing in it runs as a command.
 */
export function calcTex(expression: string): string {
  try {
    return toTex(expression);
  } catch {
    return `\\text{${escapeTex(plainLabel(expression, Number.POSITIVE_INFINITY))}}`;
  }
}
