import { describe, expect, it } from 'vitest';
import {
  asThemeChoice,
  glassTints,
  pairStep,
  storedPair,
  storedTheme,
  themeStep,
  windowBackground,
} from '../electron/appearance';
import { DEFAULT_PAIR, pagePalette } from '../src/art/pagethemes';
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
    const pair = { light: 'solarized-light', dark: 'nord' } as const;
    expect([windowBackground(true, pair), windowBackground(false, pair)]).toEqual(['#2e3440', '#fdf6e3']);
  });
});

describe('the light and dark themes', () => {
  it('come from theme.json, each Fjord where it is missing, unknown or in an older file', () => {
    expect(storedPair({ theme: 'dark', light: 'one-light', dark: 'nord' })).toEqual({
      light: 'one-light',
      dark: 'nord',
    });
    expect(storedPair({ theme: 'dark' })).toEqual(DEFAULT_PAIR);
    expect(storedPair({ light: 'nord', dark: 3 })).toEqual(DEFAULT_PAIR);
    for (const value of [undefined, null, 'nord', []]) expect(storedPair(value)).toEqual(DEFAULT_PAIR);
  });

  it('change when a page reports another known name, and for nothing else it could send', () => {
    const now = { light: 'one-light', dark: 'nord' } as const;
    expect(pairStep(now, { light: 'one-light', dark: 'dracula' })).toEqual({ light: 'one-light', dark: 'dracula' });
    expect(pairStep(now, { light: 'fjord' })).toEqual({ light: 'fjord', dark: 'nord' });
    for (const value of [now, undefined, null, 'dracula', {}, { light: 'dracula', dark: '__proto__' }, ['dracula']])
      expect(pairStep(now, value)).toBeUndefined();
  });

  it("tint the glass as the page's own sidebar glass is", () => {
    const { tintDark } = glassTints({ light: 'fjord', dark: 'nord' });
    const hex = tintDark
      .map((c) =>
        Math.round(c * 255)
          .toString(16)
          .padStart(2, '0'),
      )
      .join('');
    expect(`#${hex}`).toBe(pagePalette('dark', 'nord').glass);
  });
});
