import { useCallback, useSyncExternalStore } from 'react';
import type { SessionRow } from '../../src/engine/protocol/results';
import { type Connection, untilAnswered } from './connection';
import { type DeleteOutcome, deleteEach, SESSIONS_LIMIT } from './sessions';

type Request = Connection['request'];

/** The saved conversations as the store last heard of them. A new object each time anything in it changes. */
export interface SavedView {
  /** The rows sessions.list sent, the pinned ones first and then the newest; undefined until the first answer. */
  rows?: SessionRow[];
  /** How many rows they were asked for. A list that wants more has not loaded yet (savedRows). */
  limit: number;
  /** Why the last load failed, as a sentence to show; the rows from before it are kept. */
  error?: string;
  /**
   * Counts the renames, pins and deletes made through the store. A search's hits were taken before the latest one
   * when this has moved since, so the page asks its search again.
   */
  edits: number;
}

/**
 * The one place the saved conversations are read and changed: the sidebar's Recent list and the Conversations page
 * both listen to it, so a rename, pin or delete made on the page shows in Recent as soon as the engine has it.
 * Nothing is changed ahead of the engine: a refused change leaves the list as it was and rejects with the engine's
 * sentence.
 */
export interface SavedStore {
  /** What there is now; the same object until something changes, as useSyncExternalStore needs. */
  view(): SavedView;
  /**
   * Listens for changes, wanting at least `limit` rows: the store loads as many as its largest listener wants, so the
   * page's 200 serve Recent's 8 too. A listener that wants more than was asked for loads the list again.
   */
  subscribe(listener: () => void, limit: number): () => void;
  /**
   * Reads the list again. Calls made together send one request, and only the answer to the latest request is kept,
   * so an earlier one that comes back late cannot undo a change.
   */
  refresh(): void;
  /**
   * The conversations whose title or messages hold the phrase; not kept, since each search box has its own words. A
   * search the connection dropped under is asked again, as nothing else would: the list alone is read on reconnecting.
   */
  search(query: string): Promise<SessionRow[]>;
  rename(id: string, title: string): Promise<void>;
  /** Pins the conversation to the top of the lists, or unpins it. */
  pin(id: string, pinned: boolean): Promise<void>;
  /** Deletes each in turn (deleteEach has why), then reads the list again whatever came of it. */
  remove(ids: string[], onProgress?: (done: number) => void): Promise<DeleteOutcome>;
}

/**
 * The store over the engine's sessions.* methods. The engine sends no frame when the saved list changes, so changes
 * made elsewhere (another tab or device, a new conversation being titled, a live one saving) are learned by reading
 * the list again: the app calls refresh when the connection comes back, the page or the open conversation changes,
 * or the open conversation's title does (main.tsx).
 */
export function savedStore(request: Request): SavedStore {
  let view: SavedView = { limit: 0, edits: 0 };
  const listeners = new Map<() => void, number>();
  // The request whose answer is kept: an older one's is dropped.
  let sent = 0;
  // The limit the latest request asked for, so a listener wanting no more than that does not ask again.
  let asked = 0;
  let scheduled = false;

  const set = (next: Partial<SavedView>) => {
    view = { ...view, ...next };
    for (const listener of [...listeners.keys()]) listener();
  };
  const wanted = () => Math.max(0, ...listeners.values());

  const load = () => {
    scheduled = false;
    const limit = wanted();
    if (limit === 0) return;
    const mine = ++sent;
    asked = limit;
    request('sessions.list', { limit }).then(
      (reply) => mine === sent && set({ rows: reply.sessions, limit, error: undefined }),
      (e: unknown) => mine === sent && set({ error: e instanceof Error ? e.message : String(e) }),
    );
  };
  const refresh = () => {
    if (scheduled) return;
    scheduled = true;
    queueMicrotask(load);
  };
  const edited = () => {
    set({ edits: view.edits + 1 });
    refresh();
  };

  return {
    view: () => view,
    subscribe(listener, limit) {
      listeners.set(listener, limit);
      if (limit > asked) refresh();
      return () => {
        listeners.delete(listener);
      };
    },
    refresh,
    async search(query) {
      const reply = await untilAnswered(() => request('sessions.list', { query: query.trim(), limit: SESSIONS_LIMIT }));
      return reply.sessions;
    },
    async rename(sessionId, title) {
      await request('sessions.rename', { sessionId, title });
      edited();
    },
    async pin(sessionId, pinned) {
      await request('sessions.pin', { sessionId, pinned });
      edited();
    },
    async remove(ids, onProgress) {
      const outcome = await deleteEach(request, ids, onProgress);
      edited();
      return outcome;
    },
  };
}

/** The rows of a view for a list that wants `limit` of them: undefined until that many have been asked for and come. */
export function savedRows(view: SavedView, limit: number): SessionRow[] | undefined {
  return view.limit >= limit ? view.rows : undefined;
}

/** The store's view in a component that wants `limit` rows, drawn again whenever it changes. */
export function useSaved(store: SavedStore, limit: number): SavedView {
  const subscribe = useCallback((fn: () => void) => store.subscribe(fn, limit), [store, limit]);
  return useSyncExternalStore(subscribe, store.view, store.view);
}
