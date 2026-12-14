import type { Connection } from './connection';

/**
 * One row of the sidebar's Recent list. `updated` is when it was last saved (ms since the epoch), which picks its date
 * group; the open conversation before its first save has none. `pinned` puts it under Pinned, before the days.
 */
export interface RecentItem {
  id: string;
  title: string;
  updated?: number;
  pinned?: boolean;
}

/** A saved conversation as sessions.list sends it, as much of it as Recent needs. */
export interface SavedConversation {
  id: string;
  title: string | null;
  updated: number;
  /** Pinned to the top of the lists (sessions.pin): sessions.list sends these first. */
  pinned?: boolean;
}

/** How many conversations the rail lists. */
export const RECENT_LIMIT = 8;

const UNTITLED = 'Untitled conversation';

const nameOf = (title: string | null | undefined): string => title?.trim() || UNTITLED;

/**
 * The rail's list: the pinned conversations and then the newest saved ones, in the order sessions.list sends them,
 * with the open one always present. A conversation that has not been saved yet (just started) is not in sessions.list,
 * so it is put first after the pinned ones; its live title wins over the saved one.
 */
export function recentItems(saved: SavedConversation[], current?: { id: string; title?: string | null }): RecentItem[] {
  const rows: RecentItem[] = saved.map((s) => ({
    id: s.id,
    title: nameOf(current?.id === s.id ? (current.title ?? s.title) : s.title),
    updated: s.updated,
    ...(s.pinned ? { pinned: true } : {}),
  }));
  if (!current) return rows.slice(0, RECENT_LIMIT);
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
  return [...pinned, { id: current.id, title: nameOf(current.title) }, ...rest].slice(0, RECENT_LIMIT);
}

/** Loads the list from the server: sessions.list with limit RECENT_LIMIT, the pinned conversations first. */
export async function loadRecent(request: Connection['request']): Promise<SavedConversation[]> {
  const reply = await request('sessions.list', { limit: RECENT_LIMIT });
  return (reply.sessions as (SavedConversation & { pinnedAt?: number })[]).map((s) => ({
    id: s.id,
    title: s.title,
    updated: s.updated,
    ...(s.pinnedAt !== undefined ? { pinned: true } : {}),
  }));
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
