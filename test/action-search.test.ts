import { describe, expect, it } from 'vitest';
import {
  foundSections,
  isNamed,
  looksForTitles,
  rankActions,
  rankTitles,
  TITLES_SHOWN,
} from '../src/interaction/actionsearch';

const ACTIONS = [
  { name: 'Export the conversation', about: '/export save as Markdown or a web page' },
  { name: 'Change model', about: '/model switch to another one' },
  { name: 'Undo the last file change', about: '/undo' },
  { name: 'Changes', about: 'what the conversation changed in the files' },
  { name: 'Add a résumé', about: '' },
];
const found = (query: string) => rankActions(ACTIONS, query, (a) => a).map((a) => a.name);

describe('rankActions', () => {
  it('keeps every action in its order when nothing is typed', () => {
    expect(found('')).toEqual(ACTIONS.map((a) => a.name));
    expect(found('   ')).toEqual(ACTIONS.map((a) => a.name));
  });

  it('puts a name that starts with the words first, then a word of a name, then the description', () => {
    expect(found('chang')).toEqual(['Change model', 'Changes', 'Undo the last file change']);
    expect(found('conversation')).toEqual(['Export the conversation', 'Changes']);
  });

  it('wants every word, in any order, across the name and the description', () => {
    expect(found('model change')).toEqual(['Change model']);
    expect(found('markdown export')).toEqual(['Export the conversation']);
    expect(found('model export')).toEqual([]);
  });

  it('finds a command by its typed name, with or without the slash', () => {
    expect(found('/undo')).toEqual(['Undo the last file change']);
    expect(found('undo')).toEqual(['Undo the last file change']);
  });

  it('ignores case, and matches an accent however it was typed', () => {
    expect(found('CHANGE MODEL')).toEqual(['Change model']);
    expect(found('re\u0301sume\u0301')).toEqual(['Add a résumé']);
  });
});

describe('the conversations a search finds', () => {
  const titled = (...titles: (string | null)[]) => titles.map((title) => ({ title }));
  const ranked = (query: string, ...titles: (string | null)[]) =>
    rankTitles(titled(...titles), query).map((s) => s.title);

  it('have every word in the title, in any order, case and form of an accent, the best fit first', () => {
    expect(ranked('PARSER fix', 'Lunch', 'A parser, fixed', 'Fix the parser')).toEqual([
      'A parser, fixed',
      'Fix the parser',
    ]);
    expect(ranked('pars', 'Fix the parser', 'Parser notes')).toEqual(['Parser notes', 'Fix the parser']);
    expect(ranked('re\u0301sume\u0301', 'Un RÉSUMÉ', 'Resume')).toEqual(['Un RÉSUMÉ']);
    expect(ranked('ПРИВЕТ', 'привет, мир')).toEqual(['привет, мир']);
  });

  it('are at most six, and never one without a title', () => {
    const many = Array.from({ length: 9 }, (_, i) => `Trip ${i}`);
    expect(ranked('trip', ...many)).toEqual(many.slice(0, TITLES_SHOWN));
    expect(TITLES_SHOWN).toBe(6);
    for (const query of ['null', 'untitled']) expect(ranked(query, null, '', '  ')).toEqual([]);
  });

  it('are looked for once something is typed, but not for a command', () => {
    expect(['', '  ', '/', '/re', ' /rename x'].filter(looksForTitles)).toEqual([]);
    expect(['a', ' a', 'a/b'].filter(looksForTitles)).toEqual(['a', ' a', 'a/b']);
    expect(ranked('/etc', 'What is in /etc')).toEqual([]);
    expect(ranked('', 'Lunch')).toEqual([]);
  });
});

describe('isNamed', () => {
  it('takes the whole of a name or of a /command, with or without its slash, in any case', () => {
    const names = ['Open folder…', '/rename'];
    for (const typed of ['open folder', ' Open  Folder ', 'rename', 'RENAME', '/rename'])
      expect(isNamed(typed, names), typed).toBe(true);
    for (const typed of ['open', 'open folders', 'renam', 'folder open', '', ' ', '//rename'])
      expect(isNamed(typed, names), typed).toBe(false);
  });
});

describe('foundSections', () => {
  it('puts the conversations first, each list under its heading', () => {
    expect(foundSections(['c'], ['a'], false)).toEqual([
      { heading: 'Conversations', rows: ['c'] },
      { heading: 'Actions', rows: ['a'] },
    ]);
    expect(foundSections(['c'], [], false)).toEqual([{ heading: 'Conversations', rows: ['c'] }]);
  });

  it('puts the actions first when one was named', () => {
    expect(foundSections(['c'], ['a'], true).map((s) => s.heading)).toEqual(['Actions', 'Conversations']);
  });

  it('leaves the actions without a heading when they are all there is, and is empty with nothing found', () => {
    expect(foundSections([], ['a'], false)).toEqual([{ rows: ['a'] }]);
    expect(foundSections([], [], false)).toEqual([]);
  });
});
