import { useSyncExternalStore } from 'react';

/** A colour scheme the page can be drawn in. */
export type Theme = 'dark' | 'light';

/**
 * What Settings stores: a scheme, or 'system' to follow the device. It is kept in this browser: the terminal's
 * ui.background describes a terminal.
 */
export type ThemeChoice = 'system' | Theme;

/** The localStorage key. web/theme.js reads the same key before the first paint. */
export const THEME_KEY = 'quail.theme';

/** The media query that says the device prefers dark. */
export const DARK_QUERY = '(prefers-color-scheme: dark)';

/**
 * Each theme's page background, for `<meta name="theme-color">` so the browser's chrome matches the page: Covey's page
 * colour, --color-background-body (test/web-style.test.ts checks them against it).
 */
export const THEME_COLOR: Record<Theme, string> = { dark: '#161411', light: '#e5e1db' };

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
  notify();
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

/** Applies the stored choice to the page and starts following the device. main.tsx calls it once. */
export function startTheme(): () => void {
  system = systemTheme();
  applyTheme(choice, getTheme());
  return watchSystemTheme();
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
