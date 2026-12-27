import { describe, expect, it } from 'vitest';
import { latexToUnicode } from '../src/util/latex';

/*
 * A formula drawn on one line can read as another one: a/bc for (a/b)c, nlog n for n log n. So random formulas are
 * worked out twice: from what they are made of, and from their drawing, read as a person reads plain text. The two
 * values must agree.
 */

type Formula =
  | { is: 'number' | 'letter'; text: string }
  | { is: 'sum' | 'product'; parts: Formula[]; between: string }
  | { is: 'minus' | 'root' | 'bar' | 'star' | 'size'; of: Formula }
  | { is: 'fraction' | 'power' | 'nth root'; of: Formula; by: Formula }
  | { is: 'call'; name: string; of: Formula };
type Is = Formula['is'];

const LETTERS: Record<string, number> = { a: 1.7, b: 2.3, x: 1.3, y: 3.1, n: 2.9, q: 1.9, α: 0.8, π: Math.PI };
const TEX: Record<string, string> = { α: '\\alpha ', π: '\\pi ' };
// Any functions do for these, as long as another reading of a formula has another value.
const bar = (v: number) => v * 1.37 + 0.71;
const star = (v: number) => v * 0.83 - 1.19;
const CALLS: Record<string, (v: number) => number> = {
  sin: (v) => Math.cbrt(v) + 0.31,
  log: (v) => Math.cbrt(v) * 1.7 - 0.43,
  ln: (v) => Math.cbrt(v) * 2.3 + 0.57,
};
/** A power or root of the size, marked when the base is negative, so that every formula has a value. */
const power = (v: number, by: number) => Math.abs(v) ** by * (v < 0 ? -1.01 : 1);

function value(f: Formula): number {
  switch (f.is) {
    case 'number':
      return Number(f.text);
    case 'letter':
      return LETTERS[f.text];
    case 'sum':
      return f.parts.map(value).reduce((a, b) => (f.between.includes('-') ? a - b : a + b));
    case 'product':
      return f.parts.map(value).reduce((a, b) => a * b);
    case 'minus':
      return -value(f.of);
    case 'root':
      return power(value(f.of), 1 / 2);
    case 'bar':
      return bar(value(f.of));
    case 'star':
      return star(value(f.of));
    case 'size':
      return Math.abs(value(f.of));
    case 'fraction':
      return value(f.of) / value(f.by);
    case 'power':
      return power(value(f.of), value(f.by));
    case 'nth root':
      return power(value(f.of), 1 / value(f.by));
    case 'call':
      return CALLS[f.name](value(f.of));
  }
}

const FACTORS: Is[] = ['number', 'letter', 'root', 'nth root', 'bar', 'star', 'size', 'fraction', 'power'];

/** The formula in LaTeX, with parentheses only where it needs them once it is typeset. */
function tex(f: Formula): string {
  /** A part as it is when it is one of `bare`, otherwise in parentheses. */
  const part = (p: Formula, bare: Is[]) => (bare.includes(p.is) ? tex(p) : `(${tex(p)})`);
  switch (f.is) {
    case 'number':
      return f.text;
    case 'letter':
      return TEX[f.text] ?? f.text;
    case 'sum':
      return f.parts.map((p) => part(p, [...FACTORS, 'product', 'call'])).join(f.between);
    case 'product':
      return f.parts.map((p, i) => factor(p, i, f.parts.length)).join(f.between);
    case 'minus':
      return `-${part(f.of, [...FACTORS, 'product', 'call'])}`;
    case 'root':
      return `\\sqrt{${tex(f.of)}}`;
    case 'bar':
      return `\\bar{${tex(f.of)}}`;
    case 'star':
      return `${part(f.of, ['letter'])}^*`;
    case 'size':
      return `|${tex(f.of)}|`;
    case 'fraction':
      return `\\frac{${tex(f.of)}}{${tex(f.by)}}`;
    case 'power':
      return `${part(f.of, ['number', 'letter', 'root', 'nth root', 'size'])}^{${tex(f.by)}}`;
    case 'nth root':
      return `\\sqrt[${tex(f.by)}]{${tex(f.of)}}`;
    case 'call':
      return `\\${f.name} ${part(f.of, ['number', 'letter', 'root', 'nth root', 'bar', 'size', 'fraction'])}`;
  }
}

function factor(p: Formula, at: number, count: number): string {
  // What follows a call would belong to it, so a call that isn't last needs parentheses.
  const bare = FACTORS.includes(p.is) || (p.is === 'call' && at === count - 1);
  const text = bare ? tex(p) : `(${tex(p)})`;
  // Two numbers side by side are one number, and 2 1/2 is a sum.
  const joins = /^(?:\\bar\{)?\d/.test(text) || (p.is === 'fraction' && p.of.is === 'number' && p.by.is === 'number');
  return at && joins ? `\\cdot ${text}` : text;
}

const RAISED = '⁰¹²³⁴⁵⁶⁷⁸⁹⁺⁻⁽⁾ᵃᵇⁿˣʸᵅˢⁱˡᵒᵍʳ';
const PLAIN = '0123456789+-()abnxyαsilogr';
const OVERLINE = '\u0305';
const MACRON = '\u0304';

/** The value of a drawing as a person reads it: side by side binds before a slash. Throws at what can't be read. */
function read(drawing: string): number {
  const s = drawing.normalize('NFD');
  let at = 0;
  let inSize = false;
  const fail = (why: string): never => {
    throw new Error(`${why} at ${at}`);
  };
  const spaces = () => {
    while (s[at] === ' ') at++;
  };
  const take = (text: string) => {
    if (!s.startsWith(text, at)) return false;
    at += text.length;
    return true;
  };
  const isOverlined = () => s[at + 1] === OVERLINE;
  const minus = () => !isOverlined() && take('-');
  const close = (text: string, v: number) => (take(text) ? v : fail(`no ${text}`));
  const isRaised = () => at < s.length && RAISED.includes(s[at]);
  const raised = () => {
    let text = '';
    while (isRaised()) text += PLAIN[RAISED.indexOf(s[at++])];
    return text;
  };

  function sum(): number {
    spaces();
    let v = minus() ? -term() : term();
    for (;;) {
      spaces();
      if (take('+')) v += term();
      else if (take('-')) v -= term();
      else return v;
    }
  }
  function term(): number {
    let v = product();
    for (;;) {
      spaces();
      if (take('/')) v /= minus() ? -product() : product();
      else if (take('·')) v *= product();
      else return v;
    }
  }
  const startsFactor = () => {
    spaces();
    return at < s.length && (isOverlined() || /[\d(√a-zαπ]/.test(s[at]) || (s[at] === '|' && !inSize) || isRaised());
  };
  function product(): number {
    if (!startsFactor()) fail('no factor');
    let v = factorOf();
    while (startsFactor()) v *= factorOf();
    return v;
  }
  function factorOf(): number {
    if (isOverlined()) return scripts(bar(read(overlined())));
    const name = /^[a-z]+/.exec(s.slice(at))?.[0] ?? '';
    if (take('bar(')) return scripts(bar(grouped(')', false)));
    if (CALLS[name]) {
      at += name.length;
      spaces();
      return CALLS[name](s[at] === '(' ? atom() : factorOf());
    }
    if (Object.keys(CALLS).some((call) => name.includes(call))) fail(`${name} is no name`);
    const index = raised();
    if (take('√')) return power(under(), 1 / (index ? read(index) : 2));
    return index ? fail('a power of nothing') : scripts(atom());
  }
  /** What a root sign covers: parentheses, or one number or letter. */
  function under(): number {
    const v = atom();
    return isRaised() || s[at] === '^' ? fail('a power of the root or of what is in it') : v;
  }
  function scripts(base: number): number {
    if (take('^*')) return star(base);
    if (s[at] === '*') {
      at++;
      if (s[at] === '-') fail('times or star');
      return startsFactor() ? base * factorOf() : star(base);
    }
    if (take('^(')) return power(base, close(')', sum()));
    if (take('^')) return power(base, atom());
    const by = raised();
    if (by && s[at] === '√') fail('a power or an index');
    return by ? power(base, read(by)) : base;
  }
  function atom(): number {
    if (isOverlined()) return bar(read(overlined()));
    if (take('(')) return grouped(')', false);
    if (take('|')) return Math.abs(grouped('|', true));
    const text = /^(?:\d+|[a-zαπ])/.exec(s.slice(at))?.[0] ?? fail('nothing to read');
    at += text.length;
    const v = LETTERS[text] ?? Number(text);
    return take(MACRON) ? bar(v) : v;
  }
  function grouped(end: string, size: boolean): number {
    const outer = inSize;
    inSize = size;
    const v = close(end, sum());
    inSize = outer;
    return v;
  }
  function overlined(): string {
    let text = '';
    for (; s[at + 1] === OVERLINE; at += 2) text += s[at];
    return text;
  }

  const v = sum();
  return at < s.length ? fail('more') : v;
}

/** Numbers below `n`, the same on every run (Mulberry32). */
function random(seed: number) {
  let state = seed;
  return (n: number) => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) % n;
  };
}

/** A random formula at most `depth` deep. */
function grow(rnd: (n: number) => number, depth: number, without: Is[] = []): Formula {
  const pick = <T>(all: readonly T[]): T => all[rnd(all.length)];
  const leaf = (): Formula =>
    rnd(3)
      ? { is: 'letter', text: pick(Object.keys(LETTERS)) }
      : { is: 'number', text: pick(['2', '3', '5', '7', '12']) };
  if (depth === 0) return leaf();
  const all: Is[] = ['sum', 'product', 'product', 'minus', 'root', 'bar', 'star', 'size', 'fraction', 'power', 'call'];
  const is = pick([...all, 'fraction', 'nth root'] as const);
  // A bar in a bar, or a size in a size, is as hard to read when it is typeset.
  if (without.includes(is)) return leaf();
  const inner = is === 'bar' || is === 'size' ? [...without, is] : without;
  const of = () => grow(rnd, depth - 1, inner);
  switch (is) {
    case 'sum':
      return { is, parts: [of(), of()], between: pick(['+', '-', ' + ', ' - ']) };
    case 'product':
      return { is, parts: Array.from({ length: 2 + rnd(2) }, of), between: pick(['', '', ' ']) };
    case 'fraction':
      return { is, of: of(), by: of() };
    case 'power':
      return { is, of: of(), by: rnd(2) ? { is: 'number', text: '2' } : of() };
    case 'nth root':
      return {
        is,
        of: of(),
        by: pick([{ is: 'number', text: '3' }, { is: 'letter', text: 'n' }, leaf()] as Formula[]),
      };
    case 'call':
      return { is, name: pick(Object.keys(CALLS)), of: of() };
    default:
      return { is, of: of() } as Formula;
  }
}

describe('the drawing of a formula', () => {
  it('has the value of the formula', () => {
    const rnd = random(499);
    const wrong = new Map<string, string>();
    for (let i = 0; i < 20_000; i++) {
      const formula = grow(rnd, 1 + rnd(3));
      const want = value(formula);
      if (!Number.isFinite(want)) continue;
      const source = tex(formula);
      const drawing = latexToUnicode(source);
      let got: number | string;
      try {
        got = read(drawing);
      } catch (e) {
        got = (e as Error).message;
      }
      if (typeof got === 'string' || Math.abs(got - want) > 1e-9 * Math.max(1, Math.abs(want)))
        wrong.set(source, `${drawing}  (${typeof got === 'string' ? got : 'another value'})`);
    }
    const shortest = [...wrong].sort((a, b) => a[0].length - b[0].length).slice(0, 20);
    expect(shortest.map(([source, drawing]) => `${source}  is drawn  ${drawing}`)).toEqual([]);
  });
});
