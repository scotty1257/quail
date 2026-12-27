import type { SessionRow } from '../../src/engine/protocol/results';
import { cutSessionRows } from '../../src/interaction/sessionrows';
import type { Activities, ChatActivity } from './live';
import { type Mode, shownMode } from './pickers';

/**
 * One row of the sidebar's Recent list. `updated` is when it was last saved (ms since the epoch), which picks its date
 * group; the open conversation before its first save has none. `pinned` puts it under Pinned, before the days. `mode`
 * colours its dot, and is left out for a mode the page does not know. `activity` marks one the engine is working in,
 * that waits for its owner, or that has a reply they have not seen. `waiting` is how many messages wait in it unsent,
 * for the question before a delete. `cwd` is a saved conversation's folder, which the app's row menu reveals.
 */
export interface RecentItem {
  id: string;
  title: string;
  updated?: number;
  pinned?: boolean;
  mode?: Mode;
  activity?: ChatActivity;
  waiting?: number;
  cwd?: string;
}

/**
 * Recent's rows with the mark each has now; one at rest has none. The conversation `onScreen` is never marked as one
 * with a new reply: the page draws that reply, and it takes the engine a moment to hear so (seen.ts).
 */
export function withActivity(items: RecentItem[], activities: Activities, onScreen?: string): RecentItem[] {
  return items.map((item) => {
    const activity = activities.get(item.id);
    return activity && !(activity === 'unseen' && item.id === onScreen) ? { ...item, activity } : item;
  });
}

/** A saved conversation as sessions.list sends it, as much of it as Recent needs. */
export type SavedConversation = Pick<SessionRow, 'id' | 'title' | 'updated' | 'pinnedAt' | 'waiting'> &
  Partial<Pick<SessionRow, 'mode' | 'cwd'>>;

/** The open conversation, as much of its live state as Recent needs; its title and mode are absent until it reports. */
interface OpenConversation {
  id: string;
  title?: string | null;
  mode?: string;
  /** How many messages wait in it now: the saved row's count is from when the list was last read. */
  waiting?: number;
  /** There is no such conversation (Conversations.stopped): it was deleted, or its link is wrong. */
  gone?: boolean;
}

/**
 * How many conversations Recent lists, in the phone's drawer and in the rail's panel, and so asks the
 * saved-conversations store for (saved.ts).
 */
export const RECENT_LIMIT = 8;

const UNTITLED = 'Untitled conversation';

/** A row's `mode`, or nothing to spread into it when the page does not know the mode. */
const modeOf = (value: string | undefined): { mode?: Mode } => {
  const mode = shownMode(value);
  return mode ? { mode } : {};
};

/** A row's `waiting`, or nothing to spread into it when no message waits. */
const waitingOf = (waiting: number | undefined): { waiting?: number } => (waiting ? { waiting } : {});

const nameOf = (title: string | null | undefined): string => title?.trim() || UNTITLED;

/**
 * What the open conversation is called: its live title, or the saved one while it can't be opened. Undefined while
 * nothing is known of it, so a page does not call one it is still opening untitled.
 */
export function openTitle(
  saved: readonly SavedConversation[],
  open: { id: string; title?: string | null },
): string | undefined {
  const row = saved.find((s) => s.id === open.id);
  if (open.title === undefined && !row) return undefined;
  return nameOf(open.title?.trim() || row?.title);
}

/**
 * The rail's list, cut from all the rows the page was sent: the pinned conversations and then the newest saved ones, in
 * the order sessions.list sends them, with the open one always present. The page asks for the open one's row by its id
 * (SavedStore.onScreen), so one that is not among them has not been saved yet (just started), and is put first after
 * the pinned ones. Its live title and mode win over the saved ones.
 */
export function recentItems(saved: SavedConversation[], current?: OpenConversation): RecentItem[] {
  const rows: RecentItem[] = saved.map((s) => ({
    id: s.id,
    title: nameOf(current?.id === s.id ? current.title?.trim() || s.title : s.title),
    updated: s.updated,
    ...(s.pinnedAt !== undefined ? { pinned: true } : {}),
    ...modeOf(current?.id === s.id ? (current.mode ?? s.mode) : s.mode),
    ...waitingOf(current?.id === s.id ? (current.waiting ?? s.waiting) : s.waiting),
    ...(s.cwd ? { cwd: s.cwd } : {}),
  }));
  const open = current?.gone ? undefined : current;
  const pinned = rows.filter((r) => r.pinned);
  const rest = rows.filter((r) => !r.pinned);
  if (open && !rows.some((r) => r.id === open.id)) {
    rest.unshift({ id: open.id, title: nameOf(open.title), ...modeOf(open.mode), ...waitingOf(open.waiting) });
  }
  return cutSessionRows(pinned, rest, RECENT_LIMIT, open?.id);
}

/** The groups Recent lists its conversations under: the pinned ones, then by date, newest first. */
const RECENT_GROUPS = ['Pinned', 'Today', 'Last 7 days', 'Older'] as const;

type RecentGroupLabel = (typeof RECENT_GROUPS)[number];

/**
 * How many local calendar days ago `ms` was: 0 for today, 1 for yesterday. Days are counted on the calendar, so a
 * clock change does not move a boundary by an hour, and a time ahead of this clock counts as today.
 */
export function calendarDaysAgo(ms: number, now: number): number {
  // The calendar date read as a UTC day number: whole days apart whatever the zone's offset did in between.
  const dayNumber = (time: number) => {
    const d = new Date(time);
    return Math.round(Date.UTC(d.getFullYear(), d.getMonth(), d.getDate()) / 86_400_000);
  };
  return Math.max(0, dayNumber(now) - dayNumber(ms));
}

/**
 * Recent's conversations under their groups: the pinned ones under Pinned, however old, then the rest by when each
 * was last saved, in local days: today, the seven days before it, and older. One not saved yet (just started) or saved
 * ahead of this clock is today's. The rows keep their order, and a group with none is left out.
 */
export function recentGroups(items: RecentItem[], now: number): { label: RecentGroupLabel; items: RecentItem[] }[] {
  const groupOf = ({ updated, pinned }: RecentItem): RecentGroupLabel => {
    if (pinned) return 'Pinned';
    const days = updated === undefined ? 0 : calendarDaysAgo(updated, now);
    if (days === 0) return 'Today';
    return days <= 7 ? 'Last 7 days' : 'Older';
  };
  return RECENT_GROUPS.map((label) => ({ label, items: items.filter((i) => groupOf(i) === label) })).filter(
    (g) => g.items.length > 0,
  );
}

/**
 * The conversations above and below the open one as the sidebar draws them (recentGroups), by id, for the app's
 * Previous and Next Conversation. An end has none beyond it. From a page with none of them open the first is next.
 */
export function neighbours(
  items: RecentItem[],
  openId: string | undefined,
  now: number,
): { previous?: string; next?: string } {
  const drawn = recentGroups(items, now).flatMap((g) => g.items.map((i) => i.id));
  const at = openId === undefined ? -1 : drawn.indexOf(openId);
  return { previous: drawn[at - 1], next: drawn[at + 1] };
}

/**
 * The day label folded Recent shows over the open conversation's row: that conversation's own group, when it is not
 * the first group, whose label the fold button already shows. Without it the button's "Today" would sit over an older
 * conversation. Undefined when the open conversation is under the first label or is not in Recent.
 */
export function foldedDayLabel(
  groups: { label: RecentGroupLabel; items: RecentItem[] }[],
  currentId: string | undefined,
): RecentGroupLabel | undefined {
  const at = groups.findIndex((g) => g.items.some((i) => i.id === currentId));
  return at > 0 ? groups[at].label : undefined;
}
