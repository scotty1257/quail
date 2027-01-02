import { useSyncExternalStore } from 'react';
import { browserStorage } from '../theme';

/** The localStorage key for "Say what quail is doing in Talk". It is kept on this device, as Read answers aloud is. */
export const TALK_PROGRESS_KEY = 'quail.talkProgress';

/** The stored choice: off only when it says so; missing, unknown or blocked storage is on. */
export function readTalkProgress(storage?: Pick<Storage, 'getItem'>): boolean {
  try {
    return storage?.getItem(TALK_PROGRESS_KEY) !== 'off';
  } catch {
    return true;
  }
}

// Only a page has a stored choice to read; touching localStorage in Node would only raise a warning.
let on = typeof document === 'undefined' ? true : readTalkProgress(browserStorage());
const listeners = new Set<() => void>();

export const getTalkProgress = (): boolean => on;

/** Sets and remembers the choice. A storage that refuses only means it is not remembered. */
export function setTalkProgress(next: boolean, storage: Pick<Storage, 'setItem'> | undefined = browserStorage()): void {
  on = next;
  try {
    storage?.setItem(TALK_PROGRESS_KEY, next ? 'on' : 'off');
  } catch {
    // Not remembered; it still applies for this visit.
  }
  for (const fn of [...listeners]) fn();
}

function subscribe(fn: () => void): () => void {
  listeners.add(fn);
  return () => {
    listeners.delete(fn);
  };
}

/** The choice, re-rendering the component when it changes. */
export const useTalkProgress = (): boolean => useSyncExternalStore(subscribe, getTalkProgress, getTalkProgress);
