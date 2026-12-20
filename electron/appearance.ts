import { THEME_COLOR, type ThemeChoice } from '../web/src/themecolor';

/**
 * The app's theme on the Mac's side. The page owns the choice (Settings, localStorage `quail.theme`) and reports it
 * through the bridge; electron/main.ts sets nativeTheme.themeSource from it, so title bars, menus, dialogs, the glass
 * and the menu-bar icon's menu follow a forced scheme, and keeps it in userData/theme.json, so the next launch applies
 * it before any window opens.
 */

/** A theme choice a page sent, or undefined for anything else: the value comes from a renderer. */
export function asThemeChoice(value: unknown): ThemeChoice | undefined {
  return value === 'system' || value === 'light' || value === 'dark' ? value : undefined;
}

/**
 * The choice to apply and store when a page reports `value` while `current` is in force, or undefined when it is not
 * a choice or changes nothing. Every window reports the choice when its page starts, so most reports change nothing.
 */
export function themeStep(current: ThemeChoice, value: unknown): ThemeChoice | undefined {
  const choice = asThemeChoice(value);
  return choice === current ? undefined : choice;
}

/** The choice theme.json holds (`{ "theme": "dark" }`); system when the file is missing or malformed. */
export function storedTheme(saved: unknown): ThemeChoice {
  if (typeof saved !== 'object' || saved === null) return 'system';
  return asThemeChoice((saved as { theme?: unknown }).theme) ?? 'system';
}

/**
 * The background a new window shows before its page paints: the page's own background colour in the scheme macOS
 * draws (nativeTheme.shouldUseDarkColors), so it doesn't flash the other scheme's colour.
 */
export function windowBackground(dark: boolean): string {
  return THEME_COLOR[dark ? 'dark' : 'light'];
}
