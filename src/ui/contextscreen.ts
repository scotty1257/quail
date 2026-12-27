import {
  CONTEXT_GLYPHS,
  type ContextBreakdown,
  type ContextPart,
  type ContextRow,
  contextGrid,
  contextHeadline,
  contextNotes,
  contextRows,
  shareOf,
  shortTokens,
} from '../interaction/contextview';
import { displayWidth, truncateEnd } from './graphemes';
import { windowed } from './modelpicker';
import { wrappedKeys } from './questionbox';
import { textRows } from './viewport';

/** The /context panel's state and screens, free of Ink so tests can press keys and read lines. */

export interface ContextState {
  breakdown: ContextBreakdown;
  /** The overview row the cursor is on. */
  cursor: number;
  /** The row whose parts are open, and how many of its lines are scrolled past. */
  open?: { id: ContextRow['id']; scroll: number };
  /** The last key asked for a summary while quail worked: the panel says why there is none, until the next key. */
  refused?: true;
}

/** The keys the panel acts on, as Ink reports them. */
export interface ContextKey {
  up?: boolean;
  down?: boolean;
  left?: boolean;
  right?: boolean;
  enter?: boolean;
  escape?: boolean;
  /** The plain letter `s`. */
  summarize?: boolean;
}

/** A run of text in one colour: a row's own (its category's), or one of the theme's. */
export interface Span {
  text: string;
  tone: ContextRow['id'] | 'text' | 'muted';
}

export interface ContextLine {
  spans: Span[];
  /** Whether the cursor is on the line; undefined for a line that can't have it. */
  selected?: boolean;
}

export interface ContextScreen {
  title: string;
  headline: string;
  grid: Span[][];
  /** The grid stands left of the list rather than above it. */
  beside: boolean;
  lines: ContextLine[];
  notes: string[];
  /** Why the last key did nothing. It takes the notes' place. */
  message?: string;
  /** The panel's keys; undefined in a window so short that the message needs their place. */
  footer?: string;
  /** Whether there is room for a blank line round the body. */
  spaced: boolean;
}

export interface ContextScreenOptions {
  /** Columns the panel's text may take, the cursor's gutter included. */
  width: number;
  /** Lines the panel may take, its own padding excluded. */
  rows: number;
  /** False for a screen reader, which would read the grid out cell by cell. */
  grid?: boolean;
  /** Whether quail is working now, when /compact would be refused. */
  working?: boolean;
}

export const openContextState = (breakdown: ContextBreakdown): ContextState => ({ breakdown, cursor: 0 });

const GRID = { columns: 10, lines: 10 };
/** The grid above the list is wider and lower, so it costs fewer of the lines a narrow terminal has. */
const WIDE_GRID = { columns: 20, lines: 5 };
/** Fewer lines than this is no picture of anything. */
const GRID_LEAST_LINES = 4;
/** Cells are drawn with a space between, so they read square. */
const cellsWidth = (columns: number) => columns * 2 - 1;
/** The space between the grid and the list, which the panel draws. */
export const GRID_GAP = 3;
/** The narrowest list that still names its rows in full. */
const LIST_LEAST_WIDTH = 46;
/** The cursor's gutter, then the tokens and the share with a space before each. */
const GUTTER = 2;
const NUMBERS = 1 + 5 + 1 + 4;
const LIST_LEAST_ROWS = 3;

const WORKING = "quail is working. Summarize when it's done.";

/** The panel's state after a key; 'close' when Esc is pressed at the top, 'summarize' when `/compact` is to run. */
export function contextKey(
  was: ContextState,
  key: ContextKey,
  o: ContextScreenOptions,
): ContextState | 'close' | 'summarize' {
  const state = was.refused ? { ...was, refused: undefined } : was;
  const rows = contextRows(state.breakdown);
  const { open } = state;
  if (open) {
    if (key.escape || key.left) return { ...state, open: undefined };
    const step = key.up ? -1 : key.down ? 1 : 0;
    const last = detailLines(state.breakdown, open.id, o.width).length - detailRoom(state.breakdown, open.id, o);
    return { ...state, open: { ...open, scroll: clamp(open.scroll + step, last) } };
  }
  if (key.escape) return 'close';
  if (key.summarize) return o.working ? { ...state, refused: true } : 'summarize';
  if (key.up) return { ...state, cursor: clamp(state.cursor - 1, rows.length - 1) };
  if (key.down) return { ...state, cursor: clamp(state.cursor + 1, rows.length - 1) };
  const row = rows[state.cursor];
  if ((key.enter || key.right) && row?.parts.length) return { ...state, open: { id: row.id, scroll: 0 } };
  return state;
}

const clamp = (n: number, last: number) => Math.max(0, Math.min(n, last));

/** The panel as plain lines: the overview, or the parts of the row that is open. */
export function contextScreen(state: ContextState, o: ContextScreenOptions): ContextScreen {
  return state.open ? detailScreen(state.breakdown, state.open, o) : overviewScreen(state, o);
}

function overviewScreen({ breakdown, cursor, refused }: ContextState, o: ContextScreenOptions): ContextScreen {
  const rows = contextRows(breakdown);
  const headline = contextHeadline(breakdown);
  const keys = ['↑↓ select', ...(rows[cursor]?.parts.length ? ['enter details'] : []), 's summarize now', 'esc close'];
  const footer = wrappedKeys(keys, o.width).join('\n');
  // The title, the headline and the footer are always there; in a narrow window they wrap. The notes need rows to spare,
  // and a message that has none stands in for the footer.
  const left = (words: string[]) => o.rows - 1 - textRows([headline, ...words], o.width);
  const message = refused && o.working ? WORKING : undefined;
  const extra = message ? [message] : contextNotes(breakdown);
  const fits = left([...extra, footer]) >= LIST_LEAST_ROWS;
  const words = fits ? [...extra, footer] : [message ?? footer];
  const room = Math.max(LIST_LEAST_ROWS, left(words));
  const spaced = room >= rows.length + 2;
  const body = spaced ? room - 2 : room;
  const { shape, beside } = o.grid === false ? { beside: false } : gridShape(rows.length, o.width, body);
  const listWidth = beside && shape ? o.width - cellsWidth(shape.columns) - GRID_GAP : o.width;
  const listRoom = shape && !beside ? body - shape.lines - 1 : body;
  return {
    title: 'Context',
    headline,
    grid: shape ? gridSpans(rows, shape) : [],
    beside,
    lines: windowed(overviewLines(rows, cursor, breakdown.budget, listWidth), cursor, listRoom).map((w) => w.item),
    notes: fits && !message ? extra : [],
    message,
    footer: fits || !message ? footer : undefined,
    spaced,
  };
}

/** Where the grid goes: beside the list when both fit, above it when there are lines to spare, else nowhere. */
function gridShape(
  rows: number,
  width: number,
  body: number,
): { shape?: { columns: number; lines: number }; beside: boolean } {
  if (width >= cellsWidth(GRID.columns) + GRID_GAP + LIST_LEAST_WIDTH && body >= GRID_LEAST_LINES)
    return { shape: { ...GRID, lines: Math.min(GRID.lines, body) }, beside: true };
  const spare = Math.min(WIDE_GRID.lines, body - rows - 1);
  if (spare < GRID_LEAST_LINES || width < cellsWidth(GRID.columns)) return { beside: false };
  const columns = Math.min(WIDE_GRID.columns, Math.floor((width + 1) / 2));
  return { shape: { columns, lines: spare }, beside: false };
}

/** The grid's lines, neighbouring cells of one row joined so a line is a few runs of colour. */
function gridSpans(rows: ContextRow[], shape: { columns: number; lines: number }): Span[][] {
  return contextGrid(rows, shape).map((line) => {
    const spans: Span[] = [];
    line.forEach((id, i) => {
      const cell = `${CONTEXT_GLYPHS[id]}${i < line.length - 1 ? ' ' : ''}`;
      const last = spans.at(-1);
      if (last?.tone === id) last.text += cell;
      else spans.push({ text: cell, tone: id });
    });
    return spans;
  });
}

function overviewLines(rows: ContextRow[], cursor: number, budget: number, width: number): ContextLine[] {
  const cells = numbered(rows, budget, width - GUTTER - 2);
  return rows.map((r, i) => ({
    selected: i === cursor,
    spans: [{ text: `${CONTEXT_GLYPHS[r.id]} `, tone: r.id }, ...cells[i]],
  }));
}

/** Names in a column with their tokens and share after them, cut so no line is wider than `width`. */
function numbered(parts: ContextPart[], budget: number, width: number): Span[][] {
  const nameWidth = Math.max(1, Math.min(width - NUMBERS, Math.max(0, ...parts.map((p) => displayWidth(p.name)))));
  return parts.map((p) => {
    const name = truncateEnd(p.name, nameWidth);
    return [
      { text: name + ' '.repeat(Math.max(0, nameWidth - displayWidth(name))), tone: 'text' as const },
      {
        text: ` ${shortTokens(p.tokens).padStart(5)} ${shareOf(p.tokens, budget).padStart(4)}`,
        tone: 'muted' as const,
      },
    ];
  });
}

const DETAIL_KEYS = '← or esc back';
const DETAIL_SCROLL = `↑↓ scroll · ${DETAIL_KEYS}`;

function detailWords(b: ContextBreakdown, id: ContextRow['id']): { title: string; size: string } {
  const row = contextRows(b).find((r) => r.id === id);
  return {
    title: `Context: ${row?.name ?? ''}`,
    size: `${shortTokens(row?.tokens ?? 0)} tokens, ${shareOf(row?.tokens ?? 0, b.budget)} of the usable context`,
  };
}

/** Lines left for a list of parts: the title, the headline and the footer are always there, at their longest. */
function detailLeft(b: ContextBreakdown, id: ContextRow['id'], o: ContextScreenOptions): number {
  const { title, size } = detailWords(b, id);
  return o.rows - textRows([title, `${size} · 88–88 of 88`, DETAIL_SCROLL], o.width);
}

/** Whether a list of parts has room for blank lines round it: after them it still shows its least rows. */
const detailSpaced = (left: number) => left >= 2 + LIST_LEAST_ROWS;

/** Lines a list of parts may take. */
function detailRoom(b: ContextBreakdown, id: ContextRow['id'], o: ContextScreenOptions): number {
  const left = detailLeft(b, id, o);
  return Math.max(LIST_LEAST_ROWS, left - (detailSpaced(left) ? 2 : 0));
}

/** A row's parts; the messages add the biggest single ones, since "Tool results" alone doesn't say which to blame. */
function detailLines(b: ContextBreakdown, id: ContextRow['id'], width: number): ContextLine[] {
  const row = contextRows(b).find((r) => r.id === id);
  const parts = row?.parts ?? [];
  const largest = id === 'messages' ? b.largest : [];
  // Measured together, so the numbers of both lists stand in one column.
  const lines = numbered([...parts, ...largest], b.budget, width).map((spans): ContextLine => ({ spans }));
  if (!largest.length) return lines;
  const heading: ContextLine = { spans: [{ text: 'Largest items', tone: 'muted' }] };
  return [...lines.slice(0, parts.length), { spans: [] }, heading, ...lines.slice(parts.length)];
}

function detailScreen(
  b: ContextBreakdown,
  open: NonNullable<ContextState['open']>,
  o: ContextScreenOptions,
): ContextScreen {
  const { title, size } = detailWords(b, open.id);
  const all = detailLines(b, open.id, o.width);
  const visible = detailRoom(b, open.id, o);
  const scroll = clamp(open.scroll, all.length - visible);
  const lines = all.slice(scroll, scroll + visible);
  const scrolls = all.length > visible;
  return {
    title,
    headline: scrolls ? `${size} · ${scroll + 1}–${scroll + lines.length} of ${all.length}` : size,
    grid: [],
    beside: false,
    lines,
    notes: [],
    footer: scrolls ? DETAIL_SCROLL : DETAIL_KEYS,
    spaced: detailSpaced(detailLeft(b, open.id, o)),
  };
}
