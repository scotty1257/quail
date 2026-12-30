import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NUMBERS } from '../src/autonomy/numbers';
import { type Day, dayNow, limitSaid, mayStart, noteSpent, type Use } from '../src/background/budget';
import { closeDb, getDb } from '../src/store/db';
import { tempDir } from './helpers';

const day = (spent: number, unknown: number, most: number): Day => ({ spent, unknown, most });

describe('whether work on a hosted model may start', () => {
  const cases: [Use, Day, boolean][] = [
    ['look', day(2.4, 0, 3), true],
    ['look', day(2.5, 0, 3), false],
    ['sort', day(2.9, 0, 3), true],
    // One request of unknown price takes 5 cents of the 10 that are left, two take them all.
    ['answer', day(2.9, 1, 3), true],
    ['answer', day(2.9, 3, 3), false],
    ['sort', day(0, 0, 0), false],
    // A small day keeps a quarter for what somebody waits for, not all of it.
    ['look', day(0, 0, 0.2), true],
    ['look', day(0.16, 0, 0.2), false],
  ];
  it.each(cases)('%s with %o: %s', (use, d, may) => expect(mayStart(use, d)).toBe(may));
});

describe("today's money", () => {
  const NOON = new Date(2026, 11, 28, 12).getTime();
  const MIDNIGHT = new Date(2026, 11, 28).getTime();

  beforeEach(() => {
    vi.stubEnv('QUAIL_DB', `${tempDir('budget')}/q.db`);
    getDb();
  });
  afterEach(() => closeDb());

  const spend = (usd: number | undefined, at = NOON) =>
    noteSpent(
      {
        run: 'r1',
        what: 'run',
        model: 'openrouter/x',
        cost: usd === undefined ? { costUnknown: true } : { costUsd: usd },
      },
      at,
    );

  it('is what was spent since midnight on this Mac, and how often nobody said the price', () => {
    spend(5, MIDNIGHT - 1);
    spend(0.25, MIDNIGHT);
    spend(0.5);
    spend(undefined);
    expect(dayNow(3, NOON)).toEqual({ spent: 0.75, unknown: 1, most: 3 });
  });

  it('leaves out what live voice costs, which has a limit of its own', () => {
    spend(0.5);
    getDb().prepare("INSERT INTO spending (at, what, model, usd) VALUES (?, 'live', 'm', 2)").run(NOON);
    expect(dayNow(3, NOON)).toMatchObject({ spent: 0.5 });
  });

  it('has no row for a request to a model on this Mac, which costs nothing', () => {
    noteSpent({ run: 'r1', what: 'run', model: 'local/ornith', cost: {} }, NOON);
    expect(getDb().prepare('SELECT count(*) AS n FROM spending').get()).toEqual({ n: 0 });
    expect(dayNow(3, NOON)).toEqual({ spent: 0, unknown: 0, most: 3 });
  });

  it('counts a cost that is only partly known as what was said and as one of unknown price', () => {
    noteSpent({ run: 'r1', what: 'run', model: 'openrouter/x', cost: { costUsd: 0.2, costUnknown: true } }, NOON);
    expect(dayNow(3, NOON)).toEqual({ spent: 0.2, unknown: 1, most: 3 });
  });

  it('says in dollars that it is used up, and when it starts again', () => {
    expect(limitSaid(3)).toBe("Today's limit of $3.00 for the assistant is used up. It starts again at midnight.");
  });

  it('is a day of the numbers in one place', () => expect(NUMBERS.usd).toEqual({ run: 0.5, kept: 0.5, unknown: 0.05 }));
});
