import { useCallback, useSyncExternalStore } from 'react';
import { type AppIcon, ChatPlusIn, Folder, MediaImage, MultiBubble, Puzzle, TaskList, Wallet } from './icons';
import type { Route } from './router';
import { browserStorage } from './theme';

/** The pages the sidebar lists, in the rail and in the phone's drawer. */
export type NavPage = Extract<
  Route['page'],
  'home' | 'sessions' | 'projects' | 'money' | 'assistant' | 'pictures' | 'extensions'
>;

/** Each page's icon, in the sidebar and beside the page's own heading. */
export const PAGE_ICON: Record<NavPage, AppIcon> = {
  home: ChatPlusIn,
  sessions: MultiBubble,
  projects: Folder,
  money: Wallet,
  assistant: TaskList,
  pictures: MediaImage,
  extensions: Puzzle,
};

/**
 * Whether a page's icon or row is marked as the current page. The rail has no room for the open conversation's own
 * row, so there Conversations stands for it as well as for its own page. In the phone's drawer the conversation's row
 * under Recent is marked instead, and Conversations only on its page.
 */
export function marksPage(page: NavPage, current: Route['page'], isRail: boolean): boolean {
  if (page === current) return true;
  return isRail && page === 'sessions' && current === 'conversation';
}

/**
 * The part of the sidebar the owner can fold away: Recent's list in the phone's drawer, which its first day label
 * folds, and in the desktop app the whole sidebar ('hidden', which the button at the head of its sidebar sets). The
 * wide window's sidebar in a browser is always the icon rail, so it has nothing to fold.
 */
export type SidebarPart = 'recent' | 'hidden';

/** A section of the settings page, by the slug of its name: each folds on its own. */
export type SettingsPart = `settings.${string}`;

/** Anything that folds and is found folded on the next visit. */
export type FoldablePart = SidebarPart | SettingsPart;

/** Kept in this browser: a phone and a desktop want different sidebars, so the server does not hold it. */
export function storageKey(part: FoldablePart): string {
  if (part === 'recent') return 'quail.sidebar.recentCollapsed';
  if (part === 'hidden') return 'quail.sidebar.hidden';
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
 * A part's controlled `collapsible` state, the shape `disclosure` reads. It re-renders when it changes. The server
 * snapshot is the same state: the app never hydrates, and a test renders what it loaded.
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
 * click that flips it. Recent's first day label in the phone's drawer is one, and so is each settings section's title.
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

/**
 * What waits for the owner on the Assistant page, for the number beside it in the sidebar: cards, questions and acts
 * quail can't tell were done (core 16.4). An `assistant` frame counts the first two, at its `rev`; a view the page read
 * counts all three, and the last such view says how many of the third there are, which a frame doesn't. A newer rev
 * wins, so a frame that comes after an Undo elsewhere lowers the number without the page open.
 */
let assistantWaits = { rev: -1, count: 0, unknown: 0 };
const countListeners = new Set<() => void>();

/** Notes what a frame or a view says waits. `unknown`: the acts of the third kind, which only a view knows. */
export function noteAssistant(rev: number, waiting: number, unknown?: number): void {
  const was = assistantWaits;
  const isView = unknown !== undefined;
  if (rev < was.rev || (rev === was.rev && !isView)) return;
  const kept = isView ? unknown : was.unknown;
  assistantWaits = { rev, count: waiting + kept, unknown: kept };
  if (assistantWaits.count !== was.count) for (const fn of [...countListeners]) fn();
}

/** The number beside Assistant in the sidebar, 0 while nothing waits or nothing was heard yet. */
export function assistantCount(): number {
  return assistantWaits.count;
}

/** Forgets what was heard: for a test, and for a page that signs out. */
export function forgetAssistant(): void {
  assistantWaits = { rev: -1, count: 0, unknown: 0 };
  for (const fn of [...countListeners]) fn();
}

const subscribeCount = (fn: () => void) => {
  countListeners.add(fn);
  return () => {
    countListeners.delete(fn);
  };
};

/** The number beside Assistant, drawn again when it changes. */
export function useAssistantCount(): number {
  return useSyncExternalStore(subscribeCount, assistantCount, assistantCount);
}
