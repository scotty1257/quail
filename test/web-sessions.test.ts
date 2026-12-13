import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { calendarDaysAgo } from '../web/src/recent';
import {
  confirmText,
  dayGroups,
  dayLabel,
  deleteEach,
  deleteReport,
  findSessions,
  inspectSession,
  keepShown,
  modeChoices,
  NO_FILTER,
  projectChoices,
  SESSION_MODES,
  SESSIONS_LIMIT,
  type SessionRow,
  selectAllState,
  selectionLine,
  shownSessions,
  timeOfDay,
  toggleMode,
  toggleSelected,
} from '../web/src/sessions';

/** A local time, so the day boundaries are the browser's own wherever the test runs. */
const at = (month: number, day: number, hour = 12, minute = 0, year = 2026) =>
  new Date(year, month - 1, day, hour, minute).getTime();

const row = (id: string, over: Partial<SessionRow> = {}): SessionRow => ({
  id,
  mode: 'chat',
  model: 'm',
  title: id,
  cwd: '/srv/site',
  created: 1,
  updated: at(12, 12),
  ...over,
});

const ids = (rows: { id: string }[]) => rows.map((r) => r.id);

describe('calendarDaysAgo', () => {
  it('counts local calendar days, so midnight is the boundary and a time ahead of the clock is today', () => {
    const now = at(12, 12, 0, 30);
    expect(calendarDaysAgo(at(12, 12, 0, 0), now)).toBe(0);
    expect(calendarDaysAgo(at(12, 11, 23, 59), now)).toBe(1);
    expect(calendarDaysAgo(at(12, 5, 12), now)).toBe(7);
    expect(calendarDaysAgo(at(12, 13), now)).toBe(0);
    expect(calendarDaysAgo(at(12, 31, 23, 0, 2025), at(1, 1, 1, 0))).toBe(1);
  });
});

describe('dayLabel and dayGroups', () => {
  const now = at(12, 12, 9);

  it('names today and yesterday, then the date, with the year once it is not this one', () => {
    expect(dayLabel(at(12, 12, 8), now)).toBe('Today');
    expect(dayLabel(at(12, 11, 23, 59), now)).toBe('Yesterday');
    expect(dayLabel(at(12, 10), now)).toBe('Thursday 10 December');
    expect(dayLabel(at(1, 3), now)).toBe('Saturday 3 January');
    expect(dayLabel(at(12, 30, 12, 0, 2025), now)).toBe('30 December 2025');
  });

  it('puts each conversation under the day it was last active, and numbers them through the list from the newest', () => {
    const rows = [
      row('a', { updated: at(12, 12, 8) }),
      row('b', { updated: at(12, 12, 0, 1) }),
      row('c', { updated: at(12, 11, 22) }),
      row('d', { updated: at(12, 9) }),
      row('e', { updated: at(12, 9, 1) }),
    ];
    expect(dayGroups(rows, now).map((g) => [g.label, g.rows.map((r) => [r.number, r.session.id])])).toEqual([
      [
        'Today',
        [
          [1, 'a'],
          [2, 'b'],
        ],
      ],
      ['Yesterday', [[3, 'c']]],
      [
        'Wednesday 9 December',
        [
          [4, 'd'],
          [5, 'e'],
        ],
      ],
    ]);
    expect(dayGroups([], now)).toEqual([]);
    // Each group has its own key, for React and for the heading's id.
    expect(new Set(dayGroups(rows, now).map((g) => g.key)).size).toBe(3);
  });
});

describe('shownSessions', () => {
  const loaded = [
    row('parser', { title: 'Fix the parser', description: 'The last token was dropped.', mode: 'code', updated: 50 }),
    row('lisbon', { title: 'Lisbon', description: 'Four days in May, flights with TAP.', updated: 40 }),
    row('notes', { title: 'Meeting notes', mode: 'work', cwd: '/srv/docs', updated: 30 }),
    row('untitled', { title: null, updated: 20 }),
  ];

  it('shows every loaded conversation, newest first, when nothing narrows the list', () => {
    expect(ids(shownSessions({ loaded, text: '  ', filter: NO_FILTER }))).toEqual([
      'parser',
      'lisbon',
      'notes',
      'untitled',
    ]);
  });

  it('filters the loaded rows at once on every word, in the title or the description, in any case', () => {
    const shown = (text: string) => ids(shownSessions({ loaded, text, filter: NO_FILTER }));
    expect(shown('PARSER')).toEqual(['parser']);
    expect(shown('tap may')).toEqual(['lisbon']);
    expect(shown('token fix')).toEqual(['parser']);
    expect(shown('untitled')).toEqual(['untitled']);
    expect(shown('nothing here')).toEqual([]);
  });

  it("adds the engine's search hits, marked as found in their messages, in date order", () => {
    const hits = [
      row('older', { title: 'Something from March', updated: 5 }),
      row('lisbon', { title: 'Lisbon', updated: 40 }),
      row('notes', { title: 'Meeting notes', mode: 'work', cwd: '/srv/docs', updated: 30 }),
    ];
    const shown = shownSessions({ loaded, hits, text: 'lisbon', filter: NO_FILTER });
    expect(shown.map((r) => [r.id, r.inMessages === true])).toEqual([
      ['lisbon', false],
      ['notes', true],
      ['older', true],
    ]);
    // A hit that was not loaded but matches by its own title is an ordinary match.
    const far = shownSessions({
      loaded,
      hits: [row('far', { title: 'Lisbon 2019', updated: 1 })],
      text: 'lisbon',
      filter: NO_FILTER,
    });
    expect(far.map((r) => [r.id, r.inMessages === true])).toEqual([
      ['lisbon', false],
      ['far', false],
    ]);
  });

  it('narrows by mode and by project, on top of the text', () => {
    const shown = (filter: typeof NO_FILTER, text = '') => ids(shownSessions({ loaded, text, filter }));
    expect(shown({ modes: ['code'], project: '' })).toEqual(['parser']);
    expect(shown({ modes: ['code', 'work'], project: '' })).toEqual(['parser', 'notes']);
    expect(shown({ modes: [], project: '/srv/docs' })).toEqual(['notes']);
    expect(shown({ modes: ['chat'], project: '/srv/docs' })).toEqual([]);
    expect(shown({ modes: ['chat'], project: '' }, 'tap')).toEqual(['lisbon']);
  });
});

describe('the filter choices', () => {
  it('lists the modes in one order, with work among them', () => {
    expect(SESSION_MODES.map((m) => m.value)).toEqual(['chat', 'code', 'work', 'ask']);
    expect(SESSION_MODES.map((m) => m.label)).toEqual(['Chat', 'Code', 'Work', 'Ask']);
  });

  it('offers a chip for each mode the list has, and none when one mode is all there is', () => {
    const rows = [row('a', { mode: 'work' }), row('b', { mode: 'chat' }), row('c', { mode: 'chat' })];
    expect(modeChoices(rows, []).map((m) => m.value)).toEqual(['chat', 'work']);
    expect(modeChoices([row('a'), row('b')], [])).toEqual([]);
    // A pressed chip stays, so it can be released after its last conversation is deleted.
    expect(modeChoices([row('a')], ['code']).map((m) => m.value)).toEqual(['chat', 'code']);
  });

  it('presses and releases a mode chip', () => {
    expect(toggleMode(NO_FILTER, 'code')).toEqual({ modes: ['code'], project: '' });
    expect(toggleMode({ modes: ['code', 'chat'], project: '/p' }, 'code')).toEqual({ modes: ['chat'], project: '/p' });
  });

  it('offers the projects only when the conversations are in different folders, by folder name', () => {
    expect(projectChoices([row('a'), row('b')])).toEqual([]);
    expect(projectChoices([row('a', { cwd: '/srv/site' }), row('b', { cwd: '/srv/docs/' })])).toEqual([
      { value: '', label: 'Any project' },
      { value: '/srv/docs/', label: 'docs' },
      { value: '/srv/site', label: 'site' },
    ]);
    // Two folders of one name are told apart by their whole paths.
    const twins = projectChoices([row('a', { cwd: '/srv/site' }), row('b', { cwd: '/home/me/site' })]);
    expect(twins.map((p) => p.label)).toEqual(['Any project', '/home/me/site', '/srv/site']);
  });
});

describe('selection', () => {
  const order = ['a', 'b', 'c', 'd', 'e'];
  const set = (...list: string[]) => new Set(list);

  it('ticks and unticks one row', () => {
    expect(toggleSelected(set(), order, 'b', { checked: true })).toEqual(set('b'));
    expect(toggleSelected(set('b', 'c'), order, 'b', { checked: false })).toEqual(set('c'));
  });

  it('with Shift, sets every row from the last one touched to this one, in either direction', () => {
    expect(toggleSelected(set('b'), order, 'd', { checked: true, range: true, anchor: 'b' })).toEqual(
      set('b', 'c', 'd'),
    );
    expect(toggleSelected(set('d'), order, 'a', { checked: true, range: true, anchor: 'd' })).toEqual(
      set('a', 'b', 'c', 'd'),
    );
    expect(
      toggleSelected(set('a', 'b', 'c', 'd', 'e'), order, 'd', { checked: false, range: true, anchor: 'b' }),
    ).toEqual(set('a', 'e'));
  });

  it('with Shift but nothing touched before, or a row that has left the list, changes the one row', () => {
    expect(toggleSelected(set(), order, 'c', { checked: true, range: true })).toEqual(set('c'));
    expect(toggleSelected(set(), order, 'c', { checked: true, range: true, anchor: 'gone' })).toEqual(set('c'));
  });

  it('says whether all, some or none of what is shown is selected', () => {
    expect(selectAllState(set(), order)).toBe(false);
    expect(selectAllState(set('a', 'c'), order)).toBe('indeterminate');
    expect(selectAllState(set(...order), order)).toBe(true);
    expect(selectAllState(set(), [])).toBe(false);
  });

  it('drops a selected row once a filter hides it, so Delete selected never reaches what is not shown', () => {
    expect(keepShown(set('a', 'x', 'c'), ['a', 'b', 'c'])).toEqual(set('a', 'c'));
    const same = set('a');
    expect(keepShown(same, ['a', 'b'])).toBe(same);
  });

  it('counts what is selected, or else what is shown', () => {
    expect(selectionLine(0, 40)).toBe('40 conversations');
    expect(selectionLine(0, 1)).toBe('1 conversation');
    expect(selectionLine(3, 40)).toBe('3 of 40 selected');
    expect(selectionLine(0, 12, 40)).toBe('12 of 40 conversations');
  });
});

describe('deleting', () => {
  const BUSY = 'That conversation is open. Close it, then delete it.';

  it('asks the engine for each conversation in turn with the request the trash button uses, and keeps going', async () => {
    const sent: unknown[] = [];
    const progress: number[] = [];
    let running = 0;
    const request = async (method: string, params: unknown) => {
      expect(running).toBe(0);
      running += 1;
      await Promise.resolve();
      running -= 1;
      sent.push([method, params]);
      if ((params as { sessionIds: string[] }).sessionIds[0] === 'b') throw new Error(BUSY);
      return { deleted: 1 };
    };
    const outcome = await deleteEach(request as never, ['a', 'b', 'c'], (done) => progress.push(done));
    expect(sent).toEqual([
      ['sessions.delete', { sessionIds: ['a'] }],
      ['sessions.delete', { sessionIds: ['b'] }],
      ['sessions.delete', { sessionIds: ['c'] }],
    ]);
    expect(outcome).toEqual({ deleted: ['a', 'c'], failed: [{ id: 'b', reason: BUSY }] });
    expect(progress).toEqual([1, 2, 3]);
  });

  it('says how many were deleted and how many could not be, with the reason', () => {
    const seven = ['1', '2', '3', '4', '5', '6', '7'];
    expect(deleteReport({ deleted: seven, failed: [] })).toBe('Deleted 7.');
    expect(deleteReport({ deleted: seven, failed: [{ id: 'b', reason: BUSY }] })).toBe(
      `Deleted 7. 1 could not be deleted: ${BUSY}`,
    );
    expect(deleteReport({ deleted: [], failed: [{ id: 'b', reason: 'The connection dropped' }] })).toBe(
      '1 could not be deleted: The connection dropped.',
    );
    // The same reason is said once; different ones each get said.
    expect(
      deleteReport({
        deleted: ['a'],
        failed: [
          { id: 'b', reason: BUSY },
          { id: 'c', reason: BUSY },
          { id: 'd', reason: 'No saved conversation has the id d.' },
        ],
      }),
    ).toBe(`Deleted 1. 3 could not be deleted: ${BUSY} No saved conversation has the id d.`);
  });

  it('asks once, naming the one conversation or the number of them', () => {
    expect(confirmText([row('a', { title: 'Fix the parser' })])).toEqual({
      title: 'Delete this conversation for good?',
      description: '“Fix the parser” cannot be brought back.',
      cancel: 'Keep it',
    });
    expect(confirmText([row('a', { title: null })]).description).toBe(
      '“Untitled conversation” cannot be brought back.',
    );
    expect(confirmText([row('a'), row('b'), row('c')])).toEqual({
      title: 'Delete 3 conversations for good?',
      description: 'They cannot be brought back.',
      cancel: 'Keep them',
    });
  });
});

describe('asking the engine', () => {
  it('loads the newest conversations, or searches with the same limit', async () => {
    const sent: unknown[] = [];
    const request = async (method: string, params: unknown) => {
      sent.push([method, params]);
      return { sessions: [row('s1', { description: 'A sentence.' })] };
    };
    expect(await findSessions(request as never, '')).toEqual([row('s1', { description: 'A sentence.' })]);
    await findSessions(request as never, '  parser ');
    expect(sent).toEqual([
      ['sessions.list', { limit: SESSIONS_LIMIT }],
      ['sessions.list', { query: 'parser', limit: SESSIONS_LIMIT }],
    ]);
  });

  it('inspects one conversation', async () => {
    const sent: unknown[] = [];
    const glance = { session: row('s1'), messages: 4, first: 'Hello', last: { role: 'assistant', text: 'Done.' } };
    const request = async (method: string, params: unknown) => {
      sent.push([method, params]);
      return glance;
    };
    expect(await inspectSession(request as never, 's1')).toEqual(glance);
    expect(sent).toEqual([['sessions.inspect', { sessionId: 's1' }]]);
  });
});

describe('timeOfDay', () => {
  it('is the hour and minute on a 24-hour clock', () => {
    expect(timeOfDay(at(12, 12, 9, 5))).toBe('09:05');
    expect(timeOfDay(at(12, 12, 23, 40))).toBe('23:40');
  });
});

describe("the page's styles", () => {
  const css = readFileSync(join(__dirname, '..', 'web', 'src', 'app.css'), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
  const rule = (selector: string) =>
    css.match(new RegExp(`(?:^|\\n)${selector.replace(/[.:[\]]/g, '\\$&')}\\s*\\{([^}]*)\\}`))?.[1] ?? '';

  it('keeps Select all and Delete selected in view over a long list, with nothing showing through above them', () => {
    expect(rule('.session-select')).toMatch(/position:\s*sticky/);
    expect(rule('.session-select')).toMatch(/background-color:\s*var\(--color-background-surface\)/);
    // The scroller's own padding sits above a stuck row; the row paints that strip as well.
    expect(rule('.session-select::before')).toMatch(/inset-block-end:\s*100%/);
    expect(rule('.session-select::before')).toMatch(/background-color:\s*inherit/);
  });

  it('marks a ticked row and cuts a long description at two lines', () => {
    expect(rule('.session-row[data-selected]')).toMatch(/background-color:/);
    expect(rule('.session-description')).toMatch(/-webkit-line-clamp:\s*2/);
  });

  it("starts Quick inspect's contents on the line of its heading", () => {
    expect(rule('.session-glance')).toMatch(/padding-inline:\s*var\(--spacing-4\)/);
  });
});
