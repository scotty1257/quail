import { calcResult, calcTex } from '../../src/interaction/calctex';
import type {
  CalcCard,
  CalcLine,
  Cell,
  ClockCard,
  ListCard,
  ListItem,
  MatchesCard,
  MatchHit,
  PageCard,
  Problem,
  ProblemsCard,
  TableCard,
} from '../../src/interaction/card';
import { isPlainNumberColumn, minutesAhead } from '../../src/interaction/cardwords';
import { isSourceUrl } from '../../src/interaction/citations';
import { countOf } from '../../src/util/count';
import { inFolder } from './diffpane';
import type { TableWords } from './tablecopy';
import { type CardClock, dayAndTime, STALE_MS } from './weather';

/**
 * What the tool cards (views/CardView.tsx and the views beside it) write, worked out from a card alone so a test can
 * read one without rendering it: the sorted and formatted rows of a table, the lines under a page's title, the days of
 * a todo list, the JSON tree and the clocks. Every string of a card is untrusted and is only ever text here.
 */

const whole = new Intl.NumberFormat('en-US');

/** "14 rows", "1 row", "1,304 rows". */
const counted = (n: number, one: string, many = `${one}s`) => `${whole.format(n)} ${n === 1 ? one : many}`;

/** What a card says of the items it does not hold, or undefined when it holds them all. */
function leftOut(n: number | undefined, one: string, many = `${one}s`): string | undefined {
  if (!n) return undefined;
  return n === 1 ? `1 more ${one} was left out.` : `${whole.format(n)} more ${many} were left out.`;
}

// ── table ───────────────────────────────────────────────────────────────────

/** The rows a table shows until the reader asks for all of them. */
export const TABLE_FIRST = 10;
/** An opened table longer than this scrolls inside its card, so the answer after it is not pushed off the screen. */
const TABLE_LONG = 20;
/** The most decimals a column is padded to; past it each number keeps its own, since 0.30000000000000004 is not a scale. */
const PADDED_DECIMALS = 4;
/** The most decimals every browser quail runs in can format. */
const MOST_DECIMALS = 20;
/** Text up to this long keeps to one line; past LONG_TEXT a column is prose and wants room on a phone. */
const SHORT_TEXT = 24;
const LONG_TEXT = 36;

export interface TableSort {
  column: number;
  descending: boolean;
}

/** How a column is set: figures at the end of their cell, hashes in the code face, one-line text, or prose. */
export type ColumnLook = 'number' | 'code' | 'short' | 'long' | 'text';

export interface ColumnView {
  label: string;
  look: ColumnLook;
  sort?: 'ascending' | 'descending';
}

/** `rows` hold the text of each cell, null where there is no value. */
export interface TableView {
  /** What a screen reader calls the card. */
  name: string;
  title?: string;
  count?: string;
  columns: ColumnView[];
  rows: (string | null)[][];
  /** The button that shows every row, or the first ones again. */
  toggle?: string;
  /** The opened table scrolls inside the card. */
  scrolls: boolean;
  left?: string;
}

const isGap = (cell: Cell) => cell === null || cell === '';
const byText = new Intl.Collator('en', { numeric: true });

/** The value of a cell that is a number, or text that is only one ("-4", "1.25"); undefined for any other. */
function numberIn(cell: Cell): number | undefined {
  if (typeof cell === 'number') return cell;
  return typeof cell === 'string' && /^-?\d+(\.\d+)?$/.test(cell) ? Number(cell) : undefined;
}

/** Numbers by their value, before text, which is by its letters: one order for a column that mixes them. */
function compareCells(a: Cell, b: Cell): number {
  const [x, y] = [numberIn(a), numberIn(b)];
  if (x !== undefined && y !== undefined) return x - y;
  if (x !== undefined || y !== undefined) return x !== undefined ? -1 : 1;
  return byText.compare(String(a), String(b));
}

/** The rows in the order asked for. Equal rows keep the tool's order, and a gap is last whichever way it runs. */
function sortedRows(rows: Cell[][], sort: TableSort | undefined): Cell[][] {
  if (!sort) return rows;
  const { column, descending } = sort;
  return [...rows].sort((x, y) => {
    const [a, b] = [x[column], y[column]];
    if (isGap(a) || isGap(b)) return Number(isGap(a)) - Number(isGap(b));
    return descending ? compareCells(b, a) : compareCells(a, b);
  });
}

/**
 * The sort after a press of a column's name: its telling end first (the largest number, the first name), then the
 * other way, then the tool's own order again.
 */
export function nextSort(card: TableCard, sort: TableSort | undefined, column: number): TableSort | undefined {
  const first = card.columns[column].numeric === true;
  if (sort?.column !== column) return { column, descending: first };
  return sort.descending === first ? { column, descending: !first } : undefined;
}

/** How many decimals a number is written with, or undefined for one only an exponent writes (1e-7, 1e+21). */
function decimalsOf(n: number): number | undefined {
  const text = String(n);
  if (text.includes('e')) return undefined;
  const decimals = text.split('.')[1]?.length ?? 0;
  return decimals <= MOST_DECIMALS ? decimals : undefined;
}

/** Writes a column's numbers whole, to one count of decimals so their points line up, and grouped unless it names. */
function numberWriter(label: string, cells: Cell[]): (n: number) => string {
  const most = Math.max(0, ...cells.map((c) => (typeof c === 'number' ? (decimalsOf(c) ?? 0) : 0)));
  const format = new Intl.NumberFormat('en-US', {
    minimumFractionDigits: Math.min(most, PADDED_DECIMALS),
    maximumFractionDigits: most,
    useGrouping: !isPlainNumberColumn(label, cells),
  });
  return (n) => (decimalsOf(n) === undefined ? String(n) : format.format(n));
}

const isHash = (cell: Cell) => typeof cell === 'string' && /^[0-9a-f]{7,40}$/.test(cell);

function columnLook(numeric: boolean, cells: Cell[]): ColumnLook {
  if (numeric) return 'number';
  const given = cells.filter((c) => !isGap(c));
  if (given.length > 0 && given.every(isHash) && given.some((c) => /[a-f]/.test(String(c)))) return 'code';
  const longest = Math.max(0, ...given.map((c) => String(c).length));
  if (longest <= SHORT_TEXT) return 'short';
  return longest > LONG_TEXT ? 'long' : 'text';
}

/** Writes one column's cells: a gap is null, for the view to draw as one. */
function cellWriter({ label, numeric }: TableCard['columns'][number], cells: Cell[]): (cell: Cell) => string | null {
  // A stray number in a column of text is written as it is: only a column of numbers has a scale to share.
  const written = numeric ? numberWriter(label, cells) : String;
  return (cell) => {
    if (isGap(cell)) return null;
    if (typeof cell === 'boolean') return cell ? 'Yes' : 'No';
    return typeof cell === 'number' ? written(cell) : String(cell);
  };
}

/** A table as its card draws it: the first rows in the order asked for, or every one once `open`. */
export function tableView(card: TableCard, sort?: TableSort, open = false): TableView {
  const cellsOf = card.columns.map((_, i) => card.rows.map((row) => row[i]));
  const writers = card.columns.map((column, i) => cellWriter(column, cellsOf[i]));
  const total = card.rows.length;
  const shown = sortedRows(card.rows, sort).slice(0, open ? total : TABLE_FIRST);
  return {
    name: card.title ?? 'Table',
    title: card.title,
    count: card.more ? undefined : counted(total, 'row'),
    columns: card.columns.map(({ label, numeric }, i) => ({
      label,
      look: columnLook(numeric === true, cellsOf[i]),
      sort: sort?.column === i ? (sort.descending ? 'descending' : 'ascending') : undefined,
    })),
    rows: shown.map((row) => row.map((cell, i) => writers[i](cell))),
    toggle:
      total > TABLE_FIRST
        ? open
          ? `Show the first ${TABLE_FIRST} rows`
          : `Show all ${counted(total, 'row')}`
        : undefined,
    scrolls: open && total > TABLE_LONG,
    left: leftOut(card.more, 'row'),
  };
}

/**
 * A table card's words for Copy table: every row it holds, folded away or not, in the order on show, each cell as it is
 * drawn and a gap empty.
 */
export function tableWords(card: TableCard, sort: TableSort | undefined): TableWords {
  const { columns, rows } = tableView(card, sort, true);
  return { head: columns.map((column) => column.label), rows: rows.map((row) => row.map((cell) => cell ?? '')) };
}

// ── calculation ─────────────────────────────────────────────────────────────

/** A calculation as TeX, each number with its thousands separated: the expression, and what it came to. */
export interface CalcLineView {
  expression: string;
  result: string;
}

export interface CalcView {
  name: string;
  lines: CalcLineView[];
  left?: string;
}

/**
 * calcTex's TeX with the whole part of each long number grouped, as `{,}` so TeX adds no space. It is done to the TeX
 * and not to the expression, where a comma can part two arguments. Digits after a point are left alone, and so is an
 * expression calcTex could only quote.
 */
function groupedTex(tex: string): string {
  if (tex.startsWith('\\text{')) return tex;
  return tex.replace(/(?<![\d.])\d{4,}/g, (digits) => digits.replace(/\B(?=(?:\d{3})+$)/g, '{,}'));
}

/** TeX at the size of a line of its own, so a fraction's digits stay as large as the numbers beside it. */
const full = (tex: string) => `\\displaystyle ${tex}`;

const calcLineView = ({ expression, result }: CalcLine): CalcLineView => {
  const { sign, value } = calcResult(result);
  return {
    expression: full(groupedTex(calcTex(expression))),
    result: full(`${sign === '≈' ? '\\approx' : '='} ${groupedTex(calcTex(value))}`),
  };
};

export const calcView = (card: CalcCard): CalcView => ({
  name: card.lines.length > 1 ? `${card.lines.length} calculations` : 'Calculation',
  lines: card.lines.map(calcLineView),
  left: card.more ? `${whole.format(card.more)} more ${card.more === 1 ? 'calculation' : 'calculations'}` : undefined,
});

// ── pages ───────────────────────────────────────────────────────────────────

/** `url` is undefined for an address that is no http(s) link, which is then no link on the page either. */
export interface PageView {
  url?: string;
  title: string;
  description?: string;
  /** The site, how long it takes to read, its date, and whether quail read it all. */
  facts: string[];
}

/** A YYYY-MM-DD date in UTC, where the reader's own zone can never move it a day. */
const utcDay = (date: string) => Date.parse(`${date}T00:00:00Z`);

export function pageView(card: PageCard, locale?: string): PageView {
  const date =
    card.published &&
    new Intl.DateTimeFormat(locale, { dateStyle: 'medium', timeZone: 'UTC' }).format(utcDay(card.published));
  return {
    url: isSourceUrl(card.url) ? card.url : undefined,
    title: card.title,
    description: card.description,
    facts: [
      card.site,
      card.words > 0 ? `${whole.format(Math.max(1, card.minutes))} min read` : '',
      date ?? '',
      card.cut ? 'Quail read only the start' : '',
    ].filter(Boolean),
  };
}

// ── lists ───────────────────────────────────────────────────────────────────

const LISTS: Record<ListCard['of'], { title: string; one: string; many: string; none: string }> = {
  todos: { title: 'Todos', one: 'todo', many: 'todos', none: 'Nothing on your list.' },
  notes: { title: 'Notes', one: 'note', many: 'notes', none: 'No notes to show.' },
  memories: { title: 'Memories', one: 'memory', many: 'memories', none: 'No memories to show.' },
};

/** What a ticked todo that was deleted meanwhile says. */
export const TODO_GONE = 'This todo is no longer on your list.';

export interface ListItemView {
  id: number;
  text: string;
  done: boolean;
  /** The id an add or a done just touched, which is tinted; `note` says so in words. */
  changed: boolean;
  /** A todo's due day or that it is done; when a note or a memory was saved. */
  note?: string;
  /** The due day has passed. */
  late: boolean;
}

export interface ListView {
  title: string;
  count?: string;
  items: ListItemView[];
  /** What an empty list says. */
  none?: string;
  left?: string;
}

const DAY_MS = 24 * 60 * 60 * 1000;
/** A due day further off than this is written with its year: "Sat, Jan 9" would be the wrong January. */
const NEEDS_YEAR_DAYS = 300;

/** The calendar day a moment falls on in a time zone, as that day's midnight in UTC, so two days subtract whole. */
function dayOf(at: number, timeZone?: string): number {
  const parts = new Intl.DateTimeFormat('en-US', {
    year: 'numeric',
    month: 'numeric',
    day: 'numeric',
    calendar: 'gregory',
    timeZone,
  }).formatToParts(at);
  const part = (type: string) => Number(parts.find((p) => p.type === type)?.value);
  return Date.UTC(part('year'), part('month') - 1, part('day'));
}

/** A due day against the reader's today. One that is not a date is said as it was written. */
function dueNote(due: string, clock: CardClock): { note: string; late: boolean } {
  const day = /^\d{4}-\d{2}-\d{2}$/.test(due) ? utcDay(due) : Number.NaN;
  if (Number.isNaN(day)) return { note: due, late: false };
  const away = Math.round((day - dayOf(clock.now, clock.timeZone)) / DAY_MS);
  if (away === 0) return { note: 'Today', late: false };
  if (away === 1) return { note: 'Tomorrow', late: false };
  const written = new Intl.DateTimeFormat(clock.locale, {
    ...(away > 0 ? { weekday: 'short' } : {}),
    month: 'short',
    day: 'numeric',
    ...(Math.abs(away) > NEEDS_YEAR_DAYS ? { year: 'numeric' } : {}),
    timeZone: 'UTC',
  }).format(day);
  return away < 0 ? { note: `Overdue since ${written}`, late: true } : { note: written, late: false };
}

/** When a note or a memory was saved: its day, with the year once that is over. */
function savedNote(created: number, { now, locale, timeZone }: CardClock): string {
  const yearOf = (at: number) => new Date(dayOf(at, timeZone)).getUTCFullYear();
  return new Intl.DateTimeFormat(locale, {
    month: 'short',
    day: 'numeric',
    ...(yearOf(created) === yearOf(now) ? {} : { year: 'numeric' }),
    timeZone,
  }).format(created);
}

function itemNote(item: ListItem, changed: boolean, clock: CardClock): { note?: string; late: boolean } {
  if (item.done) return { note: changed ? 'Just done' : 'Done', late: false };
  const { note, late } = item.due
    ? dueNote(item.due, clock)
    : { note: item.created === undefined ? undefined : savedNote(item.created, clock), late: false };
  return changed ? { note: note ? `Just added · ${note}` : 'Just added', late } : { note, late };
}

/** A todo list, notes or memories, their days told by the reader's clock. */
export function listView(card: ListCard, clock: CardClock): ListView {
  const { title, one, many, none } = LISTS[card.of];
  const isTodos = card.of === 'todos';
  const items = card.items.map((item): ListItemView => {
    const changed = item.id === card.changed;
    // A todo's age is not what its row is about; a note is known by its day.
    const dated = isTodos ? { ...item, created: undefined } : item;
    return { id: item.id, text: item.text, done: item.done === true, changed, ...itemNote(dated, changed, clock) };
  });
  const open = items.filter((item) => !item.done).length;
  const count = isTodos ? `${whole.format(open)} open` : counted(items.length, one, many);
  return {
    title,
    count: card.more || items.length === 0 ? undefined : count,
    items,
    none: items.length === 0 && !card.more ? none : undefined,
    left: leftOut(card.more, one, many),
  };
}

// ── matches and problems ────────────────────────────────────────────────────

/** A stretch of a matched line; `hit` for the part that matched. */
export interface LinePart {
  text: string;
  hit: boolean;
}

export interface MatchFileView {
  path: string;
  count: string;
  lines: { line: number; parts: LinePart[] }[];
}

export interface MatchesView {
  name: string;
  files: MatchFileView[];
  /** What is not shown, a sentence each; none when every match is. */
  left: string[];
}

const graphemes = new Intl.Segmenter('en', { granularity: 'grapheme' });

/** Whether an offset falls between two characters as they are seen, and not inside one (a keycap, an accented e). */
function isBetweenCharacters(text: string, at: number): boolean {
  return at === text.length || graphemes.segment(text).containing(at)?.index === at;
}

/** A line cut where its matches start and end. A match that would split a visible character is not marked. */
function lineParts({ text, spans = [] }: MatchHit): LinePart[] {
  const parts: LinePart[] = [];
  let at = 0;
  for (const [start, end] of spans) {
    if (!isBetweenCharacters(text, start) || !isBetweenCharacters(text, end)) continue;
    if (start > at) parts.push({ text: text.slice(at, start), hit: false });
    parts.push({ text: text.slice(start, end), hit: true });
    at = end;
  }
  if (at < text.length) parts.push({ text: text.slice(at), hit: false });
  return parts;
}

/**
 * What a matches card does not show, in the terminal's words (unshownMatches in src/ui/cardlines.ts). A search that
 * stopped at a cap or skipped a file has only a floor for its total, so nothing is counted exactly.
 */
function unshownMatches({ partial, total, more }: MatchesCard): string[] {
  if (partial) {
    const least = more ? `, at least ${whole.format(more)} not shown` : '';
    return [`${whole.format(total)}+ matches${least}`, 'Quail stopped counting or could not read every file.'];
  }
  const left = leftOut(more, 'match', 'matches');
  return left ? [left] : [];
}

export const matchesView = (card: MatchesCard): MatchesView => ({
  name: card.query ? `Matches for ${card.query}` : 'Matches',
  files: card.files.map(({ path, hits }) => ({
    path,
    count: countOf(hits.length, 'match', 'matches', card.partial),
    lines: hits.map((hit) => ({ line: hit.line, parts: lineParts(hit) })),
  })),
  left: unshownMatches(card),
});

export interface ProblemView {
  severity: Problem['severity'];
  /** "Error" or "Warning", said before the message, so the icon's colour is not alone. */
  word: string;
  message: string;
  file: string;
  /** The file with its line and column, as a compiler writes it: `src/a.ts:12:5`. */
  where: string;
  code?: string;
}

export interface ProblemsView {
  /** "3 errors, 1 warning". */
  count: string;
  items: ProblemView[];
  left?: string;
}

/** A place in a file. A column with no line before it says nothing. */
const placeOf = ({ file, line, column }: Problem) =>
  [file, line, line === undefined ? undefined : column].filter((part) => part !== undefined).join(':');

export function problemsView(card: ProblemsCard): ProblemsView {
  const said = (severity: Problem['severity']) => {
    const n = card.items.filter((item) => item.severity === severity).length;
    return n > 0 ? [counted(n, severity)] : [];
  };
  return {
    count: [...said('error'), ...said('warning')].join(', '),
    items: card.items.map((item) => ({
      severity: item.severity,
      word: item.severity === 'error' ? 'Error' : 'Warning',
      message: item.message,
      file: item.file,
      where: placeOf(item),
      code: item.code,
    })),
    left: leftOut(card.more, 'problem'),
  };
}

/**
 * The changed file a card's path names, as the Changes pane is asked for it (showDiffFile), or undefined when this
 * turn did not change it: a path must not open another file of the same name. A search names a file from the
 * conversation's folder, so its path is the `same` or none. A compiler may run in a folder of the project and name a
 * file from there: `any` also takes the end of a changed path in the project, when the path given has a folder of its
 * own and only one changed file ends so.
 */
export function changedFile(
  path: string,
  changed: readonly string[],
  folder?: string,
  from: 'same' | 'any' = 'same',
): string | undefined {
  // gcc writes `./src/a.c` for a file it was given so.
  const plain = (file: string) => inFolder(file.replace(/^(?:\.\/)+/, ''), folder);
  const files = [...new Set(changed.map(plain))];
  const wanted = plain(path);
  if (files.includes(wanted)) return wanted;
  if (from === 'same' || wanted.startsWith('/') || !wanted.includes('/')) return undefined;
  const ends = files.filter((file) => !/^~?\//.test(file) && file.endsWith(`/${wanted}`));
  return ends.length === 1 ? ends[0] : undefined;
}

// ── JSON ────────────────────────────────────────────────────────────────────

/** How many of a list's items the tree draws at a time: the largest card can hold one list of 30,000. */
export const JSON_PAGE = 200;

/**
 * One value of the tree. A scalar's `text` is the value as JSON writes it; a list's or an object's is its brackets,
 * with what it holds counted in `size` unless it is empty.
 */
export interface JsonNode {
  key?: string;
  type: 'string' | 'number' | 'word' | 'list' | 'object';
  text: string;
  size?: string;
  children: JsonNode[];
}

/** Every token of valid JSON: strings whole, each mark, and the runs between (numbers, true, false, null). */
const JSON_TOKEN = /"[^"\\]*(?:\\.[^"\\]*)*"|[[\]{},:]|[^\s"[\]{},:]+/g;

function jsonNode(token: string): JsonNode {
  if (token === '[') return { type: 'list', text: '[]', children: [] };
  if (token === '{') return { type: 'object', text: '{}', children: [] };
  // Read and written again, so an escape a person can read (é) is the letter.
  if (token.startsWith('"')) return { type: 'string', text: JSON.stringify(JSON.parse(token)), children: [] };
  return { type: /^[-\d]/.test(token) ? 'number' : 'word', text: token, children: [] };
}

/** Marks a list or an object with what it turned out to hold. */
function closeNode(node: JsonNode): void {
  if (node.children.length === 0) return;
  const list = node.type === 'list';
  node.text = list ? '[ ]' : '{ }';
  node.size = counted(node.children.length, list ? 'item' : 'key');
}

/**
 * A JSON card's text (which the card's reader has checked is JSON) as a tree. It is read token by token rather than
 * with JSON.parse, which would round a number too long for a double and move keys like "2" ahead of the others, and
 * with a stack rather than by recursion, so its depth costs nothing.
 */
export function jsonTree(text: string): JsonNode {
  const root: JsonNode = { type: 'list', text: '', children: [] };
  const open = [root];
  const tokens = text.match(JSON_TOKEN) ?? [];
  let key: string | undefined;
  for (const [i, token] of tokens.entries()) {
    const parent = open[open.length - 1];
    if (token === ',' || token === ':') continue;
    if (token === ']' || token === '}') {
      closeNode(open.pop() ?? parent);
      continue;
    }
    if (tokens[i + 1] === ':') {
      key = JSON.parse(token);
      continue;
    }
    const node = jsonNode(token);
    if (parent !== root) node.key = key ?? String(parent.children.length);
    key = undefined;
    parent.children.push(node);
    if (token === '[' || token === '{') open.push(node);
  }
  return root.children[0];
}

// ── clock ───────────────────────────────────────────────────────────────────

export interface ClockZoneView {
  label: string;
  time: string;
  day: string;
  /** "Tomorrow" or "Yesterday", where the day is not the reader's. */
  tag?: string;
  /** How far the place is from the reader: "17 hours ahead of you". */
  apart?: string;
}

export interface ClockView {
  name: string;
  zones: ClockZoneView[];
  /** "Times from Thu, Dec 24, 8:42 PM" once the card is over an hour old. */
  age?: string;
}

/** "17 hours ahead of you", "5.5 hours behind you", "1 hour ahead of you". */
function apartFrom(minutes: number): string {
  if (minutes === 0) return 'Same time as you';
  const hours = Math.round((Math.abs(minutes) / 60) * 100) / 100;
  return `${hours} ${hours === 1 ? 'hour' : 'hours'} ${minutes > 0 ? 'ahead of' : 'behind'} you`;
}

/** A list of names in a sentence: "Portland and Tokyo", "Portland, Tokyo and Paris". */
const inWords = (names: string[]) =>
  names.length < 2 ? names.join('') : `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`;

/**
 * The moment quail looked, as each place's clock read it. The first of several places is the reader's own, so the
 * others say how far they are from it. The card stands still: past an hour it says when it is from, as an old forecast
 * does, and "Tomorrow", which would by then be wrong, goes.
 */
export function clockView(card: ClockCard, clock: CardClock): ClockView {
  const { locale } = clock;
  const old = clock.now - card.at > STALE_MS;
  const [home] = card.zones;
  return {
    name: `The time in ${inWords(card.zones.map((zone) => zone.label))}`,
    zones: card.zones.map(({ label, timeZone }, i) => {
      const write = (options: Intl.DateTimeFormatOptions) =>
        new Intl.DateTimeFormat(locale, { ...options, timeZone }).format(card.at);
      const days = Math.sign(dayOf(card.at, timeZone) - dayOf(card.at, home.timeZone));
      const apart = apartFrom(minutesAhead(card.at, timeZone, home.timeZone));
      return {
        label,
        time: write({ hour: 'numeric', minute: '2-digit' }),
        day: write({ weekday: 'long', month: 'short', day: 'numeric' }),
        tag: days === 0 || old ? undefined : days > 0 ? 'Tomorrow' : 'Yesterday',
        apart: card.zones.length < 2 ? undefined : i === 0 ? 'Your time' : apart,
      };
    }),
    age: old ? `Times from ${dayAndTime(card.at, locale, clock.timeZone)}` : undefined,
  };
}
