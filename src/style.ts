import { DARK_PALETTE, LIGHT_PALETTE, type Palette } from './art/palette';

/**
 * quail's colour palette, shared by the Ink UI and the plain-terminal commands (setup, doctor, models, headless runs).
 * It sits outside src/ui so those commands can colour their output without importing the UI; src/ui/theme.ts builds
 * the UI's own styles (risk colours, tool verbs, spinners) on top of it. `theme` is mutable: the config's accent and
 * a light terminal background change it once at start-up.
 */

/** Twilight purple by default; mutable, see the note above. */
export const theme: Palette = { ...DARK_PALETTE };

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
