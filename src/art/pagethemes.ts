/**
 * The themes the browser page can be drawn in, by light and dark, as plain data. Fjord (palette.ts) is quail's own and
 * the default; the rest are common editor themes in their published colours. A published colour is for a theme's own
 * page and sizes, and many miss WCAG's contrast on quail's cards and chips, so each is darkened (light) or
 * lightened (dark) until it reads (`readable`), its hue kept, and one that reads already is left as it is.
 *
 * The stylesheet's copy is web/src/palettes.css, generated from here (palettecss.ts).
 */

import { apart, contrast, lighten, mix } from './colour';
import { type CoveyRoles, DARK_PALETTE, FJORD, LIGHT_PALETTE, RISK } from './palette';

/** The two schemes a theme is for. */
export type Scheme = 'light' | 'dark';

/** The colours a theme is made of, by the name its author would give them. */
type Hue = 'red' | 'orange' | 'yellow' | 'green' | 'teal' | 'blue' | 'purple' | 'pink';

/** The kinds of code quail colours apart; the rest of a line is ink or muted. */
type SyntaxKind = 'keyword' | 'string' | 'number' | 'function' | 'type' | 'property' | 'tag';

/** A theme as published: its grounds, its words, its hues, and which hue does what. */
interface ThemeSource extends Record<Hue, string> {
  label: string;
  page: string;
  side: string;
  surface: string;
  code: string;
  fill: string;
  sel: string;
  line: string;
  ink: string;
  muted: string;
  accent: Hue;
  /** The hues of code, work and ask mode, where orange, green or yellow would sit too near another mode's or red. */
  codeMode?: Hue;
  workMode?: Hue;
  askMode?: Hue;
  syntax: Record<SyntaxKind, Hue | `#${string}`>;
}

/** The pages with an icon colour of their own in the sidebar. */
type Page = 'sessions' | 'projects' | 'money' | 'assistant' | 'pictures' | 'extensions';

/** A theme as the page draws it: every colour readable where it is used. */
export interface PagePalette {
  scheme: Scheme;
  roles: CoveyRoles;
  risk: { safe: string; network: string; write: string; exec: string };
  syntax: Record<SyntaxKind, string>;
  /** Code, work and ask mode; chat is the accent. */
  modes: { code: string; work: string; ask: string };
  /** Each page's icon in the sidebar, but home's: that is the accent. */
  pages: Record<Page, string>;
  /** A tool step that searches or edits. */
  kinds: { search: string; edit: string };
  /** How much of the composer's glass is its surface: --quail-composer-glass in astryx.css. */
  composerShare: number;
  /** The sidebar over the desktop in the Mac app, as #rrggbbaa. */
  glass: string;
  /** Ink for words on a sky or a chart's fill, which a soft ink doesn't read on. */
  strongInk: string;
  tip: { fill: string; line: string };
  /** A chart's faint rules, and last month's line on it. */
  chart: { rule: string; before: string };
  /** A lit place on a map. */
  mapLit: string;
}

const LIGHT_SOURCES = {
  'github-light': {
    label: 'GitHub Light',
    page: '#ffffff',
    side: '#f6f8fa',
    surface: '#f6f8fa',
    code: '#f6f8fa',
    fill: '#eaeef2',
    sel: '#dde3e9',
    line: '#d0d7de',
    ink: '#1f2328',
    muted: '#656d76',
    red: '#cf222e',
    orange: '#bc4c00',
    yellow: '#9a6700',
    green: '#1a7f37',
    teal: '#1b7c83',
    blue: '#0969da',
    purple: '#8250df',
    pink: '#bf3989',
    accent: 'blue',
    syntax: {
      keyword: 'red',
      string: '#0a3069',
      number: '#0550ae',
      function: 'purple',
      type: '#953800',
      property: '#0550ae',
      tag: '#116329',
    },
  },
  'one-light': {
    label: 'One Light',
    page: '#fafafa',
    side: '#f0f0f1',
    surface: '#ffffff',
    code: '#f2f2f3',
    fill: '#eaeaeb',
    sel: '#dfdfe1',
    line: '#dbdbdc',
    ink: '#383a42',
    muted: '#696c77',
    red: '#e45649',
    orange: '#986801',
    yellow: '#c18401',
    green: '#50a14f',
    teal: '#0184bc',
    blue: '#4078f2',
    purple: '#a626a4',
    pink: '#ca1243',
    accent: 'blue',
    codeMode: 'purple',
    syntax: {
      keyword: 'purple',
      string: 'green',
      number: 'orange',
      function: 'blue',
      type: 'yellow',
      property: 'red',
      tag: 'red',
    },
  },
  'ayu-light': {
    label: 'Ayu Light',
    page: '#f8f9fa',
    side: '#f3f4f5',
    surface: '#fcfcfc',
    code: '#f3f4f5',
    fill: '#ebeef0',
    sel: '#e4e8eb',
    line: '#d9dde1',
    ink: '#5c6166',
    muted: '#787b80',
    red: '#e65050',
    orange: '#fa8d3e',
    yellow: '#f2ae49',
    green: '#86b300',
    teal: '#4cbf99',
    blue: '#399ee6',
    purple: '#a37acc',
    pink: '#a37acc',
    accent: 'orange',
    codeMode: 'purple',
    askMode: 'blue',
    syntax: {
      keyword: 'orange',
      string: 'green',
      number: 'purple',
      function: 'yellow',
      type: 'blue',
      property: '#f07171',
      tag: '#55b4d4',
    },
  },
  'catppuccin-latte': {
    label: 'Catppuccin Latte',
    page: '#eff1f5',
    side: '#e6e9ef',
    surface: '#f7f8fa',
    code: '#e6e9ef',
    fill: '#dce0e8',
    sel: '#d5d9e2',
    line: '#ccd0da',
    ink: '#4c4f69',
    muted: '#6c6f85',
    red: '#d20f39',
    orange: '#fe640b',
    yellow: '#df8e1d',
    green: '#40a02b',
    teal: '#179299',
    blue: '#1e66f5',
    purple: '#8839ef',
    pink: '#ea76cb',
    accent: 'purple',
    codeMode: 'pink',
    syntax: {
      keyword: 'purple',
      string: 'green',
      number: 'orange',
      function: 'blue',
      type: 'yellow',
      property: 'teal',
      tag: 'blue',
    },
  },
  'solarized-light': {
    label: 'Solarized Light',
    page: '#fdf6e3',
    side: '#f5efdc',
    surface: '#fffbf0',
    code: '#f5efdc',
    fill: '#eee8d5',
    sel: '#e9e2ce',
    line: '#ddd6c1',
    ink: '#586e75',
    muted: '#657b83',
    red: '#dc322f',
    orange: '#cb4b16',
    yellow: '#b58900',
    green: '#859900',
    teal: '#2aa198',
    blue: '#268bd2',
    purple: '#6c71c4',
    pink: '#d33682',
    accent: 'blue',
    codeMode: 'pink',
    workMode: 'teal',
    syntax: {
      keyword: 'green',
      string: 'teal',
      number: 'pink',
      function: 'blue',
      type: 'yellow',
      property: 'purple',
      tag: 'blue',
    },
  },
  'gruvbox-light': {
    label: 'Gruvbox Light',
    page: '#fbf1c7',
    side: '#f2e5bc',
    surface: '#fdf7dd',
    code: '#f4e8be',
    fill: '#ebdbb2',
    sel: '#e0cfa7',
    line: '#d5c4a1',
    ink: '#3c3836',
    muted: '#7c6f64',
    red: '#9d0006',
    orange: '#af3a03',
    yellow: '#b57614',
    green: '#79740e',
    teal: '#427b58',
    blue: '#076678',
    purple: '#8f3f71',
    pink: '#b16286',
    accent: 'blue',
    codeMode: 'purple',
    workMode: 'teal',
    syntax: {
      keyword: 'red',
      string: 'green',
      number: 'purple',
      function: 'teal',
      type: 'yellow',
      property: 'blue',
      tag: 'orange',
    },
  },
  'rose-pine-dawn': {
    label: 'Rosé Pine Dawn',
    page: '#faf4ed',
    side: '#f4ede8',
    surface: '#fffaf3',
    code: '#f4ede8',
    fill: '#f2e9e1',
    sel: '#ebe2dc',
    line: '#dfdad9',
    ink: '#575279',
    muted: '#797593',
    red: '#b4637a',
    orange: '#d7827e',
    yellow: '#ea9d34',
    green: '#286983',
    teal: '#6d8f89',
    blue: '#56949f',
    purple: '#907aa9',
    pink: '#907aa9',
    // Its own accent is the purple, which dark enough to read is hardly told from its purple ink.
    accent: 'green',
    codeMode: 'yellow',
    workMode: 'purple',
    askMode: 'teal',
    syntax: {
      keyword: 'green',
      string: 'yellow',
      number: 'orange',
      function: 'orange',
      type: 'blue',
      property: 'purple',
      tag: 'blue',
    },
  },
  'everforest-light': {
    label: 'Everforest Light',
    page: '#fdf6e3',
    side: '#f4f0d9',
    surface: '#fffbef',
    code: '#f4f0d9',
    fill: '#efebd4',
    sel: '#e8e4cd',
    line: '#d8d3bc',
    ink: '#5c6a72',
    muted: '#829181',
    red: '#f85552',
    orange: '#f57d26',
    yellow: '#dfa000',
    green: '#8da101',
    teal: '#35a77c',
    blue: '#3a94c5',
    purple: '#df69ba',
    pink: '#df69ba',
    accent: 'green',
    workMode: 'blue',
    syntax: {
      keyword: 'red',
      string: 'teal',
      number: 'purple',
      function: 'green',
      type: 'yellow',
      property: 'blue',
      tag: 'orange',
    },
  },
} as const satisfies Record<string, ThemeSource>;

const DARK_SOURCES = {
  'github-dark': {
    label: 'GitHub Dark',
    page: '#0d1117',
    side: '#11161d',
    surface: '#161b22',
    code: '#151a21',
    fill: '#21262d',
    sel: '#2a3038',
    line: '#30363d',
    ink: '#e6edf3',
    muted: '#8b949e',
    red: '#f85149',
    orange: '#f0883e',
    yellow: '#d29922',
    green: '#3fb950',
    teal: '#39c5cf',
    blue: '#58a6ff',
    purple: '#bc8cff',
    pink: '#f778ba',
    accent: 'blue',
    syntax: {
      keyword: '#ff7b72',
      string: '#a5d6ff',
      number: '#79c0ff',
      function: '#d2a8ff',
      type: '#ffa657',
      property: '#79c0ff',
      tag: '#7ee787',
    },
  },
  'everforest-dark': {
    label: 'Everforest Dark',
    page: '#2d353b',
    side: '#2f383e',
    surface: '#323c41',
    code: '#272e33',
    fill: '#3a454a',
    sel: '#414b50',
    line: '#475258',
    ink: '#d3c6aa',
    muted: '#9da9a0',
    red: '#e67e80',
    orange: '#e69875',
    yellow: '#dbbc7f',
    green: '#a7c080',
    teal: '#83c092',
    blue: '#7fbbb3',
    purple: '#d699b6',
    pink: '#d699b6',
    accent: 'green',
    codeMode: 'yellow',
    askMode: 'purple',
    workMode: 'blue',
    syntax: {
      keyword: 'red',
      string: 'teal',
      number: 'purple',
      function: 'green',
      type: 'yellow',
      property: 'blue',
      tag: 'orange',
    },
  },
  'one-dark': {
    label: 'One Dark',
    page: '#282c34',
    side: '#2a2e37',
    surface: '#2d323b',
    code: '#21252b',
    fill: '#333842',
    sel: '#3a3f4b',
    line: '#3e4451',
    ink: '#abb2bf',
    muted: '#828997',
    red: '#e06c75',
    orange: '#d19a66',
    yellow: '#e5c07b',
    green: '#98c379',
    teal: '#56b6c2',
    blue: '#61afef',
    purple: '#c678dd',
    pink: '#c678dd',
    accent: 'blue',
    syntax: {
      keyword: 'purple',
      string: 'green',
      number: 'orange',
      function: 'blue',
      type: 'yellow',
      property: 'red',
      tag: 'red',
    },
  },
  'catppuccin-mocha': {
    label: 'Catppuccin Mocha',
    page: '#1e1e2e',
    side: '#232334',
    surface: '#28283a',
    code: '#181825',
    fill: '#313244',
    sel: '#3a3b4f',
    line: '#45475a',
    ink: '#cdd6f4',
    muted: '#a6adc8',
    red: '#f38ba8',
    orange: '#fab387',
    yellow: '#f9e2af',
    green: '#a6e3a1',
    teal: '#94e2d5',
    blue: '#89b4fa',
    purple: '#cba6f7',
    pink: '#f5c2e7',
    accent: 'purple',
    syntax: {
      keyword: 'purple',
      string: 'green',
      number: 'orange',
      function: 'blue',
      type: 'yellow',
      property: 'teal',
      tag: 'blue',
    },
  },
  dracula: {
    label: 'Dracula',
    page: '#282a36',
    side: '#2b2d3a',
    surface: '#2f313f',
    code: '#21222c',
    fill: '#373949',
    sel: '#3f4255',
    line: '#484b5f',
    ink: '#f8f8f2',
    muted: '#a4acc9',
    red: '#ff5555',
    orange: '#ffb86c',
    yellow: '#f1fa8c',
    green: '#50fa7b',
    teal: '#8be9fd',
    blue: '#8be9fd',
    purple: '#bd93f9',
    pink: '#ff79c6',
    accent: 'purple',
    syntax: {
      keyword: 'pink',
      string: 'yellow',
      number: 'purple',
      function: 'green',
      type: 'teal',
      property: 'teal',
      tag: 'pink',
    },
  },
  nord: {
    label: 'Nord',
    page: '#2e3440',
    side: '#313745',
    surface: '#353c4a',
    code: '#292e39',
    fill: '#3b4252',
    sel: '#414a5b',
    line: '#4c566a',
    ink: '#e5e9f0',
    muted: '#aeb8ca',
    red: '#bf616a',
    orange: '#d08770',
    yellow: '#ebcb8b',
    green: '#a3be8c',
    teal: '#8fbcbb',
    blue: '#81a1c1',
    purple: '#b48ead',
    pink: '#b48ead',
    accent: 'blue',
    codeMode: 'yellow',
    askMode: 'purple',
    syntax: {
      keyword: 'blue',
      string: 'green',
      number: 'purple',
      function: '#88c0d0',
      type: 'teal',
      property: 'teal',
      tag: 'blue',
    },
  },
  'tokyo-night': {
    label: 'Tokyo Night',
    page: '#1a1b26',
    side: '#1e202e',
    surface: '#24283b',
    code: '#16161e',
    fill: '#292e42',
    sel: '#30364e',
    line: '#3b4261',
    ink: '#c0caf5',
    muted: '#9aa5ce',
    red: '#f7768e',
    orange: '#ff9e64',
    yellow: '#e0af68',
    green: '#9ece6a',
    teal: '#7dcfff',
    blue: '#7aa2f7',
    purple: '#bb9af7',
    pink: '#bb9af7',
    accent: 'blue',
    syntax: {
      keyword: 'purple',
      string: 'green',
      number: 'orange',
      function: 'blue',
      type: 'yellow',
      property: '#73daca',
      tag: 'red',
    },
  },
  'gruvbox-dark': {
    label: 'Gruvbox Dark',
    page: '#282828',
    side: '#2d2c2b',
    surface: '#32302f',
    code: '#1d2021',
    fill: '#3c3836',
    sel: '#45403d',
    line: '#504945',
    ink: '#ebdbb2',
    muted: '#a89984',
    red: '#fb4934',
    orange: '#fe8019',
    yellow: '#fabd2f',
    green: '#b8bb26',
    teal: '#8ec07c',
    blue: '#83a598',
    purple: '#d3869b',
    pink: '#d3869b',
    accent: 'blue',
    syntax: {
      keyword: 'red',
      string: 'green',
      number: 'purple',
      function: 'teal',
      type: 'yellow',
      property: 'blue',
      tag: 'orange',
    },
  },
} as const satisfies Record<string, ThemeSource>;

/** A light theme's name, as the page stores it and as `data-palette` carries it. */
export type LightTheme = 'fjord' | keyof typeof LIGHT_SOURCES;
/** A dark theme's name. */
export type DarkTheme = 'fjord' | keyof typeof DARK_SOURCES;
/** Any theme's name. Only Fjord is both light and dark. */
export type ThemeName = LightTheme | DarkTheme;
/** The themes chosen: one for each scheme. */
export interface ThemePair {
  light: LightTheme;
  dark: DarkTheme;
}

/** quail's own look on both sides, until the reader chooses. */
export const DEFAULT_PAIR: ThemePair = { light: 'fjord', dark: 'fjord' };

const SOURCES: Record<Scheme, Record<string, ThemeSource>> = { light: LIGHT_SOURCES, dark: DARK_SOURCES };

const named = <Name extends string>(sources: Record<string, ThemeSource>) => [
  { name: 'fjord' as Name, label: 'Fjord' },
  ...Object.entries(sources).map(([name, { label }]) => ({ name: name as Name, label })),
];

/** The light and the dark themes, in the order Settings lists them. */
export const LIGHT_THEMES = named<LightTheme>(LIGHT_SOURCES);
export const DARK_THEMES = named<DarkTheme>(DARK_SOURCES);

/** `value` as a theme of `scheme`, or undefined: it comes from a page's storage or a renderer and may be anything. */
export function asThemeName<S extends Scheme>(scheme: S, value: unknown): ThemePair[S] | undefined {
  const isName = value === 'fjord' || (typeof value === 'string' && Object.hasOwn(SOURCES[scheme], value));
  return isName ? (value as ThemePair[S]) : undefined;
}

/** Words at WCAG's 4.5:1; marks and icons at 3:1. A margin over each keeps a rounded channel from missing it. */
const TEXT = 4.55;
const MARK = 3.05;
/** Body text is read at length, so it stands further off the page than the least. */
const INK = 7.05;

/** How much lightness each try adds or takes: fine enough that a colour stops just past its contrast. */
const STEP = 0.005;

/** What a colour must stand off: the contrast to keep, and the grounds to keep it on, some made from the colour. */
type Needs = [least: number, grounds: (colour: string) => string[]][];

/** `colour`, darkened (light) or lightened (dark) until it meets every need; itself when it does already. */
export function readable(colour: string, scheme: Scheme, needs: Needs): string {
  const reads = (c: string) => needs.every(([least, grounds]) => grounds(c).every((g) => contrast(c, g) >= least));
  for (let moved = 0; moved < 1; moved += STEP) {
    const tried = moved === 0 ? colour : lighten(colour, scheme === 'light' ? -moved : moved);
    if (reads(tried)) return tried;
  }
  return scheme === 'light' ? '#000000' : '#ffffff';
}

/** `colour` at `alpha`, from 0 to 1, as #rrggbbaa. */
const withAlpha = (colour: string, alpha: number) =>
  `${colour}${Math.round(alpha * 255)
    .toString(16)
    .padStart(2, '0')}`;

/** The sidebar over the desktop: opaque enough that its words read over a black or a white one. */
const GLASS_ALPHA: Record<Scheme, number> = { light: 0.86, dark: 0.9 };

const HUES = ['red', 'orange', 'yellow', 'green', 'teal', 'blue', 'purple', 'pink'] as const;
/** How much of a mode's or a status's colour its tint holds: --quail-mode-tint and the banners' in astryx.css. */
const TINT = 0.14;
/** How much ink a hover lays over a ground, and a turn a little less: --color-overlay-hover and .turn-band. */
const HOVER = 0.06;
/** How much of the accent its tint holds, as --color-accent-muted's alpha does. */
const ACCENT_TINT: Record<Scheme, number> = { light: 0.14, dark: 0.2 };
/** The share of surface in Fjord's composer glass, and the most another theme's may take to keep its muted words. */
const COMPOSER_SHARE = { least: 0.83, most: 0.95 };
/** How far ink stands from muted, as a contrast, so a secondary line is seen to be one. Fjord's are 2.4 and 2. */
const INK_OVER_MUTED = 1.6;
/** Colours told apart at an icon's size: an OKLab distance, × 100, tried from the first down to the last. */
const APART = { most: 8, least: 5 };
/**
 * The grounds of data that a theme's ink may be too soft for: the palest-inked sky of the weather's (weatherscene.ts)
 * and the deepest step of the Money page's days that still takes ink (app.css, .money [data-step="4"]),
 * which is the chart's first colour.
 */
export const DATA_GROUNDS: Record<Scheme, { sky: string; chart: string }> = {
  light: { sky: '#aabfc9', chart: '#257de0' },
  dark: { sky: '#3a4756', chart: '#338ced' },
};

/**
 * A colour for each of `wanted`, all told apart from each other and from `taken`: the wanted one where it is, else the
 * nearest to it of `others` that is. The distance asked for comes down until there is an answer, as a theme may have few hues.
 */
function pickApart(wanted: string[], others: string[], taken: string[]): string[] {
  const choices = wanted.map((colour) => [colour, ...others.toSorted((a, b) => apart(a, colour) - apart(b, colour))]);
  const pick = (least: number, picked: string[]): string[] | undefined => {
    if (picked.length === wanted.length) return picked;
    for (const colour of choices[picked.length]) {
      if ([...taken, ...picked].some((other) => apart(colour, other) < least)) continue;
      const rest = pick(least, [...picked, colour]);
      if (rest) return rest;
    }
    return undefined;
  };
  for (let least = APART.most; least >= APART.least; least -= 0.5) {
    const picked = pick(least, []);
    if (picked) return picked;
  }
  return wanted;
}

/** A published theme as the page draws it. */
function resolve(scheme: Scheme, source: ThemeSource): PagePalette {
  const { page, side, surface, code, fill, sel, line } = source;
  const grounds = [page, side, surface, code, fill];
  const ownInk = readable(source.ink, scheme, [
    [INK, () => [page, surface]],
    [TEXT, () => [...grounds, sel]],
  ]);
  /** Words in a hue also sit on a tint of it over the page or a card: a mode's tag, a selected row, a banner. */
  const onTints = (c: string) => [
    ...grounds,
    mix(page, ownInk, HOVER),
    ...[page, side, surface].map((g) => mix(g, c, TINT)),
  ];
  const text = (colour: string) => readable(colour, scheme, [[TEXT, onTints]]);
  const hue = Object.fromEntries(HUES.map((h) => [h, text(source[h])])) as Record<Hue, string>;
  // The accent's own tint (--color-accent-muted) is deeper in the dark.
  const accentTint = (c: string) => [page, surface].map((g) => mix(g, c, ACCENT_TINT[scheme]));
  const accent = readable(hue[source.accent], scheme, [
    [TEXT, onTints],
    [TEXT, accentTint],
  ]);
  const mutedOnPlain = readable(source.muted, scheme, [
    [TEXT, () => [...grounds, sel, mix(page, ownInk, HOVER)]],
    [MARK, () => [line]],
  ]);
  // The composer's placeholder, on its glass over the accent scrolling under it. A bright accent would whiten every
  // muted word on the page, so the glass is made less clear first, and the words move only for what that leaves.
  const placeholderGround = (share: number) => mix(accent, surface, share);
  let composerShare = COMPOSER_SHARE.least;
  while (composerShare < COMPOSER_SHARE.most && contrast(mutedOnPlain, placeholderGround(composerShare)) < TEXT)
    composerShare = Math.round(composerShare * 100 + 1) / 100;
  const muted = readable(mutedOnPlain, scheme, [[TEXT, () => [placeholderGround(composerShare)]]]);
  const ink = readable(ownInk, scheme, [[INK_OVER_MUTED, () => [muted]]]);
  const syntaxOf = (kind: SyntaxKind) => {
    const colour = source.syntax[kind];
    return readable(colour.startsWith('#') ? colour : source[colour as Hue], scheme, [
      [TEXT, () => grounds.map((g) => mix(g, ink, HOVER))],
    ]);
  };
  const onSolid = scheme === 'light' ? '#ffffff' : page;
  const roles: CoveyRoles = {
    ...{ page, side, surface, code, fill, sel, line, ink, muted, accent },
    onAccent: onSolid,
    you: fill,
    danger: hue.red,
    onDanger: onSolid,
    ok: hue.green,
    onOk: onSolid,
    onWarning: onSolid,
    toast: ink,
    onToast: scheme === 'light' ? surface : page,
  };
  // The hues in the order of the colour wheel, each blended with the next, and all of them a shade further from the page.
  const blends = HUES.map((h, i) => text(mix(source[h], source[HUES[(i + 1) % HUES.length]], 0.5)));
  const plain = [...HUES.map((h) => hue[h]), ...blends];
  const shades = [...plain, ...plain.map((colour) => lighten(colour, scheme === 'light' ? -0.08 : 0.08))];
  const [projects, sessions, money, assistant, extensions, pictures] = pickApart(
    [hue.green, hue.blue, hue.teal, hue.orange, hue.yellow, hue.pink],
    shades,
    [accent],
  );
  const [search, edit] = pickApart([hue.blue, hue.pink], shades, [hue.green, ink, muted, hue.red, hue.yellow]);
  return {
    scheme,
    roles,
    risk: { safe: hue.blue, network: hue.teal, write: hue.yellow, exec: hue.orange },
    syntax: {
      keyword: syntaxOf('keyword'),
      string: syntaxOf('string'),
      number: syntaxOf('number'),
      function: syntaxOf('function'),
      type: syntaxOf('type'),
      property: syntaxOf('property'),
      tag: syntaxOf('tag'),
    },
    modes: {
      code: hue[source.codeMode ?? 'orange'],
      work: hue[source.workMode ?? 'green'],
      ask: hue[source.askMode ?? 'yellow'],
    },
    pages: { sessions, projects, money, assistant, pictures, extensions },
    kinds: { search, edit },
    composerShare,
    glass: withAlpha(scheme === 'light' ? surface : mix(page, side, 0.5), GLASS_ALPHA[scheme]),
    strongInk: readable(ink, scheme, [
      [TEXT, () => [DATA_GROUNDS[scheme].sky, mix(surface, DATA_GROUNDS[scheme].chart, 0.65)]],
    ]),
    tip: { fill: scheme === 'light' ? surface : sel, line: scheme === 'light' ? line : mix(sel, ink, 0.1) },
    chart: { rule: mix(line, surface, 0.5), before: readable(line, scheme, [[MARK, () => [surface, page]]]) },
    mapLit: hue.orange,
  };
}

/** Fjord as the stylesheet has it (web/src/astryx.css), where each value has its reason. */
const FJORD_PALETTE: Record<Scheme, PagePalette> = {
  light: {
    scheme: 'light',
    roles: FJORD.light,
    risk: RISK.light,
    syntax: {
      keyword: '#9a4b2c',
      string: '#2f6f4a',
      number: '#7a5a1c',
      function: '#6b3a72',
      type: '#4d6380',
      property: '#4d6380',
      tag: '#9a2f22',
    },
    modes: { code: '#985200', work: '#2f6f4a', ask: '#69570b' },
    pages: {
      ...{ sessions: '#2f5288', projects: '#2f6f4a', money: '#17646b' },
      ...{ assistant: '#985200', pictures: '#9a4b2c', extensions: '#69570b' },
    },
    composerShare: COMPOSER_SHARE.least,
    kinds: { search: '#2f5288', edit: '#8a3f6e' },
    glass: '#f7ffff9e',
    strongInk: FJORD.light.ink,
    tip: { fill: '#f4f8f8', line: '#c3d3d3' },
    chart: { rule: '#dfe8e8', before: '#7c9090' },
    mapLit: '#9a4b2c',
  },
  dark: {
    scheme: 'dark',
    roles: FJORD.dark,
    risk: RISK.dark,
    syntax: {
      keyword: '#d08a63',
      string: '#9fd1ae',
      number: '#d8bd8e',
      function: '#d3a6da',
      type: '#9aaac0',
      property: '#8ea3c2',
      tag: '#ef9c86',
    },
    modes: { code: '#dc8a48', work: '#9fd1ae', ask: '#e3b46a' },
    pages: {
      ...{ sessions: '#9ab6e0', projects: '#9fd1ae', money: '#7fc9cf' },
      ...{ assistant: '#dc8a48', pictures: '#d38d66', extensions: '#e3b46a' },
    },
    composerShare: COMPOSER_SHARE.least,
    kinds: { search: '#9ab6e0', edit: '#dba3c6' },
    glass: '#0d1a1ab5',
    strongInk: FJORD.dark.ink,
    tip: { fill: '#2e3f3f', line: '#3d4e4e' },
    chart: { rule: '#243434', before: '#6b8282' },
    mapLit: '#d08a63',
  },
};

const resolved = new Map<string, PagePalette>();

/** The colours of a theme, worked out the first time they are asked for. A name that is no theme's is Fjord. */
export function pagePalette(scheme: Scheme, name: ThemeName = 'fjord'): PagePalette {
  const source = Object.hasOwn(SOURCES[scheme], name) ? SOURCES[scheme][name] : undefined;
  if (!source) return FJORD_PALETTE[scheme];
  const key = `${scheme} ${name}`;
  const palette = resolved.get(key) ?? resolve(scheme, source);
  resolved.set(key, palette);
  return palette;
}

/** What the composer's glass looks like over each thing that scrolls under it: the grounds of what stands on it. */
export function composerGlass(scheme: Scheme, name: ThemeName = 'fjord'): string[] {
  const { roles: c, composerShare } = pagePalette(scheme, name);
  const under = [c.page, c.surface, c.code, c.fill, c.you, c.sel, c.accent, mix(c.page, c.accent, ACCENT_TINT[scheme])];
  return under.map((ground) => mix(ground, c.surface, composerShare));
}

/** A theme's page colour, for the browser's chrome and a window before it paints. */
export const pageColour = (scheme: Scheme, name: ThemeName = 'fjord'): string => pagePalette(scheme, name).roles.page;

/** The sixteen colours a program in the terminal pane may ask for, by ANSI's names. */
export type AnsiColours = Record<
  | 'black'
  | 'red'
  | 'green'
  | 'yellow'
  | 'blue'
  | 'magenta'
  | 'cyan'
  | 'white'
  | 'brightBlack'
  | 'brightRed'
  | 'brightGreen'
  | 'brightYellow'
  | 'brightBlue'
  | 'brightMagenta'
  | 'brightCyan'
  | 'brightWhite',
  string
>;

/**
 * Fjord's bright magenta: the plum a step lighter, as each bright is a step off its colour, so a program that sets the
 * two apart still can. Light reads 5.3:1 on the light code colour; dark 10:1 on the dark.
 */
const BRIGHT_PLUM: Record<Scheme, string> = { light: '#844a8c', dark: '#e3c2e8' };

/**
 * A theme's ANSI colours. Fjord's hues are Covey's, the terminal UI's own. Another theme's are its own hues, its
 * brights a step further from the page, so bright never reads worse than plain.
 */
export function ansiColours(scheme: Scheme, name: ThemeName = 'fjord'): AnsiColours {
  const { roles: c, risk } = pagePalette(scheme, name);
  const shades = {
    black: scheme === 'dark' ? c.sel : c.ink,
    white: scheme === 'dark' ? c.muted : c.surface,
  };
  const source = SOURCES[scheme][name];
  if (!source) {
    const p = scheme === 'dark' ? DARK_PALETTE : LIGHT_PALETTE;
    return {
      ...shades,
      red: c.danger,
      green: c.ok,
      yellow: risk.write,
      blue: p.accent,
      magenta: c.accent,
      cyan: risk.network,
      brightBlack: p.faint,
      brightRed: risk.exec,
      brightGreen: c.ok,
      brightYellow: p.buff,
      brightBlue: p.link,
      brightMagenta: BRIGHT_PLUM[scheme],
      brightCyan: p.mist,
      brightWhite: scheme === 'dark' ? p.cream : c.page,
    };
  }
  const magenta = readable(source.purple, scheme, [[TEXT, () => [c.code]]]);
  const bright = (colour: string) => mix(colour, scheme === 'dark' ? '#ffffff' : '#000000', 0.15);
  return {
    ...shades,
    red: c.danger,
    green: c.ok,
    yellow: risk.write,
    blue: risk.safe,
    magenta,
    cyan: risk.network,
    brightBlack: readable(mix(c.muted, c.code, 0.3), scheme, [[MARK, () => [c.code]]]),
    brightRed: bright(c.danger),
    brightGreen: bright(c.ok),
    brightYellow: bright(risk.write),
    brightBlue: bright(risk.safe),
    brightMagenta: bright(magenta),
    brightCyan: bright(risk.network),
    brightWhite: scheme === 'dark' ? '#ffffff' : c.page,
  };
}
