import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  getHomeBackground,
  HOME_BACKGROUND_KEY,
  readHomeBackground,
  setHomeBackground,
  subscribeHomeBackground,
} from '../web/src/homebackground';
import { sectionsToShow } from '../web/src/settingspage';
import { homeBackgroundSetting, SettingsPage, themeSetting } from '../web/src/views/Settings';

/* The Home background switch: the stored choice, and its place in Settings. */

const storage = (value: string | null) => ({ getItem: (k: string) => (k === HOME_BACKGROUND_KEY ? value : null) });

afterEach(() => setHomeBackground(true, undefined));

describe('the home background choice', () => {
  it("is on unless 'off' is stored, and on when storage is missing or blocked", () => {
    expect(HOME_BACKGROUND_KEY).toBe('quail.homeBackground');
    for (const value of [null, 'on', 'what']) expect(readHomeBackground(storage(value)), String(value)).toBe(true);
    expect(readHomeBackground(storage('off'))).toBe(false);
    expect(readHomeBackground(undefined)).toBe(true);
    const blocked = {
      getItem: () => {
        throw new Error('SecurityError');
      },
    };
    expect(readHomeBackground(blocked)).toBe(true);
  });

  it('is remembered, and tells whoever listens until they stop', () => {
    const setItem = vi.fn();
    const heard = vi.fn();
    const stop = subscribeHomeBackground(heard);
    setHomeBackground(false, { setItem });
    expect(setItem).toHaveBeenLastCalledWith(HOME_BACKGROUND_KEY, 'off');
    expect(getHomeBackground()).toBe(false);
    setHomeBackground(true, { setItem });
    expect(setItem).toHaveBeenLastCalledWith(HOME_BACKGROUND_KEY, 'on');
    expect(heard).toHaveBeenCalledTimes(2);
    stop();
    setHomeBackground(false, { setItem });
    expect(heard).toHaveBeenCalledTimes(2);
  });

  it('still changes for this visit when the browser will not store it', () => {
    setHomeBackground(false, {
      setItem: () => {
        throw new Error('QuotaExceededError');
      },
    });
    expect(getHomeBackground()).toBe(false);
  });
});

describe('the Home background setting', () => {
  const page = (startQuery = '') =>
    renderToStaticMarkup(createElement(SettingsPage, { request: (() => new Promise(() => {})) as never, startQuery }));
  /** The opening tag of the settings row a label is in. */
  const rowOf = (html: string, label: string) => {
    const before = html.slice(0, html.indexOf(`>${label}<`));
    return before.slice(before.lastIndexOf('<div class="field-row')).match(/^<div[^>]*>/)?.[0] ?? '';
  };

  it('is a switch in Appearance, under Theme, that says what it does and where it is kept', () => {
    const html = page();
    const at = ['id="settings-appearance"', '>Theme<', '>Home background<', 'id="settings-passkeys"'].map((s) =>
      html.indexOf(s),
    );
    expect(at.every((i) => i > -1)).toBe(true);
    expect([...at].sort((a, b) => a - b)).toEqual(at);
    expect(html).toContain('An animated meadow behind the new conversation page. Kept in this browser.');
    expect(html.match(/role="switch"/g)).toHaveLength(1);
  });

  it('is found by a search for what it is, which hides the settings beside it that do not match', () => {
    const section = { title: 'Appearance', items: [themeSetting(false), homeBackgroundSetting(false)] };
    const found = (query: string) => sectionsToShow([section], query).flatMap((s) => s.items.map((i) => i.label));
    expect(found('background')).toContain('Home background');
    expect(found('meadow')).toEqual(['Home background']);
    const meadow = page('meadow');
    expect(rowOf(meadow, 'Home background')).not.toContain('hidden');
    expect(rowOf(meadow, 'Theme')).toContain('hidden');
    expect(rowOf(page('device'), 'Home background')).toContain('hidden');
    for (const label of ['Theme', 'Home background']) expect(rowOf(page('appearance'), label)).not.toContain('hidden');
  });
});
