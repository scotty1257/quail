import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Button } from '@astryxdesign/core/Button';
import { ChatSendButton } from '@astryxdesign/core/Chat';
import { neutralTheme } from '@astryxdesign/theme-neutral/built';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { glassTints } from '../electron/appearance';
import { SIDEBAR_GLASS } from '../electron/glass';
// @ts-expect-error: a plain .mjs build script with no type declarations.
import { FONT_FILES, FONT_LICENSES } from '../scripts/web-build.mjs';
import { SPECKLE_STEPS, SPECKLE_TICK_MS } from '../src/art/motion';
import { DARK_PALETTE, FJORD, LIGHT_PALETTE, RISK } from '../src/art/palette';
import { ARRIVE_MS } from '../web/src/arrive';
import { KEYBOARD_FOCUS } from '../web/src/composer';
import { LAB_MARKS, markFill } from '../web/src/labmarks';
import { LOGO_BASELINE, LOGO_HEIGHT, LOGO_WIDTH, wordmarkWidth } from '../web/src/logo';
import { Markdown } from '../web/src/markdown';
import { terminalColors } from '../web/src/terminal/theme';
import { THEME_COLOR } from '../web/src/theme';
import { LabMark } from '../web/src/views/LabMark';
import {
  ASTRYX,
  ASTRYX_CORE,
  args,
  CSS,
  cascaded,
  compareSpecificity,
  composerGrounds,
  composite,
  contrast,
  coveySets,
  declared,
  declaredAtTop,
  decls,
  filesUnder,
  lengthPx,
  lightDark,
  luminance,
  matchesPath,
  NEUTRAL_THEME_CSS,
  naming,
  normalized,
  type PathElement,
  paint,
  paintToken,
  REDUCE_MOTION,
  ROOT,
  resolveVars,
  rulesOf,
  specificity,
  stripComments,
  THEMES,
  type Theme,
  themeValue,
  token,
  tokenValue,
  toOklab,
} from './css';

/*
 * The stylesheets' decisions that a rule over the whole sheet (test/web-style-rules.test.ts) can't state: how Covey
 * maps onto Astryx's tokens, contrasts between particular pairs, what the stylesheet shares with a script or a
 * component (a token a script reads, a class Markdown draws, the logo's geometry), and the fonts the page ships. A
 * test that only restated a declaration is gone: the stylesheet says that itself.
 */

const FONTS = stripComments(readFileSync(join(ROOT, 'web', 'src', 'fonts.css'), 'utf8'));
const MAIN = readFileSync(join(ROOT, 'web', 'src', 'main.tsx'), 'utf8');
const HTML = readFileSync(join(ROOT, 'web', 'index.html'), 'utf8');
/** The surface of the account's and the gear's menus in the rail: the Astryx popover that holds .shell-rail-menu. */
const RAIL_MENU = '[popover] > .astryx-popover:has(> .shell-rail-menu)';

/** The colour an accent of the conversation takes: its mode's, or the plum accent where the mode is not known. */
const MODE_ACCENT = 'var(--quail-mode, var(--color-accent))';
/** What `--quail-mode` is in each mode, for painting a rule that reads it, and with no mode set. */
const MODE_VARS: [mode: string, vars: Record<string, string>][] = [
  ...['chat', 'code', 'work', 'ask'].map((m): [string, Record<string, string>] => [
    m,
    { 'quail-mode': `var(--quail-mode-${m})` },
  ]),
  ['no mode', {}],
];

/** Every .tsx file under `dir`. */
const views = (dir: string) => filesUnder(dir, (n) => n.endsWith('.tsx'));

/** The interface's and the messages' face: SF Pro, by the system's names for it, with no file of quail's. */
const SYSTEM_SANS = '-apple-system, BlinkMacSystemFont, system-ui, sans-serif';

/**
 * The colour and shadow tokens a compiled Astryx module's styles read: StyleX compiles each style to atomic classes,
 * which the module names and Astryx's stylesheet defines.
 */
function tokensRead(module: string): string[] {
  const dist = join(ROOT, 'node_modules/@astryxdesign/core/dist');
  const js = readFileSync(join(dist, module), 'utf8');
  const classes = new Set([...js.matchAll(/:\s*"(x[a-z0-9]+(?: x[a-z0-9]+)*)"/g)].flatMap((m) => m[1].split(' ')));
  const read = new Set<string>();
  for (const c of classes) {
    for (const rule of ASTRYX_CORE.matchAll(new RegExp(`\\.${c}(?![\\w-])[^{]*\\{([^}]*)\\}`, 'g'))) {
      for (const v of rule[1].matchAll(/var\(--((?:color|shadow)-[\w-]+)/g)) read.add(v[1]);
    }
  }
  return [...read].sort();
}

/**
 * Astryx's controls that quail once cut to stepped pixel corners. Each keeps the rounded corners Astryx draws from the
 * radius tokens, and its own focus outline: no rule of quail's clips, squares or re-rings it.
 */
const ASTRYX_ROUNDED: string[] = [
  '.astryx-button',
  '.astryx-switch',
  '.astryx-switch-thumb',
  '.astryx-checkbox-indicator',
  '.astryx-segmented-control',
  '.astryx-segmented-control::before',
  '.astryx-segmented-control-item',
  '.astryx-popover',
  '.astryx-dropdown-menu-item',
  '.astryx-selector-option-row',
  '.astryx-side-nav-item[data-selected]',
  '.astryx-status-dot',
  '.view3d-slider .astryx-slider-thumb',
  '.view3d-slider .astryx-slider-track',
];

describe("the stylesheet tests' own reader", () => {
  it('reads rules inside @media and @supports in order, and refuses an at-rule it would not read inside', () => {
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

  it('evaluates lengths through tokens and calc(), and refuses one it cannot read', () => {
    expect(lengthPx('var(--spacing-10)')).toBe(40);
    expect(lengthPx('calc(var(--spacing-1) * -1)')).toBe(-4);
    expect(lengthPx('calc(var(--x) * 9)', { x: '2px' })).toBe(18);
    expect(lengthPx('max(calc(1rem - 8px), 4px)')).toBe(8);
    expect(() => lengthPx('50%')).toThrow(/lengthPx/);
  });

  it('splits a selector list and a function at top-level commas only, and refuses a brace that does not pair', () => {
    expect(args('f(a, g(b, c), d)')).toEqual(['a', 'g(b, c)', 'd']);
    expect(rulesOf('.a:not(:hover, :has(.b)), :where(div, label) .c { color: red }')[0].selectors).toEqual([
      '.a:not(:hover, :has(.b))',
      ':where(div, label) .c',
    ]);
    expect(rulesOf('[data-x="a,b"], .c { color: red }')[0].selectors).toEqual(['[data-x="a,b"]', '.c']);
    for (const broken of ['.a { color: red }\n}', '.a { color: red', '} .a { color: red }']) {
      expect(() => rulesOf(broken), broken).toThrow(/rulesOf/);
    }
    // CSS nesting is a rule it would misread as one rule, so it refuses it.
    expect(() => rulesOf('.a { color: red; .b { color: blue } }')).toThrow(/nested/);
  });

  it('paints known colours: a translucent layer, a mix in sRGB and in OKLab, and light-dark()', () => {
    // Half-black over white is 127 a channel (0x80 / 255 of black).
    expect(composite('#00000080', '#ffffff')).toBe('#7f7f7f');
    expect(paint('#00000080', 'light', '#ffffff')).toBe('#7f7f7f');
    expect(paint('transparent', 'dark', '#123456')).toBe('#123456');
    expect(paint('color-mix(in srgb, #ff0000 25%, #0000ff)', 'light', '#ffffff')).toBe('#4000bf');
    // OKLab's halfway between white and black is L 0.5, which is rgb(99 99 99): darker than sRGB's #808080.
    expect(paint('color-mix(in oklab, #ffffff 50%, #000000)', 'light', '#ffffff')).toBe('#636363');
    const value = 'light-dark(#ffffff, color-mix(in srgb, #000000 50%, #ffffff))';
    expect(lightDark(value)).toEqual({ light: '#ffffff', dark: 'color-mix(in srgb, #000000 50%, #ffffff)' });
    expect(paint(value, 'dark', '#000000')).toBe('#808080');
    expect(paint('var(--x)', 'light', '#ffffff', { x: '#010203' })).toBe('#010203');
    expect(paint('var(--no-such-token, #abcdef)', 'light', '#ffffff')).toBe('#abcdef');
    expect(() => lightDark('#ffffff')).toThrow(/light-dark/);
    expect(() => paint('rgb(0 0 0)', 'light', '#ffffff')).toThrow(/paint/);
  });

  it('ranks selectors as the cascade does: :is, :not and :has by their most specific argument, :where by none', () => {
    expect(specificity('.a .b > .c')).toEqual([0, 3, 0]);
    expect(specificity('#x div.a[data-k="v"]::before')).toEqual([1, 2, 2]);
    expect(specificity('.a:not(:has(.b))')).toEqual([0, 2, 0]);
    expect(specificity('.a:has(> .b > .c:empty)')).toEqual([0, 4, 0]);
    expect(specificity('.a:has(~ .b)')).toEqual([0, 2, 0]);
    expect(specificity(':is(.a, #b) :where(#c, .d) li:first-child')).toEqual([1, 1, 1]);
    expect(compareSpecificity([0, 7, 0], [0, 6, 1])).toBeGreaterThan(0);
    expect(compareSpecificity([0, 6, 0], [0, 6, 0])).toBe(0);
  });

  it('finds the declaration that wins on an element, and whether it wins by specificity or by order alone', () => {
    const sheet = [
      '.x .b { color: red }',
      '.a > .b { color: blue }',
      '.a > .b::before { color: green }',
      '.a:not(:first-child) .b { color: white }',
      '.c .b { color: black }',
    ].join('\n');
    const at = (path: PathElement[], pseudo = '') => cascaded(path, 'color', pseudo, sheet);
    const b = { classes: ['b'] };
    // `.a > .b` and `.c .b` tie at 0,2,0: the later one wins, by order alone.
    expect(at([{ classes: ['c'] }, { classes: ['a'] }, b])).toEqual({
      value: 'black',
      selector: '.c .b',
      bySpecificity: false,
    });
    expect(at([{ classes: ['a'] }, b])).toMatchObject({ value: 'blue', bySpecificity: true });
    // A child combinator needs the parent; a descendant one any ancestor; a pseudo-class only what the path holds.
    expect(at([{ classes: ['a'] }, { classes: [] }, b])).toBeUndefined();
    expect(at([{ classes: ['x'] }, { classes: [] }, b])).toMatchObject({ value: 'red' });
    expect(at([{ classes: ['a'], holds: [':not(:first-child)'] }, b])).toMatchObject({ value: 'white' });
    expect(at([{ classes: ['a'] }, b], '::before')).toMatchObject({ value: 'green', bySpecificity: true });
    expect(matchesPath('.a ~ .b', [{ classes: ['a'] }, b])).toBe(false);
    expect(matchesPath('.t[data-kind="tool"] .b', [{ classes: ['t'], attrs: { 'data-kind': 'tool' } }, b])).toBe(true);
    expect(matchesPath('.t[data-kind="tool"] .b', [{ classes: ['t'], attrs: { 'data-kind': 'tool-run' } }, b])).toBe(
      false,
    );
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

  it('maps Fjord, the browser’s palette, onto Astryx’s tokens and quail’s own, value for value', () => {
    const roles: [string[], (theme: Theme) => string][] = [
      [['color-background-body'], (t) => FJORD[t].page],
      [
        ['color-background-surface', 'color-background-card', 'color-background-popover', 'quail-composer-fill'],
        (t) => FJORD[t].surface,
      ],
      [['quail-sidebar-fill'], (t) => FJORD[t].side],
      // Code and what reads as code (a tool's output, the terminal pane) sit on the code colour, a step off the page.
      [['quail-code-fill'], (t) => FJORD[t].code],
      // Chips and controls, Astryx's secondary fill among them, sit on the muted fill.
      [['color-background-muted', 'color-background-gray'], (t) => FJORD[t].fill],
      [
        [
          'color-border',
          'color-border-control',
          'color-border-emphasized',
          'color-border-gray',
          'quail-composer-border',
        ],
        (t) => FJORD[t].line,
      ],
      [['color-text-primary', 'color-icon-primary', 'color-text-gray', 'color-syntax-variable'], (t) => FJORD[t].ink],
      [
        [
          'color-text-secondary',
          'color-icon-secondary',
          'color-icon-gray',
          'quail-switch-thumb-off',
          'color-syntax-comment',
          'color-syntax-operator',
          'color-syntax-punctuation',
        ],
        (t) => FJORD[t].muted,
      ],
      [
        [
          'color-accent',
          'color-icon-accent',
          'color-text-accent',
          'color-info',
          'color-text-info',
          'quail-switch-on',
          'quail-mode-chat',
          'color-syntax-function',
        ],
        (t) => FJORD[t].accent,
      ],
      [['color-on-accent'], (t) => FJORD[t].onAccent],
      [['color-overlay-pressed'], (t) => FJORD[t].sel],
      [['color-error', 'color-text-error'], (t) => FJORD[t].danger],
      [['color-on-error'], (t) => FJORD[t].onDanger],
      [['color-on-info'], (t) => FJORD[t].onAccent],
      [['color-success', 'color-text-success'], (t) => FJORD[t].ok],
      [['color-on-success'], (t) => FJORD[t].onOk],
      [['color-warning', 'color-text-warning'], (t) => RISK[t].write],
      [['color-on-warning'], (t) => FJORD[t].onWarning],
      [['quail-bubble-user'], (t) => FJORD[t].you],
    ];
    for (const [names, expected] of roles) {
      for (const name of names) {
        expect(token(name), `--${name}`).toEqual({ light: expected('light'), dark: expected('dark') });
      }
    }
    // Astryx's own code background and its secondary fill name quail's two.
    expect(themeValue('color-syntax-background')).toBe('var(--quail-code-fill)');
    expect(themeValue('color-neutral')).toBe('var(--color-background-muted)');
    // The accent's tint is the accent at 14% in the light theme and 20% in the dark, as Covey's was.
    expect(token('color-accent-muted')).toEqual({ light: `${FJORD.light.accent}24`, dark: `${FJORD.dark.accent}33` });
    // The tooltip's light fill and words are the surface and ink; the dark tip is a step over the borders.
    expect(token('quail-tip-fill').light).toBe(FJORD.light.surface);
    expect(token('quail-tip-ink')).toEqual({ light: FJORD.light.ink, dark: FJORD.dark.ink });
    expect(token('quail-tip-line').light).toBe(FJORD.light.line);
  });

  it('leaves no Astryx grey token that quail reads on the neutral theme', () => {
    const read = new Set([...CSS.matchAll(/var\(--(color-[a-z-]+)/g)].map((m) => m[1]));
    // On-dark, on-light and the overlay are white, near-black and a scrim over images; the rest are Covey's.
    const functional = new Set(['color-on-dark', 'color-on-light', 'color-overlay', 'color-background-green']);
    const syntax = (n: string) => n.startsWith('color-syntax-');
    for (const name of [...read].filter((n) => !functional.has(n) && !syntax(n))) {
      expect(themeValue(name), `--${name} is set by Covey`).toBeDefined();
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
        for (const ground of [FJORD[theme].page, FJORD[theme].surface]) {
          for (const [fg, bg, least] of PAIRS) {
            const under = paintToken(bg, theme, ground);
            const ratio = contrast(paintToken(fg, theme, under), under);
            expect(ratio, `${theme}: --${fg} on --${bg}`).toBeGreaterThanOrEqual(least);
          }
        }
      }
    });

    it('draw no badge in a hue: quail’s badges are neutral or a status', () => {
      const badges = views(join(ROOT, 'web', 'src')).flatMap((file) =>
        [...readFileSync(file, 'utf8').matchAll(/<Badge\b[^>]*>/g)].map((m) => m[0]),
      );
      expect(badges.length).toBeGreaterThan(0);
      for (const badge of badges) expect(badge, badge).toMatch(/variant="(neutral|info|success|warning|error)"/);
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

    it('reads its words at 4.5:1 on its fill, and under the hover and the press Astryx lays over it', () => {
      // Astryx paints a button's hover and press as images of the overlay tokens over its fill, at :hover and :active
      // and, under a finger, from its press controller. Covey's press is sel, a solid that would hide the danger fill
      // and leave the words on grey, so the button may set overlays of its own.
      expect(tokensRead('utils/interactionOverlay.stylex.js')).toEqual(
        expect.arrayContaining(['color-overlay-hover', 'color-overlay-pressed']),
      );
      const overlay = (name: string) => declaredAtTop(DESTRUCTIVE, `--${name}`) ?? `var(--${name})`;
      for (const theme of THEMES) {
        const rest = paint(declaredAtTop(DESTRUCTIVE, 'background-color') ?? '', theme, FJORD[theme].page);
        const hovered = paint(overlay('color-overlay-hover'), theme, rest);
        const pressed = paint(overlay('color-overlay-pressed'), theme, rest);
        const words = paint(declaredAtTop(DESTRUCTIVE, 'color') ?? '', theme, rest);
        for (const [state, fill] of Object.entries({ rest, hovered, pressed })) {
          expect(contrast(words, fill), `${theme}: words ${state}`).toBeGreaterThanOrEqual(4.5);
        }
        // Each state shows: the hover moves the fill, and the press moves it further.
        expect(hovered, theme).not.toBe(rest);
        expect(contrast(pressed, rest), theme).toBeGreaterThan(contrast(hovered, rest));
      }
    });

    it("keeps Astryx's focus outline, in danger, standing off the fill on the page where it shows", () => {
      // A ring on the fill would not show. Astryx draws the outline 3px out from the button, on the page, in danger.
      expect(declared(`${DESTRUCTIVE}:focus-visible`, 'box-shadow')).toBeUndefined();
      expect(declared(`${DESTRUCTIVE}:focus-visible`, 'outline')).toBeUndefined();
      expect(ASTRYX_CORE).toMatch(/--button-focus-offset:var\(--focus-outline-offset\)/);
      expect(ASTRYX_CORE).toMatch(/--focus-outline-offset:3px/);
      for (const theme of THEMES) {
        for (const ground of ['color-background-body', 'color-background-surface']) {
          expect(
            contrast(token('color-error')[theme], token(ground)[theme]),
            `${theme}: ${ground}`,
          ).toBeGreaterThanOrEqual(3);
        }
      }
    });
  });

  it('colours no approval by its risk, waiting or answered, and edges it barely off its own fill', () => {
    // The owner's rule: if the box has a border at all, it barely contrasts with the box. No ring, no coloured edge.
    const approvalRules = rulesOf(CSS).filter((r) => r.selectors.some((s) => naming('.approval').test(s)));
    expect(approvalRules.length).toBeGreaterThan(0);
    for (const rule of approvalRules) {
      expect(rule.body, rule.selectors.join(', ')).not.toMatch(/--quail-risk|box-shadow|outline/);
      expect(
        rule.selectors.filter((s) => /\.risk-/.test(s)),
        'the risk class is a hook only',
      ).toEqual([]);
    }
    expect(ASTRYX).not.toContain('--quail-risk');
    expect(declared('.approval', 'background-color')).toBe('var(--color-background-surface)');
    expect(declared('.approval', 'border')).toBe(
      '1px solid color-mix(in srgb, var(--color-border) 45%, var(--color-background-surface))',
    );
    for (const theme of THEMES) {
      const surface = token('color-background-surface')[theme];
      const edge = paint(
        'color-mix(in srgb, var(--color-border) 45%, var(--color-background-surface))',
        theme,
        surface,
      );
      expect(contrast(edge, surface), theme).toBeLessThan(
        contrast(paint('var(--color-border)', theme, surface), surface),
      );
      expect(contrast(edge, surface), theme).toBeLessThan(1.3);
    }
  });

  it('joins a docked approval to the composer: no gap between them, and small corners where they meet', () => {
    // Only when the composer's box is the next thing under the card: a queued message or an attached image (the
    // drawer, before the box) between them leaves both their own corners, and the gap between them.
    const joined = '.dock:not(:has(> .composer > .queued, .attachment-drawer))';
    // The dock's column parts its lines by a gap; the approvals cancel it under them, so the card meets the composer.
    expect(lengthPx(declared(`${joined} > .approval-dock`, 'margin-block-end') ?? '')).toBe(
      -lengthPx(declared('.dock', 'gap') ?? ''),
    );
    const join = `${joined} > .approval-dock > .approval:last-child`;
    const small = lengthPx('var(--radius-inner)');
    expect(small).toBeLessThan(lengthPx('var(--radius-container)'));
    for (const corner of ['border-end-start-radius', 'border-end-end-radius']) {
      expect(lengthPx(declared(join, corner) ?? ''), corner).toBe(small);
    }
    // The composer's top edge is the seam: the card draws no line of its own along it.
    expect(declared(join, 'border-block-end-width')).toBe('0');
    const composer = `${joined} > .approval-dock + .composer .astryx-chat-composer > :where(div):has(.composer-text)`;
    for (const corner of ['border-start-start-radius', 'border-start-end-radius']) {
      expect(lengthPx(declared(composer, corner) ?? ''), corner).toBe(small);
    }
    // No rule joins them without asking that: every rule that cancels the dock's gap, or rounds a corner of a card
    // in it or of the box under it, is guarded.
    const sets = (r: { body: string }, property: RegExp) => decls(r.body).some(([p]) => property.test(p));
    const joining = rulesOf(CSS).flatMap((r) => [
      ...(sets(r, /^margin-block-end$/) ? r.selectors.filter((s) => s.endsWith('.approval-dock')) : []),
      ...(sets(r, /^border-(start|end)-(start|end)-radius$/)
        ? r.selectors.filter((s) => s.includes('.approval-dock'))
        : []),
    ]);
    expect(joining).toHaveLength(3);
    for (const selector of joining) expect(selector.startsWith(`${joined} > `), selector).toBe(true);
    // Several waiting stand apart from each other, and their stack never takes more than half the window.
    expect(lengthPx(declared('.approval-dock', 'gap') ?? '')).toBeGreaterThan(0);
    expect(declared('.approval-dock', 'max-block-size')).toBe('calc(var(--viewport-height, 100dvh) / 2)');
    expect(declared('.approval-dock', 'overflow-y')).toBe('auto');
  });

  it('keeps a docked card’s buttons in view however tall the card, on the card’s fill, its padding kept', () => {
    // A card taller than the dock scrolls there, and its buttons stay on the dock's bottom edge.
    const fold = '.approval-dock .approval-fold';
    expect(declared(fold, 'position')).toBe('sticky');
    expect(declared(fold, 'inset-block-end')).toBe('0');
    expect(declared(fold, 'background-color')).toBe('inherit');
    // The fold carries the card's padding under it and the card's gap over it, so in place nothing moves.
    expect(declared(fold, 'padding-block-end')).toBe(declared('.approval', 'padding'));
    expect(declared(fold, 'margin-block-end')).toBe(`calc(-1 * ${declared('.approval', 'padding')})`);
    expect(declared(fold, 'padding-block-start')).toBe(declared('.approval', 'gap'));
    expect(declared(fold, 'margin-block-start')).toBe(`calc(-1 * ${declared('.approval', 'gap')})`);
    // In the dock the preview takes at most a quarter of the window, so on a laptop the whole card fits its half.
    expect(declared('.approval-dock .approval-preview', 'max-height')).toBe(
      `min(${declared('.approval-preview', 'max-height')}, calc(var(--viewport-height, 100dvh) / 4))`,
    );
  });

  it('sets the rows of an argument after its first in from the margin, wrapped ones too', () => {
    // At the margin, a wrapped row such as "close_all_others: false" reads as an argument of its own.
    const inset = declared('.approval-args > p', 'padding-inline-start');
    expect(lengthPx(inset ?? '')).toBeGreaterThanOrEqual(16);
    expect(declared('.approval-args > p', 'text-indent')).toBe(`calc(-1 * ${inset})`);
  });

  it('colours a change on the card as the Changes pane does', () => {
    for (const kind of ['diff-add', 'diff-del']) {
      const inPane = declared(`.${kind} .diff-text`, 'color');
      expect(inPane, kind).toBeDefined();
      expect(declared(`.approval-preview .${kind}`, 'color'), kind).toBe(inPane);
    }
  });

  describe('a waiting plan', () => {
    const column = ':root:not([data-keyboard-up]) .dock:has(> .approval-dock > .approval > .approval-plan)';
    const queued = `${column}:has(> .composer > .queued)`;
    /** The heights the rules give in a window `vh` tall, with messages queued or none. */
    const room = (vh: number, queue: boolean) => {
      const vars: Record<string, string> = { 'viewport-height': `${vh}px` };
      for (const name of ['plan-column', 'plan-dock-least', 'plan-composing', 'plan-queue'])
        vars[name] = declared(column, `--${name}`) ?? '';
      if (queue) vars['plan-queue'] = declared(queued, '--plan-queue') ?? '';
      const px = (selector: string, property: string) => lengthPx(declared(selector, property) ?? '', vars);
      return {
        column: px(column, 'max-block-size'),
        dockLeast: px(`${column} > .approval-dock`, 'min-block-size'),
        queue: queue ? px(`${column} .queued`, 'max-block-size') : 0,
        draft: px(`${column} .composer-text`, 'max-height'),
      };
    };
    // Measured in Chromium. The composer without its draft and queue; the gap over it, and the one under the queue.
    const COMPOSER_ROWS = 64;
    const GAP = 8;
    // The transcript's scroller starts under the top bar and the dock floats over its foot.
    const TOP_BAR = 52;
    const FOOT = 28;
    // A card with a plan, less the plan: the edge, the paddings and gaps, the question, and one or two button rows.
    const ONE_ROW = 1 + 16 + 20 + 12 + 12 + 32 + 16;
    const TWO_ROWS = ONE_ROW + 40;

    it('may take most of the window, and never less than another card gets', () => {
      for (const vh of [760, 900, 1200]) expect((room(vh, false).column - 100) / vh, `${vh} tall`).toBeGreaterThan(0.6);
      for (const vh of [420, 560, 760])
        expect(room(vh, false).column - 100, `${vh} tall`).toBeGreaterThanOrEqual(vh / 2);
      expect(declared(`${column} > .approval-dock`, 'max-block-size')).toBe('none');
      expect(declared(`${column} > :where(div, button):not(.approval-dock)`, 'flex-shrink')).toBe('0');
      // The plan has no scroll of its own there: the dock scrolls it, under the buttons held on its edge.
      expect(declared(`${column} .approval-plan`, 'max-height')).toBe('none');
    });

    it('keeps its question and buttons in view under a long draft and a queue, which scroll in what is left', () => {
      for (const vh of [320, 360, 400, 480, 560, 660, 760, 1100]) {
        for (const queue of [false, true]) {
          const at = `${vh} tall, ${queue ? 'queued' : 'no queue'}`;
          const r = room(vh, queue);
          // The least dock holds the question and two rows of buttons, or in the lowest windows one.
          expect(r.dockLeast, at).toBeGreaterThanOrEqual(vh >= 400 ? TWO_ROWS : ONE_ROW - 1);
          // All of it fits the column, and the column the scroller under the top bar.
          const composer = COMPOSER_ROWS + r.draft + (queue ? r.queue + GAP : 0);
          expect(r.dockLeast + GAP + composer, at).toBeLessThanOrEqual(r.column + 1);
          expect(r.column, at).toBeLessThanOrEqual(vh - TOP_BAR - FOOT);
          // A line of the draft, and the queue's label at the least.
          expect(r.draft, at).toBeGreaterThanOrEqual(36);
          // In the lowest windows the queue steps aside until the plan is answered.
          if (queue && vh >= 360) expect(r.queue, at).toBeGreaterThanOrEqual(24);
        }
      }
      expect(declared(`${column} .queued`, 'overflow-y')).toBe('auto');
    });
  });

  describe("a docked card with a phone's keyboard up", () => {
    const up = ':root[data-keyboard-up] .approval-dock';
    /** What the top-level rules for `selector`, as written, set, merged in sheet order. */
    const folded = (selector: string) =>
      Object.fromEntries(
        rulesOf(CSS)
          .filter((r) => r.at.length === 0 && r.selectors.includes(selector))
          .flatMap((r) => decls(r.body)),
      );
    /** The dock's cap in a window `height` tall: half the visual viewport, which the keyboard shrinks. */
    const cap = (height: number) =>
      lengthPx(declared('.approval-dock', 'max-block-size') ?? '', { 'viewport-height': `${height}px` });
    /** A docked card's own cap under the keyboard, in a window `height` tall. */
    const cardCap = (height: number) =>
      lengthPx(folded(`${up} > .approval`)['max-block-size'] ?? '', { 'viewport-height': `${height}px` });
    /** One line of the preview: the code size at the code leading. */
    const line = lengthPx('calc(var(--quail-code-size) * var(--quail-code-leading))');
    // Measured in Chromium at 390px and 375px: a line of the question, a button's height, and the row of answers,
    // which wraps once at a phone's width (Allow once and Always allow; Edit first, No and More) once the key hints
    // are gone. The card's top hairline: its bottom one is the composer's edge.
    const QUESTION_LINE = 24;
    const BUTTON = 32;
    const ROWS = 2;
    const EDGE = 1;

    /**
     * The card's height under the keyboard's rules with its question `lines` long and its preview `preview` tall.
     * The reason and the grant line are not counted: the keyboard's rules hide them (checked below).
     */
    const cardWith = (lines: number, preview: number) => {
      const card = folded(`${up} > .approval`);
      const rowGap = lengthPx(declared('.approval-actions', 'gap') ?? '');
      return (
        EDGE +
        lengthPx(card.padding) * 2 +
        QUESTION_LINE * lines +
        lengthPx(card.gap) * 2 +
        preview +
        BUTTON * ROWS +
        rowGap * (ROWS - 1)
      );
    };
    const preview = () => folded(`${up} .approval-preview`);

    it("hides the reason and the grant line, which take two lines each at a phone's width", () => {
      // The grant line is the tooltip's words; the reason says why quail asks in auto mode. Either pushed the held
      // buttons over the command at 375×360. Both show again with the keyboard down.
      expect(folded(`${up} .approval-reason`)).toMatchObject({ display: 'none' });
      expect(folded(`${up} .approval-grant`)).toMatchObject({ display: 'none' });
    });

    it("shows the question, the command's first line and Allow once with no scroll where they fit the dock", () => {
      // The card ran 238px in the dock's 210 at 390×420, and its held buttons sat over the command.
      const { padding, 'min-height': least, 'max-height': most } = preview();
      const room = lengthPx(padding) * 2;
      // The preview gives up its second line, never its first, as the card needs the room.
      expect(lengthPx(least)).toBeCloseTo(room + line, 3);
      expect(lengthPx(most)).toBeCloseTo(room + 2 * line, 3);
      // 390×420: a question of one or two lines, the preview giving way to the second.
      expect(cardWith(1, lengthPx(most))).toBeLessThanOrEqual(cap(420));
      expect(cardWith(2, lengthPx(least))).toBeLessThanOrEqual(cap(420));
      // 375×360: a question of one line. A longer one leaves no room for the command's first line there: the buttons
      // cover part of it, which is the limit of a 180px dock.
      expect(cardWith(1, lengthPx(least))).toBeLessThanOrEqual(cap(360));
      expect(cardWith(2, lengthPx(least))).toBeGreaterThan(cap(360));
    });

    it('holds each card to the dock, so the preview alone gives way inside it, to one line at the least', () => {
      // A card as tall as the dock at most: inside it the preview, which scrolls, is the one part that may shrink;
      // the question and the buttons keep their content's height.
      for (const height of [420, 360]) expect(cardCap(height), `${height} tall`).toBe(cap(height));
      expect(declared('.approval-preview', 'overflow')).toBe('auto');
      for (const part of ['.approval-question', '.approval-fold', '.approval-actions']) {
        expect(declared(part, 'overflow'), part).toBeUndefined();
      }
      // The buttons' fold carries the tighter padding under it and the tighter gap over it, so held on the dock's
      // edge it sits where it stands in place, under the preview's last line, not over it.
      const card = folded(`${up} > .approval`);
      const fold = folded(`${up} .approval-fold`);
      expect(fold['padding-block-end']).toBe(card.padding);
      expect(fold['margin-block-end']).toBe(`calc(-1 * ${card.padding})`);
      expect(fold['padding-block-start']).toBe(card.gap);
      expect(fold['margin-block-start']).toBe(`calc(-1 * ${card.gap})`);
    });

    it('never squashes the newest of two docked cards: the dock scrolls the older one away instead', () => {
      // With two docked, a newest card allowed to shrink as a flex item took all the shrink, since the older one
      // could not: a 26px box with its question, preview and buttons spilling over the transcript. No docked card
      // may shrink below its content: each keeps its automatic minimum, at most the dock's height.
      const squashing = rulesOf(CSS).filter(
        (r) =>
          // What a selector asks with :has() is not what it styles.
          r.selectors.some((sel) => /\.approval-dock\s*>\s*\.approval\b/.test(sel.replace(/:has\([^)]*\)/g, ''))) &&
          decls(r.body).some(([p, v]) => /^min-(block-size|height)$/.test(p) && lengthPx(v) === 0),
      );
      expect(squashing.map((r) => r.selectors.join(', '))).toEqual([]);
      // The dock shows the newest card from its top (showNewest); held to the dock's height, it is in view whole.
      const older = cardWith(1, lengthPx(preview()['max-height']));
      for (const height of [420, 360]) {
        const newest = Math.min(cardWith(1, lengthPx(preview()['max-height'])), cardCap(height));
        const gap = lengthPx(declared('.approval-dock', 'gap') ?? '');
        expect(older + gap + newest, `${height} tall: the dock scrolls`).toBeGreaterThan(cap(height));
        expect(newest, `${height} tall`).toBeLessThanOrEqual(cap(height));
        expect(cardWith(1, lengthPx(preview()['min-height'])), `${height} tall`).toBeLessThanOrEqual(newest);
      }
    });
  });

  it("edges a docked card as the composer's box is edged, so the two read as one block in both themes", () => {
    // The card's own edge is barely off its fill (above); beside the box's hairline the light theme's pair read as
    // two whites, one outlined and one not.
    const box = '.astryx-chat-composer > :has(.composer-text)';
    expect(declared('.approval-dock > .approval', 'border-color')).toBe(declared(box, 'border-color'));
    for (const theme of THEMES) {
      const page = token('color-background-body')[theme];
      const edge = paint(declared('.approval-dock > .approval', 'border-color') ?? '', theme, page);
      expect(edge, theme).toBe(paint(declared(box, 'border-color') ?? '', theme, page));
    }
  });

  it('says what Always allow grants under the row only under a finger, in small secondary text', () => {
    expect(declaredAtTop('.approval-grant', 'display')).toBe('none');
    const coarse = rulesOf(CSS).filter(
      (r) => r.selectors.includes('.approval-grant') && r.at.includes('@media (pointer: coarse)'),
    );
    expect(coarse.flatMap((r) => decls(r.body))).toContainEqual(['display', 'block']);
    expect(declared('.approval-grant', 'color')).toBe('var(--color-text-secondary)');
    expect(declared('.approval-grant', 'font-size')).toBe('var(--font-size-sm)');
  });

  it('names the keys on Allow once and No only where a keyboard may be, not under a finger', () => {
    // A phone's keyboard has no ⌘ or Esc, and the hints widened the two buttons so the row took a third line.
    const coarse = rulesOf(CSS).filter(
      (r) => r.selectors.includes('.approval-key') && r.at.includes('@media (pointer: coarse)'),
    );
    expect(coarse.flatMap((r) => decls(r.body))).toContainEqual(['display', 'none']);
    expect(declaredAtTop('.approval-key', 'display')).toBeUndefined();
  });

  it('folds an answered approval away at once, with no blink first', () => {
    expect(CSS).not.toMatch(/approval-blink|--quail-blink/);
    expect(ASTRYX).not.toContain('--quail-blink');
    expect(declaredAtTop('.approval-fold[data-folding]', 'animation')).toBe(
      'approval-fold var(--quail-fold) var(--quail-ease-soft) forwards',
    );
  });

  it('draws nothing as a pill but the sidebar button, the avatar, the dots, and the rings of a lab with no mark, of a tool step and of a running row', () => {
    // --radius-full keeps Astryx's value and quail's rules never read it; the desktop app's sidebar button (a Mac
    // toolbar's round button), the avatar, the dots (a Recent row's mode, an unseen reply, the turn stats' cache
    // dot, live thinking's three, the dot in a neutral step's ring, the weather and finance cards' dot for now, the
    // Assistant page's red dot while something records) and the rings (the
    // model menu's placeholder mark where a lab's logo would be, a tool step's mark on the timeline, a running
    // conversation's in Recent) are the only things drawn fully round, whichever
    // way a rule writes it.
    expect(themeValue('radius-full')).toBeUndefined();
    expect(CSS).not.toContain('--radius-full');
    const round = rulesOf(CSS)
      .filter((r) => decls(r.body).some(([p, v]) => /radius/.test(p) && /(?:^|\s)(?:50%|100%|9999px)/.test(v)))
      .flatMap((r) => r.selectors);
    expect(round).toEqual([
      '.shell-sidebar-toggle',
      '.shell-recent-dot',
      '.shell-recent-mark[data-activity="running"]',
      '.shell-recent-mark[data-activity="unseen"]',
      '.shell-avatar',
      '.thinking-dots > span',
      '.tool-ring',
      '.tool-dot',
      '.turn-stats-dot',
      '.weather-now-dot',
      '.finance-now-dot',
      '.lab-mark-none',
      '.assistant-recording-dot',
    ]);
  });

  it('rounds every control you press or choose: no pixel steps and no square corners', () => {
    // The stepped corners were clip-path polygons; none is left in either sheet.
    for (const sheet of [CSS, ASTRYX]) expect(sheet).not.toMatch(/--quail-pix-|polygon\(/);
    // The only clips left are rectangles: the screen-reader text and the egg in the nest.
    const clips = rulesOf(CSS).flatMap((r) => decls(r.body).filter(([p]) => p === 'clip-path'));
    expect(clips.length).toBeGreaterThan(0);
    for (const [, clip] of clips) expect(clip).toMatch(/^inset\(/);
    // Astryx's controls keep the corners Astryx draws: quail neither clips nor squares them.
    const rules = rulesOf(CSS);
    for (const selector of ASTRYX_ROUNDED) {
      for (const rule of rules.filter((r) => r.selectors.some((s) => naming(selector).test(s)))) {
        for (const [property, value] of decls(rule.body)) {
          const where = `${rule.selectors.join(', ')}: ${property}`;
          expect(property, where).not.toBe('clip-path');
          if (property === 'border-radius') expect(value, where).not.toBe('0');
        }
      }
    }
    // No view still asks for a pixel corner by class.
    for (const file of views(join(ROOT, 'web', 'src', 'views'))) {
      expect(readFileSync(file, 'utf8'), file).not.toMatch(/\bpix-[lms]\b/);
    }
  });

  it('rounds at the chosen sizes: pages and the chat 15.4px, cards 12.6px, controls 7px, inner parts 4.2px', () => {
    const radii: [token: string, px: number][] = [
      ['radius-page', 15.4],
      ['radius-chat', 15.4],
      ['radius-container', 12.6],
      ['radius-element', 7],
      ['radius-inner', 4.2],
      ['quail-bubble-radius', 14],
    ];
    for (const [name, px] of radii) expect(lengthPx(`var(--${name})`), name).toBeCloseTo(px, 5);
  });

  it("leaves Astryx's controls their own focus outline", () => {
    for (const selector of ASTRYX_ROUNDED) {
      const focused = rulesOf(CSS).filter((r) =>
        r.selectors.some((s) => s.includes(':focus-visible') && naming(selector).test(s)),
      );
      expect(
        focused.map((r) => r.selectors.join(', ')),
        selector,
      ).toEqual([]);
    }
  });

  it('fades arrivals in over the time the script holds them for', () => {
    expect(themeValue('quail-arrive')).toBe(`${ARRIVE_MS}ms`);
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

  it('turns an on switch the accent: 3:1 against the page, under its thumb and beside an off track', () => {
    expect(declared('.astryx-switch[data-checked]', 'background-color')).toBe('var(--quail-switch-on)');
    // Astryx paints the off track --color-background-gray, and the neutral theme points that, for a switch alone, at
    // the stronger border colour. The comparison below follows whatever the theme says.
    const base = neutralTheme.components?.switch?.base as Record<string, string> | undefined;
    const offToken = base?.['--color-background-gray'] ?? '';
    const off = token(offToken.replace(/^var\(--(.*)\)$/, '$1'));
    for (const theme of THEMES) {
      const on = token('quail-switch-on')[theme];
      // Astryx draws the on thumb with --color-background-surface, which is also what the main area is painted.
      expect(contrast(on, token('color-background-surface')[theme]), `${theme}: thumb`).toBeGreaterThanOrEqual(3);
      expect(contrast(on, token('color-background-body')[theme]), `${theme}: body`).toBeGreaterThanOrEqual(3);
      // On reads apart from off by more than the thumb's place.
      expect(contrast(on, off[theme]), `${theme}: off track`).toBeGreaterThanOrEqual(3);
    }
  });

  it('takes no press on a menu that is shutting, which would run an item twice', () => {
    // Astryx's menu items run their action on any click, with no look at whether the menu is still open.
    const item = readFileSync(
      join(ROOT, 'node_modules/@astryxdesign/core/dist/DropdownMenu/DropdownMenuItem.js'),
      'utf8',
    );
    expect(item).not.toMatch(/isOpen|:popover-open/);
    // The model menu is a popover too, so this one rule covers it as it shuts.
    expect(declaredAtTop('[popover]:not(:popover-open) > .astryx-popover', 'pointer-events')).toBe('none');
  });

  it.each(THEMES)("tags a model picker's row in the accent on its own ground, readable on any row, in %s", (theme) => {
    // The tint is laid over the surface in the tag, so the highlighted row's darker fill does not darken it.
    expect(declaredAtTop('.model-tag', 'background-color')).toBe('var(--color-background-surface)');
    const tag = composite(token('color-accent-muted')[theme], token('color-background-surface')[theme]);
    expect(contrast(paint(declaredAtTop('.model-tag', 'color') ?? '', theme, tag), tag)).toBeGreaterThanOrEqual(4.5);
  });

  it("leaves the scrolling of the composer's menu to the menu itself, so the page under it never moves", () => {
    // The menu scrolls to the highlighted row, and to its heading with a group's first row, by setting its own scroll
    // position (scrollToShow). A scroll margin on a row would only matter to scrollIntoView, which scrolled the
    // transcript under the floating menu on every keystroke.
    const menuRules = rulesOf(CSS).filter((r) => r.selectors.some((s) => /\.menu(-[\w-]+)?(?![\w-])/.test(s)));
    expect(menuRules.length).toBeGreaterThan(0);
    expect(menuRules.flatMap((r) => decls(r.body)).filter(([p]) => p.startsWith('scroll-margin'))).toEqual([]);
  });

  it('moves controls smoothly, and steps only the pixel art, whose frames must not blend', () => {
    // Stepped motion on a control reads as dropped frames. The birds, the egg and the hatch are
    // frames of pixel art: a frame between two would blur the art pixels.
    const art = ['.home-bird-hop', '.bird-pecking', '.egg-busy', '.hatch-chick', '.hatch-wobble'];
    const stepped = rulesOf(CSS)
      .filter((r) => /steps\(/.test(r.body))
      .flatMap((r) => r.selectors);
    for (const selector of stepped)
      expect(
        art.some((a) => selector.includes(a)),
        selector,
      ).toBe(true);
  });

  describe('popup motion', () => {
    // The model menu is an Astryx popover, so `.astryx-popover` is its surface. A tooltip's class is on its
    // [popover] layer itself (Astryx's useTooltip), so the layer is what plays and fades. The sidebar fold is Astryx's
    // own Web Animations clip, which quail leaves alone.
    const POPUPS = [
      '.astryx-popover',
      '.astryx-tooltip',
      '.astryx-tooltip:not(:popover-open)',
      '.astryx-dropdown-menu',
      '[popover]:not(:popover-open) > .astryx-popover',
    ];
    const COMPOSITOR = new Set(['opacity', 'transform', 'translate', 'scale']);
    const motionOf = (selector: string) =>
      rulesOf(CSS)
        .filter((r) => r.selectors.includes(selector) && !r.at.some((a) => a.includes('prefers-reduced-motion')))
        .flatMap((r) => decls(r.body))
        .filter(([p]) => /^(transition|animation)/.test(p));

    it('animates popups with transform and opacity only, on the quail curve', () => {
      expect(themeValue('quail-ease')).toBe('cubic-bezier(0.2, 0, 0, 1)');
      expect(themeValue('quail-enter')).toBe('140ms');
      expect(themeValue('quail-exit')).toBe('100ms');
      for (const selector of POPUPS) {
        for (const [property, value] of motionOf(selector)) {
          if (property === 'transition-property' || property === 'transition') {
            const named = value
              .split(',')
              .map((part) => part.trim().split(/\s+/)[0])
              .filter((name) => name !== 'display' && name !== 'overlay');
            for (const name of named) expect(COMPOSITOR.has(name), `${selector} transitions ${name}`).toBe(true);
          }
          if (property === 'transition' || property === 'animation')
            expect(value, `${selector} ${property}`).toContain('var(--quail-ease)');
          if (property === 'transition-timing-function' || property === 'animation-timing-function')
            expect(value, selector).toBe('var(--quail-ease)');
        }
      }
      // Enter: a fade, a 4px step toward the trigger and a scale from 0.98, at --quail-enter on the quail curve.
      expect(declaredAtTop('.astryx-popover', 'animation-name')).toBe('quail-pop');
      expect(declaredAtTop('.astryx-popover', 'animation-duration')).toBe('var(--quail-enter)');
      expect(declaredAtTop('.astryx-popover', 'animation-timing-function')).toBe('var(--quail-ease)');
      expect(normalized(declaredAtTop('.astryx-tooltip', 'animation') ?? '')).toBe(
        'quail-tip-wait var(--quail-tip-wait), quail-pop var(--quail-enter) var(--quail-ease) var(--quail-tip-wait) backwards',
      );
      const keyframes = CSS.match(/@keyframes quail-pop\s*\{([\s\S]*?)\n\}/)?.[1] ?? '';
      expect(keyframes).toMatch(/opacity:\s*0/);
      expect(tokenValue('spacing-1')).toBe('0.25rem');
      expect(keyframes).toMatch(/translate\(0, calc\(var\(--_astryx-layer-enter-y, -1\) \* var\(--spacing-1\)\)\)/);
      expect(keyframes).toMatch(/scale\(0\.98\)/);
      expect(
        keyframes.match(/[\w-]+(?=\s*:)/g)?.filter((p) => !COMPOSITOR.has(p) && p !== 'from' && p !== 'to'),
      ).toEqual([]);
      // Exit: a fade at --quail-exit, for a menu's surface and for a tooltip's layer.
      expect(declaredAtTop('[popover]:not(:popover-open) > .astryx-popover', 'transition')).toBe(
        'opacity var(--quail-exit) var(--quail-ease)',
      );
      expect(declaredAtTop('.astryx-tooltip:not(:popover-open)', 'opacity')).toBe('0');
      const tipExit = rulesOf(CSS)
        .filter(
          (r) =>
            r.at.join() === '@supports (overlay: auto)' && r.selectors.includes('.astryx-tooltip:not(:popover-open)'),
        )
        .flatMap((r) => decls(r.body))
        .find(([p]) => p === 'transition')?.[1];
      expect(normalized(tipExit ?? '')).toBe(
        'display var(--quail-exit) allow-discrete, overlay var(--quail-exit) allow-discrete, ' +
          'opacity var(--quail-exit) var(--quail-ease)',
      );
    });

    it('holds a tooltip back until the pointer has rested, so one never flashes up on the way to a click', () => {
      // Astryx opens a tooltip 200ms after the pointer arrives, which a move-and-click outlasts; nothing in quail can
      // pass its hook a longer delay for a Button's `tooltip`. The open layer stays hidden (unseen and unhoverable)
      // for --quail-tip-wait more, so a press in that time closes a tip that never showed.
      const hook = readFileSync(join(ROOT, 'node_modules/@astryxdesign/core/dist/Tooltip/useTooltip.js'), 'utf8');
      const astryxDelay = Number(hook.match(/\bdelay = (\d+),/)?.[1]);
      expect(astryxDelay).toBe(200);
      const tipWait = themeValue('quail-tip-wait') ?? '';
      expect(tipWait).toMatch(/^\d+ms$/);
      expect(astryxDelay + Number.parseInt(tipWait, 10)).toBeGreaterThanOrEqual(600);
      const wait = CSS.match(/@keyframes quail-tip-wait\s*\{([\s\S]*?)\n\}/)?.[1] ?? '';
      expect(wait.match(/[\w-]+(?=\s*:)/g)).toEqual(['visibility']);
      expect(wait).toMatch(/^\s*from,\s*to\s*\{\s*visibility:\s*hidden;?\s*\}\s*$/);
    });

    it('changes a control’s hover fill at once, so a pointer at its edge does not flicker it', () => {
      // Astryx fades a button's or a selector's fill over --duration-fast. A pointer resting near the edge crossed in
      // and out, starting and reversing the fade, which read as choppy. The press scale keeps its motion, and still
      // goes at once while the control's popup is open, as Astryx has it.
      expect(ASTRYX_CORE).toContain('transition-property:background-image,background-color,color,opacity,transform');
      const opens = '[aria-expanded="true"][aria-haspopup]:not([aria-haspopup="false"])';
      const expected: [string, string][] = [
        ['.astryx-button', 'opacity, transform'],
        [`.astryx-button${opens}`, 'opacity'],
        ['.astryx-selector', 'opacity, transform'],
        ['.astryx-selector:has([aria-expanded="true"])', 'opacity'],
        ['.astryx-segmented-control-item', 'none'],
      ];
      for (const [selector, properties] of expected)
        expect(normalized(declaredAtTop(selector, 'transition-property') ?? ''), selector).toBe(properties);
      expect(declared('.attachment-remove::before', 'transition')).toBeUndefined();
    });

    it('leaves the sidebar fold to Astryx: quail moves neither the sidebar nor its nav', () => {
      for (const selector of ['.astryx-app-shell-sidenav', '.astryx-side-nav'])
        expect(
          rulesOf(CSS)
            .filter((r) => r.selectors.some((s) => naming(selector).test(s)))
            .flatMap((r) => decls(r.body))
            .filter(([p]) => /^(transition|animation)/.test(p)),
          selector,
        ).toEqual([]);
    });

    it('casts a popup’s shadow on the popup itself, since a filter on the layer repaints every frame it moves', () => {
      // `filter: drop-shadow` on the [popover] layer around an animating surface is rasterised again on every frame of
      // the entrance; a box-shadow on the surface moves with it on the compositor.
      expect(declaredAtTop('[popover]:has(> .astryx-popover)', 'filter')).toBeUndefined();
      expect(declaredAtTop('.astryx-popover', 'box-shadow')).toBe('var(--quail-popover-shadow)');
    });

    it('stills them for reduced motion', () => {
      const stilled = rulesOf(CSS)
        .filter((r) => r.at.some((a) => /^@media\s*\(prefers-reduced-motion:\s*reduce\)$/.test(a)))
        .flatMap((r) => r.selectors);
      for (const selector of [
        '.astryx-popover',
        '.astryx-tooltip',
        '.astryx-dropdown-menu',
        '[popover]:not(:popover-open) > .astryx-popover',
        '.astryx-tooltip:not(:popover-open)',
      ])
        expect(stilled, selector).toContain(selector);
    });
  });

  it('draws the whole of the tick in a tick box: the dash covers both strokes of Astryx’s path', () => {
    // A dash as long as the path hides or shows all of it: Astryx's tick is two strokes, 6.7 and 3.5 units long.
    const indicator = readFileSync(
      join(ROOT, 'node_modules/@astryxdesign/core/dist/Indicator/CheckboxIndicator.js'),
      'utf8',
    );
    expect(indicator).toContain('M8.5 2.5L4 7.5L1.5 5');
    expect(Number(themeValue('quail-tick-path'))).toBeGreaterThanOrEqual(Math.hypot(4.5, 5) + Math.hypot(2.5, 2.5));
  });

  it('draws the tick boxes on the Conversations page small and fine-edged for a mouse, and centred on the title', () => {
    const box = ':is(.session-lead, .session-select) .astryx-checkbox-indicator';
    const mouse = rulesOf(CSS).filter((r) => r.selectors.includes(box));
    expect(mouse.map((r) => r.at)).toEqual([['@media (pointer: fine)']]);
    expect(declared(box, 'width')).toBe('var(--spacing-4)');
    expect(declared(box, 'height')).toBe('var(--spacing-4)');
    expect(declaredAtTop(`${box}::before`, 'inset')).toBe('1px');
    expect(declaredAtTop('.session-lead > .astryx-checkbox-input', 'height')).toBe('1lh');
  });

  it.each(THEMES)('reads accent words and ink on the accent and its tint at 4.5:1 in the %s theme', (theme) => {
    const body = token('color-background-body')[theme];
    const muted = composite(token('color-accent-muted')[theme], body);
    expect(contrast(token('color-on-accent')[theme], token('color-accent')[theme]), 'on-accent').toBeGreaterThanOrEqual(
      4.5,
    );
    expect(contrast(token('color-text-accent')[theme], muted), 'text-accent on the tint').toBeGreaterThanOrEqual(4.5);
    expect(contrast(token('color-text-primary')[theme], muted), 'ink on the tint').toBeGreaterThanOrEqual(4.5);
  });

  it.each(THEMES)('marks the match Find is on solidly, and the others faintly, in the %s theme', (theme) => {
    const fill = (name: string) => declaredAtTop(`::highlight(${name})`, 'background-color') ?? '';
    for (const ground of ['color-background-body', 'color-background-surface', 'quail-code-fill']) {
      const page = token(ground)[theme];
      const current = paint(fill('quail-find-current'), theme, page);
      const other = paint(fill('quail-find'), theme, page);
      const words = paint(declaredAtTop('::highlight(quail-find-current)', 'color') ?? '', theme, current);
      expect(contrast(words, current), `${ground}: its words`).toBeGreaterThanOrEqual(4.5);
      expect(contrast(current, page), `${ground}: on the page`).toBeGreaterThanOrEqual(4.5);
      expect(contrast(current, other), `${ground}: beside the others`).toBeGreaterThanOrEqual(4.5);
      // The others show, and no more.
      expect(contrast(other, page), `${ground}: the others`).toBeGreaterThan(1.1);
      expect(contrast(other, page), `${ground}: the others`).toBeLessThan(1.35);
    }
  });

  it.each(THEMES)('stands the selected sidebar row out from the sidebar more than a hovered one, in %s', (theme) => {
    // The rows sit on the sidebar's own fill, lighter than the chat's page.
    expect(declaredAtTop('.astryx-app-shell-sidenav', 'background-color')).toBe('var(--quail-sidebar-fill)');
    const sidebar = token('quail-sidebar-fill')[theme];
    const selected = paint(declared('.astryx-side-nav-item[data-selected]', 'background-color') ?? '', theme, sidebar);
    const hovered = paintToken('color-overlay-hover', theme, sidebar);
    expect(contrast(selected, sidebar)).toBeGreaterThan(contrast(hovered, sidebar) * 1.05);
  });

  it.each(THEMES)("stands a page's selected row out from the page more than a hovered one, in %s", (theme) => {
    // Settings' section in view and a ticked conversation sit on the chat's page, where the light theme's sel is only
    // a hair darker than the ink's hover tint: the page's rows hover with a lighter tint of their own.
    const page = token('color-background-body')[theme];
    for (const [row, selectedRow] of [
      ['.settings-nav-item', '.settings-nav-item[aria-current]'],
      ['.session-row', '.session-row[data-selected]'],
    ]) {
      const selected = paint(declared(selectedRow, 'background-color') ?? '', theme, page);
      const hovered = paint(declared(`${row}:hover`, 'background-color') ?? '', theme, page);
      expect(contrast(hovered, page), `${theme}: ${row} shows its hover`).toBeGreaterThan(1.05);
      expect(contrast(selected, page), `${theme}: ${selectedRow}`).toBeGreaterThan(contrast(hovered, page) * 1.05);
    }
  });

  /** Where disabled words and icons sit: the page, a card, code and a chip. The light sel is not one (astryx.css). */
  const DISABLED_GROUNDS = [
    'color-background-body',
    'color-background-surface',
    'quail-code-fill',
    'color-background-muted',
  ];

  it.each(THEMES)('reads disabled words and icons at 3:1 on the page, a card, code and a chip (%s)', (theme) => {
    const short = ['color-text-disabled', 'color-icon-disabled'].flatMap((name) =>
      DISABLED_GROUNDS.flatMap((ground) => {
        const under = token(ground)[theme];
        const ratio = contrast(paintToken(name, theme, under), under);
        return ratio < 3 ? [`--${name} on --${ground} ${ratio.toFixed(2)}:1`] : [];
      }),
    );
    expect(short).toEqual([]);
  });

  it('keeps the theme-color meta on Fjord’s page, in the app and in the terminal’s viewer page', () => {
    expect(THEME_COLOR).toEqual({ light: FJORD.light.page, dark: FJORD.dark.page });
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

  describe('the type', () => {
    const raw = (name: string) => themeValue(name) ?? '';
    const faces = [...FONTS.matchAll(/@font-face\s*\{([^}]*)\}/g)].map((m) => ({
      family: /font-family:\s*"([^"]+)"/.exec(m[1])?.[1],
      style: /font-style:\s*(\w+)/.exec(m[1])?.[1],
      display: /font-display:\s*(\w+)/.exec(m[1])?.[1],
      url: /src:\s*url\("([^"]+)"\) format\("woff2"\)/.exec(m[1])?.[1],
      ranged: /unicode-range:/.test(m[1]),
    }));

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
      // The interface and the messages are the system's SF Pro, so only the serif and the code face ship.
      expect([...new Set(faces.map((f) => f.family))].sort()).toEqual(['JetBrains Mono', 'Literata']);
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
      for (const family of ['literata', 'jetbrains-mono']) {
        const licence = join(ROOT, 'web', 'fonts', `OFL-${family}.txt`);
        expect(existsSync(licence), licence).toBe(true);
        expect(readFileSync(licence, 'utf8')).toContain('SIL OPEN FONT LICENSE Version 1.1');
        expect((FONT_FILES as string[]).some((f) => f.startsWith(family))).toBe(true);
      }
    });

    it("points Astryx's font tokens at SF Pro, the serif and the code face, each with a system fallback stack", () => {
      expect(raw('font-family-body')).toBe(SYSTEM_SANS);
      // The heading and the interface's own name follow the body.
      expect(resolveVars('var(--font-family-heading)')).toBe(SYSTEM_SANS);
      expect(resolveVars('var(--font-family-interface)')).toBe(SYSTEM_SANS);
      expect(raw('font-family-code')).toMatch(/^"JetBrains Mono", ui-monospace, .*monospace$/);
      expect(raw('font-family-display')).toMatch(/^"Literata", .*Georgia, serif$/);
    });

    it('sets the home greeting in Literata with a shimmer that sweeps across it, still under reduced motion', () => {
      const top = (p: string) => declaredAtTop('.home-greeting', p);
      expect(resolveVars(top('font-family') ?? '')).toMatch(/^"Literata", /);
      expect(top('background-clip')).toBe('text');
      expect(top('color')).toBe('transparent');
      expect(top('animation')).toMatch(/^quail-greeting-shimmer /);
      expect(CSS).toMatch(/@keyframes quail-greeting-shimmer\s*\{/);
      // Reduced motion: no sweep, and the words get their colour back rather than staying transparent.
      const reduced = rulesOf(CSS).find(
        (r) => r.at.includes('@media (prefers-reduced-motion: reduce)') && r.selectors.includes('.home-greeting'),
      );
      expect(Object.fromEntries(decls(reduced?.body ?? ''))).toMatchObject({
        animation: 'none',
        color: 'var(--color-text-primary)',
      });
    });

    it("gives the greeting's clipped background room for Literata's descenders without moving the layout", () => {
      // On a 1.2 line Literata's g, y and p reach about 2px below the box at 30px, and background-clip: text paints
      // nothing outside the box, so the tails were cut off. Padding grows the painted area; an equal negative margin
      // keeps the greeting where it was.
      const top = (p: string) => declaredAtTop('.home-greeting', p);
      const pad = top('padding-block') ?? '';
      expect(lengthPx(pad)).toBeGreaterThanOrEqual(3);
      expect(top('margin-block')).toBe(`calc(-1 * ${pad})`);
    });

    it("declares the serif over the whole of its weight axis, and carries the Literata project's own licence", () => {
      const literata = /@font-face\s*\{([^}]*"Literata"[^}]*)\}/.exec(FONTS)?.[1] ?? '';
      // Literata's variable file carries opsz and wght; the page uses Regular to Bold of it.
      expect(literata).toMatch(/font-weight:\s*400 700;/);
      expect(literata).toContain('url("/fonts/literata-latin-wght-normal.woff2")');
      const licence = readFileSync(join(ROOT, 'web', 'fonts', 'OFL-literata.txt'), 'utf8');
      expect(licence).toMatch(/^Copyright 2017 The Literata Project Authors/);
    });

    it('lightens the page: nothing heavier than 500', () => {
      expect(raw('font-weight-semibold')).toBe('500');
      expect(raw('font-weight-bold')).toBe('500');
      for (const [, weight] of CSS.matchAll(/font-weight:\s*(\d+)\s*;/g)) {
        expect(Number(weight)).toBeLessThanOrEqual(500);
      }
    });

    it('names the faces it replaced nowhere in the page, its build or its server: no file, stylesheet or script', () => {
      // Spelled in two parts so this file does not match itself: two earlier serifs and the greeting's old rounded face.
      const gone = new RegExp(
        [['news', 'reader'].join(''), ['bes', 'ley'].join(''), ['fred', 'oka'].join('')].join('|'),
        'i',
      );
      const named = ['web', 'scripts', join('src', 'web')]
        .flatMap((dir) =>
          filesUnder(join(ROOT, dir), (n) => /\.(ts|tsx|css|html|js|mjs|md|json|webmanifest|txt)$/.test(n)),
        )
        .filter((path) => gone.test(path) || gone.test(readFileSync(path, 'utf8')));
      expect(named.map((path) => path.slice(ROOT.length + 1))).toEqual([]);
      expect(readdirSync(join(ROOT, 'web', 'fonts')).filter((f) => gone.test(f))).toEqual([]);
    });

    it("preloads the greeting's face from its stable path, as a font the stylesheet can reuse", () => {
      const links = [...HTML.matchAll(/<link\b[^>]*>/g)].map((m) => m[0]).filter((l) => l.includes('rel="preload"'));
      // The greeting is the first thing on the home page; the interface and the messages need no file.
      expect(links.map((l) => /href="([^"]+)"/.exec(l)?.[1])).toEqual(['/fonts/literata-latin-wght-normal.woff2']);
      for (const link of links) {
        expect(link).toContain('as="font"');
        expect(link).toContain('type="font/woff2"');
        // A font fetch is always anonymous; without this the preload is fetched and then thrown away.
        expect(link).toContain('crossorigin');
      }
    });

    it('sets text fields at 16px or more on a coarse pointer, so iOS Safari does not zoom on focus', () => {
      const coarse = rulesOf(CSS).filter((r) => r.at.includes('@media (pointer: coarse)'));
      for (const field of ['input', 'textarea', 'textarea.composer-text']) {
        const size = coarse.filter((r) => r.selectors.includes(field)).flatMap((r) => decls(r.body));
        const fontSize = size.filter(([p]) => p === 'font-size').at(-1)?.[1];
        expect(fontSize, field).toBeDefined();
        expect(lengthPx(fontSize ?? ''), field).toBeGreaterThanOrEqual(16);
      }
    });
  });

  it('paints no spinner in the accent: every <Spinner> in web/src names a shade', () => {
    const bare = views(join(ROOT, 'web', 'src')).flatMap((file) =>
      [...readFileSync(file, 'utf8').matchAll(/<Spinner\b[^>]*>/g)]
        .map((m) => m[0])
        .filter((tag) => !/\bshade=/.test(tag))
        .map((tag) => `${file}: ${tag}`),
    );
    expect(bare).toEqual([]);
  });

  it('gives links outside Markdown the link colour, the same as a row title that is a button', () => {
    for (const selector of ['a.row-title', 'button.row-title', 'a.page-link']) {
      expect(declared(selector, 'color'), selector).toBe('var(--color-text-accent)');
    }
    // Every anchor outside Markdown (which has its own .md a rule) carries one of those classes.
    const anchors = views(join(ROOT, 'web', 'src', 'views')).flatMap((file) =>
      [...readFileSync(file, 'utf8').matchAll(/<a\b[^>]*>/g)].map((m) => m[0]),
    );
    expect(anchors.length).toBeGreaterThan(0);
    for (const tag of anchors) expect(tag, tag).toMatch(/className="(row-title|page-link)"/);
    // A bare `a` rule would beat the sidebar items' own colour.
    expect(CSS).not.toMatch(/(?:^|\n)a\s*[{,]/);
  });

  it("sizes the shell to the height trackViewport() writes, so a phone's keyboard does not cover the composer", () => {
    // 100dvh is Astryx's own height; iOS Safari does not shrink it for the keyboard.
    expect(declared('.astryx-app-shell', 'height')).toBe('var(--viewport-height, 100dvh)');
    const viewport = filesUnder(join(ROOT, 'web', 'src'), (n) => /\.tsx?$/.test(n))
      .map((f) => readFileSync(f, 'utf8'))
      .filter((text) => text.includes("'--viewport-height'"));
    expect(viewport.length).toBeGreaterThan(0);
  });

  it('every class a view names has a rule in app.css, so no markup is left without its look', () => {
    // Structural names the tests read (or that mark a part) and that need no rule of their own.
    const HOOKS = new Set(['code-lang', 'prompt-items']);
    const defined = new Set([...CSS.matchAll(/\.([a-z][\w-]*)/g)].map((m) => m[1]));
    const missing = views(join(ROOT, 'web', 'src', 'views')).flatMap((file) =>
      [...readFileSync(file, 'utf8').matchAll(/className="([^"]+)"/g)]
        .flatMap((m) => m[1].split(/\s+/))
        .filter((name) => !defined.has(name) && !HOOKS.has(name))
        .map((name) => `${file.split('/').pop()}: ${name}`),
    );
    expect(missing).toEqual([]);
  });

  describe('the two-sided transcript', () => {
    it.each(THEMES)("keeps the text at 7:1 on the owner's bubble and on the page (%s)", (theme) => {
      const text = FJORD[theme].ink;
      expect(contrast(text, FJORD[theme].you)).toBeGreaterThanOrEqual(7);
      expect(contrast(text, FJORD[theme].surface)).toBeGreaterThanOrEqual(7);
      expect(contrast(text, FJORD[theme].page)).toBeGreaterThanOrEqual(7);
    });

    it("fills the owner's bubble with the muted fill and rounds all four of its corners at 14px", () => {
      expect(declared('.user-bubble', 'background-color')).toBe('var(--quail-bubble-user)');
      for (const theme of THEMES) expect(token('quail-bubble-user')[theme], theme).toBe(FJORD[theme].fill);
      // One radius for every corner: the corner on the owner's side is no longer sharp.
      expect(declared('.user-bubble', 'border-radius')).toBe('var(--quail-bubble-radius)');
      expect(lengthPx('var(--quail-bubble-radius)')).toBe(14);
    });

    it("draws the owner's bubble as glass: a sheen fading down its fill and a rim of light inside its top edge", () => {
      expect(declared('.user-bubble', 'background-image')).toBe(
        'linear-gradient(var(--quail-glass-sheen), transparent)',
      );
      expect(declared('.user-bubble', 'box-shadow')).toBe('var(--quail-glass-rim-shadow)');
    });

    it.each(THEMES)("keeps the text at 7:1 on the owner's bubble under the sheen at its strongest (%s)", (theme) => {
      const lit = paint('var(--quail-glass-sheen)', theme, FJORD[theme].you);
      expect(contrast(FJORD[theme].ink, lit)).toBeGreaterThanOrEqual(7);
    });

    it("pads the owner's bubble 8px by 12px, a step inside Astryx's 12px by 16px", () => {
      expect(lengthPx(declared('.user-bubble', 'padding-block') ?? '')).toBe(8);
      expect(lengthPx(declared('.user-bubble', 'padding-inline') ?? '')).toBe(12);
    });

    it("pads the bird's speech bubble as the owner's bubble is padded", () => {
      const [block, inline] = (declared('.chirp', 'padding') ?? '').split(' ');
      expect(lengthPx(block)).toBe(lengthPx(declared('.user-bubble', 'padding-block') ?? ''));
      expect(lengthPx(inline)).toBe(lengthPx(declared('.user-bubble', 'padding-inline') ?? ''));
    });

    it("sets both sides of the chat at the message size and line, a touch heavier than the interface's words", () => {
      expect(lengthPx('var(--quail-message-size)')).toBe(14);
      expect(themeValue('quail-message-leading')).toBe('1.75');
      expect(themeValue('quail-message-weight')).toBe('450');
      // An answer's Markdown reads the message size and line through its own hooks.
      expect(declared('.assistant', '--quail-md-size')).toBe('var(--quail-message-size)');
      expect(declared('.assistant', '--quail-md-leading')).toBe('var(--quail-message-leading)');
      expect(declared('.user-bubble', 'font-size')).toBe('var(--quail-message-size)');
      expect(declared('.user-bubble', 'line-height')).toBe('var(--quail-message-leading)');
      // The theme sets every <p> from --text-body-weight, so that is re-pointed as well as the weight itself.
      for (const selector of ['.assistant', '.user-bubble']) {
        expect(declared(selector, 'font-weight'), selector).toBe('var(--quail-message-weight)');
        expect(declared(selector, '--text-body-weight'), selector).toBe('var(--quail-message-weight)');
      }
      expect(NEUTRAL_THEME_CSS).toMatch(/:where\(p\)\s*\{[^}]*font-weight:\s*var\(--text-body-weight\)/);
    });

    it('never dims the icons or the time under a message: opacity would take them under 3:1 and 4.5:1', () => {
      // Dimmed to 0.45 the icons read at 2.0:1 on the page and the time at 3.3:1 at 0.7. The contrast rules can't see
      // opacity, so it is held off here.
      const dimming = rulesOf(CSS)
        .filter((r) => decls(r.body).some(([p]) => p === 'opacity'))
        .flatMap((r) => r.selectors)
        .filter((s) => naming('.message-actions').test(s) || naming('.message-time').test(s));
      expect(dimming).toEqual([]);
    });

    it("leaves the focus ring to Astryx's :focus-visible, so a mouse click on Copy leaves no ring", () => {
      const rings = rulesOf(CSS)
        .filter((r) => r.selectors.some((s) => /copy-button|message-action/.test(s)))
        .filter((r) => decls(r.body).some(([p]) => p.startsWith('outline')));
      expect(rings.map((r) => r.selectors.join(', '))).toEqual([]);
      expect(ASTRYX_CORE).toMatch(/:focus-visible\{--_focus-outline:var\(--focus-outline-width\)/);
      expect(ASTRYX_CORE).not.toMatch(/:focus\{--_focus-outline:/);
    });

    it('tells plan steps apart by more than colour: a done one is struck through', () => {
      // WCAG 1.4.1: the success colour alone would not say a step is done.
      expect(declared('.step-done .mark-line-text', 'text-decoration')).toBe('line-through');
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
        .flatMap((r) => r.selectors)
        // A tool card's description and notes are prose too, in a box of their own.
        .filter((s) => !s.startsWith('.card-'));

    it('leaves code blocks, tables and rules the whole column, since they read across', () => {
      // A whole list or quote is never capped: a code block inside it would be cut short with it.
      expect(capped().sort()).toEqual(
        [...PROSE, ...HOLDERS.map((h) => `${h}${NOTHING_WIDE}`)].map((b) => `.assistant .md > ${b}`).sort(),
      );
    });

    it('gives an answer the whole column, so its code blocks are not held to the prose measure', () => {
      // Astryx's ChatMessage lines an assistant's children up at the start (align-items: flex-start), so an answer
      // sized to its content stopped at its widest paragraph, 70ch, and every code block in it with it.
      expect(declared('.assistant', 'inline-size')).toBe('100%');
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
      const holders = [...md.matchAll(/<(li|blockquote)\b[^>]*>(.*?)<\/\1>/gs)].map((m) => m[2]);
      // The classes the rules leave uncapped are the ones Markdown gives a code block and a table.
      const wide = [...NOTHING_WIDE.matchAll(/\.([\w-]+)/g)].map((m) => m[1]);
      const holdsWide = (html: string) => wide.some((c) => new RegExp(`class="${c}"`).test(html));
      // "Run this:" with its code block, "Then read…", the item holding a table, the quote holding code.
      expect(holders.map(holdsWide)).toEqual([true, false, true, true]);
    });
  });
});

describe("the mode's colour", () => {
  const SEND = '.astryx-chat-send-button[data-variant="primary"]';

  it('comes from one rule for each mode, which sets nothing else, so an approval docked there keeps its plum', () => {
    for (const mode of ['chat', 'code', 'work', 'ask']) {
      const rules = rulesOf(CSS).filter((r) => r.selectors.some((s) => s.includes(`[data-mode="${mode}"]`)));
      expect(rules.map((r) => [r.selectors, decls(r.body)])).toEqual([
        [[`[data-mode="${mode}"]`], [['--quail-mode', `var(--quail-mode-${mode})`]]],
      ]);
    }
    // Only these take it. A button of a card in the dock is an Astryx button, and none of these names one.
    const readers = rulesOf(CSS)
      .filter((r) => r.body.includes('var(--quail-mode,'))
      .flatMap((r) => r.selectors);
    expect(readers).toEqual([
      '.shell-recent-dot',
      '.session-mode',
      '.exchange-divider::before',
      '.exchange-divider::after',
      '.astryx-chat-composer > :has(.composer-text[data-keyboard-focus])',
      '.astryx-chat-composer > :has(.composer-drop)',
      SEND,
      '.astryx-chat-send-button[aria-disabled="true"]',
      '.home .composer-pick.mode-pick',
      '.home .composer-pick.mode-pick:hover',
      '.mode-icon',
    ]);
  });

  it.each(THEMES)('reads the arrow on Send at 4.5:1 at rest, hovered and pressed in every mode, in %s', (theme) => {
    // Astryx lays its hover and press over the fill; the theme's press is a solid that would hide the fill and leave a
    // white arrow on pale grey.
    const box = token('quail-composer-fill')[theme];
    const pressed = declaredAtTop(SEND, '--color-overlay-pressed') ?? 'var(--color-overlay-pressed)';
    for (const [mode, vars] of MODE_VARS) {
      const rest = paint(declaredAtTop(SEND, 'background-color') ?? '', theme, box, vars);
      const states = {
        rest,
        hovered: paint('var(--color-overlay-hover)', theme, rest),
        down: paint(pressed, theme, rest),
      };
      for (const [state, fill] of Object.entries(states)) {
        const ratio = contrast(token('color-on-accent')[theme], fill);
        expect(ratio, `${mode} ${state}`).toBeGreaterThanOrEqual(4.5);
      }
      for (const ground of [box, token('color-background-body')[theme]]) {
        expect(contrast(rest, ground), `${mode} on ${ground}`).toBeGreaterThanOrEqual(3);
      }
    }
  });

  it('leaves Stop its neutral fill: Astryx draws Send as a primary button and Stop as a secondary one', () => {
    const drawn = (isStopShown: boolean) =>
      renderToStaticMarkup(createElement(ChatSendButton, { isStopShown, isDisabled: false }));
    expect(drawn(false)).toContain('data-variant="primary"');
    expect(drawn(true)).toContain('data-variant="secondary"');
    expect(declared('.astryx-chat-send-button', 'background-color')).toBeUndefined();
  });

  it.each(THEMES)(
    "reads the Mode picker's word in its colour at 4.5:1 at rest and under the pointer, in %s",
    (theme) => {
      const pick = '.home .composer-pick.mode-pick';
      const box = token('quail-composer-fill')[theme];
      for (const [mode, vars] of MODE_VARS) {
        const hovered = paint(declared(`${pick}:hover`, 'background-color') ?? '', theme, box, vars);
        for (const ground of [box, hovered]) {
          const word = paint(declaredAtTop(pick, 'color') ?? '', theme, ground, vars);
          expect(contrast(word, ground), `${mode} on ${ground}`).toBeGreaterThanOrEqual(4.5);
        }
      }
    },
  );

  it("tints an exchange's hairlines, and keeps its time muted", () => {
    expect(declared('.exchange-divider', 'color')).toBe('var(--color-text-secondary)');
    for (const theme of THEMES) {
      const page = token('color-background-body')[theme];
      const line = (declared('.exchange-divider::before', 'border-block-start') ?? '').replace('1px solid ', '');
      const plain = paint('var(--color-border)', theme, page);
      for (const [mode, vars] of MODE_VARS) {
        const tinted = paint(line, theme, page, vars);
        expect(tinted, mode).not.toBe(plain);
        // Still a hairline: fainter than the mode's own colour, which marks what can be pressed.
        expect(contrast(tinted, page), mode).toBeLessThan(contrast(paint(MODE_ACCENT, theme, page, vars), page));
      }
    }
  });
});

describe('the surfaces and the one column', () => {
  it('draws no line between the sidebar and the main area', () => {
    for (const r of rulesOf(CSS).filter((r) => r.selectors.some((s) => s.includes('.astryx-app-shell-sidenav')))) {
      for (const [p, value] of decls(r.body)) {
        if (p === 'border-inline-end') expect(value, r.selectors.join(',')).toBe('none');
      }
    }
  });

  it("sets the sidebar's rows, and Recent's panel beside the rail, 3px under the body text: 11px", () => {
    for (const selector of ['.astryx-side-nav', '.shell-recent-panel']) {
      const size = declared(selector, 'font-size') ?? '';
      expect(lengthPx(size), selector).toBe(lengthPx('var(--text-body-size)') - 3);
      expect(lengthPx(size), selector).toBe(11);
    }
  });

  it.each(THEMES)('paints the sidebar lighter than the chat, in %s', (theme) => {
    const sidebar = token('quail-sidebar-fill')[theme];
    const chat = token('color-background-body')[theme];
    expect(luminance(sidebar), `${sidebar} over ${chat}`).toBeGreaterThan(luminance(chat));
  });

  it('keeps the sidebar solid in a browser, which has only the page behind it', () => {
    // At 78% over the page, the sidebar came out darker than the chat.
    expect(declaredAtTop('.astryx-app-shell-sidenav', 'background-color')).toBe('var(--quail-sidebar-fill)');
    expect(declaredAtTop('.astryx-app-shell-sidenav', 'backdrop-filter')).toBeUndefined();
  });

  /**
   * The window's HUD material (electron/windows.ts), as measured on the development Mac over a white and a black
   * window: it shows `base + through × behind`. The sidebar material it replaced let only 18% through in dark mode, so
   * the sidebar fill at 78% over it left about 4% of the desktop showing, which read as a solid sidebar.
   */
  const HUD: Record<Theme, { base: number; through: number }> = {
    dark: { base: 20, through: 0.557 },
    light: { base: 113, through: 0.478 },
  };

  /** The sidebar's colour over the HUD material in front of a grey desktop of `behind` (0 to 255). */
  const glassOver = (glass: string, theme: Theme, behind: number): string => {
    const level = Math.round(HUD[theme].base + HUD[theme].through * behind);
    return paint(glass, theme, `#${level.toString(16).padStart(2, '0').repeat(3)}`);
  };

  it('reads the words and buttons over a picture at 4.5:1, on a white one, at rest and pointed at', () => {
    const ink = paint('var(--quail-picture-ink)', 'light', '#ffffff');
    const caption = paint(declaredAtTop('.picture-caption', 'background-color') ?? '', 'light', '#ffffff');
    expect(contrast(ink, caption)).toBeGreaterThanOrEqual(4.5);
    for (const state of ['', ':hover']) {
      const fill = declaredAtTop(`.picture-caption .picture-deed.astryx-button${state}`, 'background-image') ?? '';
      const [from, to] = args(fill).slice(-2);
      expect(from).toBe(to);
      expect(contrast(ink, paint(from, 'light', caption)), state || 'at rest').toBeGreaterThanOrEqual(4.5);
    }
  });

  it('frosts the sidebar in the Quail app once, as an image', () => {
    // Painted once, as an image: Astryx's nav and its sticky header and foot inherit the background colour, so a
    // translucent colour there was laid down again under each of them, and the header and foot came out darker.
    const selector = ':root[data-title-bar="hidden"] .astryx-app-shell-sidenav';
    expect(declared(selector, 'background-color')).toBe('transparent');
    const image = declared(selector, 'background-image') ?? '';
    expect(image).toContain('linear-gradient(var(--quail-sidebar-glass), var(--quail-sidebar-glass))');
    expect(image.match(/--quail-sidebar-glass/g)).toHaveLength(2);
  });

  it('keeps the dark sidebar close to the chat: nearer than the surface colour, and its glass never under the page', () => {
    const page = luminance(FJORD.dark.page);
    const fill = luminance(token('quail-sidebar-fill').dark);
    expect(fill - page).toBeLessThan((luminance(FJORD.dark.surface) - page) * 0.6);
    // The glass the author found too light, over the same desktops.
    const FORMER_GLASS = '#0c21219b';
    for (const behind of [0, 128, 255]) {
      const shown = luminance(glassOver('var(--quail-sidebar-glass)', 'dark', behind));
      expect(shown, `over ${behind}`).toBeLessThan(luminance(glassOver(FORMER_GLASS, 'dark', behind)));
      expect(shown, `over ${behind}`).toBeGreaterThanOrEqual(page);
    }
  });

  describe("the pages' colours in the sidebar", () => {
    const PAGES = ['home', 'sessions', 'projects', 'money', 'assistant', 'pictures', 'extensions'];
    const ROW = '.astryx-side-nav-item[data-page]';
    /** Everything a sidebar row sits on: a browser's fill, the drawer's and the panel's, and the app's glass. */
    const grounds = (theme: Theme): [string, string][] => [
      ['the fill', token('quail-sidebar-fill')[theme]],
      ['the surface', token('color-background-surface')[theme]],
      ...[0, 128, 255].map((behind): [string, string] => [
        `glass over ${behind}`,
        glassOver('var(--quail-sidebar-glass)', theme, behind),
      ]),
    ];

    it('gives each page its token, by one rule', () => {
      for (const page of PAGES) {
        const rules = rulesOf(CSS).filter((r) => r.selectors.some((s) => s.includes(`[data-page="${page}"]`)));
        expect(rules.map((r) => decls(r.body))).toEqual([[['--quail-page', `var(--quail-page-${page})`]]]);
      }
    });

    it.each(THEMES)('draws each icon at 3:1 and the words at 4.5:1, at rest and selected, in %s', (theme) => {
      for (const page of PAGES) {
        const vars = { 'quail-page': `var(--quail-page-${page})` };
        for (const [name, ground] of grounds(theme)) {
          const tint = paint(declared(`${ROW}[data-selected]`, 'background-color') ?? '', theme, ground, vars);
          for (const under of [ground, tint]) {
            const icon = paint(
              declared(':where(.astryx-side-nav-item)[data-page] > .astryx-icon', 'color') ?? '',
              theme,
              under,
              vars,
            );
            expect(contrast(icon, under), `${page} on ${name}`).toBeGreaterThanOrEqual(3);
          }
          expect(contrast(token('color-text-primary')[theme], tint), `words on ${name}`).toBeGreaterThanOrEqual(4.5);
        }
        // The selected row stands out more than a hovered one.
        const fill = token('quail-sidebar-fill')[theme];
        const selected = paint(declared(`${ROW}[data-selected]`, 'background-color') ?? '', theme, fill, vars);
        const hovered = paintToken('color-overlay-hover', theme, fill);
        expect(contrast(selected, fill), page).toBeGreaterThan(contrast(hovered, fill) * 1.05);
      }
    });

    it.each(THEMES)(
      "writes the Money page's days at 4.5:1 on every step, each deeper than the last, in %s",
      (theme) => {
        const surface = token('color-background-surface')[theme];
        const steps = [0, 1, 2, 3, 4, 5].map((step) => {
          const selector = `.money [data-step="${step}"]`;
          const fill = paint(declared(selector, 'background-color') ?? '', theme, surface);
          const ink = paint(declared(selector, 'color') ?? 'var(--color-text-primary)', theme, fill);
          expect(contrast(ink, fill), `${step}`).toBeGreaterThanOrEqual(4.5);
          return contrast(fill, surface);
        });
        expect(steps.slice(1)).toEqual([...steps.slice(1)].sort((a, b) => a - b));
      },
    );

    it('stacks the parts of an import with room between them, as other parts of the Money page', () => {
      for (const property of ['display', 'grid-template-columns', 'gap']) {
        const stack = declaredAtTop('.money-stack', property);
        expect(stack, property).toBeDefined();
        for (const part of ['.money-import-results', '.money-import-part'])
          expect(declaredAtTop(part, property), `${part} ${property}`).toBe(stack);
      }
    });

    it.each(THEMES)("draws the Money page's lines at 3:1 on the surface, in %s", (theme) => {
      for (const name of ['quail-chart-line', 'quail-chart-before', 'quail-chart-1'])
        expect(contrast(token(name)[theme], token('color-background-surface')[theme]), name).toBeGreaterThanOrEqual(3);
    });

    it.each(THEMES)("draws a Recent row's dot at 3:1, on the sidebar and on the open row, in %s", (theme) => {
      const dot = declared('.shell-recent-dot', 'background-color') ?? '';
      const open = declared('.astryx-side-nav-item[data-selected]', 'background-color') ?? '';
      for (const [mode, vars] of MODE_VARS.filter(([m]) => m !== 'no mode')) {
        for (const [name, ground] of grounds(theme)) {
          for (const under of [ground, paint(open, theme, ground)]) {
            expect(contrast(paint(dot, theme, under, vars), under), `${mode} on ${name}`).toBeGreaterThanOrEqual(3);
          }
        }
      }
      // With no mode there is no dot, only its room.
      const fill = token('quail-sidebar-fill')[theme];
      expect(paint(dot, theme, fill)).toBe(fill);
    });

    it.each(THEMES)("stands a page's icon, its nest and what an empty page says on its tint, in %s", (theme) => {
      const page = token('color-background-body')[theme];
      const fills = ['.page-tile', '[data-page] .empty-state > .nest-sm', '[data-page] .nest-button:has(> .nest-hint)'];
      for (const name of PAGES) {
        const vars = { 'quail-page': `var(--quail-page-${name})` };
        for (const selector of fills) {
          const tint = paint(declared(selector, 'background-color') ?? '', theme, page, vars);
          expect(tint, selector).not.toBe(page);
          expect(contrast(paint(declared('.page-tile', 'color') ?? '', theme, tint, vars), tint)).toBeGreaterThan(3);
          expect(contrast(token('color-text-secondary')[theme], tint), selector).toBeGreaterThanOrEqual(4.5);
        }
      }
    });
  });

  it("tints the Liquid Glass panel with the sidebar's own glass, in both themes", () => {
    const hex = (tint: readonly number[]) =>
      `#${tint
        .map((c) =>
          Math.round(c * 255)
            .toString(16)
            .padStart(2, '0'),
        )
        .join('')}`;
    expect({ light: hex(glassTints().tintLight), dark: hex(glassTints().tintDark) }).toEqual(
      token('quail-sidebar-glass'),
    );
  });

  it('lays a sheen down the sidebar and a hairline of light on its edge with the chat, so it reads as glass', () => {
    const selector = ':root[data-title-bar="hidden"] .astryx-app-shell-sidenav';
    expect(declared(selector, 'background-image')).toMatch(
      /^linear-gradient\(var\(--quail-sidebar-sheen\), transparent\)/,
    );
    expect(declared(selector, 'box-shadow')).toBe('inset -1px 0 0 var(--quail-sidebar-edge)');
  });

  it("draws the margin around the Liquid Glass panel at the add-on's inset and radius, and leaves the panel clear", () => {
    const root = ':root[data-glass="native"]';
    expect(lengthPx(declared(root, '--quail-glass-inset') ?? '')).toBe(SIDEBAR_GLASS.inset);
    expect(lengthPx(declared(root, '--quail-glass-radius') ?? '')).toBe(SIDEBAR_GLASS.radius);
    const column = `${root} .astryx-app-shell-sidenav`;
    // The page paints nothing over the panel, or the glass under it would not show.
    expect(declared(column, 'background-image')).toBe('none');
    expect(declared(column, 'box-shadow')).toBe('none');
    const margin = `${column}::before`;
    expect(declared(margin, 'inset')).toBe('var(--quail-glass-inset)');
    expect(declared(margin, 'border-radius')).toBe('var(--quail-glass-radius)');
    expect(declared(margin, 'box-shadow')).toContain('var(--quail-chat-fill)');
  });

  it('paints the chat fill as the page colour, so no surface on the body drifts from the chat', () => {
    expect(tokenValue('quail-chat-fill')).toBe('var(--color-background-body)');
    for (const theme of THEMES) expect(token('color-background-body')[theme], theme).toBe(FJORD[theme].page);
  });

  it.each(THEMES)('reads secondary and primary text on the chat fill at 4.5:1, in %s', (theme) => {
    const chat = token('color-background-body')[theme];
    for (const name of ['color-text-secondary', 'color-text-primary']) {
      expect(contrast(token(name)[theme], chat), `${name} on ${chat}`).toBeGreaterThanOrEqual(4.5);
    }
  });

  it('paints the main area with the chat fill in a browser as in the Quail app, at the least specificity', () => {
    // Astryx's elevated shell paints the main area with the surface colour; only the Quail app sets data-title-bar,
    // so a rule gated on it left a browser's chat lighter than its sidebar and the composer sunk into it.
    const painted = rulesOf(CSS).filter(
      (r) => r.selectors.some((s) => s.includes('[role="main"]')) && declared(r.selectors[0], 'background-color'),
    );
    expect(painted.map((r) => r.selectors)).toEqual([[':where(.astryx-app-shell) [role="main"]']]);
    expect(declaredAtTop(':where(.astryx-app-shell) [role="main"]', 'background-color')).toBe('var(--quail-chat-fill)');
    // What sticks over the main area while it scrolls is painted in the same fill, so it has no second tone.
    for (const selector of ['.settings-narrow .settings-tools', '.session-select', '.conversation::before']) {
      const paints = `${declared(selector, 'background-color') ?? ''} ${declared(selector, 'background-image') ?? ''}`;
      expect(paints, selector).toContain('var(--quail-chat-fill)');
      expect(paints, selector).not.toContain('--color-background-surface');
    }
  });

  it('gives the folded rail one fill from its header down, and no line beside it', () => {
    const rail = rulesOf(CSS).filter((r) => r.selectors.some((s) => s.includes(':has(.shell-heading > :only-child)')));
    expect(rail.length).toBeGreaterThan(0);
    for (const r of rail) {
      for (const [p, v] of decls(r.body)) {
        expect(p, `${r.selectors.join(',')} ${p}: ${v}`).not.toMatch(/^(background|box-shadow|border)/);
      }
    }
  });

  it('spaces the corner controls 14px apart', () => {
    expect(lengthPx(declared('.chat-corner', 'gap') ?? '')).toBe(14);
  });

  it("cuts the top bar's folder and title each with its own …, the folder at two fifths of the line", () => {
    // The folder never grows and stops at two fifths, so a long one leaves the title room to show its start.
    // The line is the room the heading has: as wide as its words only, "alpha / x" cut the folder to "a…".
    expect(declared('.chat-heading', 'flex')).toBe('1');
    expect(declared('.chat-title', 'flex')).toBe('1');
    expect(declared('.chat-title', 'display')).toBe('flex');
    expect(declared('.chat-folder', 'flex')).toBe('none');
    expect(declared('.chat-folder', 'max-inline-size')).toBe('calc(100% * 2 / 5)');
    expect(declared('.chat-slash', 'flex')).toBe('none');
    for (const part of ['.chat-folder', '.chat-name']) {
      expect(declared(part, 'min-width'), part).toBe('0');
      expect(declared(part, 'overflow'), part).toBe('hidden');
      expect(declared(part, 'text-overflow'), part).toBe('ellipsis');
    }
    expect(declared('.chat-title', 'white-space')).toBe('nowrap');
    expect(declared('.chat-name', 'flex')).toBeUndefined();
  });

  it("opens what the rail opens 8px off the rail's edge: Recent's panel and the foot's menus alike", () => {
    const vars = {
      'quail-rail-width': declared(':root', '--quail-rail-width') ?? '',
      'quail-rail-clear': declared(':root', '--quail-rail-clear') ?? '',
    };
    const rail = lengthPx('var(--quail-rail-width)', vars);
    // The rail's icons are Astryx's large size, centred; what one opens starts from the icon's end.
    const iconEnd = (rail + lengthPx('var(--size-element-lg)')) / 2;
    const panel = lengthPx(declared('.shell-recent-panel', 'margin-inline-start') ?? '', vars);
    // A DropdownMenu stands 4px off its button already (Astryx's offset); the margin adds the rest.
    // The margin is the menu's surface's, the popover that holds it: on the menu itself it pushed only the rows in.
    const menu = lengthPx('var(--spacing-1)') + lengthPx(declared(RAIL_MENU, 'margin-inline-start') ?? '', vars);
    expect(declared('.shell-rail-menu', 'margin-inline-start')).toBeUndefined();
    expect(rail).toBe(60);
    expect(iconEnd + panel).toBe(rail + 8);
    expect(iconEnd + menu).toBe(rail + 8);
  });

  it('starts the conversation title as far off the sidebar as a page title', () => {
    const besideSidebar = '[role="main"]:is(.astryx-app-shell-sidenav ~ * *)';
    const page = declared(`${besideSidebar} .page-frame`, 'margin-inline-start') ?? '';
    const corner = declared(`${besideSidebar} .chat-corner`, 'padding-inline-start') ?? '';
    expect(lengthPx(corner)).toBe(16);
    expect(lengthPx(corner)).toBe(lengthPx(page));
  });

  it('runs the panes beside the transcript to the window edges, with no frame, and keeps the text off the edge', () => {
    // The main area pads 16px (Shell's contentPadding); the column reaches through it at the top, end and bottom.
    const side = (property: string) => declaredAtTop('.conversation-side', property);
    expect(side('margin-block')).toBe('calc(-1 * var(--spacing-4))');
    expect(side('margin-inline')).toBe('0 calc(-1 * var(--spacing-4))');
    expect(lengthPx(side('padding') ?? '')).toBe(0);
    expect(lengthPx(side('gap') ?? '')).toBe(0);
    for (const pane of ['.conversation-side > .view3d', '.conversation-side > .terminal-pane']) {
      expect(declaredAtTop(pane, 'border'), pane).toBe('0');
      expect(lengthPx(declaredAtTop(pane, 'border-radius') ?? ''), pane).toBe(0);
    }
    // Under the transcript it reaches the start, end and bottom edges instead.
    const stacked = '.conversation-row.stacked > .conversation-side';
    expect(declaredAtTop(stacked, 'margin-block')).toBe('0 calc(-1 * var(--spacing-4))');
    expect(declaredAtTop(stacked, 'margin-inline')).toBe('calc(-1 * var(--spacing-4))');
    // The emulator's first column and its cursor sit a step in from the pane's edge.
    expect(declared('.terminal-screen', 'padding')).toBe('var(--spacing-1) var(--spacing-2)');
  });

  it('leaves room for a whole focus ring in a side pane, which cuts what is drawn past its edges', () => {
    const ring = lengthPx('var(--focus-outline-width)') + lengthPx('var(--focus-outline-offset)');
    expect(ring).toBe(5);
    // The bars at a pane's top, whose first padding is over their buttons.
    for (const bar of ['.terminal-bar', '.diff-bar', '.view3d-bar'])
      expect(lengthPx(declaredAtTop(bar, 'padding')?.split(' ')[0] ?? ''), bar).toBeGreaterThanOrEqual(ring);
    expect(lengthPx(declaredAtTop('.mockups-bar', 'padding-block-start') ?? '')).toBeGreaterThanOrEqual(ring);
    // On a phone the column scrolls, and Tab brings a control only as far in as its margin says.
    const controls = '.conversation-side :is(button, input)';
    expect(lengthPx(declaredAtTop(controls, 'scroll-margin-block') ?? '')).toBeGreaterThanOrEqual(ring);
    // What runs from edge to edge keeps its ring inside.
    for (const row of ['.diff-file-head:focus-visible', '.diff-lines:focus-visible'])
      expect(lengthPx(declaredAtTop(row, 'outline-offset') ?? ''), row).toBe(-lengthPx('var(--focus-outline-width)'));
  });

  it("keeps the image viewer's zoom inside the dialog when the text is large", () => {
    // Actual size goes under the rest, which fits one row of a 375px phone at 200%: the dialog is 311px wide there and
    // pads 32px. Its buttons are a finger's size whatever the text's, the spacing doubles.
    expect(declaredAtTop('.viewer-zoom', 'flex-wrap')).toBe('wrap');
    const twice = (value: string | undefined) =>
      lengthPx((value ?? '').replaceAll(/var\(--spacing-[\d-]+\)/g, (step) => `${2 * lengthPx(step)}px`));
    const button = twice(declared('.viewer-zoom button', 'min-inline-size'));
    const label = twice(declaredAtTop('.viewer-zoom-label', 'min-inline-size'));
    const gap = twice(declaredAtTop('.viewer-zoom', 'gap'));
    expect(2 * button + label + 2 * gap).toBeLessThanOrEqual(311 - 2 * 32);
  });

  it.each(THEMES)('stands the composer off the chat by its lighter fill and a hairline, in %s', (theme) => {
    const composer = token('quail-composer-fill')[theme];
    const chat = token('color-background-body')[theme];
    expect(luminance(composer), `${composer} over ${chat}`).toBeGreaterThan(luminance(chat));
    const border = token('quail-composer-border')[theme];
    expect(border, 'the hairline is not the fill').not.toBe(composer);
    expect(contrast(border, composer), `${border} on ${composer}`).toBeGreaterThan(1.05);
  });

  describe('the two fills: code and panes of output, then chips and controls', () => {
    /** What is code or shows output, on the code colour, a step off the page and darker than the muted fill in dark. */
    const CODE = [
      '.code-block',
      '.command-output .code-block',
      '.code',
      '.md :not(pre) > code',
      '.approval-preview',
      '.terminal-pane',
      '.conversation-side > .terminal-pane',
      '.diff-pane',
      '.diff-file-head',
      '.mockups-pane',
      '.mockup-compare',
      '.view3d',
      '.tool-image-blank',
      '.tool-image-missing',
    ];
    /** Chips and controls, on the muted fill, as Astryx's secondary buttons, dropdown triggers and badges are. */
    const FILL = [
      '.astryx-toggle-button.chip[aria-pressed="false"]',
      '.composer-pick',
      '.tool-label',
      '.tool-more',
      '.turn-stats-card',
      '.attachment-name',
      // Screenshot…'s thumbnail tile, the blank of a window macOS gave no picture of (ScreenshotPicker).
      '.shot-thumb',
      '.queued-edit',
      '.session-quote',
      'button.talk-speaking',
      // The weather card's range bars: the track the warm fill runs along, as a chip sits on the surface.
      '.weather-bar',
      // A day of the Money page's calendar on which nothing was spent.
      '.money [data-step="0"]',
      // A picture's box while there is none in it, and the picture to edit, a control among the box's choices.
      '.picture-frame',
      '.picture-source',
    ];

    it('paints code and output in the code colour and chips in the muted fill, which differ', () => {
      for (const selector of CODE) {
        expect(declared(selector, 'background-color'), selector).toBe('var(--quail-code-fill)');
      }
      for (const selector of FILL) {
        expect(declared(selector, 'background-color'), selector).toBe('var(--color-background-muted)');
      }
      // Nothing else in app.css reads the muted fill as a background: a new reader is one of the two on purpose.
      const readers = rulesOf(CSS)
        .filter((r) =>
          decls(r.body).some(([p, v]) => p === 'background-color' && v === 'var(--color-background-muted)'),
        )
        .flatMap((r) => r.selectors);
      expect(readers.sort()).toEqual([...FILL].sort());
      // The map's land is a drawing of a tool's output, on the code colour too.
      expect(declared('.map', '--map-land')).toContain('var(--quail-code-fill)');
      for (const theme of THEMES) {
        expect(token('quail-code-fill')[theme]).not.toBe(token('color-background-muted')[theme]);
      }
    });

    it("paints the terminal's canvas in its pane's code colour, so the grid has no second ground", () => {
      for (const theme of THEMES) expect(terminalColors(theme).background, theme).toBe(token('quail-code-fill')[theme]);
    });

    it('dims the dark map without tinting it toward a brown page', () => {
      expect(declared('.map', '--map-tile-dark')).toMatch(/^invert\(1\) hue-rotate\(180deg\)/);
      expect(declared('.map', '--map-tile-dark')).not.toMatch(/sepia/);
    });
  });

  describe('the depth: outlined, hairlines and no shadows', () => {
    it('casts no shadow under a card, the bubbles or a code block, and only its own soft one under the composer', () => {
      // The composer's box draws only the glass's rim at rest, on home too, in place of the ring Astryx draws on focus
      // with a box-shadow of its own. A conversation's composer floats over the transcript, and that one box (joined
      // to a docked card or not) casts the composer's own soft shadow, a token, the author's one exception to the
      // outlined depth.
      const box = '.astryx-chat-composer > :has(.composer-text)';
      expect(declaredAtTop(box, 'box-shadow')).toBe('var(--quail-glass-rim-shadow)');
      expect(declared(`.home ${box}`, 'box-shadow')).toBeUndefined();
      expect(declaredAtTop(`.dock ${box}`, 'box-shadow')).toBe(
        'var(--quail-glass-rim-shadow), var(--quail-composer-shadow)',
      );
      const casting = rulesOf(CSS)
        .filter((r) => decls(r.body).some(([p, v]) => p === 'box-shadow' && v.includes('var(--quail-composer-shadow)')))
        .flatMap((r) => r.selectors);
      expect(casting).toEqual([
        `.dock ${box}`,
        `.dock:not(:has(> .composer > .queued, .attachment-drawer)) > .approval-dock + .composer ${box.replace(':has', ':where(div):has')}`,
      ]);
      // The glass's rim is a line of light inside the top edge: no offset to the side, no blur, nothing cast outside.
      expect(tokenValue('quail-glass-rim-shadow')).toBe('inset 0 1px 0 var(--quail-glass-rim)');
      expect(declared('.user-bubble', 'box-shadow')).toBe('var(--quail-glass-rim-shadow)');
      // At rest: a ring that marks a state (the bubble being edited) is not a shadow.
      for (const selector of [
        '.suggestion-chips .astryx-button',
        '.assistant',
        '.code-block',
        '.command-output',
        '.command-output .code-block',
      ]) {
        expect(declared(selector, 'box-shadow'), selector).toBeUndefined();
      }
      // No token is left for the raised composer or the lifted tiles.
      for (const gone of ['quail-composer-raise', 'quail-tile-shadow']) expect(themeValue(gone), gone).toBeUndefined();
    });

    it.each(THEMES)(
      "stands inline code off quail's tinted turn by its edge, where its fill all but vanishes (%s)",
      (theme) => {
        const page = paint('var(--quail-chat-fill)', theme, token('color-background-body')[theme]);
        const band = paint(declaredAtTop('.turn-band', 'background-color') ?? '', theme, page);
        const code = '.md :not(pre) > code';
        const fill = paint(declared(code, 'background-color') ?? '', theme, band);
        // The edge is the hairline where there is one, and otherwise only the fill shows where the box ends.
        const line = declared(code, 'border')?.match(/^1px solid (.+)$/)?.[1];
        const edge = line ? paint(line, theme, band) : fill;
        for (const [ground, colour] of [
          ['the tint', band],
          ['the page', page],
        ]) {
          expect(contrast(edge, colour), `${theme}: inline code's edge on ${ground}`).toBeGreaterThan(1.1);
        }
        // What the hairline is for: on the dark tint the code colour is within 1.05:1 of it.
        if (theme === 'dark') expect(contrast(fill, band)).toBeLessThan(1.05);
      },
    );

    it.each(THEMES)("draws the edge of what the rail opens over the page and quail's turn (%s)", (theme) => {
      const page = token('color-background-body')[theme];
      const band = paint(declaredAtTop('.turn-band', 'background-color') ?? '', theme, page);
      // Recent's panel, and the surface that holds the account's and the gear's menus, which open beside it alike.
      for (const surfaceOf of ['.shell-recent-panel', RAIL_MENU]) {
        const line = declaredAtTop(surfaceOf, 'border')?.match(/^1px solid (.+)$/)?.[1];
        if (!line) throw new Error(`${surfaceOf} draws no hairline`);
        // Each is a popover: its surface, one step off the dark page, and the menus' shadow, which barely shows there.
        const surface = token('color-background-popover')[theme];
        for (const [ground, colour] of [
          ['its own surface', surface],
          ['the page', page],
          ['the tint', band],
        ]) {
          expect(
            contrast(paint(line, theme, colour), colour),
            `${theme}: ${surfaceOf}'s edge on ${ground}`,
          ).toBeGreaterThan(1.1);
        }
      }
    });

    it('keeps the shadows of what floats: menus, popovers and tooltips', () => {
      expect(declaredAtTop('.astryx-popover', 'box-shadow')).toBe('var(--quail-popover-shadow)');
      expect(declaredAtTop('.menu-lift', 'box-shadow')).toBe('var(--quail-popover-shadow)');
      expect(declared('.astryx-tooltip', 'box-shadow')).toBe('var(--quail-tip-shadow)');
    });

    it("edges the owner's bubble, code, home's tiles and what the rail opens with a hairline in the border colour", () => {
      // A tile's fill (Astryx's secondary, --color-neutral: the muted fill) is barely off the light page (1.06:1): with
      // its shadow gone, the hairline is what draws its edge.
      for (const selector of [
        '.user-bubble',
        '.code-block',
        '.md :not(pre) > code',
        '.suggestion-chips .astryx-button',
        '.shell-recent-panel',
        RAIL_MENU,
      ]) {
        expect(declaredAtTop(selector, 'border'), selector).toBe('1px solid var(--color-border)');
      }
      // The hairline shows against what it edges in both themes, as Fjord's borders do.
      for (const theme of THEMES) {
        const line = token('color-border')[theme];
        for (const fill of [
          'quail-bubble-user',
          'quail-code-fill',
          'color-background-muted',
          'color-background-body',
        ]) {
          expect(contrast(line, token(fill)[theme]), `${theme}: the border on --${fill}`).toBeGreaterThan(1.1);
        }
      }
    });
  });

  it("sets the messages in the composer's column", () => {
    const column = lengthPx('var(--quail-column)');
    expect(column).toBeGreaterThan(600);
    const parts = '.conversation > .astryx-chat-layout > *';
    const width = declared(parts, 'max-width') ?? '';
    expect(width).toContain('var(--quail-column)');
    // The messages and the docked composer are the layout's two children, and one rule sets both.
    expect(lengthPx(width)).toBe(column + 2 * lengthPx(declared(parts, 'padding-inline') ?? ''));
    // Astryx pads the dock's own box 12px a side: that padding is taken off, so the composer is no narrower.
    expect(lengthPx(declared('.conversation > .astryx-chat-layout > * > :has(.dock)', 'padding-inline') ?? '')).toBe(0);
  });

  describe('the floating composer', () => {
    /** A conversation's composer box: home's has nothing scrolling under it, and stays on the opaque surface. */
    const box = '.dock .astryx-chat-composer > :has(.composer-text)';
    /** The glass's share of the surface, as astryx.css mixes it. */
    const share = () => {
      const m = /^color-mix\(in srgb, var\(--quail-composer-fill\) (\d+)%, transparent\)$/.exec(
        themeValue('quail-composer-glass') ?? '',
      );
      if (!m) throw new Error(`--quail-composer-glass is not the surface mixed with transparent`);
      return Number(m[1]);
    };
    /** What can scroll under the box: the grounds composerGrounds names. */
    const under = composerGrounds;
    /** The words in the field: what is typed, and the placeholder and key hints in the muted colour. */
    const words = (theme: Theme) => ({
      typed: paint(declared('.composer-text', 'color') ?? '', theme, '#000000'),
      placeholder: paint(declared('.composer-text::placeholder', 'color') ?? '', theme, '#000000'),
    });
    /** The least contrast of the field's words on the glass at `percent` over everything that can be under it. */
    const least = (theme: Theme, percent: number) =>
      Math.min(
        ...Object.values(under(theme)).flatMap((ground) => {
          const glass = paint(`color-mix(in srgb, var(--quail-composer-fill) ${percent}%, transparent)`, theme, ground);
          return Object.values(words(theme)).map((colour) => contrast(colour, glass));
        }),
      );

    it('stands on glass: the surface, translucent, over a 16px blur of the transcript, with a soft shadow', () => {
      expect(declaredAtTop(box, 'background-color')).toBe('var(--quail-composer-glass)');
      expect(declaredAtTop(box, 'backdrop-filter')).toBe('blur(var(--quail-composer-blur))');
      expect(lengthPx('var(--quail-composer-blur)')).toBe(16);
      expect(share()).toBeLessThan(100);
      // The shadow is one soft shadow, cast down, in a translucent colour of each theme's.
      const [x, y, blur, spread, colour] = (tokenValue('quail-composer-shadow') ?? '').split(' ');
      expect(lengthPx(x)).toBe(0);
      expect(lengthPx(y)).toBeGreaterThan(0);
      expect(lengthPx(blur)).toBeGreaterThanOrEqual(16);
      expect(lengthPx(spread)).toBeLessThan(0);
      expect(colour).toBe('var(--quail-composer-shadow-colour)');
      for (const half of Object.values(lightDark(tokenValue('quail-composer-shadow-colour') ?? ''))) {
        expect(half).toMatch(/^rgb\(\d+ \d+ \d+ \/ \d+%\)$/);
      }
    });

    it.each(THEMES)(
      'keeps the words in the field at 4.5:1 over the grounds that scroll under it (composerGrounds), in %s',
      (theme) => {
        for (const [name, ground] of Object.entries(under(theme))) {
          const glass = paint('var(--quail-composer-glass)', theme, ground);
          for (const [what, colour] of Object.entries(words(theme))) {
            expect(contrast(colour, glass), `${what} over ${name}`).toBeGreaterThanOrEqual(4.5);
          }
        }
      },
    );

    it('is glass on home and docked alike: a sheen fading down its fill, and a rim of light inside its top edge', () => {
      const all = '.astryx-chat-composer > :has(.composer-text)';
      const sheen = /^linear-gradient\(var\(--quail-glass-sheen\), transparent (.+)\)$/.exec(
        declaredAtTop(all, 'background-image') ?? '',
      );
      if (!sheen) throw new Error('the composer box has no sheen');
      // The sheen is gone within the box's padding (Astryx's --_chat-composer-padding, 12px), so the words in the
      // field never sit on it: the glass is already the least that keeps them at 4.5:1, and the dark sheen even at
      // 3% took the placeholder over the accent to 4.1:1.
      expect(lengthPx(sheen[1])).toBeLessThanOrEqual(12);
      expect(declaredAtTop(all, 'box-shadow')).toBe('var(--quail-glass-rim-shadow)');
      expect(declaredAtTop(box, 'box-shadow')).toMatch(/^var\(--quail-glass-rim-shadow\), /);
    });

    it('is the opaque surface while a docked card joins it, so the two read as one block over what scrolls under', () => {
      // The join's own guard: with a queued message or an image between them, the box keeps its glass.
      const joined =
        '.dock:not(:has(> .composer > .queued, .attachment-drawer)) > .approval-dock + .composer .astryx-chat-composer > :where(div):has(.composer-text)';
      const rule = rulesOf(CSS).find(
        (r) =>
          r.at.length === 0 && r.selectors.includes(joined) && decls(r.body).some(([p]) => p === 'background-color'),
      );
      // Its sheen and rim go too, so no band or line crosses the seam with the card.
      expect(Object.fromEntries(decls(rule?.body ?? ''))).toMatchObject({
        'background-color': 'var(--quail-composer-fill)',
        'background-image': 'none',
        'backdrop-filter': 'none',
        'box-shadow': 'var(--quail-composer-shadow)',
      });
      // After the glass, so it wins; and the colour of the card it meets.
      const glass = rulesOf(CSS).find((r) => r.at.length === 0 && r.selectors.includes(box));
      expect(rule?.offset ?? 0).toBeGreaterThan(glass?.offset ?? Number.POSITIVE_INFINITY);
      expect(declared('.approval', 'background-color')).toBe('var(--color-background-surface)');
      for (const theme of THEMES) {
        expect(token('quail-composer-fill')[theme]).toBe(token('color-background-surface')[theme]);
      }
    });

    it("is the author's 62% of the surface, raised only as far as the muted words in the field need", () => {
      // At 62% the placeholder fell to 3.3:1 over the plum accent in the light theme and 2.8:1 in the dark.
      expect(share()).toBeGreaterThanOrEqual(62);
      if (share() > 62) {
        expect(Math.min(...THEMES.map((theme) => least(theme, share() - 1)))).toBeLessThan(4.5);
      }
    });

    it('keeps its one line as its last character is deleted, so the transcript stays at its end', () => {
      // Deleting the only character (the "/" that opened the menu) had Chromium lay the field out with no line in it
      // before its placeholder came back: 20px shorter for that layout, which pulled the transcript up off its end.
      // The field was its old height again before a ResizeObserver could see the change, so nothing put it back.
      const field = (property: string) => declaredAtTop('.composer-text', property);
      expect(field('box-sizing')).toBe('border-box');
      const [block] = (field('padding') ?? '').split(' ');
      expect(field('min-height')).toBe(`calc(1lh + ${block} * 2)`);
    });

    it("folds its status row away while a phone's keyboard is up, so a docked approval keeps its buttons in view", () => {
      // At 390×420 the composer with its footer and switches was about 200px, which cut off a docked card's Allow
      // once; at 390×360 none of the dock showed. trackViewport marks the page while the keyboard is up (keyboardFold,
      // which a short window with no keyboard does not meet); the status row (mode, model, thinking, auto and plan)
      // goes while it is, and the footer's plus, meter and Send join the message on its one row: the plus before it,
      // the rest after.
      const up = ':root[data-keyboard-up] .dock';
      const body = `${up} .astryx-chat-composer > :has(.composer-text)`;
      const footer = `${body} > :where(div):has(.astryx-chat-send-button)`;
      const folded = (selector: string) =>
        Object.fromEntries(
          rulesOf(CSS)
            .filter((r) => r.at.length === 0 && r.selectors.includes(selector))
            .flatMap((r) => decls(r.body)),
        );
      expect(folded(`${up} .status`)).toMatchObject({ display: 'none' });
      // An empty field is one line whatever its placeholder: the approval's ran to three lines beside the plus and
      // Send, and pushed the card's buttons under the top bar at 390×360. A placeholder longer than the line is cut
      // there, never scrolled to with a thumb; the folded ones fit (composerPlaceholder).
      expect(folded(`${up} .composer-text:placeholder-shown`)).toMatchObject({
        'field-sizing': 'fixed',
        overflow: 'hidden',
      });
      // The key caps would crowd the one row, and with the keyboard up the owner is already typing.
      expect(folded(`${up} .composer-keys`)).toMatchObject({ display: 'none' });
      expect(folded(body)).toMatchObject({ 'flex-direction': 'row', 'align-items': 'flex-end' });
      expect(folded(`${body} > :where(div):has(.composer-text)`)).toMatchObject({ flex: '1', 'min-width': '0' });
      // The footer's two groups take their places in the row: the plus's first, Send's last.
      expect(folded(footer)).toMatchObject({ display: 'contents' });
      expect(folded(`${footer} > :where(div):first-child`)).toMatchObject({ order: '-1' });
      // The page is marked only while the keyboard is up: the mark is the fold's one switch.
      expect(CSS).not.toContain('data-short-viewport');
    });

    it.each(THEMES)(
      "turns the box's hairline the mode's colour only when Tab put the focus in it, 3:1 on the glass and the page, in %s",
      (theme) => {
        // Tab landed in the box with only the caret to say so. The edge the box already has changes: nothing moves.
        const tabbed = `.astryx-chat-composer > :has(.composer-text[${KEYBOARD_FOCUS}])`;
        const edge = declared(tabbed, 'border-color') ?? '';
        expect(edge).toBe(MODE_ACCENT);
        const page = token('color-background-body')[theme];
        const grounds = { ...under(theme), opaque: token('quail-composer-fill')[theme] };
        for (const [mode, vars] of MODE_VARS) {
          expect(contrast(paint(edge, theme, page, vars), page), `${mode} on the page`).toBeGreaterThanOrEqual(3);
          for (const [name, ground] of Object.entries(grounds)) {
            const glass = name === 'opaque' ? ground : paint('var(--quail-composer-glass)', theme, ground);
            const ratio = contrast(paint(edge, theme, glass, vars), glass);
            expect(ratio, `${mode} on the glass over ${name}`).toBeGreaterThanOrEqual(3);
          }
        }
      },
    );

    it('keeps the hairline at rest for any other focus: a page opening with the box focused, a click, a tap', () => {
      // A textarea matches :focus-visible on every focus, so a rule on it ringed the composer on each open (6989497b
      // took that away). No rule changes the box's edge for the field's focus as such: only markKeyboardFocus's mark.
      const onFocus = rulesOf(CSS).filter(
        (r) =>
          r.selectors.some((sel) => /composer-text:focus|composer[^,]*:focus-within/.test(sel)) &&
          decls(r.body).some(([p]) => p.startsWith('border') || p === 'box-shadow' || p.startsWith('outline')),
      );
      expect(onFocus.map((r) => r.selectors.join(', '))).toEqual([]);
    });

    it.each(THEMES)("draws a keyboard's ring on Send at full strength with nothing to send, in %s", (theme) => {
      // Astryx halves a disabled button, its ring with it: Tab landed on Send with a ring at half strength.
      expect(ASTRYX_CORE).toMatch(/:is\(\[aria-disabled="true"\]\)(?::not\(#\\#\))*\{opacity:\.5\}/);
      const off = '.astryx-chat-send-button[aria-disabled="true"]';
      expect(declared(off, 'opacity')).toBe('1');
      // The half is the fill's and the arrow's instead: the fill looks as Astryx's half did.
      expect(declared(`${off} > *`, 'opacity')).toBe('0.5');
      for (const [name, ground] of Object.entries(under(theme))) {
        const glass = paint('var(--quail-composer-glass)', theme, ground);
        const accent = paint('var(--color-accent)', theme, glass);
        const half = composite(`${accent}80`, glass);
        const fill = paint(declared(off, 'background-color') ?? '', theme, glass);
        for (const i of [1, 3, 5]) {
          const channel = (hex: string) => Number.parseInt(hex.slice(i, i + 2), 16);
          expect(Math.abs(channel(fill) - channel(half)), `${name}`).toBeLessThanOrEqual(1);
        }
        // The ring, in the accent at full strength, stands off the glass round it.
        expect(contrast(paint('var(--focus-outline-color)', theme, glass), glass), name).toBeGreaterThanOrEqual(3);
      }
    });

    it("keeps an item Tab reaches in the transcript clear of the floating dock and its ring's room", () => {
      // The dock floats over the transcript's end: Copy code under the composer counted as in view, and its ring was
      // hidden. Each item keeps the dock's measured height (trackDockHeight) and room for a ring under it.
      const margin = declared('.conversation .chat-messages *', 'scroll-margin-block-end') ?? '';
      // Before the dock is measured, no room for it: the margin falls back to nothing, not a guess.
      const room = lengthPx(margin);
      const ring = lengthPx('var(--focus-outline-width)') + lengthPx('var(--focus-outline-offset)');
      expect(room).toBeGreaterThanOrEqual(ring);
      expect(lengthPx(margin, { 'quail-dock-height': '356px' })).toBe(356 + room);
      // Not scroll-padding on the scroller: the message box sits in the padding's band, and taking the focus it
      // scrolled the transcript (310px, measured, with the reader 100px down).
      const padded = rulesOf(CSS).filter(
        (r) =>
          r.selectors.some((sel) => sel.includes('astryx-chat-layout')) &&
          decls(r.body).some(([p]) => p.startsWith('scroll-padding')),
      );
      expect(padded).toEqual([]);
    });

    it('stands the floating dock above the fade under the top bar, and the whole conversation under Compare', () => {
      // A tall card on a short phone reaches the bar, and its question went faint under the fade.
      const dock = Number(declared('.conversation > .astryx-chat-layout > :has(.dock)', 'z-index'));
      expect(dock).toBeGreaterThan(Number(declared('.conversation::before', 'z-index')));
      // The dock's z-index counts only inside the conversation, which stacks on its own: in the chat area it is one
      // layer at z-index 0, under Compare, which covers the area while the conversation is inert. Without that, the
      // dock stood over Compare and took the taps meant for its controls.
      expect(declared('.conversation', 'isolation')).toBe('isolate');
      expect(declared('.conversation', 'z-index')).toBeUndefined();
      expect(declared('.mockup-compare', 'position')).toBe('absolute');
      expect(Number(declared('.mockup-compare', 'z-index'))).toBeGreaterThan(0);
      expect(declared('.chat-area', 'position')).toBe('relative');
      expect(declared('.chat-area', 'isolation')).toBeUndefined();
    });

    it('keeps the plus beside the status line on a phone, the line wrapping in its own room', () => {
      // The line's widest (every icon and both switches on one row) is wider than a phone's footer: as an automatic
      // basis it wrapped under the plus and left the plus alone on a row. From nothing, it takes what the plus leaves.
      expect(declared('.status', 'flex')).toBe('1 1 0');
      expect(declared('.status', 'min-width')).toBe('0');
      // Where it wraps, the plus stays level with its first row and Send with its last, as the box's corners are.
      const footer = '.dock .astryx-chat-composer > :has(.composer-text) > :where(div):has(.astryx-chat-send-button)';
      expect(declared(footer, 'align-items')).toBe('flex-end');
      expect(declared(`${footer} > :where(div):has(> .status)`, 'align-items')).toBe('flex-start');
    });

    it('says where Up and Down are in the muted words of the caps, which wrap rather than leave the line', () => {
      // At 375px with the mic and Talk beside Send, the line has about 135px: "12 of 120" with both ways needs more.
      for (const property of ['color', 'font-size'])
        expect(declared('.sent-place', property)).toBe(declared('.composer-keys', property));
      expect(declared('.sent-place', 'flex-wrap')).toBe('wrap');
      expect(declared('.sent-place', 'min-width')).toBe('0');
      expect(declared('.sent-place-part', 'white-space')).toBe('nowrap');
    });

    it("draws the key caps as the placeholder's muted words, which a press goes through to the field", () => {
      // The caps finish the placeholder, so they are its colour, which the test above holds at 4.5:1 on the glass.
      expect(declared('.composer-keys', 'color')).toBe(declared('.composer-text::placeholder', 'color'));
      expect(declared('.composer-keys', 'pointer-events')).toBe('none');
      // The field keeps its placeholder's room; the caps take what is left, one cap high, and a cap with no room
      // wraps out of sight rather than over the placeholder (390px wide holds both; 320px, the commands alone).
      expect(declared('.composer-keys', 'max-inline-size')).toBe(
        `calc(100% - var(--quail-composer-hint-room) - ${declared('.composer-row', 'gap')})`,
      );
      expect(declared('.composer-keys', 'flex')).toBe('0 1 auto');
      expect(declared('.composer-keys', 'flex-wrap')).toBe('wrap');
      expect(declared('.composer-keys', 'overflow')).toBe('hidden');
      expect(declared('.composer-keys', 'block-size')).toBe(declared('.composer-key kbd', 'block-size'));
      // A cap is outlined with a hairline, not filled, so the words in it sit on the same ground as the rest.
      expect(declared('.composer-key kbd', 'border')).toBe('1px solid var(--color-border)');
      expect(declared('.composer-key kbd', 'background-color')).toBeUndefined();
    });

    it('floats the jump to the latest line over the transcript, centred above the dock, not in its flow', () => {
      // Astryx's wrapper is a 44px row in the dock's flow, which left a band between the last line and the composer
      // at the end. Out of the flow, the dock is only as tall as what it holds; the dock's sticky box places it.
      expect(declared('.jump-latest', 'position')).toBe('absolute');
      expect(declared('.jump-latest', 'bottom')).toBe('100%');
      expect(declared('.jump-latest', 'inset-inline')).toBe('0');
      // The row is as wide as the column: only the pill takes a press, and only while it shows (Astryx's own rule).
      expect(declared('.jump-latest', 'pointer-events')).toBe('none');
    });

    it('raises the pill into place as it fades in, and only fades it under Reduce Motion', () => {
      const hidden = '.jump-latest > .astryx-chat-layout-scroll-button[inert]';
      expect(declaredAtTop(hidden, 'transform')).toBe('translateY(var(--spacing-2))');
      const reduced = rulesOf(CSS).filter(
        (r) => r.at.join(' ') === '@media (prefers-reduced-motion: reduce)' && r.selectors.includes(hidden),
      );
      expect(reduced.flatMap((r) => decls(r.body))).toContainEqual(['transform', 'none']);
    });

    it('stands in the middle of an empty conversation under its one line, and floats at the foot once it starts', () => {
      // The layout is a column of the messages and the dock; the messages stop growing, and the two centre together.
      const empty = '.conversation[data-empty] > .astryx-chat-layout';
      expect(declared(empty, 'justify-content')).toBe('center');
      // Only while the welcome shows: the first block takes it away, and the dock is at the foot again.
      expect(declared(`${empty} > :where(div):first-child`, 'flex-grow')).toBe('0');
      // Astryx gives its empty state 200px to centre in, which left the line 100px over the box: the line sits on it.
      expect(
        declared(`${empty} > :where(div):first-child > :where(div):has(> .empty-conversation)`, 'min-block-size'),
      ).toBe('0');
    });

    it("sets the empty conversation's line in the display face, at the title size, centred", () => {
      expect(declared('.empty-line', 'font-family')).toBe('var(--font-family-display)');
      expect(declared('.empty-line', 'font-size')).toBe('var(--quail-title-size)');
      expect(declared('.empty-line', 'color')).toBe('var(--color-text-primary)');
      expect(declared('.empty-conversation', 'text-align')).toBe('center');
    });

    it('falls back to the opaque surface under Reduce Transparency and where backdrop-filter is unsupported', () => {
      const fallbacks = ['@media (prefers-reduced-transparency: reduce)', '@supports not (backdrop-filter: blur(1px))'];
      for (const at of fallbacks) {
        const rule = rulesOf(CSS).find((r) => r.at.length === 1 && r.at[0] === at && r.selectors.includes(box));
        expect(rule, at).toBeDefined();
        expect(Object.fromEntries(decls(rule?.body ?? '')), at).toMatchObject({
          'background-color': 'var(--quail-composer-fill)',
          'backdrop-filter': 'none',
        });
        // After the glass, so it wins.
        const glass = rulesOf(CSS).find((r) => r.at.length === 0 && r.selectors.includes(box));
        expect(rule?.offset ?? 0, at).toBeGreaterThan(glass?.offset ?? Number.POSITIVE_INFINITY);
      }
    });
  });
});

describe('the pixel art and the logo', () => {
  it('draws every pixel-art size in whole CSS pixels, so no art pixel blurs across two', () => {
    // A size that follows the room is clamp(least, round(down, …, 1px), most): rounded to whole pixels between two.
    const bounds = (value: string) => {
      if (!value.startsWith('clamp(')) return [lengthPx(value)];
      const [least, size, most] = args(value);
      expect(size, value).toMatch(/^round\(down, .*, 1px\)$/);
      return [lengthPx(least), lengthPx(most)];
    };
    const sizes = rulesOf(CSS).flatMap((r) =>
      decls(r.body)
        .filter(([p]) => p === '--quail-pixel')
        .flatMap(([, v]) => bounds(v).map((px) => [r.selectors.join(', '), px] as const)),
    );
    expect(sizes.length).toBeGreaterThan(3);
    for (const [selector, px] of sizes) {
      expect(Number.isInteger(px) && px >= 1, `${selector}: ${px}px`).toBe(true);
    }
  });

  it("keeps the logo's frame from web/src/logo.ts: its width follows its height by the drawing's own ratio", () => {
    expect(declared('.logo', 'block-size')).toBe('var(--logo-size)');
    expect(declared('.logo', 'inline-size')).toBe(`calc(var(--logo-size) * ${LOGO_WIDTH} / ${LOGO_HEIGHT})`);
    expect(declared('.logo-word', 'inline-size')).toBe(`calc(var(--logo-size) * ${wordmarkWidth()} / ${LOGO_HEIGHT})`);
    expect(declared(':root', '--logo-sm-descent')).toBe(
      `calc(var(--spacing-8) * ${LOGO_HEIGHT - LOGO_BASELINE} / ${LOGO_HEIGHT})`,
    );
  });

  it("draws the phone drawer's logo 26px tall, centred in its bar, and the rail's 32px", () => {
    expect(lengthPx(declared('.logo-md', '--logo-size') ?? '')).toBe(26);
    expect(lengthPx(declared('.logo-sm', '--logo-size') ?? '')).toBe(32);
    expect(declared('.astryx-mobile-nav-drawer .shell-heading:has(.logo-md)', 'align-items')).toBe('center');
    // The drawer undoes the full sidebar's margins, so its logo stays on the bar's middle.
    expect(declared('.astryx-mobile-nav-drawer .shell-heading:has(.logo-md)', 'margin-block')).toBe('0');
  });

  it("stands the desktop app's full-sidebar logo 18px under the window's top, in a 64px header", () => {
    const clear = lengthPx('var(--quail-logo-clear)');
    expect(clear).toBe(18);
    // The header's own 8px padding is part of the clear space; the heading's margins make up the rest.
    const line = lengthPx(declared(':root', '--quail-title-line') ?? '');
    const vars = { 'quail-title-line': `${line}px` };
    const above = lengthPx(declared('.shell-heading:has(.logo-md)', 'margin-block-start') ?? '', vars);
    expect(lengthPx('var(--spacing-2)') + above).toBe(clear);
    const below = lengthPx(declared('.shell-heading:has(.logo-md)', 'margin-block-end') ?? '', vars);
    expect(2 * lengthPx('var(--spacing-2)') + above + 26 + below).toBe(line + lengthPx('var(--spacing-4)'));
  });

  it("hides the sidebar's name from sight, as screen-reader text, since the logo spells it", () => {
    // Astryx gives the name's box no class of its own, so it shares the .sr-only rule by position: the heading's
    // second child. It stays in the page for a screen reader: never display: none.
    const name = '.shell-heading > :nth-child(2)';
    const rules = rulesOf(CSS).filter((r) => r.selectors.some((s) => /\.shell-heading\b.*:nth-child\(2\)/.test(s)));
    expect(rules.map((r) => r.selectors)).toEqual([['.sr-only', name]]);
    expect(declared(name, 'display')).toBeUndefined();
  });

  it('wobbles the busy egg on the speckle clock’s cycle, which the canvas counts from the same mount', () => {
    expect(themeValue('quail-speckle-cycle')).toBe(`${SPECKLE_STEPS * SPECKLE_TICK_MS}ms`);
    expect(declaredAtTop('.egg-busy', 'animation')).toMatch(/^egg-wobble var\(--quail-speckle-cycle\) /);
  });

  it('declares no token of its own that nothing reads', () => {
    const block = ASTRYX.match(/\[data-astryx-theme\]\s*\{([^}]*)\}/)?.[1] ?? '';
    const names = [...new Set([...block.matchAll(/(--quail-[\w-]+):/g)].map((m) => m[1]))];
    expect(names.length).toBeGreaterThan(40);
    const scripts = filesUnder(join(ROOT, 'web', 'src'), (n) => /\.tsx?$/.test(n)).map((f) => readFileSync(f, 'utf8'));
    const sources = [ASTRYX, CSS, ...scripts].join('\n');
    for (const name of names) expect(sources, `${name} is read`).toMatch(new RegExp(`var\\(${name}[,)]`));
  });

  it('declares no font token that neither Astryx nor quail reads', () => {
    const fonts = [...new Set([...ASTRYX.matchAll(/(--font-family-[\w-]+):/g)].map((m) => m[1]))];
    expect(fonts.length).toBeGreaterThan(3);
    const scripts = filesUnder(join(ROOT, 'web', 'src'), (n) => /\.tsx?$/.test(n)).map((f) => readFileSync(f, 'utf8'));
    const sources = [ASTRYX_CORE, ASTRYX, CSS, ...scripts].join('\n');
    for (const name of fonts) expect(sources, `${name} is read`).toMatch(new RegExp(`var\\(${name}[,)]`));
  });
});

describe("the model menu's lab marks", () => {
  // The one named colour among the marks (Mistral's top bar), as hex for the contrast reader.
  const hex = (colour: string) => (colour === 'gold' ? '#ffd700' : colour);
  const menu = token('color-background-popover');

  it('reads every brand-coloured mark at 3:1 on the dark menu, by a dark shade where the brand colour is too dark', () => {
    const paths = Object.entries(LAB_MARKS).flatMap(([lab, mark]) => mark.paths.map((p) => ({ lab, ...p })));
    expect(paths.length).toBeGreaterThan(20);
    for (const p of paths.filter((p) => p.fill !== 'currentColor')) {
      const dark = hex(p.dark ?? p.fill);
      expect(contrast(dark, menu.dark), `${p.lab} ${dark} on ${menu.dark}`).toBeGreaterThanOrEqual(3);
    }
    // Qwen's own blue is the one that needs it.
    expect(LAB_MARKS.qwen.paths[0].dark).toBeDefined();
  });

  it('fills a path with a dark shade by light-dark(), and any other by its brand colour alone', () => {
    expect(markFill({ fill: '#082dff', dark: '#5b74ff' })).toBe('light-dark(#082dff, #5b74ff)');
    expect(markFill({ fill: '#D97757' })).toBe('#D97757');
    const qwen = renderToStaticMarkup(createElement(LabMark, { lab: 'qwen' }));
    expect(qwen).toContain('fill="#082dff"');
    expect(qwen).toContain('style="fill:light-dark(#082dff, #5b74ff)"');
    expect(renderToStaticMarkup(createElement(LabMark, { lab: 'anthropic' }))).not.toContain('style=');
  });

  it('draws a picture mark as an image filling the frame, which the page allows as a data: URL', () => {
    const ornith = renderToStaticMarkup(createElement(LabMark, { lab: 'ornith' }));
    expect(ornith).toMatch(
      /<svg class="lab-mark"[^>]*><image href="data:image\/png;base64,[^"]+" width="24" height="24"/,
    );
  });

  it('rings a lab with no mark in the muted colour, at 3:1 on the menu in both themes', () => {
    expect(declared('.lab-mark-none', 'border')).toBe('1px solid var(--color-text-secondary)');
    const ring = token('color-text-secondary');
    for (const theme of THEMES) expect(contrast(ring[theme], menu[theme]), theme).toBeGreaterThanOrEqual(3);
  });
});

describe("the map's marks", () => {
  it.each(THEMES)(
    'reads the route, the origin and the plain and lit markers at 3:1 or more on the map in the %s theme',
    (theme) => {
      const land = paint(declared('.map', '--map-land') ?? '', theme, token('color-background-body')[theme]);
      const surface = token('color-background-surface')[theme];
      // The marker's ring casing and the origin's halo are decoration in the surface colour or a faint tint: not read.
      const marks: Record<string, string> = {
        route: paint(declared('.map-route', 'stroke') ?? '', theme, land),
        origin: paint(declared('.map-origin-disc', 'fill') ?? '', theme, land),
        'plain marker': paint(declared('.map-marker-disc', 'fill') ?? '', theme, land),
        'lit marker': paint(declared('.map-marker-lit .map-marker-disc', 'fill') ?? '', theme, land),
      };
      for (const [name, colour] of Object.entries(marks)) {
        expect(contrast(colour, land), `${theme}: ${name} on the map`).toBeGreaterThanOrEqual(3);
      }
      // The legend's marks sit on the surface.
      expect(contrast(marks['lit marker'], surface), `${theme}: lit mark on the legend`).toBeGreaterThanOrEqual(4.5);
      expect(contrast(marks.origin, surface), `${theme}: origin on the legend`).toBeGreaterThanOrEqual(3);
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
  it("reads a dropdown's value and chevron on its fill, which is what marks it out with no border", () => {
    // The settings' dropdowns are Astryx's secondary trigger (test/web-settings.test.ts): no border, filled with
    // --color-neutral. What identifies the control is then its value text and its chevron, which Astryx draws in the
    // primary and the secondary text colours, so those are held to their ratios over the fill on the page.
    expect(declared('.settings', '--color-border-control')).toBeUndefined();
    for (const theme of THEMES) {
      const fill = paintToken('color-neutral', theme, token('color-background-surface')[theme]);
      expect(contrast(token('color-text-primary')[theme], fill), `${theme}: value`).toBeGreaterThanOrEqual(4.5);
      expect(contrast(token('color-text-secondary')[theme], fill), `${theme}: chevron`).toBeGreaterThanOrEqual(3);
    }
  });

  it('takes a hidden section, folded contents and a filtered row out of the layout, whatever display they set', () => {
    // A rule that sets display beats the browser's own [hidden] rule, so each needs its own.
    for (const selector of ['.settings-section[hidden]', '.settings-body[hidden]', '.field-block[hidden]']) {
      expect(declared(selector, 'display'), selector).toBe('none');
    }
  });
});

describe('a narrow window: a phone, or the chat beside a side pane', () => {
  it('puts a long answer to a question on lines of its own under it, whole, rather than off the card', () => {
    // The question asks for a readable start and grows to its own width, never past it: what doesn't fit beside that
    // start wraps under it, and where it fits the two share one line, the question cut with an ellipsis.
    const start = declared('.answered-ask', 'flex')?.match(/^1 1 (.+)$/)?.[1] ?? '0';
    expect(lengthPx(start)).toBeGreaterThanOrEqual(96);
    expect(declared('.answered-ask', 'max-width')).toBe('max-content');
    expect(declared('.answered-line', 'flex-wrap')).toBe('wrap');
    expect(declared('.answered-answer', 'min-width')).toBe('0');
    expect(declared('.answered-answer', 'white-space')).toBe('pre-wrap');
    expect(declared('.answered-answer', 'overflow-wrap')).toBe('anywhere');
    expect(declared('.answered-answer', 'text-overflow')).toBeUndefined();
  });

  it("puts a fact's buttons under it on a phone, as a project's are, and beside it in a wide window", () => {
    // Edit, History and Forget are 219px together, 8px off the text. The row wraps once the text's share and they
    // don't fit in it: its width inside its padding at 320, 375 and 430px, then on a phone's side and at 1280px.
    const share = Number(declared('.fact-row > :first-child', 'min-width')?.replace('%', '')) / 100;
    const wraps = (row: number) => row * share + 8 + 219 > row;
    expect(declared('.fact-row', 'flex-wrap')).toBe('wrap');
    expect([272, 327, 382].map(wraps)).toEqual([true, true, true]);
    expect([619, 1136].map(wraps)).toEqual([false, false]);
  });

  // That a shorter window scrolls to them is test/web-layout.test.ts's, in a real layout engine.
  it("keeps the image viewer's Done and Cancel in a phone's window on its side", () => {
    // Around the stage at 667x375: the dialog's gutter and padding, its title, the tools, their options, the foot and
    // the gaps, as measured in Chromium. The stage alone gives way, so its least height is what decides.
    const around = 248;
    expect(lengthPx(declared('.viewer-stage', 'min-block-size') ?? '')).toBeLessThanOrEqual(375 - around);
  });

  it('keeps the words of a table whole and scrolls the table in its box, while an address in prose still wraps', () => {
    // `anywhere` lets a column shrink to one letter, so a wide table never grew past its box and never scrolled.
    expect(declared('.md', 'overflow-wrap')).toBe('anywhere');
    for (const cell of ['.md th', '.md td']) expect(declared(cell, 'overflow-wrap'), cell).toBe('normal');
    expect(declared('.table-scroll', 'overflow-x')).toBe('auto');
    expect(declared('.table-scroll', 'max-width')).toBe('100%');
  });

  it('shows a key cap whole or not at all, the first as well as the rest', () => {
    // A cap that doesn't fit wraps onto the next line, out of sight. The first item of a flex line can't wrap, so an
    // empty one as tall as the box holds the first line, and takes no room: its margin undoes the gap after it.
    const first = '.composer-keys::before';
    expect(declared(first, 'content')).toBe('""');
    expect(declared(first, 'block-size')).toBe('100%');
    const gap = declared('.composer-keys', 'column-gap') ?? '';
    expect(lengthPx(declared(first, 'margin-inline-end') ?? '')).toBe(-lengthPx(gap));
  });
});

describe('touch gestures', () => {
  it("stops the browser's own touch gestures only on what a drag moves: a canvas, a handle, a crop box", () => {
    // A drag there turns the 3D part, moves a crop or resizes the side column; everywhere else a finger scrolls and
    // zooms the page as usual.
    const stopped = rulesOf(CSS)
      .filter((r) => decls(r.body).some(([p, v]) => p === 'touch-action' && v === 'none'))
      .flatMap((r) => r.selectors)
      .sort();
    expect(stopped).toEqual([
      '.side-handle',
      '.view3d-canvas',
      '.viewer-box',
      '.viewer-canvas',
      '.viewer-grip',
      '.viewer-handle',
    ]);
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

/**
 * Decisions the general rules can't see, each held by name: what a finger presses gets more than WCAG's least, the
 * controls that must show a keyboard focus, and the layout and press-through choices a regression has broken before.
 */
describe('the stylesheet’s named decisions', () => {
  const COARSE = '@media (pointer: coarse)';
  /** The last value `property` takes on `selector` under a coarse pointer. */
  const coarse = (selector: string, property: string) =>
    rulesOf(CSS)
      .filter((r) => r.at.includes(COARSE) && r.selectors.includes(selector))
      .flatMap((r) => decls(r.body))
      .filter(([p]) => p === property)
      .map(([, v]) => v)
      .at(-1);
  /** The line a menu row's words sit on, in px: the menu's 14px type at Astryx's 20px leading. */
  const MENU_LINE = 20;

  it('gives what a finger presses its chosen size, not only the least a rule allows', () => {
    const sizes: [selector: string, px: number | undefined, least: number][] = [
      // Every button in a message's row and the edit bar's Cancel take the row's element size.
      ['.message-actions', lengthPx(coarse('.message-actions', '--size-element-sm') ?? ''), 40],
      ['.editing-bar', lengthPx(coarse('.editing-bar', '--size-element-sm') ?? ''), 40],
      ['.turn-stats-pill', lengthPx(coarse('.turn-stats-pill', 'min-block-size') ?? ''), 40],
      // A menu row is its line and its padding above and below: 44px.
      ['.menu-option', 2 * lengthPx(coarse('.menu-option', 'padding-block') ?? '') + MENU_LINE, 44],
    ];
    for (const tool of ['.viewer-tools button', '.viewer-choices button', '.viewer-zoom button']) {
      sizes.push([tool, lengthPx(coarse(tool, 'min-inline-size') ?? ''), 40]);
      sizes.push([tool, lengthPx(coarse(tool, 'min-block-size') ?? ''), 40]);
    }
    for (const [selector, px, least] of sizes) expect(px, selector).toBeGreaterThanOrEqual(least);
  });

  it('rings each control that must show a keyboard focus', () => {
    const ringed = (selector: string) =>
      rulesOf(CSS)
        .filter((r) => r.selectors.includes(selector))
        .flatMap((r) => decls(r.body))
        .some(
          ([p, v]) =>
            (p === 'outline' && v.includes('var(--focus-outline-width)')) ||
            (p === 'box-shadow' && v.startsWith('inset 0 0 0 var(--focus-outline-width)')),
        );
    for (const selector of [
      '.queued-edit:focus-visible',
      '.turn-stats-pill:focus-visible',
      '.composer-pick:focus-visible',
      '.model-rows .astryx-list-item:has(> [data-astryx-focus-owner]:focus-visible)',
      '.attachment-remove:focus-visible::before',
      '.attachment-open:focus-visible',
      '.sent-image:focus-visible',
      '.viewer-canvas:focus-visible',
      '.viewer-box:focus-visible',
      '.viewer-grip:focus-visible',
      '.settings-nav-item:focus-visible',
      '.settings-fold:focus-visible',
      '.map-view:focus-visible',
      'button.shell-account:focus-visible',
    ]) {
      expect(ringed(selector), selector).toBe(true);
    }
    // The settings list scrolls itself, which clips what is drawn outside it, so these rings sit inside the box.
    expect(declared('.settings-wide .settings-tools', 'overflow-y')).toBe('auto');
    expect(declared('.settings-nav-item:focus-visible', 'outline-offset')).toBe(
      'calc(var(--focus-outline-width) * -1)',
    );
    expect(declared('.settings-fold:focus-visible', 'outline-offset')).toBe('var(--focus-outline-offset)');
  });

  it("floats the composer's menu out of the page's flow, against the composer", () => {
    // Home's bird and greeting jumped 165px when the menu opened in the column, the time this was lost.
    expect(declaredAtTop('.composer', 'position')).toBe('relative');
    expect(declaredAtTop('.menu-lift', 'position')).toBe('absolute');
  });

  it("lets a press on an edited thumbnail's mark reach the thumbnail under it", () => {
    expect(declared('.attachment-edited', 'pointer-events')).toBe('none');
  });
});

describe('the type: the chat face, tooltips and secondary text', () => {
  it("sets answers and the owner's words in the chat face, which is the interface's SF Pro", () => {
    expect(resolveVars('var(--font-family-chat)')).toBe(SYSTEM_SANS);
    expect(declared('.assistant', 'font-family')).toBe('var(--font-family-chat)');
    expect(declared('.assistant', '--font-family-body')).toBe('var(--font-family-chat)');
    expect(declared('.user-bubble', 'font-family')).toBe('var(--font-family-chat)');
    expect(declared('.user-bubble', '--font-family-body')).toBe('var(--font-family-chat)');
    // Answers read at the message size: 14px, the interface's size, on a looser line.
    expect(lengthPx(declared('.assistant', '--quail-md-size') ?? '')).toBe(14);
  });

  it('draws tooltips in the interface face, semibold, at the inner corner', () => {
    expect(declared('.astryx-tooltip', 'font-family')).toBe('var(--font-family-interface)');
    expect(declared('.astryx-tooltip', 'font-weight')).toBe('var(--quail-tip-weight)');
    expect(tokenValue('quail-tip-weight')).toBe('600');
    expect(lengthPx(declared('.astryx-tooltip', 'font-size') ?? '')).toBe(12);
    expect(lengthPx(declared('.astryx-tooltip', 'border-radius') ?? '')).toBeCloseTo(4.2, 5);
  });

  it('themes tooltips: dark tip in dark mode, light tip in light mode, words readable on each', () => {
    expect(declared('.astryx-tooltip', 'background-color')).toBe('var(--quail-tip-fill)');
    expect(declared('.astryx-tooltip', 'color')).toBe('var(--quail-tip-ink)');
    const fill = token('quail-tip-fill');
    const ink = token('quail-tip-ink');
    expect(luminance(fill.light)).toBeGreaterThan(luminance(fill.dark));
    for (const theme of THEMES) expect(contrast(ink[theme], fill[theme]), theme).toBeGreaterThanOrEqual(4.5);
    // Light mode has the tip stand off the page with a hairline and a soft shadow; dark mode needs neither.
    expect(declared('.astryx-tooltip', 'border')).toBe('1px solid var(--quail-tip-line)');
    expect(declared('.astryx-tooltip', 'box-shadow')).toBe('var(--quail-tip-shadow)');
    // One soft shadow, cast down, whose colour alone is each theme's.
    const [x, y, blur, ...colour] = (tokenValue('quail-tip-shadow') ?? '').split(' ');
    expect(lengthPx(x)).toBe(0);
    expect(lengthPx(y)).toBeGreaterThan(0);
    expect(lengthPx(blur)).toBeGreaterThan(0);
    for (const half of Object.values(lightDark(colour.join(' ')))) expect(half).toMatch(/^rgb\(\d+ \d+ \d+ \/ \d+%\)$/);
  });

  it('writes light-dark() around a colour, never a whole shadow: Chromium computes such a property to nothing', () => {
    // light-dark() takes two colours. `light-dark(0 4px 14px a, 0 4px 14px b)` parses as no colour, and a box-shadow
    // given it was none: the tooltips cast no shadow in either theme.
    const calls = (css: string) => {
      const found: string[] = [];
      for (let at = css.indexOf('light-dark('); at >= 0; at = css.indexOf('light-dark(', at + 1)) {
        let depth = 0;
        let end = at + 'light-dark'.length;
        for (; end < css.length; end++) {
          if (css[end] === '(') depth++;
          else if (css[end] === ')' && --depth === 0) break;
        }
        found.push(normalized(css.slice(at, end + 1)));
      }
      return found;
    };
    /** Whether a value is one value, with no space outside its brackets: a colour, not a shadow or a list. */
    const single = (value: string) => {
      let depth = 0;
      for (const ch of value) {
        if (ch === '(') depth++;
        else if (ch === ')') depth--;
        else if (ch === ' ' && depth === 0) return false;
      }
      return true;
    };
    const all = [...calls(CSS), ...calls(ASTRYX)];
    expect(all.length).toBeGreaterThan(10);
    for (const call of all) {
      const halves = args(call);
      expect(halves, call).toHaveLength(2);
      for (const half of halves) expect(single(half), call).toBe(true);
    }
  });

  it('keeps secondary text at 11px, and the activity line at 12px', () => {
    const size = (selector: string) => lengthPx(declared(selector, 'font-size') ?? '');
    for (const selector of ['.shell-recent-label', '.shell-recent-day', '.message-time', '.context-meter']) {
      expect(size(selector), selector).toBe(11);
    }
    expect(size('.activity > .astryx-collapsible-trigger')).toBe(12);
  });
});

describe("the transcript's tail", () => {
  it('stands the busy line and the hatch clear of the last message, by the same gap so the egg never jumps', () => {
    expect(declaredAtTop('.busy-line', 'margin')).toBe('var(--quail-tail-gap) 0 0');
    expect(declaredAtTop('.hatch-hold', 'margin-block-start')).toBe('var(--quail-tail-gap)');
    expect(declaredAtTop('[data-astryx-theme]', '--quail-tail-gap', ASTRYX)).toBe('var(--spacing-6)');
  });

  it("keeps a turn's last line the height and type of a tool call's, so the turn never changes size between them", () => {
    const tool = '.activity > .astryx-collapsible-trigger';
    const height = lengthPx(declaredAtTop(tool, 'min-block-size') ?? '');
    for (const line of ['.busy-line', '.draft-line', '.done-line']) {
      expect(declaredAtTop(`.turn-tail ${line}`, 'min-block-size'), line).toBe(declaredAtTop(tool, 'min-block-size'));
      expect(declaredAtTop(line, 'font-size'), line).toBe(declaredAtTop(tool, 'font-size'));
    }
    // The art fits inside that height, so it can't push the line taller.
    for (const [egg, box] of [
      ['.egg-busy', '.pixel-egg'],
      ['.hatch-egg', '.hatch-egg'],
    ]) {
      const vars = { 'quail-pixel': declaredAtTop(egg, '--quail-pixel') ?? '' };
      expect(lengthPx(declaredAtTop(box, 'height') ?? '', vars), egg).toBeLessThanOrEqual(height);
    }
  });

  it("stands the egg on a turn's timeline: centred on the rings' column, its word where the steps' words start", () => {
    // The rows' grid: a mark slot as wide as a ring, the gap, then the words.
    const slot = lengthPx(declaredAtTop('.mark-slot', 'width') ?? '');
    const words = slot + lengthPx(declaredAtTop('.tool-row', 'gap') ?? '');
    expect(words).toBe(lengthPx('var(--spacing-6)'));
    // The busy egg is a .pixel-egg canvas; the hatch's is a box of its own, as wide.
    for (const [egg, box, line] of [
      ['.egg-busy', '.pixel-egg', '.busy-line'],
      ['.hatch-egg', '.hatch-egg', '.done-line'],
    ]) {
      const vars = { 'quail-pixel': declaredAtTop(egg, '--quail-pixel') ?? '' };
      const width = lengthPx(declaredAtTop(box, 'width') ?? '', vars);
      // In a turn the egg's margins make up the difference on both sides, so it takes up exactly the slot's width.
      const margin = lengthPx(declaredAtTop(`.turn-tail ${egg}`, 'margin-inline') ?? '', vars);
      expect(width + 2 * margin, egg).toBe(slot);
      // Its centre is the ring's, and its word follows at the rows' gap.
      expect(margin + width / 2, egg).toBe(slot / 2);
      expect(width + 2 * margin + lengthPx(declaredAtTop(line, 'gap') ?? ''), line).toBe(words);
    }
  });
});

describe("quail's turns and its answers", () => {
  /** The custom properties top-level rules set on `selector`, by name without the dashes. */
  const ownVars = (selector: string) =>
    Object.fromEntries(
      rulesOf(CSS)
        .filter((r) => r.at.length === 0 && r.selectors.includes(selector))
        .flatMap((r) => decls(r.body))
        .filter(([p]) => p.startsWith('--'))
        .map(([p, v]) => [p.slice(2), v]),
    );
  /**
   * The colours a turn draws with: words at 4.5:1 (the answer, the rows' grey, links and an accent notice, a failure,
   * a warning notice and a call that left a failed check), and marks at 3:1 (a tool's tick and a plan's done step, the
   * icons under an answer, and one that is off, such as Retry while a turn runs).
   */
  const WORDS = [
    'color-text-primary',
    'color-text-secondary',
    'color-text-accent',
    'color-text-error',
    'color-text-warning',
  ];
  const MARKS = ['color-text-success', 'color-icon-secondary', 'color-text-disabled', 'color-icon-disabled'];

  it.each(THEMES)("reads every colour a turn draws with on the turn's tint (%s)", (theme) => {
    const page = paint('var(--quail-chat-fill)', theme, token('color-background-body')[theme]);
    const fill = declaredAtTop('.turn-band', 'background-color');
    if (!fill) throw new Error('.turn-band paints no tint');
    const band = paint(fill, theme, page);
    expect(contrast(band, page), 'the tint shows').toBeGreaterThan(1.05);
    // The band's own properties read the theme's colours; the rows inside it read the band's.
    const outer = Object.fromEntries(Object.entries(ownVars('.turn-band')).map(([n, v]) => [n, paint(v, theme, band)]));
    const vars = { ...outer, ...ownVars('.turn-rows') };
    const least = [...WORDS.map((n) => [n, 4.5] as const), ...MARKS.map((n) => [n, 3] as const)];
    const short = least.flatMap(([name, bar]) => {
      const ratio = contrast(paint(`var(--${name})`, theme, band, vars), band);
      return ratio < bar ? [`--${name} on ${band} ${ratio.toFixed(2)}:1`] : [];
    });
    expect(short).toEqual([]);
  });

  it("draws quail's turn on one flat tint, with the bubbles' rim and hairline and no sheen", () => {
    expect(declaredAtTop('.turn-band', 'background-image')).toBeUndefined();
    expect(declaredAtTop('.turn-band', 'box-shadow')).toBe('var(--quail-glass-rim-shadow)');
    expect(declaredAtTop('.turn-band', 'border')).toBe('1px solid var(--color-border)');
    // Nothing scrolls behind a turn, so a blur would only cost frames.
    expect(declaredAtTop('.turn-band', 'backdrop-filter')).toBeUndefined();
  });

  it('spaces the items of a list in an answer about 0.55em apart', () => {
    const gap = declaredAtTop('.assistant .md li + li', 'margin-block-start');
    const size = declaredAtTop('.assistant', '--quail-md-size');
    if (!gap || !size) throw new Error('no gap between list items in an answer, or no size for its words');
    expect(lengthPx(gap) / lengthPx(size)).toBeCloseTo(0.55, 1);
  });

  it("pads a turn's tint less on a phone, so its rows keep their width", () => {
    // On a phone the shell draws no sidebar (Astryx's AppShell below its breakpoint); beside one the tint has room.
    expect(declaredAtTop('.turn-band', 'padding')).toBe('var(--spacing-3)');
    expect(declaredAtTop('[role="main"]:is(.astryx-app-shell-sidenav ~ * *) .turn-band', 'padding')).toBe(
      'var(--spacing-4)',
    );
  });

  it("draws a turn that is still one line as tall as the owner's one-line bubble, whichever line it is", () => {
    const bubble =
      lengthPx('calc(var(--quail-message-size) * var(--quail-message-leading))') +
      2 * lengthPx(declared('.user-bubble', 'padding-block') ?? '');
    // Both boxes have the same hairline, so it is left out of both heights.
    expect(declaredAtTop('.turn-band', 'border')).toBe(declared('.user-bubble', 'border'));
    // The busy line, the draft line or the hatch alone, and a folded activity line alone.
    for (const [band, line] of [
      ['.turn-band:has(> .turn-rows > .turn-tail:only-child)', '.turn-tail .busy-line'],
      [
        '.turn-band:has(> .turn-rows > :only-child > .activity:only-child > [aria-expanded="false"])',
        '.activity > .astryx-collapsible-trigger',
      ],
    ]) {
      const padding = lengthPx(declaredAtTop(band, 'padding-block') ?? '');
      expect(lengthPx(declaredAtTop(line, 'min-block-size') ?? '') + 2 * padding, band).toBeCloseTo(bubble, 5);
      // It wins over the padding of a turn beside the sidebar, wherever that rule sits.
      const beside = '[role="main"]:is(.astryx-app-shell-sidenav ~ * *) .turn-band';
      expect(compareSpecificity(specificity(band), specificity(beside)), band).toBeGreaterThan(0);
    }
  });

  it("keeps a code block's own hairline in a turn, and sets the busy line and the hatch as the turn's last row", () => {
    expect(rulesOf(CSS).some((r) => r.selectors.some((s) => s.startsWith('.turn-band .code-block')))).toBe(false);
    // In the turn the rows' gap stands the line off the row above; out of one (under the welcome) its own margin does.
    expect(declaredAtTop('.turn-tail > .busy-line', 'margin-block-start')).toBe('0');
    expect(declaredAtTop('.turn-tail > .hatch-hold', 'margin-block-start')).toBe('0');
  });

  it("numbers a code block's lines in the stylesheet, dimmer than its comments and out of any selection", () => {
    // CodeBlock draws an empty span a line (test/web-markdown.test.ts): the number is generated content, which is in
    // neither the block's text nor a selection, so Copy and a drag across the block both give the code alone.
    expect(declared('.code-lines > span::before', 'content')).toMatch(/^counter\(/);
    expect(declared('.code-lines', 'user-select')).toBe('none');
    // The numbers read the size and leading the theme gives <code>, so each stays on its line if those change.
    expect(declared('.code-lines', 'font-size')).toBe('var(--text-code-size)');
    expect(declared('.code-lines', 'line-height')).toBe('var(--text-code-leading)');
    const colour = declared('.code-lines', 'color');
    if (!colour) throw new Error('.code-lines sets no colour');
    for (const theme of THEMES) {
      const code = token('quail-code-fill')[theme];
      const numbers = contrast(paint(colour, theme, code), code);
      expect(numbers, theme).toBeGreaterThanOrEqual(3);
      expect(numbers, theme).toBeLessThan(contrast(token('color-syntax-comment')[theme], code));
    }
  });
});

/**
 * The turn's timeline of tool steps (web/src/views/Transcript.tsx): a ring per step in its kind's colour, the line
 * that joins them, live thinking's dots and the chips of the files a turn changed.
 */
describe("a turn's timeline", () => {
  const KINDS = ['read', 'search', 'run', 'edit', 'other'] as const;
  /** The turn's tint over the chat's fill, as the turn's rows stand on it. */
  const tint = (theme: Theme) => {
    const page = paint('var(--quail-chat-fill)', theme, token('color-background-body')[theme]);
    const fill = declaredAtTop('.turn-band', 'background-color');
    if (!fill) throw new Error('.turn-band paints no tint');
    return { page, band: paint(fill, theme, page) };
  };
  const kind = (name: string, theme: Theme, ground: string) => paint(`var(--quail-kind-${name})`, theme, ground);

  it('colours each kind of step from the theme, the search blue the terminal draws a read-only tool in', () => {
    expect(themeValue('quail-kind-read')).toBe('var(--color-text-success)');
    expect(themeValue('quail-kind-search')).toBe(`light-dark(${RISK.light.safe}, ${RISK.dark.safe})`);
    expect(themeValue('quail-kind-run')).toBe('var(--color-text-primary)');
    // The plum-pink of the author's design, which nothing else in the theme is: the distances below were measured on it.
    expect(themeValue('quail-kind-edit')).toBe('light-dark(#8a3f6e, #dba3c6)');
    expect(themeValue('quail-kind-other')).toBe('var(--color-text-secondary)');
    // A step's row picks its kind's colour by its data-tool-kind (stepKind), and any other kind is neutral.
    expect(declaredAtTop('.tool', '--quail-step-ink')).toBe('var(--quail-kind-other)');
    for (const name of KINDS.slice(0, 4)) {
      expect(declaredAtTop(`.tool[data-tool-kind="${name}"]`, '--quail-step-ink')).toBe(`var(--quail-kind-${name})`);
    }
    expect(declaredAtTop('.tool-ring', 'color')).toBe('var(--quail-step-ink)');
  });

  it.each(THEMES)("reads each kind's ring and icon at 3:1 on the turn's tint, hollow and filled (%s)", (theme) => {
    const { page, band } = tint(theme);
    // The knockout in a filled ring is the page's colour, as the icon's hole shows the page under the ring.
    expect(declaredAtTop('.tool-running .tool-ring > *', 'color')).toBe('var(--quail-chat-fill)');
    const short = KINDS.flatMap((name) => {
      const ink = kind(name, theme, band);
      const hollow = contrast(ink, band);
      const knockout = contrast(page, ink);
      return [
        ...(hollow < 3 ? [`${name} on the tint ${hollow.toFixed(2)}:1`] : []),
        ...(knockout < 3 ? [`${name} knocked out ${knockout.toFixed(2)}:1`] : []),
      ];
    });
    expect(short).toEqual([]);
  });

  it.each(THEMES)('tells the kinds apart, and from a failure and a warning (%s)', (theme) => {
    // Distance in OKLab, × 100: 8 or more reads as another colour at a ring's size.
    const { band } = tint(theme);
    const distance = (a: string, b: string) => {
      const [x, y] = [toOklab(a), toOklab(b)];
      return 100 * Math.hypot(x[0] - y[0], x[1] - y[1], x[2] - y[2]);
    };
    const named = Object.fromEntries([
      ...KINDS.map((name) => [name, kind(name, theme, band)]),
      ['error', paint('var(--color-text-error)', theme, band)],
      ['warning', paint('var(--color-text-warning)', theme, band)],
    ]);
    // The four kinds with an icon from each other; all five from the status colours. A neutral step is told from the
    // rest by the dot in its ring, not its grey.
    const pairs = [
      ...KINDS.slice(0, 4).flatMap((a, i) => KINDS.slice(i + 1, 4).map((b) => [a, b])),
      ...KINDS.flatMap((a) => ['error', 'warning'].map((b) => [a, b])),
    ];
    const close = pairs.flatMap(([a, b]) => {
      const d = distance(named[a], named[b]);
      return d < 8 ? [`${a} and ${b}: ${d.toFixed(1)}`] : [];
    });
    expect(pairs).toHaveLength(16);
    expect(close).toEqual([]);
  });

  it('draws a step as a ring the mark slot holds, filled while it runs or waits, and the line 2px wide', () => {
    expect(lengthPx(declaredAtTop('.tool-ring', 'width') ?? '')).toBe(lengthPx('var(--spacing-4)'));
    expect(declaredAtTop('.tool-ring', 'border-radius')).toBe('50%');
    for (const state of ['.tool-running', '.tool-waiting']) {
      expect(declaredAtTop(`${state} .tool-ring`, 'background-color'), state).toBe('var(--quail-step-ink)');
    }
    // A failed step and one that left a failed check take the mark slot's status colour.
    expect(declaredAtTop('.tool-error .tool-ring', 'color')).toBe('inherit');
    const pieces = rulesOf(CSS).filter((r) =>
      r.selectors.some((s) => s.startsWith('.tools >') && /::(?:before|after)$/.test(s)),
    );
    expect(pieces.length).toBeGreaterThanOrEqual(3);
    for (const rule of pieces) {
      const set = Object.fromEntries(decls(rule.body));
      expect(lengthPx(set.width ?? ''), rule.selectors[0]).toBe(2);
      expect(set['background-color'], rule.selectors[0]).toBe('var(--quail-line)');
    }
    // The line stops at the last step: no piece is drawn below it, and none beside what follows it.
    expect(pieces.flatMap((r) => r.selectors).filter((s) => s.includes('::after'))).toEqual(
      expect.arrayContaining(['.tools > .tool:has(~ .tool) > .tool-row > .mark-slot::after']),
    );
    for (const selector of pieces.flatMap((r) => r.selectors)) {
      expect(selector, selector).toMatch(/:has\(~ \.tool\)|:not\(:first-child\)/);
    }
  });

  it("stands an opened line's steps, and what each shows, on the chat edge with the line's words", () => {
    expect(declaredAtTop('.activity-steps', 'padding')).toBe('var(--spacing-1) 0');
    const indented = rulesOf(CSS)
      .filter((r) => decls(r.body).some(([property]) => /^(?:margin|padding)-inline-start$/.test(property)))
      .flatMap((r) => r.selectors)
      .filter((s) => /\.tools\b.*(?:\.tool-more|\.map|\.tool-images)/.test(s));
    expect(indented).toEqual([]);
  });

  it("keeps a wide window's step on one line: its call and its result draw nothing of their own", () => {
    for (const group of ['.tool-call', '.tool-result']) expect(declaredAtTop(group, 'display'), group).toBe('contents');
  });

  describe("a step on a phone, where the result outranks the time (the shell's narrow layout)", () => {
    const PHONE = '[role="main"]:not(.astryx-app-shell-sidenav ~ * *)';
    const ROW = `${PHONE} .tool[data-kind="tool"] .tool-row`;
    const at = (selector: string, property: string) => declaredAtTop(selector, property) ?? '';

    // A step's mark slot on a phone, in each shape of row: plain, one that opens, and one in a fold, a middle step.
    const phone = { classes: [], attrs: { role: 'main' }, holds: [':not(.astryx-app-shell-sidenav ~ * *)'] };
    const wide = { classes: [], attrs: { role: 'main' }, holds: [':is(.astryx-app-shell-sidenav ~ * *)'] };
    const step = {
      classes: ['tool', 'tool-done'],
      attrs: { 'data-kind': 'tool' },
      holds: [':not(:first-child)', ':has(~ .tool)'],
    };
    const opens = [{ classes: ['astryx-collapsible'] }, { classes: ['astryx-collapsible-trigger'] }];
    const fold = [
      { classes: ['tool', 'tool-done'], attrs: { 'data-kind': 'tool-run' } },
      { classes: ['astryx-collapsible'] },
      { classes: ['astryx-collapsible-content'] },
      { classes: [] },
      { classes: ['tool-run-calls'] },
    ];
    const slotIn = (shell: PathElement, ...rows: PathElement[]) => [
      shell,
      { classes: ['tools'] },
      ...rows,
      { classes: ['tool-row'] },
      { classes: ['mark-slot'] },
    ];
    const SHAPES: Record<string, PathElement[]> = {
      'a row': slotIn(phone, step),
      'a row that opens': slotIn(phone, step, ...opens),
      'a row in a fold': slotIn(phone, ...fold, step),
      'a row in a fold that opens': slotIn(phone, ...fold, step, ...opens),
    };
    const MARK = SHAPES['a row'];

    it('wraps the result under the call, whole and at the words’ column, rather than cutting it', () => {
      // The row wraps; its mark stands in the start padding, so a second line starts where the words do.
      expect(at(ROW, 'flex-wrap')).toBe('wrap');
      expect(cascaded(MARK, 'position')?.value).toBe('absolute');
      expect(lengthPx(at(ROW, 'padding-inline-start'))).toBe(
        lengthPx(at('.mark-slot', 'width')) + lengthPx(at('.tool-row', 'gap')),
      );
      // The call leads the first line, so it never wraps alone, and gives way inside (its label cut or wrapped). The
      // result is one piece, its detail and time together, that grows to the line's end, and is cut only when it is
      // longer than a whole line.
      for (const group of ['.tool-call', '.tool-result']) {
        expect(at(`${PHONE} ${group}`, 'display'), group).toBe('flex');
        expect(at(`${PHONE} ${group}`, 'min-width'), group).toBe('0');
      }
      expect(at(`${PHONE} .tool-call`, 'flex')).toBe('0 1 auto');
      expect(at(`${PHONE} .tool-result`, 'flex')).toBe('1 1 auto');
      // A row that does not open keeps its time off the chevron's column by its end padding, not its empty slot.
      expect(at(`${PHONE} .tool[data-kind="tool"] > .tool-row > .chevron-slot`, 'display')).toBe('none');
      expect(lengthPx(at(`${PHONE} .tool[data-kind="tool"] > .tool-row`, 'padding-inline-end'))).toBe(
        lengthPx(at('.chevron-slot', 'width')) +
          lengthPx(at('.tool .astryx-collapsible-trigger > .astryx-icon', 'margin-inline-start')),
      );
    });

    it("keeps a one-line row a wide window's height, its ring on the first line, where the timeline meets it", () => {
      const row = lengthPx('var(--size-element-sm)');
      const ring = lengthPx(at('.tool-ring', 'height'));
      // Whatever the row's line height, its padding keeps one line the height of a wide window's row.
      for (const line of [17, 21]) {
        const padding = lengthPx(at(ROW, 'padding-block').replace('1lh', `${line}px`));
        expect(2 * padding + line, `a ${line}px line`).toBe(row);
      }
      // The ring sits where a wide window centres it in a one-line row, and the pieces of the line stop at it.
      const top = lengthPx(cascaded(MARK, 'padding-block-start')?.value ?? '');
      expect(top + ring / 2).toBe(row / 2);
      const before = rulesOf(CSS).find((r) => r.selectors.some((s) => s.startsWith(PHONE) && s.endsWith('::before')));
      const after = rulesOf(CSS).find((r) => r.selectors.some((s) => s.startsWith(PHONE) && s.endsWith('::after')));
      const set = (rule?: { body: string }) => Object.fromEntries(decls(rule?.body ?? ''));
      expect(set(before)['inset-block']).toBe('0 auto');
      expect(lengthPx(set(before)['block-size'] ?? '')).toBe(top);
      expect(lengthPx(set(after)['inset-block-start'] ?? '')).toBe(top + ring);
      // Each piece is still drawn only between two steps.
      for (const rule of [before, after])
        expect(rule?.selectors.join()).toMatch(/:has\(~ \.tool\)|:not\(:first-child\)/);
    });

    it.each(Object.keys(SHAPES))(
      "places the mark by rules that outrank a wide window's, not by order (%s)",
      (shape) => {
        const path = SHAPES[shape];
        // The slot and the timeline's pieces in it: each phone rule must win on specificity, so that neither moving a
        // rule nor adding one of the same weight above it brings back the wide window's slot.
        const placing: [string, string[]][] = [
          ['', ['position', 'inset-block', 'inset-inline-start', 'align-items', 'padding-block-start']],
          ['::before', ['inset-block', 'block-size']],
          ['::after', ['inset-block-start']],
        ];
        for (const [pseudo, properties] of placing) {
          // A fold draws no timeline between its steps, so its slot has no pieces to place.
          if (pseudo && shape.includes('fold')) continue;
          for (const property of properties) {
            const won = cascaded(path, property, pseudo);
            expect(won?.selector.startsWith(PHONE), `${property}${pseudo}: ${won?.selector}`).toBe(true);
            expect(won?.bySpecificity, `${property}${pseudo}: ${won?.selector}`).toBe(true);
          }
        }
        expect(cascaded(path, 'position')?.value).toBe('absolute');
        // A wide window keeps its own slot: the shell with a sidebar matches no phone rule.
        const besideSidebar = [wide, ...path.slice(1)];
        expect(cascaded(besideSidebar, 'position')?.selector.startsWith(PHONE)).toBe(
          shape.includes('fold') ? undefined : false,
        );
      },
    );

    it('keeps a step with nothing to report on one line, its time at the far edge, so only a result wraps under', () => {
      const row = (holds: string[]) => [phone, { classes: ['tools'] }, step, { classes: ['tool-row'], holds }];
      const empty = row([':has(> .tool-result > .tool-detail:empty)']);
      const full = row([]);
      // A row whose detail cell is empty doesn't wrap, and its result (the time alone) doesn't give way: the call does.
      expect(cascaded(empty, 'flex-wrap')?.value).toBe('nowrap');
      expect(cascaded([...empty, { classes: ['tool-result'] }], 'flex')?.value).toBe('1 0 auto');
      expect(cascaded([...empty, { classes: ['tool-call'] }], 'flex')?.value).toBe('0 1 auto');
      // A row with a result still wraps it whole under the call.
      expect(cascaded(full, 'flex-wrap')?.value).toBe('wrap');
      expect(cascaded([...full, { classes: ['tool-result'] }], 'flex')?.value).toBe('1 1 auto');
    });
  });

  it('pulses the thinking dots in turn, and holds them still under Reduce Motion', () => {
    expect(declaredAtTop('.thinking-dots > span', 'animation')).toMatch(/^thinking-pulse var\(--quail-pulse\) /);
    expect(declaredAtTop('.thinking-dots > span', 'animation-delay')).toBe(
      'calc(var(--quail-pulse) * var(--quail-pulse-at) / 3)',
    );
    const places = [1, 2, 3].map((n) =>
      Number(declaredAtTop(`.thinking-dots > span${n === 1 ? '' : `:nth-child(${n})`}`, '--quail-pulse-at')),
    );
    expect(places).toEqual([0, 1, 2]);
    const still = rulesOf(CSS).filter(
      (r) => r.at.length === 1 && r.at[0] === REDUCE_MOTION && r.selectors.includes('.thinking-dots > span'),
    );
    expect(still.flatMap((r) => decls(r.body))).toContainEqual(['animation', 'none']);
  });

  it.each(THEMES)("reads a change chip's counts at 4.5:1 on its fill (%s)", (theme) => {
    const { band } = tint(theme);
    const fill = paint(declaredAtTop('.tool-change', 'background-color') ?? '', theme, band);
    for (const part of ['.tool-change-added', '.tool-change-removed']) {
      const colour = paint(declaredAtTop(part, 'color') ?? '', theme, fill);
      expect(contrast(colour, fill), part).toBeGreaterThanOrEqual(4.5);
    }
    expect(contrast(paint('var(--color-text-primary)', theme, fill), fill)).toBeGreaterThanOrEqual(4.5);
  });

  it("draws the line and a hovered chip's edge in one token of the theme's, a border nearer the grey", () => {
    expect(themeValue('quail-line')).toBe('color-mix(in oklab, var(--color-border), var(--color-text-secondary) 45%)');
    expect(declaredAtTop('.tools', '--quail-line')).toBeUndefined();
    expect(declaredAtTop('.tool-change:hover', 'border-color')).toBe('var(--quail-line)');
  });

  it('starts the chips on the chat edge, with space only above and below them', () => {
    expect(declaredAtTop('.tool-changes', 'margin')).toBeUndefined();
    expect(declaredAtTop('.tool-changes', 'margin-inline-start')).toBeUndefined();
    expect(declaredAtTop('.tool-changes', 'margin-block')).toBe('var(--spacing-1)');
  });

  it('wraps the chips in a narrow window, rings the one in focus and makes each a target under a finger', () => {
    expect(declaredAtTop('.tool-changes', 'flex-wrap')).toBe('wrap');
    expect(declared('.tool-change:focus-visible', 'outline')).toBe(
      'var(--focus-outline-width) var(--focus-outline-style) var(--focus-outline-color)',
    );
    const coarse = rulesOf(CSS)
      .filter((r) => r.at.includes('@media (pointer: coarse)') && r.selectors.includes('.tool-change'))
      .flatMap((r) => decls(r.body))
      .find(([p]) => p === 'min-block-size')?.[1];
    expect(lengthPx(coarse ?? '')).toBeGreaterThanOrEqual(40);
  });
});
