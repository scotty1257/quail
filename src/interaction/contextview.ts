/**
 * What fills a conversation's context, as plain data (src/telemetry/contextbreakdown.ts works it out), and the words
 * every front end puts on it: the terminal's /context panel, the Markdown report and the web page's popover. The page
 * bundles this module, so it imports nothing.
 */

/** Something named that takes up context: a tool's schema, a section of the system prompt, a tool result. */
export interface ContextPart {
  name: string;
  tokens: number;
}

/** What the context is divided into. An id is stable, so a front end picks a category's colour by it. */
export type ContextCategoryId = 'system' | 'tools' | 'messages' | 'added';

export interface ContextCategory extends ContextPart {
  id: ContextCategoryId;
  /** What it is made of, largest first; together they hold every token of the category. */
  parts: ContextPart[];
}

/** Where a conversation's context goes. The categories' tokens add up to `used`. */
export type ContextBreakdown = {
  used: number;
  /** True when `used` is the server's count of the last request, false when quail estimated it. */
  measured: boolean;
  /** The tokens quail lets a conversation use. */
  budget: number;
  /** Where quail starts summarizing older turns; absent when the setting names no usable point. */
  compactAt?: number;
  /** What is left before that point, or before the budget without one. */
  free: number;
  /** The budget past that point, kept for the summary and the reply. */
  buffer: number;
  images: number;
  categories: ContextCategory[];
  /** The biggest single messages and results, largest first. */
  largest: ContextPart[];
  /** `/compact` would find nothing to take out, and say NOTHING_TO_COMPACT. */
  nothingToCompact?: true;
  /** The model runs at a hosted provider (isHosted), where what a request carries is what it costs. */
  hosted?: true;
};

/** What `/compact` says when there is too little to summarize, for a front end that says so before it is asked. */
export const NOTHING_TO_COMPACT = 'Nothing to compact yet';

/** The space no category fills: what is free, and what is held back for summarizing. */
export type ContextSpaceId = 'free' | 'buffer';

/**
 * How each row is drawn where there is only text: block shades a monospace terminal draws, heavy to light for what
 * fills the context, so the grid reads without its colours.
 */
export const CONTEXT_GLYPHS: Record<ContextCategoryId | ContextSpaceId, string> = {
  system: '█',
  tools: '▓',
  messages: '▒',
  added: '░',
  free: '·',
  buffer: '×',
};

/** One row of the overview: a category with its parts, or a kind of empty space. */
export interface ContextRow extends ContextPart {
  id: ContextCategoryId | ContextSpaceId;
  parts: ContextPart[];
}

/** The overview's rows, in the order the grid fills: the categories, then the space left. Empty ones are left out. */
export function contextRows(b: ContextBreakdown): ContextRow[] {
  const rows: ContextRow[] = [
    ...b.categories,
    { id: 'free', name: 'Free space', tokens: b.free, parts: [] },
    { id: 'buffer', name: 'Compaction buffer', tokens: b.buffer, parts: [] },
  ];
  return rows.filter((r) => r.tokens > 0);
}

/** A token count in a few characters: 640, 6.2k, 21k. */
export function shortTokens(n: number): string {
  if (n < 1000) return String(n);
  // 9,950 and up would round to "10.0k", a digit more than 10k needs.
  return n < 9950 ? `${(n / 1000).toFixed(1)}k` : `${Math.round(n / 1000)}k`;
}

/** Tokens as a share of the budget: "17%", or "<1%" for a little, which "0%" would call nothing. */
export function shareOf(tokens: number, budget: number): string {
  const percent = Math.round((tokens / budget) * 100);
  return percent === 0 && tokens > 0 ? '<1%' : `${percent}%`;
}

/** How full the context is, in one line: "About 21k of 123k usable tokens (17%)". */
export function contextHeadline(b: ContextBreakdown): string {
  const line = `About ${shortTokens(b.used)} of ${shortTokens(b.budget)} usable tokens (${shareOf(b.used, b.budget)})`;
  return b.measured ? line : `${line} · estimated, no request yet`;
}

/**
 * What the numbers don't say: where quail starts summarizing, and how images are counted. `quail` is the name as the
 * front end writes it at the start of a sentence: the page's is capitalised.
 */
export function contextNotes(b: ContextBreakdown, quail: 'quail' | 'Quail' = 'quail'): string[] {
  const notes: string[] = [];
  if (b.compactAt !== undefined) notes.push(`${quail} summarizes older turns past ${shortTokens(b.compactAt)} tokens.`);
  if (b.images > 0) {
    const images = `${b.images} image${b.images === 1 ? '' : 's'}`;
    // The server counts images in the prompt, but quail can't tell how much of its count they are.
    notes.push(
      b.measured ? `The total includes ${images}, spread over the rows.` : `Plus ${images}, not counted here.`,
    );
  }
  return notes;
}

/**
 * Whole numbers in proportion to `weights` that add up to exactly `total`: each gets its share rounded down, and the
 * units left over go to the largest remainders. All zeros when nothing has any weight.
 */
export function apportion(weights: number[], total: number): number[] {
  const sum = weights.reduce((a, w) => a + Math.max(0, w), 0);
  if (sum <= 0) return weights.map(() => 0);
  const exact = weights.map((w) => (Math.max(0, w) / sum) * total);
  const out = exact.map(Math.floor);
  const byRemainder = exact.map((e, i) => [e - Math.floor(e), i] as const).sort((a, b) => b[0] - a[0]);
  let left = Math.round(total - out.reduce((a, n) => a + n, 0));
  for (const [, i] of byRemainder) {
    if (left-- <= 0) break;
    out[i]++;
  }
  return out;
}

/**
 * Cells for each entry by its share of the summed tokens, totalling `size`. An entry with any tokens gets at least
 * one cell, taken from the largest, so a 300-token tool list does not vanish from the grid.
 */
export function allotCells(tokens: number[], size: number): number[] {
  const cells = apportion(tokens, size);
  tokens.forEach((t, i) => {
    if (t <= 0 || cells[i] > 0) return;
    const largest = cells.indexOf(Math.max(...cells));
    if (cells[largest] > 1) {
      cells[largest]--;
      cells[i] = 1;
    }
  });
  return cells;
}

/** The usage grid: which overview row each cell belongs to, laid out line by line from the top left. */
export function contextGrid(rows: ContextRow[], shape: { columns: number; lines: number }): ContextRow['id'][][] {
  const counts = allotCells(
    rows.map((r) => r.tokens),
    shape.columns * shape.lines,
  );
  const cells = rows.flatMap((r, i) => Array<ContextRow['id']>(counts[i]).fill(r.id));
  return Array.from({ length: shape.lines }, (_, l) => cells.slice(l * shape.columns, (l + 1) * shape.columns));
}
