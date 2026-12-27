/**
 * Runs `act` when the current turn of the event loop is over, once however often it was asked for in it. What changes
 * in a few steps is then told as it ends: a queued message that starts ends the turn before it a moment earlier.
 */
export function oncePerTurn(act: () => void): { ask: () => void; cancel: () => void } {
  let asked: NodeJS.Immediate | undefined;
  const cancel = () => {
    clearImmediate(asked);
    asked = undefined;
  };
  const ask = () => {
    asked ??= setImmediate(() => {
      asked = undefined;
      act();
    });
  };
  return { ask, cancel };
}

/**
 * `apply`, called only with a value that says something else than the last one (`last` before the first call). A menu
 * is built from such a value: one put in the place of its twin while it is open would close under the pointer.
 */
export function onlyChanges<T>(apply: (value: T) => void, last?: T): (value: T) => void {
  let applied = JSON.stringify(last);
  return (value) => {
    const next = JSON.stringify(value);
    if (next === applied) return;
    applied = next;
    apply(value);
  };
}
