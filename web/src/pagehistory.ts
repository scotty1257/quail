/**
 * Where the tab stands among the quail pages it has shown, for the conversation's back and forward buttons. The
 * browser keeps the history but won't say whether there is anything to go back or forward to, so each entry quail
 * pushes carries its index in its state, and the furthest index the tab reached is kept in sessionStorage so a reload
 * still knows. Back is refused at index 0, so the buttons never leave quail for the site the tab showed before it.
 */

/** As much of window.history as the tracker uses, so a test can hand it a fake. */
export type HistoryLike = Pick<History, 'state' | 'pushState' | 'replaceState' | 'back' | 'forward'>;

/** As much of sessionStorage as the tracker uses. */
export type StorageLike = Pick<Storage, 'getItem' | 'setItem'>;

/** What the two buttons can do from here. */
export interface PageHistoryState {
  canGoBack: boolean;
  canGoForward: boolean;
}

export interface PageHistory {
  /** Opens a new page: an entry after this one, dropping whatever was ahead. */
  push(path: string): void;
  /** Rewrites this entry's address (a search as it is typed), keeping its place. */
  replace(path: string): void;
  /** Reads the place again after the browser moved through its history (popstate). */
  popped(): void;
  /** Goes back a page, unless this is the first quail page of the tab. */
  back(): void;
  /** Goes forward a page, if one is ahead. */
  forward(): void;
  get(): PageHistoryState;
  /** Calls `fn` whenever the buttons may change; returns the way to stop. */
  subscribe(fn: () => void): () => void;
}

/** The sessionStorage key for the furthest index this tab reached. */
const TOP_KEY = 'quail.pageHistoryTop';

/** The index quail stamped on an entry, if it is one of quail's. */
function indexIn(state: unknown): number | undefined {
  const index = (state as { quailIndex?: unknown } | null)?.quailIndex;
  return typeof index === 'number' && Number.isInteger(index) && index >= 0 ? index : undefined;
}

/** The stored top, or undefined when storage is refused or holds something else. */
function readTop(storage: StorageLike): number | undefined {
  try {
    const top = Number(storage.getItem(TOP_KEY));
    return Number.isInteger(top) && top >= 0 ? top : undefined;
  } catch {
    return undefined;
  }
}

function writeTop(storage: StorageLike, top: number): void {
  try {
    storage.setItem(TOP_KEY, String(top));
  } catch {
    // A tab that keeps nothing still has the buttons; it forgets what was ahead on a reload.
  }
}

/**
 * A tracker over `history`. A tab's first entry has no index yet, so it is stamped 0 and the top is 0: anything a
 * stored top says lay ahead belonged to an earlier visit.
 */
export function createPageHistory(history: HistoryLike, storage: StorageLike): PageHistory {
  const listeners = new Set<() => void>();
  const stamped = indexIn(history.state);
  let index = stamped ?? 0;
  let top = stamped === undefined ? 0 : Math.max(index, readTop(storage) ?? index);
  if (stamped === undefined) history.replaceState({ quailIndex: 0 }, '');
  writeTop(storage, top);
  let state: PageHistoryState = { canGoBack: index > 0, canGoForward: index < top };

  const settle = () => {
    const next = { canGoBack: index > 0, canGoForward: index < top };
    if (next.canGoBack === state.canGoBack && next.canGoForward === state.canGoForward) return;
    state = next;
    for (const fn of listeners) fn();
  };

  return {
    push(path) {
      index += 1;
      top = index;
      history.pushState({ quailIndex: index }, '', path);
      writeTop(storage, top);
      settle();
    },
    replace(path) {
      history.replaceState({ quailIndex: index }, '', path);
    },
    popped() {
      index = indexIn(history.state) ?? 0;
      top = Math.max(top, index);
      writeTop(storage, top);
      settle();
    },
    back() {
      if (index > 0) history.back();
    },
    forward() {
      if (index < top) history.forward();
    },
    get: () => state,
    subscribe(fn) {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
  };
}

let shared: PageHistory | undefined;

/** A tracker that goes nowhere, for a page with no window.history (a test drawing a view). */
const NOWHERE: PageHistory = {
  push() {},
  replace() {},
  popped() {},
  back() {},
  forward() {},
  get: () => ({ canGoBack: false, canGoForward: false }),
  subscribe: () => () => {},
};

/** The tab's tracker, made on first use so nothing touches window.history at import. */
export function tabHistory(): PageHistory {
  if (shared) return shared;
  if (typeof history === 'undefined' || typeof sessionStorage === 'undefined') return NOWHERE;
  shared = createPageHistory(history, sessionStorage);
  return shared;
}
