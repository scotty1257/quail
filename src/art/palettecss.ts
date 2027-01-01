/**
 * The page's themes as a stylesheet: web/src/palettes.css, which `npm run palettes` writes and
 * test/web-palettes.test.ts holds equal to this. astryx.css is Fjord; each other theme overrides its tokens under
 * `data-palette` on <html>, which web/theme.js sets before the first paint.
 */

import { contrast, mix } from './colour';
import {
  DARK_THEMES,
  DATA_GROUNDS,
  LIGHT_THEMES,
  type PagePalette,
  pagePalette,
  readable,
  type Scheme,
  type ThemeName,
} from './pagethemes';

/** Fjord's colours of data, which keep their hues in every theme and move only where a theme's card needs it. */
const DATA_COLOURS: Record<Scheme, Record<string, [colour: string, least: number]>> = {
  light: {
    'quail-temp-freezing': ['#6a4fb0', 3.05],
    'quail-temp-cold': ['#2f68c0', 3.05],
    'quail-temp-cool': ['#0f7f8c', 3.05],
    'quail-temp-mild': ['#3f8038', 3.05],
    'quail-temp-warm': ['#a87400', 3.05],
    'quail-temp-hot': ['#c4560f', 3.05],
    'quail-temp-scorching': ['#b8292f', 3.05],
    'quail-compare-2': ['#2f68c0', 3.05],
    'quail-chart-line': ['#3b78b8', 4.3],
  },
  dark: {
    'quail-temp-freezing': ['#a99af0', 3.05],
    'quail-temp-cold': ['#6ea6f2', 3.05],
    'quail-temp-cool': ['#52c3cc', 3.05],
    'quail-temp-mild': ['#8fcb74', 3.05],
    'quail-temp-warm': ['#ecc04f', 3.05],
    'quail-temp-hot': ['#f0924a', 3.05],
    'quail-temp-scorching': ['#ec6a62', 3.05],
    'quail-compare-2': ['#2f8fd0', 3.05],
    'quail-chart-line': ['#7fb2e5', 4.3],
  },
};

/** `#rrggbb` as the `rgb(r g b / a%)` a shadow is written in. */
const shadow = (hex: string, percent: number) =>
  `rgb(${[1, 3, 5].map((i) => Number.parseInt(hex.slice(i, i + 2), 16)).join(' ')} / ${percent}%)`;

/** Every colour token a theme sets, without its dashes, in the order astryx.css declares them. */
export function paletteTokens(p: PagePalette): Record<string, string> {
  const c = p.roles;
  const isLight = p.scheme === 'light';
  const all = (names: string[], colour: string) => Object.fromEntries(names.map((name) => [name, colour]));
  const data = Object.entries(DATA_COLOURS[p.scheme]).map(([name, [colour, least]]) => [
    name,
    readable(colour, p.scheme, [[least, () => [c.surface]]]),
  ]);
  return {
    'color-background-body': c.page,
    ...all(
      ['color-background-surface', 'color-background-card', 'color-background-popover', 'quail-composer-fill'],
      c.surface,
    ),
    ...all(['color-background-muted', 'color-background-gray'], c.fill),
    'quail-code-fill': c.code,
    ...all(
      ['color-border', 'color-border-control', 'color-border-emphasized', 'color-border-gray', 'quail-composer-border'],
      c.line,
    ),
    ...all(['color-text-primary', 'color-icon-primary', 'color-text-gray', 'color-syntax-variable'], c.ink),
    ...all(
      [
        'color-text-secondary',
        'color-icon-secondary',
        'color-icon-gray',
        'color-syntax-comment',
        'color-syntax-operator',
        'color-syntax-punctuation',
        'quail-switch-thumb-off',
      ],
      c.muted,
    ),
    ...all(
      [
        'color-accent',
        'color-text-accent',
        'color-icon-accent',
        'color-info',
        'color-text-info',
        'quail-mode-chat',
        'quail-switch-on',
      ],
      c.accent,
    ),
    'color-accent-muted': `${c.accent}${isLight ? '24' : '33'}`,
    ...all(['color-on-accent', 'color-on-info'], c.onAccent),
    'color-overlay-pressed': c.sel,
    ...all(['color-error', 'color-text-error'], c.danger),
    'color-on-error': c.onDanger,
    ...all(['color-success', 'color-text-success'], c.ok),
    'color-on-success': c.onOk,
    ...all(['color-warning', 'color-text-warning'], p.risk.write),
    'color-on-warning': c.onWarning,
    'color-syntax-keyword': p.syntax.keyword,
    'color-syntax-string': p.syntax.string,
    ...all(['color-syntax-number', 'color-syntax-constant', 'color-syntax-attribute'], p.syntax.number),
    'color-syntax-function': p.syntax.function,
    'color-syntax-type': p.syntax.type,
    'color-syntax-property': p.syntax.property,
    'color-syntax-tag': p.syntax.tag,
    'quail-sidebar-fill': c.side,
    'quail-sidebar-glass': p.glass,
    'quail-strong-ink': p.strongInk,
    'quail-composer-shadow-colour': isLight ? shadow(c.ink, 16) : shadow('#000000', 45),
    'quail-map-lit': p.mapLit,
    'quail-mode-code': p.modes.code,
    'quail-mode-work': p.modes.work,
    'quail-mode-ask': p.modes.ask,
    ...Object.fromEntries(Object.entries(p.pages).map(([page, colour]) => [`quail-page-${page}`, colour])),
    'quail-kind-search': p.kinds.search,
    'quail-kind-edit': p.kinds.edit,
    'quail-tip-fill': p.tip.fill,
    'quail-tip-ink': c.ink,
    'quail-tip-line': p.tip.line,
    ...Object.fromEntries(data),
    'quail-chart-rule': p.chart.rule,
    'quail-chart-before': p.chart.before,
    'quail-bubble-user': c.you,
  };
}

/** The Money page's deepest day: its chart colour drawn toward the strong ink, this much of it left. */
const DEEPEST_DAY = { fjord: 85, eased: 80 };
const deepestDay = (percent: number) =>
  `color-mix(in oklab, var(--quail-chart-1) ${percent}%, var(--quail-strong-ink))`;
const composerGlass = (share: number) =>
  `color-mix(in srgb, var(--quail-composer-fill) ${Math.round(share * 100)}%, transparent)`;

/** The tokens that are a mixture, which a theme sets only where Fjord's share of it doesn't read: [its own, Fjord's]. */
export function paletteMixtures(p: PagePalette): Record<string, [own: string, fjord: string]> {
  const fjordShare = pagePalette(p.scheme).composerShare;
  const day = mix(DATA_GROUNDS[p.scheme].chart, p.strongInk, 1 - DEEPEST_DAY.fjord / 100);
  return {
    ...(p.composerShare !== fjordShare && {
      'quail-composer-glass': [composerGlass(p.composerShare), composerGlass(fjordShare)],
    }),
    ...(contrast(p.roles.onAccent, day) < 4.6 && {
      'quail-deepest-day': [deepestDay(DEEPEST_DAY.eased), deepestDay(DEEPEST_DAY.fjord)],
    }),
  };
}

/**
 * One theme's rules. Each token keeps Fjord's colour for the other scheme, so a part of the page that forces it (the
 * weather's night sky is dark in a light theme) still has a whole palette. <html> carries Astryx's tokens as well as
 * the element Astryx wraps the app in, so both are named.
 */
function themeCss(scheme: Scheme, name: ThemeName): string {
  const root = `:root[data-palette="${name}"]`;
  const own = paletteTokens(pagePalette(scheme, name));
  const fjord = paletteTokens(pagePalette(scheme === 'light' ? 'dark' : 'light'));
  const tokens = Object.entries(own).map(([token, colour]) => {
    const [light, dark] = scheme === 'light' ? [colour, fjord[token]] : [fjord[token], colour];
    return `  --${token}: light-dark(${light}, ${dark});`;
  });
  const mixtures = Object.entries(paletteMixtures(pagePalette(scheme, name))).map(([token, [mine, fjords]]) => {
    const [light, dark] = scheme === 'light' ? [mine, fjords] : [fjords, mine];
    return [`  --${token}: light-dark(`, `    ${light},`, `    ${dark}`, '  );'].join('\n');
  });
  return [
    `${root},`,
    `${root} [data-astryx-theme] {`,
    ...tokens,
    ...mixtures,
    '}',
    '',
    '/* The page before Astryx draws. */',
    `${root} {`,
    `  background-color: ${own['color-background-body']};`,
    '}',
  ].join('\n');
}

/** The whole of web/src/palettes.css. */
export function palettesCss(): string {
  const others = (themes: { name: ThemeName }[]) => themes.map((t) => t.name).filter((name) => name !== 'fjord');
  return [
    '/*',
    " * The page's themes other than Fjord, generated from src/art/pagethemes.ts: change a colour there and run",
    ' * `npm run palettes`. A theme is drawn while <html> carries its name in data-palette (web/theme.js and',
    ' * web/src/theme.ts set it).',
    ' */',
    ...others(LIGHT_THEMES).map((name) => `\n${themeCss('light', name)}`),
    ...others(DARK_THEMES).map((name) => `\n${themeCss('dark', name)}`),
    '',
  ].join('\n');
}
