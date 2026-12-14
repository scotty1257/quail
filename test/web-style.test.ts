import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Badge } from '@astryxdesign/core/Badge';
import { Button } from '@astryxdesign/core/Button';
import { neutralTheme } from '@astryxdesign/theme-neutral/built';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
// @ts-expect-error: a plain .mjs build script with no type declarations.
import { FONT_FILES, FONT_LICENSES } from '../scripts/web-build.mjs';
import { SPECKLE_STEPS, SPECKLE_TICK_MS } from '../src/art/motion';
import { COVEY, DARK_PALETTE, LIGHT_PALETTE, RISK } from '../src/art/palette';
import { ARRIVE_MS } from '../web/src/arrive';
import { LOGO_BASELINE, LOGO_HEIGHT, LOGO_WIDTH } from '../web/src/logo';
import { Markdown } from '../web/src/markdown';
import { THEME_COLOR } from '../web/src/theme';
import { Page } from '../web/src/views/page';

const ROOT = join(__dirname, '..');
const stripComments = (css: string) => css.replace(/\/\*[\s\S]*?\*\//g, '');
const ASTRYX = stripComments(readFileSync(join(ROOT, 'web', 'src', 'astryx.css'), 'utf8'));
const CSS = stripComments(readFileSync(join(ROOT, 'web', 'src', 'app.css'), 'utf8'));
const FONTS = stripComments(readFileSync(join(ROOT, 'web', 'src', 'fonts.css'), 'utf8'));
const MAIN = readFileSync(join(ROOT, 'web', 'src', 'main.tsx'), 'utf8');
const HTML = readFileSync(join(ROOT, 'web', 'index.html'), 'utf8');

type Theme = 'dark' | 'light';
const THEMES: Theme[] = ['light', 'dark'];

/** The `[light, dark]` halves of a `light-dark(a, b)` value. */
function lightDark(value: string): Record<Theme, string> {
  const m = value.match(/^light-dark\(\s*([^,]+?)\s*,\s*([^)]+?)\s*\)$/);
  if (!m) throw new Error(`not a light-dark() value: ${value}`);
  return { light: m[1], dark: m[2] };
}

/**
 * A colour token as its light and dark colours: the `[data-astryx-theme]` block's declaration in astryx.css, or the
 * neutral theme's where Covey leaves it alone.
 */
function token(name: string): Record<Theme, string> {
  const block = ASTRYX.match(/\[data-astryx-theme\]\s*\{([^}]*)\}/)?.[1] ?? '';
  const value = block.match(new RegExp(`--${name}:\\s*([^;]+);`))?.[1];
  return value ? lightDark(value.trim()) : lightDark(neutralTheme.tokens[`--${name}`]);
}

/** WCAG contrast between two #rrggbb colours. */
function contrast(a: string, b: string): number {
  const lum = (hex: string) => {
    const [r, g, bl] = [1, 3, 5].map((i) => {
      const c = Number.parseInt(hex.slice(i, i + 2), 16) / 255;
      return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
    });
    return 0.2126 * r + 0.7152 * g + 0.0722 * bl;
  };
  const [x, y] = [lum(a), lum(b)].sort((p, q) => q - p);
  return (x + 0.05) / (y + 0.05);
}

/** A #rrggbb colour as OKLab, and back as linear sRGB; the map's ground is mixed in OKLab, as the stylesheet says. */
const srgbToLinear = (c: number) => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
function toOklab(hex: string): number[] {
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
function oklabToHex([L, a, b]: number[]): string {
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

/** The map's ground in a theme: 24% of the theme's green over the muted background, mixed in OKLab. */
function mapLand(theme: Theme): string {
  expect(declared('.map', '--map-land')).toBe(
    'color-mix(in oklab, var(--color-background-green) 24%, var(--color-background-muted))',
  );
  const green = toOklab(token('color-background-green')[theme]);
  const muted = toOklab(token('color-background-muted')[theme]);
  return oklabToHex(green.map((v, i) => v * 0.24 + muted[i] * 0.76));
}

/** An #rrggbbaa colour laid over an opaque #rrggbb one, as #rrggbb. */
function composite(fg: string, bg: string): string {
  const channel = (hex: string, i: number) => Number.parseInt(hex.slice(i, i + 2), 16);
  const alpha = channel(fg, 7) / 255;
  const out = [1, 3, 5].map((i) => Math.round(channel(fg, i) * alpha + channel(bg, i) * (1 - alpha)));
  return `#${out.map((v) => v.toString(16).padStart(2, '0')).join('')}`;
}

/** A CSS function's arguments, split at its top-level commas: `f(a, g(b, c))` → ['a', 'g(b, c)']. */
function args(call: string): string[] {
  const inner = call.slice(call.indexOf('(') + 1, call.lastIndexOf(')'));
  const out = [''];
  let depth = 0;
  for (const ch of inner) {
    if (ch === '(') depth++;
    else if (ch === ')') depth--;
    if (ch === ',' && depth === 0) out.push('');
    else out[out.length - 1] += ch;
  }
  return out.map((a) => a.trim());
}

const NEUTRAL_THEME_CSS = readFileSync(join(ROOT, 'node_modules/@astryxdesign/theme-neutral/dist/theme.css'), 'utf8');

/**
 * A custom property's value as the page sees it: Covey's (the `[data-astryx-theme]` block of astryx.css), else the
 * neutral theme's, else Astryx's own default. Undefined where none of them declares it.
 */
function tokenValue(name: string): string | undefined {
  const declaredIn = (css: string) => css.match(new RegExp(`--${name}:\\s*([^;}]+)[;}]`))?.[1];
  const value =
    themeValue(name) ??
    neutralTheme.tokens[`--${name}`] ??
    declaredIn(NEUTRAL_THEME_CSS) ??
    declaredIn(readFileSync(join(ROOT, 'node_modules/@astryxdesign/core/dist/astryx.css'), 'utf8'));
  return value === undefined ? undefined : normalized(value);
}

/** Whether Covey sets a token: in its own block, or by the neutral theme pointing it at a token Covey sets. */
function coveySets(name: string): boolean {
  if (themeValue(name) !== undefined) return true;
  const alias = tokenValue(name)?.match(/^var\(--([\w-]+)\)$/)?.[1];
  return alias !== undefined && coveySets(alias);
}

/**
 * A colour (a value, or a token by name) as the opaque #rrggbb it paints over `ground` in a theme. It follows var()
 * to the token, picks light-dark()'s half for the theme, mixes color-mix() in sRGB, and lays a translucent colour
 * over the ground; a 2px inset shadow paints its colour. A mix of a translucent colour is linear in the colours laid
 * over the ground, so the order makes no difference.
 */
function paint(colour: string, theme: Theme, ground: string): string {
  const value = normalized(colour);
  const variable = value.match(/^var\(--([\w-]+)(?:,\s*(.+))?\)$/);
  if (variable) {
    const resolved = tokenValue(variable[1]) ?? variable[2];
    if (resolved === undefined) throw new Error(`--${variable[1]} is declared nowhere`);
    return paint(resolved, theme, ground);
  }
  const shadow = value.match(/^inset 0(?:px)? 0(?:px)? 0(?:px)? \d+px (.+)$/);
  if (shadow) return paint(shadow[1], theme, ground);
  if (value === 'transparent') return ground;
  if (/^#[0-9a-f]{8}$/i.test(value)) return composite(value, ground);
  if (/^#[0-9a-f]{6}$/i.test(value)) return value.toLowerCase();
  if (value.startsWith('light-dark(')) return paint(args(value)[theme === 'light' ? 0 : 1], theme, ground);
  if (value.startsWith('color-mix(in srgb,')) {
    const [, first, second] = args(value);
    const m = first.match(/^(.+) (\d+(?:\.\d+)?)%$/);
    if (!m || /%$/.test(second)) throw new Error(`paint reads only color-mix(in srgb, a p%, b): ${value}`);
    const [a, b] = [paint(m[1], theme, ground), paint(second, theme, ground)];
    const p = Number(m[2]) / 100;
    const channel = (hex: string, i: number) => Number.parseInt(hex.slice(i, i + 2), 16);
    const out = [1, 3, 5].map((i) => Math.round(channel(a, i) * p + channel(b, i) * (1 - p)));
    return `#${out.map((v) => v.toString(16).padStart(2, '0')).join('')}`;
  }
  throw new Error(`paint cannot read ${value}`);
}

/** A token by name, painted over `ground`: see paint. */
const paintToken = (name: string, theme: Theme, ground: string) => paint(`var(--${name})`, theme, ground);

/**
 * The colour and shadow tokens a compiled Astryx module's styles read: StyleX compiles each style to atomic classes,
 * which the module names and Astryx's stylesheet defines.
 */
function tokensRead(module: string): string[] {
  const dist = join(ROOT, 'node_modules/@astryxdesign/core/dist');
  const js = readFileSync(join(dist, module), 'utf8');
  const sheet = readFileSync(join(dist, 'astryx.css'), 'utf8');
  const classes = new Set([...js.matchAll(/:\s*"(x[a-z0-9]+(?: x[a-z0-9]+)*)"/g)].flatMap((m) => m[1].split(' ')));
  const read = new Set<string>();
  for (const c of classes) {
    for (const rule of sheet.matchAll(new RegExp(`\\.${c}(?![\\w-])[^{]*\\{([^}]*)\\}`, 'g'))) {
      for (const v of rule[1].matchAll(/var\(--((?:color|shadow)-[\w-]+)/g)) read.add(v[1]);
    }
  }
  return [...read].sort();
}

/** Every .tsx file under `dir`. */
const files = (dir: string): string[] =>
  readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? files(join(dir, e.name)) : e.name.endsWith('.tsx') ? [join(dir, e.name)] : [],
  );

/** Every .ts and .tsx file under `dir`. */
const scripts = (dir: string): string[] =>
  readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? scripts(join(dir, e.name)) : /\.tsx?$/.test(e.name) ? [join(dir, e.name)] : [],
  );

/** A CSS value with its whitespace collapsed, as the tests compare it: `polygon(\n  0 4px,\n …)` → `polygon(0 4px, …)`. */
const normalized = (value: string) => value.replace(/\s+/g, ' ').replace(/\( /g, '(').replace(/ \)/g, ')').trim();

/** A token as astryx.css writes it in the `[data-astryx-theme]` block, its whitespace collapsed. */
function themeValue(name: string): string | undefined {
  const block = ASTRYX.match(/\[data-astryx-theme\]\s*\{([^}]*)\}/)?.[1] ?? '';
  const value = block.match(new RegExp(`--${name}:\\s*([^;]+);`))?.[1];
  return value === undefined ? undefined : normalized(value);
}

/**
 * A style rule: its selector list, its declarations, the at-rules it sits in (outermost first, whitespace collapsed),
 * and where it starts in the stylesheet, which orders it in the cascade.
 */
interface Rule {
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
 * Every style rule in `css`, nested ones included. Any other at-rule (@container, @layer, @scope, @starting-style, a
 * statement other than @import) is an error, so a rule can't sit where these tests don't look.
 */
function rulesOf(css: string): Rule[] {
  const out: Rule[] = [];
  const atName = (head: string) => head.match(/^@[\w-]+/)?.[0] ?? '';
  const walk = (text: string, at: string[], base: number) => {
    let start = 0;
    for (let open = text.indexOf('{'); open !== -1; open = text.indexOf('{', start)) {
      let close = open + 1;
      for (let depth = 1; depth > 0; close++) {
        if (text[close] === '{') depth++;
        else if (text[close] === '}') depth--;
      }
      // Statements (`@import …;`) end in a semicolon and run straight into the next rule's head.
      const statements = text.slice(start, open).split(';');
      const head = (statements.pop() ?? '').trim().replace(/\s+/g, ' ');
      for (const statement of statements.map((s) => s.trim()).filter(Boolean)) {
        if (atName(statement) !== '@import') throw new Error(`rulesOf cannot read the statement: ${statement}`);
      }
      const inner = text.slice(open + 1, close - 1);
      if (DESCENDED_AT_RULES.includes(atName(head))) walk(inner, [...at, head], base + open + 1);
      else if (head.startsWith('@') && !SKIPPED_AT_RULES.includes(atName(head))) {
        throw new Error(`rulesOf does not read inside ${atName(head)}, so a rule there would be missed: ${head}`);
      } else if (!head.startsWith('@')) {
        out.push({ selectors: head.split(',').map((s) => s.trim()), body: inner, at, offset: base + open });
      }
      start = close;
    }
  };
  walk(css, [], 0);
  return out;
}

/** `selector` as a whole compound in a longer selector: `.a` is in `.a:hover` and `.a::before`, not in `.a-b`. */
const naming = (selector: string) => new RegExp(`${escapeRegExp(selector)}(?![\\w-])`);

/** The last value of `property` in a top-level rule (in no at-rule) whose selector list names `selector` as written. */
function declaredAtTop(selector: string, property: string): string | undefined {
  return rulesOf(CSS)
    .filter((r) => r.at.length === 0 && r.selectors.includes(selector))
    .flatMap((r) => decls(r.body))
    .filter(([p]) => p === property)
    .map(([, v]) => v)
    .at(-1);
}

/** Every value app.css gives `property` on `selector` as written, with the at-rules around each, in sheet order. */
function declaredWhere(selector: string, property: string): { at: string; value: string }[] {
  return rulesOf(CSS)
    .filter((r) => r.selectors.includes(selector))
    .flatMap((r) =>
      decls(r.body)
        .filter(([p]) => p === property)
        .map(([, v]) => ({ at: r.at.join(' '), value: normalized(v) })),
    );
}

/** The at-rule that holds the motion keeping a shutting layer on top: only a browser that can move overlay keeps it. */
const MOVES_OVERLAY = '@supports (overlay: auto)';

/** A custom property declared in astryx.css on `selector` itself (not on the theme block), whitespace collapsed. */
function hostValue(selector: string, name: string): string | undefined {
  const value = rulesOf(ASTRYX)
    .filter((r) => r.selectors.includes(selector))
    .flatMap((r) => decls(r.body))
    .find(([p]) => p === name)?.[1];
  return value === undefined ? undefined : normalized(value);
}

/** A polygon()'s points, each as its x and its y. */
function polygonPoints(polygon: string): [string, string][] {
  const points: string[] = [];
  let depth = 0;
  let point = '';
  for (const ch of polygon.replace(/^polygon\(/, '').replace(/\)$/, '')) {
    if (ch === '(') depth++;
    else if (ch === ')') depth--;
    if (ch === ',' && depth === 0) {
      points.push(point.trim());
      point = '';
    } else point += ch;
  }
  points.push(point.trim());
  return points.map((p) => {
    const m = p.match(/^(calc\((?:[^()]|\([^()]*\))*\)|\S+)\s+(.+)$/);
    if (!m) throw new Error(`not an x and a y: ${p}`);
    return [m[1], m[2]];
  });
}

/** A -hit corner polygon where no insets are written (a mouse, or an element that is not a control): the box's own. */
const withoutInsets = (polygon: string) =>
  polygon
    .replace(/calc\(var\(--astryx-hit-inset-(?:left|top), 0px\) \* -1\)/g, '0')
    .replace(/calc\(100% \+ var\(--astryx-hit-inset-(?:right|bottom), 0px\)\)/g, '100%');

/** The media query that turns motion off. A rule counts as its override only directly in it: no other query, no nesting. */
const REDUCE_MOTION = '@media (prefers-reduced-motion: reduce)';

/**
 * Where something in `css` moves and Reduce Motion doesn't stop it: a selector that sets an animation or a transition
 * with no rule for that selector later in the sheet, directly in REDUCE_MOTION, setting it to none; or a reduce rule
 * that itself moves. With the count of moving selectors, so a test can tell an empty sheet from a still one.
 */
function unstoppedMotion(css: string): { moving: number; unstopped: string[] } {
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

/** Pixel controls that never take the focus themselves, and the part of them that does, which is ringed for them. */
const FOCUSED_BY: Record<string, string> = {
  '.astryx-segmented-control': '.astryx-segmented-control-item',
  // The approval's list is one tab stop, its selected answer, and the focus moves with the bar inside it.
  '.approval-answers': '.approval-answers [aria-selected="true"]',
};

/**
 * Pixel controls that have the accent fill whenever they have the focus. An accent ring would not show on them, so
 * theirs is drawn in the colour that goes on the accent, as on a primary button.
 */
const ACCENT_FILLED = ['.approval-answers [aria-selected="true"]', '.view3d-slider .astryx-slider-thumb'];

/**
 * Pixel rows that never take the focus at all, and the composer's menu that holds only such rows: the arrows move a
 * highlight while the focus stays on the button or the box that opened the list (a Selector, and the composer's
 * message box, name the highlighted row with aria-activedescendant), so the highlight is the mark.
 */
const MARKED_BY_HIGHLIGHT = ['.astryx-selector-option-row', '.menu', '.menu-option'];

/**
 * Pixel surfaces that hold controls and never take the focus: the model picker's surface is a box inside its dialog,
 * and the focus goes to the controls in it, each ringed as its own (the rows, the chips, the buttons) or holding words
 * and keeping Astryx's ring (the filter box).
 */
const HOLDS_CONTROLS = ['.model-dialog > div'];

/** A rule body's declarations, as [property, value] pairs. */
const decls = (body: string): [string, string][] =>
  [...body.matchAll(/(?:^|;)\s*([\w-]+)\s*:\s*([^;]+)/g)].map((m) => [m[1], m[2].trim()]);

/** `text` with every character a regular expression gives a meaning escaped. */
const escapeRegExp = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * The selectors that get stepped pixel corners: everything you press or choose (Covey's shape rule). Each has a rule
 * that clips it to one of the three polygons, and a focus ring drawn inside the corners. Tasks that give another
 * control pixel corners add its selector here.
 */
const PIXEL_SELECTORS: string[] = [
  '.astryx-button',
  '.astryx-switch',
  '.pix-l',
  '.pix-m',
  '.pix-s',
  '.astryx-segmented-control',
  '.astryx-segmented-control-item',
  '.astryx-checkbox-indicator',
  '.attachment-remove::before',
  // The choices under the composer: home's Model, Mode and Project, and a conversation's model.
  '.composer-pick',
  // The selected row of the sidebar and of Settings' section list.
  '.astryx-side-nav-item[data-selected]',
  '.settings-nav-item[aria-current]',
  // Menus and popovers, and the rows in them that the highlight moves between.
  '.astryx-popover',
  '.menu',
  '.astryx-dropdown-menu-item',
  '.astryx-selector-option-row',
  '.menu-option',
  '.model-rows .astryx-list-item',
  // The model picker, which Covey draws as a popover: its surface, inside the dialog that casts its shadow.
  '.model-dialog > div',
  // The approval's numbered answers, and the bar: the selected answer's fill.
  '.approval-answers',
  '.approval-answers [aria-selected="true"]',
  // The 3D viewer's clip slider's thumb (its track is square).
  '.view3d-slider .astryx-slider-thumb',
  // A turn's stats in the row under its answer, which open to its details.
  '.turn-stats-toggle',
];

describe("the stylesheet tests' own readers", () => {
  it('read rules inside @media and @supports in order, and refuse an at-rule they would not read inside', () => {
    const rules = rulesOf('@import "a.css";\n.a { color: red }\n@media (hover: hover) { .b { color: red } }');
    expect(rules.map((r) => [r.selectors, r.at])).toEqual([
      [['.a'], []],
      [['.b'], ['@media (hover: hover)']],
    ]);
    expect(rules[0].offset).toBeLessThan(rules[1].offset);
    expect(rulesOf('@keyframes k { from { opacity: 0 } }')).toEqual([]);
    for (const hidden of [
      '@layer x { .a { color: red } }',
      '@container (min-width: 1px) { .a { color: red } }',
      '@scope (.x) { .a { color: red } }',
      '@starting-style { .a { opacity: 0 } }',
      '@layer x, y;\n.a { color: red }',
    ]) {
      expect(() => rulesOf(hidden), hidden).toThrow(/rulesOf/);
    }
  });

  it('find motion that Reduce Motion does not stop: before the override, or outside a plain reduce query', () => {
    const moving = '.a { transition: opacity 1s }';
    const stop = '@media (prefers-reduced-motion: reduce) { .a { transition: none } }';
    expect(unstoppedMotion(`${moving}\n${stop}`)).toEqual({ moving: 1, unstopped: [] });
    expect(unstoppedMotion(moving).unstopped).toEqual(['transition on .a']);
    // An override earlier in the sheet loses to the rule after it.
    expect(unstoppedMotion(`${stop}\n${moving}`).unstopped).toEqual(['transition on .a']);
    for (const query of [
      '@media not all and (prefers-reduced-motion: reduce)',
      '@media (prefers-reduced-motion: reduce) and (min-width: 1px)',
      '@media (prefers-reduced-motion: no-preference)',
    ]) {
      expect(unstoppedMotion(`${moving}\n${query} { .a { transition: none } }`).unstopped, query).toEqual([
        'transition on .a',
      ]);
    }
    expect(unstoppedMotion(`${moving}\n@media (hover: hover) { ${stop} }`).unstopped).toEqual(['transition on .a']);
    // A longhand moves too, and the override must name the same selector.
    expect(unstoppedMotion(`.b { animation-name: k }\n${stop}`).unstopped).toEqual(['animation on .b']);
    // Motion inside the reduce query is motion.
    expect(
      unstoppedMotion('@media (prefers-reduced-motion: reduce) { .a { transition: opacity 1s } }').unstopped,
    ).toEqual(['transition on .a, under Reduce Motion itself']);
  });
});

describe('the browser stylesheet', () => {
  it("loads quail's fonts, then Astryx's reset, components and neutral theme, in that order, before quail rules", () => {
    expect([...ASTRYX.matchAll(/@import\s+["']([^"']+)["']/g)].map((m) => m[1])).toEqual([
      './fonts.css',
      '@astryxdesign/core/reset.css',
      '@astryxdesign/core/astryx.css',
      '@astryxdesign/theme-neutral/theme.css',
    ]);
    expect(MAIN.indexOf("import './astryx.css'")).toBeGreaterThanOrEqual(0);
    expect(MAIN.indexOf("import './astryx.css'")).toBeLessThan(MAIN.indexOf("import './app.css'"));
  });

  it('maps Covey onto Astryx’s tokens, value for value', () => {
    const roles: [string[], (theme: Theme) => string][] = [
      [['color-background-body'], (t) => COVEY[t].page],
      [['color-background-surface', 'color-background-card', 'color-background-popover'], (t) => COVEY[t].surface],
      [['color-background-muted'], (t) => COVEY[t].code],
      [['color-border', 'color-border-control', 'color-border-emphasized', 'color-border-gray'], (t) => COVEY[t].line],
      [['color-text-primary', 'color-icon-primary', 'color-text-gray'], (t) => COVEY[t].ink],
      [['color-text-secondary', 'color-icon-secondary', 'color-icon-gray'], (t) => COVEY[t].muted],
      [['color-background-gray'], (t) => (t === 'light' ? COVEY.light.code : COVEY.dark.sel)],
      [
        ['color-accent', 'color-icon-accent', 'color-text-accent', 'color-info', 'color-text-info'],
        (t) => COVEY[t].accent,
      ],
      [['color-on-accent'], (t) => COVEY[t].onAccent],
      [['color-overlay-pressed'], (t) => COVEY[t].sel],
      [['color-error', 'color-text-error'], (t) => COVEY[t].danger],
      [['color-on-error'], (t) => COVEY[t].onDanger],
      [['color-on-info'], (t) => COVEY[t].onAccent],
      [['color-success', 'color-text-success'], (t) => COVEY[t].ok],
      [['color-on-success'], (t) => COVEY[t].onOk],
      [['color-warning', 'color-text-warning'], (t) => RISK[t].write],
      [['color-on-warning'], (t) => COVEY[t].onWarning],
      [['quail-risk-network'], (t) => RISK[t].network],
      [['quail-risk-write'], (t) => RISK[t].write],
      [['quail-risk-exec'], (t) => RISK[t].exec],
      [['quail-bubble-user'], (t) => COVEY[t].you],
      [['quail-switch-on'], (t) => COVEY[t].accent],
      [['quail-switch-thumb-off'], (t) => COVEY[t].muted],
    ];
    for (const [names, expected] of roles) {
      for (const name of names) {
        expect(token(name), `--${name}`).toEqual({ light: expected('light'), dark: expected('dark') });
      }
    }
  });

  it('draws disabled text and icons as muted at 70%, 3:1 or more on every Covey background', () => {
    // Mixed from the muted tokens, which the mapping test pins to Covey, rather than from copies of their values.
    expect(themeValue('color-text-disabled')).toBe('color-mix(in srgb, var(--color-text-secondary) 70%, transparent)');
    expect(themeValue('color-icon-disabled')).toBe('color-mix(in srgb, var(--color-icon-secondary) 70%, transparent)');
    for (const name of ['color-text-disabled', 'color-icon-disabled']) {
      for (const theme of THEMES) {
        const { page, surface, code } = COVEY[theme];
        for (const bg of [page, surface, code]) {
          expect(contrast(paintToken(name, theme, bg), bg), `${theme}: ${name} on ${bg}`).toBeGreaterThanOrEqual(3);
        }
      }
    }
  });

  it('leaves no Astryx grey token that quail reads on the neutral theme', () => {
    const read = new Set([...CSS.matchAll(/var\(--(color-[a-z-]+)/g)].map((m) => m[1]));
    // On-dark, on-light and the overlay are white, near-black and a scrim over images; the rest are Covey's.
    const functional = new Set(['color-on-dark', 'color-on-light', 'color-overlay', 'color-background-green']);
    const syntax = (n: string) => n.startsWith('color-syntax-');
    for (const name of [...read].filter((n) => !functional.has(n) && !syntax(n))) {
      const block = ASTRYX.match(/\[data-astryx-theme\]\s*\{([^}]*)\}/)?.[1] ?? '';
      expect(block, `--${name} is set by Covey`).toMatch(new RegExp(`--${name}:`));
    }
  });

  describe("the status colours Astryx's banners, badges, field statuses, fields and composer read", () => {
    /** The Astryx modules that draw a status: their every colour must be Covey's, and readable. */
    const READERS = [
      'Banner/Banner.js',
      'Badge/Badge.js',
      'FieldStatus/FieldStatus.js',
      'Field/inputStyles.stylex.js',
      'Chat/ChatComposer.js',
    ];
    // A badge's nine hues (blue, purple…) are tags quail never draws; the test below holds it to that.
    const HUES = ['blue', 'cyan', 'green', 'orange', 'pink', 'purple', 'red', 'teal', 'yellow'];
    const hue = (name: string) => HUES.some((h) => name === `color-background-${h}` || name === `color-text-${h}`);
    // Elevation is a shadow, black on any page, as Covey's own popover shadow is.
    const ELEVATION = ['shadow-low', 'shadow-med', 'shadow-high'];
    // Hairlines (Covey's line, 1.4:1 by design) and the focus glow around a field mark no state of their own.
    const DECOR = ['color-border', 'color-border-control', 'color-accent-muted'];
    /** What each status colour is drawn on, and the contrast it needs: 4.5:1 for words, 3:1 for a mark. */
    const PAIRS: [fg: string, bg: string, least: number][] = [
      // A badge: its words on the role's fill.
      ['color-on-info', 'color-info', 4.5],
      ['color-on-success', 'color-success', 4.5],
      ['color-on-warning', 'color-warning', 4.5],
      ['color-on-error', 'color-error', 4.5],
      // A neutral badge.
      ['color-text-primary', 'color-neutral', 4.5],
      // A banner, a field's status line, the composer's warning and error: ink on a tint of the role.
      ['color-on-info-muted', 'color-info-muted', 4.5],
      ['color-on-success-muted', 'color-success-muted', 4.5],
      ['color-on-warning-muted', 'color-warning-muted', 4.5],
      ['color-on-error-muted', 'color-error-muted', 4.5],
      // A banner's card and the composer's popover.
      ['color-text-primary', 'color-background-card', 4.5],
      ['color-text-secondary', 'color-background-card', 4.5],
      ['color-text-secondary', 'color-background-popover', 4.5],
      // A field's status edge and its ring, and the focus ring, against the field.
      ['color-border-error', 'color-background-surface', 3],
      ['color-border-success', 'color-background-surface', 3],
      ['color-border-warning', 'color-background-surface', 3],
      ['shadow-inset-error', 'color-background-surface', 3],
      ['shadow-inset-success', 'color-background-surface', 3],
      ['shadow-inset-warning', 'color-background-surface', 3],
      ['color-accent', 'color-background-surface', 3],
    ];
    const read = [...new Set(READERS.flatMap(tokensRead))];

    it('finds what they read in Astryx’s own source', () => {
      for (const name of ['color-on-warning', 'color-warning-muted', 'color-on-error-muted', 'shadow-inset-error']) {
        expect(read).toContain(name);
      }
    });

    it('are every one Covey’s: none is left at the neutral theme’s value', () => {
      for (const name of read.filter((n) => !hue(n) && !ELEVATION.includes(n))) {
        expect(coveySets(name), `--${name} is set by Covey`).toBe(true);
        const paired = PAIRS.some(([fg, bg]) => fg === name || bg === name);
        expect(paired || DECOR.includes(name), `--${name} has a contrast to meet`).toBe(true);
      }
    });

    it('read at 4.5:1 for words and 3:1 for a mark, on the page and on the surface, in both themes', () => {
      for (const theme of THEMES) {
        for (const ground of [COVEY[theme].page, COVEY[theme].surface]) {
          for (const [fg, bg, least] of PAIRS) {
            const under = paintToken(bg, theme, ground);
            const ratio = contrast(paintToken(fg, theme, under), under);
            expect(ratio, `${theme}: --${fg} on --${bg}`).toBeGreaterThanOrEqual(least);
          }
        }
      }
    });

    it('draw no badge in a hue: quail’s badges are neutral or a status', () => {
      const badges = files(join(ROOT, 'web', 'src')).flatMap((file) =>
        [...readFileSync(file, 'utf8').matchAll(/<Badge\b[^>]*>/g)].map((m) => m[0]),
      );
      expect(badges.length).toBeGreaterThan(0);
      for (const badge of badges) expect(badge, badge).toMatch(/variant="(neutral|info|success|warning|error)"/);
    });

    it('tint a banner with its role 14% over the surface, as the mockup does, and set its words in ink', () => {
      const roles = { info: 'color-info', error: 'color-error', warning: 'color-warning', success: 'color-success' };
      for (const [status, role] of Object.entries(roles)) {
        expect(themeValue(`color-${status}-muted`), status).toBe(
          `color-mix(in srgb, var(--${role}) 14%, var(--color-background-surface))`,
        );
        expect(themeValue(`color-on-${status}-muted`), status).toBe('var(--color-text-primary)');
      }
      // The roles are Covey's: info the accent, error danger, warning the writes colour, success ok.
      for (const theme of THEMES) {
        expect(token('color-info')[theme]).toBe(COVEY[theme].accent);
        expect(token('color-error')[theme]).toBe(COVEY[theme].danger);
        expect(token('color-warning')[theme]).toBe(RISK[theme].write);
        expect(token('color-success')[theme]).toBe(COVEY[theme].ok);
      }
    });

    it("rings a field's status in the role's own colour, and fills a secondary control in Covey's code", () => {
      for (const [status, role] of [
        ['warning', 'color-warning'],
        ['error', 'color-error'],
        ['success', 'color-success'],
      ]) {
        expect(themeValue(`shadow-inset-${status}`), status).toBe(`inset 0 0 0 2px var(--${role})`);
      }
      // Astryx's secondary fill: a secondary button, a dropdown's trigger, a neutral badge. Covey's table has
      // secondary buttons and chips in the code colour.
      expect(themeValue('color-neutral')).toBe('var(--color-background-muted)');
      for (const theme of THEMES) expect(paintToken('color-neutral', theme, '#000000')).toBe(COVEY[theme].code);
    });
  });

  describe('a destructive button: Delete, Remove, Discard', () => {
    /** Astryx reflects a Button's variant onto the button as data-variant, which the neutral theme's own rule reads. */
    const DESTRUCTIVE = '.astryx-button[data-variant="destructive"]';

    it('is the element that selector names: Astryx marks the variant on the button itself', () => {
      const markup = renderToStaticMarkup(createElement(Button, { variant: 'destructive', label: 'Delete' }));
      const button = markup.match(/^<button [^>]*>/)?.[0] ?? '';
      expect(button.match(/class="([^"]*)"/)?.[1].split(' ')).toContain('astryx-button');
      expect(button).toContain('data-variant="destructive"');
    });

    it("is solid danger with on-danger words, as the Covey mockup's .btn.danger is, in both themes", () => {
      // The neutral theme draws it in a banner's error tint, in its own layer, which quail's unlayered rules beat.
      const neutral = NEUTRAL_THEME_CSS.match(/\.astryx-button\[data-variant="destructive"\]\s*\{([^}]*)\}/)?.[1] ?? '';
      expect(normalized(neutral)).toBe(
        'background-color: var(--color-error-muted); color: var(--color-on-error-muted);',
      );
      expect(declaredAtTop(DESTRUCTIVE, 'background-color')).toBe('var(--color-error)');
      expect(declaredAtTop(DESTRUCTIVE, 'color')).toBe('var(--color-on-error)');
      for (const theme of THEMES) {
        expect(paintToken('color-error', theme, COVEY[theme].page), theme).toBe(COVEY[theme].danger);
        expect(paintToken('color-on-error', theme, COVEY[theme].page), theme).toBe(COVEY[theme].onDanger);
      }
    });

    it('reads on-danger at 4.5:1 on the fill, and under the hover and the press Astryx lays over it', () => {
      // Astryx paints a button's hover and press as images of the overlay tokens over its fill, at :hover and :active
      // and, under a finger, from its press controller. Covey's press is sel, a solid that would hide the danger fill
      // and leave the words on grey, so the button may set overlays of its own.
      expect(tokensRead('utils/interactionOverlay.stylex.js')).toEqual(
        expect.arrayContaining(['color-overlay-hover', 'color-overlay-pressed']),
      );
      const overlay = (name: string) => declaredAtTop(DESTRUCTIVE, `--${name}`) ?? `var(--${name})`;
      for (const theme of THEMES) {
        const rest = paintToken('color-error', theme, COVEY[theme].page);
        const hovered = paint(overlay('color-overlay-hover'), theme, rest);
        const pressed = paint(overlay('color-overlay-pressed'), theme, rest);
        const words = paintToken('color-on-error', theme, rest);
        for (const [state, fill] of Object.entries({ rest, hovered, pressed })) {
          expect(contrast(words, fill), `${theme}: on-danger ${state}`).toBeGreaterThanOrEqual(4.5);
        }
        // Each state shows: the hover moves the fill, and the press moves it further.
        expect(hovered, theme).not.toBe(rest);
        expect(contrast(pressed, rest), theme).toBeGreaterThan(contrast(hovered, rest));
      }
    });

    it('rings its focus inside its corners in on-danger, as a primary button is ringed in on-accent', () => {
      // An accent ring would not show on the fill: slate blue and danger red are within 1.1:1 of each other.
      expect(declared(`${DESTRUCTIVE}:focus-visible`, 'box-shadow')).toBe(
        'inset 0 0 0 var(--focus-outline-width) var(--color-on-error)',
      );
      for (const theme of THEMES) {
        expect(contrast(token('color-on-error')[theme], token('color-error')[theme]), theme).toBeGreaterThanOrEqual(3);
      }
    });

    it('leaves banners, field statuses and badges their tints: no quail rule redefines a status tint', () => {
      expect(CSS).not.toMatch(/--color-(?:on-)?(?:info|error|warning|success)-muted\s*:/);
      expect(themeValue('color-error-muted')).toBe(
        'color-mix(in srgb, var(--color-error) 14%, var(--color-background-surface))',
      );
      expect(themeValue('color-on-error-muted')).toBe('var(--color-text-primary)');
    });
  });

  it("edges an approval in its risk's own colour, 3:1 or more against the card in both themes", () => {
    expect(themeValue('quail-risk-edge')).toBe('2px');
    for (const risk of ['network', 'write', 'exec'] as const) {
      expect(declared(`.approval.risk-${risk}`, 'box-shadow'), risk).toBe(
        `inset 0 0 0 var(--quail-risk-edge) var(--quail-risk-${risk})`,
      );
      for (const theme of THEMES) {
        const card = token('color-background-card')[theme];
        expect(contrast(token(`quail-risk-${risk}`)[theme], card), `${theme}: ${risk}`).toBeGreaterThanOrEqual(3);
      }
    }
    // The network has a colour of its own, apart from the writes colour it used to share.
    for (const theme of THEMES) expect(token('quail-risk-network')[theme]).not.toBe(token('quail-risk-write')[theme]);
  });

  it('edges an answered approval in the line colour, its outcome in muted type: the risk colour is for one that waits', () => {
    expect(declared('.approval[data-answered]', 'box-shadow')).toBe(
      'inset 0 0 0 var(--quail-risk-edge) var(--color-border)',
    );
    // As specific as a risk rule and after every one of them, so it wins whatever the risk.
    const at = (selector: string) => rulesOf(CSS).findIndex((r) => r.at.length === 0 && r.selectors.includes(selector));
    for (const risk of ['network', 'write', 'exec']) {
      expect(at('.approval[data-answered]'), risk).toBeGreaterThan(at(`.approval.risk-${risk}`));
    }
    expect(declaredAtTop('.approval-answer', 'color')).toBe('var(--color-text-secondary)');
  });

  it('mixes the hover from the ink token, not a copy of its value', () => {
    expect(themeValue('color-overlay-hover')).toBe('color-mix(in srgb, var(--color-text-primary) 6%, transparent)');
  });

  it('reads the syntax colours at 4.5:1 on the code background in both themes', () => {
    const names = [...new Set([...ASTRYX.matchAll(/--(color-syntax-[a-z-]+):/g)].map((m) => m[1]))].filter(
      (n) => !/-(background|marker)$/.test(n),
    );
    expect(names.length).toBeGreaterThanOrEqual(13);
    for (const theme of THEMES) {
      expect(token('color-syntax-background')[theme]).toBe(COVEY[theme].code);
      for (const name of names) {
        const ratio = contrast(token(name)[theme], COVEY[theme].code);
        expect(ratio, `${theme}: --${name}`).toBeGreaterThanOrEqual(4.5);
      }
    }
  });

  it('puts no secondary text inside your bubble', () => {
    // Muted text on the dark bubble reaches only 4.2:1.
    const rules = [...CSS.matchAll(/([^{}]+)\{([^}]*)\}/g)].filter(([, selector]) => selector.includes('.user-bubble'));
    expect(rules.length).toBeGreaterThan(0);
    for (const [, selector, body] of rules) {
      expect(body, selector.trim()).not.toMatch(/(?<![-\w])color:\s*var\(--color-text-secondary\)/);
    }
  });

  it('rounds what holds words at Covey’s sizes, and keeps pills only for the avatar', () => {
    // Text fields 10px, cards 18px, the composer 22px, inline code and tags 6px, the transcript's bubbles 20px.
    expect(themeValue('radius-element')).toBe('0.625rem');
    expect(themeValue('radius-container')).toBe('1.125rem');
    expect(themeValue('radius-page')).toBe('1.375rem');
    expect(themeValue('radius-chat')).toBe('1.375rem');
    expect(themeValue('radius-inner')).toBe('0.375rem');
    expect(themeValue('quail-bubble-radius')).toBe('1.25rem');
    // Nothing is a pill. --radius-full keeps Astryx's value and quail's rules never read it; the avatar is the only
    // thing drawn fully round, whichever way a rule might write it.
    expect(themeValue('radius-full')).toBeUndefined();
    expect(CSS).not.toContain('--radius-full');
    const round = rulesOf(CSS)
      .filter((r) => decls(r.body).some(([p, v]) => /radius/.test(p) && /(?:^|\s)(?:50%|100%|9999px)/.test(v)))
      .flatMap((r) => r.selectors);
    expect(round).toEqual(['.shell-avatar']);
    // Astryx draws a status dot as a disc; in Covey it is a square, a pixel.
    expect(declared('.astryx-status-dot', 'border-radius')).toBe('0');
    // A map legend's number and a badge hold words: round, at a tag's 6px.
    expect(declared('.map-legend-mark', 'border-radius')).toBe('var(--radius-inner)');
    expect(declared('.astryx-badge', 'border-radius')).toBe('var(--radius-inner)');
    // Astryx draws a badge as a pill, on the element that carries the class this rule reads.
    const badge = renderToStaticMarkup(createElement(Badge, { variant: 'neutral', label: 'auto' }));
    const classes = badge.match(/^<span class="([^"]+)"/)?.[1].split(' ') ?? [];
    expect(classes).toContain('astryx-badge');
    const pill = (c: string) =>
      new RegExp(`\\.${c}(?![\\w-])[^{]*\\{[^}]*border-radius:\\s*var\\(--radius-full\\)`).test(ASTRYX_CORE);
    expect(classes.some(pill)).toBe(true);
  });

  it('gives every control you press or choose pixel corners, filled and unoutlined', () => {
    // The three corners, copied from the Covey mockup (screens.html): its --pix (3px steps, 6px deep), its --pix-s
    // (2px steps, 4px deep), and the single 2px notch of its tick box.
    expect(themeValue('quail-pix-l')).toBe(
      'polygon(0 6px, 3px 6px, 3px 3px, 6px 3px, 6px 0, calc(100% - 6px) 0, calc(100% - 6px) 3px, ' +
        'calc(100% - 3px) 3px, calc(100% - 3px) 6px, 100% 6px, 100% calc(100% - 6px), calc(100% - 3px) calc(100% - 6px), ' +
        'calc(100% - 3px) calc(100% - 3px), calc(100% - 6px) calc(100% - 3px), calc(100% - 6px) 100%, 6px 100%, ' +
        '6px calc(100% - 3px), 3px calc(100% - 3px), 3px calc(100% - 6px), 0 calc(100% - 6px))',
    );
    expect(themeValue('quail-pix-m')).toBe(
      'polygon(0 4px, 2px 4px, 2px 2px, 4px 2px, 4px 0, calc(100% - 4px) 0, calc(100% - 4px) 2px, ' +
        'calc(100% - 2px) 2px, calc(100% - 2px) 4px, 100% 4px, 100% calc(100% - 4px), calc(100% - 2px) calc(100% - 4px), ' +
        'calc(100% - 2px) calc(100% - 2px), calc(100% - 4px) calc(100% - 2px), calc(100% - 4px) 100%, 4px 100%, ' +
        '4px calc(100% - 2px), 2px calc(100% - 2px), 2px calc(100% - 4px), 0 calc(100% - 4px))',
    );
    expect(themeValue('quail-pix-s')).toBe(
      'polygon(0 2px, 2px 2px, 2px 0, calc(100% - 2px) 0, calc(100% - 2px) 2px, 100% 2px, 100% calc(100% - 2px), ' +
        'calc(100% - 2px) calc(100% - 2px), calc(100% - 2px) 100%, 2px 100%, 2px calc(100% - 2px), 0 calc(100% - 2px))',
    );
    const rules = rulesOf(CSS);
    for (const selector of PIXEL_SELECTORS) {
      const own = rules.filter((r) => r.selectors.includes(selector));
      expect(
        own.some((r) => /clip-path:\s*var\(--quail-pix-[lms](?:-hit)?\)/.test(r.body)),
        `${selector} is clipped`,
      ).toBe(true);
      // A rounded fill would show inside the steps. A pseudo-element of quail's own has no radius to take off.
      if (!selector.includes('::')) {
        expect(
          own.some((r) => /border-radius:\s*0;/.test(r.body)),
          `${selector} is square under its corners`,
        ).toBe(true);
      }
      // The steps would cut a border, or a hairline drawn as a shadow; the one shadow allowed is the focus ring, which
      // is drawn inside them: in the accent, or in the words' colour on an accent or danger fill.
      for (const rule of rules.filter((r) => r.selectors.some((s) => naming(selector).test(s)))) {
        for (const [property, value] of decls(rule.body)) {
          const where = `${rule.selectors.join(', ')}: ${property}`;
          if (/^border(?!.*radius)/.test(property)) expect(value, where).toMatch(/^(0|none)$/);
          if (property === 'box-shadow') {
            expect(value, where).toMatch(
              /^(none|inset 0 0 0 var\(--focus-outline-width\) var\(--color-(accent|on-accent|on-error)\))$/,
            );
          }
        }
      }
    }
  });

  it("keeps a control's touch hit band whole on a phone: its corners reach out over the band", () => {
    const core = (file: string) => readFileSync(join(ROOT, 'node_modules/@astryxdesign/core/dist', file), 'utf8');
    // Under a coarse pointer Astryx grows a button and a segmented choice to a 44px target with a band past its box,
    // and writes how far the band reaches past each side on the control itself. A clip cuts hit-testing too.
    const hitArea = core('utils/hitArea.js');
    const SIDES = ['top', 'right', 'bottom', 'left'];
    for (const side of SIDES) expect(hitArea).toContain(`${side}: '--astryx-hit-inset-${side}'`);
    for (const host of ['Button/Button.js', 'SegmentedControl/SegmentedControlItem.js', 'List/ListItem.js']) {
      expect(core(host), host).toContain('touchHitAreaStyles.layer');
    }
    // The -hit corners are declared on the controls, not on the theme: a custom property resolves var() where it is
    // declared, so on the theme the insets would read as none.
    const hosts = [
      '.astryx-button',
      '.astryx-segmented-control-item',
      '.pix-l',
      '.pix-m',
      '.pix-s',
      '.composer-pick',
      '.model-rows .astryx-list-item',
      '.view3d-slider .astryx-slider-thumb',
    ];
    for (const size of ['l', 'm', 's']) {
      const name = `--quail-pix-${size}-hit`;
      expect(themeValue(name.slice(2)), `${name} is not on the theme`).toBeUndefined();
      for (const host of hosts) expect(hostValue(host, name), `${name} on ${host}`).toBeDefined();
      const polygon = hostValue('.astryx-button', name) ?? '';
      // Every side's inset, each with a length fallback: a bare 0 in calc() would void the whole clip.
      for (const side of SIDES) expect(polygon, name).toContain(`var(--astryx-hit-inset-${side}, 0px)`);
      expect(polygon.match(/var\(--astryx-hit-inset-[a-z]+\b(?!, 0px\))/g), name).toBeNull();
      // Each inset moves its own edge: left and right in x, top and bottom in y.
      for (const [x, y] of polygonPoints(polygon)) {
        expect(x, `${name}: ${x} ${y}`).not.toMatch(/top|bottom/);
        expect(y, `${name}: ${x} ${y}`).not.toMatch(/left|right/);
      }
      // With no insets the corners are the plain ones, so the steps stay at the box's corners.
      expect(withoutInsets(polygon), name).toBe(themeValue(`quail-pix-${size}`));
    }
    // Those controls are clipped by them, and lose the outer shadow that would now show beside the box.
    expect(declared('.astryx-button', 'clip-path')).toBe('var(--quail-pix-m-hit)');
    expect(declared('.astryx-segmented-control-item', 'clip-path')).toBe('var(--quail-pix-m-hit)');
    // A row of a List with something to do when pressed is a touch target too: the model picker's.
    expect(declared('.model-rows .astryx-list-item', 'clip-path')).toBe('var(--quail-pix-m-hit)');
    for (const size of ['l', 'm', 's'])
      expect(declared(`.pix-${size}`, 'clip-path')).toBe(`var(--quail-pix-${size}-hit)`);
    for (const selector of ['.astryx-button', '.astryx-segmented-control-item', '.astryx-segmented-control']) {
      expect(declared(selector, 'box-shadow'), selector).toBe('none');
    }
    for (const host of ['.astryx-button', '.astryx-segmented-control-item']) {
      for (const rule of rulesOf(CSS).filter((r) =>
        r.selectors.some((s) => naming(host).test(s) && !s.includes('::')),
      )) {
        const clip = decls(rule.body).find(([p]) => p === 'clip-path')?.[1];
        if (clip !== undefined) expect(clip, rule.selectors.join(', ')).toMatch(/^var\(--quail-pix-[lms]-hit\)$/);
      }
    }
    // A segmented control's own clip would cut its choices' bands, and their insets are not on it: under a coarse
    // pointer its straight edges reach out by the furthest a band can reach, half Astryx's 44px minimum target.
    expect(hitArea).toContain('MIN_TOUCH_TARGET = 44');
    expect(themeValue('quail-touch-reach')).toBe('22px');
    const coarse = rulesOf(CSS).filter(
      (r) =>
        r.at.length === 1 &&
        r.at[0] === '@media (pointer: coarse)' &&
        r.selectors.includes('.astryx-segmented-control'),
    );
    expect(coarse.flatMap((r) => decls(r.body)).find(([p]) => p === 'clip-path')?.[1]).toBe('var(--quail-pix-l-reach)');
    const reach = themeValue('quail-pix-l-reach') ?? '';
    expect(
      reach
        .replace(/calc\(var\(--quail-touch-reach\) \* -1\)/g, '0')
        .replace(/calc\(100% \+ var\(--quail-touch-reach\)\)/g, '100%'),
    ).toBe(themeValue('quail-pix-l'));
    expect(reach).toContain('--quail-touch-reach');
  });

  it("squares the 3D viewer's clip slider and gives its thumb the medium corners, keeping its touch band", () => {
    const slider = readFileSync(join(ROOT, 'node_modules/@astryxdesign/core/dist/Slider/Slider.js'), 'utf8');
    // Astryx's Slider: a thumb and a track with theme class names, each round (--radius-full), and the fill in a
    // round clip with no class, drawn as the track's next sibling.
    expect(slider).toContain("themeProps('slider-thumb'");
    expect(slider).toContain("themeProps('slider-track'");
    const afterTrack = slider.slice(slider.indexOf("themeProps('slider-track'"));
    const sibling = afterTrack.slice(afterTrack.indexOf('_jsx("div"'), afterTrack.indexOf('styles.fillClip,'));
    expect(sibling).toMatch(/^_jsx\("div", \{\s*"aria-hidden": "true",\s*\.\.\.stylex\.props\($/);
    const round = (part: string) => {
      const classes = [
        ...(slider.match(new RegExp(`\\n  ${part}: \\{([^}]*)\\}`))?.[1] ?? '').matchAll(/: "([\w ]+)"/g),
      ];
      return classes
        .flatMap((m) => m[1].split(' '))
        .some((c) => new RegExp(`\\.${c}(?![\\w-])[^{]*\\{border-radius:var\\(--radius-full\\)\\}`).test(ASTRYX_CORE));
    };
    for (const part of ['thumb', 'track', 'fillClip']) expect(round(part), part).toBe(true);
    const thumb = '.view3d-slider .astryx-slider-thumb';
    expect(declared(thumb, 'clip-path')).toBe('var(--quail-pix-m-hit)');
    for (const part of [
      '.view3d-slider .astryx-slider-track',
      '.view3d-slider .astryx-slider-track + [aria-hidden="true"]',
    ]) {
      expect(declared(part, 'border-radius'), part).toBe('0');
    }
    // Under a finger the thumb's ::before reaches out by the insets the Slider writes on it as --_slider-hit-*, which
    // are negative; the -hit corners read them as the reach past each side, so the clip keeps the band whole.
    for (const [side, name] of [
      ['top', 'top'],
      ['bottom', 'bottom'],
      ['left', 'start'],
      ['right', 'end'],
    ]) {
      expect(slider).toContain(`'--_slider-hit-${name}'`);
      expect(hostValue(thumb, `--astryx-hit-inset-${side}`), side).toBe(`calc(var(--_slider-hit-${name}, 0px) * -1)`);
    }
  });

  it('rings a focused pixel control inside its corners', () => {
    const ring = /box-shadow:\s*inset 0 0 0 var\(--focus-outline-width\) var\(--color-accent\)/;
    const onAccentRing = /box-shadow:\s*inset 0 0 0 var\(--focus-outline-width\) var\(--color-on-accent\)/;
    const rules = rulesOf(CSS);
    // The pixel classes and Astryx's button lose the outline, which the corners would cut, for a ring inside them.
    const own = ['.pix-l', '.pix-m', '.pix-s', '.astryx-button'].map((s) => `${s}:focus-visible`);
    const shared = rules.find((r) => own.every((s) => r.selectors.includes(s)));
    expect(shared?.body).toMatch(ring);
    expect(shared?.body).toMatch(/outline:\s*none/);
    // Every pixel control has the ring, on itself or on the part of it that takes the focus, named as a whole: 2px
    // wide, Astryx's own focus outline width (a literal length may not appear in app.css).
    // A Selector keeps the focus on its button and names the highlighted row with aria-activedescendant, so a row
    // never holds the focus and its highlight is what the keyboard moves.
    const selectorSource = readFileSync(
      join(ROOT, 'node_modules/@astryxdesign/core/dist/Selector/Selector.js'),
      'utf8',
    );
    expect(selectorSource).toMatch(
      /"aria-activedescendant": [^,]*highlightedIndex >= 0 \? getItemId\(highlightedIndex\)/,
    );
    // The row the keys moved to also has Astryx's focus outline, inside its box at the ring's width, which the
    // corners cut as they cut the ring: so a keyboard reader still sees where the keys are.
    expect(selectorSource).toContain('isKeyboardHighlighted && styles.itemKeyboardHighlighted');
    const keyboardMark = selectorSource.match(/itemKeyboardHighlighted: \{([^}]*)\}/)?.[1] ?? '';
    const markClasses = [...keyboardMark.matchAll(/: "([\w ]+)"/g)].flatMap((m) => m[1].split(' '));
    const marked = new Map(
      markClasses.flatMap((c) =>
        [...ASTRYX_CORE.matchAll(new RegExp(`\\.${c}(?![\\w-])[^{]*\\{([^}]*)\\}`, 'g'))].flatMap((m) => decls(m[1])),
      ),
    );
    expect(marked.get('outline-style')).toBe('var(--focus-outline-style)');
    expect(marked.get('outline-width')).toBe('var(--focus-outline-width)');
    expect(marked.get('outline-color')).toBe('var(--focus-outline-color)');
    expect(marked.get('outline-offset')).toBe('calc(-1 * var(--focus-outline-width))');
    // The picker's surface holds its controls, each of them ringed as a pixel control of its own.
    for (const control of ['.model-rows .astryx-list-item', '.pix-l', '.astryx-button']) {
      expect(PIXEL_SELECTORS, control).toContain(control);
    }
    const unfocused = [...MARKED_BY_HIGHLIGHT, ...HOLDS_CONTROLS];
    for (const selector of PIXEL_SELECTORS.filter((s) => !unfocused.includes(s))) {
      const target = FOCUSED_BY[selector] ?? selector;
      if (target !== selector) expect(PIXEL_SELECTORS, `${selector} is focused by ${target}`).toContain(target);
      const focused = rules.filter((r) =>
        r.selectors.some((s) => s.includes(':focus-visible') && naming(target).test(s.replace(/:focus-visible/g, ''))),
      );
      expect(
        focused.some((r) => (ACCENT_FILLED.includes(target) ? onAccentRing : ring).test(r.body)),
        `${selector} is ringed inside its corners`,
      ).toBe(true);
    }
    expect(ASTRYX_CORE).toMatch(/--focus-outline-width:\s*2px/);
    // An accent ring would not show on an accent fill, so there it is drawn in the colour that goes on the accent.
    for (const selector of [
      '.astryx-button[data-variant="primary"]:focus-visible',
      ':focus-visible + .astryx-switch[data-checked]',
      ':focus-visible + * > .astryx-checkbox-indicator[data-checked]::before',
      ...ACCENT_FILLED.map((s) => `${s}:focus-visible`),
    ]) {
      expect(declared(selector, 'box-shadow'), selector).toBe(
        'inset 0 0 0 var(--focus-outline-width) var(--color-on-accent)',
      );
    }
    for (const theme of THEMES) {
      expect(contrast(token('color-on-accent')[theme], token('color-accent')[theme]), theme).toBeGreaterThanOrEqual(3);
    }
  });

  it('stops every animation and transition under Reduce Motion', () => {
    const { moving, unstopped } = unstoppedMotion(CSS);
    expect(unstopped).toEqual([]);
    // The bird's hop, the bubble, the nest, the chevron, the thumbnails, and the pixel controls' own steps.
    expect(moving).toBeGreaterThanOrEqual(10);
  });

  it('names the shared motion: a soft ease for what glides, and the timings that later moments reuse', () => {
    expect(themeValue('quail-ease-soft')).toBe('cubic-bezier(0.2, 0.8, 0.2, 1)');
    expect(themeValue('quail-glide')).toBe('280ms');
    expect(themeValue('quail-snap')).toBe('150ms');
    expect(themeValue('quail-fade-out')).toBe('160ms');
  });

  describe('motion through the conversation', () => {
    /** A @keyframes block's text, whitespace collapsed. */
    const keyframes = (name: string) =>
      normalized(CSS.match(new RegExp(`@keyframes ${name}\\s*\\{((?:[^{}]|\\{[^{}]*\\})*)\\}`))?.[1] ?? '');
    const stopped = (selector: string) =>
      expect(declaredWhere(selector, 'animation'), selector).toContainEqual({ at: REDUCE_MOTION, value: 'none' });

    it('fades arrivals in from their age', () => {
      expect(themeValue('quail-arrive')).toBe(`${ARRIVE_MS}ms`);
      expect(declaredAtTop('.arrive', 'animation-name')).toBe('arrive');
      expect(declaredAtTop('.arrive', 'animation-duration')).toBe('var(--quail-arrive)');
      // The negative age starts the fade as far in as the piece is old: never delayed past its arrival.
      expect(declaredAtTop('.arrive', 'animation-delay')).toBe('var(--arrive-age)');
      expect(keyframes('arrive')).toBe('from { opacity: 0; }');
      stopped('.arrive');
    });

    it("raises the owner's new message 18px out of the composer, on the soft glide", () => {
      expect(themeValue('quail-rise-message')).toBe('18px');
      expect(declaredAtTop('.rise-message', 'animation')).toBe('rise var(--quail-glide) var(--quail-ease-soft)');
      expect(declaredAtTop('.rise-message', '--rise-by')).toBe('var(--quail-rise-message)');
      expect(keyframes('rise')).toBe('from { opacity: 0; transform: translateY(var(--rise-by)); }');
      stopped('.rise-message');
    });

    it('raises a code block, an approval and a notice 6 to 12px on the same glide', () => {
      for (const [selector, token] of [
        ['.rise-code', 'quail-rise-code'],
        ['.rise-card', 'quail-rise-card'],
        ['.rise-notice', 'quail-rise-notice'],
      ]) {
        const px = Number.parseFloat(themeValue(token) ?? '');
        expect(px, token).toBeGreaterThanOrEqual(6);
        expect(px, token).toBeLessThanOrEqual(12);
        expect(declaredAtTop(selector, 'animation'), selector).toBe('rise var(--quail-glide) var(--quail-ease-soft)');
        expect(declaredAtTop(selector, '--rise-by'), selector).toBe(`var(--${token})`);
        stopped(selector);
      }
    });

    it('drops a new step 7px with a pixel of overshoot over 240ms', () => {
      expect(themeValue('quail-step')).toBe('240ms');
      expect(themeValue('quail-step-drop')).toBe('7px');
      expect(themeValue('quail-step-overshoot')).toBe('1px');
      expect(declaredAtTop('.step-in', 'animation')).toBe('step-in var(--quail-step) ease-out');
      expect(keyframes('step-in')).toBe(
        'from { opacity: 0; transform: translateY(calc(var(--quail-step-drop) * -1)); } 65% { opacity: 1; transform: translateY(var(--quail-step-overshoot)); }',
      );
      stopped('.step-in');
    });

    it('dips the send button over 220ms on each send, under two names so every send starts it again', () => {
      expect(themeValue('quail-send-dip')).toBe('220ms');
      expect(themeValue('quail-send-dip-scale')).toBe('0.86');
      for (const turn of ['a', 'b']) {
        const selector = `.astryx-chat-send-button[data-dip="${turn}"]`;
        expect(declaredAtTop(selector, 'animation')).toBe(
          `send-dip-${turn} var(--quail-send-dip) var(--quail-ease-soft)`,
        );
        expect(keyframes(`send-dip-${turn}`)).toBe('50% { transform: scale(var(--quail-send-dip-scale)); }');
        stopped(selector);
      }
    });
  });

  it('draws a switch as a pixel track whose square thumb glides across', () => {
    expect(declared('.astryx-switch', 'clip-path')).toBe('var(--quail-pix-m)');
    expect(declared('.astryx-switch-thumb', 'border-radius')).toBe('0');
    // Astryx moves the thumb by its transform as it grows it; these time that on the soft ease.
    expect(declared('.astryx-switch-thumb', 'transition-duration')).toBe('var(--quail-switch)');
    expect(declared('.astryx-switch-thumb', 'transition-timing-function')).toBe('var(--quail-ease-soft)');
    expect(themeValue('quail-switch')).toBe('140ms');
  });

  it('lists queued messages under a small muted label, each a pixel-cornered row on one line, cut with …', () => {
    expect(declared('.queued-label', 'color')).toBe('var(--color-text-secondary)');
    expect(declared('.queued-label', 'font-size')).toBe('var(--font-size-sm)');
    expect(declared('.queued-edit', 'background-color')).toBe('var(--color-background-muted)');
    expect(declared('.queued-edit', 'text-overflow')).toBe('ellipsis');
    expect(declared('.queued-edit', 'white-space')).toBe('nowrap');
    expect(declared('.queued-edit', 'min-width')).toBe('0');
    const source = readFileSync(join(__dirname, '..', 'web', 'src', 'views', 'Composer.tsx'), 'utf8');
    expect(source).toContain('className="queued-edit pix-s"');
  });

  it("labels the status line's auto switch in the muted type of the line's other words", () => {
    expect(declared('.auto-switch .astryx-switch-label', 'color')).toBe('var(--color-text-secondary)');
    expect(declared('.auto-switch .astryx-switch-label', 'font-weight')).toBe('var(--font-weight-normal)');
  });

  it('shows an off switch by its thumb: 3:1 against its track and the page around it, in both themes', () => {
    // The off track is Covey's line, which is 1.4:1 on the surface: too faint to show the control on its own.
    expect(declared('.astryx-switch:not([data-checked]) .astryx-switch-thumb', 'background-color')).toBe(
      'var(--quail-switch-thumb-off)',
    );
    const offTrack = neutralTheme.components?.switch?.base as Record<string, string> | undefined;
    expect(offTrack?.['--color-background-gray']).toBe('var(--color-border-emphasized)');
    for (const theme of THEMES) {
      const thumb = token('quail-switch-thumb-off')[theme];
      const around: [string, string][] = [
        ['track', token('color-border-emphasized')[theme]],
        ['surface', token('color-background-surface')[theme]],
        ['page', token('color-background-body')[theme]],
      ];
      for (const [name, colour] of around) {
        expect(contrast(thumb, colour), `${theme}: off thumb on the ${name}`).toBeGreaterThanOrEqual(3);
      }
    }
  });

  it("glides a segmented control's bar from choice to choice", () => {
    expect(declaredAtTop('.astryx-segmented-control', 'clip-path')).toBe('var(--quail-pix-l)');
    // The bar is the chosen item's own fill, and while it moves, the control's ::before, which copies that fill.
    expect(declaredAtTop('.astryx-segmented-control-item', 'clip-path')).toBe('var(--quail-pix-m-hit)');
    expect(declaredAtTop('.astryx-segmented-control::before', 'clip-path')).toBe('var(--quail-pix-m)');
    // Astryx times the bar's move by the item's own transition.
    expect(declared('.astryx-segmented-control-item', 'transition-duration')).toBe('var(--quail-snap)');
    expect(declared('.astryx-segmented-control-item', 'transition-timing-function')).toBe('var(--quail-ease-soft)');
    const motion = readFileSync(
      join(ROOT, 'node_modules/@astryxdesign/core/dist/SegmentedControl/useSegmentedSelectionMotion.js'),
      'utf8',
    );
    expect(motion).toContain('readThemeTiming(segment)');
  });

  it('opens menus smoothly and fades them shut in less', () => {
    const core = (file: string) => readFileSync(join(ROOT, 'node_modules/@astryxdesign/core/dist', file), 'utf8');
    // Every menu and picker opens in a popover whose surface, the box that paints it, plays Astryx's entrance; the
    // surface sits in a [popover] layer of the browser's own.
    expect(core('Popover/usePopover.js')).toContain("themeProps('popover')");
    expect(core('Layer/useLayer.js')).toContain("popover: lightDismiss ? 'auto' : 'manual'");
    for (const host of ['Selector/Selector.js', 'DropdownMenu/DropdownMenu.js']) {
      expect(core(host), host).toMatch(/xstyle: layerAnimations\[placement/);
    }
    // Open: that entrance on Astryx's own curve over the snap.
    expect(declared('.astryx-popover', 'animation-duration')).toBe('var(--quail-snap)');
    expect(declared('.astryx-popover', 'animation-timing-function')).toBeUndefined();
    // Shut: a closed layer leaves the page at once unless its closed state moves display, and Astryx then keeps it
    // placed until what runs in it ends. Its surface fades out over the shut, which is shorter than the snap.
    expect(core('Layer/useLayer.js')).toContain("behavior === 'allow-discrete'");
    expect(themeValue('quail-menu-shut')).toBe('120ms');
    const closed = (selector: string, property: string) => normalized(declaredAtTop(selector, property) ?? '');
    // Kept on top only where the browser can move overlay: elsewhere (Safari) the layer would leave the top layer at
    // once and draw its last frames under the page, so there it closes at once.
    expect(declaredWhere('[popover]:not(:popover-open):has(> .astryx-popover)', 'transition')).toEqual([
      {
        at: MOVES_OVERLAY,
        value: 'display var(--quail-menu-shut) allow-discrete, overlay var(--quail-menu-shut) allow-discrete',
      },
      { at: REDUCE_MOTION, value: 'none' },
    ]);
    expect(closed('[popover]:not(:popover-open) > .astryx-popover', 'opacity')).toBe('0');
    expect(closed('[popover]:not(:popover-open) > .astryx-popover', 'transition')).toBe(
      'opacity var(--quail-menu-shut) ease-in',
    );
  });

  it('takes no press on a menu that is shutting, which would run an item twice', () => {
    // Astryx's menu items run their action on any click, with no look at whether the menu is still open.
    const item = readFileSync(
      join(ROOT, 'node_modules/@astryxdesign/core/dist/DropdownMenu/DropdownMenuItem.js'),
      'utf8',
    );
    expect(item).not.toMatch(/isOpen|:popover-open/);
    expect(declaredAtTop('[popover]:not(:popover-open) > .astryx-popover', 'pointer-events')).toBe('none');
    for (const shut of ['.model-dialog-shut', '.model-dialog-shut::backdrop']) {
      expect(declaredAtTop(shut, 'pointer-events'), shut).toBe('none');
    }
  });

  it("draws the model picker as a popover: the large corner, the menus' shadow, and their snap", () => {
    const dialog = readFileSync(join(ROOT, 'node_modules/@astryxdesign/core/dist/Dialog/Dialog.js'), 'utf8');
    // Astryx's dialog is a native <dialog> with the picker's class, a surface with a box shadow, in the top layer;
    // inside it is one box (around context providers that draw nothing), which fills it and takes its corners.
    expect(dialog).toContain('return /*#__PURE__*/_jsx("dialog", {');
    expect(dialog).toMatch(/opensSettled && styles\.openSettled, xstyle\), className, style\)/);
    expect(dialog).toContain('const innerContent = /*#__PURE__*/_jsx("div", {');
    expect(dialog).toMatch(/LayerContentBoundary, \{\s*children: innerContent\s*\}/);
    expect(dialog).toContain('kGVxlE: "x1kcpxr7"');
    expect(ASTRYX_CORE).toMatch(/\.x1kcpxr7[^{]*\{box-shadow:var\(--shadow-high\)\}/);
    // The dialog is the wrapper, as nothing outside the top layer is drawn with it: clear, with the drop shadow.
    expect(declaredAtTop('.model-dialog', 'background-color')).toBe('transparent');
    expect(declaredAtTop('.model-dialog', 'box-shadow')).toBe('none');
    expect(declaredAtTop('.model-dialog', 'border-radius')).toBe('0');
    expect(declaredAtTop('.model-dialog', 'filter')).toBe('var(--quail-popover-shadow)');
    expect(declaredAtTop('.model-dialog > div', 'clip-path')).toBe('var(--quail-pix-l)');
    expect(declaredAtTop('.model-dialog > div', 'background-color')).toBe('var(--color-background-surface)');
    // It opens over --quail-snap on Astryx's own curve, and fades shut over --quail-menu-shut with the shade behind
    // it, kept on top only where the browser can move overlay: smoothly, since three steps over a dialog this size
    // read as dropped frames. Under Reduce Motion it opens and shuts at once.
    expect(declaredAtTop('.model-dialog', 'animation-duration')).toBe('var(--quail-snap)');
    expect(declaredAtTop('.model-dialog', 'animation-timing-function')).toBeUndefined();
    expect(declaredWhere('.model-dialog', 'animation')).toEqual([{ at: REDUCE_MOTION, value: 'none' }]);
    expect(declaredWhere('.model-dialog-shut', 'transition')).toEqual([
      {
        at: MOVES_OVERLAY,
        value:
          'opacity var(--quail-menu-shut) ease-in, display var(--quail-menu-shut) allow-discrete, ' +
          'overlay var(--quail-menu-shut) allow-discrete',
      },
      { at: REDUCE_MOTION, value: 'none' },
    ]);
    expect(declaredAtTop('.model-dialog-shut::backdrop', 'opacity')).toBe('0');
    expect(declaredWhere('.model-dialog-shut::backdrop', 'transition')).toEqual([
      { at: MOVES_OVERLAY, value: 'opacity var(--quail-menu-shut) ease-in' },
      { at: REDUCE_MOTION, value: 'none' },
    ]);
  });

  it.each(THEMES)("tags a model picker's row in the accent on its own ground, readable on any row, in %s", (theme) => {
    // The tint is laid over the surface in the tag, so the highlighted row's darker fill does not darken it.
    expect(declaredAtTop('.model-tag', 'background-color')).toBe('var(--color-background-surface)');
    expect(declaredAtTop('.model-tag', 'background-image')).toBe(
      'linear-gradient(var(--color-accent-muted), var(--color-accent-muted))',
    );
    expect(declaredAtTop('.model-tag', 'color')).toBe('var(--color-text-accent)');
    const tag = composite(token('color-accent-muted')[theme], token('color-background-surface')[theme]);
    expect(contrast(token('color-text-accent')[theme], tag)).toBeGreaterThanOrEqual(4.5);
  });

  it("casts a menu's shadow from a wrapper, since its corners would clip a box shadow", () => {
    // The drop shadow of Covey's mockup (screens.html's model picker), which follows the stepped corners.
    expect(themeValue('quail-popover-shadow')).toBe('drop-shadow(0 14px 26px rgb(0 0 0 / 0.28))');
    expect(declared('.astryx-popover', 'box-shadow')).toBe('none');
    expect(declared('[popover]:has(> .astryx-popover)', 'filter')).toBe('var(--quail-popover-shadow)');
    // The composer's command menu is a card of quail's own, edged by a hairline the corners would cut.
    expect(declared('.menu', 'border')).toBe('0');
    expect(declared('.menu-lift', 'filter')).toBe('var(--quail-popover-shadow)');
  });

  it("floats the composer's menu over the page, above the box or below it, inside the room it was measured", () => {
    // Out of the flow, against the composer's box: opening it moves nothing on the page (home's bird and greeting
    // jumped 165px when it opened in the column).
    expect(declared('.composer', 'position')).toBe('relative');
    expect(declared('.menu-lift', 'position')).toBe('absolute');
    expect(declared('.menu-lift', 'inset-inline')).toBe('0');
    expect(declared('.menu-lift', 'inset-block-end')).toBe('calc(100% + var(--spacing-1))');
    expect(declared('.menu-lift[data-side="below"]', 'inset-block-start')).toBe('calc(100% + var(--spacing-1))');
    expect(declared('.menu-lift[data-side="below"]', 'inset-block-end')).toBe('auto');
    expect(declared('.menu-lift', 'z-index')).toBe('1');
    // The room the composer measured, the gaps already off (roomAround); the menu shrinks to it and scrolls.
    expect(declared('.menu-lift', 'max-height')).toBe('var(--menu-room)');
    expect(declared('.menu-lift', 'flex-direction')).toBe('column');
    expect(declared('.menu', 'min-height')).toBe('0');
    expect(declared('.menu', 'overflow-y')).toBe('auto');
  });

  it("sets each row of the composer's menu on one line: the name, then its words in muted type, cut with …", () => {
    // One line where there were two (58px), so the menu shows twice as many: 4px above and below a 20px line.
    expect(declaredAtTop('.menu-option', 'display')).toBe('flex');
    expect(declaredAtTop('.menu-option', 'flex-direction')).toBeUndefined();
    expect(declaredAtTop('.menu-option', 'align-items')).toBe('baseline');
    expect(declaredAtTop('.menu-option', 'padding-block')).toBe('var(--spacing-1)');
    // Under a finger the row is 44px tall again, a touch target: 12px above and below its line.
    expect(declaredWhere('.menu-option', 'padding-block')).toContainEqual({
      at: '@media (pointer: coarse)',
      value: 'var(--spacing-3)',
    });
    // The names line up in a column wide enough for the longest command, and a long path is cut rather than wrapped.
    expect(declared('.menu-name', 'min-inline-size')).toBe('calc(var(--spacing-8) * 3)');
    for (const part of ['.menu-name', '.menu-hint']) {
      expect(declared(part, 'white-space'), part).toBe('nowrap');
      expect(declared(part, 'overflow'), part).toBe('hidden');
      expect(declared(part, 'text-overflow'), part).toBe('ellipsis');
    }
    // The words take what is left of the row, and give way first.
    expect(declared('.menu-hint', 'flex')).toBe('1');
    expect(declared('.menu-hint', 'min-width')).toBe('0');
    expect(declared('.menu-hint', 'color')).toBe('var(--color-text-secondary)');
  });

  it("heads each group of the composer's menu with a small muted heading, in line with the names under it", () => {
    expect(declared('.menu-heading', 'color')).toBe('var(--color-text-secondary)');
    expect(declared('.menu-heading', 'font-size')).toBe('var(--text-supporting-size)');
    expect(declared('.menu-heading', 'font-weight')).toBe('var(--font-weight-medium)');
    expect(declared('.menu-heading', 'padding-inline')).toBe(declared('.menu-option', 'padding-inline'));
    // A heading is not a row: it takes no highlight and no press.
    expect(declared('.menu-heading', 'cursor')).toBe('default');
  });

  it("leaves the scrolling of the composer's menu to the menu itself, so the page under it never moves", () => {
    // The menu scrolls to the highlighted row, and to its heading with a group's first row, by setting its own scroll
    // position (scrollToShow). A scroll margin on a row would only matter to scrollIntoView, which scrolled the
    // transcript under the floating menu on every keystroke.
    const menuRules = rulesOf(CSS).filter((r) => r.selectors.some((s) => /\.menu(-[\w-]+)?(?![\w-])/.test(s)));
    expect(menuRules.length).toBeGreaterThan(0);
    expect(menuRules.flatMap((r) => decls(r.body)).filter(([p]) => p.startsWith('scroll-margin'))).toEqual([]);
  });

  it("moves a list's highlight to the new row smoothly, in Covey's selected fill", () => {
    // [the rows, the highlighted row]. The menus' and pickers' highlight follows the pointer, so it keeps Astryx's
    // own quick change: stepped in, it trailed the pointer.
    const following: [string, string][] = [
      ['.astryx-dropdown-menu-item', '.astryx-dropdown-menu-item:focus'],
      ['.astryx-selector-option-row', '.astryx-selector-option-row[data-highlighted]'],
      ['.menu-option', '.menu-selected'],
      ['.model-rows .astryx-list-item', '.model-cursor'],
    ];
    // The sidebar's and Settings' rows take the fill as they are chosen, and ease it in.
    const chosen = ['.astryx-side-nav-item[data-selected]', '.settings-nav-item[aria-current]'];
    for (const [rows] of following) expect(declaredAtTop(rows, 'transition'), rows).toBeUndefined();
    for (const rows of chosen) {
      expect(declaredAtTop(rows, 'transition'), rows).toBe('background-color var(--quail-snap) var(--quail-ease-soft)');
    }
    for (const highlight of [...following.map(([, h]) => h), ...chosen]) {
      expect(declared(highlight, 'background-color'), highlight).toBe('var(--color-overlay-pressed)');
      // A hairline round the highlight would be cut by the corners.
      expect(declared(highlight, 'box-shadow'), highlight).toBeUndefined();
    }
    // Astryx menus mark their highlighted row by the focus alone, a hovered row included.
    const hover = readFileSync(
      join(ROOT, 'node_modules/@astryxdesign/core/dist/DropdownMenu/menuItemHover.js'),
      'utf8',
    );
    expect(hover).toContain('using DOM focus as the sole');
  });

  it('moves controls smoothly, and steps only the pixel art, whose frames must not blend', () => {
    // Stepped motion on a control reads as dropped frames. The birds, the egg, the hatch and the approval's blink are
    // frames of pixel art: a frame between two would blur the art pixels.
    const art = [
      '.home-bird-hop',
      '.bird-pecking',
      '.egg-busy',
      '.hatch-chick',
      '.hatch-wobble',
      '.approval-answers [data-given]',
    ];
    const stepped = rulesOf(CSS)
      .filter((r) => /steps\(/.test(r.body))
      .flatMap((r) => r.selectors);
    for (const selector of stepped)
      expect(
        art.some((a) => selector.includes(a)),
        selector,
      ).toBe(true);
  });

  it('draws the choices under the composer as chips: the large corner, filled in the code colour', () => {
    expect(declared('.composer-pick', 'clip-path')).toBe('var(--quail-pix-l-hit)');
    expect(declared('.composer-pick', 'background-color')).toBe('var(--color-background-muted)');
    // A button is also an .astryx-button, whose medium corner comes earlier in the sheet and so gives way.
    const at = (selector: string) =>
      rulesOf(CSS).find((r) => r.selectors.includes(selector) && /clip-path/.test(r.body))?.offset ?? -1;
    expect(at('.composer-pick')).toBeGreaterThan(at('.astryx-button'));
  });

  describe('the approval’s answers', () => {
    const answer = '.approval-answers [role="option"]';
    const bar = '.approval-answers [aria-selected="true"]';

    it('are a numbered list whose bar, in the accent, eases from answer to answer', () => {
      // Every answer has the large corner, so the fill the bar leaves steps out inside it as the next steps in.
      expect(declaredAtTop(answer, 'clip-path')).toBe('var(--quail-pix-l)');
      expect(declaredAtTop(answer, 'border-radius')).toBe('0');
      expect(normalized(declaredAtTop(answer, 'transition') ?? '')).toBe(
        'background-color var(--quail-snap) var(--quail-ease-soft), color var(--quail-snap) var(--quail-ease-soft)',
      );
      expect(declaredAtTop(bar, 'background-color')).toBe('var(--color-accent)');
      expect(declaredAtTop(bar, 'color')).toBe('var(--color-on-accent)');
      // The number is quiet beside the words, and takes the bar's colour on it.
      expect(declaredAtTop('.approval-number', 'color')).toBe('var(--color-text-secondary)');
      expect(declaredAtTop('.approval-number', 'transition')).toBe('color var(--quail-snap) var(--quail-ease-soft)');
      expect(declaredAtTop(`${bar} .approval-number`, 'color')).toBe('var(--color-on-accent)');
      for (const theme of THEMES) {
        const onBar = contrast(token('color-on-accent')[theme], token('color-accent')[theme]);
        expect(onBar, `${theme}: an answer on the bar`).toBeGreaterThanOrEqual(4.5);
        for (const bg of ['color-background-card', 'color-background-surface']) {
          const number = contrast(token('color-text-secondary')[theme], token(bg)[theme]);
          expect(number, `${theme}: a number on the ${bg}`).toBeGreaterThanOrEqual(4.5);
          // The bar is the only mark of the answer Enter would send, so its fill must stand out from the card.
          const fill = contrast(token('color-accent')[theme], token(bg)[theme]);
          expect(fill, `${theme}: the bar on the ${bg}`).toBeGreaterThanOrEqual(3);
        }
      }
    });

    it('are at least 36px tall under a finger', () => {
      const coarse = rulesOf(CSS).filter(
        (r) => r.at.length === 1 && r.at[0] === '@media (pointer: coarse)' && r.selectors.includes(answer),
      );
      const height = coarse.flatMap((r) => decls(r.body)).find(([p]) => p === 'min-height')?.[1];
      expect(lengthPx(height)).toBeGreaterThanOrEqual(36);
    });

    it('blink twice on the pick in whole steps, fold away over 260ms, and hold still under Reduce Motion', () => {
      expect(themeValue('quail-blink')).toBe('440ms');
      // The spec's motion table: the fold takes 260ms of its own, apart from the rises' 280ms glide.
      expect(themeValue('quail-fold')).toBe('260ms');
      expect(themeValue('quail-glide')).toBe('280ms');
      expect(declaredAtTop('.approval-answers [data-given]', 'animation')).toBe(
        'approval-blink var(--quail-blink) steps(1)',
      );
      // On, off, on, off, on: two blinks, each step held, as the mockup's bar blinks.
      expect(CSS).toMatch(
        /@keyframes approval-blink\s*\{\s*25%,\s*75%\s*\{\s*opacity:\s*0;?\s*\}\s*50%\s*\{\s*opacity:\s*1;?\s*\}\s*\}/,
      );
      // The list folds after the blink, and a form (Edit, the note) as soon as it is sent.
      expect(declaredAtTop('.approval-fold[data-folding="list"]', 'animation')).toBe(
        'approval-fold var(--quail-fold) var(--quail-ease-soft) var(--quail-blink) forwards',
      );
      expect(declaredAtTop('.approval-fold[data-folding="form"]', 'animation')).toBe(
        'approval-fold var(--quail-fold) var(--quail-ease-soft) forwards',
      );
      expect(CSS).toMatch(
        /@keyframes approval-fold\s*\{\s*to\s*\{\s*grid-template-rows:\s*0fr;\s*opacity:\s*0;?\s*\}\s*\}/,
      );
      // The fold closes the row the answers sit in, which clips them as it closes.
      expect(declaredAtTop('.approval-fold', 'display')).toBe('grid');
      expect(declaredAtTop('.approval-fold', 'grid-template-rows')).toBe('1fr');
      expect(declaredAtTop('.approval-ask', 'min-height')).toBe('0');
      expect(declaredAtTop('.approval-fold[data-folding] .approval-ask', 'overflow')).toBe('hidden');
      for (const moving of [
        answer,
        '.approval-number',
        '.approval-answers [data-given]',
        '.approval-fold[data-folding="list"]',
        '.approval-fold[data-folding="form"]',
      ]) {
        const property = [answer, '.approval-number'].includes(moving) ? 'transition' : 'animation';
        expect(declaredWhere(moving, property), moving).toContainEqual({ at: REDUCE_MOTION, value: 'none' });
      }
    });
  });

  it('draws a tick box as a filled shape with a square inside, and its tick in two strokes', () => {
    expect(declared('.astryx-checkbox-indicator', 'clip-path')).toBe('var(--quail-pix-s)');
    expect(declared('.astryx-checkbox-indicator', 'background-color')).toBe('var(--color-icon-secondary)');
    // The square inside stands in from the edge by the notch's 2px, so the notch's inner corner is the square's.
    expect(declared('.astryx-checkbox-indicator::before', 'inset')).toBe('var(--spacing-0-5)');
    expect(tokenPx('spacing-0-5')).toBe(2);
    expect(declared('.astryx-checkbox-indicator::before', 'background-color')).toBe('var(--color-background-surface)');
    expect(declared('.astryx-checkbox-indicator[data-checked]', 'background-color')).toBe('var(--color-accent)');
    expect(declared('.astryx-checkbox-indicator[data-checked]::before', 'background-color')).toBe(
      'var(--color-accent)',
    );
    // The frame and the square change colour together, on one ease: Astryx's own on the frame would run apart from
    // the square's. Reduce Motion stops both (the Reduce Motion test holds every rule to that).
    for (const layer of ['.astryx-checkbox-indicator', '.astryx-checkbox-indicator::before']) {
      expect(declaredAtTop(layer, 'transition'), layer).toBe(
        'background-color var(--quail-tick) var(--quail-ease-soft)',
      );
    }
    // An empty box's edge reads at 3:1 on the surface and the page.
    for (const theme of THEMES) {
      for (const bg of ['color-background-surface', 'color-background-body']) {
        expect(
          contrast(token('color-icon-secondary')[theme], token(bg)[theme]),
          `${theme}: ${bg}`,
        ).toBeGreaterThanOrEqual(3);
      }
    }
    // The tick draws from the end of Astryx's path, its short arm, so it reads as a hand draws one.
    expect(declaredAtTop('.astryx-checkbox-indicator[data-checked="checked"] path', 'animation')).toBe(
      'quail-tick var(--quail-tick) var(--quail-ease-soft)',
    );
    expect(CSS).toMatch(
      /@keyframes quail-tick\s*\{\s*from\s*\{\s*stroke-dashoffset:\s*calc\(var\(--quail-tick-path\) \* -1\);?\s*\}\s*\}/,
    );
    expect(themeValue('quail-tick')).toBe('160ms');
    // A dash as long as the path hides or shows all of it: Astryx's tick is two strokes, 6.7 and 3.5 units long.
    const indicator = readFileSync(
      join(ROOT, 'node_modules/@astryxdesign/core/dist/Indicator/CheckboxIndicator.js'),
      'utf8',
    );
    expect(indicator).toContain('M8.5 2.5L4 7.5L1.5 5');
    expect(Number(themeValue('quail-tick-path'))).toBeGreaterThanOrEqual(Math.hypot(4.5, 5) + Math.hypot(2.5, 2.5));
  });

  it.each(THEMES)('reads accent text at 4.5:1 in the %s theme', (theme) => {
    const body = token('color-background-body')[theme];
    const surface = token('color-background-surface')[theme];
    const accent = token('color-accent')[theme];
    const onAccent = token('color-on-accent')[theme];
    const textAccent = token('color-text-accent')[theme];
    const muted = composite(token('color-accent-muted')[theme], body);
    const textPrimary = token('color-text-primary')[theme];

    expect(contrast(onAccent, accent), 'on-accent on accent').toBeGreaterThanOrEqual(4.5);
    expect(contrast(textAccent, body), 'text-accent on body').toBeGreaterThanOrEqual(4.5);
    expect(contrast(textAccent, surface), 'text-accent on surface').toBeGreaterThanOrEqual(4.5);
    expect(contrast(textAccent, muted), 'text-accent on accent-muted').toBeGreaterThanOrEqual(4.5);
    expect(contrast(textPrimary, muted), 'text-primary on accent-muted').toBeGreaterThanOrEqual(4.5);
    expect(contrast(accent, body), 'accent on body (focus ring)').toBeGreaterThanOrEqual(3);
  });

  describe('the selected sidebar row', () => {
    // One rule, in app.css with the rest of the row's look, where the Reduce Motion and token tests read it.
    const rule = rulesOf(CSS)
      .filter((r) => r.at.length === 0 && r.selectors.includes('.astryx-side-nav-item[data-selected]'))
      .map((r) => r.body)
      .join('');

    it('is styled in app.css alone', () => {
      expect(ASTRYX).not.toContain('.astryx-side-nav-item');
    });
    /** A hovered row: --color-overlay-hover, ink at 6%, over the page. */
    const hoverFill = (theme: Theme) => paintToken('color-overlay-hover', theme, COVEY[theme].page);

    it("is Covey's selected fill with the primary text colour, never the accent", () => {
      expect(rule).toMatch(/background-color:\s*var\(--color-overlay-pressed\);/);
      expect(rule).toMatch(/color:\s*var\(--color-text-primary\);/);
      expect(rule).not.toContain('accent');
    });

    it.each(THEMES)('stands out from the sidebar more than a hovered row does, in the %s theme', (theme) => {
      const body = token('color-background-body')[theme];
      const selected = token('color-overlay-pressed')[theme];
      const hovered = hoverFill(theme);
      expect(contrast(selected, body)).toBeGreaterThan(contrast(hovered, body) * 1.05);
      expect(contrast(token('color-text-primary')[theme], selected)).toBeGreaterThanOrEqual(4.5);
    });
  });

  it("uses only tokens in quail's own rules", () => {
    expect(CSS.match(/#[0-9a-f]{3,8}\b/gi) ?? []).toEqual([]);
    expect(CSS.match(/\b(rgba?|hsla?)\(/g) ?? []).toEqual([]);
    // 0, 1px hairlines and percentages are the only literal lengths; durations come from tokens.
    const lengths = (CSS.match(/(?<![\w-])\d*\.?\d+(px|rem|em|ms|s|vh|vw|ch)\b/g) ?? []).filter((v) => v !== '0');
    expect(lengths.filter((v) => v !== '1px')).toEqual([]);
  });

  it('keeps the theme-color meta on Covey’s page, in the app and in the terminal’s viewer page', () => {
    expect(THEME_COLOR).toEqual({ light: COVEY.light.page, dark: COVEY.dark.page });
    expect(THEME_COLOR).toEqual({ light: '#e8e5e0', dark: '#1a1815' });
    // One meta each, which startTheme rewrites to the scheme drawn (applyTheme), so it holds no media variants: it
    // starts on the dark page, quail's look before it followed the system.
    const viewer = readFileSync(join(ROOT, 'web', 'viewer.html'), 'utf8');
    for (const [name, page] of [
      ['index.html', HTML],
      ['viewer.html', viewer],
    ]) {
      expect(page.match(/<meta name="theme-color"/g), name).toHaveLength(1);
      expect(page, name).toContain(`<meta name="theme-color" content="${THEME_COLOR.dark}"`);
    }
    expect(HTML).toMatch(/<meta name="description" content="[^"]+"/);
  });

  describe('the type', () => {
    const block = ASTRYX.match(/\[data-astryx-theme\]\s*\{([^}]*)\}/)?.[1] ?? '';
    const raw = (name: string) => block.match(new RegExp(`--${name}:\\s*([^;]+);`))?.[1].trim() ?? '';
    const faces = [...FONTS.matchAll(/@font-face\s*\{([^}]*)\}/g)].map((m) => ({
      family: /font-family:\s*"([^"]+)"/.exec(m[1])?.[1],
      style: /font-style:\s*(\w+)/.exec(m[1])?.[1],
      display: /font-display:\s*(\w+)/.exec(m[1])?.[1],
      url: /src:\s*url\("([^"]+)"\) format\("woff2"\)/.exec(m[1])?.[1],
      ranged: /unicode-range:/.test(m[1]),
    }));
    const rule = (selector: string) =>
      [...CSS.matchAll(/([^{}]+)\{([^}]*)\}/g)]
        .filter((m) => m[1].split(',').some((s) => s.trim() === selector))
        .map((m) => m[2])
        .join('');

    it('declares a face for every vendored font file, from this origin, swapping in when it loads', () => {
      expect(faces.map((f) => f.url).sort()).toEqual((FONT_FILES as string[]).map((f) => `/fonts/${f}`).sort());
      for (const face of faces) {
        expect(face.display, face.url).toBe('swap');
        expect(face.ranged, face.url).toBe(true);
      }
      // No stylesheet of quail's names another origin.
      for (const css of [FONTS, ASTRYX, CSS]) expect(css).not.toMatch(/url\(\s*["']?(https?:)?\/\//);
      const styles = (family: string) =>
        [...new Set(faces.filter((f) => f.family === family).map((f) => f.style))].sort();
      expect(styles('Instrument Sans')).toEqual(['italic', 'normal']);
      // The serif is never set in italic (a greeting and titles), so only its roman file ships.
      expect(styles('Literata')).toEqual(['normal']);
      expect(styles('JetBrains Mono')).toEqual(['normal']);
    });

    it('keeps each font file in web/fonts as a real woff2, with its licence beside it', () => {
      for (const file of FONT_FILES as string[]) {
        const bytes = readFileSync(join(ROOT, 'web', 'fonts', file));
        expect(bytes.subarray(0, 4).toString('latin1'), file).toBe('wOF2');
        expect(bytes.length, file).toBeGreaterThan(8000);
      }
      expect(readdirSync(join(ROOT, 'web', 'fonts')).sort()).toEqual([...FONT_FILES, ...FONT_LICENSES].sort());
      for (const family of ['instrument-sans', 'literata', 'jetbrains-mono']) {
        const licence = join(ROOT, 'web', 'fonts', `OFL-${family}.txt`);
        expect(existsSync(licence), licence).toBe(true);
        expect(readFileSync(licence, 'utf8')).toContain('SIL OPEN FONT LICENSE Version 1.1');
        expect((FONT_FILES as string[]).some((f) => f.startsWith(family))).toBe(true);
      }
    });

    it("points Astryx's font tokens at the three faces, each with a system fallback stack", () => {
      expect(raw('font-family-body')).toMatch(/^"Instrument Sans", -apple-system, .*sans-serif$/);
      expect(raw('font-family-heading')).toBe('var(--font-family-body)');
      // The interface face by a name of its own, resolved where the theme is, so an answer's serif cannot reach it.
      expect(raw('font-family-interface')).toBe('var(--font-family-body)');
      expect(raw('font-family-code')).toMatch(/^"JetBrains Mono", ui-monospace, .*monospace$/);
      expect(raw('font-family-display')).toMatch(/^"Literata", .*Georgia, serif$/);
    });

    it("declares the serif over the whole of its weight axis, and carries the Literata project's own licence", () => {
      const literata = /@font-face\s*\{([^}]*"Literata"[^}]*)\}/.exec(FONTS)?.[1] ?? '';
      // Literata's variable file carries opsz and wght; the page uses Regular to Bold of it.
      expect(literata).toMatch(/font-weight:\s*400 700;/);
      expect(literata).toContain('url("/fonts/literata-latin-wght-normal.woff2")');
      const licence = readFileSync(join(ROOT, 'web', 'fonts', 'OFL-literata.txt'), 'utf8');
      expect(licence).toMatch(/^Copyright 2017 The Literata Project Authors/);
      // The display rules let the optical-size axis follow the font size.
      expect(rule('.home-greeting')).toContain('font-optical-sizing: auto');
    });

    it('lightens the page: nothing heavier than 500 but the send arrow', () => {
      expect(raw('font-weight-semibold')).toBe('500');
      expect(raw('font-weight-bold')).toBe('500');
      for (const [, weight] of CSS.matchAll(/font-weight:\s*(\d+)\s*;/g)) {
        expect(Number(weight)).toBeLessThanOrEqual(500);
      }
    });

    it('sets the greeting and page titles at 450, other titles at 500', () => {
      expect(raw('quail-weight-display')).toBe('450');
      expect(raw('quail-weight-title')).toBe('500');
      expect(rule('.home-greeting')).toContain('font-weight: var(--quail-weight-display)');
      expect(rule('.page-head h1')).toContain('font-weight: var(--quail-weight-display)');
      expect(rule('.sign-in h1')).toContain('font-weight: var(--quail-weight-display)');
      expect(rule('.session-day')).toContain('font-weight: var(--quail-weight-title)');
      expect(rule('.session-quote-title')).toContain('font-weight: var(--quail-weight-title)');
      expect(rule('.md h4')).toContain('font-weight: var(--quail-weight-title)');
    });

    it("sets the greeting at 34px and page titles at 28px, on a 1.2 line, tracked as Covey's type table says", () => {
      const px = (name: string) => Number.parseFloat(raw(name)) * 16;
      expect(px('quail-greeting-size')).toBe(34);
      expect(px('quail-title-size')).toBe(28);
      expect(raw('quail-display-leading')).toBe('1.2');
      expect(raw('quail-tracking-display')).toBe('-0.02em');
      expect(raw('quail-tracking-title')).toBe('-0.015em');
      expect(rule('.home-greeting')).toContain('font-size: var(--quail-greeting-size)');
      expect(rule('.home-greeting')).toContain('line-height: var(--quail-display-leading)');
      expect(rule('.home-greeting')).toContain('letter-spacing: var(--quail-tracking-display)');
      for (const title of ['.page-head h1', '.sign-in h1']) {
        expect(rule(title), title).toContain('font-size: var(--quail-title-size)');
        expect(rule(title), title).toContain('line-height: var(--quail-display-leading)');
        expect(rule(title), title).toContain('letter-spacing: var(--quail-tracking-title)');
      }
    });

    it('names the serif it replaced nowhere in the page or its build: no file, stylesheet or script', () => {
      // Spelled in two parts so this file does not match itself.
      const gone = new RegExp([['news', 'reader'].join(''), ['bes', 'ley'].join('')].join('|'), 'i');
      const texts = (dir: string): string[] =>
        readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
          const path = join(dir, e.name);
          if (e.isDirectory()) return texts(path);
          return /\.(ts|tsx|css|html|js|mjs|md|json|webmanifest|txt)$/.test(e.name) ? [path] : [];
        });
      const named = ['web', 'scripts']
        .flatMap((dir) => texts(join(ROOT, dir)))
        .filter((path) => gone.test(path) || gone.test(readFileSync(path, 'utf8')));
      expect(named.map((path) => path.slice(ROOT.length + 1))).toEqual([]);
      expect(readdirSync(join(ROOT, 'web', 'fonts')).filter((f) => gone.test(f))).toEqual([]);
    });

    it("preloads the body face and the greeting's serif from their stable paths, as fonts the stylesheet can reuse", () => {
      const links = [...HTML.matchAll(/<link\b[^>]*>/g)].map((m) => m[0]).filter((l) => l.includes('rel="preload"'));
      // The greeting is the first thing on the home page, so its face is fetched with the body's.
      expect(links.map((l) => /href="([^"]+)"/.exec(l)?.[1])).toEqual([
        '/fonts/instrument-sans-latin-wght-normal.woff2',
        '/fonts/literata-latin-wght-normal.woff2',
      ]);
      for (const link of links) {
        expect(link).toContain('as="font"');
        expect(link).toContain('type="font/woff2"');
        // A font fetch is always anonymous; without this the preload is fetched and then thrown away.
        expect(link).toContain('crossorigin');
      }
    });

    it('sets your message at 15px on a 1.6 line, a step up from the interface size', () => {
      const px = Number.parseFloat(raw('quail-reading-size')) * 16;
      expect(px).toBe(15);
      expect(px).toBeGreaterThan(Number.parseFloat(neutralTheme.tokens['--font-size-base']) * 16);
      expect(raw('quail-reading-leading')).toBe('1.6');
      expect(rule('.md')).toMatch(/font-size:[^;]*var\(--quail-reading-size\)/);
      expect(rule('.md')).toMatch(/line-height:[^;]*var\(--quail-reading-leading\)/);
    });

    it("sets quail's answers in the reading serif, Literata, at 16px on a 1.65 line, and its code as it was", () => {
      expect(Number.parseFloat(raw('quail-answer-size')) * 16).toBe(16);
      expect(raw('quail-answer-size')).toMatch(/rem$/);
      expect(raw('quail-answer-leading')).toBe('1.65');
      expect(raw('font-family-display')).toMatch(/^"Literata",/);
      expect(rule('.assistant')).toContain('font-family: var(--font-family-display)');
      // The answer's Markdown takes the size and line through its own hooks, so its paragraphs follow (see below).
      expect(rule('.assistant')).toContain('--quail-md-size: var(--quail-answer-size)');
      expect(rule('.assistant')).toContain('--quail-md-leading: var(--quail-answer-leading)');
      // Your own words stay in the interface face at the reading size.
      expect(rule('.user-bubble')).not.toContain('font-family');
      // Code keeps its face, and a code block's language label the interface's.
      expect(declared('.md :not(pre) > code', 'font-family')).toBe('var(--font-family-code)');
      expect(declared('.code', 'font-family')).toBe('var(--font-family-code)');
      expect(declared('.code-head', 'font-family')).toBe('var(--font-family-interface)');
    });

    it("reaches an answer's paragraphs, which the theme's reset sets in the body face, not the face around them", () => {
      // The reset sets each <p> (and Astryx's own text) in --font-family-body, so a font-family on the answer never
      // reached its words: they stayed Instrument Sans. Inside an answer the body face is the serif.
      const reset = readFileSync(join(ROOT, 'node_modules/@astryxdesign/theme-neutral/dist/theme.css'), 'utf8');
      expect(reset).toMatch(/:where\(p\)\s*\{[^}]*font-family:\s*var\(--font-family-body\)/);
      expect(declared('.assistant', '--font-family-body')).toBe('var(--font-family-display)');
      // Headings keep the interface face: --font-family-heading was resolved where the theme is, before the answer.
      expect(raw('font-family-heading')).toBe('var(--font-family-body)');
      expect(declared('.md h1', 'font-family')).toBe('var(--font-family-heading)');
      // Nothing in the conversation that means the interface's face reads the body token, which an answer changes.
      const sheet = readFileSync(join(ROOT, 'web', 'src', 'app.css'), 'utf8');
      const section = stripComments(
        sheet.slice(sheet.indexOf('/* == Conversation == */'), sheet.indexOf('/* == Composer == */')),
      );
      expect(section).toContain('.assistant');
      const bodies = [...section.matchAll(/([^{}]+)\{[^}]*font-family:\s*var\(--font-family-body\)/g)];
      expect(bodies.map((m) => m[1].trim())).toEqual([]);
    });

    it("sets an answer's small headings at its own size, never under it, in the heading face at title weight", () => {
      // A heading smaller than the 16px text under it would read as a footnote: h3 to h6 take the Markdown's size.
      for (const heading of ['h3', 'h4', 'h5', 'h6']) {
        const selector = `.md ${heading}`;
        expect(declared(selector, 'font-size'), selector).toBe('var(--quail-md-size, var(--quail-reading-size))');
        expect(declared(selector, 'font-family'), selector).toBe('var(--font-family-heading)');
        expect(declared(selector, 'font-weight'), selector).toBe('var(--quail-weight-title)');
      }
      // h1 and h2 stay above it: 20px and 17px over 16px text.
      expect(declared('.md h1', 'font-size')).toBe('var(--font-size-xl)');
      expect(declared('.md h2', 'font-size')).toBe('var(--font-size-lg)');
    });

    it("reaches a reply's paragraphs and the user's own message, which the theme sizes by its body tokens", () => {
      // The neutral theme's base rules set every <p> from these two tokens, so inheriting from .md is not enough: without the
      // override a paragraph stays at the interface size while list items and table cells take the reading size.
      const reset = readFileSync(join(ROOT, 'node_modules/@astryxdesign/theme-neutral/dist/theme.css'), 'utf8');
      expect(reset).toMatch(/:where\(p\)\s*\{[^}]*font-size:\s*var\(--text-body-size\)/);
      expect(reset).toMatch(/:where\(p\)\s*\{[^}]*line-height:\s*var\(--text-body-leading\)/);
      for (const selector of ['.md', '.user-bubble']) {
        expect(rule(selector), selector).toMatch(/--text-body-size:[^;]*var\(--quail-reading-size\)/);
        expect(rule(selector), selector).toMatch(/--text-body-leading:[^;]*var\(--quail-reading-leading\)/);
        expect(rule(selector), selector).toMatch(/(?:^|[\s;])font-size:[^;]*var\(--quail-reading-size\)/);
        expect(rule(selector), selector).toMatch(/(?:^|[\s;])line-height:[^;]*var\(--quail-reading-leading\)/);
      }
      // A view (a document, an answer) can set --quail-md-size and --quail-md-leading; the paragraph override follows.
      expect(rule('.md')).toContain('--text-body-size: var(--quail-md-size, var(--quail-reading-size))');
      expect(rule('.md')).toMatch(/(?:^|[\s;])font-size: var\(--quail-md-size, var\(--quail-reading-size\)\)/);
      expect(rule('.md')).toContain('--text-body-leading: var(--quail-md-leading, var(--quail-reading-leading))');
      expect(rule('.md')).toMatch(/(?:^|[\s;])line-height: var\(--quail-md-leading, var\(--quail-reading-leading\)\)/);
    });

    it('sets code, commands and config keys at 12.5px on a 1.55 line, and inline code at 0.86em', () => {
      expect(Number.parseFloat(raw('quail-code-size')) * 16).toBe(12.5);
      expect(raw('quail-code-size')).toMatch(/rem$/);
      expect(raw('quail-code-leading')).toBe('1.55');
      expect(raw('quail-code-inline')).toBe('0.86em');
      // The neutral theme sets every <code> and <pre> from its code tokens, so those are Covey's too...
      expect(NEUTRAL_THEME_CSS).toMatch(/:where\(code, pre\)\s*\{[^}]*font-size:\s*var\(--text-code-size\)/);
      expect(NEUTRAL_THEME_CSS).toMatch(/:where\(code, pre\)\s*\{[^}]*line-height:\s*var\(--text-code-leading\)/);
      expect(raw('text-code-size')).toBe('var(--quail-code-size)');
      expect(raw('text-code-leading')).toBe('var(--quail-code-leading)');
      // ...and the boxes that hold code, a command or its output set the same on themselves.
      for (const selector of ['.code', '.approval-preview', '.tool-more']) {
        expect(declared(selector, 'font-size'), selector).toBe('var(--quail-code-size)');
        expect(declared(selector, 'line-height'), selector).toBe('var(--quail-code-leading)');
      }
      // Inline code sits in a line of the reply's type, a step under it.
      expect(declared('.md :not(pre) > code', 'font-size')).toBe('var(--quail-code-inline)');
    });

    it('tracks headings tighter than text, and shows code without ligatures', () => {
      expect(Number.parseFloat(raw('quail-tracking-heading'))).toBeLessThan(0);
      expect(Number.parseFloat(raw('quail-tracking-display'))).toBeLessThan(
        Number.parseFloat(raw('quail-tracking-heading')),
      );
      expect(ASTRYX).toMatch(/h1,\s*h2,\s*h3\s*\{\s*letter-spacing:\s*var\(--quail-tracking-heading\);/);
      expect(ASTRYX).toMatch(/code,\s*pre,\s*kbd,\s*samp\s*\{\s*font-variant-ligatures:\s*none;/);
    });

    it('keeps the display serif to the greeting, titles, brand, section headings and answers, never a heading in one', () => {
      const users = [...CSS.matchAll(/([^{}]+)\{([^}]*)\}/g)]
        .filter((m) => m[2].includes('var(--font-family-display)'))
        .flatMap((m) => m[1].split(',').map((s) => s.trim()));
      expect(users.sort()).toEqual(
        [
          '.home-greeting',
          '.page-head h1',
          '.sign-in h1',
          '.shell-heading > :nth-child(2) span',
          '.shell-title',
          '.settings-section > h2',
          '.page-section > h2',
          '.session-day',
          '.assistant',
        ].sort(),
      );
      for (const heading of ['h1', 'h2', 'h3', 'h4', 'h5', 'h6']) {
        expect(users).not.toContain(`.md ${heading}`);
      }
      expect(rule('.home-greeting')).toContain('letter-spacing: var(--quail-tracking-display)');
      expect(rule('.md h1')).toContain('font-family: var(--font-family-heading)');
      // On a phone the line wraps; balanced, it never leaves one word alone on the last line.
      expect(rule('.home-greeting')).toContain('text-wrap: balance');
    });

    it("sets the brand, the phone's title and the section headings as Covey's type table says", () => {
      const px = (name: string) => Number.parseFloat(raw(name)) * 16;
      expect(px('quail-brand-size')).toBe(21);
      expect(raw('quail-brand-leading')).toBe('1.25');
      expect(raw('quail-tracking-brand')).toBe('-0.01em');
      expect([px('quail-section-lg-size'), px('quail-section-md-size'), px('quail-section-sm-size')]).toEqual([
        18, 16, 15,
      ]);
      for (const selector of ['.shell-heading > :nth-child(2) span', '.shell-title']) {
        const body = rule(selector);
        expect(body, selector).toContain('font-size: var(--quail-brand-size)');
        expect(body, selector).toContain('line-height: var(--quail-brand-leading)');
        expect(body, selector).toContain('font-weight: var(--quail-weight-title)');
      }
      const sizes: Array<[string, string]> = [
        ['.settings-section > h2', 'lg'],
        ['.page-section > h2', 'md'],
        ['.session-day', 'sm'],
      ];
      for (const [selector, size] of sizes) {
        expect(rule(selector), selector).toContain(`font-size: var(--quail-section-${size}-size)`);
        expect(rule(selector), selector).toContain('font-weight: var(--quail-weight-title)');
      }
    });

    it("leaves the sidebar's day labels as Astryx titles a section: 12px, muted, in the interface face", () => {
      // Astryx draws a section's title at the supporting size (12px), weight 500 and in secondary text; no rule of
      // quail's sets the face, size or weight of a day label, so they stay quieter than the conversations under them.
      const sets = (selector: string) =>
        rulesOf(CSS)
          .filter((r) => r.selectors.some((s) => s.includes(selector)))
          .flatMap((r) => decls(r.body).map(([p]) => p));
      for (const property of ['font-family', 'font-size', 'font-weight', 'line-height']) {
        expect(sets('.shell-recent-group'), property).not.toContain(property);
      }
      expect(neutralTheme.tokens['--text-supporting-size']).toBe('var(--font-size-sm)');
      expect(neutralTheme.tokens['--font-size-sm']).toBe('0.75rem');
    });

    it('gives the context count figures of one width, so a changing count does not shift the corner', () => {
      expect(rule('.context-meter')).toContain('font-variant-numeric: tabular-nums');
      // The status line holds no figure now that the count has its own meter.
      expect(rule('.status')).not.toContain('tabular-nums');
    });
  });

  it('paints the page by the device before the app draws, unless <html> carries a chosen theme', () => {
    const root = ASTRYX.match(/(?:^|\n):root\s*\{([^}]*)\}/)?.[1] ?? '';
    expect(root).toMatch(/color-scheme:\s*light dark;/);
    expect(lightDark(root.match(/background-color:\s*([^;]+);/)?.[1].trim() ?? '')).toEqual(THEME_COLOR);
    for (const theme of THEMES) {
      expect(ASTRYX).toMatch(new RegExp(`:root\\[data-theme="${theme}"\\]\\s*\\{\\s*color-scheme:\\s*${theme};`));
    }
    // The script that writes data-theme from the stored choice runs before the stylesheet and the app.
    const script = HTML.indexOf('<script src="/theme.js"></script>');
    expect(script).toBeGreaterThan(HTML.indexOf('<meta name="theme-color"'));
    expect(script).toBeLessThan(HTML.indexOf('href="/app.css"'));
    expect(HTML).not.toMatch(/<script(?![^>]*\bsrc=)[^>]*>/);
  });

  it('keeps a marked section for each area, so tasks add rules without colliding', () => {
    const raw = readFileSync(join(ROOT, 'web', 'src', 'app.css'), 'utf8');
    const markers = [...raw.matchAll(/\/\* == ([\w ]+) == \*\//g)].map((m) => m[1]);
    expect(markers).toEqual(['Frame', 'Pages', 'Home', 'Conversation', 'Composer', 'Sign in', '3D viewer']);
  });

  it('centres the home column in the main area, and lets a short window scroll rather than clip it', () => {
    const rule = CSS.match(/(?:^|\n)\.home\s*\{([^}]*)\}/)?.[1] ?? '';
    // At least the main area's height, so it can centre down the page, and free to grow past it.
    expect(rule).toMatch(/min-block-size:\s*100%/);
    expect(rule).toMatch(/justify-content:\s*center/);
    expect(rule).toMatch(/margin-inline:\s*auto/);
    expect(rule).toMatch(/max-width:\s*(calc\(var\(--spacing-8\) \* \d+\)|var\(--quail-page-width\))/);
    expect(rule).not.toMatch(/(?:^|[\s;])(height|block-size|max-block-size):/);
    expect(rule).not.toMatch(/overflow/);
  });

  it("lines the home column's contents up on its left edge, with no centred text", () => {
    const rule = CSS.match(/(?:^|\n)\.home\s*\{([^}]*)\}/)?.[1] ?? '';
    expect(rule).toMatch(/align-items:\s*(flex-)?start/);
    expect(rule).not.toMatch(/text-align:\s*center/);
    const home = readFileSync(join(ROOT, 'web', 'src', 'app.css'), 'utf8');
    const section = stripComments(
      home.slice(home.indexOf('/* == Home == */'), home.indexOf('/* == Conversation == */')),
    );
    expect(section).not.toMatch(/text-align:\s*center|align-self:\s*center/);
  });

  it("lays home's suggestions out as one row of chips that wraps, never wider than the column", () => {
    expect(declared('.suggestion-chips', 'display')).toBe('flex');
    expect(declared('.suggestion-chips', 'flex-wrap')).toBe('wrap');
    expect(declared('.suggestion-chips', 'gap')).toBe('var(--spacing-2)');
    expect(declared('.suggestion-chips', 'list-style')).toBe('none');
    expect(declared('.suggestion-chips', 'padding')).toBe('0');
    // A long prompt on a phone gives way inside its chip rather than run past the column's edge.
    expect(declared('.suggestion-chips > li', 'max-width')).toBe('100%');
    expect(declared('.suggestion-chips .astryx-button', 'max-width')).toBe('100%');
    // The chips are cut at the large corner by .pix-l, which is in the pixel selectors' list.
    expect(PIXEL_SELECTORS).toContain('.pix-l');
  });

  it('draws the composer flat everywhere: a box a step up from the page, a hairline border and no shadow', () => {
    const raw = readFileSync(join(ROOT, 'web', 'src', 'app.css'), 'utf8');
    const section = stripComments(raw.slice(raw.indexOf('/* == Composer == */'), raw.indexOf('/* == Sign in == */')));
    const rule = section.match(/\.astryx-chat-composer > :has\(\.composer-text\)\s*\{([^}]*)\}/)?.[1] ?? '';
    // The box is Covey's surface in both themes, read by value so a cool grey can't slip back in.
    expect(rule).toMatch(/background-color:\s*var\(--color-background-surface\);/);
    for (const theme of THEMES) expect(token('color-background-surface')[theme]).toBe(COVEY[theme].surface);
    expect(rule).toMatch(/border-color:\s*var\(--color-border\)/);
    expect(rule).toMatch(/box-shadow:\s*none/);
    // Astryx draws the border (inside the padding) only for a flat composer.
    const composer = readFileSync(join(ROOT, 'web', 'src', 'views', 'Composer.tsx'), 'utf8');
    const props = composer.slice(composer.indexOf('<ChatComposer'), composer.indexOf('drawer={'));
    expect(props).toContain('elevation="none"');
  });

  it("doesn't ring the composer on focus: the caret marks it, and the hairline stays as it was", () => {
    const box = '.astryx-chat-composer > :has(.composer-text)';
    expect(declared(box, 'border-color')).toBe('var(--color-border)');
    // Astryx turns the border accent, adds an inset ring and, from the keyboard, an outline; this rule wins over all
    // three, at rest and focused alike, since Astryx's rules sit in a cascade layer.
    expect(declared(box, 'box-shadow')).toBe('none');
    expect(declared(box, 'outline')).toBe('none');
    expect(CSS).not.toMatch(/:has\(\.composer-text\):focus/);
    // The controls inside the box still ring themselves under the keyboard: the plus, Send, the mic and the chips.
    expect(declared('.astryx-button:focus-visible', 'box-shadow')).toBe(
      'inset 0 0 0 var(--focus-outline-width) var(--color-accent)',
    );
    expect(declared('.composer-pick:focus-visible', 'box-shadow')).toBe(
      'inset 0 0 0 var(--focus-outline-width) var(--color-accent)',
    );
  });

  it('sets text fields to the large size on a coarse pointer, so iOS Safari does not zoom on focus', () => {
    const block = CSS.match(/@media \(pointer: coarse\)\s*\{([\s\S]*?\n)\}/)?.[1] ?? '';
    const rule = block.match(/input,\s*textarea,\s*textarea\.composer-text\s*\{([^}]*)\}/)?.[1] ?? '';
    expect(rule).toMatch(/font-size:\s*var\(--font-size-lg\)/);
    // The Frame section holds it, and Astryx's own rules sit in a cascade layer, so this unlayered rule wins.
    const raw = readFileSync(join(ROOT, 'web', 'src', 'app.css'), 'utf8');
    const frame = raw.slice(raw.indexOf('/* == Frame == */'), raw.indexOf('/* == Pages == */'));
    expect(frame).toContain('@media (pointer: coarse)');
  });

  it("caps a page's head at the form width when its menu belongs to the fields, so the two ends line up", () => {
    expect(declared('.page-head-form', 'max-width')).toBe('var(--quail-page-width)');
  });

  it("keeps Memory's status line out of the column while it is empty, so it adds no gap until it has words", () => {
    expect(declared('.memory-status:empty', 'position')).toBe('absolute');
    expect(declared('.memory-status', 'margin')).toBe('0');
    expect(declared('.memory-status', 'color')).toBe('var(--color-text-secondary)');
  });

  it('caps field rows at the form width on wide pages, so a text field is not stretched across the page', () => {
    const cap = 'max-width: var(--quail-page-width)';
    for (const selector of ['.inline-form', '.field-row']) {
      const rule =
        CSS.match(new RegExp(`(?:^|\\n)[^{}]*${selector.replace('.', '\\.')}[^{}]*\\{([^}]*)\\}`))?.[1] ?? '';
      expect(rule).toContain(cap);
    }
    expect(CSS).toMatch(/\.inline-form > :where\(div, label\)\s*\{[^}]*flex: 1 1/);
  });

  it("insets a row's expansion by the inline padding Astryx list rows use, so it lines up under the text", () => {
    const rule = CSS.match(/\.fact-more\s*\{([^}]*)\}/)?.[1] ?? '';
    expect(rule).toContain('padding-inline: var(--spacing-2)');
  });

  it('the stand-alone sign-in page paints the theme body colour, not the browser canvas', () => {
    const rule = CSS.match(/\.sign-in\s*\{([^}]*)\}/)?.[1] ?? '';
    expect(rule).toMatch(/background-color:\s*var\(--color-background-body\)/);
    expect(rule).toMatch(/inset:\s*0/);
  });
  it('paints no spinner in the accent: every <Spinner> in web/src names a shade', () => {
    const bare = files(join(ROOT, 'web', 'src')).flatMap((file) =>
      [...readFileSync(file, 'utf8').matchAll(/<Spinner\b[^>]*>/g)]
        .map((m) => m[0])
        .filter((tag) => !/\bshade=/.test(tag))
        .map((tag) => `${file}: ${tag}`),
    );
    expect(bare).toEqual([]);
  });

  it('turns an on switch the accent: 3:1 against the page, under its thumb and beside an off track', () => {
    const rule = CSS.match(/\.astryx-switch\[data-checked\]\s*\{([^}]*)\}/)?.[1] ?? '';
    expect(rule).toMatch(/background-color:\s*var\(--quail-switch-on\)/);
    // Astryx paints the off track --color-background-gray, and the neutral theme points that, for a switch alone, at
    // the stronger border colour. The comparison below follows whatever the theme says.
    const base = neutralTheme.components?.switch?.base as Record<string, string> | undefined;
    const offToken = base?.['--color-background-gray'] ?? '';
    expect(offToken).toBe('var(--color-border-emphasized)');
    const off = token(offToken.replace(/^var\(--(.*)\)$/, '$1'));
    for (const theme of THEMES) {
      const on = token('quail-switch-on')[theme];
      const surface = token('color-background-surface')[theme];
      // Astryx draws the on thumb with --color-background-surface, which is also what the main area is painted.
      expect(contrast(on, surface), `${theme}: thumb and page`).toBeGreaterThanOrEqual(3);
      expect(contrast(on, token('color-background-body')[theme]), `${theme}: body`).toBeGreaterThanOrEqual(3);
      // On reads apart from off by more than the thumb's place: 6.27 light, 3.98 dark.
      expect(contrast(on, off[theme]), `${theme}: off track`).toBeGreaterThanOrEqual(3);
      // Covey's colour table: the accent marks a switch that is on.
      expect(on, theme).toBe(COVEY[theme].accent);
    }
  });

  it('gives links outside Markdown the link colour, the same as a row title that is a button', () => {
    const colour = /color:\s*var\(--color-text-accent\)/;
    for (const selector of ['a.row-title', 'button.row-title', 'a.page-link']) {
      const rule =
        CSS.match(new RegExp(`(?:^|\\n|,\\s*)${selector.replace('.', '\\.')}[^{}]*\\{([^}]*)\\}`))?.[1] ?? '';
      expect(rule, selector).toMatch(colour);
    }
    // Every anchor outside Markdown (which has its own .md a rule) carries one of those classes.
    const anchors = files(join(ROOT, 'web', 'src', 'views')).flatMap((file) =>
      [...readFileSync(file, 'utf8').matchAll(/<a\b[^>]*>/g)].map((m) => m[0]),
    );
    expect(anchors.length).toBeGreaterThan(0);
    for (const tag of anchors) expect(tag, tag).toMatch(/className="(row-title|page-link)"/);
    // A bare `a` rule would beat the sidebar items' own colour.
    expect(CSS).not.toMatch(/(?:^|\n)a\s*[{,]/);
  });

  it("sizes the shell to the visual viewport, so a phone's keyboard does not cover the composer", () => {
    const raw = readFileSync(join(ROOT, 'web', 'src', 'app.css'), 'utf8');
    const frame = raw.slice(raw.indexOf('/* == Frame == */'), raw.indexOf('/* == Pages == */'));
    const rule = stripComments(frame).match(/\.astryx-app-shell\s*\{([^}]*)\}/)?.[1] ?? '';
    // 100dvh is Astryx's own height; iOS Safari does not shrink it for the keyboard, and trackViewport() writes the variable.
    expect(rule).toMatch(/height:\s*var\(--viewport-height,\s*100dvh\)/);
  });

  it("leaves the collapsed rail's logo where Astryx centres it: its box is the drawing, with no empty columns", () => {
    expect(CSS).not.toMatch(/\.shell-heading > :only-child\s*\{/);
  });

  it('rules a hairline above Recent with room on both sides, so it does not read as a fifth page', () => {
    const rule = CSS.match(/\.shell-divider\s*\{([^}]*)\}/)?.[1] ?? '';
    expect(rule).toMatch(/block-size:\s*1px/);
    expect(rule).toMatch(/background-color:\s*var\(--color-border\)/);
    expect(rule).toMatch(/margin-block:\s*var\(--spacing-2\)/);
    // The rail centres its rows; the line still spans it.
    expect(rule).toMatch(/align-self:\s*stretch/);
    expect(rule).toMatch(/border:\s*none/);
  });

  /** Every declaration that applies to `selector` as written, from each rule whose selector list names it. */
  const declarations = (selector: string) =>
    [...CSS.matchAll(/([^{}]+)\{([^}]*)\}/g)]
      .filter((m) => m[1].split(',').some((s) => s.trim() === selector))
      .map((m) => m[2])
      .join('');

  it("sets the day labels, the first of them a button, on the pages' icon line: a page row's own padding", () => {
    // A page row pads 8px (--spacing-2) before its icon; Recent's labels start there.
    const indent = /padding-inline-start:\s*var\(--spacing-2\)\s*;/;
    for (const selector of ['.shell-recent-label', '.shell-recent-day', '.shell-recent-group > :first-child']) {
      expect(declarations(selector), selector).toMatch(indent);
    }
  });

  it("leaves a Recent row its own padding, so its icon stands in the pages' icon column, and mutes that icon", () => {
    // The row is one of Astryx's own, as a page's is: with no extra indent its icon and its title line up with theirs.
    expect(declarations('.shell-recent-title')).not.toMatch(/padding-inline-start/);
    expect(declared('.shell-recent-title svg', 'color')).toBe('var(--color-text-secondary)');
    // The open conversation's icon follows its row, as a selected page's does.
    expect(declared('.shell-recent-title[aria-current="page"] svg', 'color')).toBe('inherit');
  });

  it("draws the first day label, the button that folds Recent, and a folded row's day as Astryx draws the others", () => {
    for (const selector of ['.shell-recent-label', '.shell-recent-day']) {
      const rule = declarations(selector);
      expect(rule, selector).toContain('font-size: var(--text-supporting-size)');
      expect(rule, selector).toContain('font-weight: var(--font-weight-semibold)');
      expect(rule, selector).toContain('color: var(--color-text-secondary)');
      expect(rule, selector).not.toContain('background-color');
    }
  });

  it('shows the chevron while Recent is folded, and on hover or keyboard focus while it is open', () => {
    const shown = CSS.match(/([^{}]*)\{\s*opacity:\s*1;?\s*\}/)?.[1] ?? '';
    expect(shown).toContain('.shell-recent-label[aria-expanded="false"] .shell-recent-chevron');
    expect(shown).toContain('.shell-recent-label:hover .shell-recent-chevron');
    expect(shown).toContain('.shell-recent-label:focus-visible .shell-recent-chevron');
    // A touch screen has no hover to find it with.
    expect(CSS).toMatch(/@media \(hover: none\)\s*\{\s*\.shell-recent-chevron\s*\{\s*opacity:\s*1;?\s*\}/);
  });

  it("lays the sidebar's foot out as one row, the account taking the room and the gear at its end", () => {
    expect(declared('.shell-foot', 'display')).toBe('flex');
    expect(declared('.shell-foot', 'align-items')).toBe('center');
    expect(declared('.shell-account', 'flex')).toBe('1');
    expect(declared('.shell-account', 'min-width')).toBe('0');
    // A long name is cut with an ellipsis; it never pushes the gear out of the sidebar.
    expect(declared('.shell-account-name', 'text-overflow')).toBe('ellipsis');
    expect(declared('.shell-account-name', 'overflow')).toBe('hidden');
    // In the rail the two stack, each centred on the icons above.
    expect(declared('.shell-foot-rail', 'flex-direction')).toBe('column');
    expect(declared('.shell-foot-rail .shell-account', 'flex')).toBe('none');
  });

  it("sends the foot to the bottom of the phone's drawer, and keeps it in view under a long list", () => {
    // Astryx's own auto margin on the foot's wrapper only works once the drawer's nav is a column.
    expect(declared('.astryx-mobile-nav-drawer nav:has(.shell-foot)', 'display')).toBe('flex');
    expect(declared('.astryx-mobile-nav-drawer nav:has(.shell-foot)', 'flex-direction')).toBe('column');
    expect(declared(':where(.astryx-mobile-nav-drawer nav:has(.shell-foot)) > *', 'flex')).toBe('none');
    const wrapper = '.astryx-mobile-nav-drawer nav > :has(> .shell-foot)';
    expect(declared(wrapper, 'position')).toBe('sticky');
    expect(declared(wrapper, 'inset-block-end')).toBe('0');
    expect(declared(wrapper, 'background-color')).toBe('var(--color-background-surface)');
  });

  it('draws the avatar as a circle that holds one initial or an icon, and never squeezes it', () => {
    expect(declared('.shell-avatar', 'border-radius')).toBe('50%');
    expect(declared('.shell-avatar', 'width')).toBe(declared('.shell-avatar', 'height'));
    expect(declared('.shell-avatar', 'flex')).toBe('none');
    // Its icon is 16px in the 24px circle.
    expect(lengthPx(declared('.shell-avatar-icon', 'width'))).toBe(16);
    expect(lengthPx(declared('.shell-avatar-icon', 'height'))).toBe(16);
    expect(lengthPx(declared('.shell-avatar', 'width'))).toBe(24);
  });

  it('gives the account button a focus ring and a hover, and fills the gear like a selected row on its pages', () => {
    expect(CSS).toMatch(/button\.shell-account:focus-visible\s*\{[^}]*outline:\s*var\(--focus-outline-width\)/);
    expect(CSS).toMatch(/button\.shell-account:hover[^{]*\{[^}]*background-color:\s*var\(--color-overlay-hover\)/);
    expect(declared('.shell-gear[aria-current="page"]', 'background-color')).toBe('var(--color-overlay-pressed)');
  });

  it("parts the sidebar from the main area with Astryx's own divider: a 1px line in the border colour", () => {
    const rule = CSS.match(/\.astryx-app-shell-sidenav\s*\{([^}]*)\}/)?.[1] ?? '';
    expect(rule).toMatch(/border-inline-end:\s*1px solid var\(--color-border\)/);
  });

  it("leaves room around the phone bar's trimmed title, so its clipping box does not shave accents, emoji or g", () => {
    const rule = CSS.match(/\.shell-title\s*\{([^}]*)\}/)?.[1] ?? '';
    expect(rule).toMatch(/overflow:\s*hidden/);
    expect(rule).toMatch(/text-box:\s*trim-both cap alphabetic/);
    expect(rule).toMatch(/padding-block:\s*var\(--spacing-2\) var\(--logo-sm-descent\)/);
  });

  // Structural names the tests read (or that mark a part) and that need no rule of their own.
  const HOOKS = new Set(['approval-what', 'code-lang', 'prompt-items']);

  it('every class a view names has a rule in app.css, so no markup is left without its look', () => {
    const defined = new Set([...CSS.matchAll(/\.([a-z][\w-]*)/g)].map((m) => m[1]));
    const missing = files(join(ROOT, 'web', 'src', 'views')).flatMap((file) =>
      [...readFileSync(file, 'utf8').matchAll(/className="([^"]+)"/g)]
        .flatMap((m) => m[1].split(/\s+/))
        .filter((name) => !defined.has(name) && !HOOKS.has(name))
        .map((name) => `${file.split('/').pop()}: ${name}`),
    );
    expect(missing).toEqual([]);
  });

  describe('the conversation scrolls at the window edge, never under its own scrollbar', () => {
    const scroller = '.conversation > .astryx-chat-layout';
    const column = '.conversation > .astryx-chat-layout > *';

    it("stretches the scrolling element into the main area's padding, which the shell sets", () => {
      // An overlay scrollbar is drawn on the last pixels of the element that scrolls. That element reaches the
      // window's edge, so the bar is drawn in the margin, not on the text.
      const shell = readFileSync(join(ROOT, 'web', 'src', 'views', 'Shell.tsx'), 'utf8');
      expect(shell).toMatch(/<AppShell[^>]*contentPadding=\{4\}/);
      expect(declared('.conversation', 'margin-inline')).toBe('calc(-1 * var(--spacing-4))');
      // The column's cap moved to the parts inside the scroller: capped here, the scroller would be the column.
      expect(declared('.conversation', 'max-width')).toBeUndefined();
    });

    it('insets the reading column by that padding on both sides, wider than any scrollbar', () => {
      expect(declared(column, 'padding-inline')).toBe('var(--spacing-4)');
      expect(tokenPx('spacing-4')).toBeGreaterThanOrEqual(16);
      expect(declared(column, 'box-sizing')).toBe('border-box');
      expect(declared(column, 'margin-inline')).toBe('auto');
      // The cap counts the inset, so the text column itself is the width it was.
      expect(declared(column, 'max-width')).toBe('calc(var(--spacing-8) * 26 + var(--spacing-4) * 2)');
    });

    it('keeps the room of a scrollbar that takes room, so the column does not shift when one appears', () => {
      expect(declared(scroller, 'scrollbar-gutter')).toBe('stable');
    });
  });

  describe('the two-sided transcript', () => {
    const block = ASTRYX.match(/\[data-astryx-theme\]\s*\{([^}]*)\}/)?.[1] ?? '';
    const raw = (name: string) => block.match(new RegExp(`--${name}:\\s*([^;]+);`))?.[1].trim() ?? '';

    it("puts the owner's bubble in the you colour, with its bottom-right corner sharp", () => {
      expect(declared('.user-bubble', 'background-color')).toBe('var(--quail-bubble-user)');
      expect(declared('.user-bubble', 'border-radius')).toBe(
        'var(--quail-bubble-radius) var(--quail-bubble-radius) var(--radius-inner) var(--quail-bubble-radius)',
      );
    });

    it("sets quail's answer on the page with no bubble, so its words start on the column's edge", () => {
      // The page is the surface colour, so a surface bubble showed only as padding: 16px in from its own Copy button.
      for (const property of ['background', 'background-color', 'padding', 'padding-inline', 'border-radius']) {
        expect(declared('.assistant', property), property).toBeUndefined();
      }
      expect(declared('.assistant', 'max-width')).toBe('100%');
      expect(declared('.assistant', 'min-width')).toBe('0');
      expect(raw('quail-bubble-radius')).toBe('1.25rem');
    });

    it.each(THEMES)("keeps the text easy to read on the owner's bubble and on the page (%s)", (theme) => {
      const text = COVEY[theme].ink;
      expect(contrast(text, COVEY[theme].you)).toBeGreaterThanOrEqual(7);
      expect(contrast(text, COVEY[theme].surface)).toBeGreaterThanOrEqual(7);
    });

    it.each(THEMES)("sets the owner's bubble off from the page behind it (%s)", (theme) => {
      const { page, surface, you } = COVEY[theme];
      expect(you).not.toBe(page);
      expect(you).not.toBe(surface);
    });
  });

  describe('the row under a message', () => {
    it("draws its buttons smaller than Astryx's small size, and no taller than the row", () => {
      expect(lengthPx(declared('.message-actions', '--size-element-sm'))).toBe(20);
      expect(lengthPx(declared('.message-actions', '--size-element-sm'))).toBeLessThan(
        Number.parseFloat(ASTRYX_CORE.match(/--size-element-sm:\s*([\d.]+)px/)?.[1] ?? '0'),
      );
      // The button's height is that token, so the override is what shrinks it.
      expect(ASTRYX_CORE).toMatch(/height:max\(var\(--size-element-sm\),1lh\)/);
      expect(declared('.message-meta', 'display')).toBe('flex');
      expect(declared('.message-meta', 'align-items')).toBe('center');
      // No band is kept free under a message: the row has no height of its own and a small gap above it.
      for (const property of ['height', 'min-height', 'block-size', 'min-block-size', 'margin-block-end']) {
        expect(declared('.message-meta', property), property).toBeUndefined();
      }
      expect(lengthPx(declared('.message-meta', 'margin-block-start'))).toBeLessThanOrEqual(4);
    });

    it("draws the row's icons a step under Astryx's 16px small icon", () => {
      const block = ASTRYX.match(/\[data-astryx-theme\]\s*\{([^}]*)\}/)?.[1] ?? '';
      expect(block).toMatch(/--quail-message-icon:\s*0\.875rem;/);
      for (const property of ['width', 'height', 'font-size']) {
        expect(declared('.message-actions .astryx-icon', property), property).toBe('var(--quail-message-icon)');
      }
    });

    it("lines the first icon under an answer up with the answer's words, on the column's edge", () => {
      // A 20px button holds a 14px icon, so the icon sits 3px inside the button's box.
      expect(declared('.message-meta-assistant .message-actions', 'margin-inline-start')).toBe(
        'calc((var(--quail-message-icon) - var(--spacing-5)) / 2)',
      );
      expect(tokenPx('spacing-5')).toBe(20);
    });

    it("ends quail's row with the time, and sets the owner's just before Copy at the end of his bubble", () => {
      // Quail's row is actions, then the time at the far end.
      expect(declared('.message-meta', 'justify-content')).toBe('space-between');
      expect(declared('.message-meta', 'flex-direction')).toBeUndefined();
      // The owner's is the same markup reversed and packed at its start, which reversed is the right: "12:56 [copy]".
      // At the far left the time read as the heading of quail's turn below.
      expect(declared('.message-meta-user', 'flex-direction')).toBe('row-reverse');
      expect(declared('.message-meta-user', 'justify-content')).toBe('flex-start');
    });

    it('never dims the icons or the time: no rule sets their opacity, pointed at or not', () => {
      // Dimmed to 0.45 the icons read at 2.0:1 on the page and the time at 3.3:1 at 0.7, under WCAG's 3:1 and 4.5:1.
      const dimming = rulesOf(CSS)
        .filter((r) => decls(r.body).some(([p]) => p === 'opacity'))
        .flatMap((r) => r.selectors)
        .filter((s) => naming('.message-actions').test(s) || naming('.message-time').test(s));
      expect(dimming).toEqual([]);
    });

    it.each(THEMES)('draws the icons and the time in the supporting colour, which reads on the page (%s)', (theme) => {
      expect(declared('.message-time', 'color')).toBe('var(--color-text-secondary)');
      expect(declared('.message-action', 'color')).toBe('var(--color-text-secondary)');
      const page = token('color-background-surface')[theme];
      // 4.5:1 for the time's words, which also clears the 3:1 the icons need.
      expect(contrast(paintToken('color-text-secondary', theme, page), page)).toBeGreaterThanOrEqual(4.5);
    });

    it('sets the time small, in figures of one width', () => {
      expect(declared('.message-time', 'font-size')).toBe('var(--font-size-xs)');
      expect(declared('.message-time', 'font-variant-numeric')).toBe('tabular-nums');
    });

    it('lights the Copy button of the message a click marked, without a focus ring', () => {
      const lit = '[data-marked] > .message-meta .copy-button';
      expect(declared(lit, 'background-color')).toBe('var(--color-overlay-hover)');
      expect(declared(lit, 'color')).toBe('var(--color-text-primary)');
      expect(declared(lit, 'outline')).toBeUndefined();
    });

    it("leaves the focus ring to Astryx's :focus-visible, so a mouse click on Copy leaves no ring", () => {
      // The page draws no ring of its own on these buttons; Astryx's button does, for the keyboard only.
      const rings = [...CSS.matchAll(/([^{}]*(?:copy-button|message-action)[^{}]*)\{([^}]*)\}/g)].filter((m) =>
        /outline/.test(m[2]),
      );
      expect(rings.map((m) => m[1].trim())).toEqual([]);
      expect(ASTRYX_CORE).toMatch(/:focus-visible\{--_focus-outline:var\(--focus-outline-width\)/);
      expect(ASTRYX_CORE).not.toMatch(/:focus\{--_focus-outline:/);
    });

    it('rings the bubble of the message being edited in the accent, so the owner sees what Send replaces', () => {
      expect(declared('[data-editing] .user-bubble', 'box-shadow')).toBe(
        'inset 0 0 0 var(--spacing-0-5) var(--color-accent)',
      );
    });

    it("paints the editing bar opaque: the owner's tint over the page, so the transcript never shows through it", () => {
      // The dock floats over the transcript, and the tint alone is translucent.
      expect(declared('.editing-bar', 'background-color')).toBe('var(--color-background-body)');
      expect(declared('.editing-bar', 'background-image')).toBe(
        'linear-gradient(var(--color-accent-muted), var(--color-accent-muted))',
      );
    });

    it("gives a phone's Delete question the whole row, its buttons on a line of their own at the end", () => {
      const coarse = media('(pointer: coarse)');
      const hidden = (selector: string) => declaredIn(coarse, selector, 'display');
      expect(hidden('.message-meta:has(.message-confirm) > .message-time')).toBe('none');
      expect(hidden('.message-actions:has(.message-confirm) > .copy-button')).toBe('none');
      expect(declaredIn(coarse, '.message-actions:has(.message-confirm)', 'flex')).toBe('1');
      expect(declaredIn(coarse, '.message-confirm', 'flex')).toBe('1');
      expect(declaredIn(coarse, '.message-confirm-buttons', 'flex-basis')).toBe('100%');
      expect(declaredIn(coarse, '.message-confirm-buttons', 'justify-content')).toBe('flex-end');
    });

    it('gives every button in the row, the question and the editing bar a 40px press area under a finger', () => {
      const coarse = media('(pointer: coarse)');
      for (const box of ['.message-actions', '.editing-bar']) {
        expect(lengthPx(declaredIn(coarse, box, '--size-element-sm')), box).toBeGreaterThanOrEqual(40);
      }
      // The question is drawn inside the row, so it reads the row's size.
      expect(declared('.message-confirm', '--size-element-sm')).toBeUndefined();
    });

    it("parts one turn from the next: the owner's message after the first has more room above it", () => {
      const between = lengthPx(declared('.transcript', 'gap'));
      const above = lengthPx(declared('.transcript > .row-user:not(:first-child)', 'margin-block-start'));
      expect(above).toBeGreaterThanOrEqual(between);
      expect(above).toBeLessThanOrEqual(between * 2);
    });
  });

  describe('the rows of a turn where every step is a row (code and work)', () => {
    /** A row's slot and the gap after it: the chevron's or the mark's, each 16px, then 8px. */
    const slot = (selector: string) => lengthPx(declared(selector, 'width'));

    it("puts every row on the tool row's grid: a chevron slot, a mark slot, then the words at 48px", () => {
      const gap = lengthPx(declared('.tool-row', 'gap'));
      expect(slot('.chevron-slot')).toBe(16);
      expect(slot('.mark-slot')).toBe(16);
      expect(gap).toBe(8);
      // Astryx's own chevron in a tool row and in a thought is narrowed to the slot; its margin is the 8px gap.
      expect(slot('.tool .astryx-collapsible-trigger > .astryx-icon')).toBe(16);
      expect(slot('.thinking > .astryx-collapsible-trigger > .astryx-icon')).toBe(16);
      const collapsible = readFileSync(join(ROOT, 'node_modules/@astryxdesign/core/dist/Collapsible/Collapsible.js'));
      const atStart = collapsible.toString().match(/chevronStart:\s*\{\s*\w+:\s*"(x\w+)"/)?.[1];
      expect(ASTRYX_CORE).toMatch(new RegExp(`\\.${atStart}[^{]*\\{margin-inline-end:var\\(--spacing-2\\)\\}`));
      // The thought's title: its mark box, then the words, the same gap apart as a tool row's cells.
      expect(lengthPx(declared('.thinking-title', 'gap'))).toBe(gap);
      // The thought's text starts under its title's words.
      const words = slot('.chevron-slot') + gap + slot('.mark-slot') + gap;
      expect(words).toBe(48);
      expect(lengthPx(declared('.thinking .thinking-text', 'padding-inline-start'))).toBe(words);
    });

    it('keeps the mark slot a fixed box, so a spinner, a dot or a twinkling star never moves the words', () => {
      expect(declared('.mark-slot', 'flex')).toBe('none');
      expect(declared('.mark-slot', 'justify-content')).toBe('center');
      expect(declared('.chevron-slot', 'flex')).toBe('none');
    });

    it('sets a line that leads with a mark (a plan step) on the grid, its mark on its first line as it wraps', () => {
      expect(declared('.mark-line', 'display')).toBe('flex');
      expect(declared('.mark-line', 'gap')).toBe(declared('.tool-row', 'gap'));
      expect(declared('.mark-line', 'align-items')).toBe('baseline');
      // Small type on Astryx's line for it, as the rows' own text is: only the answer is at reading size.
      expect(declared('.mark-line', 'font-size')).toBe('var(--font-size-sm)');
      expect(declared('.mark-line', 'line-height')).toBe('var(--text-supporting-leading)');
      expect(declared('.mark-line-text', 'min-width')).toBe('0');
      expect(declared('.mark-line-text', 'overflow-wrap')).toBe('anywhere');
      expect(declared('.plan', 'padding')).toBe('0');
    });

    it('tells plan steps apart by more than colour: a done one is ticked and struck through, the current one is ink', () => {
      expect(declared('.plan .step', 'color')).toBe('var(--color-text-secondary)');
      expect(declared('.plan .step-in_progress', 'color')).toBe('var(--color-text-primary)');
      expect(declared('.step-done .mark-slot', 'color')).toBe('var(--color-text-success)');
      expect(declared('.step-done .mark-line-text', 'text-decoration')).toBe('line-through');
    });

    it.each(THEMES)("reads a done step's tick on the page (%s)", (theme) => {
      const page = token('color-background-surface')[theme];
      expect(contrast(paintToken('color-text-success', theme, page), page)).toBeGreaterThanOrEqual(4.5);
    });

    it('draws a warning line in the warning colour and an information line in the supporting one', () => {
      expect(declared('.system-line-warn', 'color')).toBe('var(--color-text-warning)');
      expect(declared('.system-line-info', 'color')).toBe('var(--color-text-secondary)');
      // They are rows now, left on the grid, not Astryx's centred system messages.
      expect(CSS).not.toContain('astryx-chat-system-message');
    });

    it.each(THEMES)('reads both kinds of system line on the page (%s)', (theme) => {
      const page = token('color-background-surface')[theme];
      for (const role of ['color-text-warning', 'color-text-secondary']) {
        expect(contrast(paintToken(role, theme, page), page), role).toBeGreaterThanOrEqual(4.5);
      }
    });

    it('colours a failed call and one that left a failed check by their outcome: the mark and what it reported', () => {
      expect(declared('.tool-error .mark-slot', 'color')).toBe('var(--color-text-error)');
      expect(declared('.tool-error .tool-detail', 'color')).toBe('var(--color-text-error)');
      expect(declared('.tool-warning .mark-slot', 'color')).toBe('var(--color-text-warning)');
      expect(declared('.tool-warning .tool-detail', 'color')).toBe('var(--color-text-warning)');
    });

    it.each(THEMES)("reads a warning or failed call's report on the page (%s)", (theme) => {
      const page = token('color-background-surface')[theme];
      for (const row of ['.tool-warning', '.tool-error']) {
        const words = paint(declared(`${row} .tool-detail`, 'color') ?? '', theme, page);
        expect(contrast(words, page), row).toBeGreaterThanOrEqual(4.5);
      }
    });

    it("puts a tool's result beside its call, and only the time at the far edge", () => {
      // A label that took all the free width parked "0/4 done" some 600px from the call it reports on.
      expect(declared('.tool-label', 'flex')).toBe('0 1 auto');
      expect(declared('.tool-detail', 'flex')).toBe('0 1 auto');
      expect(declared('.tool-time', 'margin-inline-start')).toBe('auto');
      // The label and what it reported still give way first and end in an ellipsis; the name and time do not.
      expect(declared('.tool-cell', 'min-width')).toBe('0');
      expect(declared('.tool-cell', 'text-overflow')).toBe('ellipsis');
      expect(declared('.tool-verb', 'flex')).toBe('none');
      expect(declared('.tool-time', 'flex')).toBe('none');
    });

    it('leads a tool row with its verb in the interface face, and sets what it acted on as inline code', () => {
      expect(declared('.tool-verb', 'font-family')).toBeUndefined();
      expect(declared('.tool-verb', 'font-weight')).toBe('var(--font-weight-medium)');
      expect(declared('.tool-label', 'font-family')).toBe('var(--font-family-code)');
      expect(declared('.tool-label', 'background-color')).toBe('var(--color-background-muted)');
      expect(declared('.tool-label', 'border-radius')).toBe('var(--radius-inner)');
      // The approval card still names its tool in the code face.
      expect(declared('.tool-name', 'font-family')).toBe('var(--font-family-code)');
    });

    it("sets a thought's text in the rows' small type, so only the answer is at reading size", () => {
      // Unset, it took the Collapsible's 14px body size: larger than its own title, a step under the answer.
      expect(declared('.thinking-text', 'font-size')).toBe('var(--font-size-sm)');
      expect(declared('.thinking-text', 'line-height')).toBe('var(--text-supporting-leading)');
      expect(declared('.mark-line', 'font-size')).toBe(declared('.thinking-text', 'font-size'));
      expect(declared('.mark-line', 'line-height')).toBe(declared('.thinking-text', 'line-height'));
      // Astryx's supporting text pairs that line with that size.
      expect(tokenValue('text-supporting-size')).toBe('var(--font-size-sm)');
    });
  });

  describe("an answer's line length", () => {
    const PROSE = ['p', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6'];
    /** What Markdown draws other blocks inside (a list item, a quote): capped only when it holds no wide block. */
    const HOLDERS = ['ul > li', 'ol > li', 'blockquote'];
    const NOTHING_WIDE = ':not(:has(.code-block)):not(:has(.table-scroll))';
    const capped = () =>
      rulesOf(CSS)
        .filter((r) => decls(r.body).some(([, v]) => v.includes('--quail-measure')))
        .flatMap((r) => r.selectors);

    it('caps the prose of an answer at a comfortable measure, named once as a token', () => {
      // The column is 832px, so at 15px a line ran 93 to 110 characters.
      expect(themeValue('quail-measure')).toBe('70ch');
      for (const block of [...PROSE, ...HOLDERS.map((h) => `${h}${NOTHING_WIDE}`)]) {
        expect(declared(`.assistant .md > ${block}`, 'max-width'), block).toBe('var(--quail-measure)');
      }
    });

    it('leaves code blocks, tables and rules the whole column, since they read across', () => {
      // A whole list or quote is never capped: a code block inside it would be cut short with it.
      expect(capped().sort()).toEqual(
        [...PROSE, ...HOLDERS.map((h) => `${h}${NOTHING_WIDE}`)].map((b) => `.assistant .md > ${b}`).sort(),
      );
    });

    it('caps a list item or quote by whether it holds a code block or a table, as Markdown draws them', () => {
      const text = [
        '1. Run this:',
        '',
        '   ```sh',
        '   npm test',
        '   ```',
        '',
        '2. Then read what it says.',
        '',
        '- | a |',
        '  |---|',
        '  | b |',
        '',
        '> ```ts',
        '> const x = 1;',
        '> ```',
      ].join('\n');
      const md = renderToStaticMarkup(createElement(Markdown, { text }));
      const holders = [...md.matchAll(/<(li|blockquote)>(.*?)<\/\1>/gs)].map((m) => m[2]);
      // The classes the rules leave uncapped are the ones Markdown gives a code block and a table.
      const wide = [...NOTHING_WIDE.matchAll(/\.([\w-]+)/g)].map((m) => m[1]);
      const holdsWide = (html: string) => wide.some((c) => new RegExp(`class="${c}"`).test(html));
      // "Run this:" with its code block, "Then read…", the item holding a table, the quote holding code.
      expect(holders.map(holdsWide)).toEqual([true, false, true, true]);
    });
  });

  describe('the activity line of a chat turn', () => {
    it('is set like a thought, small and grey, at least a target tall', () => {
      const trigger = '.activity > .astryx-collapsible-trigger';
      expect(declared(trigger, 'font-size')).toBe(declared('.thinking > .astryx-collapsible-trigger', 'font-size'));
      expect(declared(trigger, 'min-block-size')).toBe('var(--size-element-sm)');
      expect(declared('.activity-title', 'color')).toBe('var(--color-text-secondary)');
      expect(declared('.activity-title', '--quail-shimmer-bright')).toBe(
        declared('.thinking-title', '--quail-shimmer-bright'),
      );
    });

    it('keeps its words on one line and cuts what does not fit, so a long address never widens the page', () => {
      expect(declared('.activity-text', 'white-space')).toBe('nowrap');
      expect(declared('.activity-text', 'overflow')).toBe('hidden');
      expect(declared('.activity-text', 'text-overflow')).toBe('ellipsis');
      // Every box from the trigger down to the words may shrink, or the cut never happens.
      for (const box of [
        '.activity > .astryx-collapsible-trigger',
        '.activity > .astryx-collapsible-trigger > :last-child',
        '.activity-title',
        '.activity-text',
      ]) {
        expect(declared(box, 'min-width'), box).toBe('0');
      }
      expect(declared('.activity > .astryx-collapsible-trigger', 'max-width')).toBe('100%');
    });

    it('says trouble in the error colour, and stands the opened steps in under the words', () => {
      expect(declared('.activity-trouble', 'color')).toBe('var(--color-text-error)');
      // Lighter than the line's own weight, as a failed tool row's detail is, so it does not read harsher than the
      // answer under it.
      expect(declared('.activity-trouble', 'font-weight')).toBe('var(--font-weight-normal)');
      expect(declared('.activity > .astryx-collapsible-trigger', 'font-weight')).toBe('var(--font-weight-medium)');
      expect(declared('.activity-steps', 'list-style')).toBe('none');
      expect(declared('.activity-steps', 'padding')).toMatch(/var\(--spacing-6\)$/);
      expect(declared('.activity-steps > li', 'min-width')).toBe('0');
    });
  });

  describe('the map of a place or route result', () => {
    it('never widens the page: the drawing fills its row and keeps a shape a phone can show', () => {
      expect(declared('.map', 'min-width')).toBe('0');
      expect(declared('.map', 'margin')).toBe('0');
      expect(declared('.map-frame', 'position')).toBe('relative');
      expect(declared('.map-frame', 'overflow')).toBe('hidden');
      expect(declared('.map-frame', 'aspect-ratio')).toBe('16 / 9');
      expect(declared('.map-frame', 'min-block-size')).toBeDefined();
      expect(declared('.map-frame', 'max-block-size')).toBeDefined();
      expect(declared('.map-view', 'display')).toBe('block');
      expect(declared('.map-view', 'width')).toBe('100%');
      expect(declared('.map-view', 'height')).toBe('100%');
    });

    it('leaves one finger to scroll the page, and shows that a mouse can drag the drawing', () => {
      // Two fingers move and pinch the map (MapView listens for them); one finger is the page's.
      expect(declared('.map-view', 'touch-action')).toBe('pan-x pan-y');
      expect(declared('.map-view', 'cursor')).toBe('grab');
      expect(declared('.map-view[data-dragging]', 'cursor')).toBe('grabbing');
      expect(declared('.map-view', 'user-select')).toBe('none');
    });

    it('draws in tokens, so it follows light and dark: quiet ground and grid, the route and the markers over them', () => {
      // The ground is land: the muted background with a little of the theme's green, light and dark alike.
      expect(declared('.map', '--map-land')).toBe(
        'color-mix(in oklab, var(--color-background-green) 24%, var(--color-background-muted))',
      );
      expect(declared('.map-ground', 'fill')).toBe('var(--map-land)');
      // The grid is faint, and carries no coordinates to style.
      expect(declared('.map-grid-line', 'stroke')).toBe('var(--color-border)');
      expect(Number(declared('.map-grid-line', 'stroke-opacity'))).toBeLessThan(1);
      expect(CSS).not.toContain('.map-grid-label');
      // The street map sits a little back, so the route, the markers and their names stand out over a busy one, and
      // the grid gives way to it once a tile has drawn.
      expect(Number(declared('.map-tile', 'opacity'))).toBeLessThan(1);
      expect(Number(declared('.map-tile', 'opacity'))).toBeGreaterThanOrEqual(0.75);
      expect(declared('.map-tiles', 'pointer-events')).toBe('none');
      // OpenStreetMap draws its tiles light; the dark theme turns them dark, chosen or followed from the device, and
      // the light theme leaves them as drawn.
      expect(declared('.map-tile', 'filter')).toBeUndefined();
      const darkTile = 'var(--map-tile-dark)';
      expect(declared('.map', '--map-tile-dark')).toContain('invert(1) hue-rotate(180deg)');
      expect(declaredWhere(':root[data-theme="dark"] .map-tile', 'filter')).toEqual([{ at: '', value: darkTile }]);
      expect(declaredWhere(':root:not([data-theme="light"]) .map-tile', 'filter')).toEqual([
        { at: '@media (prefers-color-scheme: dark)', value: darkTile },
      ]);
      expect(declared('.map-view[data-street-map="loaded"] .map-grid', 'display')).toBe('none');
      expect(declared('.map-scale-label', 'fill')).toBe('var(--color-text-secondary)');
      expect(declared('.map-route', 'stroke')).toBe('var(--color-accent)');
      expect(declared('.map-route', 'fill')).toBe('none');
      expect(declared('.map-route-casing', 'stroke')).toBe('var(--color-background-surface)');
      expect(declared('.map-marker-disc', 'fill')).toBe('var(--color-text-primary)');
      expect(declared('.map-marker-number', 'fill')).toBe('var(--color-background-surface)');
      expect(declared('.map-origin-disc', 'fill')).toBe('var(--color-accent)');
      expect(declared('.map-origin-halo', 'fill')).toBe('var(--color-accent)');
      expect(declared('.map-label', 'fill')).toBe('var(--color-text-primary)');
      // A name is legible over a grid line or the route: it is outlined in the ground's colour.
      expect(declared('.map-label', 'paint-order')).toBe('stroke');
      expect(declared('.map-label', 'stroke')).toBe('var(--map-land)');
    });

    it('shows when the drawing has the keyboard, and lights a marker with its legend row', () => {
      expect(CSS).toMatch(/\.map-view:focus-visible\s*\{[^}]*outline:\s*var\(--focus-outline-width\)/);
      // A browser outlines any focused SVG element, also one a mouse clicked, in a square box of its own blue.
      expect(declared('.map-view:focus', 'outline')).toBe('none');
      expect(CSS.indexOf('.map-view:focus-visible')).toBeGreaterThan(CSS.indexOf('.map-view:focus {'));
      // Markers take no focus: the legend's links do, and light them.
      expect(CSS).not.toContain('.map-marker:focus');
      expect(declared('.map-marker[data-active] .map-marker-disc', 'fill')).toBe('var(--quail-map-lit)');
      expect(declared('.map-marker-lit .map-marker-disc', 'fill')).toBe('var(--quail-map-lit)');
      expect(declared('.map-legend-row[data-active]', 'background-color')).toBe('var(--color-overlay-hover)');
      expect(declared('.map-legend-row[data-active] .map-legend-mark', 'background-color')).toBe(
        'var(--quail-map-lit)',
      );
      expect(declared('.map-legend-mark[data-origin]', 'background-color')).toBe('var(--color-accent)');
    });

    it('sets the legend as a list of rows that cut a long name, with the distance at the end', () => {
      expect(declared('.map-legend', 'list-style')).toBe('none');
      expect(declared('.map-legend', 'display')).toBe('grid');
      // Columns where there is room, and two rows share the width a third would have left empty.
      expect(declared('.map-legend', 'grid-template-columns')).toMatch(/^repeat\(auto-fit, minmax\(min\(100%, /);
      expect(declared('.map-legend-row', 'min-width')).toBe('0');
      expect(declared('.map-legend-row .page-link', 'overflow')).toBe('hidden');
      expect(declared('.map-legend-row .page-link', 'text-overflow')).toBe('ellipsis');
      expect(declared('.map-legend-row .page-link', 'white-space')).toBe('nowrap');
      expect(declared('.map-legend-detail', 'flex')).toBe('none');
      expect(declared('.map-legend-detail', 'margin-inline-start')).toBe('auto');
      expect(declared('.map-legend-mark', 'border-radius')).toBe('var(--radius-inner)');
      expect(declared('.map-legend-mark', 'flex')).toBe('none');
    });

    it('says it shows positions only in the quiet grey of a note, beside the link that opens a route in Maps', () => {
      expect(declared('.map-foot', 'flex-wrap')).toBe('wrap');
      expect(declared('.map-note', 'color')).toBe('var(--color-text-secondary)');
      expect(declared('.map-caption', 'color')).toBe('var(--color-text-secondary)');
    });

    it('moves nothing: there is no transition or animation to turn off for reduced motion', () => {
      const rules = [...CSS.matchAll(/([^{}]+)\{([^}]*)\}/g)].filter((m) => /\.map(-|\b)/.test(m[1]));
      expect(rules.length).toBeGreaterThan(20);
      for (const [, selector, body] of rules) expect(body, selector).not.toMatch(/transition|animation/);
    });
  });

  it('fades the transcript out under the top bar, 48px from the surface colour, only once it is scrolled down', () => {
    expect(declared('.conversation', 'position')).toBe('relative');
    expect(declared('.conversation::before', 'position')).toBe('absolute');
    expect(declared('.conversation::before', 'inset-block-start')).toBe('0');
    expect(declared('.conversation::before', 'inset-inline')).toBe('0');
    expect(lengthPx(declared('.conversation::before', 'block-size'))).toBe(48);
    expect(declared('.conversation::before', 'background-image')).toBe(
      'linear-gradient(var(--color-background-surface), transparent)',
    );
    // Over the scroller, never in the way of a press on what is under it.
    expect(declared('.conversation::before', 'pointer-events')).toBe('none');
    // At rest the first message is 16px under the bar: the fade waits for the transcript to scroll.
    expect(declared('.conversation::before', 'visibility')).toBe('hidden');
    expect(declared('.conversation[data-scrolled]::before', 'visibility')).toBe('visible');
  });

  it('leaves room above the first message, clear of the Share button and the egg in the corner', () => {
    expect(declared('.transcript', 'padding')).toBe('var(--spacing-4) 0 0');
    // The corner is a row of its own above the conversation, so the room is all that parts them.
    expect(declared('.chat-corner', 'position')).toBeUndefined();
  });

  it('gives a code block the code font and a scrolling line, on a background that shows against a card', () => {
    const rule = (selector: string) =>
      CSS.match(new RegExp(`(?:^|\\n)${selector.replace(/[.]/g, '\\.')}\\s*\\{([^}]*)\\}`))?.[1] ?? '';
    const code = rule('.code');
    expect(code).toContain('font-family: var(--font-family-code)');
    expect(code).toContain('overflow-x: auto');
    // Code and previews read Astryx's muted fill, which is Covey's code colour.
    for (const selector of ['.code', '.approval-preview']) {
      expect(rule(selector), selector).toMatch(/background-color:\s*var\(--color-background-muted\);/);
    }
    for (const theme of THEMES) {
      expect(token('color-background-muted')[theme], theme).toBe(COVEY[theme].code);
      expect(token('color-background-muted')[theme], theme).not.toBe(COVEY[theme].page);
    }
  });

  it('names the reading width once, and every rule that caps at it uses the name', () => {
    expect(CSS.match(/calc\(var\(--spacing-8\) \* 24\)/g)).toHaveLength(1);
    expect(CSS).toMatch(/:root\s*\{[^}]*--quail-page-width:\s*calc\(var\(--spacing-8\) \* 24\)/);
    expect(CSS.match(/max-width:\s*var\(--quail-page-width\)/g)?.length).toBeGreaterThanOrEqual(2);
  });
});

/** Every declaration of `property` in rules whose selector list names `selector` as written; the last one wins. */
function declared(selector: string, property: string): string | undefined {
  return declaredIn(CSS, selector, property);
}

/** The rules inside every `@media <query>` block of app.css, joined. */
function media(query: string): string {
  const out: string[] = [];
  const head = `@media ${query} {`;
  for (let at = CSS.indexOf(head); at !== -1; at = CSS.indexOf(head, at + 1)) {
    let depth = 0;
    for (let i = at + head.length - 1; i < CSS.length; i++) {
      if (CSS[i] === '{') depth++;
      else if (CSS[i] === '}' && --depth === 0) {
        out.push(CSS.slice(at + head.length, i));
        break;
      }
    }
  }
  return out.join('\n');
}

/** The value `css` gives `property` in the last rule whose selector list includes `selector`. */
function declaredIn(css: string, selector: string, property: string): string | undefined {
  const values = [...css.matchAll(/([^{}]+)\{([^}]*)\}/g)]
    .filter((m) => m[1].split(',').some((s) => s.trim() === selector))
    .flatMap((m) => [...m[2].matchAll(/(?:^|;)\s*([\w-]+):\s*([^;]+)/g)].filter((d) => d[1] === property))
    .map((d) => d[2].trim());
  return values.at(-1);
}

/** Astryx's spacing tokens in CSS pixels, read from its own stylesheet (1rem is 16px). */
const ASTRYX_CORE = readFileSync(join(ROOT, 'node_modules', '@astryxdesign', 'core', 'dist', 'astryx.css'), 'utf8');
const tokenPx = (name: string): number => {
  const rem = ASTRYX_CORE.match(new RegExp(`--${name}:\\s*([\\d.]+)rem`))?.[1];
  if (rem === undefined) throw new Error(`--${name} is not an Astryx rem token`);
  return Number(rem) * 16;
};

/** A length from app.css in CSS pixels: a token, or a calc() that multiplies tokens and numbers. */
function lengthPx(value: string | undefined, vars: Record<string, number> = {}): number {
  if (value === undefined) throw new Error('no such declaration');
  const body = value.replace(/^calc\((.*)\)$/, '$1');
  return body.split('*').reduce((product, term) => {
    const name = /^var\(--([\w-]+)\)$/.exec(term.trim())?.[1];
    const n = name ? (vars[name] ?? tokenPx(name)) : Number(term.trim());
    if (Number.isNaN(n)) throw new Error(`cannot evaluate ${value}`);
    return product * n;
  }, 1);
}

describe('the pixel art', () => {
  /** One art pixel, in CSS pixels, at a size class. */
  const pixel = (selector: string) => lengthPx(declared(selector, '--quail-pixel'));
  /** An art element's box in CSS pixels when one art pixel is `scale` CSS pixels. */
  const box = (selector: string, scale: number) =>
    ['width', 'height'].map((side) => lengthPx(declared(selector, side), { 'quail-pixel': scale }));

  it("draws Talk's small bird 2x, in whole pixels, and no larger: the sidebar draws the logo", () => {
    expect(pixel('.bird-sm')).toBe(2);
    // The start screens and the sign-in card draw the larger quail (test/web-art.test.ts); no rule is left for a 3x
    // or 6x bird.
    expect(declared('.bird-md', '--quail-pixel')).toBeUndefined();
    expect(declared('.bird-lg', '--quail-pixel')).toBeUndefined();
    expect(declared('.egg-lg', '--quail-pixel')).toBeUndefined();
    expect(box('.pixel-sprite', pixel('.bird-sm'))).toEqual([40, 32]);
  });

  it('sizes the logo by its height, 48px in the sidebar heading and 32px in the rail and the phone bar', () => {
    expect(lengthPx(declared('.logo-md', '--logo-size'))).toBe(48);
    expect(lengthPx(declared('.logo-sm', '--logo-size'))).toBe(32);
    expect(declared('.logo', 'block-size')).toBe('var(--logo-size)');
    // The width keeps the drawing's frame (web/src/logo.ts).
    expect(declared('.logo', 'inline-size')).toBe(`calc(var(--logo-size) * ${LOGO_WIDTH} / ${LOGO_HEIGHT})`);
    expect(declared('.logo', 'flex')).toBe('none');
  });

  it("knows how far the 32px logo's tail hangs below the letter's baseline", () => {
    expect(declared(':root', '--logo-sm-descent')).toBe(
      `calc(var(--spacing-8) * ${LOGO_HEIGHT - LOGO_BASELINE} / ${LOGO_HEIGHT})`,
    );
  });

  it("draws the sign-in card's egg at the large quail's own pixel size, standing on the same line beside it", () => {
    expect(pixel('.egg-md')).toBe(pixel('.quail-lg'));
    expect(box('.pixel-egg', pixel('.egg-md'))).toEqual([56, 64]);
    for (const selector of ['.pixel-sprite', '.pixel-egg']) {
      expect(declared(selector, 'image-rendering'), selector).toBe('pixelated');
      expect(declared(selector, 'flex'), selector).toBe('none');
    }
    expect(declared('.bird-and-egg', 'display')).toBe('flex');
    expect(declared('.bird-and-egg', 'align-items')).toBe('flex-end');
  });

  it('sets the plus beside the message box on one row, the box taking the room', () => {
    expect(declared('.composer-row', 'display')).toBe('flex');
    expect(declared('.composer-row', 'align-items')).toBe('flex-end');
    expect(declared('.composer-row .composer-text', 'flex')).toBe('1');
    expect(declared('.composer-row .composer-text', 'min-width')).toBe('0');
  });

  it('draws the corner egg 2x, in a row of its own at the right of the chat area that the conversation starts under', () => {
    expect(pixel('.egg-sm')).toBe(2);
    expect(box('.pixel-egg', pixel('.egg-sm'))).toEqual([28, 32]);
    expect(declared('.chat-corner', 'display')).toBe('flex');
    expect(declared('.chat-corner', 'justify-content')).toBe('flex-end');
    expect(declared('.chat-corner', 'flex')).toBe('none');
    // It is in the flow, never fixed or absolute over the transcript or the phone bar.
    expect(declared('.chat-corner', 'position')).toBeUndefined();
    expect(declared('.chat-area', 'display')).toBe('flex');
    expect(declared('.chat-area', 'flex-direction')).toBe('column');
    expect(declared('.chat-area', 'height')).toBe('100%');
    expect(declared('.conversation', 'flex')).toBe('1');
    expect(declared('.conversation', 'min-height')).toBe('0');
  });

  it("names the conversation at the top bar's left in 14px, cut with … before it pushes the corner's controls", () => {
    expect(tokenPx('font-size-base')).toBe(14);
    expect(declared('.chat-title', 'font-size')).toBe('var(--font-size-base)');
    expect(declared('.chat-title', 'font-weight')).toBe('var(--font-weight-medium)');
    expect(declared('.chat-title', 'margin')).toBe('0');
    // The heading takes the room the controls leave, and its words give way inside it.
    expect(declared('.chat-heading', 'flex')).toBe('1');
    expect(declared('.chat-heading', 'min-width')).toBe('0');
    for (const part of ['.chat-title', '.chat-facts']) {
      expect(declared(part, 'min-width'), part).toBe('0');
      expect(declared(part, 'overflow'), part).toBe('hidden');
      expect(declared(part, 'text-overflow'), part).toBe('ellipsis');
      expect(declared(part, 'white-space'), part).toBe('nowrap');
    }
    // The mode and project after it are muted.
    expect(declared('.chat-facts', 'color')).toBe('var(--color-text-secondary)');
  });

  it("gives the 48px logo room in the phone drawer's 48px header, as the wide sidebar's padding does above it", () => {
    expect(lengthPx(declared('.astryx-mobile-nav-drawer .shell-heading', 'padding-block'))).toBe(8);
  });

  it("stands the phone bar's name and title on the 32px logo's baseline, the logo's descent up", () => {
    expect(declared('.shell-heading > :nth-child(2)', 'padding-block-end')).toBe('var(--logo-sm-descent)');
    expect(declared('.shell-title', 'padding-block')).toBe('var(--spacing-2) var(--logo-sm-descent)');
    // Each box is trimmed to its capitals and its baseline, so the padding is measured from the baseline itself.
    for (const selector of ['.shell-heading > :nth-child(2) span', '.shell-title'])
      expect(declared(selector, 'text-box'), selector).toBe('trim-both cap alphabetic');
    // The heading and the bar's title both stand on the bar's bottom edge.
    expect(declared('.shell-heading', 'align-items')).toBe('flex-end');
    expect(declared('.shell-phone-head', 'align-items')).toBe('flex-end');
  });
});

describe('the title line', () => {
  const SHELL = readFileSync(join(ROOT, 'web', 'src', 'views', 'Shell.tsx'), 'utf8');
  const name = '.shell-heading:has(.logo-md) > :nth-child(2)';

  it('is one token, 48px under the top of the window, named once', () => {
    expect(lengthPx(declared(':root', '--quail-title-line'))).toBe(48);
    expect(CSS.match(/--quail-title-line:/g)).toHaveLength(1);
  });

  it("stands the sidebar's name on it: a box from the header's 8px padding down to the line, the name at its foot", () => {
    expect(declared(name, 'block-size')).toBe('calc(var(--quail-title-line) - var(--spacing-2))');
    expect(declared(name, 'align-self')).toBe('flex-start');
    expect(declared(name, 'justify-content')).toBe('flex-end');
    expect(lengthPx(declared(name, 'padding-block-end'))).toBe(0);
    // Trimmed to its capitals and its baseline, the text's box ends on the baseline whatever the font's metrics.
    expect(declared('.shell-heading > :nth-child(2) span', 'text-box')).toBe('trim-both cap alphabetic');
  });

  it("stands the 48px logo's letter on it beside the name: the logo starts on the header's 8px padding too", () => {
    const line = lengthPx(declared(':root', '--quail-title-line'));
    const logo = lengthPx(declared('.logo-md', '--logo-size'));
    expect(tokenPx('spacing-2') + (logo * LOGO_BASELINE) / LOGO_HEIGHT).toBeCloseTo(line, 1);
  });

  it("stands every page's title on it: the head ends on the line under the main area's 16px padding", () => {
    // AppShell pads the main area by --spacing-4; the head's height is the rest of the way to the line.
    expect(SHELL).toContain('contentPadding={4}');
    // The height is on the title's own box, not the row: on a phone a page's buttons wrap under the title, and a
    // row-high rule then left that title higher than every other page's.
    expect(declared('.page-title', 'min-block-size')).toBe('calc(var(--quail-title-line) - var(--spacing-4))');
    expect(declared('.page-title', 'display')).toBe('flex');
    expect(declared('.page-title', 'align-items')).toBe('flex-end');
    expect(declared('.page-head', 'min-block-size')).toBeUndefined();
    expect(declared('.page-head', 'align-items')).toBe('flex-end');
    expect(declared('.page-head h1', 'text-box')).toBe('trim-both cap alphabetic');
    // Page is the one frame every page's title is in.
    const out = renderToStaticMarkup(
      createElement(Page, { title: 'Memory', actions: 'x' } as Parameters<typeof Page>[0], null),
    );
    expect(out).toMatch(
      /<header class="page-head"><div class="page-title"><h1[^>]*>Memory<\/h1><\/div><div class="page-actions">/,
    );
  });

  it('stands a page with a title 32px off the sidebar: the main area pads 16px and the frame 16px more', () => {
    const beside = '.astryx-app-shell:has(.astryx-app-shell-sidenav) .page-frame';
    expect(SHELL).toContain('contentPadding={4}');
    expect(tokenPx('spacing-4') + lengthPx(declared(beside, 'margin-inline-start'))).toBe(32);
    // Only beside the sidebar: on a phone it is a top bar, and the page keeps the main area's 16px on both sides.
    expect(declared('.page-frame', 'margin-inline-start')).toBeUndefined();
    // A width of 100% would push the frame past the main area's far edge by the margin; it fills what is left.
    expect(declared('.page-frame', 'width')).toBeUndefined();
  });

  it("is the line the corner egg and the letter of the collapsed rail's logo stand on too", () => {
    const line = lengthPx(declared(':root', '--quail-title-line'));
    const pixel = lengthPx(declared('.egg-sm', '--quail-pixel'));
    // The egg hangs from the main area's 16px padding and is 32px tall.
    expect(tokenPx('spacing-4') + 16 * pixel).toBe(line);
    // The rail's 32px logo is pushed down from the header's 8px padding until its letter's baseline is on the line,
    // and the margin under it keeps the header 64px tall, as the wide sidebar's is.
    expect(declared('.shell-heading:has(> :only-child)', 'margin-block')?.replace(/\s+/g, ' ')).toBe(
      'calc(var(--quail-title-line) - var(--spacing-2) - var(--spacing-8) + var(--logo-sm-descent)) ' +
        'calc(var(--spacing-2) - var(--logo-sm-descent))',
    );
    const logo = lengthPx(declared('.logo-sm', '--logo-size'));
    const descent = (logo * (LOGO_HEIGHT - LOGO_BASELINE)) / LOGO_HEIGHT;
    const top = line - tokenPx('spacing-2') - logo + descent;
    expect(tokenPx('spacing-2') + top + logo - descent).toBeCloseTo(line, 6);
    expect(tokenPx('spacing-2') + top + logo + (tokenPx('spacing-2') - descent) + tokenPx('spacing-2')).toBeCloseTo(
      64,
      6,
    );
  });

  it('gives the collapsed rail 8px more width, so the logo has room at its sides', () => {
    expect(declared('.astryx-side-nav:has(.shell-heading > :only-child)', 'width')).toBe(
      'calc(var(--spacing-12) + var(--spacing-2))',
    );
    // Astryx's own rail is --spacing-12 wide; the 32px logo is about 28.5px wide, with 13px or more a side in this one.
    const logo = lengthPx(declared('.logo-sm', '--logo-size'));
    expect((tokenPx('spacing-12') + tokenPx('spacing-2') - (logo * LOGO_WIDTH) / LOGO_HEIGHT) / 2).toBeGreaterThan(13);
    expect(declared('button.shell-recent', 'align-self')).toBe('center');
  });
});

describe('the shimmer and the busy egg', () => {
  it('has no twilight left', () => {
    for (const [name, css] of [
      ['astryx.css', ASTRYX],
      ['app.css', CSS],
    ]) {
      expect(css, name).not.toContain('--tw-');
      expect(css, name).not.toMatch(/\.tw-\d/);
    }
  });

  it('shimmers from muted towards ink', () => {
    expect(declared('.shimmer', 'color')).toBe('var(--color-text-secondary)');
    expect(declared('.shimmer', '--quail-shimmer-bright')).toBe('var(--color-text-primary)');
    expect(declared('.shim-0', 'color')).toBe('var(--quail-shimmer-bright)');
    expect(declared('.shim-1', 'color')).toBe('color-mix(in srgb, var(--quail-shimmer-bright) 67%, currentColor)');
    expect(declared('.shim-2', 'color')).toBe('color-mix(in srgb, var(--quail-shimmer-bright) 33%, currentColor)');
    expect(declared('.tool-running .tool-verb', '--quail-shimmer-bright')).toBe('var(--color-text-primary)');
    // The live star and the running tool's spinner are muted, not coloured: a thought's star takes its title's colour.
    for (const selector of ['.thinking-title', '.activity-title .twinkle', '.flow-spinner']) {
      expect(declared(selector, 'color'), selector).toBe('var(--color-text-secondary)');
    }
    expect(declared('.thinking-title .twinkle', 'color')).toBeUndefined();
  });

  it('wobbles the busy egg once a 2.8 s speckle cycle, near its end, in whole steps, still under Reduce Motion', () => {
    // The speckle clock's cycle (src/art/motion.ts), which the canvas counts from the same mount.
    expect(themeValue('quail-speckle-cycle')).toBe(`${SPECKLE_STEPS * SPECKLE_TICK_MS}ms`);
    expect(themeValue('quail-speckle-cycle')).toBe('2800ms');
    expect(declared('.egg-busy', 'animation')).toBe('egg-wobble var(--quail-speckle-cycle) steps(1) infinite');
    expect(declared('.egg-busy', '--quail-pixel')).toBe(declared('.egg-sm', '--quail-pixel'));
    // Still until 62% of the cycle, as the mockup's wobble is; then an art pixel left, right and back, each a whole
    // step, never a glide.
    const keyframes = normalized(CSS.match(/@keyframes egg-wobble\s*\{([\s\S]*?\n)\}/)?.[1] ?? '');
    const stops = [...keyframes.matchAll(/([\d%, ]+)\{ translate: ([^;]+); \}/g)].map((m) => [m[1].trim(), m[2]]);
    expect(stops).toEqual([
      ['0%, 62%', '0'],
      ['70%', 'calc(var(--quail-pixel) * -1)'],
      ['78%', 'var(--quail-pixel)'],
      ['86%, 100%', '0'],
    ]);
    expect(unstoppedMotion(CSS).unstopped).toEqual([]);
  });

  it('declares no token of its own that nothing reads', () => {
    const block = ASTRYX.match(/\[data-astryx-theme\]\s*\{([^}]*)\}/)?.[1] ?? '';
    const names = [...new Set([...block.matchAll(/(--quail-[\w-]+):/g)].map((m) => m[1]))];
    expect(names.length).toBeGreaterThan(40);
    const sources = [ASTRYX, CSS, ...scripts(join(ROOT, 'web', 'src')).map((f) => readFileSync(f, 'utf8'))].join('\n');
    for (const name of names) expect(sources, `${name} is read`).toMatch(new RegExp(`var\\(${name}[,)]`));
  });
});

describe("the map's marks", () => {
  it.each(THEMES)(
    'reads the route, the origin and the plain and lit markers at 3:1 or more on the map in the %s theme',
    (theme) => {
      const land = mapLand(theme);
      const surface = token('color-background-surface')[theme];
      // The marker's ring casing and the origin's halo are decoration in the surface colour or a faint tint: not read.
      const marks: Record<string, string> = {
        route: token('color-accent')[theme],
        origin: token('color-accent')[theme],
        'plain marker': token('color-text-primary')[theme],
        'lit marker': token('quail-map-lit')[theme],
      };
      for (const [name, colour] of Object.entries(marks)) {
        expect(contrast(colour, land), `${theme}: ${name} on the map`).toBeGreaterThanOrEqual(3);
      }
      // The legend's marks sit on the surface, and the lit one carries the surface colour's number at text contrast.
      expect(
        contrast(token('quail-map-lit')[theme], surface),
        `${theme}: lit mark on the legend`,
      ).toBeGreaterThanOrEqual(4.5);
      expect(contrast(token('color-accent')[theme], surface), `${theme}: origin on the legend`).toBeGreaterThanOrEqual(
        3,
      );
    },
  );

  it('lights a marker in a colour of its own: the chestnut flank, apart from ink and the accent', () => {
    expect(token('quail-map-lit')).toEqual({ light: LIGHT_PALETTE.accent2, dark: DARK_PALETTE.accent2 });
    for (const theme of THEMES) {
      expect(token('quail-map-lit')[theme]).not.toBe(token('color-text-primary')[theme]);
      expect(token('quail-map-lit')[theme]).not.toBe(token('color-accent')[theme]);
    }
  });
});

describe('the settings page', () => {
  it("fills a setting's dropdown instead of bordering it: its value and its chevron are what must be read", () => {
    // The page no longer repaints Astryx's field border: a border light enough to look lighter fell under 3:1.
    expect(declared('.settings', '--color-border-control')).toBeUndefined();
    expect(ASTRYX).not.toContain('--quail-border-control');
    // The settings' dropdowns are Astryx's secondary trigger (test/web-settings.test.ts): no border, filled with
    // --color-neutral. What identifies the control is then its value text and its chevron, which Astryx draws in the
    // primary and the secondary text colours, so those are held to their ratios over the fill on the page.
    for (const theme of THEMES) {
      const fill = paintToken('color-neutral', theme, token('color-background-surface')[theme]);
      expect(contrast(token('color-text-primary')[theme], fill), `${theme}: value`).toBeGreaterThanOrEqual(4.5);
      expect(contrast(token('color-text-secondary')[theme], fill), `${theme}: chevron`).toBeGreaterThanOrEqual(3);
    }
  });

  it('sizes a dropdown to what it holds, from a least width up to the row, never the whole row by default', () => {
    expect(declared('.field-select', 'width')).toBe('fit-content');
    expect(lengthPx(declared('.field-select', 'min-width'))).toBeGreaterThanOrEqual(128);
    expect(lengthPx(declared('.field-select', 'min-width'))).toBeLessThanOrEqual(192);
    expect(declared('.field-select', 'max-width')).toBe('100%');
    // A number field holds a few digits: it is the dropdown's least width, so the two line up.
    expect(declared('.field-number', 'width')).toBe(declared('.field-select', 'min-width'));
    expect(declared('.field-number', 'max-width')).toBe('100%');
  });

  it('gives a text field that holds a short value one middle width, between a dropdown and the row', () => {
    const width = lengthPx(declared('.field-text', 'width'));
    expect(width).toBeGreaterThan(lengthPx(declared('.field-select', 'min-width')) * 2);
    expect(width).toBeLessThan(640);
    expect(declared('.field-text', 'max-width')).toBe('100%');
  });

  it("sizes a section's fold button to its name and chevron, so the ring and the hit area are what looks clickable", () => {
    expect(declared('.settings-fold', 'width')).toBe('fit-content');
    expect(declared('.settings-fold', 'max-width')).toBe('100%');
    // A pinned section's heading is not a control: no pointer.
    expect(declared('.settings-fold[aria-disabled="true"]', 'cursor')).toBe('default');
  });

  it('lines a switch up with the first line of its label, not the middle of a description that wraps', () => {
    // Astryx centres the track on the whole label block and has no prop for it. The row is the field's first
    // element, whether or not the switch is disabled (a disabled one is not marked pressable).
    expect(declared('.settings .astryx-switch-field > :first-child', 'align-items')).toBe('flex-start');
  });

  it('lays a wide window out as the section list beside a form of one reading width', () => {
    expect(declared('.settings-wide', 'display')).toBe('grid');
    expect(declared('.settings-wide', 'grid-template-columns')).toMatch(/minmax\(0, var\(--quail-page-width\)\)$/);
    expect(declared('.settings-wide', 'align-items')).toBe('start');
    // The search box and the list stay in view while the form scrolls, and scroll themselves in a short window.
    expect(declared('.settings-tools', 'position')).toBe('sticky');
    expect(declared('.settings-wide .settings-tools', 'overflow-y')).toBe('auto');
    expect(declared('.settings-wide .settings-tools', 'max-block-size')).toContain('var(--viewport-height, 100dvh)');
  });

  it('keeps the search box and the section selector at the top of a narrow window, over the page colour', () => {
    expect(declared('.settings-narrow .settings-tools', 'inset-block-start')).toBe('0');
    expect(declared('.settings-narrow .settings-tools', 'background-color')).toBe('var(--color-background-surface)');
    // The main area pads its top, and the bar sticks below that padding: a shadow in the page colour covers the
    // strip, where the form would otherwise show as it scrolls past.
    expect(declared('.settings-narrow .settings-tools', 'box-shadow')).toBe(
      '0 calc(var(--spacing-4) * -1) 0 var(--color-background-surface)',
    );
    // The selector keeps one width, so the search box does not change size as the section in view changes.
    expect(lengthPx(declared('.settings-narrow .settings-tools > :nth-child(2)', 'width'))).toBe(160);
    // The bar is ruled off from the form that scrolls under it.
    expect(declared('.settings-narrow .settings-tools', 'border-block-end')).toBe('1px solid var(--color-border)');
    // What scrolls into view stops below the bar, not under it: a section jumped to, and a field Shift+Tab reaches.
    // The scrolling area is the shell's main area, so the room is its scroll padding while this layout is in it.
    expect(
      lengthPx(declared('[role="main"]:has(.settings-narrow)', 'scroll-padding-block-start')),
    ).toBeGreaterThanOrEqual(56);
    expect(declared('.settings-narrow .settings-section', 'scroll-margin-block-start')).toBe('0');
  });

  it('takes a hidden section, folded contents and a filtered row out of the layout, whatever display they set', () => {
    for (const selector of ['.settings-section[hidden]', '.settings-body[hidden]', '.field-block[hidden]']) {
      expect(declared(selector, 'display'), selector).toBe('none');
    }
    expect(declared('.field-block', 'display')).toBe('flex');
  });

  it('marks the section in view as the shell marks its page, and rings a focused section button', () => {
    expect(declared('.settings-nav-item[aria-current]', 'background-color')).toBe('var(--color-overlay-pressed)');
    expect(declared('.settings-nav-item[aria-current]', 'color')).toBe('var(--color-text-primary)');
    for (const selector of ['.settings-nav-item:focus-visible', '.settings-fold:focus-visible']) {
      expect(declared(selector, 'outline'), selector).toContain('var(--focus-outline-width)');
    }
  });

  it("draws a section button's focus ring inside it, where the list's own scrolling cannot clip it", () => {
    // The list scrolls itself in a short window, which clips what is drawn outside it on every side.
    expect(declared('.settings-wide .settings-tools', 'overflow-y')).toBe('auto');
    expect(declared('.settings-nav-item:focus-visible', 'outline-offset')).toBe(
      'calc(var(--focus-outline-width) * -1)',
    );
    expect(declared('.settings-fold:focus-visible', 'outline-offset')).toBe('var(--focus-outline-offset)');
  });
});

/** A `clamp(least, fluid, most)` declaration as its three parts. */
function clamped(value: string | undefined): { least: string; fluid: string; most: string } {
  const [least, fluid, most] = (/^clamp\((.*)\)$/.exec(value ?? '')?.[1] ?? '').split(/,\s*/);
  return { least, fluid, most };
}

describe("the model picker's spacing", () => {
  it('parts the search box, the filter row and the list by 16px, and the search box from the title above it', () => {
    // The room is 16px and 12px wherever the window has it; it shrinks with a short window's height (see below).
    expect(lengthPx(clamped(declared('.model-picker', 'gap')).most)).toBe(16);
    expect(lengthPx(clamped(declared('.model-picker', 'padding-block-start')).most)).toBeGreaterThanOrEqual(8);
    // The chips keep their own, closer spacing: they are one row.
    expect(lengthPx(declared('.model-filters', 'gap'))).toBe(8);
  });

  it('wraps the filters as two groups, so a phone has the chips on one row and both selectors on the next', () => {
    expect(declared('.model-filters', 'flex-wrap')).toBe('wrap');
    expect(declared('.model-filter-group', 'display')).toBe('flex');
    expect(declared('.model-filter-group', 'flex-wrap')).toBeUndefined();
    expect(lengthPx(declared('.model-filter-group', 'gap'))).toBe(8);
    const picker = readFileSync(join(ROOT, 'web', 'src', 'views', 'ModelPicker.tsx'), 'utf8');
    const filters = picker.slice(picker.indexOf('className="model-filters"'), picker.indexOf('className="model-rows"'));
    const groups = filters.split('className="model-filter-group"').slice(1);
    expect(groups).toHaveLength(2);
    expect(groups[0]).toContain('<ToggleButton');
    expect(groups[0]).not.toContain('<Selector');
    expect(groups[1].match(/<Selector\b/g)).toHaveLength(2);
  });
});

describe("the model picker's height", () => {
  it('gives up some of its spacing in a short window, where every pixel is a part of a row', () => {
    for (const property of ['gap', 'padding-block-start']) {
      const { least, fluid, most } = clamped(declared('.model-picker', property));
      // It follows the window's height between a least and the full spacing, which a window of 600px already has.
      expect(fluid, property).toMatch(/^[\d.]+dvh$/);
      expect((Number.parseFloat(fluid) / 100) * 600, property).toBeGreaterThanOrEqual(lengthPx(most));
      expect(lengthPx(least), property).toBeLessThan(lengthPx(most));
      expect(lengthPx(least), property).toBeGreaterThanOrEqual(4);
    }
  });

  it('lets the list give way in a short window, so the title, the search box and the filters stay in it', () => {
    // The dialog is capped by the window; the picker fills what the dialog has and only the list shrinks.
    expect(declared('.model-picker', 'flex')).toBe('1 1 auto');
    expect(declared('.model-picker', 'min-height')).toBe('0');
    const [grow, shrink, basis] = (declared('.model-rows', 'flex') ?? '').split(/\s+(?![^(]*\))/);
    expect([grow, shrink]).toEqual(['0', '1']);
    // Eleven rows when there is room: a filter that leaves three must not shrink the dialog under the pointer.
    expect(lengthPx(basis)).toBe(352);
    // No least height: Astryx's dialog clips what does not fit and cannot be scrolled by hand, so a list that
    // refused to shrink would push the title out for good.
    expect(declared('.model-rows', 'min-height')).toBe('0');
    expect(declared('.model-rows', 'height')).toBeUndefined();
    expect(declared('.model-rows', 'overflow-y')).toBe('auto');
  });
});

describe('the image viewer and the attached images', () => {
  const raw = readFileSync(join(ROOT, 'web', 'src', 'app.css'), 'utf8');
  const start = raw.indexOf('/* -- The image viewer');
  const block = stripComments(raw.slice(start, raw.indexOf('/* == Sign in == */')));
  /** Every declaration block in the viewer's part of the stylesheet whose selector list names `selector`. */
  const rule = (selector: string) =>
    [...block.matchAll(/([^{}]+)\{([^}]*)\}/g)]
      .filter((m) => m[1].split(',').some((s) => s.trim() === selector))
      .map((m) => m[2])
      .join('');
  const selectorsWith = (css: string, declaration: RegExp) =>
    [...css.matchAll(/([^{}]+)\{([^}]*)\}/g)]
      .filter((m) => declaration.test(m[2]))
      .flatMap((m) => m[1].split(',').map((s) => s.trim()))
      .sort();

  it('has a commented block of its own inside the Composer section, after the thumbnails it restyles', () => {
    expect(start).toBeGreaterThan(raw.indexOf('/* == Composer == */'));
    expect(start).toBeLessThan(raw.indexOf('/* == Sign in == */'));
    expect(rule('.attachment-open')).not.toBe('');
    expect(rule('.viewer-stage')).not.toBe('');
  });

  it('lines the file name, both toolbars and the image up on one left edge', () => {
    // Astryx's Toolbar is a padded section that bleeds past its container; its header insets the title a step.
    const bars = [...block.matchAll(/([^{}]+)\{([^}]*)\}/g)].find((m) =>
      m[1].includes('.viewer-tools > .astryx-section'),
    );
    expect(bars?.[1]).toContain('.viewer-choices > .astryx-section');
    expect(bars?.[2]).toMatch(/padding:\s*0\s*;/);
    expect(rule('.viewer-tools')).toMatch(/margin:\s*0\s*;/);
    expect(rule('.viewer-choices')).toMatch(/margin:\s*0\s*;/);
    expect(rule('.viewer-title')).toMatch(/margin-inline-start:\s*calc\(var\(--spacing-4\) \* -1\)/);
  });

  it('caps a sent image by lengths, so its button is never wider than the picture', () => {
    const sent = [...block.matchAll(/([^{}]+)\{([^}]*)\}/g)]
      .filter((m) => m[1].trim() === '.sent-image img')
      .map((m) => m[2])
      .join('');
    expect(sent).toMatch(/max-inline-size:\s*calc\(var\(--spacing-8\) \* \d+\)/);
    expect(sent).toMatch(/max-block-size:\s*calc\(var\(--spacing-8\) \* \d+\)/);
    expect(sent).not.toContain('%');
  });

  it("stops the browser's own touch gestures on the canvas and what is dragged over it, and nowhere else", () => {
    // The 3D viewer's canvas too: a drag there turns the part (web/src/viewer/orbit.ts); and the side column's
    // handle, which a drag moves.
    expect(selectorsWith(CSS, /touch-action:\s*none/)).toEqual([
      '.side-handle',
      '.view3d-canvas',
      '.viewer-box',
      '.viewer-canvas',
      '.viewer-grip',
      '.viewer-handle',
    ]);
    // The page, the dialog and the stage around the canvas keep the browser's scrolling and zooming.
    for (const selector of ['.viewer', '.viewer-stage', '.attachments', '.sent-images']) {
      expect(rule(selector), selector).not.toContain('touch-action');
    }
  });

  it('keeps the stage from collapsing, clips a zoomed image to it, and lets it take the room the dialog has', () => {
    const stage = rule('.viewer-stage');
    expect(stage).toMatch(/overflow:\s*hidden/);
    expect(stage).toMatch(/position:\s*relative/);
    expect(stage).toMatch(/flex:\s*1 1 100dvh/);
    expect(stage).toMatch(/min-block-size:\s*calc\(var\(--spacing-8\) \* \d+\)/);
    expect(rule('.viewer')).toMatch(/min-block-size:\s*0/);
    // The canvas is placed by the script, from the stage's own corner.
    expect(rule('.viewer-canvas')).toMatch(/position:\s*absolute/);
    expect(rule('.viewer-canvas')).toMatch(/transform-origin:\s*0 0/);
  });

  it('lets the option row and the foot wrap in a narrow window, so every control stays reachable', () => {
    expect(rule('.viewer-options')).toMatch(/flex-wrap:\s*wrap/);
    expect(rule('.viewer-foot')).toMatch(/flex-wrap:\s*wrap/);
    expect(rule('.viewer-actions')).toMatch(/margin-inline-start:\s*auto/);
    // The row of options keeps its height when a tool has none, so choosing a tool does not move the image.
    expect(rule('.viewer-options')).toMatch(/min-block-size:\s*var\(--size-element-md\)/);
  });

  it('rings each of its own controls on keyboard focus, with the theme ring', () => {
    const ring = 'outline: var(--focus-outline-width) var(--focus-outline-style) var(--focus-outline-color)';
    for (const selector of ['.attachment-open', '.sent-image', '.viewer-canvas', '.viewer-box', '.viewer-grip']) {
      expect(rule(`${selector}:focus-visible`), selector).toContain(ring);
    }
    // The canvas fills the stage's clip when zoomed, so its ring is drawn inside it.
    expect(rule('.viewer-canvas:focus-visible')).toMatch(
      /outline-offset:\s*calc\(var\(--focus-outline-width\) \* -1\)/,
    );
    // The remove button is a pixel control: its ring is inside its corners, on its fill, in place of the outline.
    expect(rule('.attachment-remove:focus-visible')).toMatch(/outline:\s*none/);
    expect(rule('.attachment-remove:focus-visible::before')).toMatch(
      /box-shadow:\s*inset 0 0 0 var\(--focus-outline-width\) var\(--color-accent\)/,
    );
  });

  it('makes the remove button a 24px target, larger for a finger, at the corner of its thumbnail', () => {
    const remove = rule('.attachment-remove');
    expect(remove).toMatch(/position:\s*absolute/);
    expect(remove).toMatch(/inline-size:\s*var\(--spacing-6\)/);
    expect(remove).toMatch(/block-size:\s*var\(--spacing-6\)/);
    const core = readFileSync(join(ROOT, 'node_modules/@astryxdesign/core/dist/astryx.css'), 'utf8');
    expect(core).toMatch(/--spacing-6:\s*1\.5rem/);
    expect(rule('.attachment')).toMatch(/position:\s*relative/);
    const coarse = block.match(/@media \(pointer: coarse\)\s*\{([\s\S]*?)\n\}/)?.[1] ?? '';
    expect(coarse).toMatch(/\.attachment-remove::after\s*\{[^}]*inset:\s*calc\(var\(--spacing-2\) \* -1\)/);
    // The press area reaches past the button, so the button itself is not clipped (a clip would cut the area too):
    // its fill under the mark takes the pixel corners.
    expect(remove).not.toMatch(/clip-path/);
    expect(rule('.attachment-remove::before')).toMatch(/clip-path:\s*var\(--quail-pix-m\)/);
  });

  it('reads the remove mark at 4.5:1 on its own fill in both themes, over any picture', () => {
    expect(rule('.attachment-remove::before')).toMatch(/background-color:\s*var\(--color-background-surface\)/);
    expect(rule('.attachment-remove')).toMatch(/color:\s*var\(--color-text-primary\)/);
    for (const theme of THEMES) {
      expect(
        contrast(token('color-text-primary')[theme], token('color-background-surface')[theme]),
        theme,
      ).toBeGreaterThanOrEqual(4.5);
    }
  });

  it('turns every transition of its own off when the device asks for less motion', () => {
    const media = /@media \(prefers-reduced-motion: reduce\)\s*\{([\s\S]*?)\n\}/;
    const reduced = block.match(media)?.[1] ?? '';
    const moving = selectorsWith(block.replace(media, ''), /(?:^|[\s;])transition:\s*(?!\s|none)/);
    expect(moving.length).toBeGreaterThan(0);
    const stilled = selectorsWith(reduced, /transition:\s*none/);
    for (const selector of moving) expect(stilled, selector).toContain(selector);
    expect(block).not.toMatch(/animation:/);
  });

  it('shows by the pointer what a press on the image will do', () => {
    expect(rule('.viewer-stage[data-cursor="grab"]')).toMatch(/cursor:\s*grab/);
    expect(rule('.viewer-stage[data-cursor="crosshair"]')).toMatch(/cursor:\s*crosshair/);
    expect(rule('.viewer-stage[data-cursor="text"]')).toMatch(/cursor:\s*text/);
  });

  it('shows the pixels of a zoomed image as squares, so the edge of a black-out reads sharp', () => {
    expect(rule('.viewer-canvas[data-magnified]')).toMatch(/image-rendering:\s*pixelated/);
    expect(rule('.viewer-canvas')).not.toContain('image-rendering');
  });

  it('gives a finger 40px each way on the tools, their options and the zoom', () => {
    const coarse = block.match(/@media \(pointer: coarse\)\s*\{([\s\S]*?)\n\}/)?.[1] ?? '';
    const sized = selectorsWith(coarse, /min-block-size:\s*var\(--spacing-10\)/);
    expect(sized).toEqual(['.viewer-choices button', '.viewer-tools button', '.viewer-zoom button']);
    expect(selectorsWith(coarse, /min-inline-size:\s*var\(--spacing-10\)/)).toEqual(sized);
    const core = readFileSync(join(ROOT, 'node_modules/@astryxdesign/core/dist/astryx.css'), 'utf8');
    expect(core).toMatch(/--spacing-10:\s*2\.5rem/);
  });

  it('keeps the answers to the question before marks are dropped together, under it in a narrow window', () => {
    expect(rule('.viewer-ask')).toMatch(/flex-wrap:\s*wrap/);
    expect(rule('.viewer-ask > .viewer-actions')).toMatch(/flex-wrap:\s*nowrap/);
    expect(rule('.viewer-question')).toMatch(/white-space:\s*nowrap/);
  });

  it('marks an edited thumbnail in its corner, on the surface colour, without taking its presses', () => {
    const mark = rule('.attachment-edited');
    expect(mark).toMatch(/position:\s*absolute/);
    expect(mark).toMatch(/background-color:\s*var\(--color-background-surface\)/);
    expect(mark).toMatch(/color:\s*var\(--color-text-primary\)/);
    expect(mark).toMatch(/pointer-events:\s*none/);
  });

  it('dims what a crop will remove, and outlines the area with handles a finger can take', () => {
    expect(rule('.viewer-box[data-kind="crop"]')).toMatch(/box-shadow:\s*0 0 0 calc\([^;]+\) var\(--color-overlay\)/);
    const handle = rule('.viewer-handle');
    expect(handle).toMatch(/inline-size:\s*var\(--spacing-3\)/);
    const coarse = block.match(/@media \(pointer: coarse\)\s*\{([\s\S]*?)\n\}/)?.[1] ?? '';
    expect(coarse).toMatch(/\.viewer-handle::after\s*\{[^}]*inset:\s*calc\(var\(--spacing-[34]\) \* -1\)/);
    for (const at of ['nw', 'n', 'ne', 'e', 'se', 's', 'sw', 'w']) {
      expect(block, at).toContain(`.viewer-handle[data-handle="${at}"]`);
    }
  });
});

describe('the 3D viewer pane beside the image viewer', () => {
  const classesIn = (...files: string[]) =>
    new Set(
      files.flatMap((file) =>
        [...readFileSync(join(ROOT, 'web', 'src', file), 'utf8').matchAll(/className[=:]\s*["'{`]?([\w\s-]+)["'`}]/g)]
          .flatMap((m) => m[1].split(/\s+/))
          .filter(Boolean),
      ),
    );
  const pane = classesIn('views/Viewer.tsx', 'views/FlagBar.tsx', 'viewer-page.tsx');
  const image = classesIn('views/ImageViewer.tsx');

  it('shares no class name with the image viewer, so neither restyles the other', () => {
    expect(pane.size).toBeGreaterThan(5);
    expect([...pane].filter((name) => image.has(name))).toEqual([]);
  });

  it('styles every class the pane draws with', () => {
    for (const name of pane) expect(CSS, name).toMatch(new RegExp(`\\.${name}(?![\\w-])`));
  });
});

describe('the side column beside the transcript', () => {
  it('holds its panes as round cards that stand off the transcript and the window edges', () => {
    for (const pane of ['.conversation-side > .view3d', '.conversation-side > .terminal-pane']) {
      expect(declared(pane, 'border'), pane).toBe('1px solid var(--color-border)');
      expect(declared(pane, 'border-radius'), pane).toBe('var(--radius-container)');
      expect(declared(pane, 'overflow'), pane).toBe('hidden');
      // The emulator's own background, the code colour, so there is no second tone at the rounding.
      expect(declared(pane, 'background-color'), pane).toBe('var(--color-background-muted)');
    }
    expect(declared('.conversation-side', 'padding')).toBe('var(--spacing-3) var(--spacing-3) var(--spacing-3) 0');
    // The handle is the gap between the transcript's egg and the column.
    expect(declared('.side-handle', 'inline-size')).toBe('var(--spacing-4)');
    expect(declared('.side-handle', 'cursor')).toBe('col-resize');
    expect(declared('.terminal-pane', 'border-inline-start')).toBeUndefined();
  });

  it('selects nothing while dragging, and never animates the width', () => {
    expect(declared('.conversation-row.resizing', 'user-select')).toBe('none');
    for (const selector of ['.conversation-side', '.conversation-row', '.side-handle']) {
      expect(declared(selector, 'transition'), selector).toBeUndefined();
    }
  });

  it('stacks the column under the transcript in a row too narrow for both', () => {
    expect(declared('.conversation-row.stacked', 'flex-direction')).toBe('column');
    expect(CSS).not.toContain('with-terminal');
  });
});
