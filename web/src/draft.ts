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
  /** Put its images in place of the box's, not after them: an edit sets the box's aside and gives them back. */
  replace?: boolean;
  /** Add the text after what the box already holds, rather than in its place (the terminal's Attach to message). */
  append?: boolean;
  /** A suggested prompt: its … stands for the words to fill in, and is selected when it shows (blankIn). */
  suggested?: boolean;
}

let waiting: (Draft & { sessionId?: string }) | undefined;
const listeners = new Set<() => void>();

/**
 * Leaves `text` for a composer and tells the ones listening. With a `sessionId`, only that conversation's composer
 * takes it: home's own composer is still listening for a moment after the page has moved on.
 */
export function setDraft(
  text: string,
  sessionId?: string,
  o: { send?: boolean; images?: string[]; replace?: boolean; append?: boolean; suggested?: boolean } = {},
): void {
  waiting = {
    text,
    images: o.images ?? [],
    send: o.send ?? false,
    ...(o.replace ? { replace: true } : {}),
    ...(o.append ? { append: true } : {}),
    ...(o.suggested ? { suggested: true } : {}),
    sessionId,
  };
  for (const fn of [...listeners]) fn();
}

/** Leaves a suggested prompt (home's chips, an empty conversation's suggestions) for the composer showing, unsent. */
export function suggest(text: string): void {
  setDraft(text, undefined, { suggested: true });
}

/**
 * The waiting draft, once: a second call finds nothing until another is set. `sessionId` is the asking composer's
 * conversation (none on home); a draft meant for another conversation stays for that one.
 */
export function takeDraft(sessionId?: string): Draft | undefined {
  if (!waiting || (waiting.sessionId !== undefined && waiting.sessionId !== sessionId)) return undefined;
  const { sessionId: _, ...draft } = waiting;
  waiting = undefined;
  return draft;
}

/**
 * The images a composer holds once it shows `draft`: the draft's after its own, or in their place. Generic so the
 * composer can pass its attachments, made from the draft's base64.
 */
export function filledImages<T>(now: T[], draft: Omit<Draft, 'images'> & { images: T[] }): T[] {
  if (draft.replace) return draft.images;
  return draft.images.length ? [...now, ...draft.images] : now;
}

/**
 * The box's text once it shows `draft`: the draft's in place of what was there, or after it, a blank line between,
 * when the draft appends.
 */
export function filledText(now: string, draft: Pick<Draft, 'text' | 'append'>): string {
  if (!draft.append || now.trim() === '') return draft.text;
  return `${now.trimEnd()}\n\n${draft.text}`;
}

/**
 * The box's text once a failed send comes back to it: the failed message, and after it, a blank line between, what
 * the owner typed while the request was out. The box was cleared when the send began, so anything in it now is newer.
 */
export function failedText(failed: string, now: string): string {
  if (now.trim() === '') return failed;
  return `${failed}\n\n${now}`;
}

/**
 * Where a suggestion's … sits in the box once the box shows it (`box`, from filledText), to select so typing replaces
 * it: the first one in the suggestion's own words, which are the end of the box. Undefined when it has none.
 */
export function blankIn(
  box: string,
  draft: Pick<Draft, 'text' | 'append'>,
): { start: number; end: number } | undefined {
  const at = box.indexOf('…', box.length - draft.text.length);
  return at < 0 ? undefined : { start: at, end: at + 1 };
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
