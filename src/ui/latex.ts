/**
 * LaTeX math as plain Unicode, for the terminal, which can't typeset. It covers what models write in answers (Greek,
 * operators and relations, scripts, fractions, roots, blackboard letters, text and font commands) closely enough to
 * read; anything it doesn't know comes out as its name without the backslash rather than failing. The web and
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
  emptyset: '∅',
  varnothing: '∅',
  neg: '¬',
  lnot: '¬',
  sum: '∑',
  prod: '∏',
  coprod: '∐',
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
  models: '⊨',
  vdash: '⊢',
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
  '*': '*',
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

/** Combining marks for accents, drawn over the letter before them. */
const ACCENTS: Record<string, string> = {
  hat: '\u0302',
  widehat: '\u0302',
  bar: '\u0304',
  overline: '\u0305',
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

/** Commands whose argument is read as written: text inside math, where ^ and _ mean nothing. */
const TEXT = new Set(['text', 'textrm', 'textit', 'textbf', 'textsf', 'texttt', 'textnormal', 'mbox', 'emph']);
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
  'operatorname',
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
]);
/** Commands that draw nothing and take one argument with them. */
const DROPPED = new Set(['label', 'phantom', 'hphantom', 'vphantom', 'vspace', 'color', 'end']);
const SPACES = new Set(['quad', 'qquad', 'space', 'enspace', 'thinspace', 'medspace', 'thickspace', 'hspace']);

/** Characters that make a fraction's part or a root's argument more than one term, so it needs parentheses. */
const OPERATOR = /[\s+\-−=<>±∓·×÷,/≤≥≠≈→]/;

/** A cursor over the TeX being read. */
class Reader {
  at = 0;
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
}

/**
 * `tex` as Unicode text: `x^2` → x², `a_{ij}` → aᵢⱼ, `\frac{a+b}{2}` → (a+b)/2, `\sqrt{x+1}` → √(x+1),
 * `\mathbb{R}` → ℝ. A superscript or subscript is drawn in Unicode only when every character of it has a form there,
 * otherwise as ^(…) or _(…). `\\` breaks the line; alignment marks (&) and environments are dropped. Never throws.
 */
export function latexToUnicode(tex: string): string {
  const raw = sequence(new Reader(tex), false);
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

/** Everything up to the end, or up to the `}` that closes the group when `inGroup`. */
function sequence(r: Reader, inGroup: boolean): string {
  let out = '';
  while (!r.done) {
    const c = r.peek();
    if (c === '}') {
      r.at++;
      if (inGroup) return out;
      continue;
    }
    r.at++;
    if (c === '{') out += sequence(r, true);
    else if (c === '^' || c === '_') out += script(c, argument(r));
    else if (c === '\\') out += command(r);
    else if (c === '&') continue;
    else if (c === "'") out += '′';
    else if (c === '~') out += ' ';
    else out += c;
  }
  return out;
}

/** One argument: a braced group, a command, or a single character (`\frac12`). */
function argument(r: Reader): string {
  r.skipSpaces();
  if (r.done) return '';
  const c = r.peek();
  r.at++;
  if (c === '{') return sequence(r, true);
  if (c === '\\') return command(r, false);
  if (c === '}') {
    r.at--;
    return '';
  }
  return c;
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
  return sequence(new Reader(inner), false);
}

/** A superscript or subscript in Unicode when every character has one; otherwise ^x or ^(…). */
function script(mark: '^' | '_', body: string): string {
  const map = mark === '^' ? SUPERSCRIPT : SUBSCRIPT;
  const tight = [...body.replace(/\s+/g, '')];
  if (tight.length === 0) return '';
  if (tight.every((c) => map[c] !== undefined)) return tight.map((c) => map[c]).join('');
  if (tight.length === 1) return `${mark}${tight[0]}`;
  return `${mark}(${body.replace(/\s+/g, ' ').trim()})`;
}

/** A fraction's part or a root's argument, in parentheses when it is more than one term. */
function term(s: string): string {
  const t = s.replace(/\s+/g, ' ').trim();
  return OPERATOR.test(t.replace(/^[-−]/, '')) ? `(${t})` : t;
}

/** The raised characters a root's argument can hold; the prime and the asterisk are marks, not powers. */
const RAISED = new Set(Object.values(SUPERSCRIPT).filter((c) => c !== '*' && c !== '′'));

/** A raised root index, as in ³√: a mark of the root's, not a power of anything. */
const ROOT_INDEX = new RegExp(`(?<![\\p{L}\\p{N})])[${[...RAISED].join('')}]+(?=√)`, 'gu');

/** Whether text has a factorial or a power of its own, outside any parentheses in it. */
function hasFactorialOrPower(t: string): boolean {
  let outside = t.replace(ROOT_INDEX, '');
  // Innermost first, until no group is left: what a group holds is already kept together by it.
  for (let last = ''; last !== outside; ) {
    last = outside;
    outside = outside.replace(/\([^()]*\)/g, '');
  }
  return [...outside].some((c) => c === '!' || c === '^' || RAISED.has(c));
}

/**
 * A root's argument. One with a factorial or a power in it takes parentheses too: √4! is the root of 4 then its
 * factorial, and √x²y could be the root of x alone, so the root of the whole has to say so.
 */
function radicand(s: string): string {
  const t = term(s);
  return hasFactorialOrPower(t) ? `(${t})` : t;
}

/** A command, the reader just past its backslash. `spacing` applies LaTeX's rule for the space that ends its name. */
function command(r: Reader, spacing = true): string {
  if (r.done) return '';
  if (!/[A-Za-z]/.test(r.peek())) return symbol(r);
  const start = r.at;
  while (/[A-Za-z]/.test(r.peek())) r.at++;
  const name = r.src.slice(start, r.at);
  const drawn = withArguments(name, r);
  if (drawn !== undefined) return drawn;
  const out = SPACED[name] !== undefined ? ` ${SPACED[name]} ` : plain(name, r);
  return spacing ? out + endOfName(r, out) : out;
}

/** A backslash and one non-letter: an escaped character, a space, or a line break. */
function symbol(r: Reader): string {
  const c = r.peek();
  r.at++;
  if (c === '\\') return '\n';
  if (c === '!') return '';
  if (c === ',' || c === ';' || c === ':' || c === ' ' || c === '>') return ' ';
  if (c === '|') return '‖';
  return c;
}

/**
 * The space after a command's name only ends the name, as in LaTeX, when a letter or digit follows (`\pi r` is πr).
 * A word-like name (`\sin x`) keeps one space so it doesn't run into the next word; before anything else (`\alpha +
 * b`) the space stays.
 */
function endOfName(r: Reader, out: string): string {
  if (r.skipSpaces() === 0 || r.done) return '';
  if (!/[A-Za-z0-9]/.test(r.peek())) return ' ';
  return /[A-Za-z]$/.test(out) ? ' ' : '';
}

/** A command that draws as a symbol, nothing, or its own name. */
function plain(name: string, r: Reader): string {
  if (SYMBOLS[name] !== undefined) return SYMBOLS[name];
  if (SPACES.has(name)) {
    if (name === 'hspace') argument(r);
    return ' ';
  }
  if (SILENT.has(name)) {
    if ((name === 'left' || name === 'right' || name === 'middle') && r.peek() === '.') r.at++;
    return '';
  }
  return name;
}

/** The commands that read arguments, drawn; undefined for any other command. */
function withArguments(name: string, r: Reader): string | undefined {
  if (name === 'frac' || name === 'dfrac' || name === 'tfrac' || name === 'cfrac') {
    const top = argument(r);
    return `${term(top)}/${term(argument(r))}`;
  }
  if (name === 'binom' || name === 'dbinom' || name === 'tbinom') {
    const n = argument(r);
    return `C(${n.trim()}, ${argument(r).trim()})`;
  }
  if (name === 'sqrt') {
    const index = optional(r);
    const root = index === undefined ? '' : script('^', index).replace(/^\^/, '');
    return `${root}√${radicand(argument(r))}`;
  }
  if (name === 'mathbb') return [...argument(r)].map((c) => BLACKBOARD[c] ?? c).join('');
  if (TEXT.has(name)) return verbatim(r);
  if (UNWRAP.has(name)) return argument(r);
  if (ACCENTS[name] !== undefined) return accent(argument(r).trim(), ACCENTS[name]);
  if (name === 'not') {
    const next = argument(r).trim();
    return NEGATED[next] ?? `${next}\u0338`;
  }
  if (name === 'textcolor') {
    argument(r);
    return argument(r);
  }
  if (name === 'begin') {
    const env = verbatim(r);
    if (env === 'array' || env === 'tabular') verbatim(r);
    return '';
  }
  if (DROPPED.has(name)) {
    argument(r);
    return '';
  }
  if (name === 'tag') return ` (${verbatim(r)})`;
  if (name === 'pmod') return ` (mod ${argument(r).trim()})`;
  if (name === 'bmod' || name === 'mod') return ' mod ';
  return undefined;
}

/**
 * An accent over a letter, composed where Unicode has the accented letter (ȳ); over several, an overline runs along
 * all of them and other marks sit on the last.
 */
function accent(body: string, mark: string): string {
  const chars = [...body];
  const drawn = chars.length > 1 && mark === '̅' ? chars.map((c) => c + mark).join('') : body + mark;
  return drawn.normalize('NFC');
}
