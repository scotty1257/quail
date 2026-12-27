/**
 * LaTeX math as plain Unicode, for the terminal, which can't typeset, and for a copied table's cells. It covers what
 * models write in answers (Greek, operators and relations, scripts, fractions, roots, blackboard letters, text and font
 * commands) closely enough to read; anything it doesn't know comes out as its name without the backslash rather than
 * failing. Where LaTeX shows by position what belongs together (under a root, below a fraction bar), it adds
 * parentheses: a formula may come out longer than it was written, but it should not read as another one. The web and
 * desktop client typesets the same source with KaTeX instead (web/src/math.tsx).
 */

const GREEK: Record<string, string> = {
  alpha: 'α',
  beta: 'β',
  gamma: 'γ',
  delta: 'δ',
  epsilon: 'ϵ',
  varepsilon: 'ε',
  zeta: 'ζ',
  eta: 'η',
  theta: 'θ',
  vartheta: 'ϑ',
  iota: 'ι',
  kappa: 'κ',
  lambda: 'λ',
  mu: 'μ',
  nu: 'ν',
  xi: 'ξ',
  omicron: 'ο',
  pi: 'π',
  varpi: 'ϖ',
  rho: 'ρ',
  varrho: 'ϱ',
  sigma: 'σ',
  varsigma: 'ς',
  tau: 'τ',
  upsilon: 'υ',
  phi: 'ϕ',
  varphi: 'φ',
  chi: 'χ',
  psi: 'ψ',
  omega: 'ω',
  Gamma: 'Γ',
  Delta: 'Δ',
  Theta: 'Θ',
  Lambda: 'Λ',
  Xi: 'Ξ',
  Pi: 'Π',
  Sigma: 'Σ',
  Upsilon: 'Υ',
  Phi: 'Φ',
  Psi: 'Ψ',
  Omega: 'Ω',
};

/** Symbols drawn as they are, tight against their neighbours. */
const SYMBOLS: Record<string, string> = {
  ...GREEK,
  infty: '∞',
  partial: '∂',
  nabla: '∇',
  forall: '∀',
  exists: '∃',
  nexists: '∄',
  top: '⊤',
  bot: '⊥',
  emptyset: '∅',
  varnothing: '∅',
  neg: '¬',
  lnot: '¬',
  sum: '∑',
  prod: '∏',
  coprod: '∐',
  bigcup: '⋃',
  bigcap: '⋂',
  int: '∫',
  iint: '∬',
  iiint: '∭',
  oint: '∮',
  cdots: '⋯',
  ldots: '…',
  dots: '…',
  vdots: '⋮',
  ddots: '⋱',
  prime: '′',
  degree: '°',
  hbar: 'ℏ',
  ell: 'ℓ',
  Re: 'ℜ',
  Im: 'ℑ',
  aleph: 'ℵ',
  angle: '∠',
  triangle: '△',
  square: '□',
  langle: '⟨',
  rangle: '⟩',
  lfloor: '⌊',
  rfloor: '⌋',
  lceil: '⌈',
  rceil: '⌉',
  vert: '|',
  lvert: '|',
  rvert: '|',
  Vert: '‖',
  lVert: '‖',
  rVert: '‖',
  backslash: '\\',
  checkmark: '✓',
  dagger: '†',
  circ: '∘',
  bullet: '•',
  star: '⋆',
  ast: '∗',
  lbrace: '{',
  rbrace: '}',
};

/** Binary operators, relations and arrows: drawn with a space either side, as LaTeX spaces them. */
const SPACED: Record<string, string> = {
  cdot: '·',
  times: '×',
  div: '÷',
  pm: '±',
  mp: '∓',
  le: '≤',
  leq: '≤',
  leqslant: '⩽',
  ge: '≥',
  geq: '≥',
  geqslant: '⩾',
  ne: '≠',
  neq: '≠',
  approx: '≈',
  sim: '∼',
  simeq: '≃',
  cong: '≅',
  equiv: '≡',
  propto: '∝',
  ll: '≪',
  gg: '≫',
  to: '→',
  rightarrow: '→',
  leftarrow: '←',
  gets: '←',
  leftrightarrow: '↔',
  Rightarrow: '⇒',
  Leftarrow: '⇐',
  Leftrightarrow: '⇔',
  implies: '⟹',
  impliedby: '⟸',
  iff: '⟺',
  mapsto: '↦',
  longrightarrow: '⟶',
  longleftarrow: '⟵',
  uparrow: '↑',
  downarrow: '↓',
  in: '∈',
  notin: '∉',
  ni: '∋',
  subset: '⊂',
  subseteq: '⊆',
  supset: '⊃',
  supseteq: '⊇',
  cup: '∪',
  cap: '∩',
  setminus: '∖',
  land: '∧',
  wedge: '∧',
  lor: '∨',
  vee: '∨',
  oplus: '⊕',
  otimes: '⊗',
  perp: '⊥',
  parallel: '∥',
  mid: '|',
  nmid: '∤',
  nparallel: '∦',
  models: '⊨',
  vdash: '⊢',
  therefore: '∴',
  because: '∵',
};

const SUPERSCRIPT: Record<string, string> = {
  '0': '⁰',
  '1': '¹',
  '2': '²',
  '3': '³',
  '4': '⁴',
  '5': '⁵',
  '6': '⁶',
  '7': '⁷',
  '8': '⁸',
  '9': '⁹',
  '+': '⁺',
  '-': '⁻',
  '−': '⁻',
  '=': '⁼',
  '(': '⁽',
  ')': '⁾',
  a: 'ᵃ',
  b: 'ᵇ',
  c: 'ᶜ',
  d: 'ᵈ',
  e: 'ᵉ',
  f: 'ᶠ',
  g: 'ᵍ',
  h: 'ʰ',
  i: 'ⁱ',
  j: 'ʲ',
  k: 'ᵏ',
  l: 'ˡ',
  m: 'ᵐ',
  n: 'ⁿ',
  o: 'ᵒ',
  p: 'ᵖ',
  r: 'ʳ',
  s: 'ˢ',
  t: 'ᵗ',
  u: 'ᵘ',
  v: 'ᵛ',
  w: 'ʷ',
  x: 'ˣ',
  y: 'ʸ',
  z: 'ᶻ',
  A: 'ᴬ',
  B: 'ᴮ',
  D: 'ᴰ',
  E: 'ᴱ',
  G: 'ᴳ',
  H: 'ᴴ',
  I: 'ᴵ',
  J: 'ᴶ',
  K: 'ᴷ',
  L: 'ᴸ',
  M: 'ᴹ',
  N: 'ᴺ',
  O: 'ᴼ',
  P: 'ᴾ',
  R: 'ᴿ',
  T: 'ᵀ',
  U: 'ᵁ',
  V: 'ⱽ',
  W: 'ᵂ',
  α: 'ᵅ',
  β: 'ᵝ',
  γ: 'ᵞ',
  δ: 'ᵟ',
  φ: 'ᵠ',
  ϕ: 'ᵠ',
  χ: 'ᵡ',
  θ: 'ᶿ',
  '∘': '°',
  '′': '′',
  '⊤': 'ᵀ',
};

const SUBSCRIPT: Record<string, string> = {
  '0': '₀',
  '1': '₁',
  '2': '₂',
  '3': '₃',
  '4': '₄',
  '5': '₅',
  '6': '₆',
  '7': '₇',
  '8': '₈',
  '9': '₉',
  '+': '₊',
  '-': '₋',
  '−': '₋',
  '=': '₌',
  '(': '₍',
  ')': '₎',
  a: 'ₐ',
  e: 'ₑ',
  h: 'ₕ',
  i: 'ᵢ',
  j: 'ⱼ',
  k: 'ₖ',
  l: 'ₗ',
  m: 'ₘ',
  n: 'ₙ',
  o: 'ₒ',
  p: 'ₚ',
  r: 'ᵣ',
  s: 'ₛ',
  t: 'ₜ',
  u: 'ᵤ',
  v: 'ᵥ',
  x: 'ₓ',
  β: 'ᵦ',
  γ: 'ᵧ',
  ρ: 'ᵨ',
  φ: 'ᵩ',
  ϕ: 'ᵩ',
  χ: 'ᵪ',
};

const BLACKBOARD: Record<string, string> = {
  C: 'ℂ',
  H: 'ℍ',
  N: 'ℕ',
  P: 'ℙ',
  Q: 'ℚ',
  R: 'ℝ',
  Z: 'ℤ',
  E: '𝔼',
  F: '𝔽',
  '1': '𝟙',
};

/** A bar over a character, which joins the bars of its neighbours. */
const BAR = '\u0305';

/** Combining marks for accents, drawn over the letter before them (see accent). */
const ACCENTS: Record<string, string> = {
  hat: '\u0302',
  widehat: '\u0302',
  bar: '\u0304',
  overline: BAR,
  tilde: '\u0303',
  widetilde: '\u0303',
  vec: '\u20d7',
  dot: '\u0307',
  ddot: '\u0308',
};

/** `\not` before a relation: the negated symbol where Unicode has one, otherwise a combining slash. */
const NEGATED: Record<string, string> = {
  '=': '≠',
  '∈': '∉',
  '<': '≮',
  '>': '≯',
  '≤': '≰',
  '≥': '≱',
  '⊂': '⊄',
  '⊆': '⊈',
  '≡': '≢',
  '∼': '≁',
  '≈': '≉',
  '|': '∤',
};

/** Operators whose scope is everything after them, so a fraction there needs no parentheses. */
const BIG = new Set('sum prod coprod bigcup bigcap int iint iiint oint lim limsup liminf'.split(' '));

/** Functions LaTeX knows by name: `\sin{x}` is their argument in braces, not a command with one. */
const FUNCTIONS = new Set(
  (
    'sin cos tan cot sec csc arcsin arccos arctan sinh cosh tanh coth log ln lg exp det dim ker deg gcd hom arg ' +
    'max min sup inf argmax argmin Pr'
  ).split(' '),
);

/** The brackets of the matrix environments. */
const BRACKETS = new Map([
  ['pmatrix', ['(', ')']],
  ['bmatrix', ['[', ']']],
  ['Bmatrix', ['{', '}']],
  ['vmatrix', ['|', '|']],
  ['Vmatrix', ['‖', '‖']],
]);
/** Environments of rows and cells with no brackets of their own: they may stand in a pair of \left[ and \right]. */
const GRIDS = new Set(['matrix', 'smallmatrix', 'array', 'tabular']);

/** Commands known to take arguments and to have no drawing in text: always shown as a call, `cancel(x)`. */
const CALLED = new Set([
  'underbrace',
  'overbrace',
  'overset',
  'underset',
  'stackrel',
  'xrightarrow',
  'xleftarrow',
  'cancel',
  'bcancel',
  'xcancel',
]);

/** Commands whose argument is read as written: text inside math, where ^ and _ mean nothing. */
const TEXT = new Set(['text', 'textrm', 'textit', 'textbf', 'textsf', 'texttt', 'textnormal', 'mbox', 'emph', 'ce']);
/** Commands whose argument is math drawn as it is: a font or a box changes nothing in plain text. */
const UNWRAP = new Set([
  'mathrm',
  'mathit',
  'mathbf',
  'mathsf',
  'mathtt',
  'mathnormal',
  'mathcal',
  'mathscr',
  'mathfrak',
  'boldsymbol',
  'bm',
  'boxed',
  'underline',
]);
/** Commands that draw nothing: sizing and style switches, and \left and \right (their delimiter still draws). */
const SILENT = new Set([
  'left',
  'right',
  'middle',
  'big',
  'Big',
  'bigg',
  'Bigg',
  'bigl',
  'bigr',
  'Bigl',
  'Bigr',
  'biggl',
  'biggr',
  'Biggl',
  'Biggr',
  'displaystyle',
  'textstyle',
  'scriptstyle',
  'scriptscriptstyle',
  'limits',
  'nolimits',
  'nonumber',
  'notag',
  'hline',
]);
/** Commands that draw nothing and take one argument with them. */
const DROPPED = new Set(['label', 'phantom', 'hphantom', 'vphantom', 'vspace', 'color', 'end']);
const SPACES = new Set(['quad', 'qquad', 'space', 'enspace', 'thinspace', 'medspace', 'thickspace', 'hspace']);

/** Characters that make a fraction's part more than one term, so it needs parentheses. */
const OPERATOR = /[\s+\-−=<>±∓·×÷,/≤≥≠≈→]/;

/** One number, or one letter or symbol with its accents and subscripts: what a bare √ can stand in front of. */
const ATOM = `(?:\\d+(?:\\.\\d+)?|.\\p{M}*′*[${Object.values(SUBSCRIPT).join('')}]*)`;
const LONE_ATOM = new RegExp(`^${ATOM}$`, 'u');
/** A root and nothing else, with or without its index and its parentheses. */
const LONE_ROOT = new RegExp(`^[${Object.values(SUPERSCRIPT).join('')}]*√(?:${ATOM}|\\([^()]*\\))$`, 'u');
/** Text that ends in a small raised character, which would read as the index of a root right after it. */
const RAISED_END = new RegExp(`[${Object.values(SUPERSCRIPT).join('')}]$`, 'u');
/** Text that would read as going on from what comes before it: a sign, a root (³√y). */
const GOES_ON = new RegExp(`^[-−+±∓√${Object.values(SUPERSCRIPT).join('')}]`, 'u');
/** One letter or digit with its marks, and its subscript. */
const LETTER = new RegExp(`^(.\\p{M}*)([${Object.values(SUBSCRIPT).join('')}]*)$`, 'u');

/**
 * A drawn piece of a formula. What it reads as can depend on its neighbours (a/b before a c), so pieces are put
 * together by `join`. `apart` is the piece drawn so that it shows where it ends, when that is longer than `text`.
 */
interface Piece {
  kind: Kind;
  text: string;
  apart?: string;
  /** For a bar: whether it ends the size that an earlier one began. */
  closes?: boolean;
}

/**
 * `operator` is what LaTeX puts room around, `break` a wide space or a new line, `big` a sum, an integral or a limit,
 * `grid` the cells of an array without brackets, `function` a name or a call (sin, hat(xy)), `other` a letter, a digit
 * or anything drawn that stands for itself.
 */
type Kind =
  | 'fraction'
  | 'root'
  | 'script'
  | 'function'
  | 'big'
  | 'operator'
  | 'text'
  | 'grid'
  | 'space'
  | 'break'
  | 'other';

const other = (text: string): Piece => ({ kind: 'other', text });
const space = (text = ' '): Piece => ({ kind: 'space', text });

/** A cursor over the TeX being read. */
class Reader {
  at = 0;
  /** What ended the last cell read: the next cell, the next row or the end of the environment. */
  ended: 'cell' | 'row' | 'grid' = 'grid';
  constructor(readonly src: string) {}
  get done() {
    return this.at >= this.src.length;
  }
  peek() {
    return this.src[this.at] ?? '';
  }
  skipSpaces(): number {
    const from = this.at;
    while (/\s/.test(this.peek()) && !this.done) this.at++;
    return this.at - from;
  }
  /** Reads past `pattern` when it comes next; it must be sticky. */
  take(pattern: RegExp): boolean {
    pattern.lastIndex = this.at;
    const found = pattern.exec(this.src);
    if (found) this.at = pattern.lastIndex;
    return !!found;
  }
}

/**
 * `tex` as Unicode text: `x^2` → x², `a_{ij}` → aᵢⱼ, `\frac{a+b}{2}` → (a+b)/2, `\sqrt{x+1}` → √(x+1),
 * `\mathbb{R}` → ℝ. A superscript or subscript is drawn in Unicode only when every character of it has a form there,
 * otherwise as ^(…) or _(…). A matrix is written on one line, [a, b; c, d]. Elsewhere `\\` breaks the line, and
 * alignment marks (&) and environments are dropped. Never throws.
 */
export function latexToUnicode(tex: string): string {
  const raw = join(sequence(new Reader(tex), 'all'));
  return raw
    .split('\n')
    .map((line) =>
      line
        .replace(/[ \t]+/g, ' ')
        .replace(/([([{⟨]) /g, '$1')
        .replace(/ ([)\]}⟩])/g, '$1')
        .trim(),
    )
    .filter((line, i, all) => line !== '' || (i > 0 && i < all.length - 1))
    .join('\n');
}

const LINE_BREAK = /\\\\\*?(?:\[-?[\d.]+\s*[a-z]+\])?/y;
const END = /\\end\s*\{[^}]*\}?/y;
/** Plain TeX for a fraction and for a binomial of all that is in the group: {a \over b}, {n \choose k}. */
const OVER = /over(?![A-Za-z])/y;
const CHOOSE = /choose(?![A-Za-z])/y;

/** The pieces up to the end, up to the `}` that closes a group, or up to the end of a cell (which `ended` names). */
function sequence(r: Reader, until: 'all' | 'group' | 'cell'): Piece[] {
  const out: Piece[] = [];
  while (!r.done) {
    if (until === 'cell' && endOfCell(r)) return out;
    const c = r.peek();
    if (r.take(LINE_BREAK)) {
      out.push({ kind: 'break', text: '\n' });
      continue;
    }
    r.at++;
    if (c === '}') {
      if (until === 'group') return out;
    } else if (c === '{') out.push(...sequence(r, 'group'));
    else if (c === '^' || c === '_') {
      // x ^2 is x^2, but in x {}^2 the 2 stands on its own.
      if (/\s/.test(r.src[r.at - 2])) while (out[out.length - 1]?.kind === 'space') out.pop();
      out.push(script(c, argument(r)));
    } else if (c === '\\' && until === 'group' && r.take(OVER)) return [over(join(out), join(sequence(r, until)))];
    else if (c === '\\' && until === 'group' && r.take(CHOOSE)) return [choose(join(out), join(sequence(r, until)))];
    else if (c === '\\') out.push(...command(r));
    else if (c !== '&') out.push(character(c));
  }
  if (until === 'cell') r.ended = 'grid';
  return out;
}

function endOfCell(r: Reader): boolean {
  if (r.take(/&/y)) r.ended = 'cell';
  else if (r.take(LINE_BREAK)) r.ended = 'row';
  else if (r.take(END)) r.ended = 'grid';
  else return false;
  return true;
}

/** The cells of an environment, row by row, the reader just past its \begin. Rows with nothing in them are left out. */
function grid(r: Reader): string[][] {
  const rows: string[][] = [[]];
  do {
    const cell = join(sequence(r, 'cell'));
    rows[rows.length - 1].push(cell.replace(/\s+/g, ' ').trim());
    if (r.ended === 'row') rows.push([]);
  } while (r.ended !== 'grid');
  return rows.filter((row) => row.some((cell) => cell !== ''));
}

/** Rows on one line: `a, b; c, d`. */
const inline = (rows: string[][]) => rows.map((row) => row.join(', ')).join('; ');

function character(c: string): Piece {
  if (c === "'") return other('′');
  return c === '~' || /\s/.test(c) ? space(c === '~' ? ' ' : c) : other(c);
}

/** One argument: a braced group, a command, or a single character (`\frac12`). */
function pieces(r: Reader): Piece[] {
  r.skipSpaces();
  const c = r.peek();
  if (r.done || c === '}') return [];
  r.at++;
  if (c === '{') return sequence(r, 'group');
  return c === '\\' ? command(r, false) : [character(c)];
}

/** One argument, drawn. */
const argument = (r: Reader): string => join(pieces(r));

/** A piece's neighbour on one side, and whether they touch: no space is between them. */
interface Neighbour {
  piece: Piece;
  touching: boolean;
}

/** The nearest piece from `at` in steps of `step`, over spaces and pieces that draw nothing. */
function neighbour(all: Piece[], at: number, step: 1 | -1): Neighbour | undefined {
  let touching = true;
  for (let i = at + step; all[i]; i += step) {
    if (all[i].text === '') continue;
    if (all[i].kind !== 'space') return { piece: all[i], touching };
    touching = false;
  }
  return undefined;
}

/** Whether the piece before `at` is of a kind, under any scripts: the ∑ of ∑ᵢ₌₁, the log of log₂. */
function follows(kind: Kind, all: Piece[], at: number): boolean {
  let i = at - 1;
  while (all[i] && (all[i].kind === 'script' || all[i].kind === 'space' || all[i].text === '')) i--;
  return all[i]?.kind === kind;
}

/** Whether what comes after a piece is a factor of it, or something done to it (a power, a factorial). */
function isFactorAfter({ piece: { kind, text }, touching }: Neighbour): boolean {
  if (kind === 'text') return touching && /^[\p{L}\d]/u.test(text);
  if (kind === 'operator' || kind === 'break') return false;
  return kind !== 'other' || !(OPERATOR.test(text[0]) || /^[.;:)\]}⟩⌋⌉]/.test(text));
}

/** Whether what comes before a fraction is a factor of it, a function of it, or divided by it. */
const isFactorBefore = (before: Neighbour): boolean => /[/÷]\s*$/.test(before.piece.text) || multiplies(before);

/** Whether what comes before a piece multiplies it, or is a function of it. */
function multiplies({ piece: { kind, text, closes }, touching }: Neighbour): boolean {
  if (closes) return true;
  if (kind === 'text') return touching && /[\p{L}\d]$/u.test(text);
  if (kind === 'operator' || kind === 'break') return false;
  return kind !== 'other' || !(OPERATOR.test(text[text.length - 1]) || /[.;:([{⟨⌊⌈|‖]$/.test(text));
}

/** Pieces as one text, each drawn so that its neighbours can't be read as part of it. */
function join(all: Piece[]): string {
  const marked = withSizes(all);
  return marked.map((_, at) => drawn(marked, at)).join('');
}

/** The pieces, with each bar that ends a size marked: the second one of |x|, of ‖v‖. */
function withSizes(all: Piece[]): Piece[] {
  const open = new Set<string>();
  return all.map((piece) => {
    if (piece.text !== '|' && piece.text !== '‖') return piece;
    const closes = open.delete(piece.text);
    if (!closes) open.add(piece.text);
    return { ...piece, closes };
  });
}

function drawn(all: Piece[], at: number): string {
  const { kind, text, apart = text } = all[at];
  if (kind === 'space') return text;
  if (kind === 'fraction') return fraction(all, at);
  const before = neighbour(all, at, -1);
  // Cells inside brackets are a matrix; without them, rows under each other.
  if (kind === 'grid') return before && /[([{⟨|‖]$/.test(before.piece.text) ? apart : text;
  const after = neighbour(all, at, 1);
  if (kind === 'root') return rootAmong(all[at], before, after, follows('function', all, at));
  if (kind === 'script') return scriptBefore(all[at], after, follows('big', all, at));
  // n log n, not nlog n; -log n and (log n) show where the name starts. Two bars over letters are not one.
  const runsInto = isName(all[at]) ? before && multiplies(before) : text[1] === BAR && before?.piece.text.endsWith(BAR);
  const lead = before?.touching && runsInto ? ' ' : '';
  return lead + text + (kind === 'function' && after?.touching && runsOn(text, after.piece) ? ' ' : '');
}

/** Whether a piece starts with a name of letters, which run together with letters before it: sin, lim, hat(xy). */
const isName = ({ kind, text }: Piece): boolean => (kind === 'function' || kind === 'big') && /^\p{L}/u.test(text);

/** Whether a name runs together with what follows: sin x, not sinx; sin(x) and sin²x show where the name ends. */
const runsOn = (name: string, { kind, text }: Piece): boolean =>
  /\p{L}$/u.test(name) && (kind === 'other' || kind === 'text') && /^[\p{L}\d∞∂∇]/u.test(text);

/** A root next to what is before and after it, in parentheses where they would change what it covers. */
function rootAmong({ text, apart = text }: Piece, before?: Neighbour, after?: Neighbour, ofName = false): string {
  // An index would read as a power of what it touches: x³√y, |x|³√y.
  if (!text.startsWith('√') && before?.touching && isFactorBefore(before)) return `(${text})`;
  // log ((2a)^(1/n)), not log (2a)^(1/n).
  if (text.startsWith('(') && ofName) return `(${text})`;
  if (!after?.touching) return text;
  const next = after.piece;
  if (next.kind === 'script' || /^[!′%]/.test(next.text)) return `(${text})`;
  return next.kind !== 'root' && isFactorAfter(after) ? apart : text;
}

/** Whether the star at the end of a text would read as a times sign before what touches it: x*-1. */
const starAsTimes = (text: string, { piece, touching }: Neighbour): boolean =>
  touching && text.endsWith('*') && /^[-−+/]/.test(piece.text);

/** A script before what comes after it. */
function scriptBefore({ text, apart = text }: Piece, after: Neighbour | undefined, big: boolean): string {
  if (!after) return text;
  const { touching, piece: next } = after;
  // x* = 3, but x^* y and x^*-1, where a bare star is a times sign.
  if (text === '*') return isFactorAfter(after) || starAsTimes(text, after) ? apart : text;
  // A fraction after ∑ₙ^∞ gets a space of its own.
  if (!touching || (next.kind === 'fraction' && big)) return text;
  // x³ √y, not x³√y.
  if (next.kind === 'root' && RAISED_END.test(text)) return `${text} `;
  return isFactorAfter(after) ? apart : text;
}

/** A fraction, in parentheses next to a factor: (a/b)c, since a/bc has the c below the bar. */
function fraction(all: Piece[], at: number): string {
  const { text } = all[at];
  const before = neighbour(all, at, -1);
  const after = neighbour(all, at, 1);
  if (after && (isFactorAfter(after) || starAsTimes(text, after))) return `(${text})`;
  // 2 1/2 is a number, not a product.
  const mixed = /^\d+\/\d+$/.test(text) && before?.piece.kind === 'other' && /\d$/.test(before.piece.text);
  if (mixed || follows('big', all, at)) return before?.touching ? ` ${text}` : text;
  if (!before) return text;
  // -(-a/b), not --a/b.
  const signs = /^[-−]/.test(text) && /[-−+±∓·×]\s*$/.test(before.piece.text);
  return signs || isFactorBefore(before) ? `(${text})` : text;
}

/** A braced group as written, for text inside math; nested braces are kept balanced and then dropped. */
function verbatim(r: Reader): string {
  r.skipSpaces();
  if (r.peek() !== '{') return argument(r);
  r.at++;
  let depth = 1;
  let out = '';
  while (!r.done) {
    const c = r.peek();
    r.at++;
    if (c === '{') depth++;
    else if (c === '}') {
      if (--depth === 0) break;
    } else if (c === '\\' && r.src.startsWith('textbackslash', r.at)) {
      out += '\\';
      r.at += 'textbackslash'.length;
    } else if (c === '\\' && !r.done) {
      out += r.peek();
      r.at++;
    } else out += c;
  }
  return out;
}

/** An optional `[…]` argument, as for `\sqrt[3]{x}`. */
function optional(r: Reader): string | undefined {
  const from = r.at;
  r.skipSpaces();
  if (r.peek() !== '[') {
    r.at = from;
    return undefined;
  }
  const end = r.src.indexOf(']', r.at);
  if (end < 0) return undefined;
  const inner = r.src.slice(r.at + 1, end);
  r.at = end + 1;
  return join(sequence(new Reader(inner), 'all'));
}

/** Words in a script, which a script without spaces would run together: `sin x`, `n times`. */
const WORDS = /\p{L}{2}\s+[\p{L}\d]|[\p{L}\d]\s+\p{L}{2}/u;

/** A superscript or subscript in Unicode when every character has one; otherwise ^x or ^(…). */
function script(mark: '^' | '_', body: string): Piece {
  const map = mark === '^' ? SUPERSCRIPT : SUBSCRIPT;
  const tight = [...body.replace(/\s+/g, '')];
  const all = `${mark}(${body.replace(/\s+/g, ' ').trim()})`;
  if (tight.length === 0) return { kind: 'script', text: '' };
  if (mark === '^' && /^[*∗]$/.test(tight.join(''))) return { kind: 'script', text: '*', apart: '^*' };
  if (WORDS.test(body)) return { kind: 'script', text: all };
  if (tight.every((c) => map[c] !== undefined)) return { kind: 'script', text: tight.map((c) => map[c]).join('') };
  if (tight.length === 1) return { kind: 'script', text: `${mark}${tight[0]}`, apart: all };
  return { kind: 'script', text: all };
}

/** A fraction's part, in parentheses when it is more than one term or more than one factor with a root among them. */
function term(s: string): string {
  const t = s.replace(/\s+/g, ' ').trim();
  const single = !OPERATOR.test(t.replace(/^[-−]/, '')) && !t.includes('√');
  return single || LONE_ROOT.test(t) ? t : `(${t})`;
}

const over = (top: string, bottom: string): Piece => ({ kind: 'fraction', text: `${term(top)}/${term(bottom)}` });
const choose = (n: string, k: string): Piece => call('C', `${n.trim()}, ${k.trim()}`);
/** Something with a name of its own, drawn as a function of what it was given. */
const call = (name: string, given: string): Piece => ({ kind: 'function', text: `${name}(${given})` });

/** Whether one pair of parentheses holds all of `s`, so that it needs no second pair: `(x²)`, but not `(a)(b)`. */
function inParentheses(s: string): boolean {
  if (!s.startsWith('(') || !s.endsWith(')')) return false;
  let depth = 0;
  for (const c of s.slice(0, -1)) {
    if (c === '(') depth++;
    else if (c === ')' && --depth === 0) return false;
  }
  return true;
}

/** `\sqrt{…}`: the argument in parentheses unless it is one letter or number, since a bare √ doesn't show its end. */
function root(r: Reader): Piece {
  const index = optional(r)?.trim();
  const body = argument(r).replace(/\s+/g, ' ').trim();
  const small = index ? script('^', index) : undefined;
  const wrapped = inParentheses(body) ? body : `(${body})`;
  const held = LONE_ATOM.test(body) ? body : wrapped;
  // An index without small letters would read as a factor: y^(1/q), not q√y.
  if (index && small?.text.startsWith('^')) return { kind: 'root', text: `${held}^(1/${term(index)})` };
  const sign = `${small?.text ?? ''}√`;
  return { kind: 'root', text: sign + held, apart: sign + wrapped };
}

/** A command, the reader just past its backslash. `spacing` applies LaTeX's rule for the space that ends its name. */
function command(r: Reader, spacing = true): Piece[] {
  if (r.done) return [];
  if (!/[A-Za-z]/.test(r.peek())) return [symbol(r)];
  const start = r.at;
  while (/[A-Za-z]/.test(r.peek())) r.at++;
  const name = r.src.slice(start, r.at);
  const drawn = withArguments(name, r);
  if (drawn !== undefined) return drawn;
  const piece = SPACED[name] !== undefined ? operator(` ${SPACED[name]} `) : plain(name, r);
  return spacing ? [piece, space(endOfName(r, piece.text))] : [piece];
}

const operator = (text: string): Piece => ({ kind: 'operator', text });

/** A backslash and one non-letter: an escaped character or a space. */
function symbol(r: Reader): Piece {
  const c = r.peek();
  r.at++;
  if (c === '!') return space('');
  if (c === ',' || c === ';' || c === ':' || c === ' ' || c === '>') return space();
  return other(c === '|' ? '‖' : c);
}

/**
 * The space after a command's name only ends the name, as in LaTeX, when a letter or digit follows (`\pi r` is πr).
 * A word-like name (`\sin x`) keeps one space so it doesn't run into the next word; before anything else (`\alpha +
 * b`) the space stays.
 */
function endOfName(r: Reader, out: string): string {
  if (r.skipSpaces() === 0 || r.done || /[\^_]/.test(r.peek())) return '';
  if (!/[A-Za-z0-9]/.test(r.peek())) return ' ';
  return /[A-Za-z]$/.test(out) ? ' ' : '';
}

/** A command that draws as a symbol, nothing, or its own name. */
function plain(name: string, r: Reader): Piece {
  if (BIG.has(name)) return { kind: 'big', text: SYMBOLS[name] ?? name };
  if (SYMBOLS[name] !== undefined) return other(SYMBOLS[name]);
  if (FUNCTIONS.has(name)) return { kind: 'function', text: name };
  if (SPACES.has(name)) {
    if (name === 'hspace') argument(r);
    return name.endsWith('quad') ? { kind: 'break', text: ' ' } : space();
  }
  if (SILENT.has(name)) {
    if ((name === 'left' || name === 'right' || name === 'middle') && r.peek() === '.') r.at++;
    return space('');
  }
  return unknown(name, r);
}

/** A command quail doesn't draw: its name, and what it was given in parentheses, `foo(a, b)`, or a lone letter. */
function unknown(name: string, r: Reader): Piece {
  const given: string[] = [];
  while (r.peek() === '{') given.push(argument(r).trim());
  const all = given.join(', ');
  if (all === '') return { kind: 'function', text: name };
  return [...all].length === 1 && !CALLED.has(name) ? { kind: 'function', text: name + all } : call(name, all);
}

/** The commands that read arguments, drawn; undefined for any other command. */
function withArguments(name: string, r: Reader): Piece[] | undefined {
  if (name === 'frac' || name === 'dfrac' || name === 'tfrac' || name === 'cfrac') {
    const top = argument(r);
    return [over(top, argument(r))];
  }
  if (name === 'binom' || name === 'dbinom' || name === 'tbinom') {
    const n = argument(r);
    return [choose(n, argument(r))];
  }
  if (name === 'sqrt') return [root(r)];
  if (name === 'mathbb') return [other([...argument(r)].map((c) => BLACKBOARD[c] ?? c).join(''))];
  if (TEXT.has(name)) return [{ kind: 'text', text: verbatim(r) }];
  if (name === 'mathrm') return upright(pieces(r));
  if (UNWRAP.has(name)) return pieces(r);
  if (name === 'operatorname') {
    // The starred form only puts its limits underneath.
    r.take(/ *\*/y);
    return [{ kind: 'function', text: argument(r) }];
  }
  if (ACCENTS[name] !== undefined) return [accent(name, argument(r).trim())];
  if (name === 'not') {
    const next = argument(r).trim();
    return [operator(NEGATED[next] ?? `${next}\u0338`)];
  }
  if (name === 'textcolor') {
    argument(r);
    return pieces(r);
  }
  if (name === 'substack') {
    const lines = argument(r).split('\n');
    return [other(lines.map((line) => line.trim()).join(', '))];
  }
  if (name === 'begin') return environment(r);
  if (DROPPED.has(name)) {
    argument(r);
    return [];
  }
  if (name === 'tag') return [{ kind: 'text', text: ` (${verbatim(r)})` }];
  if (name === 'pmod') return [{ kind: 'text', text: ` (mod ${argument(r).trim()})` }];
  if (name === 'bmod' || name === 'mod') return [operator(' mod ')];
  if (name === 'colon') return [operator(': ')];
  return undefined;
}

/** What `\begin{…}` starts: a matrix or a grid of cells, read to its end; other environments only drop their name. */
function environment(r: Reader): Piece[] {
  const written = verbatim(r);
  const name = written.replace(/\*$/, '');
  if (name === 'array' || name === 'tabular') verbatim(r);
  const brackets = BRACKETS.get(name);
  if (brackets) {
    // \begin{bmatrix*}[r] says how its columns are aligned.
    if (written !== name) optional(r);
    const [open, close] = brackets;
    return [other(open + inline(grid(r)) + close)];
  }
  if (GRIDS.has(name)) {
    const rows = grid(r);
    return [{ kind: 'grid', text: rows.map((row) => row.join(' ')).join('\n'), apart: inline(rows) }];
  }
  // A case reads "x, if x > 0", whether or not its comma was written.
  if (name === 'cases') {
    const cases = grid(r).map((row) => row.join(', ').replace(/,, /g, ', '));
    return [other(cases.join('\n'))];
  }
  return [];
}

/** What `\mathrm` holds: a word is a name (rank, kg), which stands apart from its neighbours; a lone letter is not. */
function upright(held: Piece[]): Piece[] {
  const text = join(held);
  return /^\p{L}{2,}$/u.test(text) ? [{ kind: 'function', text }] : held;
}

/**
 * An accent over a letter, composed where Unicode has the accented letter (ȳ). Over several, a bar runs along all of
 * them; no other mark can, and on the last letter alone it would mean that letter, so its name is written: hat(xy).
 */
function accent(name: string, body: string): Piece {
  if (body === '') return space('');
  const [, letter, below] = LETTER.exec(body) ?? [];
  if (letter) return other((letter + ACCENTS[name]).normalize('NFC') + below);
  if (name !== 'bar' && name !== 'overline') return call(name.replace(/^wide/, ''), body);
  if (GOES_ON.test(body)) return call('bar', body);
  return other([...body].map((c) => c + BAR).join(''));
}
