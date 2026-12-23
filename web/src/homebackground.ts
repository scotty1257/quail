import { useSyncExternalStore } from 'react';
import { browserStorage } from './theme';

/** The localStorage key for "Home background". It is kept in this browser, as the theme is. */
export const HOME_BACKGROUND_KEY = 'quail.homeBackground';

/** The stored choice: off only when it says so; missing, unknown or blocked storage is on. */
export function readHomeBackground(storage?: Pick<Storage, 'getItem'>): boolean {
  try {
    return storage?.getItem(HOME_BACKGROUND_KEY) !== 'off';
  } catch {
    return true;
  }
}

// Only a page has a stored choice to read; touching localStorage in Node would only raise a warning.
let on = typeof document === 'undefined' ? true : readHomeBackground(browserStorage());
const listeners = new Set<() => void>();

export const getHomeBackground = (): boolean => on;

/** Sets and remembers the choice. A storage that refuses only means it is not remembered. */
export function setHomeBackground(
  next: boolean,
  storage: Pick<Storage, 'setItem'> | undefined = browserStorage(),
): void {
  on = next;
  try {
    storage?.setItem(HOME_BACKGROUND_KEY, next ? 'on' : 'off');
  } catch {
    // Not remembered; it still applies for this visit.
  }
  for (const fn of [...listeners]) fn();
}

export function subscribeHomeBackground(fn: () => void): () => void {
  listeners.add(fn);
  return () => {
    listeners.delete(fn);
  };
}

/** The choice, re-rendering the component when it changes. A server render reads it too, so a test can turn it off. */
export const useHomeBackground = (): boolean =>
  useSyncExternalStore(subscribeHomeBackground, getHomeBackground, getHomeBackground);
