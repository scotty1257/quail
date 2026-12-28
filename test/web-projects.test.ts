import { describe, expect, it } from 'vitest';
import type { ProjectGlance, SessionRow } from '../src/engine/protocol/results';
import {
  CARD_CONVERSATIONS,
  cardTitle,
  clonedProject,
  folderProject,
  foundProjects,
  isSavedNews,
  orderedProjects,
  type Project,
} from '../web/src/projects';
import { parseRoute, routePath, scrollKey } from '../web/src/router';
import { modeChoices } from '../web/src/sessions';

/* What the Projects page works out before it draws a card (web/src/projects.ts), and the address its menu links to. */

const chat = (id: string, o: Partial<SessionRow> = {}): SessionRow => ({
  id,
  mode: 'code',
  model: 'm',
  title: `About ${id}`,
  cwd: '/Users/me/src/site',
  created: 1,
  updated: 1,
  ...o,
});

const folder = (path: string, openedAt = 1, o: { mode?: 'code' | 'work' | 'chat'; pinnedAt?: number } = {}) => ({
  path,
  mode: 'code' as const,
  openedAt,
  ...o,
});

const glance = (path: string, o: Partial<ProjectGlance> = {}): ProjectGlance => ({
  path,
  total: 0,
  conversations: [],
  ...o,
});

const names = (list: readonly Project[]) => list.map((p) => p.name);
const ids = (project: Project | undefined) => project?.conversations.map((s) => s.id);

describe('the card of a folder in the app', () => {
  it('stands on the recent list alone, and says so until the engine has looked', () => {
    expect(folderProject(folder('/Users/me/notes', 5, { mode: 'work', pinnedAt: 9 }))).toEqual({
      key: '/Users/me/notes',
      name: 'notes',
      path: '/Users/me/notes',
      mode: 'work',
      used: 5,
      pinnedAt: 9,
      git: undefined,
      total: 0,
      conversations: [],
      loaded: false,
    });
  });

  it('takes git, the count and the newest three from the glance, and its place and mode from the list', () => {
    const conversations = ['a', 'b', 'c', 'd'].map((id) => chat(id, { mode: 'work', updated: 99 }));
    const git = { branch: 'main', changed: 5 };
    const card = folderProject(
      folder('/Users/me/src/site', 5),
      glance('/Users/me/src/site', { git, total: 41, conversations }),
    );
    expect(card).toMatchObject({ git, total: 41, loaded: true, mode: 'code', used: 5 });
    expect(card.conversations).toHaveLength(CARD_CONVERSATIONS);
  });
});

describe('the card of a clone', () => {
  const row = { name: 'site', path: '/data/projects/site', branch: 'main', dirty: false };

  it('is known by its name, and takes its last use and its mode from the list of clones', () => {
    expect(clonedProject({ ...row, used: 50, mode: 'work', pinnedAt: 7 })).toMatchObject({
      key: 'site',
      used: 50,
      mode: 'work',
      pinnedAt: 7,
      loaded: false,
    });
    // The glance fills the card, and changes neither: the card would move, or its tag would change, a moment later.
    const conversations = [chat('a', { cwd: row.path, updated: 90, mode: 'work' })];
    const filled = clonedProject({ ...row, used: 50, mode: 'code' }, glance(row.path, { total: 1, conversations }));
    expect(filled).toMatchObject({ used: 50, mode: 'code', total: 1, conversations, loaded: true });
  });

  it('starts in code mode and stands last when nothing was done in it', () => {
    expect(clonedProject(row)).toMatchObject({ mode: 'code', used: 0 });
  });
});

describe('the order of the cards', () => {
  it('is the pinned ones, latest pin first, then the last used first', () => {
    const list = [
      folder('/a/old', 1),
      folder('/a/first-pin', 9, { pinnedAt: 10 }),
      folder('/a/new', 5),
      folder('/a/last-pin', 2, { pinnedAt: 20 }),
    ].map((f) => folderProject(f));
    expect(names(orderedProjects(list))).toEqual(['last-pin', 'first-pin', 'new', 'old']);
    // The list it was given stays as it is.
    expect(names(list)).toEqual(['old', 'first-pin', 'new', 'last-pin']);
  });
});

describe('a search of the projects', () => {
  const site = folderProject(
    folder('/Users/me/src/site', 2),
    glance('/Users/me/src/site', {
      git: { branch: 'fix/stream-timeout', changed: 0 },
      total: 9,
      conversations: [chat('footer', { title: 'Dark mode for the footer', updated: 90 }), chat('rss', { updated: 80 })],
    }),
  );
  const notes = folderProject(folder('/Users/me/Garden plan', 1, { mode: 'work' }));
  const list = [site, notes];
  const find = (query: string, titles?: SessionRow[]) => foundProjects(list, { query, titles });

  it('finds one by its name, its path or its branch, in any case, and its card stays as it is', () => {
    expect(names(find('GARDEN'))).toEqual(['Garden plan']);
    expect(names(find('plan gard'))).toEqual(['Garden plan']);
    expect(names(find('~/src'))).toEqual(['site']);
    expect(find('stream-timeout')).toEqual([site]);
    expect(find('')).toEqual(list);
    expect(find('  ')).toEqual(list);
  });

  it('takes a path pasted whole, and finds nothing by the home folder no card writes out', () => {
    expect(names(find('/Users/me/src/site'))).toEqual(['site']);
    expect(find('Users')).toEqual([]);
  });

  it('finds one by the title of a conversation in it, and shows the ones that match', () => {
    expect(ids(find('footer')[0])).toEqual(['footer']);
    // Older than what the card shows: the engine's own search has it.
    const old = [
      chat('w', { title: 'Footer width', updated: 5 }),
      chat('l', { title: 'Footer links', updated: 7 }),
      chat('c', { title: 'Footer colours', updated: 6 }),
      chat('x', { title: 'Footer', cwd: '/Users/me/src/other' }),
    ];
    // The one already found stands once; the latest three of the four.
    expect(ids(find('footer', [chat('footer', { updated: 90 }), ...old])[0])).toEqual(['footer', 'l', 'c']);
    expect(names(find('footer', old))).toEqual(['site']);
    expect(find('kitchen', [])).toEqual([]);
  });

  it('finds one that is reached through a link by its conversations, which carry the folder they really are in', () => {
    const real = '/Volumes/work/site';
    const linked = folderProject(
      folder('/Users/me/link'),
      glance('/Users/me/link', { conversations: [chat('a', { cwd: real })] }),
    );
    const titles = [
      chat('old', { title: 'Footer width', cwd: real }),
      chat('x', { title: 'Footer', cwd: '/Volumes/work' }),
    ];
    expect(ids(foundProjects([linked, site], { query: 'footer width', titles })[0])).toEqual(['old']);
    expect(names(foundProjects([linked, notes], { query: 'footer', titles }))).toEqual(['link']);
  });

  it('narrows to one mode, and searches in it', () => {
    expect(names(foundProjects(list, { query: '', mode: 'work' }))).toEqual(['Garden plan']);
    expect(foundProjects(list, { query: 'site', mode: 'work' })).toEqual([]);
  });

  it('has a chip for each mode the list has, with how many, and none when that is one mode', () => {
    expect(modeChoices(list, []).map((m) => [m.label, m.count])).toEqual([
      ['Code', 1],
      ['Work', 1],
    ]);
    expect(modeChoices([site, site], [])).toEqual([]);
  });
});

describe('what a card writes of a conversation', () => {
  it('is its title on one line, as it is written', () => {
    expect(cardTitle(chat('a', { title: 'a\u202Egpj.exe\nb' }))).toBe('a\\u202egpj.exe\\nb');
    expect(cardTitle(chat('a', { title: null }))).toBe('Untitled conversation');
  });
});

describe('news of the saved conversations', () => {
  const rows = [
    chat('pinned', { updated: 1, pinnedAt: 3 }),
    chat('newest', { updated: 9 }),
    chat('second', { updated: 8 }),
  ];
  const isNews = (now: SessionRow[], edits = 0) => isSavedNews({ rows, edits: 0 }, { rows: now, edits });

  it('is one saved, renamed, pinned or deleted, wherever in the list it is', () => {
    expect(isNews([rows[0], chat('newest', { updated: 10 }), rows[2]])).toBe(true);
    expect(isNews([chat('new', { updated: 10 }), ...rows])).toBe(true);
    expect(isNews(rows, 1)).toBe(true);
    expect(isNews([])).toBe(true);
    // The engine gives a conversation its title after its first reply, when another may be the newest by then.
    for (const [i, row] of rows.entries()) expect(isNews(rows.with(i, { ...row, title: 'Renamed' }))).toBe(true);
  });

  it('is not a list that was only read again, nor one that reaches further back or less far', () => {
    expect(isNews([...rows])).toBe(false);
    expect(isNews([...rows, chat('older')])).toBe(false);
    expect(isNews(rows.slice(0, 2))).toBe(false);
    // The first list says what there is, and nothing had been read before it.
    expect(isSavedNews({ edits: 0 }, { rows, edits: 0 })).toBe(false);
  });
});

describe("a project's conversations in the address", () => {
  it('names the folder, and reads back as it was written', () => {
    for (const path of ['/Users/me/src/site', '/Users/me/Garden plan & more?', '/Users/me/été/#1', '/Users/me/50%'])
      expect(parseRoute(routePath({ page: 'sessions', folder: path }))).toEqual({ page: 'sessions', folder: path });
    expect(routePath({ page: 'sessions', folder: '/a/b' })).toBe('/sessions?folder=%2Fa%2Fb');
    const both = { page: 'sessions' as const, q: 'footer', folder: '/a/b' };
    expect(parseRoute(routePath(both))).toEqual(both);
  });

  it('is left out when there is none, or what is there is no path, or on another page', () => {
    expect(routePath({ page: 'sessions' })).toBe('/sessions');
    expect(parseRoute('/sessions?folder=')).toEqual({ page: 'sessions' });
    expect(parseRoute('/sessions?folder=notes')).toEqual({ page: 'sessions' });
    expect(parseRoute('/memory?folder=/a/b&q=x')).toEqual({ page: 'memory', q: 'x' });
  });

  it('does not make another page of it, which would jump to the top', () => {
    expect(scrollKey({ page: 'sessions', folder: '/a' })).toBe(scrollKey({ page: 'sessions' }));
  });
});
