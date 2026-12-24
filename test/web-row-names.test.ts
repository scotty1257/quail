import { List } from '@astryxdesign/core/List';
import { createElement, type ReactElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { rowAction, rowSubjects } from '../web/src/rowname';
import { MemoryView } from '../web/src/views/Memory';
import { LocalProjectsView, ProjectItem, ProjectsView } from '../web/src/views/Projects';
import { KeyRow } from '../web/src/views/Settings';

/*
 * The names a screen reader lists for the buttons of a row. Eight facts once gave eight buttons called "Forget", so
 * each name says which row it belongs to. It starts with the words on the button, which is how voice control finds it.
 */

/** Every button in a row's actions: the words it shows and the name a screen reader says. */
function rowButtons(element: ReactElement): { shows: string; name: string }[] {
  const markup = renderToStaticMarkup(element);
  const buttons: { shows: string; name: string }[] = [];
  for (const [, row] of markup.matchAll(/<span class="row-actions">(.*?)<\/li>/gs)) {
    for (const [, attributes, inside] of row.matchAll(/<button\b([^>]*)>(.*?)<\/button>/gs)) {
      const shows = inside.replace(/<[^>]*>/g, '').trim();
      buttons.push({ shows, name: /aria-label="([^"]*)"/.exec(attributes)?.[1] ?? shows });
    }
  }
  return buttons;
}

const names = (element: ReactElement) => rowButtons(element).map((b) => b.name);
const nothing = async () => {};

const fact = (uid: string, text: string) => ({
  uid,
  text,
  kind: 'fact',
  sensitive: false,
  source: 'user',
  created: 0,
  updated: 0,
});
const memory = createElement(MemoryView, {
  memories: [fact('a', 'Prefers metric units.'), fact('b', 'Has a beagle named Pepper.')] as never,
  actions: {} as never,
  rebuild: { state: 'idle', run: nothing } as never,
});

const project = (name: string) => ({ name, path: `/p/${name}`, branch: 'main', dirty: false });
const projects = createElement(ProjectsView, {
  projects: [project('alpha'), project('beta')],
  cloneOpen: false,
  onToggleClone: () => {},
  cloning: false,
  onClone: nothing,
  onOpen: nothing,
  onRemove: nothing,
});

const folders = createElement(LocalProjectsView, {
  folders: [
    { path: '/Users/me/quail', mode: 'code', openedAt: 0 },
    { path: '/Users/me/notes', mode: 'work', openedAt: 0 },
  ] as never,
  onOpen: nothing,
  onChoose: nothing,
  onReveal: () => {},
  onForget: nothing,
});

describe('the buttons of a row', () => {
  it('in Memory name the fact', () => {
    expect(names(memory)).toEqual([
      'Edit: Prefers metric units.',
      'History: Prefers metric units.',
      'Forget: Prefers metric units.',
      'Edit: Has a beagle named Pepper.',
      'History: Has a beagle named Pepper.',
      'Forget: Has a beagle named Pepper.',
    ]);
  });

  it('in Projects name the project, also while it asks before removing', () => {
    expect(names(projects)).toEqual([
      'Open in code mode: alpha',
      'Open in work mode: alpha',
      'Remove: alpha',
      'Open in code mode: beta',
      'Open in work mode: beta',
      'Remove: beta',
    ]);
    const asking = createElement(ProjectItem, {
      project: project('alpha'),
      onOpen: nothing,
      onRemove: nothing,
      startConfirming: true,
    });
    expect(names(createElement(List, null, asking))).toEqual(['Keep it: alpha', 'Remove: alpha']);
  });

  it("in the app's Projects name the folder", () => {
    expect(names(folders)).toEqual([
      'Open: quail',
      'Continue: quail',
      'Reveal in Finder: quail',
      'Forget: quail',
      'Open: notes',
      'Continue: notes',
      'Reveal in Finder: notes',
      'Forget: notes',
    ]);
  });

  it('tell apart two facts that start with the same words, and two folders with the same name', () => {
    const start = 'Wants every pull request in the quail repository to be written in short plain sentences';
    const alike = createElement(MemoryView, {
      memories: [fact('a', `${start}, without headings.`), fact('b', `${start}, with a list of the tests.`)] as never,
      actions: {} as never,
      rebuild: { state: 'idle', run: nothing } as never,
    });
    expect(names(alike).filter((n) => n.startsWith('Forget'))).toEqual([
      `Forget: ${start}, without headings.`,
      `Forget: ${start}, with a list of the tests.`,
    ]);
    const sameName = createElement(LocalProjectsView, {
      folders: ['/Users/me/quail', '/Users/me/old/quail', '/Users/me/notes'].map((path) => ({
        path,
        mode: 'code',
        openedAt: 0,
      })) as never,
      onOpen: nothing,
      onChoose: nothing,
      onReveal: () => {},
      onForget: nothing,
    });
    expect(names(sameName).filter((n) => n.startsWith('Forget'))).toEqual([
      'Forget: quail, /Users/me/quail',
      'Forget: quail, /Users/me/old/quail',
      'Forget: notes',
    ]);
  });

  it('in the list of keys name the key', () => {
    const row = createElement(KeyRow, {
      status: { name: 'FIRECRAWL_API_KEY', source: 'keychain' },
      bridge: {} as never,
      onChanged: () => {},
    });
    expect(names(createElement(List, null, row))).toEqual(['Set: FIRECRAWL_API_KEY', 'Remove: FIRECRAWL_API_KEY']);
  });

  it('show the words they always did, which each name starts with', () => {
    for (const element of [memory, projects, folders]) {
      const buttons = rowButtons(element);
      expect(new Set(buttons.map((b) => b.name)).size).toBe(buttons.length);
      for (const { shows, name } of buttons) expect(name.startsWith(shows)).toBe(true);
    }
    expect(rowButtons(memory).map((b) => b.shows)).toEqual(['Edit', 'History', 'Forget', 'Edit', 'History', 'Forget']);
  });
});

describe('rowSubjects', () => {
  it('adds what tells two rows apart only to those that share a name, and a number where nothing does', () => {
    const rows = [
      { name: 'iPhone', more: 'added 3 May' },
      { name: 'Passkey', more: 'added 3 May' },
      { name: 'Passkey', more: 'added 9 June' },
      { name: 'Passkey', more: 'added 9 June' },
    ];
    expect(rowSubjects(rows)).toEqual([
      'iPhone',
      'Passkey, added 3 May',
      'Passkey, added 9 June, 1 of 2',
      'Passkey, added 9 June, 2 of 2',
    ]);
    expect(rowSubjects([{ name: 'Likes tea.' }, { name: 'Likes tea.' }])).toEqual([
      'Likes tea., 1 of 2',
      'Likes tea., 2 of 2',
    ]);
  });
});

describe('rowAction', () => {
  it('says the start of a long fact, cut between words, on one line', () => {
    const [subject] = rowSubjects([{ name: `Keeps a list:\n\n  ${'one more thing and '.repeat(20)}` }]);
    const name = rowAction('Edit', subject);
    expect(name).toMatch(/^Edit: Keeps a list: one more thing and .*…$/);
    expect(name.length).toBeLessThan(100);
  });
});
