/**
 * The card a tool result can carry beside its text: a table, a calculation, a page, a list, search matches, compiler
 * problems, a JSON tree or a clock. Like a map (src/interaction/map.ts) it is for the people reading the transcript,
 * never for the model: the text is all the model sees, so the request and the cached prefix are the same bytes with
 * or without it (src/agent/request.ts).
 *
 * Every string in a card is untrusted (MCP servers, web pages, command output). Builders make it plain and trim to
 * the caps, recording what they left out in `more` where the card has one; the reader repairs nothing and refuses
 * anything over a cap. Front-end-neutral and dependency-light, because the page imports it: no Node built-ins, no zod.
 *
 * Only a table cell and a matched line may be empty. Every other string (a title, a column label, a path, an item, a
 * message) is refused empty, and a builder leaves an empty optional one out. NaN and the infinities are never valid.
 */

import { isSourceUrl } from './citations';
import { isPlainLine, plainLabel } from './plainline';
import { isWeatherDate } from './weather';

export const CARD_MAX_ROWS = 200;
export const CARD_MAX_COLUMNS = 12;
/** The longest string cell, in UTF-16 units, as every length here is measured. */
export const CARD_MAX_CELL = 200;
/** All string cells of one table together: a full grid of the longest cells would not fit a frame. */
export const CARD_MAX_TABLE_TEXT = 100_000;
export const CARD_MAX_ITEMS = 50;
export const CARD_MAX_FILES = 30;
export const CARD_MAX_HITS = 200;
export const CARD_MAX_PROBLEMS = 50;
export const CARD_MAX_JSON = 65_536;
export const CARD_MAX_CALC_LINES = 8;
const MAX_ZONES = 3;
/** A table's title and a clock zone's label. */
const MAX_TITLE = 80;
const MAX_COLUMN_LABEL = 40;
/** An expression, a result, a search query, a site name and a page title. */
const MAX_LINE = 200;
/** A page's description, a matched line and a compiler message. */
const MAX_DESCRIPTION = 300;
const MAX_ITEM_TEXT = 500;
const MAX_PATH = 1024;
/** A compiler's error code, a due date and a time zone's name. */
const MAX_CODE = 80;

export type Cell = string | number | boolean | null;

/** `rows` are each as long as `columns`; `more` counts the rows left out. */
export interface TableCard {
  kind: 'table';
  title?: string;
  columns: { label: string; numeric?: true }[];
  rows: Cell[][];
  more?: number;
}

export interface CalcLine {
  expression: string;
  result: string;
}

export interface CalcCard {
  kind: 'calc';
  lines: CalcLine[];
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

/** `total` is every match found, `more` those this card leaves out. */
export interface MatchesCard {
  kind: 'matches';
  query?: string;
  files: MatchFile[];
  total: number;
  more?: number;
}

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

export type CardDisplay =
  | TableCard
  | CalcCard
  | PageCard
  | ListCard
  | MatchesCard
  | ProblemsCard
  | JsonCard
  | ClockCard;

/** Several pages of one turn drawn as one card. A view only: it never travels, and the reader refuses it. */
export interface PagesCard {
  kind: 'pages';
  pages: PageCard[];
}

/** Calc cards drawn as one, `more` counting the lines that did not fit. A view only, like PagesCard. */
export interface MergedCalcCard extends CalcCard {
  more?: number;
}

export interface MergedCard {
  id: string;
  card: CardDisplay | MergedCalcCard | PagesCard;
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const onlyKeys = (v: Record<string, unknown>, allowed: readonly string[]) =>
  Object.keys(v).every((k) => allowed.includes(k));
const isLine = (v: unknown, max: number): v is string => isPlainLine(v, max);
const isText = (v: unknown, max: number): v is string => isLine(v, max) && v !== '';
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
  return isLine(v, CARD_MAX_CELL) ? v : undefined;
}

function readColumn(v: unknown): TableCard['columns'][number] | undefined {
  if (!isRecord(v) || !onlyKeys(v, ['label', 'numeric'])) return undefined;
  if (!isText(v.label, MAX_COLUMN_LABEL) || !maybe(v.numeric, isFlag)) return undefined;
  return v.numeric ? { label: v.label, numeric: true } : { label: v.label };
}

const textLength = (row: Cell[]) => row.reduce<number>((n, c) => n + (typeof c === 'string' ? c.length : 0), 0);

function readTable(v: Record<string, unknown>): TableCard | undefined {
  if (!onlyKeys(v, ['kind', 'title', 'columns', 'rows', 'more'])) return undefined;
  if (!maybe(v.title, (t) => isText(t, MAX_TITLE)) || !maybe(v.more, isPositive)) return undefined;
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
  return isText(expression, MAX_LINE) && isText(result, MAX_LINE) ? { expression, result } : undefined;
}

function readCalc(v: Record<string, unknown>): CalcCard | undefined {
  if (!onlyKeys(v, ['kind', 'lines'])) return undefined;
  const lines = readList(v.lines, 1, CARD_MAX_CALC_LINES, readCalcLine);
  return lines && { kind: 'calc', lines };
}

const PAGE_KEYS = ['kind', 'url', 'site', 'title', 'description', 'words', 'minutes', 'published', 'cut'];

function readPage(v: Record<string, unknown>): PageCard | undefined {
  const { url, site, title, description, words, minutes, published, cut } = v;
  if (!onlyKeys(v, PAGE_KEYS) || !isSourceUrl(url)) return undefined;
  if (!isText(site, MAX_LINE) || !isText(title, MAX_LINE)) return undefined;
  if (!maybe(description, (d) => isText(d, MAX_DESCRIPTION)) || !isCount(words) || !isCount(minutes)) return undefined;
  if (!maybe(published, isWeatherDate) || !maybe(cut, isFlag)) return undefined;
  return defined({ ...(v as unknown as PageCard) });
}

function readItem(v: unknown): ListItem | undefined {
  if (!isRecord(v) || !onlyKeys(v, ['id', 'text', 'due', 'done', 'created'])) return undefined;
  if (!isCount(v.id) || !isText(v.text, MAX_ITEM_TEXT)) return undefined;
  if (!maybe(v.due, (d) => isText(d, MAX_CODE)) || !maybe(v.done, isFlag) || !maybe(v.created, isCount))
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
  if (!isPositive(line) || !isLine(text, MAX_DESCRIPTION)) return undefined;
  if (v.spans === undefined) return { line, text };
  const spans = readSpans(v.spans, text.length);
  return spans && { line, text, spans };
}

function readFile(v: unknown): MatchFile | undefined {
  if (!isRecord(v) || !onlyKeys(v, ['path', 'hits']) || !isText(v.path, MAX_PATH)) return undefined;
  const hits = readList(v.hits, 1, CARD_MAX_HITS, readHit);
  return hits && { path: v.path, hits };
}

const hitCount = (files: MatchFile[]) => files.reduce((n, f) => n + f.hits.length, 0);

function readMatches(v: Record<string, unknown>): MatchesCard | undefined {
  if (!onlyKeys(v, ['kind', 'query', 'files', 'total', 'more'])) return undefined;
  if (!maybe(v.query, (q) => isText(q, MAX_LINE)) || !maybe(v.more, isPositive)) return undefined;
  const files = readList(v.files, 1, CARD_MAX_FILES, readFile);
  if (!files || hitCount(files) > CARD_MAX_HITS) return undefined;
  if (!isCount(v.total) || v.total < hitCount(files)) return undefined;
  return defined({ ...(v as unknown as MatchesCard), files });
}

function readProblem(v: unknown): Problem | undefined {
  if (!isRecord(v) || !onlyKeys(v, ['file', 'line', 'column', 'severity', 'message', 'code'])) return undefined;
  if (!isText(v.file, MAX_PATH) || !isText(v.message, MAX_DESCRIPTION)) return undefined;
  if (v.severity !== 'error' && v.severity !== 'warning') return undefined;
  if (!maybe(v.line, isPositive) || !maybe(v.column, isPositive) || !maybe(v.code, (c) => isText(c, MAX_CODE)))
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
  (json.match(JSON_STRING) ?? []).every((token) => isPlainLine(JSON.parse(token), Number.POSITIVE_INFINITY));

function readJson(v: Record<string, unknown>): JsonCard | undefined {
  const { text } = v;
  if (!onlyKeys(v, ['kind', 'text']) || typeof text !== 'string' || text.length > CARD_MAX_JSON) return undefined;
  return isJson(text) && hasPlainStrings(text) ? { kind: 'json', text } : undefined;
}

function isTimeZone(v: unknown): v is string {
  if (!isText(v, MAX_CODE)) return false;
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
  return isText(label, MAX_TITLE) && isTimeZone(timeZone) ? { label, timeZone } : undefined;
}

function readClock(v: Record<string, unknown>): ClockCard | undefined {
  if (!onlyKeys(v, ['kind', 'at', 'zones']) || !isMoment(v.at)) return undefined;
  const zones = readList(v.zones, 1, MAX_ZONES, readZone);
  return zones && { kind: 'clock', at: v.at, zones };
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
    const column = { label: plainLabel(label, MAX_COLUMN_LABEL) };
    return isNumeric(rows.map((row) => row[i])) ? { ...column, numeric: true as const } : column;
  });
  const title = optionalLabel(input.title, MAX_TITLE);
  const more = leftOut(input.rows.length - rows.length);
  return checked(defined<TableCard>({ kind: 'table', title, columns, rows, more }));
}

/** Lines past the cap are dropped: a calc card has nowhere to count them. */
export function buildCalcCard(input: { lines: CalcLine[] }): CalcCard | undefined {
  const lines = input.lines.slice(0, CARD_MAX_CALC_LINES).map((line) => ({
    expression: plainLabel(line.expression, MAX_LINE),
    result: plainLabel(line.result, MAX_LINE),
  }));
  return checked({ kind: 'calc', lines });
}

/** An address as the URL parser writes it; one that is not a URL is left for the reader to refuse. */
function canonicalUrl(raw: string): string {
  try {
    return new URL(raw).href;
  } catch {
    return raw;
  }
}

export function buildPageCard(input: Omit<PageCard, 'kind'>): PageCard | undefined {
  return checked(
    defined({
      kind: 'page',
      url: canonicalUrl(input.url),
      site: plainLabel(input.site, MAX_LINE),
      title: plainLabel(input.title, MAX_LINE),
      description: optionalLabel(input.description, MAX_DESCRIPTION),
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

export function buildListCard(input: {
  of: ListCard['of'];
  items: ListItemInput[];
  changed?: number;
  more?: number;
}): ListCard | undefined {
  const items = input.items.slice(0, CARD_MAX_ITEMS).map((item) =>
    defined({
      id: item.id,
      text: plainLabel(item.text, MAX_ITEM_TEXT),
      due: optionalLabel(item.due, MAX_CODE),
      done: item.done ? (true as const) : undefined,
      created: item.created,
    }),
  );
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
 * dropped: a highlight is right or absent.
 */
function movedSpans(raw: string, text: string, spans: [number, number][]): [number, number][] | undefined {
  const whole = plainLabel(raw, Number.POSITIVE_INFINITY);
  const kept = whole === text ? text.length : text.length - 1;
  const moved: [number, number][] = [];
  let from = 0;
  for (const [start, end] of [...spans].sort((a, b) => a[0] - b[0])) {
    if (start < 0 || end <= start || end > raw.length) continue;
    const span: [number, number] = [startIn(raw, start), endIn(raw, end)];
    if (span[0] < from || span[1] <= span[0] || span[1] > kept) continue;
    // Sorted, so no later span lands on the card either: a line can have thousands.
    if (span[0] >= kept) break;
    moved.push(span);
    from = span[1];
  }
  return moved.length > 0 ? moved : undefined;
}

function tidyHit(hit: MatchHit): MatchHit {
  const raw = hit.text.slice(0, RAW_LINE);
  const text = plainLabel(raw, MAX_DESCRIPTION);
  return defined({ line: hit.line, text, spans: hit.spans && movedSpans(raw, text, hit.spans) });
}

/** The first files and hits that fit both caps; a file with no hit to show is left out. */
function fittingFiles(files: MatchFile[]): MatchFile[] {
  const kept: MatchFile[] = [];
  let room = CARD_MAX_HITS;
  for (const file of files) {
    if (kept.length === CARD_MAX_FILES || room === 0) break;
    const hits = file.hits.slice(0, room).map(tidyHit);
    if (hits.length === 0) continue;
    kept.push({ path: plainLabel(file.path, MAX_PATH), hits });
    room -= hits.length;
  }
  return kept;
}

/** `total` and `more` are the caller's, for matches it never handed over; without a `total`, the hits are counted. */
export function buildMatchesCard(input: {
  query?: string;
  files: MatchFile[];
  total?: number;
  more?: number;
}): MatchesCard | undefined {
  const files = fittingFiles(input.files);
  const given = hitCount(input.files);
  return checked(
    defined({
      kind: 'matches',
      query: optionalLabel(input.query, MAX_LINE),
      files,
      total: Math.max(input.total ?? 0, given + (input.more ?? 0)),
      more: leftOut(given - hitCount(files), input.more),
    }),
  );
}

export function buildProblemsCard(input: { items: Problem[]; more?: number }): ProblemsCard | undefined {
  const items = input.items.slice(0, CARD_MAX_PROBLEMS).map((item) =>
    defined({
      file: plainLabel(item.file, MAX_PATH),
      line: item.line,
      column: item.column,
      severity: item.severity,
      message: plainLabel(item.message, MAX_DESCRIPTION),
      code: optionalLabel(item.code, MAX_CODE),
    }),
  );
  const more = leftOut(input.items.length - items.length, input.more);
  return checked(defined<ProblemsCard>({ kind: 'problems', items, more }));
}

/**
 * Every string and key made plain where it stands, so numbers too long for a double and the layout stay as written.
 * Undefined for text that is not JSON or is over the cap: JSON cannot be trimmed and stay JSON.
 */
export function buildJsonCard(text: string): JsonCard | undefined {
  if (text.length > CARD_MAX_JSON || !isJson(text)) return undefined;
  const plain = text.replace(JSON_STRING, (token) =>
    JSON.stringify(plainLabel(JSON.parse(token), Number.POSITIVE_INFINITY)),
  );
  return checked({ kind: 'json', text: plain });
}

export function buildClockCard(input: { at: number; zones: ClockZone[] }): ClockCard | undefined {
  const zones = input.zones
    .slice(0, MAX_ZONES)
    .map(({ label, timeZone }) => ({ label: plainLabel(label, MAX_TITLE), timeZone }));
  return checked({ kind: 'clock', at: input.at, zones });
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
 */
export function tableFromJson(value: unknown, title?: string): TableCard | undefined {
  const [key, rows] = wrappedArray(value) ?? [title, value];
  if (!isRows(rows)) return undefined;
  const columns = columnKeys(rows);
  if (!columns) return undefined;
  // hasOwn, so a row without "constructor" is a gap rather than the prototype's.
  const cells = rows.map((row) => columns.map((c) => (Object.hasOwn(row, c) ? row[c] : null)));
  return buildTableCard({ title: key, columns, rows: cells });
}

/** Tools whose cards belong to the work, not the answer: a long turn must not be buried in them. */
const DETAIL_TOOLS = new Set(['run_command', 'grep', 'code_nav']);
const ANSWER_KINDS = new Set<CardDisplay['kind']>(['table', 'calc', 'page', 'list', 'clock']);

/** `answer` cards are lifted out of the folded tool group; `detail` cards show when the tool row is opened. */
export function cardPlacement(card: CardDisplay, toolName: string): 'answer' | 'detail' {
  return !DETAIL_TOOLS.has(toolName) && ANSWER_KINDS.has(card.kind) ? 'answer' : 'detail';
}

/** The runner drops payloads from a failed call; a compile that fails is exactly when its problems are wanted. */
export function cardSurvivesFailure(card: CardDisplay): boolean {
  return card.kind === 'problems';
}

function joinedCalc(into: MergedCalcCard, next: CalcCard): MergedCalcCard {
  const lines = [...into.lines, ...next.lines];
  const more = leftOut(Math.max(0, lines.length - CARD_MAX_CALC_LINES), into.more);
  return defined<MergedCalcCard>({ kind: 'calc', lines: lines.slice(0, CARD_MAX_CALC_LINES), more });
}

/**
 * One turn's cards as they are drawn: calc cards next to each other become one, and all its page cards become one
 * where the first was, so a research turn with eight fetches gets one card. The merged card keeps the first id.
 */
export function mergeCards(cards: { id: string; card: CardDisplay }[]): MergedCard[] {
  const pages = cards.flatMap(({ card }) => (card.kind === 'page' ? [card] : []));
  const merged: MergedCard[] = [];
  let placedPages = false;
  let previous: CardDisplay['kind'] | undefined;
  for (const { id, card } of cards) {
    const last = merged.at(-1);
    if (card.kind === 'calc' && previous === 'calc' && last) {
      last.card = joinedCalc(last.card as MergedCalcCard, card);
    } else if (card.kind !== 'page') {
      merged.push({ id, card });
    } else if (!placedPages) {
      merged.push({ id, card: pages.length > 1 ? { kind: 'pages', pages } : card });
      placedPages = true;
    }
    previous = card.kind;
  }
  return merged;
}

/** The functions TeX has a name of its own for; any other is set upright by \operatorname. */
const TEX_FUNCTIONS: Record<string, string> = {
  exp: '\\exp',
  ln: '\\ln',
  log: '\\log',
  log10: '\\log_{10}',
  log2: '\\log_{2}',
  sin: '\\sin',
  cos: '\\cos',
  tan: '\\tan',
  asin: '\\arcsin',
  acos: '\\arccos',
  atan: '\\arctan',
  min: '\\min',
  max: '\\max',
};
const OPERATOR_NAMES = new Set(['round', 'trunc', 'atan2', 'pow', 'hypot']);
/** How many arguments a function takes, [least, most], where that is not exactly one. */
const ARITY: Record<string, [number, number]> = {
  round: [1, 2],
  log: [1, 2],
  atan2: [2, 2],
  pow: [2, 2],
  min: [1, Number.POSITIVE_INFINITY],
  max: [1, Number.POSITIVE_INFINITY],
  hypot: [1, Number.POSITIVE_INFINITY],
};
const TEX_CONSTANTS: Record<string, string> = { pi: '\\pi', tau: '\\tau', e: 'e' };
/** The functions drawn as a shape around their one argument. */
const WRAPPED: Record<string, [string, string]> = {
  sqrt: ['\\sqrt{', '}'],
  cbrt: ['\\sqrt[3]{', '}'],
  abs: ['\\left|', '\\right|'],
  floor: ['\\left\\lfloor ', '\\right\\rfloor'],
  ceil: ['\\left\\lceil ', '\\right\\rceil'],
};

/** How a comma inside a number reads, as in src/tools/calc.ts evaluate(): by the function it is an argument of. */
type Commas = 'thousands' | 'decimal' | 'separate';

function commasIn(name: string): Commas {
  if (name === 'round' || name === 'log') return 'decimal';
  return ['min', 'max', 'pow', 'atan2', 'hypot'].includes(name) ? 'separate' : 'thousands';
}

/** A part of an expression as TeX, `bare` being the same without the parentheses it was written in. */
interface Tex {
  tex: string;
  bare?: string;
}

/**
 * The grammar of evaluate() in src/tools/calc.ts, writing TeX where that computes a number (it is not imported: it
 * would bring zod to the page). Throws on anything that grammar refuses.
 */
function toTex(source: string): string {
  const src = source.replace(/−/g, '-');
  let at = 0;
  let commas: Commas = 'thousands';

  const match = (pattern: RegExp): RegExpExecArray | null => {
    while (src[at] === ' ' || src[at] === '\t') at++;
    pattern.lastIndex = at;
    const found = pattern.exec(src);
    if (found) at = pattern.lastIndex;
    return found;
  };
  const eat = (token: string) => {
    while (src[at] === ' ' || src[at] === '\t') at++;
    if (!src.startsWith(token, at)) return false;
    at += token.length;
    return true;
  };
  const expect = (token: string) => {
    if (!eat(token)) throw new Error(`Expected ${token}`);
  };

  function expression(): string {
    let tex = term();
    for (;;) {
      if (eat('+')) tex += ` + ${term()}`;
      else if (eat('-')) tex += ` - ${term()}`;
      else return tex;
    }
  }
  function term(): string {
    let tex = unary();
    for (;;) {
      const op = match(/\*(?!\*)|[×/÷%]/y)?.[0];
      if (!op) return tex;
      const sign = op === '/' ? '/' : op === '÷' ? '\\div' : op === '%' ? '\\bmod' : '\\times';
      tex += ` ${sign} ${unary()}`;
    }
  }
  function unary(): string {
    if (eat('-')) return `-${unary()}`;
    if (eat('+')) return `+${unary()}`;
    return power();
  }
  function power(): string {
    const base = postfix();
    if (!eat('^') && !eat('**')) return base;
    // The superscript groups its exponent, so parentheses written round it say nothing more.
    const exponent = exponentTex();
    return `${base}^{${exponent}}`;
  }
  function exponentTex(): string {
    const from = at;
    const open = eat('(');
    at = from;
    const tex = unary();
    return open && wholeGroup(src.slice(from, at).trim()) ? tex.slice('\\left('.length, -'\\right)'.length) : tex;
  }
  function postfix(): string {
    let tex = primary().tex;
    while (eat('!')) tex += '!';
    return tex;
  }
  function primary(): Tex {
    if (eat('(')) {
      const outer = commas;
      commas = 'thousands';
      const inner = expression();
      commas = outer;
      expect(')');
      return { tex: `\\left(${inner}\\right)`, bare: inner };
    }
    const number = grouped() ?? match(/(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?/iy)?.[0];
    if (number) return { tex: numberTex(number) };
    return { tex: named() };
  }
  function grouped(): string | undefined {
    if (commas === 'separate') return undefined;
    const from = at;
    const found = match(/\d{1,3}(?:,\d{3})+(?!\d)(\.\d*)?(?:e[+-]?\d+)?/iy);
    if (!found || (commas === 'decimal' && !found[1])) {
      at = from;
      return undefined;
    }
    return found[0];
  }
  function named(): string {
    const word = match(/[a-z_][a-z0-9_]*/iy)?.[0];
    if (!word) throw new Error('Unexpected input');
    const name = word.toLowerCase();
    if (Object.hasOwn(TEX_CONSTANTS, name)) return TEX_CONSTANTS[name];
    const operator = OPERATOR_NAMES.has(name) ? `\\operatorname{${name}}` : undefined;
    const head = Object.hasOwn(TEX_FUNCTIONS, name) ? TEX_FUNCTIONS[name] : operator;
    if (!head && !Object.hasOwn(WRAPPED, name)) throw new Error(`Unknown name ${word}`);
    expect('(');
    const list = args(commasIn(name));
    const [least, most] = Object.hasOwn(ARITY, name) ? ARITY[name] : [1, 1];
    if (list.length < least || list.length > most) throw new Error(`Wrong number of arguments for ${name}`);
    if (!head) {
      return `${WRAPPED[name][0]}${list[0]}${WRAPPED[name][1]}`;
    }
    return `${head}\\left(${list.join(', ')}\\right)`;
  }
  function args(mode: Commas): string[] {
    const list: string[] = [];
    if (eat(')')) return list;
    const outer = commas;
    commas = mode;
    do list.push(expression());
    while (eat(','));
    commas = outer;
    expect(')');
    return list;
  }

  const tex = expression();
  if (at < src.trimEnd().length) throw new Error('Unexpected input');
  return tex;
}

/** Whether text is one parenthesised group, as "(1+2)" is and "(1)!" or "(1)^(2)" are not. */
function wholeGroup(text: string): boolean {
  let depth = 0;
  for (let i = 0; i < text.length; i++) {
    if (text[i] === '(') depth++;
    else if (text[i] === ')' && --depth === 0) return i === text.length - 1;
  }
  return false;
}

/** A number as written: braces keep TeX from spacing a thousands comma, and an exponent's sign from being a minus. */
function numberTex(number: string): string {
  return number.replace(/,/g, '{,}').replace(/e([+-]?)(\d+)$/i, (_, sign, digits) => {
    return `\\mathrm{e}${sign ? `{${sign}}` : ''}${digits}`;
  });
}

/** The characters TeX reads as commands in text, each written as itself. */
const TEX_ESCAPES: Record<string, string> = {
  '\\': '\\textbackslash{}',
  '^': '\\^{}',
  '~': '\\~{}',
};
const escapeTex = (text: string) => text.replace(/[\\{}$&#^_%~]/g, (c) => TEX_ESCAPES[c] ?? `\\${c}`);

/**
 * A calculator expression as TeX, for KaTeX on the page and latexToUnicode in the terminal. One evaluate() would
 * refuse is returned whole as text, escaped so that nothing in it runs as a command.
 */
export function calcTex(expression: string): string {
  try {
    return toTex(expression);
  } catch {
    return `\\text{${escapeTex(plainLabel(expression, Number.POSITIVE_INFINITY))}}`;
  }
}
