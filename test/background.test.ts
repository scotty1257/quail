import { describe, expect, it } from 'vitest';
import { fromColorFgBg, fromOsc11 } from '../src/ui/background';
import { applyLightPalette, riskColor, theme } from '../src/ui/theme';

describe('background detection', () => {
  it('reads COLORFGBG', () => {
    expect(fromColorFgBg('15;0')).toBe('dark');
    expect(fromColorFgBg('0;15')).toBe('light');
    expect(fromColorFgBg('0;default;15')).toBe('light');
    expect(fromColorFgBg(undefined)).toBeUndefined();
    expect(fromColorFgBg('garbage')).toBeUndefined();
  });
  it('reads OSC 11 replies', () => {
    expect(fromOsc11('\x1b]11;rgb:ffff/ffff/ffff\x07')).toBe('light');
    expect(fromOsc11('\x1b]11;rgb:1e1e/1e1e/2e2e\x1b\\')).toBe('dark');
    expect(fromOsc11('\x1b]11;rgb:fd/f6/e3\x07')).toBe('light'); // two-digit components (solarized light)
    expect(fromOsc11('nothing')).toBeUndefined();
  });
  it('switches the palette in place', () => {
    applyLightPalette();
    expect(theme.text).toBe('#2a2438');
    expect(riskColor.exec).toBe('#a21caf');
  });
});
