import type { MenuItemConstructorOptions } from 'electron';
import { describe, expect, it } from 'vitest';
import { type MenuCommand, menuTemplate } from '../electron/menu';
import { asOpenedFolder, folderCommand, modeFor, recentFrom, withOpened } from '../electron/recent';
import { commandAction } from '../web/src/desktop';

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

  it('has one New Conversation, with no mode of its own: it sends the page to Home, where the Mode picker is', () => {
    const starts = file.filter((i) => /^New (?!Window)/.test(i.label ?? ''));
    expect(starts.map((i) => i.label)).toEqual(['New Conversation']);
    sent.length = 0;
    (starts[0].click as () => void)();
    expect(sent).toEqual([{ kind: 'newConversation' }]);
  });
});

describe('a folder opened with no mode named (⌘O, a drop on a window, the Dock, Open With)', () => {
  const recent = [
    { path: '/Users/me/notes', mode: 'work' as const, openedAt: 2 },
    { path: '/Users/me/src/site', mode: 'code' as const, openedAt: 1 },
  ];

  it('has the mode the recent list holds for that folder, and none for a folder new to the list', () => {
    expect(modeFor(recent, '/Users/me/notes')).toBe('work');
    expect(modeFor(recent, '/Users/me/src/site')).toBe('code');
    expect(modeFor(recent, '/Users/me/essays')).toBeUndefined();
    expect(modeFor([], '/Users/me/notes')).toBeUndefined();
  });

  it('matches the path exactly, as the list does when it replaces an entry', () => {
    expect(modeFor(recent, '/Users/me/notes/drafts')).toBeUndefined();
    expect(modeFor(recent, '/Users/me/note')).toBeUndefined();
  });

  it('reaches the page as an open in that mode, so a work folder does not flip to code and lose its entry', () => {
    const known = folderCommand(recent, '/Users/me/notes');
    expect(known).toEqual({ kind: 'openFolder', path: '/Users/me/notes', mode: 'work' });
    expect(commandAction(known, {})).toEqual({ open: { cwd: '/Users/me/notes', mode: 'work' } });
  });

  it('opens a folder new to the list in code mode', () => {
    const fresh = folderCommand(recent, '/Users/me/essays');
    expect(fresh).toEqual({ kind: 'openFolder', path: '/Users/me/essays' });
    expect(commandAction(fresh, {})).toEqual({ open: { cwd: '/Users/me/essays', mode: 'code' } });
  });
});
