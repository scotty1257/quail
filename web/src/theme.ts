import { useSyncExternalStore } from 'react';
import { desktopBridge } from './desktop';
import { THEME_COLOR, type Theme, type ThemeChoice } from './themecolor';

export { THEME_COLOR, type Theme, type ThemeChoice } from './themecolor';

/** The localStorage key. web/theme.js reads the same key before the first paint. */
export const THEME_KEY = 'quail.theme';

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
 * it, so the stylesheet's `color-scheme: light dark` follows the device. The theme-color meta takes the scheme drawn.
 */
export function applyTheme(choice: ThemeChoice, drawn: Theme, doc: Document | undefined = globalThis.document): void {
  if (!doc) return;
  if (choice === 'system') delete doc.documentElement.dataset.theme;
  else doc.documentElement.dataset.theme = choice;
  doc.querySelector('meta[name="theme-color"]')?.setAttribute('content', THEME_COLOR[drawn]);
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
let system: Theme = systemTheme();
const listeners = new Set<() => void>();

const notify = () => {
  for (const fn of [...listeners]) fn();
};

/** What Settings shows as chosen. */
export const getThemeChoice = (): ThemeChoice => choice;

/** The scheme the page is drawn in now. */
export const getTheme = (): Theme => resolveTheme(choice, system);

/** Sets, remembers and applies the choice. A storage that refuses only means it is not remembered. */
export function setTheme(next: ThemeChoice): void {
  choice = next;
  try {
    browserStorage()?.setItem(THEME_KEY, next);
  } catch {
    // Not remembered; the theme still applies for this visit.
  }
  system = systemTheme();
  applyTheme(choice, getTheme());
  tellDesktop(choice);
  notify();
}

/**
 * Tells the desktop app the choice, so macOS draws its title bars, menus, dialogs and glass in a forced scheme too
 * (electron/appearance.ts). Nothing in a browser, or in an app whose bridge predates the call.
 */
function tellDesktop(next: ThemeChoice): void {
  desktopBridge()?.theme?.(next);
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
    applyTheme(choice, system);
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
    // A null key is the whole storage cleared, the theme with it.
    if (key !== THEME_KEY && key !== null) return;
    choice = readTheme(browserStorage());
    system = systemTheme();
    applyTheme(choice, getTheme());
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
  applyTheme(choice, getTheme());
  tellDesktop(choice);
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
