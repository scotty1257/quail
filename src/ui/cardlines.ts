import { stripVTControlCharacters } from 'node:util';
import { userTimeZone } from '../clock';
import { calcResult, calcTex } from '../interaction/calctex';
import {
  type CalcCard,
  type CardDisplay,
  type Cell,
  type ClockCard,
  cardPlacement,
  cardSurvivesFailure,
  type GraphCard,
  type JsonCard,
  type ListCard,
  type ListItem,
  type MatchesCard,
  type MatchHit,
  type PageCard,
  type Problem,
  type ProblemsCard,
  readCardDisplay,
  type TableCard,
} from '../interaction/card';
import { isPlainNumberColumn, minutesAhead } from '../interaction/cardwords';
import { compileFormula } from '../interaction/graphmath';
import { graphSentences } from '../interaction/graphwords';
import { isWeatherDate } from '../interaction/weather';
import type { ToolResult } from '../tools/registry';
import { latexToUnicode } from '../util/latex';
import { displayText } from '../util/text';
import { displayWidth, graphemes, truncateEnd, truncateStart } from './graphemes';
import { graphDrawing } from './graphlines';
import { boxTable, COLUMN_MIN, columnWidths } from './markdown';
import { wrappedLines } from './questionbox';
import { dayName, fetchedAt, STALE_MS } from './weatherlines';

/**
 * The tool cards as the terminal draws them under a tool row: a table, a calculation, a page, a list, search matches,
 * compiler problems, JSON, a clock or a graph. Finished rows go into Ink's <Static> and are never redrawn, so a card is
 * fixed lines. This file is the pure part; ToolCard in src/ui/components.tsx only colours what it returns.
 */

/** What a piece of a line says by its colour; ToolCard gives each a Covey colour. */
export type CardTone = 'text' | 'muted' | 'faint' | 'accent' | 'warn' | 'error' | CurveTone;
/** The colours of a graph's curves, in the order of its formulas. */
export type CurveTone = 'curve1' | 'curve2' | 'curve3' | 'curve4';
/** A piece of a card line in one colour. `href` is a file path for the piece to link to. */
export interface CardSeg {
  text: string;
  tone: CardTone;
  href?: string;
}
export type CardLine = CardSeg[];

interface CardOptions {
  /** The columns a line may take. */
  width: number;
  /** For a screen reader: sentences, with no box, checkbox or mark that has no word. */
  plain: boolean;
  /** The clock to judge age and due dates by. */
  now: number;
  /** Whether file paths become links. */
  links: boolean;
}

const TABLE_ROWS = 10;
const JSON_ROWS = 20;
const DESCRIPTION_ROWS = 2;
const TITLE_ROWS = 2;
/** The most lines one todo, problem or message wraps to. */
const ITEM_ROWS = 3;

// A card from an old save is not to be trusted: nothing reaches the terminal that could act on it.
const seg = (text: string, tone: CardTone = 'text'): CardSeg => ({ text: displayText(text), tone });
const linked = (text: string, path: string, tone: CardTone, links: boolean): CardSeg =>
  links ? { ...seg(text, tone), href: displayText(path) } : seg(text, tone);
const lineWidth = (line: CardLine) => line.reduce((sum, s) => sum + displayWidth(s.text), 0);
const wrapped = (text: string, width: number, max = Number.POSITIVE_INFINITY) =>
  // wrappedLines can cut just after a space; the ellipsis belongs to the word.
  wrappedLines(displayText(text), Math.max(1, width), max).map((line) => line.replace(/ +…$/, '…'));
const block = (text: string, width: number, tone: CardTone = 'text', max?: number): CardLine[] =>
  wrapped(text, width, max).map((line) => [seg(line, tone)]);

/** "1 more row", "4 more memories". */
const counted = (n: number, one: string, many = `${one}s`) => `${n} more ${n === 1 ? one : many}`;
/** The line that says what a card left out. */
const leftOut = (n: number, o: CardOptions, one: string, many?: string): CardLine[] =>
  n > 0 ? [[seg(o.plain ? `${counted(n, one, many)}.` : `… ${counted(n, one, many)}`, 'faint')]] : [];

/** A line cut to `width` columns, its pieces keeping their colours. */
function cutLine(line: CardLine, width: number): CardLine {
  if (lineWidth(line) <= width) return line;
  const out: CardLine = [];
  let room = width;
  for (const s of line) {
    const text = truncateEnd(s.text, room);
    out.push({ ...s, text });
    if (text !== s.text) break;
    room -= displayWidth(text);
  }
  return out;
}

/** A full stop, question or exclamation mark or colon at the end, closing quotes and brackets after it allowed. */
const ENDS_SENTENCE = /[.!?…:;。！？]["'”’)\]]*$/;
/** `text` read aloud as a sentence: a full stop is added only where none ends it. */
const sentence = (text: string) => (ENDS_SENTENCE.test(text) ? text : `${text}.`);

// ── table ───────────────────────────────────────────────────────────────────

/** A number with thousands separators, its digits as they are. */
function grouped(n: number): string {
  const written = String(n);
  if (written.includes('e')) return written;
  const [whole, fraction] = written.split('.');
  const separated = whole.replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  return fraction === undefined ? separated : `${separated}.${fraction}`;
}

function cellText(cell: Cell, plainNumber: boolean): string {
  if (cell === null) return '';
  if (typeof cell === 'number' && !plainNumber) return grouped(cell);
  return displayText(String(cell));
}

/** Every row's cells as they are written. */
function cellTexts(card: TableCard): string[][] {
  const plain = card.columns.map(({ label }, i) =>
    isPlainNumberColumn(
      label,
      card.rows.map((row) => row[i]),
    ),
  );
  return card.rows.map((row) => row.map((cell, i) => cellText(cell, plain[i])));
}

/** How many of the columns, from the first, a box `width` wide can hold. */
function columnsThatFit(widths: number[], width: number): number {
  let total = 1;
  let fit = 0;
  for (const natural of widths) {
    total += Math.min(natural, COLUMN_MIN) + 3;
    if (total > width) break;
    fit++;
  }
  return fit;
}

/** A line of boxTable's in this card's tones: rules faint, cells as `tone`. */
function boxLine(line: string, tone: CardTone): CardLine {
  const bare = stripVTControlCharacters(line);
  if (/^[╭├╰]/.test(bare)) return [seg(bare, 'faint')];
  return bare
    .split(/(│)/)
    .filter(Boolean)
    .map((piece) => seg(piece, piece === '│' ? 'faint' : tone));
}

/**
 * The box itself and how many columns it had no room for, or undefined when it has room for none. A cell too long
 * for its column is cut, so that one long value does not fill the screen.
 */
function boxed(card: TableCard, rows: string[][], width: number): { lines: CardLine[]; dropped: number } | undefined {
  const header = card.columns.map(({ label }) => displayText(label) || ' ');
  const natural = columnWidths([header, ...rows], Number.POSITIVE_INFINITY);
  const fit = columnsThatFit(natural, width);
  if (fit === 0) return undefined;
  const all = [header, ...rows].map((row) => row.slice(0, fit));
  const widths = columnWidths(all, width);
  const [head, ...body] = all.map((row) => row.map((cell, i) => truncateEnd(cell, widths[i])));
  const numeric = card.columns.slice(0, fit).map((c) => c.numeric === true);
  const lines = boxTable(head, body, numeric, width);
  return {
    lines: lines.map((line, i) => boxLine(line, i === 1 ? 'muted' : 'text')),
    dropped: card.columns.length - fit,
  };
}

/** Each row as "label: value; …". */
function spokenRows(card: TableCard, rows: string[][], width: number): CardLine[] {
  return rows.flatMap((row) => {
    const cells = card.columns.map(({ label }, i) => `${label}: ${row[i] || 'empty'}`);
    return block(sentence(cells.join('; ')), width);
  });
}

function tableLines(card: TableCard, o: CardOptions): CardLine[] {
  const rows = cellTexts(card);
  const shown = rows.slice(0, TABLE_ROWS);
  const total = rows.length + (card.more ?? 0);
  const rest = leftOut(total - shown.length, o, 'row');
  const box = o.plain ? undefined : boxed(card, shown, o.width);
  if (!box) {
    const size = `Table with ${total} ${total === 1 ? 'row' : 'rows'}.`;
    const heading = card.title ? `${sentence(card.title)} ${size}` : size;
    return [...block(heading, o.width, 'muted'), ...spokenRows(card, shown, o.width), ...rest];
  }
  const title = card.title ? block(card.title, o.width) : [];
  return [...title, ...box.lines, ...rest, ...leftOut(box.dropped, o, 'column')];
}

// ── calculation ─────────────────────────────────────────────────────────────

/** A sum and its result on one line, or the result under it. A screen reader gets the sum as it was written. */
function calcLines(card: CalcCard, o: CardOptions): CardLine[] {
  const lines = card.lines.flatMap(({ expression, result }): CardLine[] => {
    const sum = displayText(o.plain ? expression : latexToUnicode(calcTex(expression)));
    const { sign, value } = calcResult(result);
    const equals = `${sign} ${displayText(value)}`;
    if (displayWidth(`${sum} ${equals}`) <= o.width) return [[seg(`${sum} `), seg(equals, 'accent')]];
    return [...block(sum, o.width), ...block(equals, o.width, 'accent')];
  });
  return [...lines, ...leftOut(card.more ?? 0, o, 'calculation')];
}

// ── page ────────────────────────────────────────────────────────────────────

/** "12 Dec", from a YYYY-MM-DD date. */
const dayAndMonth = (date: string) => dayName(date, false).replace(/^\S+ /, '');

function pageLines(card: PageCard, o: CardOptions): CardLine[] {
  const published = card.published ? `${dayAndMonth(card.published)} ${card.published.slice(0, 4)}` : undefined;
  const facts = [card.site, `${Math.max(1, card.minutes)} min read`, published].filter(Boolean);
  const from = o.plain ? `${facts.join(', ')}.` : facts.join(' · ');
  return [
    ...block(card.title, o.width, 'text', TITLE_ROWS),
    ...block(from, o.width, 'muted'),
    ...(card.description ? block(card.description, o.width, 'text', DESCRIPTION_ROWS) : []),
    ...(card.cut ? block('Only the start of the page was read.', o.width, 'muted') : []),
  ];
}

// ── list ────────────────────────────────────────────────────────────────────

const pad2 = (n: number) => String(n).padStart(2, '0');
/** The viewer's own date at `now`, as due dates are written. */
function today(now: number): string {
  const d = new Date(now);
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
}

/** A due date in words, and whether it has passed for a todo still open. */
function dueOf(item: ListItem, now: number): { words: string; late: boolean } | undefined {
  if (!item.due) return undefined;
  if (!isWeatherDate(item.due)) return { words: `due ${displayText(item.due)}`, late: false };
  const year = item.due.slice(0, 4);
  const named = year === today(now).slice(0, 4) ? '' : ` ${year}`;
  return { words: `due ${dayAndMonth(item.due)}${named}`, late: !item.done && item.due < today(now) };
}

const EMPTY_LIST = { todos: 'No open todos.', notes: 'No notes.', memories: 'No memories.' };
const LIST_NOUN: Record<ListCard['of'], [string, string]> = {
  todos: ['todo', 'todos'],
  notes: ['note', 'notes'],
  memories: ['memory', 'memories'],
};

function spokenItem(card: ListCard, item: ListItem, o: CardOptions): CardLine[] {
  const due = dueOf(item, o.now);
  const state = card.of === 'todos' ? (item.done ? 'Done: ' : 'To do: ') : '';
  const tail = due ? `, ${due.words}${due.late ? ', overdue' : ''}` : '';
  // The due date carries the sentence on, so the text's own full stop goes before it.
  const text = tail ? item.text.replace(/\.$/, '') : item.text;
  return block(sentence(`${state}${text}${tail}`), o.width);
}

/** A todo's checkbox, or a dot for a note or a memory, which cannot be ticked; then the text and when it is due. */
function drawnItem(card: ListCard, item: ListItem, o: CardOptions): CardLine[] {
  const mark = card.of !== 'todos' ? '· ' : item.done ? '☑ ' : '☐ ';
  const indent = displayWidth(mark);
  const tone: CardTone = item.done ? 'muted' : 'text';
  const lines: CardLine[] = wrapped(item.text, o.width - indent, ITEM_ROWS).map((text, i) => [
    i === 0 ? seg(mark, card.changed === item.id ? 'accent' : 'muted') : seg(' '.repeat(indent)),
    seg(text, tone),
  ]);
  const due = dueOf(item, o.now);
  if (!due) return lines;
  const dueSeg = seg(due.words, due.late ? 'warn' : 'muted');
  const last = lines[lines.length - 1];
  if (lineWidth(last) + 2 + displayWidth(due.words) <= o.width) last.push(seg('  '), dueSeg);
  else lines.push([seg(' '.repeat(indent)), dueSeg]);
  return lines;
}

function listLines(card: ListCard, o: CardOptions): CardLine[] {
  if (card.items.length === 0 && !card.more) return block(EMPTY_LIST[card.of], o.width, 'muted');
  const draw = o.plain ? spokenItem : drawnItem;
  return [...card.items.flatMap((item) => draw(card, item, o)), ...leftOut(card.more ?? 0, o, ...LIST_NOUN[card.of])];
}

// ── matches ─────────────────────────────────────────────────────────────────

/** The columns of text kept in front of a match that a long line has to be started late for. */
const MATCH_LEAD = 10;

/** The matches that cover whole visible characters, in order: marking part of one would split it apart. */
function wholeSpans({ text, spans = [] }: MatchHit): [number, number][] {
  const bounds = new Set([text.length]);
  let index = 0;
  for (const character of graphemes(text)) {
    bounds.add(index);
    index += character.length;
  }
  let from = 0;
  return spans.filter(([start, end]) => {
    const whole = start >= from && bounds.has(start) && bounds.has(end);
    if (whole) from = end;
    return whole;
  });
}

/** As much of the end of `text` as `columns` holds. */
function tailOf(text: string, columns: number): string {
  let out = '';
  for (const character of graphemes(text).reverse()) {
    if (displayWidth(character + out) > columns) break;
    out = character + out;
  }
  return out;
}

/**
 * The line as `room` columns should show it: from shortly before its first match, after a `…`, when the cut at the
 * right would otherwise take the match.
 */
function inView(hit: MatchHit, room: number): MatchHit {
  const spans = wholeSpans(hit);
  if (spans.length === 0 || displayWidth(hit.text) <= room) return { ...hit, spans };
  const [start, end] = spans[0];
  // One column is the ellipsis the cut leaves.
  if (displayWidth(hit.text.slice(0, end)) < room) return { ...hit, spans };
  const spare = room - displayWidth(hit.text.slice(start, end)) - 2;
  const from = start - tailOf(hit.text.slice(0, start), Math.max(0, Math.min(MATCH_LEAD, spare))).length;
  // A match wider than the room that starts the line has nothing in front of it to leave out.
  if (from === 0) return { ...hit, spans };
  const moved = spans.map(([s, e]): [number, number] => [s - from + 1, e - from + 1]);
  return { ...hit, text: `…${hit.text.slice(from)}`, spans: moved };
}

/** A matched line with its matches apart, for the accent. */
function highlighted(hit: MatchHit): CardLine {
  const out: CardLine = [];
  let at = 0;
  for (const [start, end] of hit.spans ?? []) {
    out.push(seg(hit.text.slice(at, start)), seg(hit.text.slice(start, end), 'accent'));
    at = end;
  }
  out.push(seg(hit.text.slice(at)));
  return out.filter((s) => s.text !== '');
}

/** `  12: text`, the matches in accent. */
function drawnHit(hit: MatchHit, width: number): CardLine {
  const number = `  ${hit.line}: `;
  return [seg(number, 'faint'), ...highlighted(inView(hit, width - displayWidth(number)))];
}

/**
 * What was left out. A search that stopped at a cap, or could not read or would not search a file, has only a floor
 * for its total, so no exact count of the rest is given.
 */
function unshownMatches({ partial, total, more = 0 }: MatchesCard, o: CardOptions): CardLine[] {
  if (!partial) return leftOut(more, o, 'match', 'matches');
  const floor = `${total}+ matches${more ? `, at least ${more} not shown` : ''}`;
  return [
    ...block(o.plain ? `${floor}.` : `… ${floor}`, o.width, 'faint'),
    ...block('Quail stopped counting or could not read every file.', o.width, 'faint'),
  ];
}

function matchesLines(card: MatchesCard, o: CardOptions): CardLine[] {
  const files = card.files.flatMap(({ path, hits }): CardLine[] => {
    if (o.plain) return hits.flatMap((hit) => block(`${path}, line ${hit.line}: ${hit.text}`, o.width));
    const name = linked(truncateStart(displayText(path), o.width), path, 'muted', o.links);
    return [[name], ...hits.map((hit) => drawnHit(hit, o.width))];
  });
  return [...files, ...unshownMatches(card, o)];
}

// ── problems ────────────────────────────────────────────────────────────────

function spokenProblem(p: Problem, o: CardOptions): CardLine[] {
  const what = p.severity === 'error' ? 'Error' : 'Warning';
  const line = p.line === undefined ? '' : `, line ${p.line}`;
  const column = p.column === undefined ? '' : `, column ${p.column}`;
  const code = p.code ? ` (${p.code})` : '';
  return block(`${what} in ${p.file}${line}${column}: ${p.message}${code}`, o.width);
}

/** `✗ file:12:5`, then the message under it with the compiler's code. */
function drawnProblem(p: Problem, o: CardOptions): CardLine[] {
  const error = p.severity === 'error';
  const at = [p.file, p.line, p.line === undefined ? undefined : p.column].filter((v) => v !== undefined).join(':');
  const head: CardLine = [
    seg(error ? '✗ ' : '▲ ', error ? 'error' : 'warn'),
    linked(truncateStart(displayText(at), Math.max(1, o.width - 2)), p.file, 'text', o.links),
  ];
  const message: CardLine[] = wrapped(p.message, o.width - 2, ITEM_ROWS).map((text) => [seg('  '), seg(text, 'muted')]);
  if (p.code) {
    const last = message[message.length - 1];
    const code = seg(p.code, 'faint');
    if (lineWidth(last) + 2 + displayWidth(code.text) <= o.width) last.push(seg('  '), code);
    else message.push([seg('  '), code]);
  }
  return [head, ...message];
}

function problemsLines(card: ProblemsCard, o: CardOptions): CardLine[] {
  const draw = o.plain ? spokenProblem : drawnProblem;
  return [...card.items.flatMap((p) => draw(p, o)), ...leftOut(card.more ?? 0, o, 'problem')];
}

// ── JSON ────────────────────────────────────────────────────────────────────

/** A string, a bracket or comma, or a number or word, of valid JSON. */
const JSON_TOKEN = /"[^"\\]*(?:\\.[^"\\]*)*"|[{}[\]:,]|[^\s{}[\]:,"]+/g;
const CLOSES: Record<string, string> = { '{': '}', '[': ']' };

function tokenTone(token: string, next: string | undefined): CardTone {
  if (token.startsWith('"')) return next === ':' ? 'muted' : 'text';
  if (/^-?\d/.test(token)) return 'accent';
  return /^[a-z]/.test(token) ? 'warn' : 'faint';
}

/**
 * JSON indented a level a line, token by token rather than by parsing it, so a number too long for a double is shown
 * as it was written. The indent stops at half the width: deep nesting must not push everything off the line.
 */
function prettyJson(text: string, width: number): CardLine[] {
  const tokens = text.match(JSON_TOKEN) ?? [];
  const lines: CardLine[] = [];
  let line: CardLine = [];
  let depth = 0;
  const newLine = () => {
    lines.push(line);
    const indent = Math.min(depth * 2, Math.floor(width / 2));
    line = indent ? [seg(' '.repeat(indent))] : [];
  };
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i];
    const punctuation = (t: string) => seg(t, 'faint');
    if (CLOSES[token] !== undefined && tokens[i + 1] === CLOSES[token]) {
      line.push(punctuation(token + tokens[++i]));
    } else if (CLOSES[token] !== undefined) {
      line.push(punctuation(token));
      depth++;
      newLine();
    } else if (token === '}' || token === ']') {
      depth--;
      newLine();
      line.push(punctuation(token));
    } else if (token === ',') {
      line.push(punctuation(token));
      newLine();
    } else if (token === ':') {
      line.push(punctuation(': '));
    } else {
      line.push(seg(token, tokenTone(token, tokens[i + 1])));
    }
  }
  lines.push(line);
  return lines;
}

function jsonLines(card: JsonCard, o: CardOptions): CardLine[] {
  const lines = prettyJson(card.text, o.width);
  return [...lines.slice(0, JSON_ROWS), ...leftOut(lines.length - JSON_ROWS, o, 'line')];
}

// ── clock ───────────────────────────────────────────────────────────────────

/** The weekday and time `timeZone` reads at `at`, "Thu 9:41 AM". */
function zoneTime(at: number, timeZone: string): string {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone,
    hourCycle: 'h23',
    weekday: 'short',
    hour: 'numeric',
    minute: 'numeric',
  }).formatToParts(at);
  const part = (type: Intl.DateTimeFormatPartTypes) => parts.find((p) => p.type === type)?.value ?? '';
  const hour = Number(part('hour'));
  return `${part('weekday')} ${hour % 12 || 12}:${pad2(Number(part('minute')))} ${hour < 12 ? 'AM' : 'PM'}`;
}

/** How far a place is from the viewer, "+5 h 30 min", or in words for a screen reader. */
function difference(minutes: number, plain: boolean): string {
  if (minutes === 0) return plain ? 'the same time as here' : 'same time';
  const size = Math.abs(minutes);
  const [h, m] = [Math.floor(size / 60), size % 60];
  const unit = (n: number, short: string, long: string) =>
    n ? [`${n} ${plain ? `${long}${n === 1 ? '' : 's'}` : short}`] : [];
  const span = [...unit(h, 'h', 'hour'), ...unit(m, 'min', 'minute')].join(' ');
  if (plain) return `${span} ${minutes > 0 ? 'ahead' : 'behind'}`;
  return `${minutes > 0 ? '+' : '-'}${span}`;
}

function clockLines(card: ClockCard, o: CardOptions): CardLine[] {
  const here = userTimeZone();
  const rows = card.zones.map(({ label, timeZone }) => ({
    label: displayText(label),
    when: zoneTime(card.at, timeZone),
    ahead: difference(minutesAhead(card.at, timeZone, here), o.plain),
  }));
  const labelMax = Math.max(...rows.map((r) => displayWidth(r.label)));
  const restMax = Math.max(...rows.map((r) => displayWidth(`  ${r.when}  ${r.ahead}`)));
  // The place's name gives way first: the time is what was asked.
  const labelWidth = Math.max(1, Math.min(labelMax, o.width - restMax));
  const drawn = rows.flatMap(({ label, when, ahead }) => {
    if (o.plain) return block(`${label}: ${when}, ${ahead}.`, o.width);
    const name = truncateEnd(label, labelWidth);
    const gap = ' '.repeat(labelWidth - displayWidth(name) + 2);
    return [[seg(name), seg(`${gap}${when}  `), seg(ahead, 'muted')]];
  });
  if (o.now - card.at <= STALE_MS) return drawn;
  return [...drawn, ...block(`Times from ${fetchedAt(card.at, o.now)}`, o.width, 'faint')];
}

// ── graph ───────────────────────────────────────────────────────────────────

/** The curves drawn, or what they do in sentences for a screen reader and where there is no room to draw. */
function graphLines(card: GraphCard, o: CardOptions): CardLine[] {
  const title = block(`Graph of ${card.formulas.join('; ')}.`, o.width);
  try {
    const formulas = card.formulas.map(compileFormula);
    const drawing = o.plain ? undefined : graphDrawing(card, formulas, o.width);
    return drawing ?? [...title, ...graphSentences(formulas, card.x, card.y).flatMap((text) => block(text, o.width))];
  } catch {
    // Only for a card the reader would refuse, with a formula that can't be read.
    return title;
  }
}

// ── the card ────────────────────────────────────────────────────────────────

function drawnLines(card: CardDisplay, o: CardOptions): CardLine[] {
  switch (card.kind) {
    case 'table':
      return tableLines(card, o);
    case 'calc':
      return calcLines(card, o);
    case 'page':
      return pageLines(card, o);
    case 'list':
      return listLines(card, o);
    case 'matches':
      return matchesLines(card, o);
    case 'problems':
      return problemsLines(card, o);
    case 'json':
      return jsonLines(card, o);
    case 'clock':
      return clockLines(card, o);
    case 'graph':
      return graphLines(card, o);
  }
}

/** The terminal's card for a value already checked by readCardDisplay, as lines no wider than `width`. */
export function cardLines(card: CardDisplay, opts: CardOptions): CardLine[] {
  const o = { ...opts, width: Math.max(1, opts.width) };
  return drawnLines(card, o).map((line) => cutLine(line, o.width));
}

/**
 * The card a tool row draws, or undefined for none. It is read again here, so a result replayed from a saved
 * conversation is checked like a live one. A failed call has only its compiler problems, and a detail card shows only
 * in the expanded view, so that a long turn of work is not buried in them.
 */
export function terminalCard(
  result: Pick<ToolResult, 'card' | 'isError'>,
  toolName: string,
  expanded: boolean,
): CardDisplay | undefined {
  const card = readCardDisplay(result.card);
  if (!card || (result.isError && !cardSurvivesFailure(card))) return undefined;
  return expanded || cardPlacement(card, toolName) === 'answer' ? card : undefined;
}
