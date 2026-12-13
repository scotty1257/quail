import type { Connection } from './connection';

/**
 * One row of the sidebar's Recent list. `updated` is when it was last saved (ms since the epoch), which picks its date
 * group; the open conversation before its first save has none.
 */
export interface RecentItem {
  id: string;
  title: string;
  updated?: number;
}

/** A saved conversation as sessions.list sends it, as much of it as Recent needs. */
export interface SavedConversation {
  id: string;
  title: string | null;
  updated: number;
}

/** How many conversations the rail lists. */
export const RECENT_LIMIT = 8;

const UNTITLED = 'Untitled conversation';

const nameOf = (title: string | null | undefined): string => title?.trim() || UNTITLED;

/**
 * The rail's list: the newest saved conversations, with the open one always present. A conversation that has not been
 * saved yet (just started) is not in sessions.list, so it is put first; its live title wins over the saved one.
 */
export function recentItems(saved: SavedConversation[], current?: { id: string; title?: string | null }): RecentItem[] {
  const rows = saved.map((s) => ({
    id: s.id,
    title: nameOf(current?.id === s.id ? (current.title ?? s.title) : s.title),
    updated: s.updated,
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
  return [{ id: current.id, title: nameOf(current.title) }, ...rows].slice(0, RECENT_LIMIT);
}

/** Loads the list from the server: sessions.list with limit RECENT_LIMIT. */
export async function loadRecent(request: Connection['request']): Promise<SavedConversation[]> {
  const reply = await request('sessions.list', { limit: RECENT_LIMIT });
  return (reply.sessions as SavedConversation[]).map((s) => ({ id: s.id, title: s.title, updated: s.updated }));
}

/** The date groups Recent lists its conversations under, newest first. */
export const RECENT_GROUPS = ['Today', 'Last 7 days', 'Older'] as const;

export type RecentGroupLabel = (typeof RECENT_GROUPS)[number];

/**
 * Recent's conversations under their date groups, by when each was last saved, in local days: today, the seven days
 * before it, and older. Days are counted on the calendar, so a clock change does not move a boundary by an hour. One
 * not saved yet (just started) or saved ahead of this clock is today's. The rows keep their order, and a group with
 * none is left out.
 */
export function recentGroups(items: RecentItem[], now: number): { label: RecentGroupLabel; items: RecentItem[] }[] {
  const day = new Date(now);
  const today = new Date(day.getFullYear(), day.getMonth(), day.getDate()).getTime();
  const weekAgo = new Date(day.getFullYear(), day.getMonth(), day.getDate() - 7).getTime();
  const groupOf = ({ updated }: RecentItem): RecentGroupLabel => {
    if (updated === undefined || updated >= today) return 'Today';
    return updated >= weekAgo ? 'Last 7 days' : 'Older';
  };
  return RECENT_GROUPS.map((label) => ({ label, items: items.filter((i) => groupOf(i) === label) })).filter(
    (g) => g.items.length > 0,
  );
}
