import { useSyncExternalStore } from 'react';
import { browserStorage } from '../theme';

/**
 * The localStorage key for "Read answers aloud". It is kept on this device, as the theme is: the engine's
 * voice.speak spoke on the machine the engine runs on, and a browser speaks where the owner is.
 */
export const READ_ALOUD_KEY = 'quail.readAloud';

/** The stored choice: on only when it says so; missing, unknown or blocked storage is off. */
export function readReadAloud(storage?: Pick<Storage, 'getItem'>): boolean {
  try {
    return storage?.getItem(READ_ALOUD_KEY) === 'on';
  } catch {
    return false;
  }
}

// Only a page has a stored choice to read; touching localStorage in Node would only raise a warning.
let on = typeof document === 'undefined' ? false : readReadAloud(browserStorage());
const listeners = new Set<() => void>();

export const getReadAloud = (): boolean => on;

/** Sets and remembers the choice. A storage that refuses only means it is not remembered. */
export function setReadAloud(next: boolean, storage: Pick<Storage, 'setItem'> | undefined = browserStorage()): void {
  on = next;
  try {
    storage?.setItem(READ_ALOUD_KEY, next ? 'on' : 'off');
  } catch {
    // Not remembered; it still applies for this visit.
  }
  for (const fn of [...listeners]) fn();
}

export function subscribeReadAloud(fn: () => void): () => void {
  listeners.add(fn);
  return () => {
    listeners.delete(fn);
  };
}

/** The choice, re-rendering the component when it changes. Off on the server. */
export const useReadAloud = (): boolean => useSyncExternalStore(subscribeReadAloud, getReadAloud, () => false);
