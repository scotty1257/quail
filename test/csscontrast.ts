/**
 * Where a stylesheet's words and focus rings read under WCAG's contrast, over every selector in it, so a new rule is
 * held to it without a test of its own. test/web-style-rules.test.ts holds quail's own look to it, and
 * test/web-palettes.test.ts every other theme.
 */

import { args, contrast, decls, paint, type Rule, rulesOf, THEMES, type Theme, token, tokenValue } from './css';

/** WCAG 1.4.3: words at 4.5:1. */
export const TEXT = 4.5;
/** WCAG 1.4.11: a control's parts, a focus ring and a mark at 3:1. WCAG exempts disabled text; quail holds it to 3:1. */
export const MARK = 3;

/**
 * The grounds text sits on when no rule around it paints one: the page, a card or popover (the surface), the muted
 * fill of chips and controls, and the code colour of code and panes of output. Text that only ever sits on one of them
 * still has to read on all, since a rule can't tell which.
 */
export const PAGE_GROUNDS = [
  'var(--color-background-body)',
  'var(--color-background-surface)',
  'var(--color-background-card)',
  'var(--color-background-popover)',
  'var(--color-background-muted)',
  'var(--quail-code-fill)',
];

/** Values that take a colour from elsewhere, which is checked where it is set. */
const INHERITS = /^(inherit|currentColor|unset|initial)$/i;

/** A rule's own custom properties, by name without the dashes. */
export const ownVars = (rule: Rule) =>
  Object.fromEntries(
    decls(rule.body)
      .filter(([p]) => p.startsWith('--'))
      .map(([p, v]) => [p.slice(2), v]),
  );

/** The last value a rule's body gives `property`. */
export const last = (rule: Rule, ...properties: string[]) =>
  decls(rule.body)
    .filter(([p]) => properties.includes(p))
    .at(-1)?.[1];

/**
 * The selectors that could paint the ground under `selector`: itself without its trailing pseudo-classes, then each
 * ancestor compound, nearest first. `.a [x]:hover .b` → `.a [x]:hover`, `.a [x]`, `.a`.
 */
function groundCandidates(selector: string): string[] {
  const out: string[] = [];
  const compounds = selector.split(/\s*(?<![[(][^\])]*)[\s>+~]\s*(?![^[(]*[\])])/).filter(Boolean);
  for (let n = compounds.length; n > 0; n--) {
    const prefix = compounds.slice(0, n).join(' ');
    if (n < compounds.length) out.push(prefix);
    const bare = prefix.replace(/(::?[\w-]+(\([^)]*\))?)+$/, '');
    if (bare !== prefix && bare !== '') out.push(bare);
  }
  return [...new Set(out)];
}

/** What one rule paints behind its text: a colour, a layer over it (a one-colour gradient), or a fill no one can read. */
type Fill = { colour?: string; layer?: string } | { problem: string };

/**
 * A rule's background, read in declaration order so a shorthand resets what came before it. Undefined where the rule
 * paints nothing of its own (no fill, none, transparent, or inherit, which is its parent's). A gradient of one colour
 * (`linear-gradient(x, x)`, quail's way to lay a tint over a fill) is a layer; any other image is a problem, since the
 * colour under the text can't be read from it.
 */
function fillOf(rule: Rule, selector: string): Fill | undefined {
  let colour: string | undefined;
  let image: string | undefined;
  for (const [p, v] of decls(rule.body)) {
    if (p === 'background') {
      colour = undefined;
      image = undefined;
      if (/gradient\(|url\(/.test(v)) image = v;
      else colour = v;
    } else if (p === 'background-color') colour = v;
    else if (p === 'background-image') image = v;
  }
  if (colour && /^(none|transparent)$/.test(colour)) colour = undefined;
  if (colour && INHERITS.test(colour)) colour = undefined;
  if (image === 'none') image = undefined;
  let layer: string | undefined;
  if (image) {
    const stops = /^linear-gradient\(/.test(image) ? args(image) : [];
    if (stops.length < 2 || stops.some((stop) => stop !== stops[0])) {
      return { problem: `\`${selector}\` sits on ${image}, whose colour under the text can't be read` };
    }
    layer = stops[0];
  }
  return colour || layer ? { colour, layer } : undefined;
}

/** A rule's own fill when it is one plain colour: the fill a pseudo-element draws a ring with. */
const solidBackground = (rule: Rule) => {
  const fill = fillOf(rule, '');
  return fill && !('problem' in fill) && !fill.layer ? fill.colour : undefined;
};

/** A ground as the colours laid on it, bottom first, or why it can't be read. */
type Ground = { stack: string[] } | { problem: string };

/**
 * The grounds under a rule's text, each a stack of colours bottom first: its own fill, then the fills of the nearest
 * rules that name an ancestor (or the element itself without its state) in the same at-rules, down to the first that
 * paints a colour; with no colour, the page grounds under whatever layers were found. A fill it can't read is reported,
 * never passed over for the page.
 */
function groundsOf(rule: Rule, rules: Rule[], selector: string, ownFill = true): Ground[] {
  let above: string[] = [];
  const sources: (Fill | undefined)[] = ownFill ? [fillOf(rule, selector)] : [];
  const fills = function* () {
    yield* sources;
    for (const candidate of groundCandidates(selector)) {
      yield rules
        .filter((r) => r.selectors.includes(candidate) && r.at.every((a) => rule.at.includes(a)))
        .map((r) => fillOf(r, candidate))
        .filter((f) => f !== undefined)
        .at(-1);
    }
  };
  for (const fill of fills()) {
    if (!fill) continue;
    if ('problem' in fill) return [{ problem: fill.problem }];
    const own = fill.layer ? [fill.layer] : [];
    if (fill.colour) return [{ stack: [fill.colour, ...own, ...above] }];
    above = [...own, ...above];
  }
  return PAGE_GROUNDS.map((g) => ({ stack: [g, ...above] }));
}

/** A ground's stack painted to one colour in a theme: each colour laid over the one under it, the first over the page. */
function paintGround(stack: string[], theme: Theme, vars: Record<string, string> = {}): string {
  return stack.reduce((under, colour) => paint(colour, theme, under, vars), token('color-background-body')[theme]);
}

/**
 * Every value `css` gives each custom property it sets, so a colour that reads one is checked whichever it takes:
 * `.session-mode` colours its tag by `--quail-mode`, which each mode sets.
 */
function customValues(rules: Rule[]): Map<string, string[]> {
  const out = new Map<string, string[]>();
  for (const rule of rules) {
    for (const [name, value] of Object.entries(ownVars(rule))) out.set(name, [...(out.get(name) ?? []), value]);
  }
  return out;
}

/**
 * Each set of custom properties a colour could be painted with: the rule's own, else every value the sheet gives one
 * of quail's own. A theme token a rule overrides for its own scope (a destructive button's press) keeps the theme's
 * value elsewhere.
 */
function variants(values: string[], own: Record<string, string>, all: Map<string, string[]>): Record<string, string>[] {
  const names = [...new Set(values.flatMap((v) => [...v.matchAll(/var\(--([\w-]+)/g)].map((m) => m[1])))];
  let out: Record<string, string>[] = [{ ...own }];
  for (const name of names.filter((n) => !(n in own) && all.has(n) && tokenValue(n) === undefined)) {
    const choices = [...new Set(all.get(name))];
    out = out.flatMap((vars) => choices.map((choice) => ({ ...vars, [name]: choice })));
  }
  return out;
}

/** `currentColor` inside a mix stands for the colour the element inherits: these rules' text sits in the selector given. */
const CURRENT_COLOUR_FROM: Record<string, string> = {
  // A shimmer's letters are spans in .shimmer, which sets the muted colour they fade back to.
  '.shim-1': '.shimmer',
  '.shim-2': '.shimmer',
};

/**
 * Words a rule makes see-through because another element draws them, by the selector of the one that does: its own
 * colours are read in their place. The message box holding code is drawn by its copy behind it (ComposerMirror).
 */
export const DRAWN_BY: Record<string, string> = {
  '.composer-text[data-code]': '.composer-mirror',
};

/**
 * The colours a rule's text is painted in when it clips its background to the text (`background-clip: text` over
 * transparent ink, the home greeting's shimmer): each stop of its gradient, read on the ground under the element.
 * Undefined when the rule paints its text with `color` as usual.
 */
function clippedInks(rule: Rule): string[] | undefined {
  if (last(rule, 'background-clip', '-webkit-background-clip') !== 'text') return undefined;
  const image = last(rule, 'background-image', 'background') ?? '';
  const stops = /^linear-gradient\(/.test(image) ? args(image) : [];
  return stops.filter((stop, i) => !(i === 0 && /^(to |-?[\d.]+(deg|turn|rad)$)/.test(stop)));
}

/**
 * Where text in `css` reads under the line: each rule that sets `color`, painted on its ground in both themes, at
 * 4.5:1 (3:1 for a disabled colour). A colour the reader can't paint is reported too, so a new kind of value fails
 * rather than passes unread.
 */
export function unreadableText(css: string): string[] {
  const rules = rulesOf(css);
  const all = customValues(rules);
  const out: string[] = [];
  for (const rule of rules) {
    let colour = last(rule, 'color');
    if (!colour || INHERITS.test(colour)) continue;
    for (const selector of rule.selectors) {
      if (colour === 'transparent' && DRAWN_BY[selector]) continue;
      const from = CURRENT_COLOUR_FROM[selector];
      const inherited =
        from &&
        rules
          .filter((r) => r.selectors.includes(from))
          .map((r) => last(r, 'color'))
          .at(-1);
      if (/currentColor/i.test(colour)) {
        if (!inherited) {
          out.push(`${selector}: cannot tell what currentColor is in ${colour}`);
          continue;
        }
        colour = colour.replace(/currentColor/gi, inherited);
      }
      const least = /disabled/.test(colour) ? MARK : TEXT;
      const clipped = clippedInks(rule);
      // Clipped to the text, the rule's own background is its ink, so the ground starts under the element.
      for (const ground of groundsOf(rule, rules, selector, !clipped)) {
        if ('problem' in ground) {
          out.push(ground.problem);
          continue;
        }
        const named = ground.stack.join(' under ');
        for (const ink of clipped ?? [colour]) {
          for (const vars of variants([ink, ...ground.stack], ownVars(rule), all)) {
            for (const theme of THEMES) {
              try {
                const under = paintGround(ground.stack, theme, vars);
                const ratio = contrast(paint(ink, theme, under, vars), under);
                if (ratio < least) out.push(`${theme}: ${selector} ${ink} on ${named} is ${ratio.toFixed(2)}:1`);
              } catch (e) {
                out.push(`${selector}: ${(e as Error).message}`);
              }
            }
          }
        }
      }
    }
  }
  return [...new Set(out)];
}

/** The colour a ring is drawn in: a box-shadow's, an outline's, or a pseudo-element's fill. */
function ringColour(rule: Rule): string | undefined {
  const shadow = last(rule, 'box-shadow')?.match(/^inset 0 0 0 \S+ (.+)$/)?.[1];
  const outline = last(rule, 'outline-color') ?? last(rule, 'outline')?.split(' ').slice(2).join(' ');
  return shadow ?? (outline && outline !== 'none' ? outline : undefined) ?? solidBackground(rule);
}

/**
 * Where a keyboard focus is lost or faint in `css`: a `:focus-visible` rule that takes the outline away with no ring
 * of its own (a box-shadow, or a pseudo-element of the focused element that draws one), or a ring under 3:1 on the
 * ground under it.
 */
export function faintFocus(css: string): string[] {
  const rules = rulesOf(css);
  const out: string[] = [];
  const focus = rules.filter((r) => r.selectors.some((s) => s.includes(':focus-visible')));
  for (const rule of focus) {
    for (const selector of rule.selectors.filter((s) => s.includes(':focus-visible'))) {
      const own = ringColour(rule);
      const pseudo = rules
        .filter((r) => r.selectors.some((s) => s === `${selector}::before` || s === `${selector}::after`))
        .map(ringColour)
        .find(Boolean);
      const ring = own === 'none' ? pseudo : (own ?? pseudo);
      if (last(rule, 'outline') === 'none' && !ring) out.push(`${selector}: takes the outline away and draws no ring`);
      if (!ring || ring === 'none') continue;
      const colour = ring.includes('--focus-outline-color') ? 'var(--color-accent)' : ring;
      // A ring drawn as a pseudo-element's fill stands on what is under that pseudo-element, not on itself.
      const ringIsFill = own !== undefined && own === solidBackground(rule);
      for (const ground of groundsOf(rule, rules, selector.replace(/::(?:before|after)$/, ''), !ringIsFill)) {
        if ('problem' in ground) {
          out.push(ground.problem);
          continue;
        }
        const named = ground.stack.join(' under ');
        for (const theme of THEMES) {
          try {
            const under = paintGround(ground.stack, theme);
            const ratio = contrast(paint(colour, theme, under), under);
            if (ratio < MARK) out.push(`${theme}: ${selector} ring ${colour} on ${named} is ${ratio.toFixed(2)}:1`);
          } catch (e) {
            out.push(`${selector}: ${(e as Error).message}`);
          }
        }
      }
    }
  }
  return [...new Set(out)];
}
