/**
 * quail's colours as plain data, shared by the terminal UI and the browser client. Nothing in src/art imports from
 * outside src/art, so the web bundle can use it. The terminal is drawn in Covey, the browser in Fjord; both name the
 * same roles.
 */

/** The roles a palette names, one value per theme; the terminal's Covey and the browser's Fjord both fill these. */
export interface CoveyRoles {
  page: string;
  side: string;
  surface: string;
  /** Code and what reads as code (a tool's output, the terminal pane): a step off the page. */
  code: string;
  /** Astryx's gray fill, for chips and a few controls: a step off the surface. */
  fill: string;
  /** The pressed and selected fill. */
  sel: string;
  line: string;
  ink: string;
  muted: string;
  accent: string;
  onAccent: string;
  you: string;
  danger: string;
  onDanger: string;
  ok: string;
  /** Text on ok: a success badge's words. */
  onOk: string;
  /** Text on the writes risk colour, which Astryx's warning is: a warning badge's words. */
  onWarning: string;
  toast: string;
  onToast: string;
}

/** Covey's colours, from the California quail: slate-blue plumage, warm brown-grey, a chestnut flank. */
export const COVEY: Record<'light' | 'dark', CoveyRoles> = {
  light: {
    page: '#e5e1db',
    side: '#dedad3',
    surface: '#f6f4f0',
    code: '#ebe7e1',
    fill: '#ebe7e1',
    sel: '#d4cec5',
    line: '#d3cdc4',
    ink: '#26221e',
    muted: '#5d564e',
    accent: '#2f5288',
    onAccent: '#ffffff',
    you: '#f0dccd',
    danger: '#9a2f22',
    onDanger: '#ffffff',
    ok: '#2f6f4a',
    onOk: '#ffffff',
    onWarning: '#ffffff',
    toast: '#26221e',
    onToast: '#f4f1ec',
  },
  dark: {
    page: '#161411',
    side: '#141210',
    surface: '#24211d',
    code: '#1f1c18',
    fill: '#2f2a24',
    sel: '#2f2a24',
    line: '#38322b',
    ink: '#ece7df',
    muted: '#a29889',
    accent: '#9ab6e0',
    onAccent: '#1a1815',
    you: '#4a3128',
    danger: '#ef9c86',
    onDanger: '#1a1815',
    ok: '#9fd1ae',
    onOk: '#1a1815',
    onWarning: '#1a1815',
    toast: '#ece7df',
    onToast: '#1a1815',
  },
};

/**
 * Fjord, quail web's colours: a cool teal-grey, deep in the dark, with a plum accent. The terminal keeps Covey. The
 * status colours (danger, ok, and RISK's write as the warning) are Covey's, which read at 4.5:1 on these pages too.
 * The owner's bubble is the muted fill. sel, the pressed and selected fill, sits just inside the borders, as Covey's
 * light one does: a step lighter than them in the light theme, enough to keep the secondary text at 4.5:1 on it, and a
 * step darker in the dark, where it stands off the sidebar further than a hover's tint does and still changes a
 * pressed chip on the gray fill. test/contrast.test.ts holds the pairs to WCAG's ratios.
 */
export const FJORD: Record<'light' | 'dark', CoveyRoles> = {
  light: {
    page: '#dde6e6',
    side: '#f2f7f7',
    surface: '#f4f8f8',
    code: '#e6eeee',
    fill: '#e3ecec',
    sel: '#cbd9d9',
    line: '#c3d3d3',
    ink: '#182424',
    muted: '#4c6060',
    accent: '#6b3a72',
    onAccent: '#ffffff',
    you: '#e3ecec',
    danger: COVEY.light.danger,
    onDanger: '#ffffff',
    ok: COVEY.light.ok,
    onOk: '#ffffff',
    onWarning: '#ffffff',
    toast: '#182424',
    onToast: '#f4f8f8',
  },
  dark: {
    page: '#0f1717',
    side: '#151f1f',
    surface: '#1a2626',
    code: '#142020',
    fill: '#223131',
    sel: '#283a3a',
    line: '#2b3c3c',
    ink: '#e0ecec',
    muted: '#93abab',
    accent: '#d3a6da',
    onAccent: '#0f1717',
    you: '#223131',
    danger: COVEY.dark.danger,
    onDanger: '#0f1717',
    ok: COVEY.dark.ok,
    onOk: '#0f1717',
    onWarning: '#0f1717',
    toast: '#e0ecec',
    onToast: '#0f1717',
  },
};

/**
 * Risk colours for tool calls and approvals. Network, write and exec keep 4.7:1 on page and surface only (3:1 on
 * sel).
 */
export const RISK: Record<'light' | 'dark', { safe: string; network: string; write: string; exec: string }> = {
  light: { safe: '#2f5288', network: '#2f6f5a', write: '#8a5a12', exec: '#8f3320' },
  dark: { safe: '#9ab6e0', network: '#8fcbb0', write: '#e3b46a', exec: '#ec9a83' },
};

/** The terminal's palette in Covey: the dark values here, LIGHT_PALETTE the same keys for light backgrounds. */
export const DARK_PALETTE = {
  accent: COVEY.dark.accent,
  /** Chestnut, the flank. */
  accent2: '#d08a63',
  /** Emphasis text, a touch brighter than ink. */
  cream: '#f6f1e8',
  text: COVEY.dark.ink,
  muted: COVEY.dark.muted,
  /** 3.8:1 or more on every panel, still dimmer than muted. */
  faint: '#8a8174',
  border: COVEY.dark.line,
  /** The ramp runs accent (slate-blue) → mist → buff → accent2 (chestnut) (see gradient.ts). */
  mist: '#8ea3c2',
  buff: '#d8bd8e',
  /**
   * The ramp's mist and buff as text on the status bar (the model, the branch): the ramp's own stops in the dark, a
   * step darker in the light palette, where the ramp's reach only 3.5:1 on the bar.
   */
  mistText: '#8ea3c2',
  buffText: '#d8bd8e',
  /**
   * accent2 and ok as text on the status bar (the names of code and work mode): the same in the dark, a step darker in
   * the light palette, where they reach only 4.4:1 and 4.3:1 on the bar.
   */
  accent2Text: '#d08a63',
  okText: COVEY.dark.ok,
  /** Text on an accent-coloured pill. */
  onAccent: COVEY.dark.onAccent,
  /** The header card's diagonal gradient, top left to bottom right. */
  card1: '#24211d',
  card2: '#29241f',
  card3: '#2f2720',
  /**
   * Filled panels in place of borders: messages and the input (panel), code and tool output (panel2), the status
   * bar.
   */
  panel: COVEY.dark.surface,
  panel2: COVEY.dark.code,
  bar: COVEY.dark.side,
  user: '#e0a98a',
  code: '#e3c08f',
  link: '#a9c2e8',
  ok: COVEY.dark.ok,
  warn: RISK.dark.write,
  err: COVEY.dark.danger,
  think: '#9aaac0',
};

/** A palette's colours by name; the light palette has the same keys with different values. */
export type Palette = Record<keyof typeof DARK_PALETTE, string>;

/** The same palette for light backgrounds: dark text and deeper accents so nothing washes out. */
export const LIGHT_PALETTE: Palette = {
  accent: COVEY.light.accent,
  accent2: '#9a4b2c',
  cream: '#1b1814',
  text: COVEY.light.ink,
  muted: COVEY.light.muted,
  faint: '#6e665d',
  border: COVEY.light.line,
  mist: '#5f7290',
  buff: '#8c6a3a',
  /** 4.8:1 or more on the light bar and page, where mist and buff reach 3.5:1. */
  mistText: '#4a5d7a',
  buffText: '#70542c',
  /** 4.7:1 or more on the light bar. */
  accent2Text: '#94472a',
  okText: '#2b6744',
  onAccent: COVEY.light.onAccent,
  card1: '#efeae3',
  card2: '#ebe4da',
  card3: '#e8ded2',
  panel: COVEY.light.surface,
  panel2: COVEY.light.code,
  bar: COVEY.light.side,
  user: '#8a4a2c',
  code: '#7a4e1c',
  link: '#2f5288',
  ok: COVEY.light.ok,
  warn: RISK.light.write,
  err: COVEY.light.danger,
  think: '#4d6380',
};

/** The Covey ramp's stops, slate-blue → blue-grey → buff → chestnut, for whichever palette is passed. */
export const rampStops = (p: Pick<Palette, 'accent' | 'mist' | 'buff' | 'accent2'>): string[] => [
  p.accent,
  p.mist,
  p.buff,
  p.accent2,
];

/** Shell, blotch and the shadow tone they darken towards (a warm brown, so the edges darken like a real egg's). */
export interface EggColours {
  shell: string;
  spot: string;
  shade: string;
  shine: string;
}

export const EGG_DARK: EggColours = { shell: '#e9dcc4', spot: '#3b2a20', shade: '#2a241e', shine: '#ffffff' };
export const EGG_LIGHT: EggColours = { shell: '#efe3cc', spot: '#4a3226', shade: '#8a7b68', shine: '#ffffff' };

/**
 * The shells a project's egg may have (projectEgg), as real quail lay them: cream, olive, blue-green, grey and tan,
 * each under blotches of its own. One set serves both themes: the shade is darker than the light theme's card and
 * lighter than the dark one's, so an egg's shadow side is seen on either.
 */
export const PROJECT_SHELLS: readonly EggColours[] = [
  { shell: '#efe3cc', spot: '#4a3226', shade: '#5d5048', shine: '#ffffff' },
  { shell: '#c9c79b', spot: '#3d3a22', shade: '#4a4a35', shine: '#fdfde8' },
  { shell: '#b5d3cb', spot: '#3a4640', shade: '#3f5650', shine: '#f4fffc' },
  { shell: '#cfd0d6', spot: '#3f3a42', shade: '#4b4c56', shine: '#ffffff' },
  { shell: '#dcb891', spot: '#5a2f1c', shade: '#5f4433', shine: '#fff3e2' },
];
