import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { runInNewContext } from 'node:vm';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  applyTheme,
  DARK_QUERY,
  getTheme,
  getThemeChoice,
  type MatchMedia,
  otherTheme,
  readTheme,
  resolveTheme,
  setTheme,
  startTheme,
  subscribeTheme,
  systemTheme,
  THEME_COLOR,
  THEME_KEY,
  type ThemeChoice,
  watchSystemTheme,
} from '../web/src/theme';
import { chooseTheme, SettingsPage, THEME_OPTIONS, ThemeSelector, themeSetting } from '../web/src/views/Settings';
import { ThemeButton, toggleTheme } from '../web/src/views/ThemeButton';

const storing = (value: string | null) => ({ getItem: () => value });
const throwing = () => {
  throw new Error('blocked');
};

/** A document with the two things the theme writes: <html>'s data attributes and the theme-color meta. */
function fakeDocument() {
  const meta = {
    content: 'unset',
    setAttribute(k: string, v: string) {
      if (k === 'content') this.content = v;
    },
  };
  const doc = {
    documentElement: { dataset: {} as Record<string, string> },
    querySelector: (sel: string) => (sel === 'meta[name="theme-color"]' ? meta : null),
  };
  return { doc: doc as unknown as Document, meta, dataset: doc.documentElement.dataset };
}

/** A `matchMedia` whose dark preference a test can flip, telling its listeners as a browser does. */
function fakeMedia(dark: boolean) {
  const listeners = new Set<(event: { matches: boolean }) => void>();
  const queries: string[] = [];
  const matchMedia = ((query: string) => {
    queries.push(query);
    return {
      get matches() {
        return dark;
      },
      addEventListener: (_: string, fn: (event: { matches: boolean }) => void) => listeners.add(fn),
      removeEventListener: (_: string, fn: (event: { matches: boolean }) => void) => listeners.delete(fn),
    };
  }) as unknown as MatchMedia;
  const set = (next: boolean) => {
    dark = next;
    for (const fn of [...listeners]) fn({ matches: next });
  };
  return { matchMedia, set, queries, listeners };
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('readTheme', () => {
  it('is the stored light or dark, and system for anything else', () => {
    expect(readTheme(storing('light'))).toBe('light');
    expect(readTheme(storing('dark'))).toBe('dark');
    expect(readTheme(storing('system'))).toBe('system');
    expect(readTheme(storing(null))).toBe('system');
    expect(readTheme(storing('purple'))).toBe('system');
    expect(readTheme({ getItem: throwing })).toBe('system');
    expect(readTheme(undefined)).toBe('system');
  });
});

describe('systemTheme and resolveTheme', () => {
  it("reads the device's preference, and is dark where there is none to read", () => {
    const media = fakeMedia(true);
    expect(systemTheme(media.matchMedia)).toBe('dark');
    expect(media.queries).toEqual([DARK_QUERY]);
    expect(DARK_QUERY).toBe('(prefers-color-scheme: dark)');
    expect(systemTheme(fakeMedia(false).matchMedia)).toBe('light');
    expect(systemTheme(undefined)).toBe('dark');
    expect(systemTheme(throwing as unknown as MatchMedia)).toBe('dark');
  });

  it("draws a chosen scheme whatever the device prefers, and the device's under system", () => {
    expect(resolveTheme('light', 'dark')).toBe('light');
    expect(resolveTheme('dark', 'light')).toBe('dark');
    expect(resolveTheme('system', 'light')).toBe('light');
    expect(resolveTheme('system', 'dark')).toBe('dark');
  });
});

describe('applyTheme', () => {
  it('sets the data attribute for a chosen scheme, removes it for system, and sets the theme-color meta', () => {
    const { doc, meta, dataset } = fakeDocument();
    applyTheme('light', 'light', doc);
    expect(dataset.theme).toBe('light');
    expect(meta.content).toBe(THEME_COLOR.light);
    applyTheme('dark', 'dark', doc);
    expect(dataset.theme).toBe('dark');
    expect(meta.content).toBe(THEME_COLOR.dark);
    applyTheme('system', 'light', doc);
    expect('theme' in dataset).toBe(false);
    expect(meta.content).toBe(THEME_COLOR.light);
    applyTheme('system', 'dark', doc);
    expect(meta.content).toBe(THEME_COLOR.dark);
  });

  it('does nothing without a document', () => {
    expect(() => applyTheme('light', 'light')).not.toThrow();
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
    setTheme('system');
  });

  it("stores system, and then draws the device's scheme", () => {
    const setItem = vi.fn();
    vi.stubGlobal('localStorage', { getItem: () => null, setItem });
    vi.stubGlobal('matchMedia', fakeMedia(false).matchMedia);
    setTheme('dark');
    expect(getTheme()).toBe('dark');
    setTheme('system');
    expect(setItem).toHaveBeenLastCalledWith(THEME_KEY, 'system');
    expect(getThemeChoice()).toBe('system');
    expect(getTheme()).toBe('light');
    vi.stubGlobal('matchMedia', fakeMedia(true).matchMedia);
    setTheme('system');
    expect(getTheme()).toBe('dark');
  });
});

describe('the desktop app hears the choice', () => {
  it('is told the choice at start and on every change, so macOS draws its title bars and menus to match', () => {
    const theme = vi.fn();
    vi.stubGlobal('quailDesktop', { theme });
    vi.stubGlobal('localStorage', { getItem: () => null, setItem: () => {} });
    setTheme('dark');
    expect(theme).toHaveBeenLastCalledWith('dark');
    startTheme()();
    expect(theme).toHaveBeenLastCalledWith('dark');
    setTheme('system');
    expect(theme.mock.calls).toEqual([['dark'], ['dark'], ['system']]);
  });

  it('tells nothing to an app that predates the call, nor in a browser', () => {
    vi.stubGlobal('quailDesktop', {});
    expect(() => setTheme('light')).not.toThrow();
    vi.stubGlobal('quailDesktop', undefined);
    expect(() => setTheme('system')).not.toThrow();
  });
});

describe('watchSystemTheme', () => {
  it('follows the device live under system: the scheme drawn, the theme-color meta and the subscribers', () => {
    const { doc, meta, dataset } = fakeDocument();
    vi.stubGlobal('document', doc);
    vi.stubGlobal('localStorage', { getItem: () => null, setItem: () => {} });
    const media = fakeMedia(false);
    vi.stubGlobal('matchMedia', media.matchMedia);
    setTheme('system');
    const seen: string[] = [];
    const off = subscribeTheme(() => seen.push(getTheme()));
    const stop = watchSystemTheme(media.matchMedia);
    expect(getTheme()).toBe('light');
    expect(meta.content).toBe(THEME_COLOR.light);
    media.set(true);
    expect(getTheme()).toBe('dark');
    expect(meta.content).toBe(THEME_COLOR.dark);
    expect('theme' in dataset).toBe(false);
    media.set(false);
    expect(seen).toEqual(['dark', 'light']);
    stop();
    expect(media.listeners.size).toBe(0);
    media.set(true);
    expect(seen).toHaveLength(2);
    off();
  });

  it('leaves a chosen scheme alone when the device changes', () => {
    const { doc, meta, dataset } = fakeDocument();
    vi.stubGlobal('document', doc);
    vi.stubGlobal('localStorage', { getItem: () => null, setItem: () => {} });
    const media = fakeMedia(false);
    vi.stubGlobal('matchMedia', media.matchMedia);
    setTheme('light');
    const notified = vi.fn();
    const off = subscribeTheme(notified);
    const stop = watchSystemTheme(media.matchMedia);
    media.set(true);
    expect(getTheme()).toBe('light');
    expect(dataset.theme).toBe('light');
    expect(meta.content).toBe(THEME_COLOR.light);
    expect(notified).not.toHaveBeenCalled();
    stop();
    off();
    setTheme('system');
  });

  it('is a no-op without matchMedia, or with one that throws', () => {
    expect(() => watchSystemTheme(undefined)()).not.toThrow();
    expect(() => watchSystemTheme(throwing as unknown as MatchMedia)()).not.toThrow();
  });
});

describe('the choice made in another window or tab', () => {
  /** This page, started on a stored choice, with a second page that shares its storage. */
  function twoPages(first: ThemeChoice) {
    const { doc, meta, dataset } = fakeDocument();
    let stored: string | null = null;
    const theme = vi.fn();
    const events = new EventTarget();
    vi.stubGlobal('document', doc);
    vi.stubGlobal('localStorage', { getItem: () => stored, setItem: (_: string, v: string) => (stored = v) });
    vi.stubGlobal('matchMedia', fakeMedia(false).matchMedia);
    vi.stubGlobal('addEventListener', events.addEventListener.bind(events));
    vi.stubGlobal('removeEventListener', events.removeEventListener.bind(events));
    vi.stubGlobal('quailDesktop', { theme });
    setTheme(first);
    const stop = startTheme();
    theme.mockClear();
    /** The other page stores `value` under `key`, which browsers report to every page but the one that did it. */
    const storedElsewhere = (value: string | null, key: string | null = THEME_KEY) => {
      if (key !== 'quail.other') stored = value;
      events.dispatchEvent(Object.assign(new Event('storage'), { key, newValue: value }));
    };
    return { dataset, meta, theme, stop, storedElsewhere };
  }

  it('is followed here at once, and back to System', () => {
    const page = twoPages('dark');
    const seen: string[] = [];
    const off = subscribeTheme(() => seen.push(`${getThemeChoice()} ${getTheme()}`));
    page.storedElsewhere('light');
    expect(page.dataset.theme).toBe('light');
    expect(page.meta.content).toBe(THEME_COLOR.light);
    page.storedElsewhere('dark');
    page.storedElsewhere('system');
    expect('theme' in page.dataset).toBe(false);
    expect(seen).toEqual(['light light', 'dark dark', 'system light']);
    // The page where it was chosen told the app; hearing it again from here could undo a later choice.
    expect(page.theme).not.toHaveBeenCalled();
    page.stop();
    page.storedElsewhere('dark');
    expect(getThemeChoice()).toBe('system');
    off();
  });

  it('is System again when the storage is cleared, and other keys change nothing', () => {
    const page = twoPages('dark');
    page.storedElsewhere('x', 'quail.other');
    expect(getThemeChoice()).toBe('dark');
    page.storedElsewhere(null, null);
    expect(getThemeChoice()).toBe('system');
    page.stop();
  });
});

describe('web/theme.js, the script that runs before the first paint', () => {
  const source = readFileSync(join(__dirname, '..', 'web', 'theme.js'), 'utf8');
  const stored = ['light', 'dark', 'system', 'purple', null, 'blocked'] as const;
  const devices = ['dark', 'light', 'none', 'throws'] as const;
  const cases = stored.flatMap((s) => devices.map((d) => [s, d] as const));

  it.each(cases)('agrees with theme.ts for a stored %s on a device that is %s', (value, device) => {
    const storage = { getItem: value === 'blocked' ? throwing : (key: string) => (key === THEME_KEY ? value : null) };
    const matchMedia =
      device === 'none'
        ? undefined
        : device === 'throws'
          ? (throwing as unknown as MatchMedia)
          : fakeMedia(device === 'dark').matchMedia;
    const choice: ThemeChoice = readTheme(storage);
    const expected = fakeDocument();
    applyTheme(choice, resolveTheme(choice, systemTheme(matchMedia)), expected.doc);

    const page = fakeDocument();
    // A wrong theme left by an earlier page must not survive a stored System.
    page.dataset.theme = 'light';
    const globals: Record<string, unknown> = { document: page.doc, localStorage: storage };
    if (matchMedia) globals.matchMedia = matchMedia;
    runInNewContext(source, globals);
    expect({ ...page.dataset }).toEqual({ ...expected.dataset });
    expect(page.meta.content).toBe(expected.meta.content);
  });

  it('reads the key theme.ts writes, and touches nothing but the theme', () => {
    expect(source).toContain(`localStorage.getItem('${THEME_KEY}')`);
    expect(source).toContain(`matchMedia('${DARK_QUERY}')`);
    expect(source).toContain(THEME_COLOR.dark);
    expect(source).toContain(THEME_COLOR.light);
    expect(source).not.toMatch(/fetch|XMLHttpRequest|import|eval|innerHTML|cookie/);
  });
});

describe('the settings page', () => {
  it('has the Theme selector with System, Light and Dark, showing the current choice', () => {
    // Static rendering reads useThemeChoice's server value (system), so a stored choice is checked on the selector.
    const shown = (theme: ThemeChoice) =>
      /role="combobox"[^>]*><span[^>]*>([^<]*)<\/span>/.exec(
        renderToStaticMarkup(createElement(ThemeSelector, { theme, setting: themeSetting(false) })),
      )?.[1];
    expect(shown('light')).toBe('Light');
    expect(shown('dark')).toBe('Dark');
    expect(shown('system')).toBe('System');
    const html = renderToStaticMarkup(createElement(SettingsPage, { request: (() => new Promise(() => {})) as never }));
    expect(html).toMatch(/Theme/);
    expect(html).toContain('System');
    expect(html).not.toContain('<select');
    expect(THEME_OPTIONS).toEqual([
      { value: 'system', label: 'System' },
      { value: 'light', label: 'Light' },
      { value: 'dark', label: 'Dark' },
    ]);
  });

  it('choosing Light or System stores that choice, and an unknown value changes nothing', () => {
    setTheme('dark');
    chooseTheme('light');
    expect(getThemeChoice()).toBe('light');
    expect(getTheme()).toBe('light');
    chooseTheme('purple');
    chooseTheme(null);
    expect(getThemeChoice()).toBe('light');
    chooseTheme('system');
    expect(getThemeChoice()).toBe('system');
  });
});

describe('the light and dark button', () => {
  it('swaps the scheme on screen, starting from the device under System, and stores the choice', () => {
    setTheme('system');
    const drawn = getTheme();
    toggleTheme();
    expect(getThemeChoice()).toBe(otherTheme(drawn));
    toggleTheme();
    expect(getThemeChoice()).toBe(drawn);
    setTheme('system');
  });

  it('names and draws the scheme a press gives', () => {
    // Static rendering reads useTheme's server value, which is dark.
    const html = renderToStaticMarkup(createElement(ThemeButton));
    expect(html).toContain('aria-label="Use light mode"');
    expect(html).toContain('iconoir-sun-light');
  });
});
