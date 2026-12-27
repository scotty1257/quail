import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  foldedDayLabel,
  neighbours,
  openTitle,
  RECENT_LIMIT,
  type RecentItem,
  recentGroups,
  recentItems,
  withActivity,
} from '../web/src/recent';

/** A saved row's `updated`: any fixed time, since recentItems only carries it. */
const SAVED_AT = 1_700_000_000_000;

const rows = (n: number) =>
  Array.from({ length: n }, (_, i) => ({ id: `s${i}`, title: `T${i}` as string | null, updated: SAVED_AT - i }));

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('withActivity', () => {
  it('marks the rows that run or wait, and leaves the rest as they are', () => {
    const items = recentItems(rows(3));
    const marked = withActivity(
      items,
      new Map([
        ['s0', 'running' as const],
        ['s2', 'waiting' as const],
      ]),
    );
    expect(marked.map((r) => r.activity)).toEqual(['running', undefined, 'waiting']);
    expect(marked[1]).toBe(items[1]);
  });

  it('marks a reply that was not seen, but never on the conversation on screen, whose other marks stay', () => {
    const marks = (shown: string | undefined, activity: 'unseen' | 'running') =>
      withActivity(recentItems(rows(2)), new Map([['s0', activity]]), shown).map((r) => r.activity);
    expect(marks(undefined, 'unseen')).toEqual(['unseen', undefined]);
    expect(marks('s1', 'unseen')).toEqual(['unseen', undefined]);
    expect(marks('s0', 'unseen')).toEqual([undefined, undefined]);
    expect(marks('s0', 'running')).toEqual(['running', undefined]);
  });
});

describe('openTitle', () => {
  const saved = [
    { id: 'a', title: 'Coveys', updated: 2 },
    { id: 'b', title: null, updated: 1 },
  ];

  it('is the live title, or the saved one while the conversation can’t be opened', () => {
    expect(openTitle(saved, { id: 'a', title: 'Coveys at dusk' })).toBe('Coveys at dusk');
    expect(openTitle(saved, { id: 'a' })).toBe('Coveys');
    expect(openTitle(saved, { id: 'a', title: '' })).toBe('Coveys');
  });

  it('is undefined for one nothing is known of yet, and says so of one without a title', () => {
    expect(openTitle(saved, { id: 'new' })).toBeUndefined();
    expect(openTitle(saved, { id: 'b' })).toBe('Untitled conversation');
    expect(openTitle(saved, { id: 'new', title: '' })).toBe('Untitled conversation');
  });
});

describe('recentItems', () => {
  it('keeps the saved order and when each was saved, and names an untitled one', () => {
    const saved = [
      { id: 'a', title: 'Alpha', updated: 3 },
      { id: 'b', title: null, updated: 2 },
      { id: 'c', title: '', updated: 1 },
    ];
    expect(recentItems(saved)).toEqual([
      { id: 'a', title: 'Alpha', updated: 3 },
      { id: 'b', title: 'Untitled conversation', updated: 2 },
      { id: 'c', title: 'Untitled conversation', updated: 1 },
    ]);
  });

  it('puts an unsaved open conversation first, with no saved time', () => {
    const items = recentItems(rows(2), { id: 'new', title: null });
    expect(items).toEqual([
      { id: 'new', title: 'Untitled conversation' },
      { id: 's0', title: 'T0', updated: SAVED_AT },
      { id: 's1', title: 'T1', updated: SAVED_AT - 1 },
    ]);
    expect('updated' in items[0]).toBe(false);
  });

  it('does not list an open conversation that is gone', () => {
    expect(recentItems(rows(1), { id: 'deleted', title: 'Coveys', gone: true }).map((i) => i.id)).toEqual(['s0']);
  });

  it('lets the live title win over the saved one', () => {
    expect(recentItems(rows(2), { id: 's1', title: 'Live' }).map((r) => r.title)).toEqual(['T0', 'Live']);
    expect(recentItems(rows(2), { id: 's1' }).map((r) => r.title)).toEqual(['T0', 'T1']);
  });

  it("carries each saved row's mode, and leaves out one the page does not know", () => {
    const saved = [
      { id: 'a', title: 'A', updated: 2, mode: 'work' },
      { id: 'b', title: 'B', updated: 1, mode: 'plan' },
    ];
    expect(recentItems(saved)).toEqual([
      { id: 'a', title: 'A', updated: 2, mode: 'work' },
      { id: 'b', title: 'B', updated: 1 },
    ]);
  });

  it('carries how many messages wait in each, for the question before a delete, the live count winning', () => {
    const saved = [
      { id: 'a', title: 'A', updated: 2, waiting: 2 },
      { id: 'b', title: 'B', updated: 1 },
    ];
    expect(recentItems(saved).map((r) => r.waiting)).toEqual([2, undefined]);
    expect(recentItems(saved, { id: 'b', waiting: 1 }).map((r) => r.waiting)).toEqual([2, 1]);
    expect(recentItems(saved, { id: 'a', waiting: 0 }).map((r) => r.waiting)).toEqual([undefined, undefined]);
  });

  it('gives the open conversation its live mode: a new one is not saved yet, and /code changes a saved one', () => {
    const saved = [{ id: 'a', title: 'A', updated: 2, mode: 'chat' }];
    expect(recentItems(saved, { id: 'new', title: 'N', mode: 'code' })[0]).toEqual({
      id: 'new',
      title: 'N',
      mode: 'code',
    });
    expect(recentItems(saved, { id: 'a', mode: 'code' })[0].mode).toBe('code');
    // Until the engine has reported a status, the saved mode stands.
    expect(recentItems(saved, { id: 'a' })[0].mode).toBe('chat');
  });

  it('falls back to the saved title when the live one is empty, as after /clear', () => {
    expect(recentItems(rows(2), { id: 's1', title: '' }).map((r) => r.title)).toEqual(['T0', 'T1']);
    expect(recentItems(rows(2), { id: 's1', title: '  ' }).map((r) => r.title)).toEqual(['T0', 'T1']);
    expect(recentItems(rows(2), { id: 'new', title: '' })[0].title).toBe('Untitled conversation');
  });

  it('never returns more than the limit and never drops the open one', () => {
    expect(recentItems(rows(20))).toHaveLength(RECENT_LIMIT);
    const withNew = recentItems(rows(RECENT_LIMIT), { id: 'new', title: 'N' });
    expect(withNew).toHaveLength(RECENT_LIMIT);
    expect(withNew[0].id).toBe('new');
    const late = recentItems(rows(20), { id: 's15', title: 'Late' });
    expect(late).toHaveLength(RECENT_LIMIT);
    expect(late.some((r) => r.id === 's15' && r.title === 'Late')).toBe(true);
  });
});

describe('pinned conversations in Recent', () => {
  const saved = [
    { id: 'p', title: 'Pinned', updated: 1, pinnedAt: 50 },
    { id: 'a', title: 'A', updated: 3 },
  ];

  it('keeps them first, marked, and puts a new open conversation after them, still before the rest', () => {
    expect(recentItems(saved)).toEqual([
      { id: 'p', title: 'Pinned', updated: 1, pinned: true },
      { id: 'a', title: 'A', updated: 3 },
    ]);
    expect(recentItems(saved, { id: 'new', title: 'N' }).map((r) => r.id)).toEqual(['p', 'new', 'a']);
  });

  it('leaves room for the open conversation and some recent ones, however many are pinned', () => {
    const pinned = Array.from({ length: 9 }, (_, i) => ({ id: `p${i}`, title: 'P', updated: 1, pinnedAt: 50 - i }));
    const many = [...pinned, ...rows(20)];
    const ids = (current?: Parameters<typeof recentItems>[1]) => recentItems(many, current).map((r) => r.id);
    const kept = ['p0', 'p1', 'p2', 'p3', 'p4'];
    expect(ids()).toEqual([...kept, 's0', 's1', 's2']);
    expect(ids({ id: 'new', title: 'N' })).toEqual([...kept, 'new', 's0', 's1']);
    expect(ids({ id: 's15' })).toEqual([...kept, 's0', 's1', 's15']);
    expect(ids({ id: 'p8' })).toEqual(['p0', 'p1', 'p2', 'p3', 'p8', 's0', 's1', 's2']);
  });

  it('keeps an old open conversation under its own day', () => {
    const now = new Date(2026, 11, 12, 12).getTime();
    const days = (n: number) => new Date(2026, 11, 12 - n, 12).getTime();
    const today = rows(8).map((r) => ({ ...r, updated: now }));
    const items = recentItems([...today, { id: 'old', title: 'Old', updated: days(5) }], { id: 'old', title: 'Old' });
    expect(recentGroups(items, now).map((g) => [g.label, g.items.length])).toEqual([
      ['Today', 7],
      ['Last 7 days', 1],
    ]);
  });

  it('lists them under Pinned, before the days, however old they are', () => {
    const now = new Date(2026, 11, 12, 12).getTime();
    const groups = recentGroups(recentItems(saved), now);
    expect(groups.map((g) => [g.label, g.items.map((i) => i.id)])).toEqual([
      ['Pinned', ['p']],
      ['Older', ['a']],
    ]);
  });
});

describe('neighbours', () => {
  const now = new Date(2026, 11, 12, 12).getTime();
  const DAY = 86_400_000;
  // As the sidebar draws them: Pinned, then by day. The newest save of the list is not its first row.
  const items: RecentItem[] = [
    { id: 'pin', title: 'Pin', pinned: true, updated: now - 90 * DAY },
    { id: 'old', title: 'Old', updated: now - 20 * DAY },
    { id: 'today', title: 'Today', updated: now },
    { id: 'week', title: 'Week', updated: now - 3 * DAY },
  ];

  it('are the ones above and below in the sidebar’s order', () => {
    expect(neighbours(items, 'today', now)).toEqual({ previous: 'pin', next: 'week' });
    expect(neighbours(items, 'week', now)).toEqual({ previous: 'today', next: 'old' });
  });

  it('do not go round at an end', () => {
    expect(neighbours(items, 'pin', now)).toEqual({ previous: undefined, next: 'today' });
    expect(neighbours(items, 'old', now)).toEqual({ previous: 'week', next: undefined });
    expect(neighbours(items.slice(0, 1), 'pin', now)).toEqual({ previous: undefined, next: undefined });
  });

  it('start at the first from a page with none of them open', () => {
    expect(neighbours(items, undefined, now)).toEqual({ previous: undefined, next: 'pin' });
    expect(neighbours(items, 'deleted', now)).toEqual({ previous: undefined, next: 'pin' });
    expect(neighbours([], undefined, now)).toEqual({ previous: undefined, next: undefined });
  });
});

describe('recentGroups', () => {
  /** A local time, so the day boundaries are the browser's own wherever the test runs. */
  const at = (month: number, day: number, hour = 12, minute = 0) =>
    new Date(2026, month - 1, day, hour, minute).getTime();
  const item = (id: string, updated?: number): RecentItem =>
    updated === undefined ? { id, title: id } : { id, title: id, updated };
  const shape = (items: RecentItem[], now: number) =>
    recentGroups(items, now).map((g) => [g.label, g.items.map((i) => i.id)]);

  it('groups by local day: today, the seven days before it, and older, keeping the order', () => {
    const now = at(12, 12, 0, 30);
    const items = [
      item('new'),
      item('justNow', at(12, 12, 0, 10)),
      item('midnight', at(12, 12, 0, 0)),
      item('lastNight', at(12, 11, 23, 59)),
      item('weekStart', at(12, 5, 0, 0)),
      item('weekBefore', at(12, 4, 23, 59)),
      item('lastYear', at(1, 3)),
    ];
    expect(shape(items, now)).toEqual([
      ['Today', ['new', 'justNow', 'midnight']],
      ['Last 7 days', ['lastNight', 'weekStart']],
      ['Older', ['weekBefore', 'lastYear']],
    ]);
  });

  it('leaves out a group with no conversations', () => {
    const now = at(12, 12);
    expect(shape([item('a', at(12, 12, 9)), item('b', at(11, 1))], now)).toEqual([
      ['Today', ['a']],
      ['Older', ['b']],
    ]);
    expect(shape([item('c', at(12, 10))], now)).toEqual([['Last 7 days', ['c']]]);
    expect(recentGroups([], now)).toEqual([]);
  });

  it('puts the open conversation that is not saved yet, and a time ahead of the clock, under Today', () => {
    const now = at(12, 12);
    expect(shape([item('unsaved'), item('ahead', at(12, 13))], now)).toEqual([['Today', ['unsaved', 'ahead']]]);
  });

  it('counts days across a clock change, not 24-hour blocks', () => {
    // Britain's clocks go forward on 29 March 2026, so the seven days before 2 April are 167 hours, not 168.
    vi.stubEnv('TZ', 'Europe/London');
    const now = at(4, 2, 12);
    expect(shape([item('in', at(3, 26, 0, 0)), item('out', at(3, 25, 23, 30))], now)).toEqual([
      ['Last 7 days', ['in']],
      ['Older', ['out']],
    ]);
  });
});

describe('foldedDayLabel', () => {
  const groups = recentGroups(
    [
      { id: 'a', title: 'Alpha' },
      { id: 'b', title: 'Beta', updated: Date.UTC(2000, 0, 1) },
    ],
    Date.now(),
  );

  it("names the open conversation's day when it is not the first, whose label the fold button already shows", () => {
    expect(groups.map((g) => g.label)).toEqual(['Today', 'Older']);
    expect(foldedDayLabel(groups, 'b')).toBe('Older');
  });

  it("adds nothing for a conversation under the first label, or when none of Recent's is open", () => {
    expect(foldedDayLabel(groups, 'a')).toBeUndefined();
    expect(foldedDayLabel(groups, undefined)).toBeUndefined();
    expect(foldedDayLabel(groups, 'gone')).toBeUndefined();
  });
});
