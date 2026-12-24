import { describe, expect, it } from 'vitest';
import type { MockupSummary } from '../src/mockup/limits';
import {
  boxSize,
  closesCompare,
  compareLayout,
  focusBack,
  MIN_COMPARE_SCALE,
  paneScale,
  scaleLabel,
  shownVersion,
} from '../web/src/mockup/layout';

describe('the Mockups pane layout', () => {
  it('paneScale: 1280 in 480 → 0.375, 390 in 480 → 1', () => {
    expect(paneScale(1280, 480)).toBe(0.375);
    expect(paneScale(390, 480)).toBe(1);
  });

  it('paneScale never goes below zero or past one, whatever it is given', () => {
    expect(paneScale(1280, -10)).toBe(0);
    expect(paneScale(0, 480)).toBe(1);
    expect(paneScale(1280, Number.NaN)).toBe(0);
  });

  it('scaleLabel(0.375) is "38%"', () => {
    expect(scaleLabel(0.375)).toBe('38%');
    expect(scaleLabel(1)).toBe('100%');
  });

  it('boxSize: a 1280 × 800 page at 0.375 takes 480 × 300, and a page scaled away to nothing still takes a pixel', () => {
    expect(boxSize(1280, 800, 0.375)).toEqual({ width: 480, height: 300 });
    // The frame's first height, below half size: at 0 px the browser never runs the frame, so it never says its height.
    expect(boxSize(1280, 1, 0.29)).toEqual({ width: 371, height: 1 });
    expect(boxSize(1280, 1, 0)).toEqual({ width: 1, height: 1 });
  });

  it('compareLayout: three desktops in 1600 → 3 per row at 0.408', () => {
    const { perRow, scale } = compareLayout([1280, 1280, 1280], 1600);
    expect(perRow).toBe(3);
    expect(scale).toBeCloseTo(0.408, 3);
  });

  it('compareLayout: three desktops in 1200 → 2 per row at 0.4625', () => {
    expect(compareLayout([1280, 1280, 1280], 1200)).toEqual({ perRow: 2, scale: 0.4625 });
  });

  it('compareLayout: three phones in 1200 → 3 per row at scale 0.998', () => {
    const { perRow, scale } = compareLayout([390, 390, 390], 1200);
    expect(perRow).toBe(3);
    expect(scale).toBeCloseTo(0.998, 3);
  });

  it('compareLayout never goes under MIN_COMPARE_SCALE while one per row would not', () => {
    for (const available of [400, 500, 700, 900, 1100]) {
      const { perRow, scale } = compareLayout([1280, 1280, 1280], available);
      const alone = Math.min(1, available / 1280);
      if (alone >= MIN_COMPARE_SCALE) expect(scale, `${available}`).toBeGreaterThanOrEqual(MIN_COMPARE_SCALE);
      expect(perRow).toBeGreaterThanOrEqual(1);
    }
    // Too narrow for any of them at a readable scale: one per row, as large as fits.
    expect(compareLayout([1280, 1280], 320)).toEqual({ perRow: 1, scale: 0.25 });
  });

  it('compareLayout sizes a row of mixed widths by its widest versions', () => {
    const { perRow, scale } = compareLayout([390, 1280], 1000);
    expect(perRow).toBe(2);
    expect(scale).toBeCloseTo((1000 - 16) / (1280 + 390), 5);
  });
});

describe('the version the pane shows', () => {
  const v = (letter: 'A' | 'B' | 'C') => ({ letter, width: 'desktop' as const, changedAt: 1 });
  const summary: MockupSummary = {
    sets: [
      { name: 'login form', versions: [v('A'), v('B')], pick: null },
      { name: 'toggle row', versions: [v('A'), v('B'), v('C')], pick: 'C' },
    ],
    open: { set: 'login form', letter: 'B' },
  };
  const shown = (chosen: Parameters<typeof shownVersion>[1], s: MockupSummary | undefined = summary) => {
    const found = shownVersion(s, chosen);
    return found && `${found.set.name} ${found.letter}`;
  };

  it("is the owner's choice in the pane, else the open one, else the newest set's last version", () => {
    expect(shown({ set: 'toggle row', letter: 'A' })).toBe('toggle row A');
    expect(shown(undefined)).toBe('login form B');
    expect(shown(undefined, { ...summary, open: null })).toBe('toggle row C');
  });

  it('falls back when the choice has gone, and is nothing with no sets', () => {
    expect(shown({ set: 'login form', letter: 'C' })).toBe('login form B');
    expect(shown({ set: 'gone', letter: 'A' })).toBe('login form B');
    expect(shown(null, { sets: [], open: null })).toBeUndefined();
    expect(shownVersion(undefined, null)).toBeUndefined();
  });
});

describe('Compare keys and focus', () => {
  const key = (k: string, more: { defaultPrevented?: boolean; isComposing?: boolean } = {}) => ({
    key: k,
    defaultPrevented: false,
    isComposing: false,
    ...more,
  });

  it('closesCompare: Escape closes, unless something nearer claimed it or an input method is composing', () => {
    expect(closesCompare(key('Escape'))).toBe(true);
    expect(closesCompare(key('Enter'))).toBe(false);
    expect(closesCompare(key('Escape', { defaultPrevented: true }))).toBe(false);
    expect(closesCompare(key('Escape', { isComposing: true }))).toBe(false);
  });

  it('focusBack returns focus to what had it before Compare, if it is still in the page', () => {
    const calls: string[] = [];
    const button = { isConnected: true, focus: () => calls.push('focus') };
    focusBack(button);
    expect(calls).toEqual(['focus']);
    focusBack({ ...button, isConnected: false });
    focusBack(null);
    focusBack({ isConnected: true });
    expect(calls).toEqual(['focus']);
  });
});
