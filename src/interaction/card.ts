/**
 * The card a tool result can carry beside its text: a table, a calculation, a page, a list, search matches, compiler
 * problems, a JSON tree, a clock or a graph. Like a map (src/interaction/map.ts) it is for the people reading the
 * transcript, never for the model: the text is all the model sees, so the request and the cached prefix are the same
 * bytes with or without it (src/agent/request.ts).
 *
 * Every string in a card is untrusted (MCP servers, web pages, command output). Builders make it plain and trim to
 * the caps, recording what they left out in `more` where the card has one; the reader repairs nothing and refuses
 * anything over a cap. Front-end-neutral and dependency-light, because the page imports it: no Node built-ins, no zod.
 * The hub frame's zod schema (src/engine/protocol/events.ts) restates these rules and test/card-display.test.ts holds
 * the two to the same cases.
 *
 * Only a table cell and a matched line may be empty. Every other string (a title, a column label, a path, an item, a
 * message) is refused empty, and a builder leaves an empty optional one out. NaN and the infinities are never valid.
 */

import { wellFormed } from '../util/text';
import { isSourceUrl } from './citations';
import {
  compileFormula,
  GRAPH_MAX_CURVES,
  GRAPH_MAX_FORMULA,
  GRAPH_MAX_X,
  GRAPH_MAX_Y,
  isSpan,
  type Span,
} from './graphmath';
import { isPlainLine, plainLabel } from './plainline';
import { isWeatherDate } from './weather';

/** The most rows a table carries: more than anyone reads in a conversation. */
export const CARD_MAX_ROWS = 200;
/** The most columns a table carries: past this a grid no longer fits a screen, so JSON stays a tree. */
export const CARD_MAX_COLUMNS = 12;
/** The longest string cell, in UTF-16 units, as every length here is measured. */
export const CARD_MAX_CELL = 200;
/** All string cells of one table together: a full grid of the longest cells would not fit a frame. */
export const CARD_MAX_TABLE_TEXT = 100_000;
/** The most todos, notes or memories one list shows. */
export const CARD_MAX_ITEMS = 50;
/** The most files one search result shows. */
export const CARD_MAX_FILES = 30;
/** The most matched lines one search result shows, over all its files. */
export const CARD_MAX_HITS = 200;
/** The most compiler problems one card lists: the first ones are what gets fixed. */
export const CARD_MAX_PROBLEMS = 50;
/** The longest JSON a card carries, so the tree stays quick to draw and well inside a frame. */
export const CARD_MAX_JSON = 65_536;
/** How deep a card's JSON may nest: a tree is drawn by recursion, and a deeper one would overflow the drawer. */
export const CARD_MAX_JSON_DEPTH = 100;
/** The most calculations one card holds. */
export const CARD_MAX_CALC_LINES = 8;
/** The most places one clock card shows. */
export const CARD_MAX_ZONES = 3;
/** A table's title and a clock zone's label. */
export const CARD_MAX_TITLE = 80;
export const CARD_MAX_COLUMN_LABEL = 40;
/** An expression, a result, a search query, a site name and a page title. */
export const CARD_MAX_LINE = 200;
/** A page's description, a matched line and a compiler message. */
export const CARD_MAX_DESCRIPTION = 300;
/** The longest todo, note or memory. */
export const CARD_MAX_ITEM_TEXT = 500;
/** The longest file path. */
export const CARD_MAX_PATH = 1024;
/** A compiler's error code, a due date and a time zone's name. */
export const CARD_MAX_CODE = 80;

export type Cell = string | number | boolean | null;

/** `rows` are each as long as `columns`; `more` counts the rows left out. */
export interface TableCard {
  kind: 'table';
  title?: string;
  columns: { label: string; numeric?: true }[];
  rows: Cell[][];
  more?: number;
}

/** One calculation as the calculator wrote it: the expression and what it came to. */
export interface CalcLine {
  expression: string;
  result: string;
}

/** `more` counts the lines left out. */
export interface CalcCard {
  kind: 'calc';
  lines: CalcLine[];
  more?: number;
}

/** `published` is YYYY-MM-DD; `cut` says quail read only the start of the page. */
export interface PageCard {
  kind: 'page';
  url: string;
  site: string;
  title: string;
  description?: string;
  words: number;
  minutes: number;
  published?: string;
  cut?: true;
}

/** A todo, note or memory on a list card. `created` is ms since 1970. */
export interface ListItem {
  id: number;
  text: string;
  due?: string;
  done?: true;
  created?: number;
}

/** `changed` is the id an add or done just touched. */
export interface ListCard {
  kind: 'list';
  of: 'todos' | 'notes' | 'memories';
  items: ListItem[];
  changed?: number;
  more?: number;
}

/** `spans` are the matched stretches of `text` as UTF-16 offsets, in order and apart. */
export interface MatchHit {
  line: number;
  text: string;
  spans?: [number, number][];
}

export interface MatchFile {
  path: string;
  hits: MatchHit[];
}

/**
 * `total` is every match found, `more` those this card leaves out: `total` less the hits shown. `partial` says the
 * search stopped counting at a cap, or could not read or would not search a file, so `total` is a floor and there may
 * be matches beyond it.
 */
export interface MatchesCard {
  kind: 'matches';
  query?: string;
  files: MatchFile[];
  total: number;
  more?: number;
  partial?: true;
}

/** One compiler error or warning, `line` and `column` counted from 1. */
export interface Problem {
  file: string;
  line?: number;
  column?: number;
  severity: 'error' | 'warning';
  message: string;
  code?: string;
}

export interface ProblemsCard {
  kind: 'problems';
  items: Problem[];
  more?: number;
}

/** `text` is valid JSON whose strings and keys are all plain lines. */
export interface JsonCard {
  kind: 'json';
  text: string;
}

export interface ClockZone {
  label: string;
  timeZone: string;
}

/** The moment `at` (ms since 1970) as each zone's clock reads it. */
export interface ClockCard {
  kind: 'clock';
  at: number;
  zones: ClockZone[];
}

/**
 * Formulas in x on shared axes, over the ranges the graph opens with. Whoever draws it works the points out from the
 * formulas (src/interaction/graphmath.ts).
 */
export interface GraphCard {
  kind: 'graph';
  formulas: string[];
  x: Span;
  y: Span;
}

export type CardDisplay =
  | TableCard
  | CalcCard
  | PageCard
  | ListCard
  | MatchesCard
  | ProblemsCard
  | JsonCard
  | ClockCard
  | GraphCard;

/** Several pages of one turn drawn as one card. A view only: it never travels, and the reader refuses it. */
export interface PagesCard {
  kind: 'pages';
  pages: PageCard[];
}

/** One card of a turn as it is drawn, under the id of the first result it came from. */
export interface MergedCard {
  id: string;
  card: CardDisplay | PagesCard;
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const onlyKeys = (v: Record<string, unknown>, allowed: readonly string[]) =>
  Object.keys(v).every((k) => allowed.includes(k));
/**
 * Whether a string can sit on a card: one plain line of at most `max` with no lone half of a surrogate pair, which
 * JSON writes as six bytes, so that enough of them fit no frame. Stricter than isPlainLine, which maps and sources
 * already saved are read by.
 */
export const isCardLine = (v: unknown, max: number): v is string => isPlainLine(v, max) && wellFormed(v) === v;
const isText = (v: unknown, max: number): v is string => isCardLine(v, max) && v !== '';
const isCount = (v: unknown): v is number => Number.isSafeInteger(v) && (v as number) >= 0;
const isPositive = (v: unknown): v is number => isCount(v) && v > 0;
/** Whether an optional field is absent or passes. */
const maybe = (v: unknown, is: (v: unknown) => boolean) => v === undefined || is(v);
const isFlag = (v: unknown) => v === true;

/** The object's fields that are set, so a card never carries a key with nothing in it. */
function defined<T extends object>(value: T): T {
  return Object.fromEntries(Object.entries(value).filter(([, v]) => v !== undefined)) as T;
}

/** Every item read, or undefined when the count is out of bounds or any one item cannot be read. */
function readList<T>(v: unknown, min: number, max: number, read: (item: unknown) => T | undefined): T[] | undefined {
  if (!Array.isArray(v) || v.length < min || v.length > max) return undefined;
  const out: T[] = [];
  for (const item of v) {
    const one = read(item);
    if (one === undefined) return undefined;
    out.push(one);
  }
  return out;
}

function readCell(v: unknown): Cell | undefined {
  if (v === null || typeof v === 'boolean') return v;
  if (typeof v === 'number') return Number.isFinite(v) ? v : undefined;
  return isCardLine(v, CARD_MAX_CELL) ? v : undefined;
}

function readColumn(v: unknown): TableCard['columns'][number] | undefined {
  if (!isRecord(v) || !onlyKeys(v, ['label', 'numeric'])) return undefined;
  if (!isText(v.label, CARD_MAX_COLUMN_LABEL) || !maybe(v.numeric, isFlag)) return undefined;
  return v.numeric ? { label: v.label, numeric: true } : { label: v.label };
}

const textLength = (row: Cell[]) => row.reduce<number>((n, c) => n + (typeof c === 'string' ? c.length : 0), 0);

function readTable(v: Record<string, unknown>): TableCard | undefined {
  if (!onlyKeys(v, ['kind', 'title', 'columns', 'rows', 'more'])) return undefined;
  if (!maybe(v.title, (t) => isText(t, CARD_MAX_TITLE)) || !maybe(v.more, isPositive)) return undefined;
  const columns = readList(v.columns, 1, CARD_MAX_COLUMNS, readColumn);
  if (!columns) return undefined;
  const rows = readList(v.rows, 0, CARD_MAX_ROWS, (row) => readList(row, columns.length, columns.length, readCell));
  if (!rows || rows.reduce((n, row) => n + textLength(row), 0) > CARD_MAX_TABLE_TEXT) return undefined;
  return defined<TableCard>({
    kind: 'table',
    title: v.title as string | undefined,
    columns,
    rows,
    more: v.more as number,
  });
}

function readCalcLine(v: unknown): CalcLine | undefined {
  if (!isRecord(v) || !onlyKeys(v, ['expression', 'result'])) return undefined;
  const { expression, result } = v;
  return isText(expression, CARD_MAX_LINE) && isText(result, CARD_MAX_LINE) ? { expression, result } : undefined;
}

function readCalc(v: Record<string, unknown>): CalcCard | undefined {
  if (!onlyKeys(v, ['kind', 'lines', 'more']) || !maybe(v.more, isPositive)) return undefined;
  const lines = readList(v.lines, 1, CARD_MAX_CALC_LINES, readCalcLine);
  return lines && defined<CalcCard>({ kind: 'calc', lines, more: v.more as number });
}

const PAGE_KEYS = ['kind', 'url', 'site', 'title', 'description', 'words', 'minutes', 'published', 'cut'];

function readPage(v: Record<string, unknown>): PageCard | undefined {
  const { url, site, title, description, words, minutes, published, cut } = v;
  if (!onlyKeys(v, PAGE_KEYS) || !isSourceUrl(url)) return undefined;
  if (!isText(site, CARD_MAX_LINE) || !isText(title, CARD_MAX_LINE)) return undefined;
  if (!maybe(description, (d) => isText(d, CARD_MAX_DESCRIPTION)) || !isCount(words) || !isCount(minutes))
    return undefined;
  if (!maybe(published, isWeatherDate) || !maybe(cut, isFlag)) return undefined;
  return defined({ ...(v as unknown as PageCard) });
}

function readItem(v: unknown): ListItem | undefined {
  if (!isRecord(v) || !onlyKeys(v, ['id', 'text', 'due', 'done', 'created'])) return undefined;
  if (!isCount(v.id) || !isText(v.text, CARD_MAX_ITEM_TEXT)) return undefined;
  if (!maybe(v.due, (d) => isText(d, CARD_MAX_CODE)) || !maybe(v.done, isFlag) || !maybe(v.created, isCount))
    return undefined;
  return defined({ ...(v as unknown as ListItem) });
}

const LISTS: readonly unknown[] = ['todos', 'notes', 'memories'];

function readListCard(v: Record<string, unknown>): ListCard | undefined {
  if (!onlyKeys(v, ['kind', 'of', 'items', 'changed', 'more']) || !LISTS.includes(v.of)) return undefined;
  const items = readList(v.items, 0, CARD_MAX_ITEMS, readItem);
  if (!items || !maybe(v.changed, isCount) || !maybe(v.more, isPositive)) return undefined;
  return defined({ ...(v as unknown as ListCard), items });
}

/** A matched stretch of a line `length` long that starts no earlier than `from`. */
function readSpan(v: unknown, from: number, length: number): [number, number] | undefined {
  if (!Array.isArray(v) || v.length !== 2) return undefined;
  const [start, end] = v;
  return isCount(start) && isCount(end) && start >= from && end > start && end <= length ? [start, end] : undefined;
}

function readSpans(v: unknown, length: number): [number, number][] | undefined {
  let from = 0;
  return readList(v, 0, length, (item) => {
    const span = readSpan(item, from, length);
    if (span) from = span[1];
    return span;
  });
}

function readHit(v: unknown): MatchHit | undefined {
  if (!isRecord(v) || !onlyKeys(v, ['line', 'text', 'spans'])) return undefined;
  const { line, text } = v;
  if (!isPositive(line) || !isCardLine(text, CARD_MAX_DESCRIPTION)) return undefined;
  if (v.spans === undefined) return { line, text };
  const spans = readSpans(v.spans, text.length);
  return spans && { line, text, spans };
}

function readFile(v: unknown): MatchFile | undefined {
  if (!isRecord(v) || !onlyKeys(v, ['path', 'hits']) || !isText(v.path, CARD_MAX_PATH)) return undefined;
  const hits = readList(v.hits, 1, CARD_MAX_HITS, readHit);
  return hits && { path: v.path, hits };
}

const hitCount = (files: MatchFile[]) => files.reduce((n, f) => n + f.hits.length, 0);

function readMatches(v: Record<string, unknown>): MatchesCard | undefined {
  if (!onlyKeys(v, ['kind', 'query', 'files', 'total', 'more', 'partial'])) return undefined;
  if (!maybe(v.query, (q) => isText(q, CARD_MAX_LINE)) || !maybe(v.more, isPositive) || !maybe(v.partial, isFlag))
    return undefined;
  const files = readList(v.files, 1, CARD_MAX_FILES, readFile);
  if (!files || hitCount(files) > CARD_MAX_HITS) return undefined;
  if (!isCount(v.total) || v.total - hitCount(files) !== ((v.more as number | undefined) ?? 0)) return undefined;
  return defined({ ...(v as unknown as MatchesCard), files });
}

function readProblem(v: unknown): Problem | undefined {
  if (!isRecord(v) || !onlyKeys(v, ['file', 'line', 'column', 'severity', 'message', 'code'])) return undefined;
  if (!isText(v.file, CARD_MAX_PATH) || !isText(v.message, CARD_MAX_DESCRIPTION)) return undefined;
  if (v.severity !== 'error' && v.severity !== 'warning') return undefined;
  if (!maybe(v.line, isPositive) || !maybe(v.column, isPositive) || !maybe(v.code, (c) => isText(c, CARD_MAX_CODE)))
    return undefined;
  return defined({ ...(v as unknown as Problem) });
}

function readProblems(v: Record<string, unknown>): ProblemsCard | undefined {
  if (!onlyKeys(v, ['kind', 'items', 'more']) || !maybe(v.more, isPositive)) return undefined;
  const items = readList(v.items, 1, CARD_MAX_PROBLEMS, readProblem);
  return items && defined<ProblemsCard>({ kind: 'problems', items, more: v.more as number });
}

/** A string token of valid JSON, quotes and escapes included. Nothing else in JSON can hold a quote. */
const JSON_STRING = /"[^"\\]*(?:\\.[^"\\]*)*"/g;

function isJson(text: string): boolean {
  try {
    JSON.parse(text);
    return true;
  } catch {
    return false;
  }
}

/** Whether every string and key decodes to a plain line, so the tree drawn from it holds nothing that could mislead. */
const hasPlainStrings = (json: string) =>
  (json.match(JSON_STRING) ?? []).every((token) => isCardLine(JSON.parse(token), Number.POSITIVE_INFINITY));

/** How deep the arrays and objects of valid JSON nest, counted in one pass rather than by walking the value. */
function jsonDepth(json: string): number {
  let depth = 0;
  let deepest = 0;
  for (const char of json.replace(JSON_STRING, '')) {
    if (char === '[' || char === '{') deepest = Math.max(deepest, ++depth);
    else if (char === ']' || char === '}') depth--;
  }
  return deepest;
}

function readJson(v: Record<string, unknown>): JsonCard | undefined {
  const { text } = v;
  if (!onlyKeys(v, ['kind', 'text']) || typeof text !== 'string' || text.length > CARD_MAX_JSON) return undefined;
  if (!isJson(text) || jsonDepth(text) > CARD_MAX_JSON_DEPTH) return undefined;
  return hasPlainStrings(text) ? { kind: 'json', text } : undefined;
}

/** Whether this is a time zone the clock can be read in. */
export function isTimeZone(v: unknown): v is string {
  if (!isText(v, CARD_MAX_CODE)) return false;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: v });
    return true;
  } catch {
    return false;
  }
}

/** Whether a number is a moment a Date can hold. */
const isMoment = (v: unknown): v is number => isCount(v) && !Number.isNaN(new Date(v).getTime());

function readZone(v: unknown): ClockZone | undefined {
  if (!isRecord(v) || !onlyKeys(v, ['label', 'timeZone'])) return undefined;
  const { label, timeZone } = v;
  return isText(label, CARD_MAX_TITLE) && isTimeZone(timeZone) ? { label, timeZone } : undefined;
}

function readClock(v: Record<string, unknown>): ClockCard | undefined {
  if (!onlyKeys(v, ['kind', 'at', 'zones']) || !isMoment(v.at)) return undefined;
  const zones = readList(v.zones, 1, CARD_MAX_ZONES, readZone);
  return zones && { kind: 'clock', at: v.at, zones };
}

/** Whether this is a formula a graph can draw: its text reaches the page, so it is held to the grammar as well. */
export function isGraphFormula(v: unknown): v is string {
  if (!isText(v, GRAPH_MAX_FORMULA)) return false;
  try {
    compileFormula(v);
    return true;
  } catch {
    return false;
  }
}

const readRange = (v: unknown, most: number): Span | undefined => (isSpan(v, most) ? [v[0], v[1]] : undefined);

function readGraph(v: Record<string, unknown>): GraphCard | undefined {
  if (!onlyKeys(v, ['kind', 'formulas', 'x', 'y'])) return undefined;
  const formulas = readList(v.formulas, 1, GRAPH_MAX_CURVES, (f) => (isGraphFormula(f) ? f : undefined));
  const [x, y] = [readRange(v.x, GRAPH_MAX_X), readRange(v.y, GRAPH_MAX_Y)];
  return formulas && x && y && { kind: 'graph', formulas, x, y };
}

const READERS: Record<CardDisplay['kind'], (v: Record<string, unknown>) => CardDisplay | undefined> = {
  table: readTable,
  calc: readCalc,
  page: readPage,
  list: readListCard,
  matches: readMatches,
  problems: readProblems,
  json: readJson,
  clock: readClock,
  graph: readGraph,
};

/**
 * The card a frame, a saved message or a tool result carries, as a fresh copy, or undefined when any part of it is
 * not exactly a CardDisplay. It fails closed, as readMapDisplay does: an unknown key, a list over its cap or a string
 * with a control character means no card at all, never a repaired one, because the clients draw what this returns.
 */
export function readCardDisplay(value: unknown): CardDisplay | undefined {
  if (!isRecord(value) || typeof value.kind !== 'string' || !Object.hasOwn(READERS, value.kind)) return undefined;
  return READERS[value.kind as CardDisplay['kind']](value);
}

/** Runs a built card through the reader, the one definition of a valid card. */
const checked = <T extends CardDisplay>(card: T) => readCardDisplay(card) as T | undefined;

/** An optional string made plain, or undefined when nothing of it is left. */
const optionalLabel = (text: string | null | undefined, max: number) => plainLabel(text ?? '', max) || undefined;

/** How many were left out altogether, or undefined for none, which a card does not say. */
const leftOut = (dropped: number, already = 0) => dropped + already || undefined;

/**
 * The first `max` inputs that make a readable item, so one bad item costs itself and not the card. The caller counts
 * every input not kept in `more`.
 */
function firstReadable<I, T>(inputs: I[], max: number, make: (input: I) => T | undefined): T[] {
  const kept: T[] = [];
  for (const input of inputs) {
    if (kept.length === max) break;
    const item = make(input);
    if (item !== undefined) kept.push(item);
  }
  return kept;
}

/** A value's JSON, or undefined when it has none (a cycle, a bigint, a function, nesting too deep). */
function jsonOf(value: unknown): string | undefined {
  try {
    return JSON.stringify(value);
  } catch {
    return undefined;
  }
}

/**
 * A value as a table cell: a string made plain and cut, a nested value as its JSON cut the same way, a missing one as
 * null. NaN, an infinity or a value with no JSON has no honest cell, so undefined.
 */
function toCell(value: unknown): Cell | undefined {
  if (value === undefined || value === null) return null;
  if (typeof value === 'string') return plainLabel(value, CARD_MAX_CELL);
  if (typeof value === 'number') return Number.isFinite(value) ? value : undefined;
  if (typeof value === 'boolean') return value;
  const json = typeof value === 'object' ? jsonOf(value) : undefined;
  return json === undefined ? undefined : plainLabel(json, CARD_MAX_CELL);
}

/** One row of `width` cells cut to the column cap, or undefined when it is not one or a cell cannot be shown. */
function toRow(row: unknown, width: number): Cell[] | undefined {
  if (!Array.isArray(row) || row.length !== width) return undefined;
  const cells = Array.from(row.slice(0, CARD_MAX_COLUMNS), toCell);
  return cells.every((c) => c !== undefined) ? (cells as Cell[]) : undefined;
}

/** The first rows that fit both the row cap and the text cap, or undefined when one of them cannot be shown. */
function fittingRows(rows: unknown[][], width: number): Cell[][] | undefined {
  const kept: Cell[][] = [];
  let length = 0;
  for (const given of rows.slice(0, CARD_MAX_ROWS)) {
    const row = toRow(given, width);
    if (!row) return undefined;
    length += textLength(row);
    if (length > CARD_MAX_TABLE_TEXT) break;
    kept.push(row);
  }
  return kept;
}

/** A column is numeric when it holds a number and nothing but numbers and gaps. */
const isNumeric = (cells: Cell[]) =>
  cells.some((c) => c !== null) && cells.every((c) => c === null || typeof c === 'number');

/** Columns past the cap are cut without a count: `more` is about rows. */
export function buildTableCard(input: { title?: string; columns: string[]; rows: unknown[][] }): TableCard | undefined {
  const rows = fittingRows(input.rows, input.columns.length);
  if (!rows) return undefined;
  const columns = input.columns.slice(0, CARD_MAX_COLUMNS).map((label, i) => {
    const column = { label: plainLabel(label, CARD_MAX_COLUMN_LABEL) };
    return isNumeric(rows.map((row) => row[i])) ? { ...column, numeric: true as const } : column;
  });
  const title = optionalLabel(input.title, CARD_MAX_TITLE);
  const more = leftOut(input.rows.length - rows.length);
  return checked(defined<TableCard>({ kind: 'table', title, columns, rows, more }));
}

/** Lines past the cap are left out and counted in `more`. */
export function buildCalcCard(input: { lines: CalcLine[] }): CalcCard | undefined {
  const lines = input.lines.slice(0, CARD_MAX_CALC_LINES).map((line) => ({
    expression: plainLabel(line.expression, CARD_MAX_LINE),
    result: plainLabel(line.result, CARD_MAX_LINE),
  }));
  const more = leftOut(input.lines.length - lines.length);
  return checked(defined<CalcCard>({ kind: 'calc', lines, more }));
}

/** An address as the URL parser writes it; one that is not a URL is left for the reader to refuse. */
function canonicalUrl(raw: string): string {
  try {
    return new URL(raw).href;
  } catch {
    return raw;
  }
}

/** The card for a fetched page: its address as a URL parser writes it, and a date only when it is a real one. */
export function buildPageCard(input: Omit<PageCard, 'kind'>): PageCard | undefined {
  return checked(
    defined({
      kind: 'page',
      url: canonicalUrl(input.url),
      site: plainLabel(input.site, CARD_MAX_LINE),
      title: plainLabel(input.title, CARD_MAX_LINE),
      description: optionalLabel(input.description, CARD_MAX_DESCRIPTION),
      words: Math.round(input.words),
      minutes: Math.round(input.minutes),
      published: isWeatherDate(input.published) ? input.published : undefined,
      cut: input.cut || undefined,
    }),
  );
}

/** A todo, note or memory as its store gives it: nothing due is null and not done is false. */
export interface ListItemInput {
  id: number;
  text: string;
  due?: string | null;
  done?: boolean | number;
  created?: number;
}

function tidyItem(item: ListItemInput): ListItem | undefined {
  return readItem(
    defined({
      id: item.id,
      text: plainLabel(item.text, CARD_MAX_ITEM_TEXT),
      due: optionalLabel(item.due, CARD_MAX_CODE),
      done: item.done ? (true as const) : undefined,
      created: item.created,
    }),
  );
}

/**
 * The card for a list of todos, notes or memories. An item that cannot be shown is counted in `more`; a list that had
 * items and can show none of them is undefined, where a list with none to begin with says so.
 */
export function buildListCard(input: {
  of: ListCard['of'];
  items: ListItemInput[];
  changed?: number;
  more?: number;
}): ListCard | undefined {
  const items = firstReadable(input.items, CARD_MAX_ITEMS, tidyItem);
  if (items.length === 0 && input.items.length > 0) return undefined;
  const more = leftOut(input.items.length - items.length, input.more);
  return checked(defined<ListCard>({ kind: 'list', of: input.of, items, changed: input.changed, more }));
}

/**
 * How much of one matched line is looked at. Every span re-reads the line before it, so a minified file's megabyte
 * line must be cut first; it is far past what the card shows.
 */
const RAW_LINE = 4000;

/**
 * Where offset `at` of a raw line lands once the line is made plain. The sentinel keeps a trailing space of the
 * prefix, which plainLabel would otherwise trim, when the offset is where a match starts.
 */
const startIn = (raw: string, at: number) => plainLabel(`${raw.slice(0, at)}x`, Number.POSITIVE_INFINITY).length - 1;
const endIn = (raw: string, at: number) => plainLabel(raw.slice(0, at), Number.POSITIVE_INFINITY).length;

/**
 * The spans of a raw line moved onto its plain form, so they still cover the same letters after indentation, runs of
 * space and hidden marks are taken out. A span that reaches past what was kept, or overlaps the one before it, is
 * dropped: a highlight is right or absent. Only the first spans are read, as many as a line has characters: each one
 * re-reads the line before it, and on a line of invisible marks none ever lands to end the loop.
 */
function movedSpans(raw: string, text: string, cut: boolean, spans: [number, number][]) {
  const whole = !cut && plainLabel(raw, Number.POSITIVE_INFINITY) === text;
  const kept = whole ? text.length : text.length - 1;
  const moved: [number, number][] = [];
  let from = 0;
  const onLine = spans.filter(([start, end]) => start >= 0 && end > start && end <= raw.length);
  for (const [start, end] of onLine.sort((a, b) => a[0] - b[0]).slice(0, CARD_MAX_DESCRIPTION)) {
    const span: [number, number] = [startIn(raw, start), endIn(raw, end)];
    // Sorted, so no later span lands on the card either: a line can have thousands.
    if (span[0] >= kept) break;
    if (span[0] < from || span[1] <= span[0] || span[1] > kept) continue;
    moved.push(span);
    from = span[1];
  }
  return moved.length > 0 ? moved : undefined;
}

/**
 * One matched line made plain. Its indentation goes before the line is cut, so that a deeply indented match is not
 * cut away with it, and a line that was cut ends in an ellipsis even when what was kept would fit the card.
 */
function tidyHit(hit: MatchHit): MatchHit | undefined {
  const indent = hit.text.length - hit.text.trimStart().length;
  const raw = hit.text.slice(indent, indent + RAW_LINE);
  const cut = hit.text.length > indent + RAW_LINE;
  const text = plainLabel(cut ? `${raw}…` : raw, CARD_MAX_DESCRIPTION);
  // A span that starts in the indentation starts with the line; one that was never on the line stays unusable.
  const spans = hit.spans?.map(([start, end]): [number, number] => [
    start < 0 ? start : Math.max(0, start - indent),
    end - indent,
  ]);
  return readHit(defined({ line: hit.line, text, spans: spans && movedSpans(raw, text, cut, spans) }));
}

/** The first files and hits that fit both caps; a file with no path or no hit to show is left out. */
function fittingFiles(files: MatchFile[]): MatchFile[] {
  const kept: MatchFile[] = [];
  let room = CARD_MAX_HITS;
  for (const file of files) {
    if (kept.length === CARD_MAX_FILES || room === 0) break;
    const path = plainLabel(file.path, CARD_MAX_PATH);
    const hits = path ? firstReadable(file.hits, room, tidyHit) : [];
    if (hits.length === 0) continue;
    kept.push({ path, hits });
    room -= hits.length;
  }
  return kept;
}

/**
 * The card for search matches. `total` and `more` are the caller's, for matches it never handed over; the card's
 * `total` is whichever of the two says more, and its `more` is what of that total it does not show.
 */
export function buildMatchesCard(input: {
  query?: string;
  files: MatchFile[];
  total?: number;
  more?: number;
  partial?: boolean;
}): MatchesCard | undefined {
  const files = fittingFiles(input.files);
  const total = Math.max(input.total ?? 0, hitCount(input.files) + (input.more ?? 0));
  const more = leftOut(total - hitCount(files));
  const query = optionalLabel(input.query, CARD_MAX_LINE);
  const partial = input.partial || undefined;
  return checked(defined<MatchesCard>({ kind: 'matches', query, files, total, more, partial }));
}

/** A line or column number, or undefined when it is not one, so a garbled position costs only itself. */
const position = (n: number | undefined) => (isPositive(n) ? n : undefined);

function tidyProblem(item: Problem): Problem | undefined {
  return readProblem(
    defined({
      file: plainLabel(item.file, CARD_MAX_PATH),
      line: position(item.line),
      column: position(item.column),
      severity: item.severity,
      message: plainLabel(item.message, CARD_MAX_DESCRIPTION),
      code: optionalLabel(item.code, CARD_MAX_CODE),
    }),
  );
}

/** The card for what a compiler said. A problem that cannot be shown is counted in `more`. */
export function buildProblemsCard(input: { items: Problem[]; more?: number }): ProblemsCard | undefined {
  const items = firstReadable(input.items, CARD_MAX_PROBLEMS, tidyProblem);
  const more = leftOut(input.items.length - items.length, input.more);
  return checked(defined<ProblemsCard>({ kind: 'problems', items, more }));
}

/**
 * Every string and key made plain where it stands, so numbers too long for a double and the layout stay as written.
 * Undefined for text that is not JSON, is over the length cap or nests too deep: JSON cannot be trimmed and stay
 * JSON.
 */
export function buildJsonCard(text: string): JsonCard | undefined {
  if (text.length > CARD_MAX_JSON || !isJson(text)) return undefined;
  const plain = text.replace(JSON_STRING, (token) =>
    JSON.stringify(plainLabel(JSON.parse(token), Number.POSITIVE_INFINITY)),
  );
  return checked({ kind: 'json', text: plain });
}

/** The card for the time somewhere else: the first three places asked about. */
export function buildClockCard(input: { at: number; zones: ClockZone[] }): ClockCard | undefined {
  const zones = input.zones
    .slice(0, CARD_MAX_ZONES)
    .map(({ label, timeZone }) => ({ label: plainLabel(label, CARD_MAX_TITLE), timeZone }));
  return checked({ kind: 'clock', at: input.at, zones });
}

/** The card for a graph. A formula cut short would be another one, so nothing is trimmed: it is whole or no card. */
export function buildGraphCard(input: Omit<GraphCard, 'kind'>): GraphCard | undefined {
  return checked({ kind: 'graph', ...input });
}

const isPlainObject = (v: unknown): v is Record<string, unknown> => {
  if (!isRecord(v)) return false;
  const proto = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
};

const isRows = (v: unknown): v is Record<string, unknown>[] =>
  Array.isArray(v) && v.length >= 2 && v.every(isPlainObject);

/** Every key of the rows in first-seen order, or undefined when that is no columns or too many. */
function columnKeys(rows: Record<string, unknown>[]): string[] | undefined {
  const keys = new Set<string>();
  for (const row of rows) {
    for (const key of Object.keys(row)) keys.add(key);
    if (keys.size > CARD_MAX_COLUMNS) return undefined;
  }
  return keys.size > 0 ? [...keys] : undefined;
}

/** The one array an object wraps and the key it is under, as in `{ "items": [...] }`. */
function wrappedArray(value: unknown): [string, unknown] | undefined {
  if (!isPlainObject(value)) return undefined;
  const arrays = Object.entries(value).filter(([, v]) => Array.isArray(v));
  return arrays.length === 1 ? arrays[0] : undefined;
}

/**
 * JSON that is really a table: two or more objects, alone or as the only array an object holds (then titled by its
 * key). Anything else is undefined, for the caller to show as a tree or as text rather than as a half-filled grid.
 * So is a value with an empty key, with a number too large to hold (1e999) in a row the table would show, or with an
 * integer anywhere in its cells that a double cannot hold exactly: a long id would be shown as another one.
 */
export function tableFromJson(value: unknown, title?: string): TableCard | undefined {
  const [key, rows] = wrappedArray(value) ?? [title, value];
  if (!isRows(rows)) return undefined;
  const columns = columnKeys(rows);
  if (!columns) return undefined;
  // hasOwn, so a row without "constructor" is a gap rather than the prototype's.
  const cells = rows.map((row) => columns.map((c) => (Object.hasOwn(row, c) ? row[c] : null)));
  // Walked with a list, not by recursion: a cell's JSON can nest deeper than the stack.
  const left: unknown[] = cells.flat();
  while (left.length > 0) {
    const v = left.pop();
    if (Number.isInteger(v) && !Number.isSafeInteger(v)) return undefined;
    if (typeof v === 'object' && v !== null) for (const inner of Object.values(v)) left.push(inner);
  }
  return buildTableCard({ title: key, columns, rows: cells });
}

/** Tools whose cards belong to the work, not the answer: a long turn must not be buried in them. */
const DETAIL_TOOLS = new Set(['run_command', 'grep', 'code_nav']);
const ANSWER_KINDS = new Set<CardDisplay['kind']>(['table', 'calc', 'page', 'list', 'clock', 'graph']);

/** `answer` cards are lifted out of the folded tool group; `detail` cards show when the tool row is opened. */
export function cardPlacement(card: CardDisplay, toolName: string): 'answer' | 'detail' {
  return !DETAIL_TOOLS.has(toolName) && ANSWER_KINDS.has(card.kind) ? 'answer' : 'detail';
}

/** The runner drops payloads from a failed call; a compile that fails is exactly when its problems are wanted. */
export function cardSurvivesFailure(card: CardDisplay): boolean {
  return card.kind === 'problems';
}

/** The card a finished call shows: any card, unless the call failed and the card does not survive that. */
export function keptCard(card: CardDisplay | undefined, failed: boolean | undefined): CardDisplay | undefined {
  return card && (!failed || cardSurvivesFailure(card)) ? card : undefined;
}

function joinedCalc(into: CalcCard, next: CalcCard): CalcCard {
  const lines = [...into.lines, ...next.lines];
  const more = leftOut(Math.max(0, lines.length - CARD_MAX_CALC_LINES), (into.more ?? 0) + (next.more ?? 0));
  return defined<CalcCard>({ kind: 'calc', lines: lines.slice(0, CARD_MAX_CALC_LINES), more });
}

/**
 * One turn's cards as they are drawn: all its page cards become one where the first was, so a research turn with
 * eight fetches gets one card, and calc cards then next to each other become one. The merged card keeps the first id.
 */
export function mergeCards(cards: { id: string; card: CardDisplay }[]): MergedCard[] {
  const pages = cards.flatMap(({ card }) => (card.kind === 'page' ? [card] : []));
  const merged: MergedCard[] = [];
  let placedPages = false;
  for (const { id, card } of cards) {
    const last = merged.at(-1);
    if (card.kind === 'calc' && last?.card.kind === 'calc') {
      last.card = joinedCalc(last.card, card);
    } else if (card.kind !== 'page') {
      merged.push({ id, card });
    } else if (!placedPages) {
      merged.push({ id, card: pages.length > 1 ? { kind: 'pages', pages } : card });
      placedPages = true;
    }
  }
  return merged;
}
