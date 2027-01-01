/**
 * A small reader for the web page's stylesheets, so style tests check rules over the whole sheet (contrast, motion,
 * tokens, target sizes) rather than restate declarations. It parses style rules with their at-rules, resolves the
 * theme's tokens through Covey (astryx.css), the neutral theme and Astryx's defaults, paints colours to #rrggbb and
 * evaluates lengths to CSS pixels. It is written here, not taken from a CSS library, because the sheets use a narrow
 * part of CSS and an unreadable value should fail a test, not be guessed at.
 */

import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { neutralTheme } from '@astryxdesign/theme-neutral/built';
import { DEFAULT_PAIR, pagePalette, type ThemePair } from '../src/art/pagethemes';
import { paletteMixtures, paletteTokens } from '../src/art/palettecss';

export const ROOT = join(__dirname, '..');
export const stripComments = (css: string) => css.replace(/\/\*[\s\S]*?\*\//g, '');
const read = (...path: string[]) => readFileSync(join(ROOT, ...path), 'utf8');

/** quail's own rules, comments stripped. */
export const CSS = stripComments(read('web', 'src', 'app.css'));
/** Covey's tokens on Astryx and the few unlayered rules that go with them, comments stripped. */
export const ASTRYX = stripComments(read('web', 'src', 'astryx.css'));
/** Astryx's own compiled stylesheet: its components and its default tokens. */
export const ASTRYX_CORE = read('node_modules', '@astryxdesign', 'core', 'dist', 'astryx.css');
/** The neutral theme's stylesheet, which Covey overrides token by token. */
export const NEUTRAL_THEME_CSS = read('node_modules', '@astryxdesign', 'theme-neutral', 'dist', 'theme.css');

export type Theme = 'dark' | 'light';
export const THEMES: Theme[] = ['light', 'dark'];

/** A CSS value with its whitespace collapsed: `polygon(\n  0 4px,\n …)` → `polygon(0 4px, …)`. */
export const normalized = (value: string) =>
  value.replace(/\s+/g, ' ').replace(/\( /g, '(').replace(/ \)/g, ')').trim();

/** `text` with every character a regular expression gives a meaning escaped. */
export const escapeRegExp = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** `text` split at its top-level commas, outside any brackets or parentheses: `a, :not(b, c)` → ['a', ':not(b, c)']. */
export function splitTopLevel(text: string): string[] {
  const out = [''];
  let depth = 0;
  for (const ch of text) {
    if (ch === '(' || ch === '[') depth++;
    else if (ch === ')' || ch === ']') depth--;
    if (ch === ',' && depth === 0) out.push('');
    else out[out.length - 1] += ch;
  }
  return out.map((a) => a.trim());
}

/** A CSS function's arguments, split at its top-level commas: `f(a, g(b, c))` → ['a', 'g(b, c)']. */
export function args(call: string): string[] {
  return splitTopLevel(call.slice(call.indexOf('(') + 1, call.lastIndexOf(')')));
}

/**
 * A style rule: its selector list, its declarations, the at-rules it sits in (outermost first, whitespace collapsed),
 * and where it starts in the stylesheet, which orders it in the cascade.
 */
export interface Rule {
  selectors: string[];
  body: string;
  at: string[];
  offset: number;
}

/** The at-rules whose blocks hold style rules that rulesOf reads. */
const DESCENDED_AT_RULES = ['@media', '@supports'];
/** The at-rules whose blocks hold no style rules: keyframes and font descriptors. */
const SKIPPED_AT_RULES = ['@keyframes', '@font-face'];

/**
 * Every style rule in `css`, those inside @media and @supports included, in sheet order. Anything it would misread is
 * an error, so a rule can't sit where these tests don't look: any other at-rule (@container, @layer, @scope,
 * @starting-style, a statement other than @import), a rule nested in a style rule (CSS nesting), and a brace that
 * does not pair.
 */
export function rulesOf(css: string): Rule[] {
  const out: Rule[] = [];
  const atName = (head: string) => head.match(/^@[\w-]+/)?.[0] ?? '';
  const walk = (text: string, at: string[], base: number) => {
    let start = 0;
    for (let open = text.indexOf('{'); open !== -1; open = text.indexOf('{', start)) {
      let close = open + 1;
      for (let depth = 1; depth > 0; close++) {
        if (close >= text.length)
          throw new Error(`rulesOf found a { with no } to close it: ${text.slice(open - 40, open + 1)}`);
        if (text[close] === '{') depth++;
        else if (text[close] === '}') depth--;
      }
      // Statements (`@import …;`) end in a semicolon and run straight into the next rule's head.
      const before = text.slice(start, open);
      if (before.includes('}')) throw new Error(`rulesOf found a } with no { before it: ${before.trim()}`);
      const statements = before.split(';');
      const head = (statements.pop() ?? '').trim().replace(/\s+/g, ' ');
      for (const statement of statements.map((s) => s.trim()).filter(Boolean)) {
        if (atName(statement) !== '@import') throw new Error(`rulesOf cannot read the statement: ${statement}`);
      }
      const inner = text.slice(open + 1, close - 1);
      if (DESCENDED_AT_RULES.includes(atName(head))) walk(inner, [...at, head], base + open + 1);
      else if (head.startsWith('@') && !SKIPPED_AT_RULES.includes(atName(head))) {
        throw new Error(`rulesOf does not read inside ${atName(head)}, so a rule there would be missed: ${head}`);
      } else if (!head.startsWith('@')) {
        if (inner.includes('{')) throw new Error(`rulesOf does not read a rule nested in another: ${head}`);
        out.push({ selectors: splitTopLevel(head), body: inner, at, offset: base + open });
      }
      start = close;
    }
    const rest = text.slice(start);
    if (rest.includes('}')) throw new Error(`rulesOf found a } with no { before it: ${rest.trim()}`);
  };
  walk(css, [], 0);
  return out;
}

/** A rule body's declarations, as [property, value] pairs, values whitespace-collapsed. */
export const decls = (body: string): [string, string][] =>
  [...body.matchAll(/(?:^|;)\s*([\w-]+)\s*:\s*([^;]+)/g)].map((m) => [m[1], normalized(m[2])]);

/** `selector` as a whole compound in a longer selector: `.a` is in `.a:hover` and `.a::before`, not in `.a-b`. */
export const naming = (selector: string) => new RegExp(`${escapeRegExp(selector)}(?![\\w-])`);

/** The last value app.css gives `property` on `selector` as written, in any rule, at-rules included. */
export function declared(selector: string, property: string, css = CSS): string | undefined {
  return rulesOf(css)
    .filter((r) => r.selectors.includes(selector))
    .flatMap((r) => decls(r.body))
    .filter(([p]) => p === property)
    .map(([, v]) => v)
    .at(-1);
}

/** The last value of `property` in a top-level rule (in no at-rule) whose selector list names `selector` as written. */
export function declaredAtTop(selector: string, property: string, css = CSS): string | undefined {
  return rulesOf(css)
    .filter((r) => r.at.length === 0 && r.selectors.includes(selector))
    .flatMap((r) => decls(r.body))
    .filter(([p]) => p === property)
    .map(([, v]) => v)
    .at(-1);
}

/** A selector's specificity: its ids, its classes, attributes and pseudo-classes, and its types and pseudo-elements. */
export type Specificity = [number, number, number];

/** The index just past the name that starts at `from`: `-?[\w-]+`, as the sheets write class and pseudo names. */
const nameEnd = (text: string, from: number) => from + (/^[\w-]*/.exec(text.slice(from))?.[0].length ?? 0);

/** The index of the bracket that closes the one at `from`, counting the nested ones between. */
function closingBracket(text: string, from: number): number {
  const open = text[from];
  const close = open === '(' ? ')' : ']';
  let depth = 0;
  for (let i = from; i < text.length; i++) {
    if (text[i] === open) depth++;
    else if (text[i] === close && --depth === 0) return i;
  }
  throw new Error(`no closing ${close} in ${text}`);
}

/**
 * The specificity of one complex selector, as the cascade ranks it (Selectors level 4): `:is`, `:not` and `:has`
 * count their most specific argument (a relative one, `> .a`, counted without its combinator), `:where` counts
 * nothing, and any other pseudo-class counts as a class with its arguments ignored. Written for the narrow CSS the
 * sheets use: no namespaces and no `:nth-child(… of S)`.
 */
export function specificity(selector: string): Specificity {
  const total: Specificity = [0, 0, 0];
  let i = 0;
  while (i < selector.length) {
    const ch = selector[i];
    if (ch === '#' || ch === '.') {
      total[ch === '#' ? 0 : 1]++;
      i = nameEnd(selector, i + 1);
    } else if (ch === '[') {
      total[1]++;
      i = closingBracket(selector, i) + 1;
    } else if (selector.startsWith('::', i)) {
      total[2]++;
      i = nameEnd(selector, i + 2);
      if (selector[i] === '(') i = closingBracket(selector, i) + 1;
    } else if (ch === ':') {
      const name = selector.slice(i + 1, nameEnd(selector, i + 1)).toLowerCase();
      i = nameEnd(selector, i + 1);
      if (selector[i] !== '(') {
        total[['before', 'after', 'first-line', 'first-letter'].includes(name) ? 2 : 1]++;
        continue;
      }
      const close = closingBracket(selector, i);
      const inner = selector.slice(i + 1, close);
      i = close + 1;
      if (name === 'where') continue;
      if (!['is', 'not', 'has'].includes(name)) {
        total[1]++;
        continue;
      }
      const most = splitTopLevel(inner)
        .map((arg) => specificity(arg.replace(/^[>~+]\s*/, '')))
        .reduce((a, b) => (compareSpecificity(a, b) >= 0 ? a : b));
      for (const k of [0, 1, 2]) total[k] += most[k];
    } else if (/[a-zA-Z]/.test(ch)) {
      total[2]++;
      i = nameEnd(selector, i);
    } else {
      i++; // whitespace, a combinator or `*`, none of which counts
    }
  }
  return total;
}

/** Above zero when `a` outranks `b` in the cascade by specificity alone, below zero when `b` does, zero on a tie. */
export function compareSpecificity(a: Specificity, b: Specificity): number {
  return a[0] - b[0] || a[1] - b[1] || a[2] - b[2];
}

/**
 * One element on a path down a page, root first, as a selector sees it: its classes, its attributes, and the
 * pseudo-classes taken to hold for it, written as the sheet writes them (`:not(:first-child)`).
 */
export interface PathElement {
  classes: string[];
  attrs?: Record<string, string>;
  holds?: string[];
}

/** A complex selector's compounds, each with the combinator that joins it to the one before (' ', '>', '~' or '+'). */
export function compoundsOf(selector: string): { compound: string; combinator: string }[] {
  const out = [{ compound: '', combinator: '' }];
  let depth = 0;
  let joining: string | undefined;
  for (const ch of selector.trim()) {
    if (depth === 0 && /[\s>~+]/.test(ch)) {
      joining = /\s/.test(ch) ? (joining ?? ' ') : ch;
      continue;
    }
    if (joining !== undefined) out.push({ compound: '', combinator: joining });
    joining = undefined;
    if (ch === '(' || ch === '[') depth++;
    else if (ch === ')' || ch === ']') depth--;
    out[out.length - 1].compound += ch;
  }
  return out;
}

/** A compound's simple selectors: `.a[b="c"]:not(.d)` → ['.a', '[b="c"]', ':not(.d)']. */
export function simplesOf(compound: string): string[] {
  const out: string[] = [];
  for (let i = 0; i < compound.length; ) {
    let end = compound[i] === '[' ? closingBracket(compound, i) + 1 : nameEnd(compound, i + 1);
    if (compound[end] === '(') end = closingBracket(compound, end) + 1;
    out.push(compound.slice(i, end));
    i = end;
  }
  return out;
}

/** Whether one simple selector holds for `element`; a type, an id or a pseudo-class it doesn't list does not. */
function simpleHolds(simple: string, element: PathElement): boolean {
  if (simple.startsWith('.')) return element.classes.includes(simple.slice(1));
  const attribute = /^\[([\w-]+)="([^"]*)"\]$/.exec(simple);
  if (attribute) return element.attrs?.[attribute[1]] === attribute[2];
  if (simple.startsWith(':')) return element.holds?.includes(simple) ?? false;
  return simple === '*';
}

/**
 * Whether `selector` matches the last element of `path`. It reads descendant and child combinators over the path; a
 * sibling combinator never matches, since a path holds no siblings (a pseudo-class like `:has(~ .tool)` stands for
 * them, in `holds`). The selector is taken without a pseudo-element.
 */
export function matchesPath(selector: string, path: PathElement[]): boolean {
  const compounds = compoundsOf(selector);
  const fits = (c: number, e: number) => simplesOf(compounds[c].compound).every((s) => simpleHolds(s, path[e]));
  const from = (c: number, e: number): boolean => {
    if (e < 0 || !fits(c, e)) return false;
    if (c === 0) return true;
    const { combinator } = compounds[c];
    if (combinator === '>') return from(c - 1, e - 1);
    if (combinator !== ' ') return false;
    for (let up = e - 1; up >= 0; up--) if (from(c - 1, up)) return true;
    return false;
  };
  return from(compounds.length - 1, path.length - 1);
}

/** The declaration that wins the cascade for a property, and whether it wins by specificity rather than by order. */
export interface Cascaded {
  value: string;
  selector: string;
  bySpecificity: boolean;
}

/**
 * The declaration of `property` that wins the cascade on the last element of `path`, or on its `pseudo` element
 * (`::before`), among app.css's rules in no at-rule: the most specific selector, then the latest in the sheet.
 * `bySpecificity` is false when another rule's declaration ties it and it wins by its place in the sheet alone, which
 * a move of either rule would undo.
 */
export function cascaded(path: PathElement[], property: string, pseudo = '', css = CSS): Cascaded | undefined {
  const pseudoOf = (selector: string) => /::[\w-]+$/.exec(selector)?.[0] ?? '';
  const candidates = rulesOf(css)
    .filter((rule) => rule.at.length === 0)
    .flatMap((rule) => {
      const value = decls(rule.body)
        .filter(([p]) => p === property)
        .at(-1)?.[1];
      if (value === undefined) return [];
      return rule.selectors
        .filter((s) => pseudoOf(s) === pseudo && matchesPath(s.slice(0, s.length - pseudo.length), path))
        .map((selector) => ({ selector, value, rank: specificity(selector), offset: rule.offset }));
    })
    .sort((a, b) => compareSpecificity(a.rank, b.rank) || a.offset - b.offset);
  const winner = candidates.at(-1);
  if (!winner) return undefined;
  const rival = candidates.filter((c) => c.offset !== winner.offset).at(-1);
  const bySpecificity = !rival || compareSpecificity(winner.rank, rival.rank) > 0;
  return { value: winner.value, selector: winner.selector, bySpecificity };
}

/** The tokens of the themes worn (wearPalettes), over astryx.css's: none for Fjord. */
let worn: Record<string, string> = {};

/**
 * Reads the page in a pair of its themes (src/art/pagethemes.ts) from here on, as web/src/palettes.css draws it, so
 * the same contrast tests measure every theme. With no pair, Fjord again.
 */
export function wearPalettes(pair: ThemePair = DEFAULT_PAIR): void {
  const light = paletteTokens(pagePalette('light', pair.light));
  const dark = paletteTokens(pagePalette('dark', pair.dark));
  const isFjord = pair.light === 'fjord' && pair.dark === 'fjord';
  worn = isFjord
    ? {}
    : {
        ...Object.fromEntries(Object.keys(light).map((name) => [name, `light-dark(${light[name]}, ${dark[name]})`])),
        ...wornMixtures(pair),
      };
}

/** The mixtures a pair sets, each half Fjord's where that half's theme leaves it alone. */
function wornMixtures(pair: ThemePair): Record<string, string> {
  const light = paletteMixtures(pagePalette('light', pair.light));
  const dark = paletteMixtures(pagePalette('dark', pair.dark));
  return Object.fromEntries(
    [...new Set([...Object.keys(light), ...Object.keys(dark)])].map((name) => [
      name,
      `light-dark(${light[name]?.[0] ?? dark[name]?.[1]}, ${dark[name]?.[0] ?? light[name]?.[1]})`,
    ]),
  );
}

/** A token as astryx.css writes it in the `[data-astryx-theme]` block, its whitespace collapsed. */
export function themeValue(name: string): string | undefined {
  if (worn[name]) return worn[name];
  const block = ASTRYX.match(/\[data-astryx-theme\]\s*\{([^}]*)\}/)?.[1] ?? '';
  const value = block.match(new RegExp(`--${name}:\\s*([^;]+);`))?.[1];
  return value === undefined ? undefined : normalized(value);
}

/**
 * A custom property's value as the page sees it: Covey's (the `[data-astryx-theme]` block of astryx.css), else the
 * neutral theme's, else Astryx's own default. Undefined where none of them declares it.
 */
export function tokenValue(name: string): string | undefined {
  const declaredIn = (css: string) => css.match(new RegExp(`--${name}:\\s*([^;}]+)[;}]`))?.[1];
  const value =
    themeValue(name) ?? neutralTheme.tokens[`--${name}`] ?? declaredIn(NEUTRAL_THEME_CSS) ?? declaredIn(ASTRYX_CORE);
  return value === undefined ? undefined : normalized(value);
}

/**
 * `value` with every var() replaced by what it stands for (the rule's own `vars`, then the theme's token, then its
 * fallback), so a test reads the value and not the names in it. A var() with none of these is an error.
 */
export function resolveVars(value: string, vars: Record<string, string> = {}): string {
  let text = value;
  for (let start = text.indexOf('var('), guard = 0; start !== -1; start = text.indexOf('var('), guard++) {
    if (guard > 100) throw new Error(`resolveVars found a var() that refers to itself in ${value}`);
    let end = start + 4;
    for (let depth = 1; depth > 0; end++) {
      if (end >= text.length) throw new Error(`resolveVars found an unclosed var() in ${value}`);
      if (text[end] === '(') depth++;
      else if (text[end] === ')') depth--;
    }
    const [name, ...fallback] = args(text.slice(start, end));
    const bare = name.replace(/^--/, '');
    const swap = vars[bare] ?? tokenValue(bare) ?? (fallback.length ? fallback.join(', ') : undefined);
    if (swap === undefined) throw new Error(`resolveVars cannot read ${name} in ${value}`);
    text = text.slice(0, start) + swap + text.slice(end);
  }
  return normalized(text);
}

/** Whether Covey sets a token: in its own block, or by the neutral theme pointing it at a token Covey sets. */
export function coveySets(name: string): boolean {
  if (themeValue(name) !== undefined) return true;
  const alias = tokenValue(name)?.match(/^var\(--([\w-]+)\)$/)?.[1];
  return alias !== undefined && coveySets(alias);
}

/** The `[light, dark]` halves of a `light-dark(a, b)` value. */
export function lightDark(value: string): Record<Theme, string> {
  const text = normalized(value);
  const halves = /^light-dark\(.*\)$/.test(text) ? args(text) : [];
  if (halves.length !== 2) throw new Error(`not a light-dark() value: ${value}`);
  return { light: halves[0], dark: halves[1] };
}

/**
 * A colour token as its light and dark colours: the `[data-astryx-theme]` block's declaration in astryx.css, or the
 * neutral theme's where Covey leaves it alone.
 */
export function token(name: string): Record<Theme, string> {
  const value = themeValue(name);
  return value ? lightDark(value) : lightDark(neutralTheme.tokens[`--${name}`]);
}

/** The WCAG relative luminance of a #rrggbb colour: 0 for black, 1 for white. */
export function luminance(hex: string): number {
  const [r, g, bl] = [1, 3, 5].map((i) => {
    const c = Number.parseInt(hex.slice(i, i + 2), 16) / 255;
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * bl;
}

/** WCAG contrast between two #rrggbb colours. */
export function contrast(a: string, b: string): number {
  const [x, y] = [luminance(a), luminance(b)].sort((p, q) => q - p);
  return (x + 0.05) / (y + 0.05);
}

/** An #rrggbbaa colour laid over an opaque #rrggbb one, as #rrggbb. */
export function composite(fg: string, bg: string): string {
  const channel = (hex: string, i: number) => Number.parseInt(hex.slice(i, i + 2), 16);
  const alpha = channel(fg, 7) / 255;
  const out = [1, 3, 5].map((i) => Math.round(channel(fg, i) * alpha + channel(bg, i) * (1 - alpha)));
  return `#${out.map((v) => v.toString(16).padStart(2, '0')).join('')}`;
}

/** A #rrggbb colour's channels in linear light, for mixing in OKLab. */
const srgbToLinear = (c: number) => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);

/** A #rrggbb colour as OKLab [L, a, b]. */
export function toOklab(hex: string): number[] {
  const [r, g, b] = [1, 3, 5].map((i) => srgbToLinear(Number.parseInt(hex.slice(i, i + 2), 16) / 255));
  const l = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b);
  const m = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b);
  const s = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b);
  return [
    0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s,
    1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s,
    0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s,
  ];
}

/** An OKLab colour as #rrggbb, clipped to sRGB. */
export function oklabToHex([L, a, b]: number[]): string {
  const l = (L + 0.3963377774 * a + 0.2158037573 * b) ** 3;
  const m = (L - 0.1055613458 * a - 0.0638541728 * b) ** 3;
  const s = (L - 0.0894841775 * a - 1.291485548 * b) ** 3;
  const linear = [
    4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s,
    -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s,
    -0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s,
  ];
  const channel = (v: number) => {
    const c = Math.min(1, Math.max(0, v));
    return Math.round((c <= 0.0031308 ? 12.92 * c : 1.055 * c ** (1 / 2.4) - 0.055) * 255);
  };
  return `#${linear.map((v) => channel(v).toString(16).padStart(2, '0')).join('')}`;
}

/**
 * A colour (a value, or a token by name) as the opaque #rrggbb it paints over `ground` in a theme. It follows var()
 * to the token (or to `vars`, a rule's own custom properties), picks light-dark()'s half for the theme, mixes
 * color-mix() in sRGB or OKLab, and lays a translucent colour over the ground; a 2px inset shadow paints its colour.
 * Anything else throws, so a test never passes on a colour it could not read.
 */
export function paint(colour: string, theme: Theme, ground: string, vars: Record<string, string> = {}): string {
  const value = normalized(colour);
  const variable = value.match(/^var\(--([\w-]+)(?:,\s*(.+))?\)$/);
  if (variable) {
    const resolved = vars[variable[1]] ?? tokenValue(variable[1]) ?? variable[2];
    if (resolved === undefined) throw new Error(`--${variable[1]} is declared nowhere`);
    return paint(resolved, theme, ground, vars);
  }
  const shadow = value.match(/^inset 0(?:px)? 0(?:px)? 0(?:px)? \d+px (.+)$/);
  if (shadow) return paint(shadow[1], theme, ground, vars);
  if (value === 'transparent') return ground;
  if (/^#[0-9a-f]{8}$/i.test(value)) return composite(value, ground);
  if (/^#[0-9a-f]{6}$/i.test(value)) return value.toLowerCase();
  if (value.startsWith('light-dark(')) return paint(args(value)[theme === 'light' ? 0 : 1], theme, ground, vars);
  const mix = value.match(/^color-mix\(in (srgb|oklab),/);
  if (mix) {
    const [, mixed, second] = args(value);
    // A percentage may be a token too: `var(--quail-mode) var(--quail-mode-tint)`.
    const first = mixed.replace(/ var\(--([\w-]+)\)$/, (whole, name) => {
      const percent = vars[name] ?? tokenValue(name);
      return percent && /^\d+(?:\.\d+)?%$/.test(percent) ? ` ${percent}` : whole;
    });
    const m = first.match(/^(.+) (\d+(?:\.\d+)?)%$/);
    if (!m || /%$/.test(second)) throw new Error(`paint reads only color-mix(in <space>, a p%, b): ${value}`);
    const [a, b] = [paint(m[1], theme, ground, vars), paint(second, theme, ground, vars)];
    const p = Number(m[2]) / 100;
    if (mix[1] === 'oklab') {
      const [x, y] = [toOklab(a), toOklab(b)];
      return oklabToHex(x.map((v, i) => v * p + y[i] * (1 - p)));
    }
    const channel = (hex: string, i: number) => Number.parseInt(hex.slice(i, i + 2), 16);
    const out = [1, 3, 5].map((i) => Math.round(channel(a, i) * p + channel(b, i) * (1 - p)));
    return `#${out.map((v) => v.toString(16).padStart(2, '0')).join('')}`;
  }
  throw new Error(`paint cannot read ${value}`);
}

/** A token by name, painted over `ground`: see paint. */
export const paintToken = (name: string, theme: Theme, ground: string) => paint(`var(--${name})`, theme, ground);

/**
 * The wide grounds that scroll under a conversation's floating composer, each the opaque colour it paints in a theme:
 * the page and quail's tinted turn on it, a card (the surface), code, the muted fill of chips, the owner's bubble, the
 * selected fill, and the plum accent, solid and as its tint over the page. Wide enough to fill the box after its 16px
 * blur; a thin mark (a link, a hairline) blurs into the ground it sits on. Images are not among them: a screenshot can
 * be any colour at all.
 */
export function composerGrounds(theme: Theme): Record<string, string> {
  const page = token('color-background-body')[theme];
  return {
    page,
    turn: paint('color-mix(in srgb, var(--color-text-primary) 4.5%, transparent)', theme, page),
    surface: token('color-background-surface')[theme],
    code: token('quail-code-fill')[theme],
    fill: token('color-background-muted')[theme],
    bubble: token('quail-bubble-user')[theme],
    selected: token('color-overlay-pressed')[theme],
    accent: token('color-accent')[theme],
    'accent tint': paint('var(--color-accent-muted)', theme, page),
  };
}

/**
 * A length in CSS pixels (1rem and 1em are 16px): a number with a unit, a var() to a token or to one of `vars` (a
 * rule's own custom properties), or calc(), min() or max() over those with + - * /. Anything else throws.
 */
export function lengthPx(value: string, vars: Record<string, string> = {}): number {
  const text = normalized(value);
  let at = 0;
  const fail = (): never => {
    throw new Error(`lengthPx cannot read ${value}`);
  };
  const space = () => {
    while (text[at] === ' ') at++;
  };
  const sum = (): number => {
    let total = product();
    for (space(); text[at] === '+' || text[at] === '-'; space()) {
      const op = text[at++];
      const next = product();
      total = op === '+' ? total + next : total - next;
    }
    return total;
  };
  const product = (): number => {
    let total = term();
    for (space(); text[at] === '*' || text[at] === '/'; space()) {
      const op = text[at++];
      const next = term();
      total = op === '*' ? total * next : total / next;
    }
    return total;
  };
  const term = (): number => {
    space();
    const rest = text.slice(at);
    const number = rest.match(/^(-?\d*\.?\d+)(px|rem|em)?/);
    if (number) {
      at += number[0].length;
      return Number(number[1]) * (number[2] === 'rem' || number[2] === 'em' ? 16 : 1);
    }
    const call = rest.match(/^(calc|min|max|var)?\(/);
    if (!call) return fail();
    let depth = 0;
    let end = at;
    for (; end < text.length; end++) {
      if (text[end] === '(') depth++;
      else if (text[end] === ')' && --depth === 0) break;
    }
    const whole = text.slice(at, end + 1);
    at = end + 1;
    if (call[1] === 'var') {
      const [name, fallback] = args(whole);
      const resolved = vars[name.slice(2)] ?? tokenValue(name.slice(2)) ?? fallback;
      return resolved === undefined ? fail() : lengthPx(resolved, vars);
    }
    const parts = args(whole).map((a) => lengthPx(a, vars));
    if (call[1] === 'min') return Math.min(...parts);
    if (call[1] === 'max') return Math.max(...parts);
    return parts.length === 1 ? parts[0] : fail();
  };
  const result = sum();
  space();
  if (at !== text.length || Number.isNaN(result)) fail();
  return result;
}

/** The query that turns motion off. A rule counts as its override only directly in it: no other query, no nesting. */
export const REDUCE_MOTION = '@media (prefers-reduced-motion: reduce)';

/**
 * Where something in `css` moves and Reduce Motion doesn't stop it: a selector that sets an animation or a transition
 * with no rule for that selector later in the sheet, directly in REDUCE_MOTION, setting it to none; or a reduce rule
 * that itself moves. With the count of moving selectors, so a test can tell an empty sheet from a still one.
 */
export function unstoppedMotion(css: string): { moving: number; unstopped: string[] } {
  const rules = rulesOf(css);
  const reducing = (r: Rule) => r.at.length === 1 && r.at[0] === REDUCE_MOTION;
  let moving = 0;
  const unstopped: string[] = [];
  for (const kind of ['animation', 'transition']) {
    const moves = (r: Rule) =>
      decls(r.body).some(([p, v]) => (p === kind || p.startsWith(`${kind}-`)) && !/^none\b/.test(v));
    const stops = (r: Rule, selector: string, after: number) =>
      reducing(r) &&
      r.offset > after &&
      r.selectors.includes(selector) &&
      decls(r.body).some(([p, v]) => p === kind && v === 'none');
    for (const rule of rules.filter(moves)) {
      for (const selector of rule.selectors) {
        if (reducing(rule)) {
          unstopped.push(`${kind} on ${selector}, under Reduce Motion itself`);
          continue;
        }
        moving++;
        if (!rules.some((r) => stops(r, selector, rule.offset))) unstopped.push(`${kind} on ${selector}`);
      }
    }
  }
  return { moving, unstopped };
}

/** Every file under `dir` whose name `keep` accepts. */
export const filesUnder = (dir: string, keep: (name: string) => boolean): string[] =>
  readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? filesUnder(join(dir, e.name), keep) : keep(e.name) ? [join(dir, e.name)] : [],
  );
