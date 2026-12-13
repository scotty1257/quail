import { useCallback, useSyncExternalStore } from 'react';
import { browserStorage } from './theme';

/** The parts of the sidebar the owner can fold away: the whole sidebar (into an icon rail) and Recent's list. */
export type SidebarPart = 'sidebar' | 'recent';

/** Kept in this browser: a narrow window and a wide one want different sidebars, so the server does not hold it. */
const KEY: Record<SidebarPart, string> = {
  sidebar: 'quail.sidebar.collapsed',
  recent: 'quail.sidebar.recentCollapsed',
};

/** Whether the part was left collapsed. Anything but 'true' (missing, unknown, blocked storage) is open. */
export function readCollapsed(part: SidebarPart, storage?: Pick<Storage, 'getItem'>): boolean {
  try {
    return storage?.getItem(KEY[part]) === 'true';
  } catch {
    return false;
  }
}

/** Remembers the part's state. A storage that refuses only means it is not remembered. */
export function writeCollapsed(part: SidebarPart, isCollapsed: boolean, storage?: Pick<Storage, 'setItem'>): void {
  try {
    storage?.setItem(KEY[part], String(isCollapsed));
  } catch {
    // Not remembered; the change still applies for this visit.
  }
}

const collapsed: Record<SidebarPart, boolean> = { sidebar: false, recent: false };
const listeners = new Set<() => void>();

const notify = (): void => {
  for (const fn of [...listeners]) fn();
};

/** Reads both parts' remembered state from `storage` into the sidebar: once when the page loads. */
export function loadSidebar(storage?: Pick<Storage, 'getItem'>): void {
  collapsed.sidebar = readCollapsed('sidebar', storage);
  collapsed.recent = readCollapsed('recent', storage);
  notify();
}

// Only a page has stored choices to read; touching localStorage in Node would only raise a warning.
if (typeof document !== 'undefined') loadSidebar(browserStorage());

/** Whether the part is collapsed now, in this visit. */
export const getCollapsed = (part: SidebarPart): boolean => collapsed[part];

/** Collapses or opens a part and remembers it in this browser. */
export function setCollapsed(part: SidebarPart, isCollapsed: boolean): void {
  collapsed[part] = isCollapsed;
  writeCollapsed(part, isCollapsed, browserStorage());
  notify();
}

/** Calls `fn` whenever either part opens or collapses; returns the way to stop. */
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
export function useCollapsible(part: SidebarPart): {
  isCollapsed: boolean;
  onCollapsedChange: (isCollapsed: boolean) => void;
} {
  const snapshot = useCallback(() => collapsed[part], [part]);
  const isCollapsed = useSyncExternalStore(subscribeSidebar, snapshot, snapshot);
  const onCollapsedChange = useCallback((next: boolean) => setCollapsed(part, next), [part]);
  return { isCollapsed, onCollapsedChange };
}

/**
 * What makes a button the disclosure for a part: whether it is open, the element it shows and hides (by id), and the
 * click that flips it. Recent's label in the wide sidebar is one; the rail's Recent is Astryx's own row instead.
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
