import { type AnsiColours, ansiColours, pagePalette, type ThemeName } from '../../../src/art/pagethemes';
import type { Theme } from '../theme';

/** The emulator's colours: the xterm-shaped theme ghostty-web takes, every value a #rrggbb. */
export interface TerminalColors extends AnsiColours {
  foreground: string;
  background: string;
  cursor: string;
  cursorAccent: string;
  selectionBackground: string;
  selectionForeground: string;
}

/**
 * The terminal pane in the page's palette, for the scheme and the theme (`name`) the page is drawn in. The emulator
 * paints a canvas, so it can't read the stylesheet's light-dark() tokens: these are the same values from
 * src/art/pagethemes.ts. The background is the code colour (--quail-code-fill), as the 3D viewer's pane; the ANSI
 * colours are the palette's roles (danger, ok, the warning, the network green), so `ls --color` and a prompt look like
 * the rest of quail.
 */
export function terminalColors(theme: Theme, name?: ThemeName): TerminalColors {
  const { roles: c } = pagePalette(theme, name);
  return {
    foreground: c.ink,
    background: c.code,
    cursor: c.accent,
    cursorAccent: c.code,
    selectionBackground: c.sel,
    selectionForeground: c.ink,
    ...ansiColours(theme, name),
  };
}

/** The app's monospace stack (--font-family-code), for when the stylesheet's value can't be read. */
export const TERMINAL_FONT =
  '"JetBrains Mono", ui-monospace, "SF Mono", Menlo, Monaco, Consolas, "Liberation Mono", monospace';

/** The terminal's font size in CSS pixels: a touch over the code blocks' 12.5 (--quail-code-size), for a grid read at length. */
export const TERMINAL_FONT_SIZE = 13;
