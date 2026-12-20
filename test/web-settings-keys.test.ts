import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { KeySaved, KeyStatus } from '../web/src/desktop';
import { KEY_SOURCE_TEXT, KeyRow, keyResult, keysBridge, SettingsPage } from '../web/src/views/Settings';

/*
 * The desktop app's Keys section in Settings: a row per key variable that says where its value comes from, with Set
 * and Remove. A key goes from the page to the Keychain and never comes back, so no row or form ever holds a value.
 */

const never = (() => new Promise(() => {})) as never;
const bridge = { setKey: never, removeKey: never };
const row = (status: KeyStatus, start?: Parameters<typeof KeyRow>[0]['start']) =>
  renderToStaticMarkup(createElement(KeyRow, { status, bridge, onChanged: () => {}, start }));

const tag = (out: string, id: string) => out.match(new RegExp(`<[a-z0-9]+\\b[^>]*\\bid="${id}"[^>]*>`))?.[0] ?? '';
const isHidden = (openingTag: string) => /\shidden=""/.test(openingTag);

describe('keysBridge', () => {
  it('is there only when the bridge has all three key calls', () => {
    const keys = async () => [];
    const setKey = async (): Promise<KeySaved> => ({ ok: true });
    expect(keysBridge(undefined)).toBeUndefined();
    expect(keysBridge({ keys, setKey })).toBeUndefined();
    expect(keysBridge({ keys, setKey, removeKey: setKey })).toEqual({ keys, setKey, removeKey: setKey });
  });
});

describe('the Keys section in Settings', () => {
  const page = (desktop: object | undefined, startQuery = '') =>
    renderToStaticMarkup(createElement(SettingsPage, { request: never, desktop: desktop as never, startQuery }));
  const app = { openSettingsFile: () => {}, engineInfo: never };
  const withKeys = { ...app, keys: never, setKey: never, removeKey: never };

  it('shows in an app whose bridge has the key calls, and nowhere else', () => {
    expect(tag(page(withKeys), 'settings-keys')).not.toBe('');
    expect(tag(page(app), 'settings-keys')).toBe('');
    expect(tag(page(undefined), 'settings-keys')).toBe('');
  });

  it('is found by what it is for', () => {
    for (const query of ['api key', 'keychain', 'token', 'brave', 'openrouter']) {
      const out = page(withKeys, query);
      expect(isHidden(tag(out, 'settings-keys')), query).toBe(false);
      expect(isHidden(tag(out, 'settings-engine')), query).toBe(true);
    }
  });
});

describe('KeyRow', () => {
  it('says where each key comes from', () => {
    expect(row({ name: 'BRAVE_API_KEY', source: 'keychain' })).toContain('Stored in Keychain');
    expect(row({ name: 'BRAVE_API_KEY', source: 'shell' })).toContain('From your shell');
    expect(row({ name: 'BRAVE_API_KEY', source: 'none' })).toContain('Not set');
    expect(row({ name: 'BRAVE_API_KEY', source: 'unreadable' })).toContain('Unreadable');
    for (const text of Object.values(KEY_SOURCE_TEXT)) expect(text).toMatch(/^[A-Z]/);
  });

  it('offers Remove only when the Keychain holds an entry', () => {
    const buttons = (out: string) => [...out.matchAll(/<button\b[^>]*>(.*?)<\/button>/g)].map((m) => m[1]);
    expect(buttons(row({ name: 'BRAVE_API_KEY', source: 'keychain' })).join(' ')).toMatch(/Set.*Remove/);
    expect(buttons(row({ name: 'BRAVE_API_KEY', source: 'unreadable' })).join(' ')).toMatch(/Remove/);
    expect(buttons(row({ name: 'BRAVE_API_KEY', source: 'shell' })).join(' ')).not.toMatch(/Remove/);
    expect(buttons(row({ name: 'BRAVE_API_KEY', source: 'none' })).join(' ')).not.toMatch(/Remove/);
  });

  it('takes a new value in a password field that the browser does not fill or keep', () => {
    const out = row({ name: 'BRAVE_API_KEY', source: 'none' }, { editing: true });
    const input = out.match(/<input\b[^>]*>/)?.[0] ?? '';
    expect(input).toContain('type="password"');
    expect(input).toContain('autoComplete="off"');
    expect(input).toContain('value=""');
    expect(out).toContain('New value for BRAVE_API_KEY');
    expect(out).toMatch(/Save/);
    expect(out).toMatch(/Cancel/);
  });

  it('shows what a Set or Remove said as a status line', () => {
    const out = row({ name: 'BRAVE_API_KEY', source: 'none' }, { result: { text: 'Refused.', failed: true } });
    expect(out).toMatch(/role="status"[^>]*>Refused\./);
  });
});

describe('keyResult', () => {
  it('says a stored key is used from now on', async () => {
    const r = await keyResult('set', 'BRAVE_API_KEY', async () => ({ ok: true }));
    expect(r).toEqual({ text: 'BRAVE_API_KEY is stored in your Keychain. Quail uses it from now on.', failed: false });
  });

  it("says a removed key falls back to the shell's", async () => {
    const r = await keyResult('remove', 'BRAVE_API_KEY', async () => ({ ok: true }));
    expect(r.failed).toBe(false);
    expect(r.text).toMatch(/removed from your Keychain.*shell/);
  });

  it("shows the main process's refusal as it is", async () => {
    const error = "The Keychain can't encrypt right now, so the key was not stored.";
    expect(await keyResult('set', 'BRAVE_API_KEY', async () => ({ ok: false, error }))).toEqual({
      text: error,
      failed: true,
    });
  });

  it('says so when the call itself fails', async () => {
    const r = await keyResult('set', 'BRAVE_API_KEY', async () => {
      throw new Error('Quail answers only its own pages.');
    });
    expect(r).toEqual({
      text: "Quail couldn't change BRAVE_API_KEY: Quail answers only its own pages.",
      failed: true,
    });
  });
});
