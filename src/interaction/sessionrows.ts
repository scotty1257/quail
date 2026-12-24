/** How many of the newest conversations a short list keeps room for, however many are pinned. */
const KEPT_RECENT = 3;

/** The first `count` rows, with the one whose id is `keep` in the last place when it would fall outside them. */
function firstRows<Row extends { id: string }>(rows: Row[], count: number, keep: string | undefined): Row[] {
  const at = rows.findIndex((r) => r.id === keep);
  return at < count ? rows.slice(0, count) : [...rows.slice(0, Math.max(0, count - 1)), rows[at]];
}

/**
 * A list of saved conversations cut to `limit`: the pinned ones first, then the newest of the rest. Many pinned ones
 * leave room for KEPT_RECENT of the rest, and the conversation that is `open` is never the one cut. The engine cuts
 * what it sends this way (sessions.list), and the page cuts Recent from what it was sent.
 */
export function cutSessionRows<Row extends { id: string }>(
  pinned: Row[],
  rest: Row[],
  limit: number,
  open?: string,
): Row[] {
  const room = Math.max(limit - pinned.length, Math.min(KEPT_RECENT, limit - 1));
  const recent = firstRows(rest, room, open);
  return [...firstRows(pinned, limit - recent.length, open), ...recent];
}
