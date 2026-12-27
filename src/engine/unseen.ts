import * as store from '../store/db';

/**
 * How long a reply waits for a page that follows its conversation to say that it shows it, before every client is told
 * that nobody has seen it: long enough for a phone's connection to answer, so the conversation on screen is never
 * marked, here or in another window, and short enough that a mark still comes with the end of its turn.
 */
export const SEEN_WAIT_MS = 1500;

/**
 * How often the marks are read again where other processes write them: soon enough that a scheduled answer is marked
 * about when it arrives, and rare enough to cost nothing (one read of an index that holds the marked rows alone).
 */
export const MARKS_EVERY_MS = 30_000;

/**
 * Which conversations hold a reply their owner has not seen. The marks are kept with the saved conversations, so every
 * page and device reads the same ones, and a restart, a closed window or a lost connection loses none. The hub says
 * when a turn ended and when a page showed the conversation; `changed` is called with the conversations whose mark came
 * or went, and with none when only their order or a title is another. A scheduled run marks its answer, and the
 * terminal takes the mark off a conversation it opens. Both are other processes on the same file and tell nobody, so
 * with `everyMs` the marks are read again that often, as well as each time a list is asked for.
 */
export class UnseenReplies {
  /** The marked conversations as the clients know them, newest reply first; undefined until they were first read. */
  private known?: readonly store.UnseenSession[];
  /** The replies that wait for a page to say it shows them, by the id their conversation is open under. */
  private readonly waiting = new Map<string, { uid: string; timer: NodeJS.Timeout }>();
  private readonly again?: NodeJS.Timeout;
  private closed = false;

  constructor(private readonly o: { waitMs: number; everyMs?: number; changed: (sessionIds: string[]) => void }) {
    if (o.everyMs === undefined) return;
    // Nobody holds marks that could be old before they were first read.
    this.again = setInterval(() => this.known && this.read(), o.everyMs);
    this.again.unref();
  }

  /** Whether the conversation saved under this id was marked when the marks were last read. */
  has(sessionId: string): boolean {
    return this.known?.some((s) => s.id === sessionId) ?? false;
  }

  /** The marked conversations as they were last read, newest reply first. */
  list(): readonly store.UnseenSession[] {
    return this.known ?? this.read();
  }

  /**
   * The marked conversations now, newest reply first. The first read is no news to anyone: a client asks for the marks
   * when it connects (session.live). A database that can't be read leaves them as they were.
   */
  read(): readonly store.UnseenSession[] {
    const before = this.known;
    try {
      this.known = store.unseenSessions();
    } catch {
      return before ?? [];
    }
    if (before && JSON.stringify(before) !== JSON.stringify(this.known))
      this.o.changed([...idsNotIn(before, this.known), ...idsNotIn(this.known, before)]);
    return this.known;
  }

  /**
   * A turn ended in the conversation open under `sessionId` and saved as `uid`. With a page that follows it, the mark
   * waits a moment for that page to say it shows the reply; with none, nobody can have seen it.
   */
  ended(sessionId: string, uid: string | undefined, followed: boolean): void {
    if (uid === undefined || this.closed) return;
    this.forget(sessionId);
    if (!followed) {
      this.mark(uid);
      return;
    }
    const timer = setTimeout(() => {
      this.waiting.delete(sessionId);
      this.mark(uid);
    }, this.o.waitMs);
    timer.unref();
    this.waiting.set(sessionId, { uid, timer });
  }

  /** A page shows the conversation open under `sessionId`, which may be saved under another id (a second copy). */
  seen(sessionId: string, savedId = sessionId): void {
    this.forget(sessionId);
    for (const id of new Set([sessionId, savedId])) store.markSeen(id);
    this.read();
  }

  /** The engine stops: what still waits for a page is marked, since no page can say it was seen any more. */
  close(): void {
    this.closed = true;
    clearInterval(this.again);
    for (const [sessionId, { uid }] of [...this.waiting]) {
      this.forget(sessionId);
      this.keep(uid);
    }
  }

  private mark(uid: string): void {
    // What was marked before is read first, so that this one is news even when nobody asked for the marks yet.
    if (!this.known) this.read();
    this.keep(uid);
    this.read();
  }

  /** Marks the saved conversation. The turn went as it did either way, so a database it can't write is let be. */
  private keep(uid: string): void {
    try {
      store.markUnseen(uid);
    } catch {
      // Only the mark is lost: the conversation itself is saved apart from this.
    }
  }

  private forget(sessionId: string): void {
    clearTimeout(this.waiting.get(sessionId)?.timer);
    this.waiting.delete(sessionId);
  }
}

/** The ids in `these` that `those` lack. */
function idsNotIn(these: readonly store.UnseenSession[], those: readonly store.UnseenSession[]): string[] {
  const there = new Set(those.map((s) => s.id));
  return these.filter((s) => !there.has(s.id)).map((s) => s.id);
}
