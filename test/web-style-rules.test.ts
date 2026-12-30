import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  ASTRYX,
  args,
  CSS,
  compoundsOf,
  contrast,
  declared,
  declaredAtTop,
  decls,
  filesUnder,
  lengthPx,
  paint,
  REDUCE_MOTION,
  ROOT,
  type Rule,
  resolveVars,
  rulesOf,
  simplesOf,
  THEMES,
  type Theme,
  themeValue,
  token,
  tokenValue,
  unstoppedMotion,
} from './css';

/*
 * Rules the web page's stylesheets keep over every selector, so a new rule is held to them without a test of its own:
 * text and controls read in both themes, nothing moves under Reduce Motion, colours come from the theme's tokens, and
 * a control is a size a finger can press. Each rule is a function of a stylesheet, tried first on a small sheet that
 * breaks it, so the test shows it can fail.
 */

/** WCAG 1.4.3: words at 4.5:1. */
const TEXT = 4.5;
/** WCAG 1.4.11: a control's parts, a focus ring and a mark at 3:1. WCAG exempts disabled text; quail holds it to 3:1. */
const MARK = 3;

/**
 * The grounds text sits on when no rule around it paints one: the page, a card or popover (the surface), the muted
 * fill of chips and controls, and the code colour of code and panes of output. Text that only ever sits on one of them
 * still has to read on all, since a rule can't tell which.
 */
const PAGE_GROUNDS = [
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
const ownVars = (rule: Rule) =>
  Object.fromEntries(
    decls(rule.body)
      .filter(([p]) => p.startsWith('--'))
      .map(([p, v]) => [p.slice(2), v]),
  );

/** The last value a rule's body gives `property`. */
const last = (rule: Rule, ...properties: string[]) =>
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
const DRAWN_BY: Record<string, string> = {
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
function unreadableText(css: string): string[] {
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
function faintFocus(css: string): string[] {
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

describe('contrast', () => {
  /** The palette's backgrounds: the page, cards and popovers, the muted fill, Astryx's grey fill and code's. */
  const BACKGROUNDS = [
    'color-background-body',
    'color-background-surface',
    'color-background-card',
    'color-background-popover',
    'color-background-muted',
    'color-background-gray',
    'quail-code-fill',
  ];
  /** The palette's foreground tokens: text and icons, and a mode's tag. */
  const FOREGROUNDS = [...ASTRYX.matchAll(/--((?:color-(?:text|icon)|quail-mode)-[\w-]+):\s*([^;]+);/g)]
    .filter(([, , value]) => !/^\d/.test(value.trim()))
    .map(([, name]) => name);

  it('reads every text, icon and mode token on every background, in both themes', () => {
    expect(FOREGROUNDS.length).toBeGreaterThanOrEqual(18);
    for (const name of FOREGROUNDS) {
      const least = name.endsWith('-disabled') ? MARK : TEXT;
      for (const theme of THEMES) {
        for (const background of BACKGROUNDS) {
          const ground = token(background)[theme];
          const ratio = contrast(paint(`var(--${name})`, theme, ground), ground);
          expect(ratio, `${theme}: --${name} on --${background}`).toBeGreaterThanOrEqual(least);
        }
      }
    }
  });

  // A code block is filled with --quail-code-fill (.code-block in app.css), which Astryx's --color-syntax-background
  // names too, so its tokens are read on the code colour.
  it('reads every syntax colour on the code block’s code colour, in both themes', () => {
    const names = [...new Set([...ASTRYX.matchAll(/--(color-syntax-[a-z-]+):/g)].map((m) => m[1]))].filter(
      (n) => !/-(background|marker)$/.test(n),
    );
    expect(names.length).toBeGreaterThanOrEqual(13);
    for (const theme of THEMES) {
      for (const name of names) {
        const ratio = contrast(token(name)[theme], token('quail-code-fill')[theme]);
        expect(ratio, `${theme}: --${name}`).toBeGreaterThanOrEqual(TEXT);
      }
    }
  });

  it('finds text that does not read: on its own fill, on an ancestor’s, or on the page', () => {
    expect(unreadableText('.a { color: var(--color-text-primary) }')).toEqual([]);
    // Text with no fill of its own is read on every page ground, in both themes: the surface fails on all but one.
    expect(unreadableText('.a { color: var(--color-background-surface) }').length).toBeGreaterThanOrEqual(8);
    // An ancestor's fill is the ground: on-accent reads on the accent and not on the page.
    expect(
      unreadableText('.a { background-color: var(--color-accent) }\n.a .b { color: var(--color-on-accent) }'),
    ).toEqual([]);
    expect(unreadableText('.b { color: var(--color-on-accent) }').length).toBeGreaterThan(0);
    // A custom property is checked at every value a rule gives it.
    const modes =
      '.m { --c: var(--color-text-primary); color: var(--c) }\n.m.x { --c: var(--color-background-body) }\n.n { color: var(--c) }';
    expect(unreadableText(modes).some((line) => line.startsWith('light: .n'))).toBe(true);
    // A colour the reader can't paint is a failure, not a pass.
    expect(unreadableText('.a { color: hwb(0 0% 0%) }')).toEqual(['.a: paint cannot read hwb(0 0% 0%)']);
    // A ground it can't read is a failure too, never the page: a picture, a fading gradient, an unknown fill.
    expect(unreadableText('.a { background-image: url(x.png) }\n.a .b { color: var(--color-text-primary) }')).toEqual([
      "`.a` sits on url(x.png), whose colour under the text can't be read",
    ]);
    expect(
      unreadableText(
        '.a { background: linear-gradient(var(--color-accent), transparent) }\n.a .b { color: var(--color-text-primary) }',
      ),
    ).toHaveLength(1);
    expect(
      unreadableText('.a { background-color: hwb(0 0% 0%) }\n.a .b { color: var(--color-text-primary) }').length,
    ).toBeGreaterThan(0);
    // A one-colour gradient is a tint laid over the fill under it, and is read that way.
    const tint = 'linear-gradient(var(--color-accent), var(--color-accent))';
    expect(unreadableText(`.a { background-image: ${tint} }\n.a .b { color: var(--color-on-accent) }`)).toEqual([]);
    // The accent on its own tint fails on every page ground under the tint, in both themes.
    expect(unreadableText(`.a { background-image: ${tint} }\n.a .b { color: var(--color-accent) }`).length).toBe(
      PAGE_GROUNDS.length * 2,
    );
  });

  it("reads text clipped from its own gradient as each of the gradient's colours, on the ground under it", () => {
    const clip = (stops: string) =>
      `.a { background-image: linear-gradient(100deg, ${stops}); background-clip: text; color: transparent }`;
    expect(unreadableText(clip('var(--color-text-primary), var(--color-accent)'))).toEqual([]);
    // One faint stop is enough to fail, in both themes.
    expect(
      unreadableText(clip('var(--color-text-primary), var(--color-background-surface)')).some((l) =>
        l.includes('var(--color-background-surface) on'),
      ),
    ).toBe(true);
    // Without the clip, the same gradient is a ground no one can read.
    expect(
      unreadableText('.a { background-image: linear-gradient(red, blue) }\n.a .b { color: var(--color-text-primary) }'),
    ).toHaveLength(1);
  });

  it('reads every colour quail sets on text on what is under it, in both themes', () => {
    expect(unreadableText(CSS)).toEqual([]);
  });

  it('skips see-through words only where the element that draws them sets a colour of its own', () => {
    const rules = rulesOf(CSS);
    for (const by of Object.values(DRAWN_BY)) {
      expect(
        rules.some((r) => r.selectors.includes(by) && last(r, 'color')),
        by,
      ).toBe(true);
    }
  });

  it('finds a focus ring that is taken away, or that does not show', () => {
    expect(faintFocus('.a:focus-visible { outline: none }')).toEqual([
      '.a:focus-visible: takes the outline away and draws no ring',
    ]);
    expect(
      faintFocus(
        '.a:focus-visible { outline: none }\n.a:focus-visible::before { box-shadow: inset 0 0 0 2px var(--color-accent) }',
      ),
    ).toEqual([]);
    expect(
      faintFocus('.a:focus-visible { outline: none; box-shadow: inset 0 0 0 2px var(--color-border) }').length,
    ).toBeGreaterThanOrEqual(4);
  });

  it('keeps a ring on every focused control quail styles, 3:1 on the ground under it', () => {
    expect(faintFocus(CSS)).toEqual([]);
  });
});

describe('motion', () => {
  it('finds motion that Reduce Motion does not stop: before the override, or outside a plain reduce query', () => {
    const moving = '.a { transition: opacity 1s }';
    const stop = `${REDUCE_MOTION} { .a { transition: none } }`;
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
    expect(unstoppedMotion(`${REDUCE_MOTION} { .a { transition: opacity 1s } }`).unstopped).toEqual([
      'transition on .a, under Reduce Motion itself',
    ]);
  });

  it('stops every animation and transition under Reduce Motion', () => {
    const { moving, unstopped } = unstoppedMotion(CSS);
    expect(unstopped).toEqual([]);
    // The bird's hop, the bubble, the nest, the chevron, the thumbnails, and the controls' own moves.
    expect(moving).toBeGreaterThanOrEqual(10);
  });
});

/** CSS's named colours (CSS Color 4, all 148), any of which is a colour written out. */
const NAMED_COLOURS = [
  'aliceblue',
  'antiquewhite',
  'aqua',
  'aquamarine',
  'azure',
  'beige',
  'bisque',
  'black',
  'blanchedalmond',
  'blue',
  'blueviolet',
  'brown',
  'burlywood',
  'cadetblue',
  'chartreuse',
  'chocolate',
  'coral',
  'cornflowerblue',
  'cornsilk',
  'crimson',
  'cyan',
  'darkblue',
  'darkcyan',
  'darkgoldenrod',
  'darkgray',
  'darkgreen',
  'darkgrey',
  'darkkhaki',
  'darkmagenta',
  'darkolivegreen',
  'darkorange',
  'darkorchid',
  'darkred',
  'darksalmon',
  'darkseagreen',
  'darkslateblue',
  'darkslategray',
  'darkslategrey',
  'darkturquoise',
  'darkviolet',
  'deeppink',
  'deepskyblue',
  'dimgray',
  'dimgrey',
  'dodgerblue',
  'firebrick',
  'floralwhite',
  'forestgreen',
  'fuchsia',
  'gainsboro',
  'ghostwhite',
  'gold',
  'goldenrod',
  'gray',
  'green',
  'greenyellow',
  'grey',
  'honeydew',
  'hotpink',
  'indianred',
  'indigo',
  'ivory',
  'khaki',
  'lavender',
  'lavenderblush',
  'lawngreen',
  'lemonchiffon',
  'lightblue',
  'lightcoral',
  'lightcyan',
  'lightgoldenrodyellow',
  'lightgray',
  'lightgreen',
  'lightgrey',
  'lightpink',
  'lightsalmon',
  'lightseagreen',
  'lightskyblue',
  'lightslategray',
  'lightslategrey',
  'lightsteelblue',
  'lightyellow',
  'lime',
  'limegreen',
  'linen',
  'magenta',
  'maroon',
  'mediumaquamarine',
  'mediumblue',
  'mediumorchid',
  'mediumpurple',
  'mediumseagreen',
  'mediumslateblue',
  'mediumspringgreen',
  'mediumturquoise',
  'mediumvioletred',
  'midnightblue',
  'mintcream',
  'mistyrose',
  'moccasin',
  'navajowhite',
  'navy',
  'oldlace',
  'olive',
  'olivedrab',
  'orange',
  'orangered',
  'orchid',
  'palegoldenrod',
  'palegreen',
  'paleturquoise',
  'palevioletred',
  'papayawhip',
  'peachpuff',
  'peru',
  'pink',
  'plum',
  'powderblue',
  'purple',
  'rebeccapurple',
  'red',
  'rosybrown',
  'royalblue',
  'saddlebrown',
  'salmon',
  'sandybrown',
  'seagreen',
  'seashell',
  'sienna',
  'silver',
  'skyblue',
  'slateblue',
  'slategray',
  'slategrey',
  'snow',
  'springgreen',
  'steelblue',
  'tan',
  'teal',
  'thistle',
  'tomato',
  'turquoise',
  'violet',
  'wheat',
  'white',
  'whitesmoke',
  'yellow',
  'yellowgreen',
];

/** A colour written as a literal rather than read from a token: a hex, a colour function or a named colour. */
const LITERAL_COLOUR = new RegExp(
  `#[0-9a-f]{3,8}\\b|\\b(?:rgba?|hsla?|hwb|lab|lch|oklab|oklch|color)\\(|(?<![\\w-])(?:${NAMED_COLOURS.join('|')})(?![\\w-])`,
  'i',
);

/** Where `css` writes a colour of its own: each declaration that holds a literal colour. Custom property names aside. */
function literalColours(css: string): string[] {
  return rulesOf(css).flatMap((r) =>
    decls(r.body)
      .filter(([, value]) => LITERAL_COLOUR.test(value.replace(/var\(--[\w-]+/g, '')))
      .map(([p, v]) => `${r.selectors.join(', ')} { ${p}: ${v} }`),
  );
}

/** The custom properties web/src's scripts set on elements (`style={{ '--arrive-age': … }}`), which app.css reads. */
const SET_BY_SCRIPT = new Set(
  filesUnder(join(ROOT, 'web', 'src'), (n) => /\.tsx?$/.test(n)).flatMap((f) =>
    [...readFileSync(f, 'utf8').matchAll(/['"`]--([\w-]+)['"`]/g)].map((m) => m[1]),
  ),
);

/** Custom properties Astryx's layer runtime writes on a popup as it opens, which quail's entrance reads. */
const SET_BY_ASTRYX_RUNTIME = new Set(['_astryx-layer-enter-y']);

/** The tokens `css` reads that nothing declares: not the sheet, the theme, Astryx or a script. */
function undeclaredTokens(css: string): string[] {
  const local = new Set(rulesOf(css).flatMap((r) => Object.keys(ownVars(r))));
  const read = new Set([...css.matchAll(/var\(--([\w-]+)/g)].map((m) => m[1]));
  return [...read].filter(
    (n) => !local.has(n) && !SET_BY_SCRIPT.has(n) && !SET_BY_ASTRYX_RUNTIME.has(n) && tokenValue(n) === undefined,
  );
}

describe('colours come from the theme', () => {
  it('finds a colour written out, in a value or a mix, but not in a token’s name', () => {
    expect(
      literalColours('.a { color: #fff }\n.b { background: rgb(0 0 0) }\n.c { border-color: white }'),
    ).toHaveLength(3);
    expect(literalColours('.a { color: color-mix(in srgb, var(--color-red) 10%, transparent) }')).toEqual([]);
    expect(literalColours('.a { color: color-mix(in srgb, black 10%, transparent) }')).toHaveLength(1);
    expect(literalColours('.a { color: rebeccapurple }\n.b { fill: papayawhip }')).toHaveLength(2);
    // A keyword or property name that only contains a colour's name is not one.
    expect(literalColours('.a { animation-name: tan-in; text-wrap: balance }')).toEqual([]);
    expect(undeclaredTokens('.a { --x: 1px; padding: var(--x) var(--spacing-2) var(--no-such-token) }')).toEqual([
      'no-such-token',
    ]);
  });

  it("writes no colour in quail's own rules: every one is a theme token", () => {
    expect(literalColours(CSS)).toEqual([]);
  });

  /**
   * The lengths and durations `css` writes out, anywhere (keyframes too), and the percentages its rules' values
   * write outside a colour mix (a mix's share is a colour, not a size). A whole or a half (of the box, the window or
   * the container: centring, filling) is a share, not a size, and so are 0 and a 1px hairline.
   */
  const literalLengths = (css: string) => {
    const SHARES = ['0', '0%', '1px', '50%', '100%', '100dvh', '50cqi', '100cqi', '100cqb'];
    const unit =
      /(?<![\w-])\d*\.?\d+(?:px|rem|em|ex|ch|ms|s|[dsl]?v(?:h|w|min|max|i|b)|cq(?:w|h|i|b|min|max))(?![\w-])/g;
    const percent = /(?<![\w-])\d*\.?\d+%/g;
    const percents = rulesOf(css).flatMap((r) =>
      decls(r.body).flatMap(([, v]) => v.replace(/color-mix\(.*\)/g, '').match(percent) ?? []),
    );
    return [...(css.match(unit) ?? []), ...percents].filter((v) => !SHARES.includes(v));
  };

  it('finds a length written out in any unit', () => {
    expect(literalLengths('.a { inline-size: 3dvh; block-size: 2svh; gap: 1vmin; max-inline-size: 30cqw }')).toEqual([
      '3dvh',
      '2svh',
      '1vmin',
      '30cqw',
    ]);
    expect(
      literalLengths('.a { padding: 4px 1.5rem; inline-size: 40%; border: 1px solid; flex: 0; top: 50% }'),
    ).toEqual(['4px', '1.5rem', '40%']);
    expect(literalLengths('.a { color: color-mix(in srgb, var(--x) 30%, transparent) }')).toEqual([]);
    expect(literalLengths('@keyframes k { 40% { translate: 0 2px } }')).toEqual(['2px']);
  });

  it('writes no length of its own: 0 and a 1px hairline aside, sizes, spaces and durations are tokens', () => {
    expect(literalLengths(CSS)).toEqual([]);
  });

  it('reads only tokens something declares, so none falls back to a browser default', () => {
    expect(undeclaredTokens(CSS)).toEqual([]);
  });

  it('writes colours in astryx.css only as the theme block’s tokens and the paint before the theme loads', () => {
    // The root's background is written out because the theme's tokens only exist once Astryx has drawn; it is the
    // page token's own value.
    const outside = literalColours(ASTRYX).filter((d) => !d.startsWith('[data-astryx-theme]'));
    expect(outside).toEqual([`:root { background-color: ${themeValue('color-background-body')} }`]);
  });
});

/**
 * WCAG 2.5.8's least target, in CSS pixels. A mouse may take a smaller one where controls stand apart (WCAG's spacing
 * exception), which a stylesheet can't show, so the rule holds the finger: under a coarse pointer nothing is smaller.
 */
const FINGER = 24;

/** The last compound of a selector: `.a > .b:hover` → `.b:hover`. */
const lastCompound = (selector: string) => selector.split(/\s*[\s>+~]\s*(?![^[(]*[\])])/).at(-1) ?? selector;

/**
 * A compound that names something pressed or dragged: a button, a link, an option (its role in any quoting), a
 * control named for one, or one of Astryx's controls quail sizes by class.
 *
 * What it can't see: a control sized by an Astryx prop (`size="sm"` on a Button or IconButton) or by an inline style
 * in a component. Those sizes are in web/src, not in app.css, so a test of the component holds them.
 */
const CONTROL = new RegExp(
  [
    /^(?:button|a|summary|input|select)(?![\w-])/.source,
    /\[role=(["']?)(?:option|button|tab|switch|separator|menuitem|slider|checkbox|radio)\1\]/.source,
    /\.[\w-]+-(?:button|toggle|trigger|remove|handle|grip|chip|option|pick)(?![\w-])/.source,
    /\.astryx-(?:slider-thumb|dropdown-menu-item|side-nav-item|switch|checkbox-indicator)(?![\w-])/.source,
  ].join('|'),
);

/** Whether a rule sets the size Astryx's controls inside it take. */
const setsElementSize = (rule: Rule) => decls(rule.body).some(([p]) => p.startsWith('--size-element-'));

/** An axis's fixed size (`height`, `block-size`, or Astryx's `--size-element-*`) and its least (`min-height`, …). */
const BLOCK = { size: ['height', 'block-size'], least: ['min-height', 'min-block-size'] };
const INLINE = { size: ['width', 'inline-size'], least: ['min-width', 'min-inline-size'] };
type Axis = typeof BLOCK;
const COARSE = '@media (pointer: coarse)';

/** A value that sizes an element by its contents, its row or its container rather than a fixed length. */
const NOT_FIXED = /%|(?<![\w-])(?:auto|min-content|max-content|fit-content|none|stretch|fill-available)(?![\w-])/;

/**
 * A length declared in a rule, in CSS pixels, or undefined where it is not a fixed length: its var() names are
 * resolved first, so a token called `--size-auto-…` is read for its value, not its name.
 */
function fixedPx(value: string, vars: Record<string, string>): number | undefined {
  const resolved = resolveVars(value, vars);
  return NOT_FIXED.test(resolved) ? undefined : lengthPx(resolved);
}

/**
 * The fixed size a set of rules gives an element along an axis, in CSS pixels, plus twice how far a pseudo-element's
 * negative inset reaches past it (a press area larger than the drawing). Its size is the last fixed size declared, at
 * least its last minimum; undefined where neither is a fixed length, or the minimum is 0 (a reset, not a size). A
 * fixed size of 0 is 0: nothing to press.
 */
function pressSize(rules: Rule[], selector: string, axis: Axis): number | undefined {
  const own = rules.filter((r) => r.selectors.includes(selector));
  const lastOf = (match: (p: string) => boolean) =>
    own
      .flatMap((r) =>
        decls(r.body)
          .filter(([p]) => match(p))
          .map(([, v]) => ({ v, vars: ownVars(r) })),
      )
      .at(-1);
  const sized = lastOf((p) => axis.size.includes(p) || p.startsWith('--size-element-'));
  const least = lastOf((p) => axis.least.includes(p));
  const size = sized && fixedPx(sized.v, sized.vars);
  const minimum = least && fixedPx(least.v, least.vars);
  const px = size === undefined ? minimum || undefined : Math.max(size, minimum ?? 0);
  if (px === undefined) return undefined;
  const reach = rules
    .filter((r) => r.selectors.some((s) => s === `${selector}::after` || s === `${selector}::before`))
    .map((r) => last(r, 'inset'))
    .filter((v): v is string => v !== undefined)
    .map((v) => -lengthPx(v))
    .filter((v) => v > 0)
    .at(-1);
  return px + 2 * (reach ?? 0);
}

/**
 * The controls `css` makes too small for a finger: each control (or Astryx's controls inside a rule that sets their
 * `--size-element-*`) whose fixed size, under a coarse pointer, is less than FINGER along an axis it sets. Only
 * unconditional rules and those under COARSE size it: a size under another query (a wide window, a mouse) may not hold.
 */
function smallTargets(css: string): string[] {
  const all = rulesOf(css);
  const finger = all.filter((r) => r.at.every((a) => a === COARSE));
  const mouse = all.filter((r) => r.at.length === 0);
  const sizes = [...BLOCK.size, ...BLOCK.least, ...INLINE.size, ...INLINE.least];
  const out: string[] = [];
  const sized = new Set(
    all
      .filter((r) => !r.selectors.some((s) => /::(?:before|after)$/.test(s)))
      .filter((r) => setsElementSize(r) || decls(r.body).some(([p]) => sizes.includes(p)))
      .flatMap((r) => r.selectors)
      .filter((s) => CONTROL.test(lastCompound(s)) || all.some((r) => r.selectors.includes(s) && setsElementSize(r))),
  );
  for (const selector of sized) {
    for (const [name, axis] of [
      ['tall', BLOCK],
      ['wide', INLINE],
    ] as const) {
      const px = pressSize(finger, selector, axis);
      if (px !== undefined && px < FINGER) {
        out.push(`${selector} is ${px}px ${name} under a finger (${pressSize(mouse, selector, axis)}px for a mouse)`);
      }
    }
  }
  return out;
}

describe('touch targets', () => {
  it('finds a small control with no larger size under a finger, and counts a larger press area', () => {
    expect(smallTargets('.x-button { min-height: 20px }')).toEqual([
      '.x-button is 20px tall under a finger (20px for a mouse)',
    ]);
    expect(smallTargets(`.x-button { min-height: 20px }\n${COARSE} { .x-button { min-height: 40px } }`)).toEqual([]);
    const reach = `.x-remove { inline-size: 16px }\n${COARSE} { .x-remove::after { inset: calc(4px * -1) } }`;
    expect(smallTargets(reach)).toEqual([]);
    expect(smallTargets('.row { --size-element-sm: 20px }')).toEqual([
      '.row is 20px tall under a finger (20px for a mouse)',
      '.row is 20px wide under a finger (20px for a mouse)',
    ]);
    // Only the control itself: an icon inside it is not pressed on its own.
    expect(smallTargets('.x-button .icon { inline-size: 12px }')).toEqual([]);
    // A size the row or the contents set is not a fixed size, read after its var() names are resolved.
    expect(smallTargets('.x-button { min-width: 0; inline-size: 100% }')).toEqual([]);
    expect(smallTargets('.x-button { --auto-wide: 12px; inline-size: var(--auto-wide) }')).toEqual([
      '.x-button is 12px wide under a finger (12px for a mouse)',
    ]);
    // Nothing to press is a failure; a minimum of 0 is a reset, not a size.
    expect(smallTargets('.x-button { block-size: 0 }')).toEqual([
      '.x-button is 0px tall under a finger (0px for a mouse)',
    ]);
    expect(smallTargets('.x-button { min-block-size: 0 }')).toEqual([]);
    // A size under another query may not hold under a finger, so it neither passes nor fails a control.
    expect(
      smallTargets('.x-button { min-height: 20px }\n@media (min-width: 1px) { .x-button { min-height: 40px } }'),
    ).toEqual(['.x-button is 20px tall under a finger (20px for a mouse)']);
    expect(smallTargets('@media (hover: hover) { .x-button { min-height: 20px } }')).toEqual([]);
    // Options in any quoting, and Astryx's controls by class.
    for (const control of ['[role=option]', "[role='option']", '.astryx-switch', '.astryx-dropdown-menu-item']) {
      expect(smallTargets(`.list ${control} { min-height: 20px }`), control).toHaveLength(1);
    }
  });

  it(`gives every control quail sizes at least ${FINGER}px each way it sets under a finger`, () => {
    expect(smallTargets(CSS)).toEqual([
      // The splitter beside the side column: a 16px strip, the gap between the transcript and the column. The column
      // only stands beside the transcript in a wide window, and the keyboard and a double-click also size it.
      '.side-handle is 16px wide under a finger (16px for a mouse)',
    ]);
  });
});

/**
 * The class on the element each Collapsible in web/src is given as its trigger (`trigger={<span className="…">`):
 * the title quail composes inside Astryx's trigger label.
 */
const TRIGGER_TITLES = [
  ...new Set(
    filesUnder(join(ROOT, 'web', 'src'), (n) => n.endsWith('.tsx')).flatMap((f) =>
      [...readFileSync(f, 'utf8').matchAll(/trigger=\{\s*<\w+ className="([\w-]+)/g)].map((m) => m[1]),
    ),
  ),
];

/**
 * The trigger titles `css` does not make a block-level flex row. Astryx trims its trigger label's line to the cap
 * height (text-box-trim), which centres a line of text on the chevron, but an inline title (inline-flex, or no
 * display at all) is an atomic box on that trimmed line: it sits on the line's baseline and its words drop about
 * 3.5px below the chevron. A flex row is its own formatting context and is centred on the chevron as a whole.
 */
function inlineTriggerTitles(titles: string[], css: string): string[] {
  return titles.filter((name) => declared(`.${name}`, 'display', css) !== 'flex');
}

describe('ligatures', () => {
  /** The selectors that set the code face in `css` and are missing from the one rule that turns ligatures off. */
  function ligated(css: string): string[] {
    const rules = rulesOf(css);
    const off = new Set(
      rules.filter((r) => declaration(r, 'font-variant-ligatures') === 'none').flatMap((r) => r.selectors),
    );
    return rules
      .filter((r) => /--font-family-code/.test(declaration(r, 'font-family') ?? declaration(r, 'font') ?? ''))
      .flatMap((r) => r.selectors)
      .filter((s) => !off.has(s) && !/(^|[\s>])(code|pre|kbd|samp)$/.test(s));
  }
  const declaration = (r: Rule, property: string) => decls(r.body).find(([p]) => p === property)?.[1];

  it('finds a selector in the code face that no ligature rule names', () => {
    const face = 'font-family: var(--font-family-code)';
    expect(ligated(`.a { ${face} } .b { ${face} } .b { font-variant-ligatures: none }`)).toEqual(['.a']);
  });

  it('are off wherever code or a command is shown: != is not drawn as another glyph', () => {
    expect(ligated(`${CSS}\n${ASTRYX}`)).toEqual([]);
    expect(rulesOf(`${CSS}\n${ASTRYX}`).filter((r) => declaration(r, 'font-variant-ligatures'))).toHaveLength(1);
  });
});

describe('disclosure titles', () => {
  it('finds a trigger title that is inline, or has no display of its own', () => {
    expect(inlineTriggerTitles(['x-title'], '.x-title { display: inline-flex }')).toEqual(['x-title']);
    expect(inlineTriggerTitles(['x-title'], '.x-title { gap: 0 }')).toEqual(['x-title']);
    expect(inlineTriggerTitles(['x-title'], '.x-title { display: flex }')).toEqual([]);
  });

  it('draws every Collapsible trigger title as a flex row, so its words centre on the chevron', () => {
    expect(TRIGGER_TITLES).toEqual(expect.arrayContaining(['activity-title', 'thinking-title', 'tool-row']));
    expect(inlineTriggerTitles(TRIGGER_TITLES, CSS)).toEqual([]);
  });
});

/**
 * The selectors with a `:has()` before their last compound whose last compound names no element, class, id or
 * attribute (`.a:has(.b) > *`, `.a:has(.b) > :first-child`).
 */
function unkeyedAfterHas(css: string): string[] {
  /** The selector without its functional pseudo-classes' arguments, but for what `:is()` and `:where()` name. */
  const outer = (selector: string) => {
    let text = selector;
    for (let before = ''; before !== text; ) {
      before = text;
      text = text
        .replace(/:(?:is|where)\(([^()]*)\)/g, '$1')
        .replace(/:(has|not|nth-[\w-]+)\(([^()]*)\)/g, (_, name, inner) =>
          inner.includes(':has') ? ':has' : `:${name}`,
        );
    }
    return text;
  };
  return rulesOf(css)
    .flatMap((r) => r.selectors)
    .filter((selector) => {
      const compounds = outer(selector).split(/\s*[\s>+~]\s*/);
      const last = compounds.pop()?.replace(/::?[\w-]+/g, '') ?? '';
      return compounds.some((c) => c.includes(':has')) && !/[\w.#[]/.test(last);
    });
}

/** The boxes that hold the whole transcript, from the shell in. */
const AROUND_TRANSCRIPT =
  /^(?::root|html|body|#root|\.astryx-app-shell|\.astryx-layout-content|\[role="main"\]|\.chat-area|\.conversation|\.conversation-row|\.astryx-chat-layout|\.chat-messages|\.transcript)(?![\w-])/;

/** The selectors that ask `:has()` of a box around the transcript to style something else in it. */
function reachesPastHas(css: string): string[] {
  // What the box follows, inside :is(… ~ *), is asked of its sibling.
  const asks = (compound: string) =>
    AROUND_TRANSCRIPT.test(compound) && simplesOf(compound).some((s) => /^:(?:has|not\(:has)\(/.test(s));
  return rulesOf(css)
    .flatMap((r) => r.selectors)
    .filter((selector) =>
      compoundsOf(selector)
        .slice(0, -1)
        .some(({ compound }) => asks(compound)),
    );
}

describe('the phone drawer', () => {
  it('lets neither its rows nor the divider above Recent shrink away when the list is long', () => {
    const drawer = rulesOf(CSS).flatMap((r) => r.selectors.filter((x) => x.includes('nav:has(.shell-foot)) >')));
    expect(drawer).toEqual([':where(.astryx-mobile-nav-drawer nav:has(.shell-foot)) > :where(div, hr)']);
  });
});

describe('what a rule after :has() is for', () => {
  /*
   * Chromium keeps one list of what any rule's `:has()` reaches past its own element. An entry that names nothing makes
   * that list the whole page, so every element added anywhere restyled all of it: 12 ms for each word streamed
   * into a long conversation, measured, and 4 ms with the same elements named (#323).
   */
  it('names it, so a streamed word does not restyle the whole page', () => {
    expect(
      unkeyedAfterHas('.a:has(.b) > * {} .a:has(.b) > :first-child {} .a:not(:has(> .b, .c)) :has(.d) {}'),
    ).toHaveLength(3);
    expect(
      unkeyedAfterHas('.a > :has(.b) {} .a:has(.b) > .c:hover {} .a:has(.b) > :where(div):first-child {}'),
    ).toEqual([]);
    expect(unkeyedAfterHas(CSS)).toEqual([]);
  });

  /*
   * An element Chromium has tested a `:has()` on is asked again at every change under it, and everything in it that the
   * list above names is restyled. The boxes around the transcript hold the whole conversation and the message box, so
   * a letter typed into one of 300 exchanges took 80 ms of styles; with no such rule on them it takes 2.
   */
  it('is never the boxes around the transcript, so a letter typed does not restyle the conversation', () => {
    expect(
      reachesPastHas(
        '.conversation:has(.a) > .b {} .astryx-app-shell:not(:has(.a)) .b {} [role="main"]:has(.a) {} .dock:has(.a) .b {}',
      ),
    ).toEqual(['.conversation:has(.a) > .b', '.astryx-app-shell:not(:has(.a)) .b']);
    expect(reachesPastHas(CSS)).toEqual([]);
  });
});

/**
 * The page draws under a phone's status bar and home indicator (viewport-fit=cover, in web/index.html). Astryx keeps
 * its top bar and main area clear of them, and an anchored menu; a layer of the window's whole height is quail's to
 * keep clear.
 */
describe('full-height layers clear the status bar and the home indicator', () => {
  const INSETS = 'env(safe-area-inset-top) env(safe-area-inset-bottom)';

  it('pads the phone drawer by both insets, and by nothing else', () => {
    expect(declaredAtTop('.astryx-mobile-nav-drawer', 'padding-block')).toBe(INSETS);
  });

  it('centres the image viewer between the insets, and takes both off its height', () => {
    expect(declaredAtTop('.image-viewer', 'inset-block')).toBe(INSETS);
    const source = readFileSync(join(ROOT, 'web', 'src', 'views', 'ImageViewer.tsx'), 'utf8');
    expect(source).toContain('className="image-viewer"');
    expect(source).toContain(
      "'calc(100dvh - env(safe-area-inset-top) - env(safe-area-inset-bottom) - var(--spacing-8))'",
    );
  });
});
