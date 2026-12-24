import { describe, expect, it } from 'vitest';
import { compactTokens, fitGroups, headerParts } from '../src/ui/barlayout';
import { chromeLayout } from '../src/ui/viewport';

describe('chromeLayout', () => {
  it('gives the transcript what the header, input and two-row status bar leave', () => {
    // 40 rows: header 1, input 3, status bar 1 blank + 2 rows.
    expect(chromeLayout(40, 120, { inputRows: 3 })).toEqual({ header: true, statusRows: 2, transcript: 33 });
  });
  it('follows a resize', () => {
    expect(chromeLayout(24, 100, { inputRows: 3 }).transcript).toBe(17);
    expect(chromeLayout(30, 100, { inputRows: 5 }).transcript).toBe(21);
  });
  it('drops the header on a short terminal', () => {
    expect(chromeLayout(11, 100, { inputRows: 3 })).toEqual({ header: false, statusRows: 2, transcript: 5 });
    expect(chromeLayout(12, 100, { inputRows: 3 }).header).toBe(true);
  });
  it('drops the second status row on a narrow or very short terminal', () => {
    expect(chromeLayout(30, 59, { inputRows: 3 }).statusRows).toBe(1);
    expect(chromeLayout(30, 60, { inputRows: 3 }).statusRows).toBe(2);
    expect(chromeLayout(9, 100, { inputRows: 3 }).statusRows).toBe(1);
  });
  it('drops it too while a box has the window to itself', () => {
    expect(chromeLayout(12, 80, { inputRows: 0 })).toEqual({ header: true, statusRows: 1, transcript: 9 });
  });
  it('never goes below zero', () => {
    expect(chromeLayout(3, 30, { inputRows: 3 }).transcript).toBe(0);
  });
  it('has no header inline', () => {
    expect(chromeLayout(40, 120, { inputRows: 3, fullscreen: false }).header).toBe(false);
  });
});

describe('fitGroups', () => {
  it('keeps every group that fits, with the gaps counted', () => {
    expect(fitGroups([10, 10, 10], [1, 2, 3], 38, 4)).toEqual([true, true, true]);
  });
  it('drops the lowest-priority groups first until the rest fit', () => {
    // 10+10+10 + 2 gaps of 4 = 38; at 37 one must go: the priority-1 group.
    expect(fitGroups([10, 10, 10], [3, 1, 2], 37, 4)).toEqual([true, false, true]);
    expect(fitGroups([10, 10, 10], [3, 1, 2], 20, 4)).toEqual([true, false, false]);
  });
  it('drops the later of two equal priorities first', () => {
    expect(fitGroups([10, 10], [1, 1], 15, 4)).toEqual([true, false]);
  });
  it('ignores empty groups', () => {
    expect(fitGroups([10, 0, 10], [1, 1, 1], 24, 4)).toEqual([true, false, true]);
  });
  it('can drop everything', () => {
    expect(fitGroups([10], [1], 5, 4)).toEqual([false]);
  });
});

describe('headerParts', () => {
  const base = { title: 'sign-in page with vite', folder: '~/repos/sign_in', branch: '⎇ main ±3' };
  it('shows everything when it fits', () => {
    expect(headerParts({ ...base, width: 80 })).toEqual(base);
  });
  it('truncates the title first', () => {
    const p = headerParts({ ...base, width: 46 });
    expect(p.folder).toBe(base.folder);
    expect(p.branch).toBe(base.branch);
    expect(p.title).toMatch(/…$/);
    expect(p.title.length).toBeLessThan(base.title.length);
  });
  it('then the folder, from the start', () => {
    const p = headerParts({ ...base, width: 30 });
    expect(p.title).toBe('');
    expect(p.folder.startsWith('…')).toBe(true);
    expect(p.folder.endsWith('sign_in')).toBe(true);
    expect(p.branch).toBe(base.branch);
  });
  it('fits in the width it is given', () => {
    for (const width of [20, 30, 46, 60, 80]) {
      const p = headerParts({ ...base, width });
      const used = 5 + [p.title, p.folder, p.branch].filter(Boolean).reduce((a, s) => a + s.length + 3, 0);
      expect(used).toBeLessThanOrEqual(width);
    }
  });
});

describe('compactTokens', () => {
  it('shortens thousands and millions', () => {
    expect(compactTokens(950)).toBe('950');
    expect(compactTokens(12_400)).toBe('12.4k');
    expect(compactTokens(1_250_000)).toBe('1.3M');
    expect(compactTokens(120_000)).toBe('120k');
  });
});
