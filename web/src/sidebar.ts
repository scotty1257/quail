import { useCallback, useSyncExternalStore } from 'react';
import { browserStorage } from './theme';

/**
 * The parts of the sidebar the owner can fold away: the whole sidebar (into an icon rail) and Recent's list, which its
 * first day label folds.
 */
export type SidebarPart = 'sidebar' | 'recent';

/** A section of the settings page, by the slug of its name: each folds on its own. */
export type SettingsPart = `settings.${string}`;

/** Anything that folds and is found folded on the next visit. */
export type FoldablePart = SidebarPart | SettingsPart;

/** Kept in this browser: a narrow window and a wide one want different sidebars, so the server does not hold it. */
export function storageKey(part: FoldablePart): string {
  if (part === 'sidebar') return 'quail.sidebar.collapsed';
  if (part === 'recent') return 'quail.sidebar.recentCollapsed';
  return `quail.${part}.collapsed`;
}

/** Whether the part was left collapsed. Anything but 'true' (missing, unknown, blocked storage) is open. */
export function readCollapsed(part: FoldablePart, storage?: Pick<Storage, 'getItem'>): boolean {
  try {
    return storage?.getItem(storageKey(part)) === 'true';
  } catch {
    return false;
  }
}

/** Remembers the part's state. A storage that refuses only means it is not remembered. */
export function writeCollapsed(part: FoldablePart, isCollapsed: boolean, storage?: Pick<Storage, 'setItem'>): void {
  try {
    storage?.setItem(storageKey(part), String(isCollapsed));
  } catch {
    // Not remembered; the change still applies for this visit.
  }
}

/** Each part's state in this visit, read from `stored` the first time it is asked for. */
const collapsed = new Map<FoldablePart, boolean>();
let stored: Pick<Storage, 'getItem'> | undefined;
const listeners = new Set<() => void>();

const notify = (): void => {
  for (const fn of [...listeners]) fn();
};

/** Takes every part's remembered state from `storage`: once when the page loads. */
export function loadSidebar(storage?: Pick<Storage, 'getItem'>): void {
  stored = storage;
  collapsed.clear();
  notify();
}

// Only a page has stored choices to read; touching localStorage in Node would only raise a warning.
if (typeof document !== 'undefined') loadSidebar(browserStorage());

/** Whether the part is collapsed now, in this visit. */
export function getCollapsed(part: FoldablePart): boolean {
  const known = collapsed.get(part);
  if (known !== undefined) return known;
  const remembered = readCollapsed(part, stored);
  collapsed.set(part, remembered);
  return remembered;
}

/** Collapses or opens a part and remembers it in this browser. */
export function setCollapsed(part: FoldablePart, isCollapsed: boolean): void {
  collapsed.set(part, isCollapsed);
  writeCollapsed(part, isCollapsed, browserStorage());
  notify();
}

/** Calls `fn` whenever a part opens or collapses; returns the way to stop. */
export function subscribeSidebar(fn: () => void): () => void {
  listeners.add(fn);
  return () => {
    listeners.delete(fn);
  };
}

/**
 * A part's controlled `collapsible` state: the shape Astryx's SideNav takes, and what `disclosure` reads. It
 * re-renders when it changes. The server snapshot is the same state: the app never hydrates, and a test renders what
 * it loaded.
 */
export function useCollapsible(part: FoldablePart): {
  isCollapsed: boolean;
  onCollapsedChange: (isCollapsed: boolean) => void;
} {
  const snapshot = useCallback(() => getCollapsed(part), [part]);
  const isCollapsed = useSyncExternalStore(subscribeSidebar, snapshot, snapshot);
  const onCollapsedChange = useCallback((next: boolean) => setCollapsed(part, next), [part]);
  return { isCollapsed, onCollapsedChange };
}

/**
 * What makes a button the disclosure for a part: whether it is open, the element it shows and hides (by id), and the
 * click that flips it. Recent's first day label in the wide sidebar is one; the rail's Recent is Astryx's own row
 * instead.
 */
export function disclosure(
  part: { isCollapsed: boolean; onCollapsedChange: (isCollapsed: boolean) => void },
  controls: string,
): { 'aria-expanded': boolean; 'aria-controls': string; onClick: () => void } {
  return {
    'aria-expanded': !part.isCollapsed,
    'aria-controls': controls,
    onClick: () => part.onCollapsedChange(!part.isCollapsed),
  };
}
