/**
 * The key for the inline transcript's Ink <Static>. Static only prints items past the count it has already
 * printed, so when the transcript is replaced by a shorter one (`/clear`, `/resume`, `/retry`, `/rewind` start
 * again from a fresh banner) nothing would show until it grew past the old length. A new first item means a new
 * transcript, so the key changes and Static remounts; `epoch` forces a redraw for other reasons (a resize).
 */
export function transcriptKey(epoch: number, items: readonly { id: number }[]): string {
  return `${epoch}:${items[0]?.id ?? 0}`;
}

/**
 * Which transcript rows to hand to Ink in fullscreen. Items are given oldest first, each either already rendered
 * to `rows` or not yet (`rows` undefined: it must be mounted as a component). Walking back from the newest, rows
 * are taken until `need` (view height + scroll) are mounted; older rendered items only add to the total height.
 * Unrendered items are mounted while still within reach of the view, and skipped once it is full (they are
 * rendered a moment later and counted then).
 */
export type Segment<T> = { kind: 'rows'; text: string } | { kind: 'item'; item: T };

export function selectRows<T>(
  items: { item: T; rows?: string[] }[],
  need: number,
): { parts: Segment<T>[]; mounted: number; total: number } {
  const parts: Segment<T>[] = [];
  let run: string[] = [];
  let mounted = 0;
  let total = 0;
  const flush = () => {
    if (run.length) parts.unshift({ kind: 'rows', text: run.join('\n') });
    run = [];
  };
  for (let k = items.length - 1; k >= 0; k--) {
    const { item, rows } = items[k];
    const full = mounted >= need;
    if (!rows) {
      if (full) continue;
      flush();
      parts.unshift({ kind: 'item', item });
      continue;
    }
    total += rows.length;
    if (full) continue;
    const take = Math.min(rows.length, need - mounted);
    run.unshift(...rows.slice(rows.length - take));
    mounted += take;
  }
  flush();
  return { parts, mounted, total };
}
