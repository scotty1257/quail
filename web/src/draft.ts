/**
 * A message waiting for a composer. A suggested prompt leaves its text here and the composer, on this page or one
 * that mounts next, shows it unsent: the owner reads it, edits it and presses Enter. Home leaves the first message of
 * a conversation it opened here too, addressed to that conversation and marked to send, so that conversation's own
 * composer sends it: its error line, focus and send path are the ones every later message uses.
 */
export interface Draft {
  text: string;
  images: string[];
  /** Send it at once rather than show it. */
  send: boolean;
}

let waiting: (Draft & { sessionId?: string }) | undefined;
const listeners = new Set<() => void>();

/**
 * Leaves `text` for a composer and tells the ones listening. With a `sessionId`, only that conversation's composer
 * takes it: home's own composer is still listening for a moment after the page has moved on.
 */
export function setDraft(text: string, sessionId?: string, o: { send?: boolean; images?: string[] } = {}): void {
  waiting = { text, images: o.images ?? [], send: o.send ?? false, sessionId };
  for (const fn of [...listeners]) fn();
}

/**
 * The waiting draft, once: a second call finds nothing until another is set. `sessionId` is the asking composer's
 * conversation (none on home); a draft meant for another conversation stays for that one.
 */
export function takeDraft(sessionId?: string): Draft | undefined {
  if (!waiting || (waiting.sessionId !== undefined && waiting.sessionId !== sessionId)) return undefined;
  const { text, images, send } = waiting;
  waiting = undefined;
  return { text, images, send };
}

/**
 * Gives the draft waiting for this composer to `send` or to `fill` (shown in the box, unsent). It takes the draft, so
 * a second look (an effect run again, a re-render, a later notice) finds nothing and nothing is sent twice.
 */
export function receiveDraft(
  sessionId: string | undefined,
  to: { fill: (draft: Draft) => void; send: (draft: Draft) => void },
): void {
  const draft = takeDraft(sessionId);
  if (!draft) return;
  if (draft.send) to.send(draft);
  else to.fill(draft);
}

/** Calls `fn` whenever a draft arrives; returns the way to stop. */
export function subscribeDraft(fn: () => void): () => void {
  listeners.add(fn);
  return () => void listeners.delete(fn);
}
