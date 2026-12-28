import { useCallback, useSyncExternalStore } from 'react';
import type { SessionRow } from '../../src/engine/protocol/results';
import { TITLES_SHOWN } from '../../src/interaction/actionsearch';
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
   * The conversation on screen, or undefined for none. Each read of the list asks for its row too: it may be older than
   * the rows the lists want, and without it nothing would say when it was saved, or that it was (recentItems).
   */
  onScreen(id: string | undefined): void;
  /**
   * The newest conversations of one folder, up to SESSIONS_LIMIT, however old: the list may not reach them. The engine
   * knows the folder by its real path too, which is what its conversations carry. Not kept, so the list stays that of
   * every folder. Undefined on an engine from before protocol 1.32, which can't read the request.
   */
  inFolder(folder: string): Promise<SessionRow[] | undefined>;
  /**
   * The conversations whose title or messages hold the phrase; not kept, since each search box has its own words. With
   * a `folder`, those in it, or everyone's on an engine that can't read that (inFolder). A search the connection
   * dropped under is asked again, as nothing else would: the list alone is read on reconnecting.
   */
  search(query: string, folder?: string): Promise<SessionRow[]>;
  /**
   * The conversations whose title holds the words typed, however old, best first: the TITLES_SHOWN the action search
   * (⌘P) lists, or as many as `limit`. Asked once: a drop fails it, and only who asked knows whether its words still
   * stand once the connection is back. An engine from before protocol 1.30 can't read the request, and finds none.
   */
  titles(query: string, limit?: number): Promise<SessionRow[]>;
  rename(id: string, title: string): Promise<void>;
  /** Pins the conversation to the top of the lists, or unpins it. */
  pin(id: string, pinned: boolean): Promise<void>;
  /** Deletes each in turn (deleteEach has why), then reads the list again whatever came of it. */
  remove(ids: string[], onProgress?: (done: number) => void): Promise<DeleteOutcome>;
  /**
   * The engine said a client changed the saved conversations (Connection.onSaved): counts as an edit, a moment later,
   * so deleting many on another device reads the list a few times and not once each. The engine tells the page that
   * made the change too, which the store reads the list for itself.
   */
  changedElsewhere(): void;
}

/** Whether the engine refused a request because it could not read it, as one older than this page may. */
export const isUnread = (e: unknown): boolean => (e as { code?: unknown } | null)?.code === 'invalid';

/** How long changes made elsewhere are gathered before the list is read again. */
const GATHER_MS = 150;

/**
 * The store over the engine's sessions.* methods. The engine says when a client renames, pins or deletes a saved
 * conversation (changedElsewhere). It says nothing when one is saved, so that is learned by reading the list again: the
 * app calls refresh when the connection comes back, the page or the open conversation changes, or the open
 * conversation's title does (main.tsx).
 */
export function savedStore(request: Request): SavedStore {
  let view: SavedView = { limit: 0, edits: 0 };
  const listeners = new Map<() => void, number>();
  // The request whose answer is kept: an older one's is dropped.
  let sent = 0;
  // The limit the latest request asked for, so a listener wanting no more than that does not ask again.
  let asked = 0;
  let scheduled = false;
  let shownId: string | undefined;
  // The changes this page is making now: each reads the list again itself when it is done.
  let changing = 0;
  let gathering = false;
  // An engine older than this page can't read `include`, and closes a connection that keeps sending what it can't read.
  let takesInclude = true;
  // Nor `titles`, when it is older than 1.30.
  let takesTitles = true;
  // Nor `folder`, when it is older than 1.32.
  let takesFolder = true;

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
    const include = takesInclude ? shownId : undefined;
    request('sessions.list', { limit, ...(include ? { include } : {}) }).then(
      (reply) => mine === sent && set({ rows: reply.sessions, limit, error: undefined }),
      (e: unknown) => {
        const refused = include !== undefined && isUnread(e);
        if (refused) takesInclude = false;
        if (mine !== sent) return;
        if (refused) load();
        else set({ error: e instanceof Error ? e.message : String(e) });
      },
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
  /** Makes a change here, then reads the list again; a refused one leaves it as it was. */
  const change = async <T>(make: () => Promise<T>): Promise<T> => {
    changing += 1;
    try {
      const made = await make();
      edited();
      return made;
    } finally {
      changing -= 1;
    }
  };

  /** What a list held to one folder has; undefined when the engine can't hold it to one. */
  const heldToFolder = async (params: { folder: string; query?: string; limit: number }) => {
    if (!takesFolder) return undefined;
    try {
      return (await request('sessions.list', params)).sessions;
    } catch (e) {
      if (!isUnread(e)) throw e;
      takesFolder = false;
      return undefined;
    }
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
    onScreen(id) {
      shownId = id;
    },
    inFolder: (folder) => heldToFolder({ folder, limit: SESSIONS_LIMIT }),
    async search(query, folder) {
      const params = { query: query.trim(), limit: SESSIONS_LIMIT };
      const held = folder ? await untilAnswered(() => heldToFolder({ ...params, folder })) : undefined;
      return held ?? (await untilAnswered(() => request('sessions.list', params))).sessions;
    },
    async titles(query, limit = TITLES_SHOWN) {
      if (!takesTitles) return [];
      const params = { query: query.trim(), titles: true, limit };
      try {
        return (await request('sessions.list', params)).sessions;
      } catch (e) {
        if (!isUnread(e)) throw e;
        takesTitles = false;
        return [];
      }
    },
    async rename(sessionId, title) {
      await change(() => request('sessions.rename', { sessionId, title }));
    },
    async pin(sessionId, pinned) {
      await change(() => request('sessions.pin', { sessionId, pinned }));
    },
    remove: (ids, onProgress) => change(() => deleteEach(request, ids, onProgress)),
    changedElsewhere() {
      if (changing > 0 || gathering) return;
      gathering = true;
      setTimeout(() => {
        gathering = false;
        edited();
      }, GATHER_MS);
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
