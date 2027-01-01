/**
 * A calculator expression or a graph's formula as TeX, for their cards (src/interaction/card.ts): KaTeX typesets it
 * on the page and latexToUnicode writes it as one line in the terminal. Front-end-neutral, because the page imports it.
 */

import { type BinaryOp, type FormulaNode, parseFormula } from './formula';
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
const TEX_CONSTANTS: Record<string, string> = { pi: '\\pi', tau: '\\tau', e: 'e' };
/** The signs TeX has a command for. */
const SIGNS: Partial<Record<BinaryOp, string>> = { '*': '\\times', '%': '\\bmod' };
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
 * A formula as TeX. A screen has no room for a fraction in an exponent, so one there (`inline`) is written with its
 * sign.
 */
export function formulaTex(formula: FormulaNode): string {
  return partOf(formula, false).tex;
}

function partOf(node: FormulaNode, inline: boolean): Part {
  switch (node.kind) {
    case 'number':
      return leaf(numberTex(node.text));
    case 'constant':
      return leaf(TEX_CONSTANTS[node.name]);
    case 'x':
      return leaf('x');
    case 'group': {
      const inner = partOf(node.inner, inline);
      return { tex: `\\left(${inner.tex}\\right)`, bars: inner.bars, inner };
    }
    case 'signed': {
      const of = partOf(node.of, inline);
      return around(`${node.sign}${of.tex}`, of);
    }
    case 'factorial': {
      const of = partOf(node.of, inline);
      return around(`${of.tex}!`, of);
    }
    case 'power': {
      const [base, exponent] = [partOf(node.base, inline), partOf(node.exponent, true)];
      // The superscript groups its exponent, so parentheses written round it say nothing more.
      return around(`${base.tex}^{${(exponent.inner ?? exponent).tex}}`, base, exponent);
    }
    case 'binary':
      return joined(node.op, partOf(node.left, inline), partOf(node.right, inline), inline);
    case 'call':
      return called(
        node.name,
        node.args.map((arg) => partOf(arg, inline)),
      );
  }
}

function joined(op: BinaryOp, left: Part, right: Part, inline: boolean): Part {
  if (op === '/' || op === '÷') return divided(left, right, op === '/' ? '/' : '\\div', inline);
  // A command's name runs on into a letter after it, as \pi x would without its space.
  if (op === 'juxtaposed')
    return around(`${left.tex}${/\\[a-z]+$/i.test(left.tex) ? ' ' : ''}${right.tex}`, left, right);
  return around(`${left.tex} ${SIGNS[op] ?? op} ${right.tex}`, left, right);
}

function called(name: string, args: Part[]): Part {
  const inside = args.map((part) => part.tex).join(', ');
  if (Object.hasOwn(WRAPPED, name)) return around(`${WRAPPED[name][0]}${inside}${WRAPPED[name][1]}`, ...args);
  return around(`${TEX_FUNCTIONS[name] ?? `\\operatorname{${name}}`}\\left(${inside}\\right)`, ...args);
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
    return formulaTex(parseFormula(expression));
  } catch {
    return `\\text{${escapeTex(plainLabel(expression, Number.POSITIVE_INFINITY))}}`;
  }
}
