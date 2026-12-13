/**
 * A message waiting in the composer: a suggested prompt puts its text here and the composer, on this page or one
 * that mounts next, takes it. Nothing is sent; the owner reads it, edits it and presses Enter.
 */
let waiting: { text: string; sessionId?: string } | undefined;
const listeners = new Set<() => void>();

/**
 * Leaves `text` for the composer and tells the ones listening. With a `sessionId`, only that conversation's composer
 * takes it: a first message that failed to send from home must land in the conversation it was for, and home's own
 * composer may still be listening for a moment after the page has moved on.
 */
export function setDraft(text: string, sessionId?: string): void {
  waiting = { text, sessionId };
  for (const fn of [...listeners]) fn();
}

/**
 * The waiting draft, once: a second call finds nothing until another is set. `sessionId` is the asking composer's
 * conversation (none on home); a draft meant for another conversation stays for that one.
 */
export function takeDraft(sessionId?: string): string | undefined {
  if (!waiting || (waiting.sessionId !== undefined && waiting.sessionId !== sessionId)) return undefined;
  const draft = waiting.text;
  waiting = undefined;
  return draft;
}

/** Calls `fn` whenever a draft arrives; returns the way to stop. */
export function subscribeDraft(fn: () => void): () => void {
  listeners.add(fn);
  return () => void listeners.delete(fn);
}
