import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  bringBack,
  isPutAway,
  loadPutAway,
  newestMockup,
  PUT_AWAY_KEY,
  partOpened,
  putAway,
  subscribePutAway,
} from '../web/src/putaway';

/** A browser's storage, as far as the choice uses it. */
function storage(start?: string) {
  const held = new Map<string, string>(start === undefined ? [] : [[PUT_AWAY_KEY, start]]);
  return {
    held,
    getItem: (key: string) => held.get(key) ?? null,
    setItem: (key: string, value: string) => void held.set(key, value),
  };
}

afterEach(() => loadPutAway(undefined));

describe('a pane the owner put away', () => {
  it('stays away over a reload, in its own conversation, until it is brought back', () => {
    const browser = storage();
    loadPutAway(browser);
    expect(isPutAway('s1', 'viewer', 100)).toBe(false);
    putAway('s1', 'viewer', 100);
    expect(isPutAway('s1', 'viewer', 100)).toBe(true);
    expect(isPutAway('s1', 'mockups', 100)).toBe(false);
    expect(isPutAway('s2', 'viewer', 100)).toBe(false);

    loadPutAway(storage(browser.held.get(PUT_AWAY_KEY)));
    expect(isPutAway('s1', 'viewer', 100)).toBe(true);
    bringBack('s1', 'viewer');
    expect(isPutAway('s1', 'viewer', 100)).toBe(false);
  });

  it('shows again for something newer than what was put away, and not for what is left when that goes', () => {
    putAway('s1', 'mockups', 100);
    expect(isPutAway('s1', 'mockups', 101)).toBe(false);
    expect(isPutAway('s1', 'mockups', 60)).toBe(true);
  });

  it('tells the page of each change', () => {
    let told = 0;
    const stop = subscribePutAway(() => told++);
    putAway('s1', 'viewer', 1);
    bringBack('s1', 'viewer');
    stop();
    putAway('s1', 'viewer', 2);
    expect(told).toBe(2);
  });

  it('forgets the conversations put away longest ago, so the stored list stays small', () => {
    const browser = storage();
    loadPutAway(browser);
    for (let i = 0; i < 250; i++) putAway(`s${i}`, 'viewer', 1);
    // Putting one away again makes it the latest.
    putAway('s50', 'viewer', 2);
    putAway('s250', 'viewer', 1);
    const kept = Object.keys(JSON.parse(browser.held.get(PUT_AWAY_KEY) ?? '{}'));
    expect(kept).toHaveLength(200);
    expect(kept).toContain('s50');
    expect(kept).not.toContain('s51');
  });

  it('leaves what another window of the browser has put away since this one loaded', async () => {
    const browser = storage();
    loadPutAway(browser);
    vi.resetModules();
    const other = await import('../web/src/putaway');
    other.loadPutAway(browser);
    const kept = () => JSON.parse(browser.held.get(PUT_AWAY_KEY) ?? '{}');

    putAway('s1', 'viewer', 1);
    other.putAway('s2', 'viewer', 2);
    expect(kept()).toEqual({ s1: { viewer: 1 }, s2: { viewer: 2 } });
    // The same conversation in both windows: each choice is about one pane.
    other.putAway('s1', 'mockups', 3);
    expect(kept().s1).toEqual({ viewer: 1, mockups: 3 });
    bringBack('s1', 'viewer');
    expect(kept()).toEqual({ s1: { mockups: 3 }, s2: { viewer: 2 } });
  });

  it.each(['', 'nonsense', '[]', 'null', '{"s1":3}', '{"s1":{"viewer":"x"}}'])(
    'reads a stored value of %j as nothing put away',
    (stored) => {
      loadPutAway(storage(stored));
      expect(isPutAway('s1', 'viewer', 0)).toBe(false);
    },
  );

  it('lasts the visit when the browser blocks storage', () => {
    const blocked = () => {
      throw new Error('blocked');
    };
    loadPutAway({ getItem: blocked, setItem: blocked });
    putAway('s1', 'viewer', 1);
    expect(isPutAway('s1', 'viewer', 1)).toBe(true);
  });
});

describe('what a pane has to show', () => {
  it('is as new as the newest version of any mockup, or the time its part was opened', () => {
    const version = (changedAt: number) => ({ letter: 'A' as const, width: 'phone' as const, changedAt });
    const sets = [
      { name: 'one', versions: [version(5), version(9)], pick: null },
      { name: 'two', versions: [version(7)], pick: null },
    ];
    expect(newestMockup({ sets, open: null })).toBe(9);
    expect(newestMockup(undefined)).toBe(0);
    expect(partOpened({ file: { path: '/a.stl', size: 1, mtimeMs: 1, openedAt: 8 } } as never)).toBe(8);
    // Saved by an earlier quail: no time, and it can still be put away.
    expect(partOpened({ file: { path: '/a.stl', size: 1, mtimeMs: 1 } } as never)).toBe(0);
  });
});
