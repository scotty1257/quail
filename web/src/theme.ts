import { useSyncExternalStore } from 'react';
import {
  asThemeName,
  DEFAULT_PAIR,
  pageColour,
  type Scheme,
  type ThemeName,
  type ThemePair,
} from '../../src/art/pagethemes';
import { desktopBridge } from './desktop';
import type { Theme, ThemeChoice } from './themecolor';

export { THEME_COLOR, type Theme, type ThemeChoice } from './themecolor';

/** The localStorage key. web/theme.js reads the same key before the first paint. */
export const THEME_KEY = 'quail.theme';

/** The localStorage keys of the light and the dark theme chosen. web/theme.js reads them too. */
export const PAIR_KEYS: Record<Scheme, string> = { light: 'quail.theme.light', dark: 'quail.theme.dark' };

/** The media query that says the device prefers dark. */
export const DARK_QUERY = '(prefers-color-scheme: dark)';

/** The part of `matchMedia` the theme uses, so a test can pass a fake. */
export type MatchMedia = (
  query: string,
) => Pick<MediaQueryList, 'matches' | 'addEventListener' | 'removeEventListener'>;

/** The stored choice. Anything but 'light' or 'dark' (missing, unknown, blocked storage) is 'system'. */
export function readTheme(storage?: Pick<Storage, 'getItem'>): ThemeChoice {
  try {
    const stored = storage?.getItem(THEME_KEY);
    return stored === 'light' || stored === 'dark' ? stored : 'system';
  } catch {
    return 'system';
  }
}

/** The stored light and dark themes. A name this page doesn't know (missing, misspelt, blocked storage) is Fjord. */
export function readPair(storage?: Pick<Storage, 'getItem'>): ThemePair {
  try {
    return {
      light: asThemeName('light', storage?.getItem(PAIR_KEYS.light)) ?? DEFAULT_PAIR.light,
      dark: asThemeName('dark', storage?.getItem(PAIR_KEYS.dark)) ?? DEFAULT_PAIR.dark,
    };
  } catch {
    return DEFAULT_PAIR;
  }
}

/**
 * The scheme the device prefers. Without `matchMedia` (a server render, a test) or when it throws, dark: quail's
 * look before it followed the system.
 */
export function systemTheme(matchMedia: MatchMedia | undefined = browserMatchMedia()): Theme {
  try {
    return !matchMedia || matchMedia(DARK_QUERY).matches ? 'dark' : 'light';
  } catch {
    return 'dark';
  }
}

/** The scheme a choice draws in: itself, or the device's under 'system'. */
export const resolveTheme = (choice: ThemeChoice, system: Theme): Theme => (choice === 'system' ? system : choice);

/** The scheme that isn't `theme`. */
export const otherTheme = (theme: Theme): Theme => (theme === 'dark' ? 'light' : 'dark');

/**
 * Puts the theme on the document. A chosen scheme goes in the data attribute the stylesheet keys on; 'system' removes
 * it, so the stylesheet's `color-scheme: light dark` follows the device. The name of the theme drawn goes in another,
 * which web/src/palettes.css keys on; Fjord is the stylesheet's own and has none. The theme-color meta takes the page
 * colour drawn.
 */
export function applyTheme(
  choice: ThemeChoice,
  drawn: Theme,
  doc: Document | undefined = globalThis.document,
  name: ThemeName = 'fjord',
): void {
  if (!doc) return;
  const { dataset } = doc.documentElement;
  if (choice === 'system') delete dataset.theme;
  else dataset.theme = choice;
  if (name === 'fjord') delete dataset.palette;
  else dataset.palette = name;
  doc.querySelector('meta[name="theme-color"]')?.setAttribute('content', pageColour(drawn, name));
}

/** localStorage, or undefined where the browser blocks it (reading the property can throw). */
export function browserStorage(): Storage | undefined {
  try {
    return globalThis.localStorage;
  } catch {
    return undefined;
  }
}

/** The page's `matchMedia`, or undefined outside a browser. */
function browserMatchMedia(): MatchMedia | undefined {
  return typeof globalThis.matchMedia === 'function' ? (query) => globalThis.matchMedia(query) : undefined;
}

// Only a page has a stored choice to read; touching localStorage in Node would only raise a warning.
let choice: ThemeChoice = typeof document === 'undefined' ? 'system' : readTheme(browserStorage());
let pair: ThemePair = typeof document === 'undefined' ? DEFAULT_PAIR : readPair(browserStorage());
let system: Theme = systemTheme();
const listeners = new Set<() => void>();

const notify = () => {
  for (const fn of [...listeners]) fn();
};

/** What Settings shows as chosen. */
export const getThemeChoice = (): ThemeChoice => choice;

/** The scheme the page is drawn in now. */
export const getTheme = (): Theme => resolveTheme(choice, system);

/** The light and the dark theme chosen: one object until a choice changes it, as a store's snapshot must be. */
export const getThemePair = (): ThemePair => pair;

/** The name of the theme the page is drawn in now. */
export const getThemeName = (): ThemeName => pair[getTheme()];

/** Draws the page in what is chosen now. */
const draw = () => applyTheme(choice, getTheme(), undefined, getThemeName());

/** Keeps a choice for the next visit. A storage that refuses only means it is not remembered. */
function remember(key: string, value: string): void {
  try {
    browserStorage()?.setItem(key, value);
  } catch {
    // Not remembered; the choice still applies for this visit.
  }
}

/** Sets, remembers and applies the choice of scheme. */
export function setTheme(next: ThemeChoice): void {
  choice = next;
  remember(THEME_KEY, next);
  system = systemTheme();
  draw();
  tellDesktop();
  notify();
}

/** Sets, remembers and applies the theme for one scheme; the page changes at once when it is the scheme drawn. */
export function setThemeName<S extends Scheme>(scheme: S, name: ThemePair[S]): void {
  pair = { ...pair, [scheme]: name };
  remember(PAIR_KEYS[scheme], name);
  draw();
  tellDesktop();
  notify();
}

/**
 * Tells the desktop app the choices, so macOS draws its title bars, menus, dialogs and glass in a forced scheme too,
 * and the glass and a new window in the themes' colours (electron/appearance.ts). Nothing in a browser, or in an app
 * whose bridge predates the call.
 */
function tellDesktop(): void {
  desktopBridge()?.theme?.(choice, pair);
}

/**
 * Follows the device's scheme while the page is open: when it changes, the theme-color meta and anything drawn per
 * scheme (the pixel art's palette) change with it, at once under 'system' and on the next return to it otherwise.
 * The stylesheet follows the device by itself. Returns a function that stops following.
 */
export function watchSystemTheme(matchMedia: MatchMedia | undefined = browserMatchMedia()): () => void {
  if (!matchMedia) return () => {};
  let query: ReturnType<MatchMedia>;
  try {
    query = matchMedia(DARK_QUERY);
  } catch {
    return () => {};
  }
  const onChange = (event: Pick<MediaQueryListEvent, 'matches'>) => {
    system = event.matches ? 'dark' : 'light';
    if (choice !== 'system') return;
    draw();
    notify();
  };
  query.addEventListener('change', onChange);
  return () => query.removeEventListener('change', onChange);
}

/**
 * Follows a choice made in another window or tab, which shares this page's storage: browsers send `storage` to every
 * page but the one that wrote. The app isn't told again, since that page told it. Returns a function that stops
 * following.
 */
function watchStoredTheme(): () => void {
  if (typeof globalThis.addEventListener !== 'function') return () => {};
  const onStorage = ({ key }: StorageEvent) => {
    // A null key is the whole storage cleared, the themes with it.
    if (key !== null && ![THEME_KEY, ...Object.values(PAIR_KEYS)].includes(key)) return;
    choice = readTheme(browserStorage());
    pair = readPair(browserStorage());
    system = systemTheme();
    draw();
    notify();
  };
  globalThis.addEventListener('storage', onStorage);
  return () => globalThis.removeEventListener('storage', onStorage);
}

/**
 * Applies the stored choice to the page, tells the desktop app, and starts following the device and the other windows.
 * main.tsx calls it once.
 */
export function startTheme(): () => void {
  system = systemTheme();
  draw();
  tellDesktop();
  const stops = [watchSystemTheme(), watchStoredTheme()];
  return () => {
    for (const stop of stops) stop();
  };
}

export function subscribeTheme(fn: () => void): () => void {
  listeners.add(fn);
  return () => {
    listeners.delete(fn);
  };
}

/** The scheme drawn now, re-rendering the component when it changes. Dark on the server. */
export const useTheme = (): Theme => useSyncExternalStore(subscribeTheme, getTheme, () => 'dark');

/** The stored choice, re-rendering the component when it changes. System on the server. */
export const useThemeChoice = (): ThemeChoice => useSyncExternalStore(subscribeTheme, getThemeChoice, () => 'system');

/** The light and the dark theme chosen, re-rendering the component when one changes. Fjord on the server. */
export const useThemePair = (): ThemePair => useSyncExternalStore(subscribeTheme, getThemePair, () => DEFAULT_PAIR);

/** The name of the theme drawn now, for what a canvas draws. Fjord on the server. */
export const useThemeName = (): ThemeName => useSyncExternalStore(subscribeTheme, getThemeName, () => 'fjord');
