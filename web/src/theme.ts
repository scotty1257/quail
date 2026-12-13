import { useSyncExternalStore } from 'react';

/** The page's colour scheme. It is kept in this browser: the terminal's ui.background describes a terminal. */
export type Theme = 'dark' | 'light';

const KEY = 'quail.theme';

/**
 * Each theme's page background, for `<meta name="theme-color">` so the browser's chrome matches the page: the neutral
 * theme's --color-background-body (test/web-style.test.ts checks them against it).
 */
export const THEME_COLOR: Record<Theme, string> = { dark: '#1b1b1b', light: '#f1f1f1' };

/** The stored theme. Anything but 'light' (missing, unknown, blocked storage) is dark, whatever the OS prefers. */
export function readTheme(storage?: Pick<Storage, 'getItem'>): Theme {
  try {
    return storage?.getItem(KEY) === 'light' ? 'light' : 'dark';
  } catch {
    return 'dark';
  }
}

/** Puts the theme on the document: the data attribute the stylesheet keys on, and the theme-color meta. */
export function applyTheme(theme: Theme, doc: Document | undefined = globalThis.document): void {
  if (!doc) return;
  doc.documentElement.dataset.theme = theme;
  doc.querySelector('meta[name="theme-color"]')?.setAttribute('content', THEME_COLOR[theme]);
}

/** localStorage, or undefined where the browser blocks it (reading the property can throw). */
export function browserStorage(): Storage | undefined {
  try {
    return globalThis.localStorage;
  } catch {
    return undefined;
  }
}

// Only a page has a stored choice to read; touching localStorage in Node would only raise a warning.
let current: Theme = typeof document === 'undefined' ? 'dark' : readTheme(browserStorage());
const listeners = new Set<() => void>();

export const getTheme = (): Theme => current;

/** Sets, remembers and applies the theme. A storage that refuses only means it is not remembered. */
export function setTheme(theme: Theme): void {
  current = theme;
  try {
    browserStorage()?.setItem(KEY, theme);
  } catch {
    // Not remembered; the theme still applies for this visit.
  }
  applyTheme(theme);
  for (const fn of [...listeners]) fn();
}

export function subscribeTheme(fn: () => void): () => void {
  listeners.add(fn);
  return () => {
    listeners.delete(fn);
  };
}

/** The current theme, re-rendering the component when it changes. Dark on the server. */
export const useTheme = (): Theme => useSyncExternalStore(subscribeTheme, getTheme, () => 'dark');
