import type { MethodResult } from '../../src/engine/protocol/results';
import { firstCharacters, visibleText } from '../../src/interaction/text';
import { addDays, addMonths, dayIn, dayNumber, dayOfMonth, daysIn, monthOf } from '../../src/money/dates';
import { largest, smallest } from '../../src/money/extremes';
import type { Compared, Overview } from '../../src/money/figures';
import {
  type Account,
  type AccountKind,
  DEFAULT_LAYOUT,
  type FollowedFund,
  isOwed,
  type Portfolio,
  type TypedHolding,
  type WidgetId,
  type WidgetPlace,
} from '../../src/money/types';
import { countOf } from '../../src/util/count';
import { type Extent, roundStep, yOn } from './chart';

/**
 * What the Money page (views/Money*.tsx) writes and draws, worked out from the engine's answer alone, so a test can
 * read a widget without rendering it. Amounts are whole cents until they are written, and days are `YYYY-MM-DD` text,
 * placed by the calendar and never through the clock's time zone.
 */

export type MoneyReply = MethodResult<'money.overview'>;

/**
 * The Overview with the day it was asked for: on the last day of a month that alone tells whether the month is over.
 */
export interface Shown extends Overview {
  today: string;
}

export interface DayValue {
  on: string;
  cents: number;
}

// ── amounts ─────────────────────────────────────────────────────────────────

const formats = new Map<string, Intl.NumberFormat>();

/** One formatter for each way of writing: making one is slow, and a table writes hundreds of amounts. */
function formatOf(currency: string, options: Intl.NumberFormatOptions): Intl.NumberFormat {
  const key = JSON.stringify([currency, options]);
  const known = formats.get(key);
  if (known) return known;
  const made = new Intl.NumberFormat('en-US', {
    style: 'currency',
    currency,
    // The page has one currency, so its own sign is enough: $ and not CA$.
    currencyDisplay: 'narrowSymbol',
    ...options,
  });
  formats.set(key, made);
  return made;
}

/** How many decimals the page writes: none for a currency without cents (JPY), and never more than cents. */
const decimalsOf = (currency: string): number =>
  Math.min(2, formatOf(currency, {}).resolvedOptions().maximumFractionDigits ?? 2);

/** Cents as money: `short` in whole units, `sign` with a plus on what is above zero. */
export function money(cents: number, currency: string, { short = false, sign = false } = {}): string {
  const digits = short ? 0 : decimalsOf(currency);
  return formatOf(currency, {
    minimumFractionDigits: digits,
    maximumFractionDigits: digits,
    // `negative` writes no minus on what rounds to zero.
    signDisplay: sign ? 'exceptZero' : 'negative',
  }).format(cents / 100);
}

/** The currency's own sign, as `money` writes it. */
const signOf = (currency: string): string =>
  formatOf(currency, {})
    .formatToParts(0)
    .find((part) => part.type === 'currency')?.value ?? currency;

/** Groups of three digits with a space or an apostrophe between them, as some countries write thousands. */
const SPACED_GROUPS = /^-?\d{1,3}(?:[\s'’]\d{3})+(?:[.,]\d{1,2})?$/;
const WITH_POINT = /^(-?)(\d{1,3}(?:,\d{3})+|\d+)(?:\.(\d{1,2}))?$/;
const WITH_COMMA = /^(-?)(\d{1,3}(?:\.\d{3})+|\d+),(\d{1,2})$/;

/**
 * The cents of an amount someone typed, or undefined when it could mean two things (1.234), is in another currency or
 * is no amount. `1,234` is a thousand and more, as the page itself writes it. `12 50` could be 12.50 or 1250.
 */
export function parseAmount(text: string, currency: string): number | undefined {
  const alone = text
    .replace('−', '-')
    .replace(signOf(currency).trim(), '')
    .replace(currency, '')
    .trim()
    .replace(/^-\s+/, '-');
  const bare = SPACED_GROUPS.test(alone) ? alone.replace(/[\s'’]/g, '') : alone;
  const [, minus, whole, decimals = ''] = WITH_POINT.exec(bare) ?? WITH_COMMA.exec(bare) ?? [];
  if (whole === undefined) return undefined;
  if (Number(decimals) > 0 && decimalsOf(currency) === 0) return undefined;
  const cents = Number(whole.replace(/[.,]/g, '')) * 100 + Number(decimals.padEnd(2, '0'));
  return minus && cents ? -cents : cents;
}

/** What a field that could not be read as an amount says. */
export const amountHelp = (currency: string): string =>
  `Write the amount like ${decimalsOf(currency) === 0 ? '1234' : '1234.56'}.`;

/** A typed balance as it is stored: what is owed counts against your net worth. The 0 is never -0. */
export const storedBalance = (kind: AccountKind, cents: number): number => (isOwed(kind) && cents ? -cents : cents);

/** A stored balance as its field shows it. */
export const typedBalance = (kind: AccountKind, cents: number, currency: string): string =>
  typedAmount(storedBalance(kind, cents), currency);

/** An amount as its field shows it, which `parseAmount` reads back. */
export const typedAmount = (cents: number, currency: string): string => (cents / 100).toFixed(decimalsOf(currency));

/**
 * What the field for the total paid says under it. Once both figures are there it gives the price of one, which looks
 * wrong at once when that was typed in place of the total.
 */
export function paidHelp(units: string, costCents: number | undefined, currency: string): string {
  const count = Number(units.trim() || Number.NaN);
  if (!(count > 0) || costCents === undefined || costCents < 0)
    return `For all of them together, in ${currency}. Not the price of one.`;
  const each = costCents / count;
  // An amount too small to show would read as nothing paid.
  if (!Number.isFinite(each) || (each > 0 && each < 1)) return `For all of them together, in ${currency}.`;
  return `For all of them together. That is ${money(each, currency)} each.`;
}

/** What the field for the total paid into a fund without a ticker says under it. */
export const paidInHelp = (currency: string): string =>
  `All you put into it, in ${currency}. Not what it is worth now.`;

export const KIND_NAMES: Record<AccountKind, string> = {
  checking: 'Checking',
  savings: 'Savings',
  card: 'Credit card',
  cash: 'Cash',
  loan: 'Loan',
  property: 'Property',
  investment: 'Investments',
};

/** How much of a bank's or an owner's name the page shows: a bank can write 500 characters. */
const NAME_CHARS = 80;

/** A name on one line, without what can't be seen, cut when it is very long. */
export function shownName(text: string): string {
  const line = visibleText(text).replace(/\s+/g, ' ').trim();
  const start = firstCharacters(line, NAME_CHARS);
  return start.length < line.length ? `${start}…` : line;
}

const percent = (share: number): string => `${Math.round(share * 100).toLocaleString('en-US')}%`;

/** A part of a whole in percent; undefined when refunds leave no whole to be a part of. */
const shareOf = (part: number, whole: number): string | undefined =>
  whole > 0 && part <= whole ? percent(part / whole) : undefined;

const sumOf = (parts: readonly { cents: number }[]): number => parts.reduce((sum, { cents }) => sum + cents, 0);

// ── days and months ─────────────────────────────────────────────────────────

const dateFormats = new Map<string, Intl.DateTimeFormat>();

/** A day in words. Read and written in UTC, so no time zone can move it. */
function dayWords(on: string, options: Intl.DateTimeFormatOptions): string {
  const key = JSON.stringify(options);
  const format = dateFormats.get(key) ?? new Intl.DateTimeFormat('en-GB', { ...options, timeZone: 'UTC' });
  dateFormats.set(key, format);
  return format.format(new Date(`${on}T00:00:00Z`));
}

/** "December 2026" */
export const monthTitle = (month: string): string => dayWords(`${month}-01`, { month: 'long', year: 'numeric' });
/** "December" */
export const monthName = (month: string): string => dayWords(`${month}-01`, { month: 'long' });
/** "Dec", three letters for every month: British English would write "Sept". */
export const monthShort = (month: string): string => monthName(month).slice(0, 3);
/** "22 Dec 2026" */
export const dayText = (on: string): string => dayWords(on, { day: 'numeric', month: 'short', year: 'numeric' });
/** "22 December 2026" */
export const dayLong = (on: string): string => dayWords(on, { day: 'numeric', month: 'long', year: 'numeric' });
/** "22 December" */
const dayAndMonth = (on: string): string => dayWords(on, { day: 'numeric', month: 'long' });
/** "Fri 1 Jan" */
export const weekdayText = (on: string): string =>
  dayWords(on, { weekday: 'short', day: 'numeric', month: 'short' }).replace(',', '');

/**
 * Whether the month shown is still going on, as it is on its last day: the engine compares days with days until then.
 */
export const isUnderWay = (o: Pick<Shown, 'month' | 'today'>): boolean => o.month === monthOf(o.today);

/** How many days are left after today in the month shown; 0 when it is over. */
export const daysLeft = (o: Pick<Overview, 'month' | 'days'>): number => daysIn(o.month) - o.days.length;

// ── geometry ────────────────────────────────────────────────────────────────

/** The most of its column that a bar takes, and the most pixels. */
const BAR_SHARE = 0.6;
const BAR_PX = 24;

/**
 * A bar for each value, in columns of one width over a box `w` by `h`: up from the zero line for what is above zero and
 * down for what is below. The scale is the values' own unless one is given, and always has zero in it.
 */
export function barsAround(
  values: number[],
  w: number,
  h: number,
  scale?: Extent,
): { x: number; y: number; w: number; h: number }[] {
  const y = yOn(scale ?? { lo: smallest([0, ...values]), hi: largest([0, ...values]) }, h);
  const zero = y(0);
  const column = w / values.length;
  const width = Math.min(BAR_PX, column * BAR_SHARE);
  return values.map((value, i) => ({
    x: column * i + (column - width) / 2,
    y: Math.min(zero, y(value)),
    w: width,
    h: Math.abs(y(value) - zero),
  }));
}

/**
 * The cash flow's bars: money in above the zero line and money out below it. A month in which more came back than went
 * out has no bar, since it would stand upside down; its readout has the figure.
 */
export function cashFlowBars(months: Overview['months'], w: number, h: number, scale: Extent) {
  return {
    ins: barsAround(
      months.map((m) => Math.max(0, m.in)),
      w,
      h,
      scale,
    ),
    outs: barsAround(
      months.map((m) => Math.min(0, -m.out)),
      w,
      h,
      scale,
    ),
    zero: yOn(scale, h)(0),
  };
}

const rounded = (n: number) => Math.round(n * 10) / 10;

/**
 * A smooth path through points at any spacing: a monotone cubic (Fritsch and Carlson, with Butland's mean of the two
 * slopes at a point), so between two points it never goes above the higher or below the lower. One point is a dot,
 * under a round line cap.
 */
export function smoothPath(points: { x: number; y: number }[]): string {
  if (points.length === 0) return '';
  const start = `M${rounded(points[0].x)} ${rounded(points[0].y)}`;
  if (points.length === 1) return `${start}h0`;
  const widths = points.slice(1).map((p, i) => p.x - points[i].x);
  const slopes = points.slice(1).map((p, i) => (widths[i] > 0 ? (p.y - points[i].y) / widths[i] : 0));
  const tangents = points.map((_, i) => {
    const [before, after] = [slopes[i - 1], slopes[i]];
    if (before === undefined) return after;
    if (after === undefined) return before;
    if (before * after <= 0) return 0;
    const [near, far] = [widths[i] * 2 + widths[i - 1], widths[i] + widths[i - 1] * 2];
    return (near + far) / (near / before + far / after);
  });
  const curves = points.slice(1).map((to, i) => {
    const from = points[i];
    const third = widths[i] / 3;
    const controls = [
      [from.x + third, from.y + tangents[i] * third],
      [to.x - third, to.y - tangents[i + 1] * third],
      [to.x, to.y],
    ];
    return `C${controls.map((c) => c.map(rounded).join(' ')).join(' ')}`;
  });
  return start + curves.join('');
}

/** A value axis: its ends, and the round amounts ruled across it. */
export interface Axis extends Extent {
  ticks: { cents: number; label: string }[];
}

/** From here on, in cents, an axis writes thousands as K and millions as M. */
const COMPACT_FROM = 1_000_000;

/**
 * An axis around `values` that starts and ends on a round amount. Equal values and none get a height too. An amount
 * below zero is written with its sign unless `unsigned`, for a chart that says above and below in another way.
 */
export function axisOf(
  values: readonly number[],
  currency: string,
  { fromZero = false, unsigned = false, lines = 3 } = {},
): Axis {
  const all = fromZero || values.length === 0 ? [0, ...values] : values;
  let [lo, hi] = [smallest(all), largest(all)];
  if (lo === hi) {
    const room = Math.max(100, Math.abs(lo) / 10);
    if (!fromZero || lo < 0) lo -= room;
    if (!fromZero || hi >= 0) hi += room;
  }
  const step = roundStep((hi - lo) / lines);
  const [first, last] = [Math.floor(lo / step), Math.ceil(hi / step)];
  const amounts = Array.from({ length: last - first + 1 }, (_, i) => (first + i) * step);
  const isCompact = Math.max(Math.abs(first), Math.abs(last)) * step >= COMPACT_FROM;
  const format = formatOf(currency, {
    ...(isCompact ? { notation: 'compact' as const } : {}),
    minimumFractionDigits: 0,
    maximumFractionDigits: 2,
    signDisplay: unsigned ? 'never' : 'negative',
  });
  return {
    lo: first * step,
    hi: last * step,
    ticks: amounts.map((cents) => ({ cents, label: format.format(cents / 100) })),
  };
}

/**
 * The room an axis's labels take beside the plot, with a gap. In their 11px face a figure is about 6.7px wide, and £, K
 * and M are up to 9.5px.
 */
export const axisRoom = (axis: Axis): number =>
  Math.ceil(
    largest(axis.ticks.map(({ label }) => label.length * 6.7 + (label.match(/[^\d.,-]/g)?.length ?? 0) * 2.8)),
  ) + 10;

/** The mark a key moves the readout to, in marks that stand `perRow` to a row; undefined for a key that is not its. */
export function movedMark(key: string, from: number, count: number, perRow = 1): number | undefined {
  const to = {
    ArrowLeft: from - 1,
    ArrowRight: from + 1,
    ArrowUp: from - perRow,
    ArrowDown: from + perRow,
    Home: 0,
    End: count - 1,
  }[key];
  return to === undefined ? undefined : Math.min(count - 1, Math.max(0, to));
}

/** How many columns of widgets fit the page's width. */
export function gridColumns(width: number): 1 | 2 | 4 {
  if (width >= 860) return 4;
  return width >= 560 ? 2 : 1;
}

// ── net worth ───────────────────────────────────────────────────────────────

export type NetWorthRange = '3M' | '6M' | '1Y' | 'All';

/** For each range: how many months it goes back, and the days from one point to the next; else one point a month. */
const RANGES: Record<NetWorthRange, { months?: number; every?: number }> = {
  '3M': { months: 3, every: 7 },
  '6M': { months: 6, every: 14 },
  '1Y': { months: 12 },
  All: {},
};

export const NET_WORTH_RANGES: readonly { key: NetWorthRange; label: string; said: string }[] = [
  { key: '3M', label: '3M', said: '3 months' },
  { key: '6M', label: '6M', said: '6 months' },
  { key: '1Y', label: '1Y', said: '1 year' },
  { key: 'All', label: 'All', said: 'All of it' },
];

/**
 * The points a line of net worth is drawn through: the first and the newest day of the range, and between them the last
 * known day of each month, or of each 7 or 14 days counted back from the newest. Every day would draw paydays as
 * stairs.
 */
export function netWorthPoints(all: DayValue[], range: NetWorthRange): DayValue[] {
  const newest = all.at(-1);
  if (!newest) return [];
  const { months, every } = RANGES[range];
  const start = months === undefined ? '' : dayIn(addMonths(monthOf(newest.on), -months), dayOfMonth(newest.on));
  const shown = all.filter(({ on }) => on >= start);
  const end = dayNumber(newest.on);
  const partOf = ({ on }: DayValue) => (every ? Math.floor((end - dayNumber(on)) / every) : monthOf(on));
  return shown.filter((point, i) => {
    const next = shown[i + 1];
    return i === 0 || !next || partOf(next) !== partOf(point);
  });
}

/** A sentence about each account that began to count by its holdings after the first of `points`. */
export function joinedOver(o: Overview, points: DayValue[]): string[] {
  const [first, last] = [points[0], points.at(-1)];
  const joined = first && last ? o.joined.filter(({ on }) => on > first.on && on <= last.on) : [];
  const names = new Map(o.accounts.map((a) => [a.id, shownName(a.name)]));
  return joined.map(({ accountId, on, cents, hadBalance }) => {
    const size = money(Math.abs(cents), o.currency);
    const how = hadBalance
      ? `counts by its holdings from ${dayText(on)}, ${size} ${cents < 0 ? 'less' : 'more'} than its balance`
      : `counts from ${dayText(on)}, with ${money(cents, o.currency)}`;
    return `${names.get(accountId)} ${how}, which is part of the change.`;
  });
}

/**
 * The points in the runs a line joins. It is left open over a stretch without any known day that is longer than the
 * points stand apart: a line across it would draw figures nobody knows. `known` is every known day.
 */
export function lineRuns(points: DayValue[], known: DayValue[], range: NetWorthRange): DayValue[][] {
  const longest = RANGES[range].every ?? 31;
  const breaks = known.flatMap(({ on }, i) =>
    i > 0 && dayNumber(on) - dayNumber(known[i - 1].on) > longest ? [on] : [],
  );
  const runs: DayValue[][] = [];
  let part = -1;
  for (const point of points) {
    const at = breaks.filter((on) => on <= point.on).length;
    if (at !== part) runs.push([]);
    part = at;
    runs.at(-1)?.push(point);
  }
  return runs;
}

/** How far along the time from the first to the last each day stands, from 0 to 1. One day stands at the end. */
export function placesByDay(days: readonly string[]): number[] {
  if (days.length === 0) return [];
  const [first, last] = [dayNumber(days[0]), dayNumber(days[days.length - 1])];
  return days.map((on) => (last > first ? (dayNumber(on) - first) / (last - first) : 1));
}

/** How many months apart the names under a line may stand; whole years above that. */
const MONTH_STEPS = [1, 2, 3, 6, 12];

/**
 * The names of months under a line from one day to another, at most `most`, each at its first day. January is its year.
 */
export function monthTicks(from: string, to: string, most: number): { share: number; label: string }[] {
  const [first, last] = [dayNumber(from), dayNumber(to)];
  const starts: string[] = [];
  for (let month = addMonths(monthOf(from), 1); month <= monthOf(to); month = addMonths(month, 1)) starts.push(month);
  const every = (step: number) =>
    starts.filter((month) => (Number(month.slice(0, 4)) * 12 + Number(month.slice(5)) - 1) % step === 0);
  let step = MONTH_STEPS.find((s) => every(s).length <= most) ?? 24;
  while (every(step).length > most) step += 12;
  return every(step).map((month) => ({
    share: (dayNumber(`${month}-01`) - first) / (last - first),
    label: month.endsWith('-01') ? month.slice(0, 4) : monthShort(month),
  }));
}

/**
 * The accounts without a balance today: those whose balance can be `typed`, and those that hold something Quail has no
 * price for, where typing one would not help.
 */
export function withoutBalance(o: Overview): { typed: Account[]; unpriced: Account[] } {
  const unpricedIds = new Set(o.investments?.holdings.filter((h) => h.cents === undefined).map((h) => h.accountId));
  const missing = o.accounts.filter((a) => a.balance === undefined);
  return {
    typed: missing.filter((a) => !unpricedIds.has(a.id)),
    unpriced: missing.filter((a) => unpricedIds.has(a.id)),
  };
}

// ── the month's figures ─────────────────────────────────────────────────────

export type StatId = 'in' | 'out' | 'left' | 'rate';

/** A change from the month before: which way, how much, against what, and whether it is good news. */
export interface Change {
  tone: 'up' | 'down' | 'flat';
  text: string;
  when: string;
  isGood?: boolean;
}

/** The days a month is compared with: "1–22 Nov" until it is over, and then the whole month's name. */
function comparedDays(o: Shown): string {
  const before = addMonths(o.month, -1);
  if (!isUnderWay(o)) return monthName(before);
  const last = Math.min(o.days.length, daysIn(before));
  return `${last > 1 ? '1–' : ''}${last} ${monthShort(before)}`;
}

/** The same in a sentence: "in 1–22 Nov", "on 1 Nov" or "in November". */
const whenCompared = (o: Shown): string => `${isUnderWay(o) && o.days.length === 1 ? 'on' : 'in'} ${comparedDays(o)}`;

/** What the categories furthest from usual are held against: the same days of three months, or all of them. */
export function unusualWords(o: Shown): string {
  if (!isUnderWay(o)) return 'Against the average of the 3 months before';
  const days = o.days.length === 1 ? 'day 1' : `days 1–${o.days.length}`;
  return `Against the average of ${days} in the 3 months before`;
}

/** How a tile's figure moved; undefined when nothing was known the month before. */
export function changeOf(id: StatId, o: Shown): Change | undefined {
  const figure: Compared | undefined = o[id];
  if (figure?.before === undefined) return undefined;
  // In whole units, or in whole points of a rate: what the tile shows.
  const moved = Math.round((figure.now - figure.before) * (id === 'rate' ? 100 : 0.01));
  const when = comparedDays(o);
  if (moved === 0) return { tone: 'flat', text: `Same as ${when}`, when: '' };
  const size = Math.abs(moved);
  return {
    tone: moved > 0 ? 'up' : 'down',
    text: id === 'rate' ? countOf(size, 'point') : money(size * 100, o.currency, { short: true }),
    when: `vs ${when}`,
    isGood: moved > 0 === (id !== 'out'),
  };
}

const rateOf = (m: Overview['months'][number]): number | undefined => (m.in > 0 ? (m.in - m.out) / m.in : undefined);

const STAT_VALUE: Record<StatId, (m: Overview['months'][number]) => number | undefined> = {
  in: (m) => m.in,
  out: (m) => m.out,
  left: (m) => m.in - m.out,
  rate: rateOf,
};

/** The figure of a tile, or a month's in its readout. */
export const statText = (id: StatId, value: number | undefined, currency: string, short = false): string => {
  if (value === undefined) return 'No income';
  return id === 'rate' ? percent(value) : money(value, currency, { short });
};

/**
 * Whether anything is known of a month: a zero before the first record would only mean that nothing is. Every widget,
 * readout, table and summary asks here; a month after the first record is known, also with nothing in it.
 */
export const isKnown = ({ knownFrom }: Overview, month: string): boolean =>
  knownFrom !== undefined && month >= monthOf(knownFrom);

const knownMonths = (o: Overview): Overview['months'] => o.months.filter((m) => isKnown(o, m.month));

/** The widgets about the month shown. The others are about today. */
const ABOUT_THE_MONTH = new Set<WidgetId>([
  'in',
  'out',
  'left',
  'rate',
  'cashflow',
  'pace',
  'categories',
  'budgets',
  'calendar',
  'merchants',
  'unusual',
]);

/** Whether a widget is about a month that nothing is known of, and so has no figure to show. */
export const isUnknown = (id: WidgetId, o: Overview): boolean => ABOUT_THE_MONTH.has(id) && !isKnown(o, o.month);

/** What such a widget says instead. */
export const unknownText = (o: Overview): string => `Nothing is known of ${monthTitle(o.month)} yet.`;

/** The whole months a tile's line is drawn through. A month without income has no rate. */
export function sparkOf(id: StatId, o: Shown): { month: string; value?: number }[] {
  const over = knownMonths(o).filter((m) => m.month !== o.month || !isUnderWay(o));
  return over.map((m) => {
    const value = STAT_VALUE[id](m);
    return { month: m.month, ...(value !== undefined && { value }) };
  });
}

/** How the month's running total compares: an amount to stand out, and the rest of the sentence. */
export function paceWords(o: Shown): { amount?: string; rest: string } {
  const short = (cents: number) => money(cents, o.currency, { short: true });
  if (o.out.before === undefined)
    return { amount: short(o.out.now), rest: isUnderWay(o) ? 'spent so far' : `spent in ${monthName(o.month)}` };
  const more = o.out.now - o.out.before;
  const when = whenCompared(o);
  if (Math.round(more / 100) === 0) return { rest: `The same as ${when}` };
  return { amount: short(Math.abs(more)), rest: `${more > 0 ? 'more' : 'less'} than ${when}` };
}

/** A budget that is this full says so before it is over. */
const NEAR = 0.85;

/** How full a budget's bar is, from 0 to 1, and what is left of it or by how much it is over. */
export function meter(
  spent: number,
  limit: number,
  currency: string,
): { share: number; over: boolean; near: boolean; words: string } {
  const over = spent > limit;
  const share = over ? 1 : limit > 0 ? Math.max(0, spent) / limit : 0;
  const words = `${money(Math.abs(limit - spent), currency)} ${over ? 'over' : 'left'}`;
  return { share, over, near: !over && share > NEAR, words };
}

type Step = 0 | 1 | 2 | 3 | 4 | 5;

/**
 * A cell for each day of the month, in weeks from Monday; rows and columns count from 1. The step is the fifth of the
 * days with spending that the day is in: against the largest amount, the day the rent goes would leave all others pale.
 */
export function calendarCells(
  days: DayValue[],
  month: string,
): { on: string; row: number; column: number; step: Step }[] {
  const centsOn = new Map(days.map((d) => [d.on, d.cents]));
  const spent = days.map((d) => d.cents).filter((cents) => cents > 0);
  const stepOf = (cents: number) =>
    (cents > 0 ? Math.ceil((spent.filter((other) => other <= cents).length / spent.length) * 5) : 0) as Step;
  // Day 0 is Thursday 1 January 1970.
  const before = (dayNumber(`${month}-01`) + 3) % 7;
  return Array.from({ length: daysIn(month) }, (_, i) => {
    const on = dayIn(month, i + 1);
    const place = before + i;
    return { on, row: Math.floor(place / 7) + 1, column: (place % 7) + 1, step: stepOf(centsOn.get(on) ?? 0) };
  });
}

// ── ranked bars ─────────────────────────────────────────────────────────────

/** A row of a bar chart: its name, the bar's length from 0 to 1, the amount beside it and its readout. */
export interface BarRow {
  key: string;
  name: string;
  size: number;
  amount: string;
  /** What the readout says under the name. */
  about: string[];
}

/** Where the money went, or who got it: the largest first, each with its share of all that was spent. */
export function rankedRows(id: 'categories' | 'merchants', o: Overview): BarRow[] {
  const parts =
    id === 'categories'
      ? o.categories.map((c) => ({ key: c.category, cents: c.cents }))
      : o.merchants.map((m) => ({ key: m.merchant, cents: m.cents }));
  const [spent, most] = [sumOf(o.categories), parts[0]?.cents ?? 0];
  return parts.map(({ key, cents }) => {
    const share = shareOf(cents, spent);
    return {
      key,
      name: shownName(key),
      size: cents / most,
      amount: money(cents, o.currency, { short: true }),
      about: [money(cents, o.currency), ...(share ? [`${share} of spending`] : [])],
    };
  });
}

/** The categories furthest from their usual spending. A size below zero is less than usual. */
export function unusualRows(o: Overview): BarRow[] {
  const most = largest(o.unusual.map((u) => Math.abs(u.cents - u.usual)));
  return o.unusual.map(({ category, cents, usual }) => ({
    key: category,
    name: category,
    size: most > 0 ? (cents - usual) / most : 0,
    amount: money(cents - usual, o.currency, { short: true, sign: true }),
    about: [`${money(cents, o.currency)} in ${monthName(o.month)}`, `${money(usual, o.currency)} usually`],
  }));
}

/** How many colours tell holdings apart. */
const HOLDING_COLOURS = 8;

/** What each holding with a price is of the whole, largest first. Those past the last colour are one part. */
export function holdingShares({ holdings }: Portfolio): { key: string; name: string; cents: number; share: number }[] {
  const priced = holdings
    .flatMap((h) => (h.cents === undefined ? [] : [{ key: String(h.id), name: shownName(h.name), cents: h.cents }]))
    .sort((a, b) => b.cents - a.cents);
  const rest = priced.length > HOLDING_COLOURS ? priced.slice(HOLDING_COLOURS - 1) : [];
  const parts = rest.length
    ? [...priced.slice(0, HOLDING_COLOURS - 1), { key: 'others', name: `${rest.length} others`, cents: sumOf(rest) }]
    : priced;
  const all = sumOf(parts);
  return parts.map((part) => ({ ...part, share: all > 0 ? part.cents / all : 0 }));
}

type Held = Portfolio['holdings'][number];

/**
 * What the other fee of a fund without a ticker costs or saves in a year, by what it is worth now. Undefined when both
 * fees are the same.
 */
export function feeCostText({ symbol, cents, fund }: Pick<Held, 'symbol' | 'cents' | 'fund'>, currency: string) {
  if (!fund) return undefined;
  const difference = Number(fund.fee) - Number(fund.followedFee);
  if (difference === 0) return undefined;
  const cost = ((cents ?? fund.balanceCents) * Math.abs(difference)) / 100;
  // In whole units a small cost would read as none.
  const size =
    cost < 100
      ? `less than ${money(100, currency, { short: true })}`
      : `about ${money(cost, currency, { short: true })}`;
  return difference > 0
    ? `fee costs ${size} a year more than ${symbol}`
    : `fee saves ${size} a year compared with ${symbol}`;
}

/** What is typed in the form for an investment. What was typed for the one kind stays while the other is chosen. */
export interface HoldingDraft {
  kind: 'ticker' | 'fund';
  symbol: string;
  units: string;
  name: string;
  /** The symbol or name of the public fund that one without a ticker follows. */
  follows: string;
  balance: string;
  on: string;
  fee: string;
  followedFee: string;
  cost: string;
  accountId?: number;
}

/** The form as it opens, for `h` or for a new one. A balance that is seen by day is from the last close: yesterday's. */
export function draftOf(h: Held | undefined, currency: string, today: string, accountId?: number): HoldingDraft {
  const fund = h?.fund;
  return {
    kind: fund ? 'fund' : 'ticker',
    symbol: fund ? '' : (h?.symbol ?? ''),
    units: h?.units ?? '',
    name: fund?.name ?? '',
    follows: fund ? h.symbol : '',
    balance: fund ? typedAmount(fund.balanceCents, currency) : '',
    on: fund?.on ?? addDays(today, -1),
    fee: fund?.fee ?? '',
    followedFee: fund?.followedFee ?? '',
    cost: h ? typedAmount(h.costCents, currency) : '',
    accountId: h?.accountId ?? accountId,
  };
}

/**
 * The day to offer for a fund's balance. One typed anew over a saved one is from a new statement, so it gets yesterday:
 * with the old day, what the fund gained since would count twice.
 */
export function balanceDay(fund: FollowedFund | undefined, balance: string, currency: string, today: string): string {
  const yesterday = addDays(today, -1);
  if (!fund) return yesterday;
  const isSame = parseAmount(balance, currency) === fund.balanceCents;
  return isSame || fund.on > yesterday ? fund.on : yesterday;
}

type Typed<T> = T | { problem: string };

/** What the total paid and the account come to, which both kinds have. */
function typedCost(
  { cost, accountId }: HoldingDraft,
  currency: string,
): Typed<{ costCents: number; accountId: number }> {
  const costCents = parseAmount(cost, currency);
  if (cost.trim() === '') return { problem: 'Type the total you paid.' };
  if (costCents === undefined) return { problem: amountHelp(currency) };
  if (costCents < 0) return { problem: 'The total you paid can’t be below zero.' };
  if (accountId === undefined) return { problem: 'Choose the account it is in.' };
  return { costCents, accountId };
}

/** A fee without the percent sign, which its field's name has already. */
const bareFee = (text: string): string => text.replace(/%\s*$/, '').trim();

function typedFund(draft: HoldingDraft, currency: string): Typed<{ holding: TypedHolding }> {
  const [name, symbol] = [draft.name.trim(), draft.follows.trim()];
  const [fee, followedFee] = [bareFee(draft.fee), bareFee(draft.followedFee)];
  const balanceCents = parseAmount(draft.balance, currency);
  if (name === '') return { problem: 'Type the name of the fund.' };
  if (symbol === '') return { problem: 'Type the fund it follows, like FXAIX.' };
  if (draft.balance.trim() === '') return { problem: 'Type the balance.' };
  if (balanceCents === undefined) return { problem: amountHelp(currency) };
  const paid = typedCost(draft, currency);
  if ('problem' in paid) return paid;
  if (fee === '') return { problem: 'Type its fee. Type 0 if it has none.' };
  if (followedFee === '') return { problem: 'Type the fee of the fund it follows. Type 0 if it has none.' };
  return { holding: { ...paid, symbol, fund: { name, balanceCents, on: draft.on, fee, followedFee } } };
}

/** The holding that was typed, or what is wrong with it, in a sentence. The engine checks the rest. */
export function typedHolding(draft: HoldingDraft, currency: string): Typed<{ holding: TypedHolding }> {
  if (draft.kind === 'fund') return typedFund(draft, currency);
  const [symbol, units] = [draft.symbol.trim(), draft.units.trim()];
  if (symbol === '') return { problem: 'Type a ticker symbol, like AAPL, or a name.' };
  if (units === '') return { problem: 'Type how many you own.' };
  const paid = typedCost(draft, currency);
  return 'problem' in paid ? paid : { holding: { ...paid, symbol, units } };
}

/** What a bill that rose usually takes, for the row it is on. That is the middle of its charges, not the last one. */
export const roseText = (bill: Overview['upcoming'][number], currency: string): string | undefined =>
  bill.roseFrom === undefined ? undefined : `usually ${money(bill.roseFrom, currency)}`;

// ── every widget as a table and in words ────────────────────────────────────

export const WIDGET_NAMES: Record<WidgetId, string> = {
  networth: 'Net worth',
  in: 'Money in',
  out: 'Money out',
  left: 'Left over',
  rate: 'Savings rate',
  cashflow: 'Cash flow',
  pace: 'Spending pace',
  categories: 'Where it went',
  budgets: 'Budgets',
  upcoming: 'Coming up',
  calendar: 'Day by day',
  merchants: 'Top merchants',
  unusual: 'Out of the ordinary',
  accounts: 'Accounts',
  investments: 'Investments',
};

type Table = { head: string[]; rows: string[][] };

const statTable =
  (id: StatId) =>
  (o: Overview): Table => ({
    head: ['Month', WIDGET_NAMES[id]],
    rows: knownMonths(o).map((m) => [monthTitle(m.month), statText(id, STAT_VALUE[id](m), o.currency)]),
  });

const rankedTable =
  (id: 'categories' | 'merchants', name: string) =>
  (o: Overview): Table => ({
    head: [name, 'Spent', 'Share'],
    rows: (id === 'categories' ? o.categories : o.merchants).map((row) => [
      shownName('category' in row ? row.category : row.merchant),
      money(row.cents, o.currency),
      shareOf(row.cents, sumOf(o.categories)) ?? '',
    ]),
  });

const TABLES: Record<WidgetId, (o: Overview) => Table> = {
  networth: (o) => ({
    head: ['Date', 'Net worth'],
    rows: o.netWorth.map((p) => [dayText(p.on), money(p.cents, o.currency)]),
  }),
  in: statTable('in'),
  out: statTable('out'),
  left: statTable('left'),
  rate: statTable('rate'),
  cashflow: (o) => ({
    head: ['Month', 'In', 'Out', 'Left over'],
    rows: knownMonths(o).map((m) => [
      monthTitle(m.month),
      ...[m.in, m.out, m.in - m.out].map((cents) => money(cents, o.currency)),
    ]),
  }),
  pace: (o) => {
    const { now, before } = o.pace;
    const cell = (cents: number | undefined) => (cents === undefined ? '' : money(cents, o.currency));
    const isCompared = before.length > 0;
    return {
      head: ['Day', monthName(o.month), ...(isCompared ? [monthName(addMonths(o.month, -1))] : [])],
      rows: Array.from({ length: Math.max(now.length, before.length) }, (_, i) => [
        String(i + 1),
        cell(now[i]),
        ...(isCompared ? [cell(before[i])] : []),
      ]),
    };
  },
  categories: rankedTable('categories', 'Category'),
  merchants: rankedTable('merchants', 'Merchant'),
  budgets: (o) => ({
    head: ['Category', 'Spent', 'Limit', 'Left'],
    rows: o.budgets.map((b) => [
      b.category,
      money(b.spent, o.currency),
      money(b.limit, o.currency),
      meter(b.spent, b.limit, o.currency).words,
    ]),
  }),
  upcoming: (o) => ({
    head: ['Bill', 'Expected', 'Amount'],
    rows: o.upcoming.map((bill) => [shownName(bill.merchant), dayText(bill.on), money(bill.cents, o.currency)]),
  }),
  calendar: (o) => ({
    head: ['Day', 'Spent'],
    rows: o.days.map((d) => [dayAndMonth(d.on), money(d.cents, o.currency)]),
  }),
  unusual: (o) => ({
    head: ['Category', monthName(o.month), 'Usually'],
    rows: o.unusual.map((u) => [u.category, money(u.cents, o.currency), money(u.usual, o.currency)]),
  }),
  accounts: (o) => ({
    head: ['Account', 'Balance', 'Last known'],
    rows: o.accounts.map(({ name, balance }) => [
      shownName(name),
      balance ? money(balance.cents, o.currency) : 'Not known',
      balance ? dayText(balance.on) : '',
    ]),
  }),
  investments: (o) => ({
    head: ['Holding', 'Value', 'Paid', 'Gain'],
    rows: (o.investments?.holdings ?? []).map((h) => [
      shownName(h.name),
      h.cents === undefined ? 'No price' : money(h.cents, o.currency),
      money(h.costCents, o.currency),
      h.cents === undefined ? '' : money(h.cents - h.costCents, o.currency, { sign: true }),
    ]),
  }),
};

/** What a widget shows as a table, with exact figures. For net worth that is every point of `o.netWorth`. */
export function tableOf(id: WidgetId, o: Overview): Table {
  const table = TABLES[id](o);
  return isUnknown(id, o) ? { ...table, rows: [] } : table;
}

/** A chart in a sentence, for whoever can't see it; '' for a widget whose words say it all, or with nothing to draw. */
export function summaryOf(id: WidgetId, o: Shown): string {
  if (isUnknown(id, o)) return '';
  const exact = (cents: number) => money(cents, o.currency);
  switch (id) {
    case 'networth': {
      const [first, last] = [o.netWorth[0], o.netWorth.at(-1)];
      if (!first || !last || first === last) return '';
      const moved = `From ${exact(first.cents)} on ${dayText(first.on)} to ${exact(last.cents)} on ${dayText(last.on)}.`;
      return [moved, ...joinedOver(o, o.netWorth)].join(' ');
    }
    case 'in':
    case 'out':
    case 'left':
    case 'rate': {
      const values = sparkOf(id, o).flatMap((m) => (m.value === undefined ? [] : [m.value]));
      if (values.length < 2) return '';
      const [least, most] = [smallest(values), largest(values)].map((v) => statText(id, v, o.currency));
      return `Between ${least} and ${most} a month over ${values.length} whole months.`;
    }
    case 'cashflow': {
      const months = knownMonths(o);
      if (months.length === 0) return '';
      const [ins, outs] = [months.reduce((s, m) => s + m.in, 0), months.reduce((s, m) => s + m.out, 0)];
      return `${exact(ins)} in and ${exact(outs)} out over ${countOf(months.length, 'month')}.`;
    }
    case 'pace': {
      const compared = o.out.before === undefined ? '' : `, against ${exact(o.out.before)} ${whenCompared(o)}`;
      return o.days.length ? `${exact(o.out.now)} spent by day ${o.days.length}${compared}.` : '';
    }
    case 'categories':
    case 'merchants': {
      const [top] = rankedRows(id, o);
      return top ? `The largest is ${top.name}, ${top.about.join(', ')}.` : '';
    }
    case 'budgets': {
      const over = o.budgets.filter((b) => b.spent > b.limit).length;
      return o.budgets.length ? `${over || 'None'} of ${countOf(o.budgets.length, 'budget')} over the limit.` : '';
    }
    case 'calendar': {
      const spent = o.days.filter((d) => d.cents > 0).sort((a, b) => b.cents - a.cents);
      if (!spent[0]) return '';
      const most = `The most was ${exact(spent[0].cents)} on ${dayAndMonth(spent[0].on)}`;
      return `Something was spent on ${countOf(spent.length, 'day')}. ${most}.`;
    }
    case 'unusual': {
      const [top] = unusualRows(o);
      return top ? `Furthest from usual is ${top.name}: ${top.about.join(', ')}.` : '';
    }
    case 'investments': {
      const [top] = o.investments ? holdingShares(o.investments) : [];
      return top ? `The largest part is ${top.name}, ${percent(top.share)}.` : '';
    }
    case 'upcoming':
    case 'accounts':
      return '';
  }
}

/** One day of the calendar as its readout says it. */
export const dayReadout = (day: string, cents: number | undefined, currency: string): [string, string] => [
  dayAndMonth(day),
  cents === undefined ? 'Still to come' : cents > 0 ? money(cents, currency) : 'Nothing spent',
];

export { percent as percentText };

// ── the layout ──────────────────────────────────────────────────────────────

/** The layout with a widget in the place of another, which moves up by one towards where it came from. */
function placedAt(layout: WidgetPlace[], from: number, to: number): WidgetPlace[] {
  if (from < 0 || to < 0 || to >= layout.length || from === to) return layout;
  const rest = layout.filter((_, i) => i !== from);
  return [...rest.slice(0, to), layout[from], ...rest.slice(to)];
}

const placeOf = (layout: WidgetPlace[], id: WidgetId): number => layout.findIndex((w) => w.id === id);

/** The layout with a widget one place earlier (-1) or later (1); as it was at an end. */
export function movedWidget(layout: WidgetPlace[], id: WidgetId, by: -1 | 1): WidgetPlace[] {
  const from = placeOf(layout, id);
  return placedAt(layout, from, from + by);
}

/** The layout after a widget was dragged onto another: it takes that one's place. */
export const droppedWidget = (layout: WidgetPlace[], id: WidgetId, onto: WidgetId): WidgetPlace[] =>
  placedAt(layout, placeOf(layout, id), placeOf(layout, onto));

/** The widgets that are not on the page, in their first order, for the list to add them back from. */
export const removedWidgets = (layout: WidgetPlace[]): WidgetPlace[] =>
  DEFAULT_LAYOUT.filter((w) => placeOf(layout, w.id) < 0);
