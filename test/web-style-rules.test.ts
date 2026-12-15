import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  ASTRYX,
  CSS,
  contrast,
  decls,
  filesUnder,
  lengthPx,
  paint,
  REDUCE_MOTION,
  ROOT,
  type Rule,
  rulesOf,
  THEMES,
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

/** The grounds text sits on when no rule around it paints one: the page and a card (the surface). */
const PAGE_GROUNDS = ['var(--color-background-body)', 'var(--color-background-surface)'];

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

/** A background that paints one colour: not none, an image or a gradient. */
const solidBackground = (rule: Rule) => {
  const value = last(rule, 'background-color', 'background');
  return value && !/^(none|transparent)$|gradient|url\(/.test(value) && !INHERITS.test(value) ? value : undefined;
};

/**
 * The grounds under a rule's text: its own background, else the background of the nearest rule that names an
 * ancestor (or the element itself without its state) in the same at-rules, else the page and a card.
 */
function groundsOf(rule: Rule, rules: Rule[], selector: string, ownFill = true): string[] {
  const own = ownFill ? solidBackground(rule) : undefined;
  if (own) return [own];
  for (const candidate of groundCandidates(selector)) {
    const painted = rules
      .filter((r) => r.selectors.includes(candidate) && r.at.every((a) => rule.at.includes(a)))
      .map(solidBackground)
      .filter((v): v is string => v !== undefined)
      .at(-1);
    if (painted) return [painted];
  }
  return PAGE_GROUNDS;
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
      for (const ground of groundsOf(rule, rules, selector)) {
        for (const vars of variants([colour, ground], ownVars(rule), all)) {
          for (const theme of THEMES) {
            try {
              const under = paint(ground, theme, token('color-background-body')[theme], vars);
              const ratio = contrast(paint(colour, theme, under, vars), under);
              if (ratio < least) out.push(`${theme}: ${selector} ${colour} on ${ground} is ${ratio.toFixed(2)}:1`);
            } catch (e) {
              out.push(`${selector}: ${(e as Error).message}`);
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
        for (const theme of THEMES) {
          try {
            const under = paint(ground, theme, token('color-background-body')[theme]);
            const ratio = contrast(paint(colour, theme, under), under);
            if (ratio < MARK) out.push(`${theme}: ${selector} ring ${colour} on ${ground} is ${ratio.toFixed(2)}:1`);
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
  /** Covey's backgrounds: the page, cards and popovers, code and Astryx's grey fill. */
  const BACKGROUNDS = [
    'color-background-body',
    'color-background-surface',
    'color-background-card',
    'color-background-popover',
    'color-background-muted',
    'color-background-gray',
  ];
  /** Covey's foreground tokens: text and icons, an approval's risk and a mode's tag. */
  const FOREGROUNDS = [...ASTRYX.matchAll(/--((?:color-(?:text|icon)|quail-risk|quail-mode)-[\w-]+):\s*([^;]+);/g)]
    .filter(([, , value]) => !/^\d/.test(value.trim()))
    .map(([, name]) => name);

  it('reads every text, icon, risk and mode token on every background, in both themes', () => {
    expect(FOREGROUNDS.length).toBeGreaterThanOrEqual(20);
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

  it('reads every syntax colour on the code background, in both themes', () => {
    const names = [...new Set([...ASTRYX.matchAll(/--(color-syntax-[a-z-]+):/g)].map((m) => m[1]))].filter(
      (n) => !/-(background|marker)$/.test(n),
    );
    expect(names.length).toBeGreaterThanOrEqual(13);
    for (const theme of THEMES) {
      for (const name of names) {
        const ratio = contrast(token(name)[theme], token('color-syntax-background')[theme]);
        expect(ratio, `${theme}: --${name}`).toBeGreaterThanOrEqual(TEXT);
      }
    }
  });

  it('finds text that does not read: on its own fill, on an ancestor’s, or on the page', () => {
    expect(unreadableText('.a { color: var(--color-text-primary) }')).toEqual([]);
    expect(unreadableText('.a { color: var(--color-background-surface) }')).toHaveLength(4);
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
  });

  it('reads every colour quail sets on text on what is under it, in both themes', () => {
    expect(unreadableText(CSS)).toEqual([]);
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
      faintFocus('.a:focus-visible { outline: none; box-shadow: inset 0 0 0 2px var(--color-border) }'),
    ).toHaveLength(4);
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

/** A colour written as a literal rather than read from a token: a hex, a colour function or a named colour. */
const LITERAL_COLOUR =
  /#[0-9a-f]{3,8}\b|\b(?:rgba?|hsla?|hwb|lab|lch|oklab|oklch|color)\(|(?<![\w-])(?:white|black|red|green|blue|gray|grey|silver|orange|yellow|purple|pink|brown|navy|teal|maroon|olive|lime|aqua|fuchsia|cyan|magenta)(?![\w-])/i;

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

/** The tokens `css` reads that nothing declares: not the sheet, the theme, Astryx or a script. */
function undeclaredTokens(css: string): string[] {
  const local = new Set(rulesOf(css).flatMap((r) => Object.keys(ownVars(r))));
  const read = new Set([...css.matchAll(/var\(--([\w-]+)/g)].map((m) => m[1]));
  return [...read].filter((n) => !local.has(n) && !SET_BY_SCRIPT.has(n) && tokenValue(n) === undefined);
}

describe('colours come from the theme', () => {
  it('finds a colour written out, in a value or a mix, but not in a token’s name', () => {
    expect(
      literalColours('.a { color: #fff }\n.b { background: rgb(0 0 0) }\n.c { border-color: white }'),
    ).toHaveLength(3);
    expect(literalColours('.a { color: color-mix(in srgb, var(--color-red) 10%, transparent) }')).toEqual([]);
    expect(literalColours('.a { color: color-mix(in srgb, black 10%, transparent) }')).toHaveLength(1);
    expect(undeclaredTokens('.a { --x: 1px; padding: var(--x) var(--spacing-2) var(--no-such-token) }')).toEqual([
      'no-such-token',
    ]);
  });

  it("writes no colour in quail's own rules: every one is a theme token", () => {
    expect(literalColours(CSS)).toEqual([]);
  });

  it('writes no length of its own: 0 and a 1px hairline aside, sizes, spaces and durations are tokens', () => {
    const lengths = (CSS.match(/(?<![\w-])\d*\.?\d+(px|rem|em|ms|s|vh|vw|ch)\b/g) ?? []).filter((v) => v !== '0');
    expect(lengths.filter((v) => v !== '1px')).toEqual([]);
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

/** A compound that names something pressed or dragged: a button, a link, an option, or a control named for one. */
const CONTROL =
  /^(?:button|a|summary|input|select)(?![\w-])|\[role="(?:option|button|tab|switch|separator|menuitem)"\]|\.[\w-]+-(?:button|toggle|trigger|remove|handle|grip|chip|option|pick)(?![\w-])/;

/** Whether a rule sets the size Astryx's controls inside it take. */
const setsElementSize = (rule: Rule) => decls(rule.body).some(([p]) => p.startsWith('--size-element-'));

const BLOCK = ['height', 'min-height', 'block-size', 'min-block-size'];
const INLINE = ['width', 'min-width', 'inline-size', 'min-inline-size'];
const COARSE = '@media (pointer: coarse)';

/**
 * The fixed size a set of rules gives an element along an axis, in CSS pixels: the last size declared, plus twice
 * how far a pseudo-element's negative inset reaches past it (a press area larger than the drawing). Undefined where
 * no rule sets a fixed size: a percentage, `auto` or 0 sizes it by its contents or its row.
 */
function pressSize(rules: Rule[], selector: string, properties: string[]): number | undefined {
  const own = rules.filter((r) => r.selectors.includes(selector));
  const sizes = own.flatMap((r) =>
    decls(r.body)
      .filter(([p]) => properties.includes(p) || p.startsWith('--size-element-'))
      .map(([, v]) => ({ v, vars: ownVars(r) })),
  );
  const size = sizes.at(-1);
  if (!size || /%|auto|content|none|fit|stretch/.test(size.v)) return undefined;
  const px = lengthPx(size.v, size.vars);
  if (px === 0) return undefined;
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
 * `--size-element-*`) whose fixed size, under a coarse pointer, is less than FINGER along an axis it sets.
 */
function smallTargets(css: string): string[] {
  const all = rulesOf(css);
  const fine = all.filter((r) => !r.at.includes(COARSE));
  const out: string[] = [];
  const sized = new Set(
    all
      .filter((r) => !r.selectors.some((s) => /::(?:before|after)$/.test(s)))
      .filter((r) => setsElementSize(r) || decls(r.body).some(([p]) => [...BLOCK, ...INLINE].includes(p)))
      .flatMap((r) => r.selectors)
      .filter((s) => CONTROL.test(lastCompound(s)) || all.some((r) => r.selectors.includes(s) && setsElementSize(r))),
  );
  for (const selector of sized) {
    for (const [axis, properties] of [
      ['tall', BLOCK],
      ['wide', INLINE],
    ] as const) {
      const finger = pressSize(all, selector, properties);
      if (finger !== undefined && finger < FINGER) {
        const mouse = pressSize(fine, selector, properties);
        out.push(`${selector} is ${finger}px ${axis} under a finger (${mouse}px for a mouse)`);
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
    // A size the row or the contents set is not a fixed size.
    expect(smallTargets('.x-button { min-width: 0; inline-size: 100% }')).toEqual([]);
  });

  it(`gives every control quail sizes at least ${FINGER}px each way it sets under a finger`, () => {
    expect(smallTargets(CSS)).toEqual([
      // The splitter beside the side column: a 16px strip, the gap between the transcript and the column. The column
      // only stands beside the transcript in a wide window, and the keyboard and a double-click also size it.
      '.side-handle is 16px wide under a finger (16px for a mouse)',
    ]);
  });
});
