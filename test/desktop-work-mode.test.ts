import type { MenuItemConstructorOptions } from 'electron';
import { describe, expect, it } from 'vitest';
import { type MenuCommand, menuTemplate } from '../electron/menu';
import { asOpenedFolder, recentFrom, withOpened } from '../electron/recent';

/**
 * Work mode in the desktop app (issue #167). The app shows quail web's pages, so Home's Mode picker is where Work is
 * chosen (test/web-work-mode.test.ts); what the main process owns is the recent list and the menu built from it.
 */

describe("the app's recent folders, for work mode", () => {
  it('records a folder a page opened in work mode', () => {
    expect(asOpenedFolder({ path: '/Users/me/notes', mode: 'work' })).toEqual({
      path: '/Users/me/notes',
      mode: 'work',
    });
  });

  it('reads a work folder back from the saved list instead of dropping it as malformed', () => {
    const saved = [
      { path: '/Users/me/notes', mode: 'work', openedAt: 2 },
      { path: '/Users/me/src/site', mode: 'code', openedAt: 1 },
    ];
    expect(recentFrom(saved)).toEqual(saved);
  });

  it('moves a folder to work mode when it is opened in it, keeping one entry for the folder', () => {
    const list = [{ path: '/Users/me/notes', mode: 'code' as const, openedAt: 1 }];
    expect(withOpened(list, { path: '/Users/me/notes', mode: 'work' }, 5)).toEqual([
      { path: '/Users/me/notes', mode: 'work', openedAt: 5 },
    ]);
  });
});

describe("the app's menu, for work mode", () => {
  const sent: MenuCommand[] = [];
  const recent = [{ path: '/Users/me/notes', mode: 'work' as const, openedAt: 1 }];
  const template = menuTemplate({ recent, home: '/Users/me' }, 'darwin', (c) => sent.push(c));
  const file = template.find((m) => m.label === 'File')?.submenu as MenuItemConstructorOptions[];

  it('reopens a work folder from Open Recent in work mode', () => {
    const openRecent = file.find((i) => i.label === 'Open Recent')?.submenu as MenuItemConstructorOptions[];
    expect(openRecent.map((i) => i.label)).toEqual(['~/notes']);
    (openRecent[0].click as () => void)();
    expect(sent).toEqual([{ kind: 'openFolder', path: '/Users/me/notes', mode: 'work' }]);
  });

  it('has one New Conversation, which goes to Home where the Mode picker offers Work', () => {
    const starts = file.filter((i) => /^New (?!Window)/.test(i.label ?? ''));
    expect(starts.map((i) => i.label)).toEqual(['New Conversation']);
  });
});
