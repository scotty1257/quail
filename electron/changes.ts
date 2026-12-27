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
