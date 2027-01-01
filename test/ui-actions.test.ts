import { describe, expect, it } from 'vitest';
import type { CustomCommand } from '../src/custom/commands';
import { ownWords } from '../src/custom/owncommands';
import { COMMAND_DESCRIPTORS } from '../src/interaction/commands';
import { promptCommands } from '../src/mcp/prompts';
import type { SessionRow } from '../src/store/db';
import { findableActions, searchActions, terminalActions } from '../src/ui/actions';
import { helpList } from '../src/ui/slash';

/* What the action search (ctrl+p) lists in the terminal, and what typing in it finds. */

const custom = (name: string, body: string): CustomCommand => ({
  name,
  body,
  description: `runs ${name}`,
  source: 'project',
});
const review = custom('/review', 'Review $ARGUMENTS');
const standup = custom('/standup', 'Write my standup');
const prompts = promptCommands([
  {
    name: 'github',
    getPrompt: async () => '',
    prompts: [
      { name: 'issue', description: 'Look at an issue', arguments: [{ name: 'number', required: true }] },
      { name: 'digest', description: 'What happened today' },
    ],
  },
]);
const actions = terminalActions(helpList([review, standup], [], prompts), ownWords([review, standup], prompts));
const action = (value: string) => actions.find((a) => a.value === value);
const found = (typed: string) => searchActions(actions, typed).map((a) => a.label);

describe('terminalActions', () => {
  it('lists every built-in command by what it does, with the command and its help beside it', () => {
    for (const { title, name, help } of COMMAND_DESCRIPTORS)
      expect(action(name)).toMatchObject({ label: title, hint: `${name} · ${help}` });
  });

  it("lists the owner's own commands by the name they are typed with, and says where one came from", () => {
    expect(action('/standup')).toMatchObject({ label: '/standup', hint: 'runs /standup (project)' });
    expect(action('/github:digest')).toMatchObject({ label: '/github:digest', hint: 'What happened today (mcp)' });
  });

  it('lists the two keys that have no command', () => {
    expect(action('ctrl+o')?.label).toBe('Expand or fold details');
    expect(action('ctrl+l')?.label).toBe('Redraw the screen');
  });

  it('gives each row one line, so a 24-row window shows as many as it can', () => {
    expect(actions.filter((a) => a.detail !== undefined)).toEqual([]);
  });

  it('asks for words only where a command does nothing without them', () => {
    expect(actions.filter((a) => a.asks !== undefined).map((a) => [a.value, a.asks])).toEqual([
      ['/image', 'What to draw'],
      ['/rename', 'New title'],
      ['/tell-me-when', 'What to tell you about'],
      ['/review', 'The words to put after /review'],
      ['/github:issue', 'Usage: /github:issue <number>'],
    ]);
  });
});

describe('searchActions', () => {
  it('puts the actions with the words in their name before those that only mention them', () => {
    // /clear and /compact come before /rename in the list, and mention the conversation too.
    expect(found('rename')[0]).toBe('Rename the conversation');
    expect(found('model')[0]).toBe('Change model');
    expect(found('model').length).toBeGreaterThan(3);
  });

  it('finds an action by its command, its key or its description', () => {
    expect(found('/rename')).toEqual(['Rename the conversation']);
    expect(found('ctrl+l')).toEqual(['Redraw the screen']);
    expect(found('happened today')).toEqual(['/github:digest']);
    expect(found('review')[0]).toBe('/review');
  });

  it('keeps them all with nothing typed, and none when nothing matches', () => {
    expect(searchActions(actions, '')).toEqual(actions);
    expect(found('zebra crossing')).toEqual([]);
  });
});

describe('findableActions', () => {
  const saved = (id: string, title: string | null): SessionRow => ({
    id,
    mode: 'code',
    model: 'm',
    title,
    cwd: '/work/site',
    created: 1,
    updated: Date.now() - 3 * 86_400_000,
  });
  const rows = (typed: string, ...found: SessionRow[]) => findableActions(() => found)(actions, typed);

  it('lists the conversations over the actions, each run as /resume with its id', () => {
    const [first, second] = rows('conversation', saved('s-1', 'A conversation'));
    expect(first).toEqual({
      label: 'A conversation',
      hint: 'code · 3d ago · /work/site',
      value: '/resume s-1',
      heading: 'Conversations',
    });
    expect(second.heading).toBe('Actions');
  });

  it('puts the actions first when the words are the whole name or the /command of one', () => {
    for (const typed of ['rename', 'Rename the conversation', 'standup'])
      expect(rows(typed, saved('s-1', typed))[0].heading, typed).toBe('Actions');
    expect(rows('renam', saved('s-1', 'renam'))[0].heading).toBe('Conversations');
  });

  it('is the list as it was with nothing typed, for a command, and with no conversation found', () => {
    let asked = 0;
    const search = findableActions(() => {
      asked += 1;
      return [saved('s-1', '/rename')];
    });
    expect(search(actions, '')).toEqual(actions);
    expect(search(actions, '/rename').map((a) => a.label)).toEqual(['Rename the conversation']);
    expect(asked).toBe(0);
    expect(rows('rename')).toEqual(searchActions(actions, 'rename'));
  });

  it('looks once for the same words, so the list drawn is the one Enter picks from', () => {
    let found = [saved('s-1', 'Trip one')];
    const search = findableActions(() => found);
    const drawn = search(actions, 'trip');
    found = [saved('s-2', 'Trip two')];
    expect(search(actions, 'trip')).toBe(drawn);
    expect(search(actions, 'trip t')[0].label).toBe('Trip two');
  });

  it('keeps the actions when the saved conversations cannot be read', () => {
    const search = findableActions(() => {
      throw new Error('database is locked');
    });
    expect(search(actions, 'rename').map((a) => a.label)).toEqual(found('rename'));
  });
});
