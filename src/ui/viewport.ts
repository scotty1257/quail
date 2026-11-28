/**
 * The key for the inline transcript's Ink <Static>. Static only prints items past the count it has already
 * printed, so when the transcript is replaced by a shorter one (`/clear`, `/resume`, `/retry`, `/rewind` start
 * again from a fresh banner) nothing would show until it grew past the old length. A new first item means a new
 * transcript, so the key changes and Static remounts; `epoch` forces a redraw for other reasons (a resize).
 */
export function transcriptKey(epoch: number, items: readonly { id: number }[]): string {
  return `${epoch}:${items[0]?.id ?? 0}`;
}

/** A run of already-rendered rows, or an item Ink has to lay out itself. */
export type Segment<T> = { kind: 'rows'; text: string } | { kind: 'item'; item: T };

/**
 * A transcript item for the fullscreen view: its rows once rendered to text, and until then an `estimate` of its
 * height (what it measured at the last width or fold state), so that after a resize or ctrl+o only the items near
 * the view are laid out again instead of the whole transcript.
 */
export interface ViewItem<T> {
  item: T;
  rows?: string[];
  estimate?: number;
}

/**
 * Which transcript rows to hand to Ink in fullscreen. Items are given oldest first, each either already rendered
 * to `rows` or not yet (`rows` undefined: it must be mounted as a component). Walking back from the newest, rows
 * are taken until `need` (view height + scroll) are mounted; older rendered items only add to the total height.
 * Unrendered items are mounted while still within reach of the view (counting their estimated height towards it),
 * and skipped once it is full (they are rendered when the view comes near them, and counted then).
 */
export function selectRows<T>(
  items: ViewItem<T>[],
  need: number,
): { parts: Segment<T>[]; mounted: number; total: number } {
  const parts: Segment<T>[] = [];
  let run: string[] = [];
  let mounted = 0;
  // Rows mounted plus the estimated height of mounted unrendered items: how much of `need` is covered.
  let reached = 0;
  let total = 0;
  const flush = () => {
    if (run.length) parts.unshift({ kind: 'rows', text: run.join('\n') });
    run = [];
  };
  for (let k = items.length - 1; k >= 0; k--) {
    const { item, rows, estimate = 0 } = items[k];
    const full = reached >= need;
    if (!rows) {
      if (full) continue;
      flush();
      parts.unshift({ kind: 'item', item });
      reached += estimate;
      continue;
    }
    total += rows.length;
    if (full) continue;
    const take = Math.min(rows.length, need - reached);
    run.unshift(...rows.slice(rows.length - take));
    mounted += take;
    reached += take;
  }
  flush();
  return { parts, mounted, total };
}

/**
 * The unrendered items within `reach` rows of the bottom, newest last: the ones worth rendering to text now. Reach
 * is the view plus a margin, so scrolling up a page finds its rows ready; items further up wait until the view
 * comes near them.
 */
export function itemsToRender<T>(items: ViewItem<T>[], reach: number): T[] {
  return selectRows(items, reach)
    .parts.filter((p): p is { kind: 'item'; item: T } => p.kind === 'item')
    .map((p) => p.item);
}
