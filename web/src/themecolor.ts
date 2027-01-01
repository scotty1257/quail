/**
 * The theme's names and page colours, apart from web/src/theme.ts so the desktop app's main process can read them
 * without bundling React (electron/appearance.ts).
 */

/** A colour scheme the page can be drawn in. */
export type Theme = 'dark' | 'light';

/**
 * What Settings stores: a scheme, or 'system' to follow the device. It is kept in this browser: the terminal's
 * ui.background describes a terminal.
 */
export type ThemeChoice = 'system' | Theme;

/**
 * Fjord's page background in each scheme, for `<meta name="theme-color">` so the browser's chrome matches the page: Fjord's page
 * colour, --color-background-body (test/web-style.test.ts checks them against it). Another theme's is pageColour's.
 */
export const THEME_COLOR: Record<Theme, string> = { dark: '#0f1717', light: '#dde6e6' };
