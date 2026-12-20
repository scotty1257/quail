import { describe, expect, it } from 'vitest';
import { asThemeChoice, storedTheme, themeStep, windowBackground } from '../electron/appearance';
import { THEME_COLOR } from '../web/src/theme';

describe('asThemeChoice', () => {
  it('takes system, light and dark, and nothing else', () => {
    expect(asThemeChoice('system')).toBe('system');
    expect(asThemeChoice('light')).toBe('light');
    expect(asThemeChoice('dark')).toBe('dark');
    for (const value of ['Dark', 'purple', '', undefined, null, 1, { theme: 'dark' }, ['dark']])
      expect(asThemeChoice(value)).toBeUndefined();
  });
});

describe('themeStep', () => {
  it('is the choice to apply and store when the page reports a new one', () => {
    expect(themeStep('system', 'dark')).toBe('dark');
    expect(themeStep('dark', 'light')).toBe('light');
    expect(themeStep('light', 'system')).toBe('system');
  });

  it('is nothing when the choice is unchanged or not a choice at all', () => {
    expect(themeStep('dark', 'dark')).toBeUndefined();
    expect(themeStep('system', 'black')).toBeUndefined();
    expect(themeStep('system', 42)).toBeUndefined();
  });
});

describe('storedTheme', () => {
  it("is theme.json's choice, and system for a missing or malformed file", () => {
    expect(storedTheme({ theme: 'light' })).toBe('light');
    expect(storedTheme({ theme: 'dark' })).toBe('dark');
    expect(storedTheme({ theme: 'system' })).toBe('system');
    expect(storedTheme(undefined)).toBe('system');
    expect(storedTheme('dark')).toBe('system');
    expect(storedTheme({ theme: 'sepia' })).toBe('system');
    expect(storedTheme(null)).toBe('system');
  });
});

describe('windowBackground', () => {
  it("is the page's own background in the scheme macOS draws, so a window doesn't flash the other colour", () => {
    expect(windowBackground(true)).toBe(THEME_COLOR.dark);
    expect(windowBackground(false)).toBe(THEME_COLOR.light);
  });
});
