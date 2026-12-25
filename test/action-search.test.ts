import { describe, expect, it } from 'vitest';
import { rankActions } from '../src/interaction/actionsearch';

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
