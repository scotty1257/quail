import { useEffect, useState } from 'react';
import { greeting, readLastGreeting, refreshedGreeting, writeLastGreeting } from './greeting';
import { browserStorage } from './theme';

/** What the greeting needs from the page it is on: the time, where the last line is remembered, and its return. */
export interface GreetingEnv {
  now: () => Date;
  /** Where the last line shown is kept; nothing when there is nowhere to keep it. */
  storage: () => Pick<Storage, 'getItem' | 'setItem'> | undefined;
  /** Calls `wake` each time the page is come back to (its tab shown again, its window focused); returns the undo. */
  onReturn: (wake: () => void) => () => void;
}

/**
 * The browser's own: the clock, localStorage, and the tab or the window coming back into view. Outside a page (a
 * test, a server render) nothing is remembered and nothing is listened to; touching localStorage in Node would only
 * raise a warning. It is one object, so the hook's effects subscribe once.
 */
const BROWSER: GreetingEnv = {
  now: () => new Date(),
  storage: () => (typeof document === 'undefined' ? undefined : browserStorage()),
  onReturn(wake) {
    if (typeof document === 'undefined') return () => {};
    const shown = () => {
      if (document.visibilityState === 'visible') wake();
    };
    document.addEventListener('visibilitychange', shown);
    window.addEventListener('focus', wake);
    return () => {
      document.removeEventListener('visibilitychange', shown);
      window.removeEventListener('focus', wake);
    };
  },
};

/**
 * Home's greeting for this visit: a line for the hour, and not the one this browser showed last. It is chosen once,
 * when home opens, so a re-render (typing, a picker, the clock passing noon) never swaps it under the reader. It is
 * remembered after it is shown, not while rendering, so rendering twice (StrictMode) does not skip a line. Home can
 * stay open overnight, so when the page is come back to, a line that no longer fits the hour gives way to one that
 * does (refreshedGreeting).
 */
export function useGreeting(env: GreetingEnv = BROWSER): string {
  const [shown, setShown] = useState(() => greeting(env.now(), readLastGreeting(env.storage())));
  useEffect(() => writeLastGreeting(shown.index, env.storage()), [shown.index, env]);
  useEffect(() => env.onReturn(() => setShown((line) => refreshedGreeting(line, env.now()))), [env]);
  return shown.text;
}
