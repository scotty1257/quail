import { COVEY, DARK_PALETTE, LIGHT_PALETTE, RISK } from '../../../src/art/palette';
import type { Theme } from '../theme';

/** The emulator's colours: the xterm-shaped theme ghostty-web takes, every value a #rrggbb. */
export interface TerminalColors {
  foreground: string;
  background: string;
  cursor: string;
  cursorAccent: string;
  selectionBackground: string;
  selectionForeground: string;
  black: string;
  red: string;
  green: string;
  yellow: string;
  blue: string;
  magenta: string;
  cyan: string;
  white: string;
  brightBlack: string;
  brightRed: string;
  brightGreen: string;
  brightYellow: string;
  brightBlue: string;
  brightMagenta: string;
  brightCyan: string;
  brightWhite: string;
}

/**
 * The terminal in Covey, for the scheme the page is drawn in. The emulator paints a canvas, so it can't read the
 * stylesheet's light-dark() tokens: these are the same values from src/art/palette.ts. The background is the code
 * colour (--color-background-muted), as the 3D viewer's pane; the ANSI colours are the palette's roles (danger, ok,
 * the warning, the accent, chestnut, the network green), so `ls --color` and a prompt look like the rest of quail.
 */
export function terminalColors(theme: Theme): TerminalColors {
  const c = COVEY[theme];
  const p = theme === 'dark' ? DARK_PALETTE : LIGHT_PALETTE;
  const risk = RISK[theme];
  return {
    foreground: c.ink,
    background: c.code,
    cursor: c.accent,
    cursorAccent: c.code,
    selectionBackground: c.sel,
    selectionForeground: c.ink,
    black: theme === 'dark' ? c.sel : c.ink,
    red: c.danger,
    green: c.ok,
    yellow: risk.write,
    blue: c.accent,
    magenta: p.accent2,
    cyan: risk.network,
    white: theme === 'dark' ? c.muted : c.surface,
    brightBlack: p.faint,
    brightRed: risk.exec,
    brightGreen: c.ok,
    brightYellow: p.buff,
    brightBlue: p.link,
    brightMagenta: p.user,
    brightCyan: p.mist,
    brightWhite: theme === 'dark' ? p.cream : c.page,
  };
}

/** The app's monospace stack (--font-family-code), for when the stylesheet's value can't be read. */
export const TERMINAL_FONT =
  '"JetBrains Mono", ui-monospace, "SF Mono", Menlo, Monaco, Consolas, "Liberation Mono", monospace';

/** The terminal's font size in CSS pixels: a touch over the code blocks' 12.5 (--quail-code-size), for a grid read at length. */
export const TERMINAL_FONT_SIZE = 13;
