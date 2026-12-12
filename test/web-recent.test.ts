import { describe, expect, it, vi } from 'vitest';
import type { Connection } from '../web/src/connection';
import { loadRecent, RECENT_LIMIT, recentItems } from '../web/src/recent';

const rows = (n: number) => Array.from({ length: n }, (_, i) => ({ id: `s${i}`, title: `T${i}` as string | null }));

describe('recentItems', () => {
  it('keeps the saved order and names an untitled one', () => {
    const saved = [
      { id: 'a', title: 'Alpha' },
      { id: 'b', title: null },
      { id: 'c', title: '' },
    ];
    expect(recentItems(saved)).toEqual([
      { id: 'a', title: 'Alpha' },
      { id: 'b', title: 'Untitled conversation' },
      { id: 'c', title: 'Untitled conversation' },
    ]);
  });

  it('puts an unsaved open conversation first', () => {
    expect(recentItems(rows(2), { id: 'new', title: null })).toEqual([
      { id: 'new', title: 'Untitled conversation' },
      { id: 's0', title: 'T0' },
      { id: 's1', title: 'T1' },
    ]);
  });

  it('lets the live title win over the saved one', () => {
    expect(recentItems(rows(2), { id: 's1', title: 'Live' }).map((r) => r.title)).toEqual(['T0', 'Live']);
    expect(recentItems(rows(2), { id: 's1' }).map((r) => r.title)).toEqual(['T0', 'T1']);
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

describe('loadRecent', () => {
  it('asks sessions.list for the limit and returns each id and title', async () => {
    const request = vi.fn(async () => ({
      sessions: [
        { id: 'a', title: 'A', cwd: '/x' },
        { id: 'b', title: null },
      ],
    }));
    expect(await loadRecent(request as unknown as Connection['request'])).toEqual([
      { id: 'a', title: 'A' },
      { id: 'b', title: null },
    ]);
    expect(request).toHaveBeenCalledWith('sessions.list', { limit: RECENT_LIMIT });
  });
});
