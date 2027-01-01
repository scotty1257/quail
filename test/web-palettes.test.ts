import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { apart, contrast as ratioOf } from '../src/art/colour';
import {
  ansiColours,
  asThemeName,
  DARK_THEMES,
  LIGHT_THEMES,
  pageColour,
  pagePalette,
  readable,
  type ThemePair,
} from '../src/art/pagethemes';
import { paletteMixtures, palettesCss, paletteTokens } from '../src/art/palettecss';
import { SKY } from '../web/src/pixel/weatherscene';
import {
  ASTRYX,
  CSS,
  composerGrounds,
  contrast,
  declared,
  lightDark,
  paint,
  ROOT,
  resolveVars,
  THEMES,
  themeValue,
  token,
  wearPalettes,
} from './css';
import { faintFocus, MARK, TEXT, unreadableText } from './csscontrast';

/*
 * The page's themes: the stylesheet generated from them, and every rule of contrast quail's own look is held to
 * (test/web-style-rules.test.ts), measured again in each.
 */

const SHEET = join(ROOT, 'web', 'src', 'palettes.css');
// `npm run palettes` sets this to rewrite the stylesheet before the comparison.
if (process.env.UPDATE_PALETTES === '1') writeFileSync(SHEET, palettesCss());

/** The pairs of these tokens, each a [name, token], that look nearer than `least` in a theme worn. */
function closePairs(tokens: string[][], theme: 'light' | 'dark', least: number): string[] {
  const colours = tokens.map(([name, colour]) => [name, paint(`var(--${colour})`, theme, '#000000')]);
  return colours.flatMap(([a, x], i) =>
    colours.slice(i + 1).flatMap(([b, y]) => {
      const distance = apart(x, y);
      return distance < least ? [`${theme} ${a} and ${b}: ${distance.toFixed(1)}`] : [];
    }),
  );
}

/** Each light theme beside the dark one at its place in the list, so every theme is worn once. */
const PAIRS: ThemePair[] = LIGHT_THEMES.map(({ name }, i) => ({ light: name, dark: DARK_THEMES[i].name }));

describe('the themes', () => {
  it('are the nine light and nine dark the author asked for, Fjord first', () => {
    expect(LIGHT_THEMES.map((t) => t.label)).toEqual([
      'Fjord',
      'GitHub Light',
      'One Light',
      'Ayu Light',
      'Catppuccin Latte',
      'Solarized Light',
      'Gruvbox Light',
      'Rosé Pine Dawn',
      'Everforest Light',
    ]);
    expect(DARK_THEMES.map((t) => t.label)).toEqual([
      'Fjord',
      'GitHub Dark',
      'Everforest Dark',
      'One Dark',
      'Catppuccin Mocha',
      'Dracula',
      'Nord',
      'Tokyo Night',
      'Gruvbox Dark',
    ]);
  });

  it('takes a name only for its own scheme, and nothing else a storage or a page could send', () => {
    expect(asThemeName('light', 'github-light')).toBe('github-light');
    expect(asThemeName('dark', 'nord')).toBe('nord');
    expect(asThemeName('light', 'fjord')).toBe('fjord');
    for (const value of ['nord', 'Github-Light', '', '__proto__', 'constructor', null, undefined, 3, ['fjord'], {}])
      expect(asThemeName('light', value), String(value)).toBeUndefined();
  });

  it('draws a name that is no theme as Fjord, and keeps each published page colour as it is', () => {
    expect(pagePalette('dark', 'constructor' as never)).toBe(pagePalette('dark'));
    expect(pagePalette('dark', 'github-light' as never)).toBe(pagePalette('dark'));
    expect(pageColour('dark', 'nord')).toBe('#2e3440');
    expect(pageColour('light', 'solarized-light')).toBe('#fdf6e3');
  });

  it('leaves a colour that reads alone, and moves one that does not only as far as it must', () => {
    const white = () => ['#ffffff'];
    expect(readable('#333333', 'light', [[4.5, white]])).toBe('#333333');
    const moved = readable('#98c379', 'light', [[4.5, white]]);
    expect(ratioOf(moved, '#ffffff')).toBeGreaterThanOrEqual(4.5);
    expect(ratioOf(moved, '#ffffff')).toBeLessThan(4.8);
    // No colour reads at 21:1 on grey, and then it is as far as it goes.
    expect(readable('#98c379', 'dark', [[21, () => ['#808080']]])).toBe('#ffffff');
  });
});

describe('a secondary line', () => {
  it.each([
    ...LIGHT_THEMES.map(({ name }) => ['light', name] as const),
    ...DARK_THEMES.map(({ name }) => ['dark', name] as const),
  ])('is seen to be one beside the ink, in %s %s', (scheme, name) => {
    const { ink, muted } = pagePalette(scheme, name).roles;
    expect(ratioOf(ink, muted)).toBeGreaterThanOrEqual(1.6);
  });
});

describe('the stylesheet', () => {
  it('is what the themes generate (run npm run palettes after changing one)', () => {
    expect(readFileSync(SHEET, 'utf8')).toBe(palettesCss());
  });

  it('leaves the colours Fjord had before there were themes: the Money page’s days and the weather’s headline', () => {
    expect(themeValue('quail-strong-ink')).toBe(themeValue('color-text-primary'));
    expect(declared('.money [data-step="5"]', 'background-color')).toBe('var(--quail-deepest-day)');
    expect(themeValue('quail-deepest-day')).toBe(
      'color-mix(in oklab, var(--quail-chart-1) 85%, var(--quail-strong-ink))',
    );
  });

  it('sets, for each theme, every colour astryx.css sets for Fjord, and names the same Fjord values', () => {
    const fjord = { light: paletteTokens(pagePalette('light')), dark: paletteTokens(pagePalette('dark')) };
    for (const [name, light] of Object.entries(fjord.light))
      expect(lightDark(resolveVars(themeValue(name) ?? '')), `--${name}`).toEqual({ light, dark: fjord.dark[name] });
    // A mixture is written only by a theme that changes it, and the half that stays is Fjord's own.
    for (const scheme of THEMES) expect(paletteMixtures(pagePalette(scheme))).toEqual({});
    for (const { light, dark } of PAIRS.slice(1))
      for (const palette of [pagePalette('light', light), pagePalette('dark', dark)])
        for (const [name, [, fjords]] of Object.entries(paletteMixtures(palette)))
          expect(themeValue(name), `--${name}`).toBe(fjords);
    // What no theme changes: light and shade on glass, and a chart's eight series.
    const KEPT = /^quail-(sidebar-(sheen|edge)|toolbar-button-(fill|edge)|glass-rim|chart-\d)$/;
    const block = ASTRYX.match(/\[data-astryx-theme\]\s*\{([^}]*)\}/)?.[1] ?? '';
    const coloured = [...block.matchAll(/--([\w-]+):\s*light-dark\(/g)].map((m) => m[1]);
    expect(coloured.length).toBeGreaterThan(80);
    expect(coloured.filter((name) => !(name in fjord.light) && !KEPT.test(name))).toEqual([]);
  });

  it('loads after astryx.css and before app.css, in the app and in the terminal’s viewer page', () => {
    for (const page of ['main.tsx', 'viewer-page.tsx']) {
      const source = readFileSync(join(ROOT, 'web', 'src', page), 'utf8');
      const at = ['astryx', 'palettes', 'app'].map((sheet) => source.indexOf(`import './${sheet}.css'`));
      expect(at[0], page).toBeGreaterThan(-1);
      expect(at, page).toEqual([...at].sort((a, b) => a - b));
    }
  });
});

describe.each(PAIRS.slice(1))('$light and $dark', (pair) => {
  beforeAll(() => wearPalettes(pair));
  afterAll(() => wearPalettes());

  const GROUNDS = ['color-background-body', 'color-background-surface', 'color-background-muted', 'quail-code-fill'];

  it('reads every colour quail sets on text, and shows every focus ring', () => {
    expect(unreadableText(CSS)).toEqual([]);
    expect(faintFocus(CSS)).toEqual([]);
  });

  it('reads every text, icon and mode token on every ground, and words on the selected fill', () => {
    const names = [...ASTRYX.matchAll(/--((?:color-(?:text|icon)|quail-mode)-[\w-]+):\s*([^;]+);/g)]
      .filter(([, , value]) => !/^\d/.test(value.trim()))
      .map(([, name]) => name);
    expect(names.length).toBeGreaterThanOrEqual(18);
    for (const theme of THEMES) {
      for (const name of names)
        for (const on of GROUNDS) {
          const ground = token(on)[theme];
          const least = name.endsWith('-disabled') ? MARK : TEXT;
          expect(
            contrast(paint(`var(--${name})`, theme, ground), ground),
            `${theme} ${name} on ${on}`,
          ).toBeGreaterThanOrEqual(least);
        }
      for (const name of ['color-text-primary', 'color-text-secondary'])
        expect(
          contrast(token(name)[theme], token('color-overlay-pressed')[theme]),
          `${theme} ${name}`,
        ).toBeGreaterThanOrEqual(TEXT);
    }
  });

  it('reads code, the terminal’s colours, and the words on a solid fill', () => {
    for (const theme of THEMES) {
      const code = token('quail-code-fill')[theme];
      for (const kind of ['keyword', 'string', 'number', 'function', 'type', 'property', 'tag', 'comment', 'variable'])
        expect(contrast(token(`color-syntax-${kind}`)[theme], code), `${theme} ${kind}`).toBeGreaterThanOrEqual(TEXT);
      const { black, white, brightWhite, brightBlack, ...hues } = ansiColours(theme, pair[theme]);
      for (const [name, colour] of Object.entries(hues))
        expect(contrast(colour, code), `${theme} ansi ${name}`).toBeGreaterThanOrEqual(TEXT);
      expect(contrast(brightBlack, code), `${theme} ansi brightBlack`).toBeGreaterThanOrEqual(MARK);
      expect(contrast(theme === 'dark' ? white : black, code)).toBeGreaterThanOrEqual(TEXT);
      expect(brightWhite).toMatch(/^#[0-9a-f]{6}$/);
      for (const [on, fill] of [
        ['color-on-accent', 'color-accent'],
        ['color-on-error', 'color-error'],
        ['color-on-success', 'color-success'],
        ['color-on-warning', 'color-warning'],
        ['quail-tip-ink', 'quail-tip-fill'],
      ])
        expect(contrast(token(on)[theme], token(fill)[theme]), `${theme} ${on}`).toBeGreaterThanOrEqual(TEXT);
    }
  });

  it('reads the placeholder on the composer’s glass over whatever scrolls under it', () => {
    for (const theme of THEMES)
      for (const [name, ground] of Object.entries(composerGrounds(theme))) {
        const glass = paint('var(--quail-composer-glass)', theme, ground);
        expect(contrast(token('color-text-secondary')[theme], glass), `${theme} over ${name}`).toBeGreaterThanOrEqual(
          TEXT,
        );
      }
  });

  it('shows the pages’ icons and reads their words in the sidebar, on the app’s glass over any desktop too', () => {
    // The window's HUD material over a black, a grey and a white desktop, as test/web-style.test.ts measured it.
    const hud = { dark: [20, 91, 162], light: [113, 174, 235] };
    for (const theme of THEMES) {
      const glass = hud[theme].map((v) =>
        paint('var(--quail-sidebar-glass)', theme, `#${v.toString(16).padStart(2, '0').repeat(3)}`),
      );
      for (const page of ['home', 'sessions', 'projects', 'money', 'assistant', 'pictures', 'extensions'])
        for (const ground of [token('quail-sidebar-fill')[theme], token('color-background-surface')[theme], ...glass]) {
          const vars = { 'quail-page': `var(--quail-page-${page})` };
          const row = declared('.astryx-side-nav-item[data-page][data-selected]', 'background-color') ?? '';
          const tint = paint(row, theme, ground, vars);
          for (const under of [ground, tint]) {
            expect(
              contrast(paint('var(--quail-page)', theme, under, vars), under),
              `${theme} ${page} on ${under}`,
            ).toBeGreaterThanOrEqual(MARK);
            expect(
              contrast(token('color-text-primary')[theme], under),
              `${theme} words on ${under}`,
            ).toBeGreaterThanOrEqual(TEXT);
          }
        }
    }
  });

  it('shows each curve of a graph and its crosshair on a card, and on one in an opened tool row', () => {
    for (const theme of THEMES)
      for (const on of ['color-background-surface', 'quail-code-fill']) {
        const ground = token(on)[theme];
        const strokes = [0, 1, 2, 3].map((i) => declared(`.card-graph-curve[data-curve="${i}"]`, '--card-curve') ?? '');
        expect(new Set(strokes).size).toBe(4);
        for (const stroke of [...strokes, declared('.card-graph-crosshair', 'stroke') ?? ''])
          expect(contrast(paint(stroke, theme, ground), ground), `${theme} ${stroke} on ${on}`).toBeGreaterThanOrEqual(
            MARK,
          );
      }
  });

  it('reads the weather’s words on every sky', () => {
    const ink = token('quail-strong-ink');
    for (const theme of THEMES)
      for (const [kind, skies] of Object.entries(SKY[theme])) {
        // A night scene is dark in a light theme, and its words are then Fjord's: see themeCss.
        if (theme === 'light' && kind === 'night') continue;
        for (const sky of skies) expect(contrast(ink[theme], sky), `${theme} ${kind}`).toBeGreaterThanOrEqual(TEXT);
      }
  });

  it('shows a link as one beside the words around it', () => {
    for (const theme of THEMES)
      expect(
        apart(token('color-text-accent')[theme], token('color-text-primary')[theme]),
        theme,
      ).toBeGreaterThanOrEqual(6.5);
  });

  it('gives each page of the sidebar a colour of its own', () => {
    const PAGES = ['home', 'sessions', 'projects', 'money', 'assistant', 'pictures', 'extensions'];
    for (const theme of THEMES)
      expect(
        closePairs(
          PAGES.map((p) => [p, `quail-page-${p}`]),
          theme,
          6,
        ),
      ).toEqual([]);
  });

  it('tells the kinds of step apart, and each from a failure and a warning', () => {
    const KINDS = ['read', 'search', 'run', 'edit', 'other'].map((k) => [k, `quail-kind-${k}`]);
    const states = ['error', 'warning'].map((s) => [s, `color-text-${s}`]);
    // Everforest's own green and yellow are 6.5 apart.
    for (const theme of THEMES) expect(closePairs([...KINDS, ...states], theme, 6)).toEqual([]);
  });

  it('tells the four modes apart, and each from an error', () => {
    for (const theme of THEMES) {
      const named = Object.entries({
        chat: token('quail-mode-chat')[theme],
        code: token('quail-mode-code')[theme],
        work: token('quail-mode-work')[theme],
        ask: token('quail-mode-ask')[theme],
        error: token('color-error')[theme],
      });
      // Fjord keeps them 8 apart. A published theme has the hues it has, so 5 is the least here.
      for (const [i, [a, x]] of named.entries())
        for (const [b, y] of named.slice(i + 1))
          expect(apart(x, y), `${theme} ${a} and ${b}`).toBeGreaterThanOrEqual(5);
    }
  });
});
