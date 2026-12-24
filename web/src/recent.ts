import type { SessionRow } from '../../src/engine/protocol/results';
import type { Activities, ChatActivity } from './live';
import { type Mode, shownMode } from './pickers';

/**
 * One row of the sidebar's Recent list. `updated` is when it was last saved (ms since the epoch), which picks its date
 * group; the open conversation before its first save has none. `pinned` puts it under Pinned, before the days. `mode`
 * colours its dot, and is left out for a mode the page does not know. `activity` marks one the engine is working in,
 * or that waits for its owner.
 */
export interface RecentItem {
  id: string;
  title: string;
  updated?: number;
  pinned?: boolean;
  mode?: Mode;
  activity?: ChatActivity;
}

/** Recent's rows with the mark each has now; one at rest has none. */
export function withActivity(items: RecentItem[], activities: Activities): RecentItem[] {
  return items.map((item) => {
    const activity = activities.get(item.id);
    return activity ? { ...item, activity } : item;
  });
}

/** A saved conversation as sessions.list sends it, as much of it as Recent needs. */
export type SavedConversation = Pick<SessionRow, 'id' | 'title' | 'updated' | 'pinnedAt'> &
  Partial<Pick<SessionRow, 'mode'>>;

/** The open conversation, as much of its live state as Recent needs; its title and mode are absent until it reports. */
interface OpenConversation {
  id: string;
  title?: string | null;
  mode?: string;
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

const nameOf = (title: string | null | undefined): string => title?.trim() || UNTITLED;

/**
 * The rail's list: the pinned conversations and then the newest saved ones, in the order sessions.list sends them,
 * with the open one always present. A conversation that has not been saved yet (just started) is not in sessions.list,
 * so it is put first after the pinned ones; its live title and mode win over the saved ones.
 */
export function recentItems(saved: SavedConversation[], current?: OpenConversation): RecentItem[] {
  const rows: RecentItem[] = saved.map((s) => ({
    id: s.id,
    title: nameOf(current?.id === s.id ? current.title?.trim() || s.title : s.title),
    updated: s.updated,
    ...(s.pinnedAt !== undefined ? { pinned: true } : {}),
    ...modeOf(current?.id === s.id ? (current.mode ?? s.mode) : s.mode),
  }));
  if (!current || current.gone) return rows.slice(0, RECENT_LIMIT);
  if (rows.some((r) => r.id === current.id)) {
    // A saved current conversation that fell outside the limit cannot happen (the list is the newest), but the cut
    // below must never drop it.
    const kept = rows.slice(0, RECENT_LIMIT);
    return kept.some((r) => r.id === current.id)
      ? kept
      : [...kept.slice(0, RECENT_LIMIT - 1), ...rows.filter((r) => r.id === current.id)];
  }
  const pinned = rows.filter((r) => r.pinned);
  const rest = rows.filter((r) => !r.pinned);
  return [...pinned, { id: current.id, title: nameOf(current.title), ...modeOf(current.mode) }, ...rest].slice(
    0,
    RECENT_LIMIT,
  );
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
