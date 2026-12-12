import type { Connection } from './connection';

/** One row of the rail's list. */
export interface RecentItem {
  id: string;
  title: string;
}

/** How many conversations the rail lists. */
export const RECENT_LIMIT = 8;

const UNTITLED = 'Untitled conversation';

const nameOf = (title: string | null | undefined): string => title?.trim() || UNTITLED;

/**
 * The rail's list: the newest saved conversations, with the open one always present. A conversation that has not been
 * saved yet (just started) is not in sessions.list, so it is put first; its live title wins over the saved one.
 */
export function recentItems(
  saved: { id: string; title: string | null }[],
  current?: { id: string; title?: string | null },
): RecentItem[] {
  const rows = saved.map((s) => ({
    id: s.id,
    title: nameOf(current?.id === s.id ? (current.title ?? s.title) : s.title),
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
export async function loadRecent(request: Connection['request']): Promise<{ id: string; title: string | null }[]> {
  const reply = await request('sessions.list', { limit: RECENT_LIMIT });
  return (reply.sessions as { id: string; title: string | null }[]).map((s) => ({ id: s.id, title: s.title }));
}
