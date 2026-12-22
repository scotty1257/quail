import type { Attachment } from './attachment';

/**
 * What each conversation's message box holds unsent, and home's, so opening another page and coming back finds it.
 *
 * It is kept in this page's memory, not in sessionStorage: a few attached images are larger than the browser's quota
 * for it, and on quail web a draft must not outlive a sign-out or be left on the machine's disk. It lasts as long as
 * the page (the app's window) does; a reload starts empty.
 */
export interface Unsent {
  text: string;
  attached: Attachment[];
}

/** Where a composer keeps what is unsent; no conversation is home. */
export interface UnsentStore {
  get(sessionId?: string): Unsent | undefined;
  /** Keeps `unsent`, or drops what was kept when it holds nothing. */
  keep(sessionId: string | undefined, unsent: Unsent): void;
}

const HOME = '';
const kept = new Map<string, Unsent>();

/** The page's own store, which every composer it draws uses. */
export const unsentStore: UnsentStore = {
  get: (sessionId = HOME) => kept.get(sessionId),
  keep: (sessionId = HOME, unsent) => {
    if (unsent.text === '' && unsent.attached.length === 0) kept.delete(sessionId);
    else kept.set(sessionId, unsent);
  },
};

/** Drops home's unsent message: it went with the conversation home opened. */
export function forgetHomeUnsent(): void {
  kept.delete(HOME);
}

/** Drops every unsent message: the owner signed out. */
export function forgetUnsent(): void {
  kept.clear();
}
