import { describe, expect, it } from 'vitest';
import { addDays } from '../src/money/dates';
import { DEFAULT_LAYOUT, type FollowedFund, type WidgetId } from '../src/money/types';
import { nearestPlace } from '../web/src/chart';
import {
  amountHelp,
  axisOf,
  barsAround,
  calendarCells,
  cashFlowBars,
  changeOf,
  draftOf,
  droppedWidget,
  feeCostText,
  gridColumns,
  holdingShares,
  isKnown,
  joinedOver,
  lineRuns,
  meter,
  money,
  monthTicks,
  movedMark,
  movedWidget,
  netWorthPoints,
  paceWords,
  paidHelp,
  parseAmount,
  placesByDay,
  roseText,
  shownName,
  smoothPath,
  sparkOf,
  storedBalance,
  summaryOf,
  tableOf,
  typedBalance,
  typedHolding,
  unusualWords,
  withoutBalance,
} from '../web/src/money';
import { DATA, FIRST, MONTH, shownFor, TODAY } from './money-page-fixture';

const full = shownFor(DATA);
const first = shownFor(FIRST);

/** Every number in a path, as [x, y] pairs. */
const pairs = (path: string) => {
  const numbers = [...path.matchAll(/-?\d+(?:\.\d+)?/g)].map(Number);
  return Array.from({ length: numbers.length / 2 }, (_, i) => ({ x: numbers[i * 2], y: numbers[i * 2 + 1] }));
};

const days = (from: string, count: number, step = 1) =>
  Array.from({ length: count }, (_, i) => ({ on: addDays(from, i * step), cents: 1000 + i }));

describe('amounts', () => {
  it('writes cents in the currency, whole when short, with a plus when asked', () => {
    expect(money(-123456, 'GBP')).toBe('-£1,234.56');
    expect(money(123456, 'USD', { short: true })).toBe('$1,235');
    expect(money(-40, 'GBP', { short: true })).toBe('£0');
    expect(money(5000, 'EUR', { sign: true })).toBe('+€50.00');
    expect(money(0, 'EUR', { sign: true })).toBe('€0.00');
    expect(money(1_000_000_000_000, 'GBP')).toBe('£10,000,000,000.00');
  });

  it('reads a typed amount only when it can mean one thing', () => {
    const cases: [string, number | undefined][] = [
      ['1234.5', 123450],
      ['£1,234.56', 123456],
      ['-£20', -2000],
      ['1.234,56', 123456],
      ['12,5', 1250],
      ['1,234', 123400],
      ['0', 0],
      ['-0', 0],
      ['1.234', undefined],
      ['12,34,56', undefined],
      ['€20', undefined],
      ['1 234 567,50', 123456750],
      ['1\u202f234', 123400],
      ["1'234.5", 123450],
      ['- £ 20', -2000],
      ['12 50', undefined],
      ['1234 567', undefined],
      ["12'50", undefined],
      ['ten', undefined],
      ['', undefined],
    ];
    for (const [text, cents] of cases) expect(parseAmount(text, 'GBP'), text).toBe(cents);
  });

  it('writes and reads a currency without cents without them', () => {
    expect(money(123400, 'JPY')).toBe('¥1,234');
    expect(typedBalance('card', -123400, 'JPY')).toBe('1234');
    expect(parseAmount('1,234', 'JPY')).toBe(123400);
    expect(parseAmount('12.50', 'JPY')).toBeUndefined();
    expect(amountHelp('JPY')).toBe('Write the amount like 1234.');
    expect(amountHelp('GBP')).toBe('Write the amount like 1234.56.');
  });

  it('keeps what is owed as a negative balance, and shows it as it was typed', () => {
    expect(storedBalance('card', 61240)).toBe(-61240);
    expect(storedBalance('loan', 0)).toBe(0);
    expect(Object.is(storedBalance('card', 0), 0)).toBe(true);
    expect(storedBalance('savings', 500)).toBe(500);
    expect(typedBalance('card', -61240, 'GBP')).toBe('612.40');
    expect(typedBalance('savings', -500, 'GBP')).toBe('-5.00');
  });

  it('shows a name from a statement on one line, cut where it is too long', () => {
    expect(shownName('Corner\u202e Grocer\n')).toBe('Corner Grocer');
    expect(shownName('x'.repeat(500)).length).toBeLessThan(90);
  });
});

describe('bars around zero', () => {
  /** Every bar has numbers, is not upside down, and starts on the zero line. */
  const check = (values: number[]) => {
    const bars = barsAround(values, 120, 90);
    const zeros = bars.map((b, i) => (values[i] > 0 ? b.y + b.h : b.y));
    for (const b of bars) {
      for (const n of Object.values(b)) expect(Number.isFinite(n)).toBe(true);
      expect(b.h).toBeGreaterThanOrEqual(0);
      expect(b.y).toBeGreaterThanOrEqual(0);
      expect(b.y + b.h).toBeLessThanOrEqual(90 + 1e-9);
    }
    for (const zero of zeros) expect(zero).toBeCloseTo(zeros[0]);
    return bars;
  };

  it('all start on the zero line: zeros, one value, only negatives, and both', () => {
    expect(check([0, 0, 0]).every((b) => b.h === 0)).toBe(true);
    expect(check([5])[0].h).toBe(90);
    expect(check([-5, -10]).map((b) => b.y)).toEqual([0, 0]);
    check([10, -20, 0, 5]);
    expect(barsAround([], 120, 90)).toEqual([]);
  });

  it('draws no bar for a month in which refunds were more than the spending', () => {
    const months = [
      { month: '2026-11', in: 0, out: -5000 },
      { month: '2026-12', in: 10000, out: 4000 },
    ];
    const { ins, outs, zero } = cashFlowBars(months, 100, 100, { lo: -10000, hi: 10000 });
    expect(outs[0].h).toBe(0);
    expect(ins[0].h).toBe(0);
    expect(outs[1].y).toBeCloseTo(zero);
    expect(outs[1].h).toBeCloseTo(20);
    expect(ins[1].y + ins[1].h).toBeCloseTo(zero);
  });
});

describe('a budget', () => {
  it('says what is left, or by how much it is over, and never fills past its end', () => {
    expect(meter(0, 0, 'GBP')).toMatchObject({ share: 0, over: false, words: '£0.00 left' });
    expect(meter(31240, 30000, 'GBP')).toMatchObject({ share: 1, over: true, words: '£12.40 over' });
    expect(meter(100, 0, 'GBP')).toMatchObject({ share: 1, over: true, words: '£1.00 over' });
    expect(meter(9000, 10000, 'GBP')).toMatchObject({ over: false, near: true, words: '£10.00 left' });
    expect(meter(5000, 10000, 'GBP')).toMatchObject({ share: 0.5, near: false });
  });
});

describe('the calendar', () => {
  it('starts weeks on Monday, so a month that starts on a Sunday has one day in its first row', () => {
    // 1 November 2026 is a Sunday.
    const cells = calendarCells([], '2026-11');
    expect(cells).toHaveLength(30);
    expect(cells[0]).toMatchObject({ on: '2026-11-01', row: 1, column: 7, step: 0 });
    expect(cells[1]).toMatchObject({ on: '2026-11-02', row: 2, column: 1 });
    expect(cells.at(-1)).toMatchObject({ row: 6, column: 1 });
  });

  it('gives equal days equal steps, nothing spent the first, and the most the last', () => {
    const spent = [0, 500, 500, 900, 145000].map((cents, i) => ({ on: `2026-12-0${i + 1}`, cents }));
    const steps = calendarCells(spent, '2026-12').map((c) => c.step);
    expect(steps[0]).toBe(0);
    expect(steps[1]).toBe(steps[2]);
    expect(steps[3]).toBeGreaterThan(steps[2]);
    expect(steps[4]).toBe(5);
    expect(steps.slice(5).every((s) => s === 0)).toBe(true);
  });

  it('moves by a day sideways and by a week up and down, and stays in the month', () => {
    expect(movedMark('ArrowRight', 3, 31, 7)).toBe(4);
    expect(movedMark('ArrowDown', 3, 31, 7)).toBe(10);
    expect(movedMark('ArrowUp', 3, 31, 7)).toBe(0);
    expect(movedMark('End', 3, 31, 7)).toBe(30);
    expect(movedMark('a', 3, 31, 7)).toBeUndefined();
  });
});

describe('the smooth line', () => {
  it('never leaves the range of the two points it joins, however unevenly they stand', () => {
    const points = [
      { x: 0, y: 50 },
      { x: 3, y: 48 },
      { x: 40, y: 5 },
      { x: 41, y: 90 },
      { x: 80, y: 90 },
      { x: 100, y: 10 },
    ];
    const drawn = pairs(smoothPath(points));
    expect(drawn).toHaveLength(1 + (points.length - 1) * 3);
    for (let i = 1; i < points.length; i++) {
      const [a, b] = [points[i - 1], points[i]];
      for (const p of drawn.slice(i * 3 - 2, i * 3 + 1)) {
        expect(p.y).toBeGreaterThanOrEqual(Math.min(a.y, b.y));
        expect(p.y).toBeLessThanOrEqual(Math.max(a.y, b.y));
        expect(p.x).toBeGreaterThanOrEqual(a.x);
        expect(p.x).toBeLessThanOrEqual(b.x);
      }
    }
  });

  it('keeps a flat run flat, and draws one or no point without NaN', () => {
    const flat = pairs(smoothPath([0, 10, 20].map((x) => ({ x, y: 7 }))));
    expect(new Set(flat.map((p) => p.y))).toEqual(new Set([7]));
    expect(smoothPath([])).toBe('');
    expect(smoothPath([{ x: 4, y: 5 }])).toMatch(/^M4 5/);
    expect(smoothPath([{ x: 4, y: 5 }])).not.toContain('NaN');
  });
});

describe('net worth over time', () => {
  // 14 October 2025 to 22 December 2026.
  const all = days('2025-10-14', 435);

  it('keeps the first day, the last of each month and the newest over a year or more', () => {
    const shown = netWorthPoints(all, 'All').map((p) => p.on);
    expect(shown.slice(0, 3)).toEqual(['2025-10-14', '2025-10-31', '2025-11-30']);
    expect(shown.slice(-2)).toEqual(['2026-11-30', '2026-12-22']);
    const year = netWorthPoints(all, '1Y').map((p) => p.on);
    expect(year.slice(0, 2)).toEqual(['2025-12-22', '2025-12-31']);
    expect(year).toHaveLength(14);
  });

  it('counts back from the newest day by 14 over 6 months and by 7 over 3', () => {
    const half = netWorthPoints(all, '6M').map((p) => p.on);
    expect(half[0]).toBe('2026-06-22');
    expect(half.slice(-3)).toEqual(['2026-11-24', '2026-12-08', '2026-12-22']);
    const quarter = netWorthPoints(all, '3M').map((p) => p.on);
    expect(quarter[0]).toBe('2026-09-22');
    expect(quarter.slice(-3)).toEqual(['2026-12-08', '2026-12-15', '2026-12-22']);
  });

  it('gives back one or no point as it is', () => {
    expect(netWorthPoints([], '1Y')).toEqual([]);
    expect(netWorthPoints(days(TODAY, 1), '3M')).toEqual(days(TODAY, 1));
  });

  it('places points by their dates and not by their number', () => {
    const places = placesByDay(['2026-12-01', '2026-12-02', '2026-12-11']);
    expect(places).toEqual([0, 0.1, 1]);
    expect(placesByDay(['2026-12-01'])).toEqual([1]);
    expect(nearestPlace(0.4, places)).toBe(1);
    expect(nearestPlace(0.6, places)).toBe(2);
  });

  it('leaves a stretch without any known day open, and joins the points between known days', () => {
    const known = [...days('2026-06-01', 60), ...days('2026-10-20', 64)];
    const shown = netWorthPoints(known, 'All');
    const runs = lineRuns(shown, known, 'All');
    expect(runs).toHaveLength(2);
    expect(runs[0].at(-1)?.on).toBe('2026-07-30');
    expect(runs[1][0].on).toBe('2026-10-31');
    expect(runs.flat()).toEqual(shown);
    expect(lineRuns(netWorthPoints(all, '3M'), all, '3M')).toHaveLength(1);
  });

  it('names months under it, and years over a long time, without crowding', () => {
    const year = monthTicks('2025-12-22', TODAY, 8);
    expect(year.length).toBeLessThanOrEqual(8);
    expect(year.map((t) => t.label)).toContain('2026');
    const long = monthTicks('2006-03-01', TODAY, 8);
    expect(long.length).toBeLessThanOrEqual(8);
    expect(long.every((t) => /^\d{4}$/.test(t.label))).toBe(true);
    for (const t of long) expect(t.share).toBeGreaterThanOrEqual(0);
  });

  it('names the accounts that have no balance, apart from those that only miss a price', () => {
    expect(withoutBalance(full)).toEqual({ typed: [], unpriced: [] });
    expect(withoutBalance(first).typed.map((a) => a.name)).toEqual(['Everyday checking']);
    const holding = { ...DATA.investments!.holdings[0], cents: undefined, price: undefined };
    const o = shownFor({ ...DATA, investments: { cents: 0, costCents: 0, holdings: [holding] } });
    expect(withoutBalance(o)).toMatchObject({ typed: [], unpriced: [{ name: 'Brokerage' }] });
  });
});

describe('an axis', () => {
  it('rules round amounts around the values, and has a height for equal ones and none', () => {
    const { lo, hi, ticks } = axisOf([4_312_000, 5_410_000], 'GBP');
    expect(lo).toBeLessThanOrEqual(4_312_000);
    expect(hi).toBeGreaterThanOrEqual(5_410_000);
    expect(ticks.length).toBeGreaterThanOrEqual(3);
    expect(ticks[0].label).toMatch(/^£\d+K$/);
    for (const values of [[], [0, 0], [700], [-300]]) {
      const axis = axisOf(values, 'GBP', { fromZero: true });
      expect(axis.hi).toBeGreaterThan(axis.lo);
      expect(axis.lo).toBeLessThanOrEqual(0);
      expect(new Set(axis.ticks.map((t) => t.label)).size).toBe(axis.ticks.length);
    }
    expect(axisOf([0, 250_000_000], 'GBP').ticks.map((t) => t.label)).toContain('£1M');
  });
});

describe('an account that began with holdings', () => {
  const values = DATA.investmentValues!.filter((v) => v.on >= '2026-12-10');
  const o = shownFor({ ...DATA, investmentValues: values });

  it('is named with the day it counts from, where that is inside the range shown', () => {
    const points = netWorthPoints(o.netWorth, '1Y');
    const notes = joinedOver(o, points);
    expect(points[0].on < '2026-12-10').toBe(true);
    expect(notes).toEqual([
      `Brokerage counts from 10 Dec 2026, with ${money(values[0].cents ?? 0, 'GBP')}, which is part of the change.`,
    ]);
    expect(summaryOf('networth', { ...o, netWorth: points })).toContain(notes[0]);
    const later = points.filter((p) => p.on >= '2026-12-10');
    expect(joinedOver(o, later)).toEqual([]);
    expect(joinedOver(o, [])).toEqual([]);
  });

  it('is named with the step from its balance, when it had one before', () => {
    const data = { ...DATA, investmentValues: values };
    data.balances = [...DATA.balances, { accountId: 4, cents: (values[0].cents ?? 0) + 5000, on: '2025-11-01' }];
    const had = shownFor(data);
    expect(joinedOver(had, had.netWorth)).toEqual([
      'Brokerage counts by its holdings from 10 Dec 2026, £50.00 less than its balance, which is part of the change.',
    ]);
  });
});

describe('the words of a month', () => {
  it('gives a bill that rose the amount it usually takes, which need not be its last', () => {
    const bill = { merchant: 'Northern Power', on: '2027-01-04', cents: 12074, roseFrom: 11279 };
    expect(roseText(bill as Parameters<typeof roseText>[0], 'USD')).toBe('usually $112.79');
    expect(roseText({ ...bill, roseFrom: undefined } as Parameters<typeof roseText>[0], 'USD')).toBeUndefined();
  });

  it('compares with the same days of the month before, and says which direction is good', () => {
    expect(changeOf('out', full)).toMatchObject({ tone: 'up', isGood: false, when: 'vs 1–22 Nov' });
    expect(changeOf('in', full)).toMatchObject({ tone: 'flat', text: 'Same as 1–22 Nov' });
    expect(changeOf('left', full)).toMatchObject({ tone: 'down', isGood: false });
    expect(changeOf('rate', full)?.text).toMatch(/^\d+ points?$/);
    expect(changeOf('out', shownFor(DATA, '2026-11'))?.when).toBe('vs October');
  });

  it('says nothing of a change when nothing was known before', () => {
    for (const id of ['in', 'out', 'left', 'rate'] as const) expect(changeOf(id, first)).toBeUndefined();
    expect(paceWords(first)).toEqual({ amount: '£12', rest: 'spent so far' });
  });

  /** The month of `today`, and the same month seen the day after it ended. */
  it.each([
    ['2026-11', '2026-11-30', '2026-12-01', '1–30 Oct', 'October'],
    ['2026-02', '2026-02-28', '2026-03-01', '1–28 Jan', 'January'],
    ['2025-12', '2025-12-31', '2026-01-01', '1–30 Nov', 'November'],
  ])('names the days compared in %s until the month is over', (month, last, after, days, whole) => {
    const data = { ...DATA, transactions: DATA.transactions.map((t, i) => ({ ...t, id: i })) };
    // Records from before every one of these months.
    data.transactions.push({ ...data.transactions[0], id: 999, on: '2025-08-02' });
    const [lastDay, dayAfter] = [shownFor(data, month, last), shownFor(data, month, after)];
    expect(changeOf('out', lastDay)?.text + (changeOf('out', lastDay)?.when ?? '')).toContain(days);
    expect(paceWords(lastDay).rest).toContain(`in ${days}`);
    expect(summaryOf('pace', lastDay)).toContain(`in ${days}.`);
    expect(unusualWords(lastDay)).toContain(`days 1–${Number(last.slice(8))}`);
    expect(sparkOf('out', lastDay).map((m) => m.month)).not.toContain(month);
    expect(changeOf('out', dayAfter)?.text + (changeOf('out', dayAfter)?.when ?? '')).toContain(whole);
    expect(paceWords(dayAfter).rest).toContain(`in ${whole}`);
    // The whole month before, its 31st day included.
    expect(summaryOf('pace', dayAfter)).toContain(`against ${money(dayAfter.out.before!, 'GBP')} in ${whole}.`);
    expect(unusualWords(dayAfter)).toBe('Against the average of the 3 months before');
    expect(sparkOf('out', dayAfter).map((m) => m.month)).toContain(month);
  });

  it('names one day on the first of a month', () => {
    const o = shownFor(DATA, '2026-12', '2026-12-01');
    expect(changeOf('out', o)?.text + (changeOf('out', o)?.when ?? '')).toContain('1 Nov');
    expect(paceWords(o).rest).toMatch(/on 1 Nov$/);
    expect(unusualWords(o)).toContain('day 1 ');
  });

  it('says how the running total compares', () => {
    expect(paceWords(full).rest).toBe('more than in 1–22 Nov');
    expect(paceWords(shownFor(DATA, '2026-11')).rest).toMatch(/than in October$|^The same/);
  });

  it('draws only whole months that are known in a tile, and leaves out one without a rate', () => {
    expect(sparkOf('out', full).map((m) => m.month)).not.toContain(MONTH);
    expect(sparkOf('out', full)).toHaveLength(11);
    expect(sparkOf('out', first)).toEqual([]);
    const months = [
      { month: '2026-10', in: 0, out: 500 },
      { month: '2026-11', in: 1000, out: 500 },
    ];
    expect(sparkOf('rate', { ...full, months }).map((m) => m.value)).toEqual([undefined, 0.5]);
  });
});

describe('what a holding is of the whole', () => {
  it('ranks them, and folds those past the eighth colour into one', () => {
    const holdings = Array.from({ length: 11 }, (_, i) => ({
      ...DATA.investments!.holdings[0],
      id: i,
      name: `Fund ${i}`,
      cents: (i + 1) * 100,
    }));
    const shares = holdingShares({ cents: 6600, costCents: 0, holdings });
    expect(shares).toHaveLength(8);
    expect(shares[0].name).toBe('Fund 10');
    expect(shares.at(-1)?.name).toBe('4 others');
    expect(shares.reduce((sum, s) => sum + s.cents, 0)).toBe(6600);
  });

  it('leaves out one without a price', () => {
    const [a, b] = DATA.investments!.holdings;
    const shares = holdingShares({ cents: a.cents!, costCents: 0, holdings: [a, { ...b, cents: undefined }] });
    expect(shares).toMatchObject([{ name: 'World index fund', share: 1 }]);
  });
});

describe('a month nothing is known of', () => {
  const ABOUT_A_MONTH = [
    ...['in', 'out', 'left', 'rate', 'cashflow', 'pace'],
    ...['categories', 'budgets', 'calendar', 'merchants', 'unusual'],
  ] as WidgetId[];
  /** Fourteen months of records from November 2025, seen in the summer before. */
  const early = shownFor(DATA, '2025-06');

  it('comes before the first record; one after it is known, with nothing in it too', () => {
    expect(isKnown(early, '2025-06')).toBe(false);
    expect(isKnown(first, '2026-11')).toBe(false);
    expect(isKnown(first, MONTH)).toBe(true);
    const quiet = shownFor({ ...DATA, transactions: DATA.transactions.filter((t) => t.on < '2026-10') });
    expect(isKnown(quiet, MONTH)).toBe(true);
    expect(tableOf('out', quiet).rows.at(-1)).toEqual(['December 2026', '£0.00']);
  });

  it('is not a quiet one, at the start of the months shown or after more than a year without a record', () => {
    const old = shownFor({ ...DATA, transactions: [{ ...DATA.transactions[0], on: '2024-03-31' }] });
    expect(isKnown(old, '2024-02')).toBe(false);
    expect(isKnown(old, '2024-03')).toBe(true);
    expect(tableOf('out', old).rows).toHaveLength(12);
    expect(tableOf('out', old).rows[0]).toEqual(['January 2026', '£0.00']);
    // A move between your own accounts is a record too.
    const moved = shownFor({ ...FIRST, transactions: [{ ...FIRST.transactions[0], transferId: 9 }] });
    expect(isKnown(moved, MONTH)).toBe(true);
    expect(isKnown(shownFor({ ...FIRST, transactions: [] }), MONTH)).toBe(false);
  });

  it.each(ABOUT_A_MONTH)('has no figure in the table or the summary of %s', (id) => {
    expect(tableOf(id, early).rows).toEqual([]);
    expect(summaryOf(id, early)).toBe('');
  });

  it('is left out of tables that go back over it', () => {
    for (const id of ['cashflow', 'in', 'out', 'left', 'rate'] as const)
      expect(tableOf(id, first).rows.map(([month]) => month)).toEqual(['December 2026']);
  });
});

describe('every widget as a table and in words', () => {
  it.each([...DEFAULT_LAYOUT].map((w) => w.id))('%s has a head and rows that fit it, without NaN', (id) => {
    for (const o of [full, first]) {
      const { head, rows } = tableOf(id, o);
      expect(head.length).toBeGreaterThan(1);
      for (const row of rows) expect(row).toHaveLength(head.length);
      expect(JSON.stringify([rows, summaryOf(id, o)])).not.toMatch(/NaN|Infinity|undefined/);
    }
    expect(tableOf(id, full).rows.length).toBeGreaterThan(0);
  });

  it('gives exact amounts, and words for a figure that is not known', () => {
    expect(tableOf('budgets', full).rows).toContainEqual(['Shopping', '£310.00', '£300.00', '£10.00 over']);
    expect(tableOf('accounts', first).rows).toEqual([['Everyday checking', 'Not known', '']]);
    expect(tableOf('rate', first).rows.flat()).toContain('No income');
  });
});

describe('the layout', () => {
  const order = (layout: { id: string }[]) => layout.map((w) => w.id);
  const layout = DEFAULT_LAYOUT.slice(0, 4);

  it('moves a widget by one place and never off an end', () => {
    expect(order(movedWidget(layout, 'in', -1))).toEqual(['in', 'networth', 'out', 'left']);
    expect(order(movedWidget(layout, 'in', 1))).toEqual(['networth', 'out', 'in', 'left']);
    expect(movedWidget(layout, 'networth', -1)).toEqual(layout);
    expect(movedWidget(layout, 'left', 1)).toEqual(layout);
    expect(movedWidget(layout, 'pace', 1)).toEqual(layout);
  });

  it('puts a dragged widget where it was dropped', () => {
    expect(order(droppedWidget(layout, 'networth', 'out'))).toEqual(['in', 'out', 'networth', 'left']);
    expect(order(droppedWidget(layout, 'left', 'in'))).toEqual(['networth', 'left', 'in', 'out']);
    expect(droppedWidget(layout, 'left', 'left')).toEqual(layout);
  });

  it('has 4 columns, 2 on a narrow window and 1 on a phone', () => {
    expect([1100, 700, 358].map(gridColumns)).toEqual([4, 2, 1]);
  });
});

describe('what the field for the total paid says', () => {
  it('gives the price of one once both figures are there', () => {
    expect(paidHelp('10', 100000, 'GBP')).toBe('For all of them together. That is £100.00 each.');
    expect(paidHelp(' 2.5 ', 100000, 'GBP')).toContain('£400.00 each');
    expect(paidHelp('10', 0, 'GBP')).toContain('£0.00 each');
  });

  it('says it is not the price of one while a figure is missing or can’t be read', () => {
    const asks = 'For all of them together, in GBP. Not the price of one.';
    for (const units of ['', ' ', '0', '-1', 'ten']) expect(paidHelp(units, 100000, 'GBP'), units).toBe(asks);
    expect(paidHelp('10', undefined, 'GBP')).toBe(asks);
    expect(paidHelp('10', -100, 'GBP')).toBe(asks);
  });

  it('gives no price that would round to nothing', () => {
    expect(paidHelp('1000000', 100, 'GBP')).toBe('For all of them together, in GBP.');
  });
});

const SPARTAN: FollowedFund = {
  name: 'Spartan 500',
  balanceCents: 5_000_000,
  on: '2026-12-15',
  fee: '0.10',
  followedFee: '0.015',
};

describe('what the fee of a fund without a ticker costs', () => {
  const cost = (cents: number | undefined, fees: Partial<FollowedFund> = {}, currency = 'USD') =>
    feeCostText({ symbol: 'FXAIX', cents, fund: { ...SPARTAN, ...fees } }, currency);

  it('is the difference between the fees on what it is worth', () => {
    expect(cost(5_095_665)).toBe('fee costs about $43 a year more than FXAIX');
    expect(cost(5_095_665, { fee: '0.015', followedFee: '0.10' })).toBe(
      'fee saves about $43 a year compared with FXAIX',
    );
  });

  it('is worked out from the balance while the value is unknown', () => {
    expect(cost(undefined)).toBe('fee costs about $43 a year more than FXAIX');
  });

  it('is never written as nothing, and left out when the fees are the same', () => {
    expect(cost(10_000)).toBe('fee costs less than $1 a year more than FXAIX');
    expect(cost(10_000, { fee: '0', followedFee: '0.015' })).toBe('fee saves less than $1 a year compared with FXAIX');
    expect(cost(5_000_000, { fee: '0.10', followedFee: '0.1' })).toBeUndefined();
  });
});

describe('the form for an investment', () => {
  const EMPTY = draftOf(undefined, 'USD', '2026-12-22', 4);
  const FUND = {
    ...EMPTY,
    kind: 'fund' as const,
    name: ' Spartan 500 ',
    follows: ' FXAIX ',
    balance: '50,000',
    cost: '40,000',
    fee: '0.10 %',
    followedFee: '0.015',
  };
  const problem = (over: Partial<typeof EMPTY>) => {
    const result = typedHolding({ ...FUND, ...over }, 'USD');
    return 'problem' in result ? result.problem : undefined;
  };

  it('starts with a ticker, and with yesterday for a balance', () => {
    expect(EMPTY).toMatchObject({ kind: 'ticker', on: '2026-12-21', accountId: 4 });
  });

  it('gives a fund with what was typed for it alone', () => {
    expect(typedHolding({ ...FUND, symbol: 'AAPL', units: '3' }, 'USD')).toEqual({
      holding: {
        accountId: 4,
        symbol: 'FXAIX',
        costCents: 4_000_000,
        fund: { ...SPARTAN, on: '2026-12-21' },
      },
    });
  });

  it('shows a saved fund as it was typed', () => {
    const saved = { id: 7, accountId: 4, symbol: 'FXAIX', costCents: 4_000_000, fund: SPARTAN };
    const draft = draftOf({ ...saved, name: 'Spartan 500' }, 'USD', '2026-12-22');
    expect(draft).toMatchObject({ kind: 'fund', follows: 'FXAIX', balance: '50000.00', on: '2026-12-15', fee: '0.10' });
    expect(typedHolding(draft, 'USD')).toEqual({ holding: { ...saved, id: undefined } });
  });

  it('says what is missing', () => {
    expect(problem({})).toBeUndefined();
    expect(problem({ name: ' ' })).toBe('Type the name of the fund.');
    expect(problem({ follows: '' })).toBe('Type the fund it follows, like FXAIX.');
    expect(problem({ balance: '' })).toBe('Type the balance.');
    expect(problem({ balance: 'lots' })).toBe(amountHelp('USD'));
    expect(problem({ fee: '%' })).toBe('Type its fee. Type 0 if it has none.');
    expect(problem({ followedFee: '' })).toBe('Type the fee of the fund it follows. Type 0 if it has none.');
    expect(problem({ cost: '' })).toBe('Type the total you paid.');
    expect(problem({ cost: '-1' })).toBe('The total you paid can’t be below zero.');
    expect(problem({ accountId: undefined })).toBe('Choose the account it is in.');
    expect(problem({ kind: 'ticker' })).toBe('Type a ticker symbol, like AAPL, or a name.');
    expect(problem({ kind: 'ticker', symbol: 'AAPL' })).toBe('Type how many you own.');
  });
});
