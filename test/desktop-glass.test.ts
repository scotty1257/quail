import { describe, expect, it, vi } from 'vitest';
import { glassTints } from '../electron/appearance';
import { type GlassAddon, glassPanel, loadGlass, SIDEBAR_GLASS } from '../electron/glass';

describe('glassPanel', () => {
  it('covers the column the page reported, inset and rounded, tinted for light and dark', () => {
    expect(glassPanel(240, 1100)).toEqual({
      width: 240,
      inset: SIDEBAR_GLASS.inset,
      radius: SIDEBAR_GLASS.radius,
      ...glassTints(),
    });
    const nord = glassTints({ light: 'fjord', dark: 'nord' });
    expect(glassPanel(240, 1100, 1, nord)).toMatchObject(nord);
  });

  it("scales the width, inset and radius by the page's zoom, so the panel meets the margin the page draws", () => {
    // At 90% a 240px column is 216 points wide.
    const panel = glassPanel(240, 1100, 0.9);
    expect(panel?.width).toBe(216);
    expect(panel?.inset).toBeCloseTo(SIDEBAR_GLASS.inset * 0.9);
    expect(panel?.radius).toBeCloseTo(SIDEBAR_GLASS.radius * 0.9);
  });

  it('takes the glass away for anything but a column inside the window: null, junk, too narrow or too wide', () => {
    for (const width of [null, undefined, '240', Number.NaN, Number.POSITIVE_INFINITY, -5, 0, SIDEBAR_GLASS.inset * 2])
      expect(glassPanel(width, 1100), String(width)).toBeNull();
    expect(glassPanel(1200, 1100)).toBeNull();
    expect(glassPanel(1000, 1100, 1.25)).toBeNull();
  });

  it('refuses a zoom that is not a positive number', () => {
    for (const zoom of [0, -1, Number.NaN]) expect(glassPanel(240, 1100, zoom), String(zoom)).toBeNull();
  });

  it('tints in sRGB components between 0 and 1', () => {
    for (const tint of Object.values(glassTints({ light: 'github-light', dark: 'nord' }))) {
      expect(tint).toHaveLength(4);
      for (const c of tint) expect(c >= 0 && c <= 1, String(c)).toBe(true);
    }
  });
});

describe('loadGlass', () => {
  const addon = (supported: boolean): GlassAddon => ({ supported: () => supported, setGlass: vi.fn(() => true) });

  it('loads the add-on on a Mac with Liquid Glass', () => {
    const glass = addon(true);
    expect(loadGlass('/dist/desktop-glass.node', () => glass)).toBe(glass);
  });

  it('leaves the sidebar its CSS glass when the add-on is missing, broken or the Mac is older than macOS 26', () => {
    const missing = () => {
      throw new Error('Cannot find module');
    };
    expect(loadGlass('/x', missing)).toBeUndefined();
    expect(loadGlass('/x', () => addon(false))).toBeUndefined();
    expect(loadGlass('/x', () => ({}))).toBeUndefined();
    expect(loadGlass('/x', () => undefined)).toBeUndefined();
    const throwing = {
      supported: () => {
        throw new Error('no');
      },
      setGlass: () => true,
    };
    expect(loadGlass('/x', () => throwing)).toBeUndefined();
  });
});
