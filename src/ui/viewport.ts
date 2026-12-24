import wrapAnsi from 'wrap-ansi';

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
export type Segment<T> = { kind: 'rows'; text: string } | { kind: 'item'; item: T; live?: boolean };

/**
 * A transcript item for the fullscreen view: its rows once rendered to text, and until then an `estimate` of its
 * height (what it measured at the last width or fold state), so that after a resize or ctrl+o only the items near
 * the view are laid out again instead of the whole transcript.
 *
 * A `live` item animates (the banner's egg), so it is mounted as a component whenever it is in view, even once its
 * rows are known; the rows only give its height. Out of view it isn't mounted, which also stops its timers.
 */
export interface ViewItem<T> {
  item: T;
  rows?: string[];
  estimate?: number;
  live?: boolean;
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
    const { item, rows, estimate = 0, live } = items[k];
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
    if (live) {
      // Mounted whole even when only its bottom is needed: the view clips the rest.
      flush();
      parts.unshift({ kind: 'item', item, live });
      mounted += rows.length;
      reached += rows.length;
      continue;
    }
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
    .parts.filter((p): p is { kind: 'item'; item: T } => p.kind === 'item' && !p.live)
    .map((p) => p.item);
}

/**
 * Which of a live reply's `count` rows to hand to Ink: those within a window's height of what is in view. Ink measures
 * and styles every row it is given on every frame, so with a reply of 5,000 rows a key took a quarter of a second to
 * show. `scroll` counts from the bottom of the transcript, where the reply is, with a few rows of its own below it.
 */
export function rowsNear(count: number, view: { rows: number; scroll: number }): { from: number; to: number } {
  return {
    from: Math.max(0, count - view.scroll - view.rows),
    to: count - Math.min(count, Math.max(0, view.scroll - view.rows)),
  };
}

/** How a key moves the fullscreen view: to the top or bottom, or by a number of rows (up is positive). */
export type ScrollMove = { to: 'top' | 'bottom' } | { by: number };

/** The modifier and navigation keys `scrollMove` looks at, as Ink reports them. */
export interface ScrollKeys {
  pageUp?: boolean;
  pageDown?: boolean;
  upArrow?: boolean;
  downArrow?: boolean;
  home?: boolean;
  end?: boolean;
  shift?: boolean;
  meta?: boolean;
  ctrl?: boolean;
}

/**
 * The fullscreen scroll keys: shift+PgUp or ctrl+Home to the top, shift+PgDn or ctrl+End to the bottom, PgUp/PgDn a
 * page, and shift or option with ↑/↓ three rows (Mac keyboards have no PgUp/PgDn without fn). Undefined for any
 * other key, which then goes on to the input.
 */
export function scrollMove(key: ScrollKeys, page: number): ScrollMove | undefined {
  if ((key.pageUp && key.shift) || (key.home && key.ctrl)) return { to: 'top' };
  if ((key.pageDown && key.shift) || (key.end && key.ctrl)) return { to: 'bottom' };
  if (key.pageUp) return { by: page };
  if (key.pageDown) return { by: -page };
  if ((key.shift || key.meta) && key.upArrow) return { by: 3 };
  if ((key.shift || key.meta) && key.downArrow) return { by: -3 };
  return undefined;
}

/**
 * The first visible row of a scrolling list (the slash-command and `@path` suggestions) after the selection moves.
 * The window moves only as far as it must to show `selected`, so ↑/↓ inside it leave it still, and it never
 * leaves blank rows below the last item.
 */
export function listWindow(first: number, selected: number, count: number, rows: number): number {
  const last = Math.max(0, count - rows);
  const shown = selected < first ? selected : selected >= first + rows ? selected - rows + 1 : first;
  return Math.max(0, Math.min(shown, last));
}

/**
 * How a box whose list or preview scrolls is fitted into the `rows` the screen has for it. `around` counts the rows of
 * its other lines (title, choices, keys), which always show, and `blanks` its blank ones. The blank rows go before the
 * list gets fewer than `least` of the `want` rows it would fill; it keeps one row however short the screen is.
 */
export function listFit(o: { rows: number; around: number; blanks: number; want: number; least: number }): {
  rows: number;
  spaced: boolean;
} {
  const roomy = o.rows - o.around - o.blanks;
  const spaced = roomy >= Math.min(o.want, o.least);
  return { rows: Math.max(1, Math.min(o.want, spaced ? roomy : o.rows - o.around)), spaced };
}

/** The columns a panel's left bar and its padding on both sides take from its text. */
export const PANEL_EDGE = 3;

/** The rows `texts` take in all when each is wrapped at words to `width` columns, as Ink wraps them. */
export function textRows(texts: string[], width: number): number {
  const rows = (text: string) => wrapAnsi(text, Math.max(1, width), { hard: true, trim: false }).split('\n').length;
  return texts.reduce((n, text) => n + rows(text), 0);
}

/** The rows of text the prompt box shows of a long message: a third of the window, so the transcript keeps as much. */
export const promptLines = (rows: number) => Math.max(1, Math.floor(rows / 3));

/** A panel with this many rows has room to spare: below it, the plan makes way for the panel. */
const PANEL_ROOMY = 20;

/** What stands between the transcript, or an open panel, and the prompt box, and the rows it takes. */
export interface AbovePrompt {
  /** How many of the queued follow-ups have a line of their own: the newest, after a line that counts them all. */
  queued: number;
  /** How many of the plan's steps show. Fewer than it has stand under a line that says which one is current. */
  plan: number;
  rows: number;
}

/**
 * Fits the queued follow-ups and the turn's plan (`plan` steps) above the prompt box, with `room` rows for them and
 * whatever is over them, counted with one line of text in that box. The plan leaves it the rows to grow to the `prompt`
 * lines it may have, so a long plan and a long follow-up fit together. A panel that is `open` needs the rows more: the
 * queue folds to one line under it, and the plan shows only where the panel has plenty anyway. `busyLine` is the
 * spinner's line and the blank one after it.
 */
export function abovePrompt(o: {
  room: number;
  open: boolean;
  queued: number;
  plan: number;
  busyLine: boolean;
  prompt: number;
}): AbovePrompt {
  const most = o.open ? 1 : Math.max(1, Math.floor(o.room / 3));
  const queued = o.queued <= most ? o.queued : most - 1;
  const fixed = Math.min(o.queued, most) + (o.busyLine ? 2 : 0);
  // Less the blank line after the steps, and the line that counts them when some are left out.
  const room = o.room - fixed - 1 - (o.open ? PANEL_ROOMY : o.prompt - 1);
  const plan = o.plan <= room ? o.plan : o.open ? 0 : Math.max(0, room - 1);
  const counted = plan < o.plan ? 1 : 0;
  return { queued, plan, rows: fixed + (plan ? plan + counted + 1 : 0) };
}

/** Below this many rows the fullscreen header is left out: the transcript needs the room more. */
export const HEADER_MIN_ROWS = 12;
/** Below this many columns, or rows, the status bar keeps only its first row. */
export const STATUS_TWO_ROW_MIN_COLUMNS = 60;
export const STATUS_TWO_ROW_MIN_ROWS = 10;

/**
 * Below this many rows an open box (a question of quail's or the model's, a panel, a list) has the window to itself,
 * but for the header and one row of the status bar. The prompt box takes no keys then, and its rows and those of the
 * plan, the queue and the spinner are worth more to what is being read. What was typed in the prompt stays.
 */
export const PROMPT_BESIDE_BOX_MIN_ROWS = 20;

/** How the fullscreen frame is split: whether the header shows, how many rows the status bar has, and what is left. */
export interface ChromeLayout {
  header: boolean;
  statusRows: 1 | 2;
  transcript: number;
}

/**
 * The rows of a `rows`×`columns` terminal left for the transcript once the fixed parts are placed: the header (one
 * row, fullscreen only, dropped on a short terminal), the input (`inputRows`, its box included; none while another box
 * has the window to itself), and the status bar (a blank row above it, then one or two rows; the second is dropped when
 * narrow or short, or without the input).
 */
export function chromeLayout(
  rows: number,
  columns: number,
  o: { inputRows: number; fullscreen?: boolean },
): ChromeLayout {
  const header = o.fullscreen !== false && rows >= HEADER_MIN_ROWS;
  const isRoomy = columns >= STATUS_TWO_ROW_MIN_COLUMNS && rows >= STATUS_TWO_ROW_MIN_ROWS;
  const statusRows = isRoomy && o.inputRows ? 2 : 1;
  const transcript = Math.max(0, rows - (header ? 1 : 0) - o.inputRows - 1 - statusRows);
  return { header, statusRows, transcript };
}
