import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { applyTheme, getTheme, readTheme, setTheme, subscribeTheme, THEME_COLOR } from '../web/src/theme';
import { chooseTheme, SettingsPage, THEME_OPTIONS, ThemeSelector } from '../web/src/views/Settings';

const storing = (value: string | null) => ({ getItem: () => value });
const throwing = () => {
  throw new Error('blocked');
};

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('readTheme', () => {
  it('is dark unless light was stored', () => {
    expect(readTheme(storing('light'))).toBe('light');
    expect(readTheme(storing('dark'))).toBe('dark');
    expect(readTheme(storing(null))).toBe('dark');
    expect(readTheme(storing('purple'))).toBe('dark');
    expect(readTheme({ getItem: throwing })).toBe('dark');
    expect(readTheme(undefined)).toBe('dark');
  });
});

describe('applyTheme', () => {
  it('sets the data attribute and the theme-color meta', () => {
    const meta = {
      content: '',
      setAttribute(k: string, v: string) {
        if (k === 'content') this.content = v;
      },
    };
    const doc = {
      documentElement: { dataset: {} as Record<string, string> },
      querySelector: (sel: string) => (sel === 'meta[name="theme-color"]' ? meta : null),
    };
    applyTheme('light', doc as unknown as Document);
    expect(doc.documentElement.dataset.theme).toBe('light');
    expect(meta.content).toBe(THEME_COLOR.light);
    applyTheme('dark', doc as unknown as Document);
    expect(meta.content).toBe(THEME_COLOR.dark);
  });

  it('does nothing without a document', () => {
    expect(() => applyTheme('light')).not.toThrow();
  });
});

describe('setTheme', () => {
  it('stores, notifies and survives a storage that throws', () => {
    const setItem = vi.fn();
    vi.stubGlobal('localStorage', { getItem: () => null, setItem });
    const seen: string[] = [];
    const off = subscribeTheme(() => seen.push(getTheme()));
    setTheme('light');
    expect(setItem).toHaveBeenCalledWith('quail.theme', 'light');
    expect(getTheme()).toBe('light');
    vi.stubGlobal('localStorage', { getItem: throwing, setItem: throwing });
    setTheme('dark');
    expect(getTheme()).toBe('dark');
    expect(seen).toEqual(['light', 'dark']);
    off();
    setTheme('light');
    expect(seen).toHaveLength(2);
    setTheme('dark');
  });
});

describe('the settings page', () => {
  it('has the Theme selector with Dark and Light, showing the current theme', () => {
    // Static rendering reads useTheme's server value (dark), so the stored theme is checked on the selector itself.
    const shown = (theme: 'dark' | 'light') =>
      /role="combobox"[^>]*><span[^>]*>([^<]*)<\/span>/.exec(
        renderToStaticMarkup(createElement(ThemeSelector, { theme })),
      )?.[1];
    expect(shown('light')).toBe('Light');
    expect(shown('dark')).toBe('Dark');
    const html = renderToStaticMarkup(createElement(SettingsPage, { request: (() => new Promise(() => {})) as never }));
    expect(html).toMatch(/Theme/);
    expect(html).toContain('Dark');
    expect(html).not.toContain('<select');
    expect(THEME_OPTIONS).toEqual([
      { value: 'dark', label: 'Dark' },
      { value: 'light', label: 'Light' },
    ]);
  });

  it('choosing Light stores the light theme, and an unknown value changes nothing', () => {
    setTheme('dark');
    chooseTheme('light');
    expect(getTheme()).toBe('light');
    chooseTheme('purple');
    chooseTheme(null);
    expect(getTheme()).toBe('light');
    setTheme('dark');
  });
});
