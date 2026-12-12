/**
 * A message waiting in the composer: a suggested prompt puts its text here and the composer, on this page or one
 * that mounts next, takes it. Nothing is sent; the owner reads it, edits it and presses Enter.
 */
let waiting: string | undefined;
const listeners = new Set<() => void>();

/** Leaves `text` for the composer and tells the ones listening. */
export function setDraft(text: string): void {
  waiting = text;
  for (const fn of [...listeners]) fn();
}

/** The waiting draft, once: a second call finds nothing until another is set. */
export function takeDraft(): string | undefined {
  const draft = waiting;
  waiting = undefined;
  return draft;
}

/** Calls `fn` whenever a draft arrives; returns the way to stop. */
export function subscribeDraft(fn: () => void): () => void {
  listeners.add(fn);
  return () => void listeners.delete(fn);
}
