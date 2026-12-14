import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MODES } from '../web/src/pickers';
import { calendarDaysAgo } from '../web/src/recent';
import {
  allModes,
  confirmText,
  conversationPool,
  countLine,
  dayGroups,
  dayLabel,
  deleteEach,
  deleteReport,
  findDefaultFolders,
  findSessions,
  focusesSearch,
  GROUP_BY_KEY,
  inspectSession,
  keepShown,
  listGroups,
  markedParts,
  modeChoices,
  modeLabel,
  NO_FILTER,
  onlyNewest,
  PREVIEW_PANEL_FITS,
  pinMoved,
  previewedRow,
  previewFits,
  previewKey,
  projectChoices,
  projectGroups,
  readGroupBy,
  renameBlurCancels,
  rowMeta,
  SEARCH_DELAY_MS,
  SESSIONS_LIMIT,
  type SessionRow,
  type ShownSession,
  searchRunner,
  searchWords,
  selectAllState,
  selectionLine,
  shortDay,
  shownSessions,
  stepPreview,
  timeOfDay,
  toggleMode,
  toggleSelected,
  totalConversations,
  writeGroupBy,
} from '../web/src/sessions';
import { messageTime } from '../web/src/time';
import { Page } from '../web/src/views/page';
import {
  rowMenu,
  SelectionBar,
  SessionFilters,
  SessionInspect,
  SessionItem,
  SessionList,
  SessionPeek,
  SessionsPage,
  sessionActions,
} from '../web/src/views/Sessions';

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

  it('puts each conversation under the day it was last active, newest first, with no number to renumber', () => {
    const rows = [
      row('a', { updated: at(12, 12, 8) }),
      row('b', { updated: at(12, 12, 0, 1) }),
      row('c', { updated: at(12, 11, 22) }),
      row('d', { updated: at(12, 9) }),
      row('e', { updated: at(12, 9, 1) }),
    ];
    // A number renumbered with every filter, so it named no conversation; the rows are the conversations alone.
    expect(dayGroups(rows, now).map((g) => [g.label, g.rows])).toEqual([
      ['Today', [rows[0], rows[1]]],
      ['Yesterday', [rows[2]]],
      ['Wednesday 9 December', [rows[3], rows[4]]],
    ]);
    expect(dayGroups([], now)).toEqual([]);
    // Each group has its own key, for React and for the heading's id.
    expect(new Set(dayGroups(rows, now).map((g) => g.key)).size).toBe(3);
  });

  it('keys a day by the day, so a filter that empties one does not move the others to new keys', () => {
    const rows = [
      row('a', { updated: at(12, 12, 8) }),
      row('c', { updated: at(12, 11, 22) }),
      row('d', { updated: at(12, 9) }),
    ];
    const keys = (list: SessionRow[]) => Object.fromEntries(dayGroups(list, now).map((g) => [g.label, g.key]));
    const all = keys(rows);
    expect(keys(rows.slice(1))).toEqual({
      Yesterday: all.Yesterday,
      'Wednesday 9 December': all['Wednesday 9 December'],
    });
    // The key is part of the heading's id, which aria-labelledby names: no spaces.
    for (const key of Object.values(all)) expect(key).toMatch(/^[\w-]+$/);
  });

  describe('formatting 200 rows', () => {
    afterEach(() => vi.restoreAllMocks());

    it('makes no date formatter per row: the page keeps the three it needs', () => {
      const made = vi.spyOn(Intl, 'DateTimeFormat');
      const dates = vi.spyOn(Date.prototype, 'toLocaleDateString');
      const times = vi.spyOn(Date.prototype, 'toLocaleTimeString');
      const rows = Array.from({ length: 200 }, (_, n) => row(`r${n}`, { updated: at(12, 12, 8) - n * 7_200_000 }));
      const groups = dayGroups(rows, now);
      expect(groups.flatMap((g) => g.rows)).toHaveLength(200);
      expect(groups.length).toBeGreaterThan(10);
      for (const r of rows) timeOfDay(r.updated);
      // Each toLocale… call with options builds a formatter of its own, which costs more than the formatting.
      expect(made).not.toHaveBeenCalled();
      expect(dates).not.toHaveBeenCalled();
      expect(times).not.toHaveBeenCalled();
    });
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
  it("offers the modes in the Mode picker's own order, from its own list", () => {
    const rows = MODES.map((m, n) => row(`r${n}`, { mode: m.value })).reverse();
    expect(modeChoices(rows, [])).toEqual(MODES.map((m) => ({ ...m, count: 1 })));
    expect(MODES.map((m) => m.value)).toContain('work');
  });

  it('offers a chip for each mode the list has, with how many it has, and none when one mode is all there is', () => {
    const rows = [row('a', { mode: 'work' }), row('b', { mode: 'chat' }), row('c', { mode: 'chat' })];
    expect(modeChoices(rows, []).map((m) => [m.value, m.count])).toEqual([
      ['chat', 2],
      ['work', 1],
    ]);
    expect(modeChoices([row('a'), row('b')], [])).toEqual([]);
    // A pressed chip stays, so it can be released after its last conversation is deleted.
    expect(modeChoices([row('a')], ['code']).map((m) => [m.value, m.count])).toEqual([
      ['chat', 1],
      ['code', 0],
    ]);
  });

  it('presses and releases a mode chip', () => {
    expect(toggleMode(NO_FILTER, 'code')).toEqual({ modes: ['code'], project: '' });
    expect(toggleMode({ modes: ['code', 'chat'], project: '/p' }, 'code')).toEqual({ modes: ['chat'], project: '/p' });
  });

  it('lets every mode back in with All, and leaves the project as it was', () => {
    expect(allModes({ modes: ['code', 'chat'], project: '/p' })).toEqual({ modes: [], project: '/p' });
    expect(allModes(NO_FILTER)).toEqual(NO_FILTER);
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

  it('keeps the chosen project on offer after its last conversation is deleted, so it can be let go', () => {
    // Everything in /srv/docs was selected and deleted: what is left shares one folder.
    const left = [row('a', { cwd: '/srv/site' }), row('b', { cwd: '/srv/site' })];
    expect(projectChoices(left, '/srv/docs')).toEqual([
      { value: '', label: 'Any project' },
      { value: '/srv/docs', label: 'docs' },
      { value: '/srv/site', label: 'site' },
    ]);
    expect(projectChoices([], '/srv/docs').map((p) => p.value)).toEqual(['', '/srv/docs']);
    expect(projectChoices(left, '')).toEqual([]);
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

  it('says what is selected, and nothing while nothing is: the count of the list is beside the title', () => {
    expect(selectionLine({ selected: 3, shown: 40 })).toBe('3 of 40 selected');
    expect(selectionLine({ selected: 0, shown: 40 })).toBe('');
  });

  it('counts the conversations beside the title, and how many of them a search or a filter shows', () => {
    expect(countLine({ shown: 7, total: 7 })).toBe('7');
    expect(countLine({ shown: 3, total: 7 })).toBe('3 of 7');
    expect(countLine({ shown: 0, total: 7 })).toBe('0 of 7');
  });

  it('says so when the list is only the newest of what is saved', () => {
    // With 350 saved the page loads the newest 200: no count may read as all of them.
    expect(countLine({ shown: 200, total: 200, newest: true })).toBe('newest 200');
    expect(countLine({ shown: 12, total: 200, newest: true })).toBe('12 of the newest 200');
    expect(selectionLine({ selected: 200, shown: 200, newest: true })).toBe('200 of the newest 200 selected');
    expect(selectionLine({ selected: 5, shown: 200, newest: true })).toBe('5 of the newest 200 selected');
    expect(selectionLine({ selected: 0, shown: 200, newest: true })).toBe('');
    // The selection row says it too: Select all there is not every conversation.
    const bar = renderToStaticMarkup(
      createElement(SelectionBar, {
        selected: 200,
        shown: 200,
        newest: true,
        state: true,
        onSelectAll() {},
        onDelete() {},
      }),
    );
    expect(bar).toContain('200 of the newest 200 selected');
  });

  it('knows the list is only the newest when it holds as many as the page asks for and no search reaches past it', () => {
    const rows = (n: number) => Array.from({ length: n }, (_, i) => row(`s${i}`));
    expect(onlyNewest(rows(SESSIONS_LIMIT), '')).toBe(true);
    expect(onlyNewest(rows(SESSIONS_LIMIT - 1), '')).toBe(false);
    // A search asks the engine about every saved conversation.
    expect(onlyNewest(rows(SESSIONS_LIMIT), 'parser')).toBe(false);
    expect(onlyNewest(rows(SESSIONS_LIMIT), '   ')).toBe(true);
  });

  it('counts through a delete while it runs', () => {
    expect(selectionLine({ selected: 8, shown: 40, deleting: { done: 2, total: 8 } })).toBe('Deleting 3 of 8…');
    expect(selectionLine({ selected: 8, shown: 40, deleting: { done: 8, total: 8 } })).toBe('Deleting 8 of 8…');
  });

  it("counts the engine's hits that are older than the loaded rows in the total, never more shown than there are", () => {
    const loaded = [row('a'), row('b')];
    expect(totalConversations(loaded, undefined)).toBe(2);
    expect(totalConversations(loaded, [row('b'), row('old-1'), row('old-2')])).toBe(4);
    // 200 loaded and 10 older hits, all shown by a broad search: "210", not "210 of 200".
    expect(countLine({ shown: 210, total: 210 })).toBe('210');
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
    expect(outcome).toEqual({ deleted: ['a', 'c'], gone: [], failed: [{ id: 'b', reason: BUSY }] });
    expect(progress).toEqual([1, 2, 3]);
  });

  it('counts a conversation the engine no longer has as already gone, not as a failure', async () => {
    const refuse = (code: string, message: string) => Object.assign(new Error(message), { code });
    const request = async (_method: string, params: unknown) => {
      const id = (params as { sessionIds: string[] }).sessionIds[0];
      if (id === 'gone') throw refuse('notFound', 'No saved conversation has the id gone.');
      if (id === 'open') throw refuse('busy', BUSY);
      return { deleted: 1 };
    };
    expect(await deleteEach(request as never, ['a', 'gone', 'open'])).toEqual({
      deleted: ['a'],
      gone: ['gone'],
      failed: [{ id: 'open', reason: BUSY, code: 'busy' }],
    });
  });

  describe('the line afterwards', () => {
    const ids = (n: number) => Array.from({ length: n }, (_, i) => `id-${i}`);
    const busy = (n: number) => ids(n).map((id) => ({ id, reason: BUSY, code: 'busy' }));
    const report = (o: Partial<Parameters<typeof deleteReport>[0]>, stillSelected = false) =>
      deleteReport({ deleted: [], gone: [], failed: [], ...o }, { stillSelected });

    it('counts what went', () => {
      expect(report({ deleted: ids(7) })).toEqual({ title: 'Deleted 7.' });
    });

    it('says a conversation was already gone, in a count, without its id', () => {
      expect(report({ deleted: ids(18), gone: ['x1', 'x2'] })).toEqual({ title: 'Deleted 18. 2 were already gone.' });
      expect(report({ gone: ['x1'] })).toEqual({ title: '1 was already gone.' });
    });

    it('puts the count in the title and the reason under it', () => {
      expect(report({ deleted: ids(7), failed: busy(1) })).toEqual({
        title: 'Deleted 7. 1 could not be deleted.',
        description: BUSY,
      });
      expect(report({ failed: [{ id: 'b', reason: 'The connection dropped' }] })).toEqual({
        title: '1 could not be deleted.',
        description: 'The connection dropped.',
      });
    });

    it('speaks of several open conversations in the plural', () => {
      expect(report({ deleted: ids(2), failed: busy(3) })).toEqual({
        title: 'Deleted 2. 3 could not be deleted.',
        description: 'Those conversations are open. Close them, then delete them.',
      });
    });

    it('says the ones that stayed are still selected, when they are', () => {
      expect(report({ failed: busy(3) }, true).description).toBe(
        'Those conversations are open. Close them, then delete them. They are still selected.',
      );
      expect(report({ failed: busy(1) }, true).description).toBe(`${BUSY} It is still selected.`);
    });

    it('says each reason once, and no more than two of them', () => {
      const failed = [
        ...busy(2),
        { id: 'c', reason: 'The connection dropped.' },
        { id: 'd', reason: 'The connection dropped.' },
        { id: 'e', reason: 'The disk is full.' },
        { id: 'f', reason: 'The database is locked.' },
      ];
      expect(report({ failed })).toEqual({
        title: '6 could not be deleted.',
        description:
          'Those conversations are open. Close them, then delete them. The connection dropped. And 2 other reasons.',
      });
    });

    it('never prints an id the engine put in its sentence', () => {
      const out = report({ failed: [{ id: 'a1b2c3d4-0000', reason: 'The row a1b2c3d4-0000 is locked.' }] });
      expect(JSON.stringify(out)).not.toContain('a1b2c3d4');
      expect(out.description).toBe('The row is locked.');
    });
  });

  it('asks once, naming the conversation, or the first three and how many more', () => {
    expect(confirmText([row('a', { title: 'Fix the parser' })])).toEqual({
      title: 'Delete this conversation for good?',
      description: '“Fix the parser” cannot be brought back.',
      cancel: 'Keep it',
    });
    expect(confirmText([row('a', { title: null })]).description).toBe(
      '“Untitled conversation” cannot be brought back.',
    );
    const named = (n: number) =>
      confirmText(Array.from({ length: n }, (_, i) => row(`r${i}`, { title: `Talk ${i + 1}` })));
    expect(named(2)).toEqual({
      title: 'Delete 2 conversations for good?',
      description: '“Talk 1” and “Talk 2” cannot be brought back.',
      cancel: 'Keep them',
    });
    expect(named(3).description).toBe('“Talk 1”, “Talk 2” and “Talk 3” cannot be brought back.');
    expect(named(4).description).toBe('“Talk 1”, “Talk 2”, “Talk 3” and 1 more cannot be brought back.');
    expect(named(40)).toEqual({
      title: 'Delete 40 conversations for good?',
      description: '“Talk 1”, “Talk 2”, “Talk 3” and 37 more cannot be brought back.',
      cancel: 'Keep them',
    });
    // A title as long as a title can be is cut, so three of them still fit the dialog.
    const long = confirmText([row('a', { title: 'x'.repeat(70) }), row('b')]).description;
    expect(long).toContain(`“${'x'.repeat(39)}…”`);
  });
});

describe('pinned conversations', () => {
  const now = at(12, 12, 9);
  const pinned = (id: string, pinnedAt: number, over: Partial<SessionRow> = {}) => row(id, { pinnedAt, ...over });

  it('give the focus back to the moved row once the reloaded list shows it pinned or unpinned, not before', () => {
    const before = [row('a'), pinned('b', 5)];
    expect(pinMoved(before, { id: 'a', pinned: true })).toBe('waiting');
    expect(pinMoved([pinned('a', 9), pinned('b', 5)], { id: 'a', pinned: true })).toBe('shown');
    expect(pinMoved(before, { id: 'b', pinned: false })).toBe('waiting');
    expect(pinMoved([row('a'), row('b')], { id: 'b', pinned: false })).toBe('shown');
    // A search or a filter that no longer shows the row: there is no row to give the focus to.
    expect(pinMoved([row('b')], { id: 'a', pinned: true })).toBe('gone');
  });

  it('sit first, under Pinned, most recently pinned first, and leave the days to the rest', () => {
    const rows = [
      row('a', { updated: at(12, 12, 8) }),
      pinned('p-old', 5, { updated: at(12, 12, 7) }),
      row('c', { updated: at(12, 11, 22) }),
      pinned('p-new', 9, { updated: at(1, 3) }),
    ];
    const groups = dayGroups(rows, now);
    expect(groups.map((g) => [g.label, g.rows.map((r) => r.id)])).toEqual([
      ['Pinned', ['p-new', 'p-old']],
      ['Today', ['a']],
      ['Yesterday', ['c']],
    ]);
    expect(groups[0].key).toBe('pinned');
    // A day's heading says the day; Pinned's does not, so its rows say their own.
    expect(groups.map((g) => g.says)).toEqual(['nothing', 'day', 'day']);
  });

  it('say their day beside the time, since no day heading is over them', () => {
    const time = (ms: number) => timeOfDay(ms);
    const today = row('t', { updated: at(12, 12, 8), cwd: '/srv/site' });
    expect(rowMeta(today, [], { says: 'nothing', now })).toBe(`site, ${time(today.updated)}`);
    const yesterday = row('y', { updated: at(12, 11, 8), cwd: '/srv/site' });
    expect(rowMeta(yesterday, [], { says: 'nothing', now })).toBe(`site, Yesterday, ${time(yesterday.updated)}`);
    expect(rowMeta(yesterday, [], { says: 'day', now })).toBe(`site, ${time(yesterday.updated)}`);
    expect(shortDay(at(12, 9), now)).toBe('Wed 9 Dec');
    expect(shortDay(at(12, 30, 12, 0, 2025), now)).toBe('30 Dec 2025');
    expect(shortDay(at(12, 12, 1), now)).toBe('');
  });

  it('are drawn under a Pinned heading before the days', () => {
    const rows = [row('a', { updated: at(12, 12, 8) }), pinned('p', 1, { updated: at(12, 1) })];
    const out = renderToStaticMarkup(
      createElement(SessionList, {
        groups: dayGroups(rows, now),
        now,
        selected: new Set<string>(),
        actions: {} as never,
        onSelect() {},
        onDelete() {},
        onInspect() {},
        onPin() {},
      }),
    );
    const headings = [...out.matchAll(/<h2 class="session-day"[^>]*>([^<]+)<\/h2>/g)].map((m) => m[1]);
    expect(headings).toEqual(['Pinned', 'Today']);
    expect(out).toContain(`Tue 1 Dec, ${timeOfDay(at(12, 1))}`);
  });

  it('are pinned and unpinned by the engine, which the page then reads again', async () => {
    const sent: unknown[] = [];
    const request = async (method: string, params: unknown) => {
      sent.push([method, params]);
      return { pinned: true };
    };
    let reloads = 0;
    const actions = sessionActions(
      request as never,
      () => reloads++,
      () => {},
    );
    await actions.pin('s1', true);
    await actions.pin('s1', false);
    expect(sent).toEqual([
      ['sessions.pin', { sessionId: 's1', pinned: true }],
      ['sessions.pin', { sessionId: 's1', pinned: false }],
    ]);
    expect(reloads).toBe(2);
  });

  it('show the engine’s sentence when a pin fails', async () => {
    const errors: (string | undefined)[] = [];
    const request = async () => {
      throw new Error('No saved conversation has that id.');
    };
    const actions = sessionActions(
      request as never,
      () => {},
      (e) => errors.push(e),
    );
    await expect(actions.pin('gone', true)).rejects.toThrow();
    expect(errors).toEqual(['No saved conversation has that id.']);
  });
});

describe('grouping by project', () => {
  const now = at(12, 12, 9);
  const shape = (groups: ReturnType<typeof projectGroups>) => groups.map((g) => [g.label, g.rows.map((r) => r.id)]);

  it('puts each conversation under its project, the project with the newest conversation first', () => {
    const rows = [
      row('a', { cwd: '/p/site', updated: at(12, 12, 8) }),
      row('b', { cwd: '/p/docs', updated: at(12, 12, 7) }),
      row('c', { cwd: '/p/site', updated: at(12, 10) }),
      row('d', { cwd: '/p/garden', updated: at(12, 9) }),
      row('e', { cwd: '/p/docs', updated: at(11, 1) }),
    ];
    const groups = projectGroups(rows, []);
    expect(shape(groups)).toEqual([
      ['site', ['a', 'c']],
      ['docs', ['b', 'e']],
      ['garden', ['d']],
    ]);
    // The heading names the folder, so a row leaves it out and says its day instead.
    expect(groups.every((g) => g.says === 'folder')).toBe(true);
    expect(new Set(groups.map((g) => g.key)).size).toBe(3);
  });

  it('gives the folder a conversation opens in by default a heading of its own, in the same order by newest', () => {
    const rows = [
      row('a', { cwd: '/data/projects', updated: at(12, 12, 8) }),
      row('b', { cwd: '/data/projects/site', updated: at(12, 11) }),
      row('c', { cwd: '/data/projects/', updated: at(12, 10) }),
    ];
    expect(shape(projectGroups(rows, ['/data/projects']))).toEqual([
      ['No project', ['a', 'c']],
      ['site', ['b']],
    ]);
  });

  it('names two projects that share a folder name by their whole paths', () => {
    const rows = [row('a', { cwd: '/home/me/site' }), row('b', { cwd: '/srv/site' }), row('c', { cwd: '/p/docs' })];
    expect(projectGroups(rows, []).map((g) => g.label)).toEqual(['/home/me/site', '/srv/site', 'docs']);
  });

  it('keeps the pinned ones first, under Pinned', () => {
    const rows = [row('a', { cwd: '/p/site' }), row('p', { cwd: '/p/docs', pinnedAt: 1 })];
    expect(shape(projectGroups(rows, []))).toEqual([
      ['Pinned', ['p']],
      ['site', ['a']],
    ]);
  });

  it('is one of two ways to group the list, by day being the other', () => {
    const rows = [row('a', { cwd: '/p/site', updated: at(12, 12, 8) })];
    expect(listGroups(rows, { by: 'day', now, defaults: [] }).map((g) => g.label)).toEqual(['Today']);
    expect(listGroups(rows, { by: 'project', now, defaults: [] }).map((g) => g.label)).toEqual(['site']);
  });

  it('has its rows say their day and time, and no folder, since the heading names it', () => {
    const yesterday = row('y', { cwd: '/p/site', updated: at(12, 11, 8) });
    expect(rowMeta(yesterday, [], { says: 'folder', now })).toBe(`Yesterday, ${timeOfDay(yesterday.updated)}`);
  });

  it('is kept in this browser: day unless it says project, and a storage that refuses changes nothing', () => {
    const store = new Map<string, string>();
    const storage = {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => store.set(k, v),
    };
    expect(readGroupBy(storage)).toBe('day');
    writeGroupBy('project', storage);
    expect(store.get(GROUP_BY_KEY)).toBe('project');
    expect(readGroupBy(storage)).toBe('project');
    store.set(GROUP_BY_KEY, 'folder');
    expect(readGroupBy(storage)).toBe('day');
    const broken = {
      getItem: () => {
        throw new Error('blocked');
      },
      setItem: () => {
        throw new Error('blocked');
      },
    };
    expect(readGroupBy(broken)).toBe('day');
    expect(() => writeGroupBy('project', broken)).not.toThrow();
    expect(readGroupBy(undefined)).toBe('day');
  });

  it('is chosen with a Group by selector after the filters', () => {
    const out = (groupBy: 'day' | 'project') =>
      renderToStaticMarkup(
        createElement(SessionFilters, {
          rows: [row('a', { mode: 'code' }), row('b', { mode: 'chat' })],
          query: '',
          filter: NO_FILTER,
          groupBy,
          onQuery() {},
          onFilter() {},
          onGroupBy() {},
        }),
      );
    expect(out('day')).toMatch(/<label[^>]*>Group by<\/label>/);
    expect(out('day')).toContain('Group by day');
    expect(out('project')).toContain('Group by project');
    // After the chips, outside the group of filters, which Clear filters releases.
    expect(out('day').indexOf('Group by')).toBeGreaterThan(out('day').indexOf('aria-label="Chat 1"'));
    // The group holds the chips alone (buttons, no divs): its first </div> is its end.
    const chips = /aria-label="Filter conversations">(.*?)<\/div>/s.exec(out('day'))?.[1] ?? '';
    expect(chips).toContain('aria-label="Chat 1"');
    expect(chips).not.toContain('Group by');
  });
});

describe('a search’s words, marked', () => {
  it('splits a text into its parts, the words marked wherever they are, in any case', () => {
    expect(markedParts('Fix the Parser, then the parser tests', ['parser'])).toEqual([
      { text: 'Fix the ', mark: false },
      { text: 'Parser', mark: true },
      { text: ', then the ', mark: false },
      { text: 'parser', mark: true },
      { text: ' tests', mark: false },
    ]);
    expect(markedParts('nothing here', [])).toEqual([{ text: 'nothing here', mark: false }]);
    expect(markedParts('nothing here', ['tea'])).toEqual([{ text: 'nothing here', mark: false }]);
  });

  it('marks the longer of two words that overlap, and takes a word’s characters literally', () => {
    expect(markedParts('passkeys', ['pass', 'passkey']).filter((p) => p.mark)).toEqual([
      { text: 'passkey', mark: true },
    ]);
    expect(
      markedParts('a (b) c.d', ['(b)', 'c.d'])
        .filter((p) => p.mark)
        .map((p) => p.text),
    ).toEqual(['(b)', 'c.d']);
  });

  it('takes the words the box filters on', () => {
    expect(searchWords('  Tea  cups ')).toEqual(['tea', 'cups']);
    expect(searchWords('')).toEqual([]);
  });

  describe('in a row', () => {
    const item = (session: ShownSession, query: string) =>
      renderToStaticMarkup(
        createElement(
          'ul',
          null,
          createElement(SessionItem, {
            session,
            words: searchWords(query),
            selected: false,
            actions: {} as never,
            onSelect() {},
            onDelete() {},
            onInspect() {},
          }),
        ),
      );

    it('marks the words in the title and the sentence about it', () => {
      const out = item(row('s1', { title: 'Fix the parser', description: 'The parser dropped a token.' }), 'parser');
      expect(out).toContain('<a class="row-title" href="/c/s1">Fix the <mark>parser</mark></a>');
      expect(out).toContain('The <mark>parser</mark> dropped a token.');
      expect(item(row('s1', { title: 'Fix the parser' }), '')).not.toContain('<mark>');
    });

    it('shows the matching line of a conversation found in its messages, under the row, with the words marked', () => {
      const hit = { ...row('s1', { title: 'Lisbon' }), inMessages: true, snippet: '…take the tram to Belém at ten…' };
      const out = item(hit, 'tram');
      expect(out).toContain('<span class="session-snippet">…take the <mark>tram</mark> to Belém at ten…</span>');
      expect(out).not.toContain('Found in its messages');
      // The line comes after the meta line.
      expect(out.indexOf('session-snippet')).toBeGreaterThan(out.indexOf('session-meta'));
    });

    it('still says it was found in its messages when the engine sent no line', () => {
      expect(item({ ...row('s1'), inMessages: true }, 'tram')).toContain('Found in its messages.');
    });

    it('draws a snippet’s text as text, never as markup', () => {
      const hit = { ...row('s1'), inMessages: true, snippet: 'run <b onclick="x()">tram</b> & go' };
      const out = item(hit, 'tram');
      expect(out).toContain('run &lt;b onclick=&quot;x()&quot;&gt;<mark>tram</mark>&lt;/b&gt; &amp; go');
      expect(out).not.toContain('<b ');
    });
  });

  it('keeps the engine’s line with a hit the page adds', () => {
    const hit = row('old', { title: 'Lisbon', snippet: 'the tram' });
    const shown = shownSessions({ loaded: [], hits: [hit], text: 'tram', filter: NO_FILTER });
    expect(shown).toEqual([{ ...hit, inMessages: true }]);
  });
});

describe('when nothing matches', () => {
  const none = (query: string, filter = NO_FILTER) =>
    renderToStaticMarkup(
      createElement(SessionList, {
        groups: [],
        query,
        filter,
        selected: new Set<string>(),
        actions: {} as never,
        onSelect() {},
        onDelete() {},
        onInspect() {},
        onClearSearch() {},
        onClearFilters() {},
      }),
    );
  /** Each button's words: Astryx draws a label twice, once hidden to hold its width, so the first is taken. */
  const buttons = (markup: string) =>
    [...markup.matchAll(/<button\b[^>]*>(.*?)<\/button>/gs)].map((m) => /<span[^>]*>([^<]+)</.exec(m[1])?.[1]);

  it('follows the line with Clear search, so the way back is beside it', () => {
    const out = none('tea');
    expect(out).toContain('No conversations match “tea”.');
    expect(buttons(out)).toEqual(['Clear search']);
    expect(out.indexOf('Clear search')).toBeGreaterThan(out.indexOf('No conversations match'));
  });

  it('adds Clear filters when a filter is on, and offers only that when there are no words', () => {
    const code = { modes: ['code'], project: '' };
    expect(buttons(none('tea', code))).toEqual(['Clear search', 'Clear filters']);
    expect(buttons(none('', code))).toEqual(['Clear filters']);
  });

  it('keeps the empty state for a page with nothing saved: there is nothing to clear', () => {
    expect(buttons(none(''))).toEqual([]);
  });
});

describe('Preview beside the list', () => {
  it('shows the conversation as the list has it now, so a rename or a pin from the list shows in it', () => {
    const opened = row('a', { title: 'Old title' });
    const reloaded = [row('b'), row('a', { title: 'New title', pinnedAt: 9 })];
    expect(previewedRow(reloaded, opened)).toBe(reloaded[1]);
    // A filter that hides it leaves Preview on the one it opened with.
    expect(previewedRow([row('b')], opened)).toBe(opened);
    expect(previewedRow(reloaded, undefined)).toBeUndefined();
  });

  it('opens as a panel when the page has room for it beside a readable list, and as a dialog otherwise', () => {
    expect(previewFits(PREVIEW_PANEL_FITS)).toBe(true);
    expect(previewFits(PREVIEW_PANEL_FITS - 1)).toBe(false);
    expect(previewFits(undefined)).toBe(false);
  });

  it('moves to the next row with ↓ and the one before with ↑, in the order drawn, and stops at the ends', () => {
    const order = ['p', 'a', 'b'];
    expect(stepPreview(order, 'a', 'down')).toBe('b');
    expect(stepPreview(order, 'a', 'up')).toBe('p');
    expect(stepPreview(order, 'b', 'down')).toBe('b');
    expect(stepPreview(order, 'p', 'up')).toBe('p');
    // A row a filter has since hidden: the arrows start from the top of what is shown.
    expect(stepPreview(order, 'gone', 'down')).toBe('p');
    expect(stepPreview([], 'a', 'down')).toBeUndefined();
  });

  describe('its keys', () => {
    const element = (matches: string[] = []) => ({
      isContentEditable: false,
      closest: (selectors: string) => (matches.some((m) => selectors.split(/,\s*/).includes(m)) ? {} : null),
    });
    const press = (key: string, over: Record<string, unknown> = {}) =>
      previewKey({
        key,
        ctrlKey: false,
        metaKey: false,
        altKey: false,
        shiftKey: false,
        defaultPrevented: false,
        target: element(),
        ...over,
      });

    it('are ↑, ↓ and Esc, from anywhere on the page', () => {
      expect(press('ArrowDown')).toBe('down');
      expect(press('ArrowUp')).toBe('up');
      expect(press('Escape')).toBe('close');
      expect(press('ArrowDown', { target: element(['button']) })).toBe('down');
      expect(press('Enter')).toBeUndefined();
    });

    it('leave a field, a menu and a dialog their own arrows and Esc, and a key with a modifier alone', () => {
      expect(press('ArrowDown', { target: element(['input:not([type="checkbox"]):not([type="radio"])']) })).toBe(
        undefined,
      );
      expect(press('Escape', { target: element(['[role="menu"]']) })).toBeUndefined();
      expect(press('Escape', { target: element(['dialog']) })).toBeUndefined();
      expect(press('ArrowDown', { shiftKey: true })).toBeUndefined();
      expect(press('ArrowDown', { metaKey: true })).toBeUndefined();
      expect(press('ArrowDown', { defaultPrevented: true })).toBeUndefined();
    });
  });

  it('is a panel named for the conversation, with a way to close it and its keys said in muted type', () => {
    const out = renderToStaticMarkup(
      createElement(SessionPeek, {
        request: never as never,
        session: row('s1', { title: 'Lisbon' }),
        onClose() {},
      }),
    );
    expect(out).toMatch(/^<aside class="session-peek"[^>]*aria-labelledby="([^"]+)"/);
    const label = /aria-labelledby="([^"]+)"/.exec(out)?.[1];
    expect(out).toMatch(new RegExp(`<h2[^>]*id="${label}"[^>]*>Lisbon</h2>`));
    expect(out).toContain('Preview');
    expect(out).toMatch(/aria-keyshortcuts="ArrowUp ArrowDown Escape"/);
    expect(out).toMatch(/<button[^>]*aria-label="Close Preview"/);
    expect(out).toContain('<p class="session-peek-keys">↑ ↓ to move, Esc to close</p>');
  });

  it('marks the row it shows', () => {
    const item = (previewing: boolean) =>
      renderToStaticMarkup(
        createElement(
          'ul',
          null,
          createElement(SessionItem, {
            session: row('s1', { title: 'Lisbon' }),
            previewing,
            selected: false,
            actions: {} as never,
            onSelect() {},
            onDelete() {},
            onInspect() {},
          }),
        ),
      );
    expect(item(true)).toMatch(/<li class="session-row"[^>]*data-previewing="true"/);
    expect(item(true)).toMatch(/<a class="row-title"[^>]*aria-current="true"/);
    expect(item(false)).not.toContain('data-previewing');
    expect(item(false)).not.toContain('aria-current');
  });
});

describe('renaming in place', () => {
  const item = (over: Record<string, unknown> = {}) =>
    renderToStaticMarkup(
      createElement(
        'ul',
        null,
        createElement(SessionItem, {
          session: row('s1', { title: 'Fix the parser', description: 'The last token.' }),
          selected: false,
          actions: {} as never,
          onSelect() {},
          onDelete() {},
          onInspect() {},
          startRenaming: true,
          ...over,
        }),
      ),
    );

  it('turns the title into a field in its own row, holding the title, with no form under the row', () => {
    const out = item();
    expect(out.match(/<li\b/g)).toHaveLength(1);
    expect(out).not.toContain('fact-more');
    const text = /<div class="session-text">(.*?)<\/li>/s.exec(out)?.[1] ?? '';
    expect(text).toMatch(/^<form class="session-rename"/);
    expect(text).toMatch(/<input[^>]*value="Fix the parser"/);
    // The link is gone while the title is a field, so a press on the row does not open the conversation.
    expect(out).not.toContain('class="row-title"');
    // The rest of the row stays as it was.
    expect(text).toContain('The last token.');
    expect(text).toContain('session-meta');
  });

  it('says Enter saves and Esc cancels, in muted type beside the field, and has no buttons for them', () => {
    const out = item();
    const keys = /<span class="session-rename-keys" id="([^"]+)">(.*?)<\/span><\/form>/.exec(out);
    expect(keys).not.toBeNull();
    // Both ways are in the page, and app.css shows the one for the screen: tapping away is how a touch screen cancels.
    expect(keys?.[2]).toBe(
      '<span class="session-rename-typed">Enter to save, Esc to cancel</span>' +
        '<span class="session-rename-touch">Return to save, tap away to cancel</span>',
    );
    expect(out).toMatch(new RegExp(`<input[^>]*aria-describedby="[^"]*${keys?.[1]}[^"]*"`));
    expect(out).not.toMatch(/>Save<|>Cancel</);
  });

  it('cancels when the focus leaves for the page, but not while it saves, nor for another app', () => {
    const left = { saving: false, stayedInside: false, pageHasFocus: true };
    expect(renameBlurCancels(left)).toBe(true);
    expect(renameBlurCancels({ ...left, saving: true })).toBe(false);
    expect(renameBlurCancels({ ...left, stayedInside: true })).toBe(false);
    expect(renameBlurCancels({ ...left, pageHasFocus: false })).toBe(false);
  });

  it('is named for a screen reader as the title it changes', () => {
    expect(item()).toMatch(/<label[^>]*>Title<\/label>/);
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

describe("the search box's engine search", () => {
  afterEach(() => vi.useRealTimers());

  /** A runner over a search the test answers by hand, with every request it sent and every answer it delivered. */
  function runner() {
    vi.useFakeTimers();
    const sent: { text: string; answer: (rows: string[]) => void; fail: (e: Error) => void }[] = [];
    const delivered: { text: string; rows?: string[]; error?: string }[] = [];
    const search = (text: string) =>
      new Promise<string[]>((answer, fail) => {
        sent.push({ text, answer, fail });
      });
    const run = searchRunner<string[]>({ search, deliver: (answer) => delivered.push(answer) });
    /** Lets the promises of the answers given so far run their handlers. */
    const settle = () => vi.advanceTimersByTimeAsync(0);
    return { run, sent, delivered, settle, texts: () => sent.map((s) => s.text) };
  }

  it('waits for a pause in the typing, then asks once for what the box holds', async () => {
    const { run, texts } = runner();
    for (const typed of ['l', 'li', 'lis', 'lisb']) {
      run.ask(typed);
      vi.advanceTimersByTime(SEARCH_DELAY_MS - 1);
    }
    expect(texts()).toEqual([]);
    vi.advanceTimersByTime(1);
    expect(texts()).toEqual(['lisb']);
    // Drawing the page again with the same words in the box asks nothing more, and neither does a trailing space.
    run.ask('lisb');
    run.ask(' lisb ');
    vi.advanceTimersByTime(SEARCH_DELAY_MS * 4);
    expect(texts()).toEqual(['lisb']);
  });

  it('delivers the answer for the words in the box, and drops one that comes back late for earlier words', async () => {
    const { run, sent, delivered, settle } = runner();
    run.ask('lis');
    vi.advanceTimersByTime(SEARCH_DELAY_MS);
    run.ask('lisbon');
    vi.advanceTimersByTime(SEARCH_DELAY_MS);
    expect(sent.map((s) => s.text)).toEqual(['lis', 'lisbon']);
    // The answers come back in the other order.
    sent[1].answer(['the lisbon trip']);
    await settle();
    sent[0].answer(['the lisbon trip', 'a list']);
    await settle();
    expect(delivered).toEqual([{ text: 'lisbon', rows: ['the lisbon trip'] }]);
  });

  it('drops an answer that arrives while newer words wait to be asked for', async () => {
    const { run, sent, delivered, settle } = runner();
    run.ask('lis');
    vi.advanceTimersByTime(SEARCH_DELAY_MS);
    run.ask('lisb');
    sent[0].answer(['a list']);
    await settle();
    expect(delivered).toEqual([]);
  });

  it('asks nothing for an empty box, and forgets what it was waiting to ask', async () => {
    const { run, sent, delivered, settle, texts } = runner();
    run.ask('lis');
    run.ask('   ');
    vi.advanceTimersByTime(SEARCH_DELAY_MS * 4);
    expect(texts()).toEqual([]);
    // An answer on its way when the box was cleared is dropped.
    run.ask('porto');
    vi.advanceTimersByTime(SEARCH_DELAY_MS);
    run.ask('');
    sent[0].answer(['porto']);
    await settle();
    expect(delivered).toEqual([]);
    run.again();
    expect(texts()).toEqual(['porto']);
  });

  it('asks again at once after a delete or a rename, for the words the box holds now', async () => {
    const { run, sent, delivered, settle, texts } = runner();
    run.ask('lis');
    vi.advanceTimersByTime(SEARCH_DELAY_MS);
    sent[0].answer(['one', 'two']);
    await settle();
    run.again();
    expect(texts()).toEqual(['lis', 'lis']);
    sent[1].answer(['one']);
    await settle();
    expect(delivered).toEqual([
      { text: 'lis', rows: ['one', 'two'] },
      { text: 'lis', rows: ['one'] },
    ]);
    // Asked for while the typing pause runs, it does not wait for the pause, and the pause does not ask twice.
    run.ask('lisbon');
    run.again();
    vi.advanceTimersByTime(SEARCH_DELAY_MS * 4);
    expect(texts()).toEqual(['lis', 'lis', 'lisbon']);
  });

  it('delivers a failure as its sentence, for the words it was about', async () => {
    const { run, sent, delivered, settle } = runner();
    run.ask('lis');
    vi.advanceTimersByTime(SEARCH_DELAY_MS);
    sent[0].fail(new Error('The engine is not connected.'));
    await settle();
    expect(delivered).toEqual([{ text: 'lis', error: 'The engine is not connected.' }]);
  });

  it('sends and delivers nothing once the page has gone', async () => {
    const { run, sent, delivered, settle, texts } = runner();
    run.ask('lis');
    vi.advanceTimersByTime(SEARCH_DELAY_MS);
    run.ask('lisbon');
    run.stop();
    sent[0].answer(['a list']);
    await settle();
    vi.advanceTimersByTime(SEARCH_DELAY_MS * 4);
    run.ask('porto');
    run.again();
    vi.advanceTimersByTime(SEARCH_DELAY_MS * 4);
    expect(texts()).toEqual(['lis']);
    expect(delivered).toEqual([]);
  });
});

describe('timeOfDay', () => {
  // Some ICU versions part the time from AM/PM with a narrow no-break space.
  const plain = (text: string | undefined) => text?.replace(/[\u202f\u00a0]/g, ' ');

  it('is the transcript’s clock, so a row and a message say a time one way: 2:30 PM, not 14:30', () => {
    const t = at(12, 12, 14, 30);
    expect(plain(timeOfDay(t, 'en-US'))).toBe('2:30 PM');
    expect(plain(timeOfDay(at(12, 12, 9, 5), 'en-US'))).toBe('9:05 AM');
    // A message said today shows its clock alone, the same one, in any locale and in the browser's own.
    for (const locale of ['en-US', 'en-GB', 'de-DE'])
      expect(timeOfDay(t, locale)).toBe(messageTime(t, t, locale)?.text);
    expect(timeOfDay(t)).toBe(messageTime(t, t)?.text);
  });

  it('is the one way web/src writes a time of day: nothing pins the 24-hour clock of a locale the reader may not use', () => {
    const sources = (dir: string): string[] =>
      readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
        e.isDirectory() ? sources(join(dir, e.name)) : /\.tsx?$/.test(e.name) ? [join(dir, e.name)] : [],
      );
    const pinned = sources(join(__dirname, '..', 'web', 'src')).flatMap((file) =>
      [
        ...readFileSync(file, 'utf8').matchAll(
          /(?:DateTimeFormat|toLocale(?:Time)?String)\(\s*(['"][^'"]*['"])[^;]*?(?:hour|timeStyle)/g,
        ),
      ].map((m) => `${file.split('/web/src/')[1]}: ${m[1]}`),
    );
    expect(pinned).toEqual([]);
  });
});

/** A request that never answers: the page as it first draws, before anything has loaded. */
const never = () => new Promise<never>(() => {});
const page = (over: Record<string, unknown> = {}) =>
  renderToStaticMarkup(createElement(SessionsPage, { request: never as never, query: '', onQuery() {}, ...over }));

describe('the page', () => {
  it('is the standard reading width, not the wide one: its search and row buttons stay near the titles', () => {
    // In a row of its own, which Preview joins as a panel when there is room for it.
    expect(page()).toMatch(/^<div class="session-browse"><div class="page-frame page-frame-form">/);
  });

  it('puts the count in the title, after a pause for a screen reader, and says when it changes', () => {
    const titled = (count?: string) =>
      renderToStaticMarkup(createElement(Page, { title: 'Conversations', count } as Parameters<typeof Page>[0], 'x'));
    expect(titled('3 of 7')).toMatch(
      /<h1[^>]*>Conversations<span class="page-count" aria-live="polite"><span class="sr-only">, <\/span>3 of 7<\/span><\/h1>/,
    );
    expect(titled()).toMatch(/<h1[^>]*>Conversations<\/h1>/);
  });

  it('starts a conversation from the end of its title line, as the sidebar’s New does', () => {
    const actions = /<div class="page-actions">(.*?)<\/div>/s.exec(page())?.[1] ?? '';
    const button = /<a\b[^>]*>.*?<\/a>/s.exec(actions)?.[0] ?? '';
    expect(button).toMatch(/^<a[^>]*data-variant="primary"[^>]*href="\/"/);
    expect(button).toContain('New conversation');
  });
});

describe('the search box', () => {
  const filters = (query = '') =>
    renderToStaticMarkup(
      createElement(SessionFilters, { rows: [row('a')], query, filter: NO_FILTER, onQuery() {}, onFilter() {} }),
    );

  it('is one field with a magnifier and a placeholder, named Search conversations for a screen reader', () => {
    const out = filters();
    // The label is there for a screen reader and hidden from sight: Astryx draws a visible one with a span inside.
    expect(out).toMatch(/<label for="[^"]+"[^>]*>Search conversations<\/label>/);
    expect(out).toMatch(/<svg[^>]*lucide-search[^>]*>.*?<\/svg><input[^>]*type="search"/s);
    expect(out).toMatch(/<input[^>]*placeholder="Search titles and messages"/);
  });

  it('shows its key, /, at its end while it is empty, and tells a screen reader the key', () => {
    expect(filters()).toMatch(/<input[^>]*aria-keyshortcuts="\/"/);
    expect(filters()).toContain('<span class="session-search-key" aria-hidden="true">/</span>');
    expect(filters('tea')).not.toContain('session-search-key');
  });
});

describe('the mode chips', () => {
  it('say how many of the loaded conversations each mode has, in quieter type after its name', () => {
    const rows = [row('a', { mode: 'code' }), row('b', { mode: 'chat' }), row('c', { mode: 'code' })];
    const out = renderToStaticMarkup(
      createElement(SessionFilters, { rows, query: 'zzz', filter: NO_FILTER, onQuery() {}, onFilter() {} }),
    );
    // Counted over what is loaded, not what the search shows: the box holds words that match nothing.
    const chip = (name: string) =>
      new RegExp(
        `<button[^>]*aria-label="${name}"[^>]*>(?:<[^>]+>)*${name.split(' ')[0]} <span class="filter-count">${name.split(' ')[1]}</span>`,
      );
    expect(out).toMatch(chip('Chat 1'));
    expect(out).toMatch(chip('Code 2'));
    expect(out).not.toMatch(/aria-label="(Work|Ask)/);
  });

  it('start with All, pressed while no mode is, so the row says the list shows every mode', () => {
    const rows = [row('a', { mode: 'code' }), row('b', { mode: 'chat' }), row('c', { mode: 'code' })];
    const chips = (modes: string[]) =>
      [
        ...renderToStaticMarkup(
          createElement(SessionFilters, {
            rows,
            query: '',
            filter: { modes, project: '' },
            onQuery() {},
            onFilter() {},
          }),
        ).matchAll(/<button[^>]*aria-pressed="(true|false)"[^>]*aria-label="([^"]+)"/g),
      ].map((m) => [m[2], m[1]]);
    expect(chips([])).toEqual([
      ['All 3', 'true'],
      ['Chat 1', 'false'],
      ['Code 2', 'false'],
    ]);
    expect(chips(['code'])).toEqual([
      ['All 3', 'false'],
      ['Chat 1', 'false'],
      ['Code 2', 'true'],
    ]);
    // One mode in the whole list: nothing to choose between, so no chips at all.
    const one = renderToStaticMarkup(
      createElement(SessionFilters, { rows: [row('a')], query: '', filter: NO_FILTER, onQuery() {}, onFilter() {} }),
    );
    expect(one).not.toContain('aria-pressed');
  });

  it('count the same conversations as the title, so All says its total: the loaded ones and older ones a search found', () => {
    const loaded = [row('a', { mode: 'chat' }), row('b', { mode: 'code' })];
    expect(conversationPool(loaded, undefined)).toBe(loaded);
    expect(conversationPool(loaded, [row('b', { mode: 'code' })])).toBe(loaded);
    // The engine's search reaches past the loaded list: its older hits join the count, once each.
    const pool = conversationPool(loaded, [row('b', { mode: 'code' }), row('old', { mode: 'chat' }), row('old')]);
    expect(pool.map((s) => s.id)).toEqual(['a', 'b', 'old']);
    expect(totalConversations(loaded, [row('b'), row('old')])).toBe(pool.length);
    const out = renderToStaticMarkup(
      createElement(SessionFilters, { rows: pool, query: 'x', filter: NO_FILTER, onQuery() {}, onFilter() {} }),
    );
    expect(out).toContain(`aria-label="All ${pool.length}"`);
    expect(countLine({ shown: 2, total: pool.length })).toBe('2 of 3');
    expect(out).toContain('aria-label="Chat 2"');
  });
});

describe('the / key', () => {
  /** An element as focusesSearch sees it: the selectors it would answer `closest` for. */
  const element = (matches: string[] = [], editable = false) => ({
    isContentEditable: editable,
    closest: (selectors: string) => (matches.some((m) => selectors.split(/,\s*/).includes(m)) ? {} : null),
  });
  const press = (over: Partial<Parameters<typeof focusesSearch>[0]> = {}) =>
    focusesSearch({
      key: '/',
      ctrlKey: false,
      metaKey: false,
      altKey: false,
      defaultPrevented: false,
      target: element(),
      ...over,
    });

  it('focuses the search from anywhere on the page', () => {
    expect(press()).toBe(true);
    expect(press({ target: null })).toBe(true);
    // A row's checkbox or button has the focus: nothing is being typed.
    expect(press({ target: element(['button']) })).toBe(true);
  });

  it('is typed as itself in a field, a text area, an editable element, a dialog or a menu', () => {
    expect(press({ target: element(['input:not([type="checkbox"]):not([type="radio"])']) })).toBe(false);
    expect(press({ target: element(['textarea']) })).toBe(false);
    expect(press({ target: element(['select']) })).toBe(false);
    expect(press({ target: element([], true) })).toBe(false);
    expect(press({ target: element(['dialog']) })).toBe(false);
    expect(press({ target: element(['[role="menu"]']) })).toBe(false);
  });

  it('leaves another key, a shortcut with a modifier, and a key something else took', () => {
    expect(press({ key: '?' })).toBe(false);
    expect(press({ metaKey: true })).toBe(false);
    expect(press({ ctrlKey: true })).toBe(false);
    expect(press({ altKey: true })).toBe(false);
    expect(press({ defaultPrevented: true })).toBe(false);
  });
});

describe('a row', () => {
  const item = (over: Partial<ShownSession> = {}, folders: string[] = []) =>
    renderToStaticMarkup(
      createElement(
        'ul',
        null,
        createElement(SessionItem, {
          session: row('s1', { title: 'Fix the parser', mode: 'code', cwd: '/srv/site', ...over }),
          defaultFolders: folders,
          selected: false,
          actions: {} as never,
          onSelect() {},
          onDelete() {},
          onInspect() {},
        }),
      ),
    );
  const meta = (markup: string) => /<span class="session-meta">(.*?)<\/span><\/div>/s.exec(markup)?.[1] ?? '';

  it('starts its meta line with its mode as a tag, in the mode’s own colour', () => {
    expect(meta(item())).toMatch(/^<span class="session-mode pix-s" data-mode="code">Code<\/span>/);
    expect(meta(item({ mode: 'ask' }))).toMatch(/^<span class="session-mode pix-s" data-mode="ask">Ask<\/span>/);
    expect(meta(item())).not.toMatch(/\bin site\b/);
  });

  it('names its folder only when that says which project: never the folder a conversation starts in by default', () => {
    expect(meta(item({}, ['/srv/projects']))).toContain('<span>site, ');
    expect(meta(item({ cwd: '/srv/projects' }, ['/srv/projects']))).toMatch(/<span>\d/);
  });

  it('says where and when after the tag, and why a search found it', () => {
    const at9 = row('s', { cwd: '/srv/site', updated: at(12, 12, 9, 5) });
    const time = timeOfDay(at9.updated);
    expect(rowMeta(at9, [])).toBe(`site, ${time}`);
    expect(rowMeta(at9, ['/srv/projects'])).toBe(`site, ${time}`);
    expect(rowMeta({ ...at9, cwd: '/srv/projects' }, ['/srv/projects'])).toBe(time);
    // A folder written with a slash at its end is the same folder.
    expect(rowMeta({ ...at9, cwd: '/srv/projects/' }, ['/srv/projects'])).toBe(time);
    expect(rowMeta({ ...at9, cwd: '/srv/projects' }, ['/srv/projects/'])).toBe(time);
    expect(rowMeta({ ...at9, inMessages: true }, [])).toBe(`site, ${time}. Found in its messages.`);
  });

  it('learns the default folders from the engine: the ones a conversation opens in when no project is chosen', async () => {
    const sent: unknown[] = [];
    const request = async (method: string, params: unknown) => {
      sent.push([method, params]);
      return { sessions: [], roots: ['/data/projects'] };
    };
    expect(await findDefaultFolders(request as never)).toEqual(['/data/projects']);
    expect(sent).toEqual([['session.live', {}]]);
  });

  describe('its ⋯ menu', () => {
    const session = row('s1', { title: 'Fix the parser' });
    const menu = (deleting = false, onDelete = (_: ShownSession) => {}) =>
      rowMenu(session, { deleting, onRename() {}, onInspect() {}, onDelete, onPin() {} });
    const shape = (items: ReturnType<typeof menu>) =>
      items.map((i) => ('type' in i ? i.type : `${i.id}:${typeof i.label === 'string' ? i.label : ''}`));

    it('ends with Delete, after a rule and in the error colour', () => {
      expect(shape(menu())).toEqual([
        'rename:Rename',
        'pin:Pin to top',
        'continue:Continue conversation',
        'inspect:Preview',
        'divider',
        'delete:Delete',
      ]);
      const last = menu().at(-1);
      expect(last && 'variant' in last && last.variant).toBe('destructive');
    });

    it('pins a conversation to the top, and unpins a pinned one', () => {
      const asked: [string, boolean][] = [];
      const onPin = (s: ShownSession, pinned: boolean) => asked.push([s.id, pinned]);
      const pin = (s: ShownSession) => {
        const item = rowMenu(s, { deleting: false, onRename() {}, onInspect() {}, onDelete() {}, onPin }).find(
          (i) => !('type' in i) && i.id === 'pin',
        );
        if (!item || 'type' in item) throw new Error('no Pin row');
        item.onClick?.({} as never);
        return item.label;
      };
      expect(pin(session)).toBe('Pin to top');
      expect(pin({ ...session, pinnedAt: 7 })).toBe('Unpin');
      expect(asked).toEqual([
        ['s1', true],
        ['s1', false],
      ]);
    });

    it('asks the page to delete the conversation, which asks first, and waits while a delete runs', () => {
      const asked: ShownSession[] = [];
      const items = menu(false, (s) => asked.push(s));
      const del = items.at(-1);
      if (!del || 'type' in del) throw new Error('Delete is not the last row');
      del.onClick?.({} as never);
      expect(asked).toEqual([session]);
      expect(del.isDisabled).toBeFalsy();
      const waiting = menu(true).at(-1);
      expect(waiting && !('type' in waiting) && waiting.isDisabled).toBe(true);
    });
  });

  it('marks its ⋯ button, which shows while the row is pointed at or has the keyboard', () => {
    expect(item()).toMatch(/<button[^>]*class="[^"]*\bsession-more\b[^"]*"[^>]*aria-label="More for Fix the parser"/);
  });

  it('opens Preview from its menu, a dialog named Preview under the conversation’s title', () => {
    const out = renderToStaticMarkup(
      createElement(SessionInspect, { request: never as never, session: row('s1', { title: 'Lisbon' }), onClose() {} }),
    );
    expect(out).toContain('Lisbon');
    expect(out).toContain('Preview');
    expect(out).not.toContain('Quick inspect');
  });

  it('has no trash can of its own: Delete is in its menu', () => {
    expect(item()).not.toMatch(/aria-label="Delete Fix the parser"/);
  });

  it('names a mode by the Mode picker’s word for it, and one the page does not know by its own', () => {
    expect(modeLabel('chat')).toBe('Chat');
    expect(modeLabel('work')).toBe('Work');
    expect(modeLabel('plan')).toBe('Plan');
  });
});

describe("the page's styles", () => {
  const css = readFileSync(join(__dirname, '..', 'web', 'src', 'app.css'), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
  const rule = (selector: string) =>
    css.match(new RegExp(`(?:^|\\n)${selector.replace(/[.:[\]]/g, '\\$&')}\\s*\\{([^}]*)\\}`))?.[1] ?? '';

  it("sets a title's count in the interface face at the reading size, muted", () => {
    const count = rule('.page-count');
    expect(count).toMatch(/font-family:\s*var\(--font-family-body\)/);
    expect(count).toMatch(/font-size:\s*var\(--quail-reading-size\)/);
    expect(count).toMatch(/(?<![-\w])color:\s*var\(--color-text-secondary\)/);
  });

  it("draws the search's key small and quiet at the box's end, takes no press on it, and hides it under a finger", () => {
    const key = rule('.session-search-key');
    expect(rule('.session-search')).toMatch(/position:\s*relative/);
    expect(key).toMatch(/position:\s*absolute/);
    expect(key).toMatch(/inset-inline-end:/);
    expect(key).toMatch(/pointer-events:\s*none/);
    expect(key).toMatch(/(?<![-\w])color:\s*var\(--color-text-secondary\)/);
    expect(key).toMatch(/font-family:\s*var\(--font-family-code\)/);
    const coarse = css.match(/@media \(pointer: coarse\) \{\s*\.session-search-key\s*\{([^}]*)\}/)?.[1] ?? '';
    expect(coarse).toMatch(/display:\s*none/);
  });

  it('keeps Select all and Delete selected in view over a long list, with nothing showing through above them', () => {
    expect(rule('.session-select')).toMatch(/position:\s*sticky/);
    expect(rule('.session-select')).toMatch(/background-color:\s*var\(--color-background-surface\)/);
    // The scroller's own padding sits above a stuck row; the row paints that strip as well.
    expect(rule('.session-select::before')).toMatch(/inset-block-end:\s*100%/);
    expect(rule('.session-select::before')).toMatch(/background-color:\s*inherit/);
  });

  it("sets a row's title in ink, so the list is not a column of links, and the accent under the pointer or the keyboard", () => {
    expect(rule('.session-row a.row-title')).toMatch(/(?<![-\w])color:\s*var\(--color-text-primary\)/);
    expect(css).toMatch(/\.session-row a\.row-title:hover,\s*\.session-row a\.row-title:focus-visible\s*\{/);
    expect(rule('.session-row a.row-title:focus-visible')).toMatch(/(?<![-\w])color:\s*var\(--color-text-accent\)/);
  });

  it("opens a conversation from anywhere on its row, through the title, the row's one link", () => {
    // The title's link reaches over the whole row, so a press anywhere on it is the link's own.
    const reach = rule('.session-row a.row-title::after');
    expect(reach).toMatch(/content:\s*""/);
    expect(reach).toMatch(/position:\s*absolute/);
    expect(reach).toMatch(/inset:\s*0/);
    expect(rule('.session-row')).toMatch(/position:\s*relative/);
    // The checkbox and the buttons stand over it, and keep their own presses.
    for (const part of ['.session-lead', '.session-actions']) {
      expect(rule(part), part).toMatch(/position:\s*relative/);
      expect(rule(part), part).toMatch(/z-index:\s*1/);
    }
    // The row keeps them to itself, so they still pass under the sticky selection row.
    expect(rule('.session-row')).toMatch(/isolation:\s*isolate/);
  });

  it('gives the checkbox the whole left column, so a shift-click that misses it opens nothing', () => {
    // In quail web a shift-click on the link opens a new window: a near miss of the checkbox must not reach it.
    const lead = rule('.session-lead');
    expect(lead).toMatch(/align-self:\s*stretch/);
    // Out to the row's edges, top, bottom and start, over the row's own padding.
    expect(rule('.session-row')).toMatch(/padding:\s*var\(--spacing-3\) var\(--spacing-2\)/);
    expect(lead).toMatch(/margin-block:\s*calc\(var\(--spacing-3\) \* -1\)/);
    expect(lead).toMatch(/padding-block:\s*var\(--spacing-3\)/);
    expect(lead).toMatch(/margin-inline-start:\s*calc\(var\(--spacing-2\) \* -1\)/);
    expect(lead).toMatch(/padding-inline-start:\s*var\(--spacing-2\)/);
    // The checkbox stays on the title's line.
    expect(lead).toMatch(/align-items:\s*flex-start/);
    expect(rule('.session-row:hover')).toMatch(/background-color:\s*var\(--color-overlay-hover\)/);
  });

  it("shows a row's ⋯ only while the row is pointed at, has the keyboard, or has its menu open; always on a touch screen", () => {
    const hover = css.match(/@media \(hover: hover\) \{([^{}]*)\{([^}]*)\}\s*\}/g) ?? [];
    const hiding = hover.find((block) => block.includes('.session-more'));
    expect(hiding).toBeDefined();
    expect(hiding).toContain(
      '.session-row:not(:hover, :has(:focus-visible)) .session-more:not([aria-expanded="true"])',
    );
    expect(hiding).toMatch(/opacity:\s*0/);
    // It fades, and holds still under Reduce Motion.
    expect(rule('.session-more')).toMatch(/transition:\s*opacity var\(--duration-fast\)/);
    const still = css.match(/@media \(prefers-reduced-motion: reduce\) \{\s*\.session-more\s*\{([^}]*)\}/)?.[1] ?? '';
    expect(still).toMatch(/transition:\s*none/);
  });

  it('marks a search’s words in ink at the medium weight on the accent’s tint, readable in both themes', () => {
    const mark = rule('.session-row mark');
    expect(mark).toMatch(/background-color:\s*var\(--color-accent-muted\)/);
    expect(mark).toMatch(/(?<![-\w])color:\s*var\(--color-text-primary\)/);
    expect(mark).toMatch(/font-weight:\s*var\(--font-weight-medium\)/);
    expect(mark).toMatch(/border-radius:\s*var\(--radius-inner\)/);
    const astryx = readFileSync(join(__dirname, '..', 'web', 'src', 'astryx.css'), 'utf8');
    const pair = (name: string, digits: number) =>
      astryx
        .match(new RegExp(`--${name}:\\s*light-dark\\((#[0-9a-f]{${digits}}),\\s*(#[0-9a-f]{${digits}})\\)`))
        ?.slice(1) ?? [];
    const rgb = (hex: string) => [1, 3, 5].map((i) => Number.parseInt(hex.slice(i, i + 2), 16));
    const luminance = (c: number[]) =>
      c
        .map((v) => v / 255)
        .map((v) => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4))
        .reduce((sum, v, i) => sum + v * [0.2126, 0.7152, 0.0722][i], 0);
    const [ink, tint, surface] = [
      pair('color-text-primary', 6),
      pair('color-accent-muted', 8),
      pair('color-background-surface', 6),
    ];
    expect(tint).toHaveLength(2);
    for (const theme of [0, 1]) {
      const alpha = Number.parseInt(tint[theme].slice(7, 9), 16) / 255;
      const under = rgb(tint[theme]).map((c, i) => c * alpha + rgb(surface[theme])[i] * (1 - alpha));
      const [hi, lo] = [luminance(rgb(ink[theme])), luminance(under)].sort((a, b) => b - a);
      expect((hi + 0.05) / (lo + 0.05), theme ? 'dark' : 'light').toBeGreaterThanOrEqual(4.5);
    }
    expect(rule('.session-snippet')).toMatch(/-webkit-line-clamp:\s*2/);
    expect(rule('.session-snippet')).toMatch(/(?<![-\w])color:\s*var\(--color-text-secondary\)/);
  });

  it('sets Preview beside the list in the steps PREVIEW_PANEL_FITS counts on, in view as the list scrolls', () => {
    expect(rule('.session-browse')).toMatch(/display:\s*flex/);
    expect(rule('.session-browse')).toMatch(/gap:\s*var\(--spacing-8\)/);
    expect(rule('.session-browse > .page-frame.page-frame-form')).toMatch(/min-width:\s*0/);
    const peek = rule('.session-peek');
    expect(peek).toMatch(/position:\s*sticky/);
    expect(peek).toMatch(/inline-size:\s*calc\(var\(--spacing-8\) \* 12\)/);
    expect(peek).toMatch(/overflow-y:\s*auto/);
    // A card holds words: round corners.
    expect(peek).toMatch(/border-radius:\s*var\(--radius-container\)/);
    expect(PREVIEW_PANEL_FITS).toBe(32 * 15 + 32 + 32 * 12 + 16);
    expect(rule('.session-row[data-previewing]')).toMatch(
      /box-shadow:\s*inset var\(--focus-outline-width\) 0 0 var\(--color-accent\)/,
    );
  });

  it('sets a rename’s keys in muted type beside its field, which takes the room', () => {
    expect(rule('.session-rename')).toMatch(/display:\s*flex/);
    expect(rule('.session-rename')).toMatch(/flex-wrap:\s*wrap/);
    expect(rule('.session-rename > :first-child')).toMatch(/flex:\s*1 1/);
    expect(rule('.session-rename-keys')).toMatch(/(?<![-\w])color:\s*var\(--color-text-secondary\)/);
    expect(rule('.session-rename-keys')).toMatch(/font-size:\s*var\(--text-supporting-size\)/);
    // The words for a touch screen show only under a coarse pointer, and hide the ones for a keyboard there.
    expect(rule('.session-rename-touch')).toMatch(/display:\s*none/);
    const coarse = [...css.matchAll(/@media \(pointer: coarse\) \{([\s\S]*?)\n\}/g)].map((m) => m[1]);
    const touch = coarse.find((block) => block.includes('.session-rename-touch'));
    expect(touch).toMatch(/\.session-rename-typed \{\s*display: none;/);
    expect(touch).toMatch(/\.session-rename-touch \{\s*display: inline;/);
  });

  it('marks a ticked row and cuts a long description at two lines', () => {
    expect(rule('.session-row[data-selected]')).toMatch(/background-color:/);
    expect(rule('.session-description')).toMatch(/-webkit-line-clamp:\s*2/);
  });

  it('lets the count give way before the button is pushed to a second line', () => {
    expect(rule('.session-count')).toMatch(/flex:\s*1/);
    expect(rule('.session-count')).toMatch(/min-width:\s*0/);
    expect(rule('.session-count')).not.toMatch(/nowrap/);
  });

  it("sets a chip's count muted, and in the chip's own words once it is pressed and filled", () => {
    expect(rule('.filter-count')).toMatch(/(?<![-\w])color:\s*var\(--color-text-secondary\)/);
    expect(rule('.astryx-toggle-button[aria-pressed="true"] .filter-count')).toMatch(/(?<![-\w])color:\s*inherit/);
  });

  it('fills a mode chip, off in the code colour and on in the accent, with no outline its corners would cut', () => {
    // A toggle chip is a ToggleButton cut at the large pixel corner, the mode chips' and the model picker's alike.
    const off = rule('.astryx-toggle-button.pix-l[aria-pressed="false"]');
    expect(off).toMatch(/background-color:\s*var\(--color-background-muted\)/);
    const on = rule('.astryx-toggle-button.pix-l[aria-pressed="true"]');
    expect(on).toMatch(/background-color:\s*var\(--color-accent\)/);
    expect(on).toMatch(/(?<![-\w])color:\s*var\(--color-on-accent\)/);
    expect(css).not.toContain('.session-chip');
  });

  it('gives the text of a row most of a phone: a row has one button, and no number', () => {
    expect(rule('.session-days[data-narrow] .session-row')).toMatch(/gap:\s*var\(--spacing-2\)/);
    expect(css).not.toContain('.session-number');
    expect(css).not.toContain('.session-days[data-narrow] .session-actions');
  });

  describe('the mode tags', () => {
    const astryx = readFileSync(join(__dirname, '..', 'web', 'src', 'astryx.css'), 'utf8');
    /** A colour token's [light, dark] values, from the theme block of astryx.css. */
    const token = (name: string) => {
      const value = astryx
        .match(new RegExp(`--${name}:\\s*light-dark\\((#[0-9a-f]{6}),\\s*(#[0-9a-f]{6})\\)`))
        ?.slice(1);
      if (!value) throw new Error(`--${name} is not a light-dark() pair in astryx.css`);
      return value;
    };
    const channels = (hex: string) => [1, 3, 5].map((i) => Number.parseInt(hex.slice(i, i + 2), 16));
    const luminance = (hex: string) => {
      const [r, g, b] = channels(hex).map((c) => {
        const v = c / 255;
        return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
      });
      return 0.2126 * r + 0.7152 * g + 0.0722 * b;
    };
    const contrast = (a: string, b: string) => {
      const [x, y] = [luminance(a), luminance(b)].sort((p, q) => q - p);
      return (x + 0.05) / (y + 0.05);
    };
    /** `a` at `p` (0 to 1) over `b`, as color-mix(in srgb, …) mixes it. */
    const mix = (a: string, b: string, p: number) =>
      `#${channels(a)
        .map((c, i) => Math.round(c * p + channels(b)[i] * (1 - p)))
        .map((c) => c.toString(16).padStart(2, '0'))
        .join('')}`;
    const MODES_SHOWN = ['chat', 'code', 'work', 'ask'];

    it('give each mode its own colour token, light and dark, that its tag reads', () => {
      const values = MODES_SHOWN.map((mode) => token(`quail-mode-${mode}`).join());
      expect(new Set(values).size).toBe(4);
      for (const mode of MODES_SHOWN) {
        expect(rule(`.session-mode[data-mode="${mode}"]`), mode).toMatch(
          new RegExp(`--quail-mode:\\s*var\\(--quail-mode-${mode}\\)`),
        );
      }
      expect(rule('.session-mode')).toMatch(/(?<![-\w])color:\s*var\(--quail-mode\)/);
    });

    it('read apart at a glance: no two closer than 8 in OKLab (ΔE × 100), in either theme', () => {
      // OKLab from sRGB, as CSS Color 4 defines it: a distance in it follows how far apart two colours look.
      const oklab = (hex: string) => {
        const [r, g, b] = channels(hex).map((c) => {
          const v = c / 255;
          return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
        });
        const l = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b);
        const m = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b);
        const s = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b);
        return [
          0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s,
          1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s,
          0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s,
        ];
      };
      const apart = (a: string, b: string) => {
        const [x, y] = [oklab(a), oklab(b)];
        return Math.hypot(x[0] - y[0], x[1] - y[1], x[2] - y[2]) * 100;
      };
      for (const [i, one] of MODES_SHOWN.entries()) {
        for (const other of MODES_SHOWN.slice(i + 1)) {
          for (const theme of [0, 1]) {
            const distance = apart(token(`quail-mode-${one}`)[theme], token(`quail-mode-${other}`)[theme]);
            expect(distance, `${one} and ${other} in the ${theme ? 'dark' : 'light'} theme`).toBeGreaterThanOrEqual(8);
          }
        }
      }
    });

    it('read at 4.5:1 or more on their own tint, in both themes', () => {
      // The tint is a token beside the colours, so a change to it is measured here too.
      expect(rule('.session-mode')).toMatch(
        /background-color:\s*color-mix\(in srgb, var\(--quail-mode\) var\(--quail-mode-tint\), var\(--color-background-surface\)\)/,
      );
      const tint = astryx.match(/--quail-mode-tint:\s*(\d+)%;/);
      expect(tint).not.toBeNull();
      const share = Number(tint?.[1]) / 100;
      const surface = token('color-background-surface');
      for (const mode of MODES_SHOWN) {
        token(`quail-mode-${mode}`).forEach((colour, theme) => {
          const ratio = contrast(colour, mix(colour, surface[theme], share));
          expect(ratio, `${mode} in the ${theme ? 'dark' : 'light'} theme`).toBeGreaterThanOrEqual(4.5);
        });
      }
    });
  });

  it("starts Preview's contents on the line of its heading", () => {
    expect(rule('.session-glance')).toMatch(/padding-inline:\s*var\(--spacing-4\)/);
  });
});
