/**
 * quail's colour palette, shared by the Ink UI and the plain-terminal commands (setup, doctor, models, headless runs).
 * It sits outside src/ui so those commands can colour their output without importing the UI; src/ui/theme.ts builds
 * the UI's own styles (risk colours, tool verbs, spinners) on top of it. `theme` is mutable: the config's accent and
 * a light terminal background change it once at start-up.
 */

/** Twilight purple: lavender and orchid accents on violet-tinted greys. */
export const theme = {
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

/** The same palette for light backgrounds: dark text and deeper accents so nothing washes out. */
const LIGHT_PALETTE = {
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
/** Which palette is in use: art drawn in fixed colours (the header quail) picks its light or dark version. */
export const look = { light: false };

/** Switch to the light palette (call before setAccent so configured accents still win). */
export function applyLightPalette() {
  look.light = true;
  Object.assign(theme, LIGHT_PALETTE);
}

/** Use the configured accent colours; an unset one keeps the palette's. */
export function setAccent(accent?: string, accent2?: string) {
  if (accent) theme.accent = accent;
  if (accent2) theme.accent2 = accent2;
}
