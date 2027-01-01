import { asThemeName, DEFAULT_PAIR, pageColour, pagePalette, type Scheme, type ThemePair } from '../src/art/pagethemes';
import type { ThemeChoice } from '../web/src/themecolor';

/**
 * The app's theme on the Mac's side. The page owns the choice (Settings, localStorage `quail.theme`) and reports it
 * through the bridge; electron/main.ts sets nativeTheme.themeSource from it, so title bars, menus, dialogs, the glass
 * and the menu-bar icon's menu follow a forced scheme, and keeps it in userData/theme.json, so the next launch applies
 * it before any window opens. The light and the dark theme chosen come with it, for the colours the Mac's side draws
 * itself: a window before its page paints, and the glass's tint.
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

/** A `{ light, dark }` of theme names; a name that is missing or unknown is `current`'s, as is a value of any other kind. */
function asPair(value: unknown, current: ThemePair): ThemePair {
  if (typeof value !== 'object' || value === null) return current;
  const { light, dark } = value as { light?: unknown; dark?: unknown };
  return { light: asThemeName('light', light) ?? current.light, dark: asThemeName('dark', dark) ?? current.dark };
}

/** The themes to apply and store when a page reports `value` while `current` is in force, or undefined for no change. */
export function pairStep(current: ThemePair, value: unknown): ThemePair | undefined {
  const pair = asPair(value, current);
  return pair.light === current.light && pair.dark === current.dark ? undefined : pair;
}

/** The themes theme.json holds beside the choice; Fjord for one that is missing, as in a file from before there were any. */
export const storedPair = (saved: unknown): ThemePair => asPair(saved, DEFAULT_PAIR);

/**
 * The background a new window shows before its page paints: the page's own background colour in the scheme macOS
 * draws (nativeTheme.shouldUseDarkColors) and the theme chosen for it, so it doesn't flash another colour.
 */
export function windowBackground(dark: boolean, pair: ThemePair = DEFAULT_PAIR): string {
  return dark ? pageColour('dark', pair.dark) : pageColour('light', pair.light);
}

/** The glass panel's tints, each [r, g, b, a] from 0 to 1: the themes' own sidebar glass (--quail-sidebar-glass). */
export function glassTints(pair: ThemePair = DEFAULT_PAIR): { tintLight: number[]; tintDark: number[] } {
  const tint = <S extends Scheme>(scheme: S) => {
    const { glass } = pagePalette(scheme, pair[scheme]);
    return [1, 3, 5, 7].map((i) => Number.parseInt(glass.slice(i, i + 2), 16) / 255);
  };
  return { tintLight: tint('light'), tintDark: tint('dark') };
}
