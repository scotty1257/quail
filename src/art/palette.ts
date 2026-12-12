/**
 * quail's colours as plain data, shared by the terminal UI and the browser client. Nothing in src/art imports from
 * outside src/art, so the web bundle can use it.
 */

/** Twilight purple: lavender and orchid accents on violet-tinted greys. */
export const DARK_PALETTE = {
  accent: '#b794f6',
  accent2: '#e879f9',
  cream: '#ede7ff',
  text: '#e4dff0',
  muted: '#9088a8',
  /** Raised from #615a78 (2.2:1 on panels) so hints reach 3:1 on every background; still dimmer than muted. */
  faint: '#7a7392',
  border: '#4c4366',
  /** The twilight gradient runs sky → accent → accent2 → rose → peach (see gradient.ts). */
  sky: '#7dd3fc',
  rose: '#f472b6',
  peach: '#fdba74',
  /** Text on an accent-coloured pill. */
  onAccent: '#1a1426',
  /** The header card's diagonal gradient, top left to bottom right. */
  card1: '#231d3d',
  card2: '#2c2347',
  card3: '#3a2451',
  /** Filled panels in place of borders: messages and the input (panel), code and tool output (panel2), the status bar. */
  panel: '#2e2645',
  panel2: '#211b31',
  bar: '#262038',
  user: '#c4b5fd',
  code: '#f0abfc',
  link: '#a5b4fc',
  ok: '#8bd5a8',
  warn: '#f5c26b',
  err: '#fb7185',
  think: '#9f8fe0',
};

/** A palette's colours by name; the light palette has the same keys with different values. */
export type Palette = Record<keyof typeof DARK_PALETTE, string>;

/** The same palette for light backgrounds: dark text and deeper accents so nothing washes out. */
export const LIGHT_PALETTE: Palette = {
  accent: '#7c3aed',
  accent2: '#c026d3',
  cream: '#2d2440',
  text: '#2a2438',
  muted: '#5f5878',
  faint: '#7d7693',
  border: '#c9c0dc',
  sky: '#0284c7',
  rose: '#db2777',
  peach: '#ea580c',
  onAccent: '#ffffff',
  card1: '#e0e7ff',
  card2: '#ede9fe',
  card3: '#fce7f3',
  panel: '#ece7f8',
  panel2: '#f5f2fb',
  bar: '#e6e1f7',
  user: '#6d28d9',
  code: '#a21caf',
  link: '#4f46e5',
  ok: '#15803d',
  warn: '#b45309',
  err: '#be123c',
  think: '#6d5bd0',
};

/** The twilight gradient's stops, sky → accent → accent2 → rose → peach, for whichever palette is passed. */
export const twilightStops = (p: Pick<Palette, 'sky' | 'accent' | 'accent2' | 'rose' | 'peach'>): string[] => [
  p.sky,
  p.accent,
  p.accent2,
  p.rose,
  p.peach,
];

/** Shell, blotch and the shadow tone they darken towards (a deep violet that sits in the card). */
export interface EggColours {
  shell: string;
  spot: string;
  shade: string;
  shine: string;
}

export const EGG_DARK: EggColours = { shell: '#f4e8d2', spot: '#5a3a26', shade: '#2e2242', shine: '#ffffff' };
export const EGG_LIGHT: EggColours = { shell: '#efdcbc', spot: '#5c3a22', shade: '#7d6a96', shine: '#ffffff' };
