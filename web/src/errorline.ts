import { useMemo, useState, useSyncExternalStore } from 'react';

/**
 * A conversation's error line: the last thing that went wrong, until the owner closes it or something they send
 * afterwards is taken. It is an object apart from React so its rule can be tested.
 */
export interface ErrorLine {
  get: () => string | undefined;
  subscribe: (fn: () => void) => () => void;
  /** Shows `text`, or nothing. */
  say: (text: string | undefined) => void;
  /**
   * A message or a command is on its way. The function it returns is called once the engine has taken it, and clears
   * the error that was showing when it left; one said since (by the command itself, say) stays.
   */
  sending: () => () => void;
}

export function createErrorLine(): ErrorLine {
  // An object for each error, so the same sentence said twice is two errors.
  let shown: { text: string } | undefined;
  const listeners = new Set<() => void>();
  const show = (next: typeof shown) => {
    if (next === shown) return;
    shown = next;
    for (const fn of [...listeners]) fn();
  };
  return {
    get: () => shown?.text,
    subscribe: (fn) => {
      listeners.add(fn);
      return () => void listeners.delete(fn);
    },
    say: (text) => show(text === undefined ? undefined : { text }),
    sending: () => {
      const before = shown;
      return () => {
        if (shown === before) show(undefined);
      };
    },
  };
}

/** A conversation's error line, kept for the life of its view, and the text it shows now. */
export function useErrorLine(): ErrorLine & { text: string | undefined } {
  const [line] = useState(createErrorLine);
  const text = useSyncExternalStore(line.subscribe, line.get, line.get);
  return useMemo(() => ({ ...line, text }), [line, text]);
}
