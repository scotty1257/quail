import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DEFAULTS } from '../src/config';
import { CARD_MAX_ITEMS, type ListCard } from '../src/interaction/card';
import { LIST_CARD_LINE } from '../src/interaction/strip';
import { storeEpisode } from '../src/memory/episodes';
import * as store from '../src/store/db';
import { macNotesTool, memoryTool, notesTool, todosTool } from '../src/tools/personal';
import type { ToolContext, ToolResult } from '../src/tools/registry';

const NOW = new Date(2026, 11, 24, 12).getTime();
let ctx: ToolContext;

beforeEach(() => {
  const data = mkdtempSync(join(tmpdir(), 'quail-list-cards-'));
  vi.stubEnv('QUAIL_DATA_DIR', data);
  vi.stubEnv('QUAIL_CONFIG_DIR', join(data, 'config'));
  vi.stubEnv('QUAIL_DB', join(data, 'quail.db'));
  store.closeDb();
  vi.useFakeTimers({ toFake: ['Date'], now: NOW });
  // Searching memories asks the embedding model first; with none to reach, the words decide.
  vi.stubGlobal('fetch', async () => {
    throw new Error('no network in tests');
  });
  ctx = {
    cwd: data,
    config: structuredClone(DEFAULTS),
    signal: new AbortController().signal,
    drawsCards: true,
  } as unknown as ToolContext;
});

afterEach(() => {
  store.closeDb();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

const todos = async (args: object) => (await todosTool.run(args as never, ctx)) as ToolResult;
const notes = async (args: object) => (await notesTool.run(args as never, ctx)) as ToolResult;
const memory = async (args: object) => (await memoryTool.run(args as never, ctx)) as ToolResult;
const listOf = (r: ToolResult) => r.card as ListCard;
const idsOf = (r: ToolResult) => listOf(r).items.map((item) => item.id);

describe('the todos card', () => {
  it('lists what is open, soonest first, and tells the model the user can see it', async () => {
    const later = store.addTodo('Clean the gutters');
    const soon = store.addTodo('Order seed', '2026-12-24');
    const r = await todos({ action: 'list' });
    expect(r.output).toBe(`#${soon} Order seed (due 2026-12-24)\n#${later} Clean the gutters\n${LIST_CARD_LINE}`);
    expect(LIST_CARD_LINE).toBe(
      'The user sees this list on a card: say what matters about it without reading it back.',
    );
    expect(r.summary).toBe('2 open');
    expect(r.card).toEqual({
      kind: 'list',
      of: 'todos',
      items: [
        { id: soon, text: 'Order seed', due: '2026-12-24', created: NOW },
        { id: later, text: 'Clean the gutters', created: NOW },
      ],
    });
  });

  it('says an empty list is empty, with no line about a card for the model', async () => {
    const r = await todos({ action: 'list' });
    expect(r.output).toBe('No open todos.');
    expect(r.card).toEqual({ kind: 'list', of: 'todos', items: [] });
  });

  it('shows the list with the todo just added marked, and leaves the text as it was', async () => {
    const first = store.addTodo('Clean the gutters');
    const r = await todos({ action: 'add', text: 'Order seed', due: '2026-12-26' });
    expect(r.output).toBe(`Added todo #${first + 1}.`);
    expect(idsOf(r)).toEqual([first + 1, first]);
    expect(listOf(r).changed).toBe(first + 1);
  });

  it('keeps a todo just done on that one card, and not on the next', async () => {
    const [a, b] = [store.addTodo('Send the lens back'), store.addTodo('Clean the gutters')];
    const r = await todos({ action: 'done', id: a });
    expect(r.output).toBe(`Todo #${a} completed.`);
    expect(listOf(r)).toMatchObject({ changed: a, items: [{ id: b }, { id: a, done: true }] });
    expect(idsOf(await todos({ action: 'list' }))).toEqual([b]);
    expect(idsOf(await todos({ action: 'done', id: b }))).toEqual([b]);
  });

  it('shows the todo just added or done even when the list is too long for a card', async () => {
    for (let i = 0; i < CARD_MAX_ITEMS + 5; i += 1) store.addTodo(`Todo ${i}`, '2026-12-25');
    const added = await todos({ action: 'add', text: 'The new one' });
    const id = listOf(added).changed as number;
    expect(idsOf(added)).toHaveLength(CARD_MAX_ITEMS);
    expect(idsOf(added)).toContain(id);
    expect(listOf(added).more).toBe(6);
    expect(listOf(await todos({ action: 'done', id })).items).toContainEqual(
      expect.objectContaining({ id, done: true }),
    );
  });

  it('carries no card for a delete or a call that failed', async () => {
    const id = store.addTodo('Clean the gutters');
    for (const args of [{ action: 'add' }, { action: 'done' }, { action: 'done', id: 99 }]) {
      const r = await todos(args);
      expect(r.isError).toBe(true);
      expect(r.card).toBeUndefined();
    }
    const gone = await todos({ action: 'delete', id });
    expect(gone.output).toBe(`Todo #${id} deleted.`);
    expect(gone.card).toBeUndefined();
  });

  it('does not say the user sees a list that no card could show', async () => {
    store.addTodo(' ');
    const r = await todos({ action: 'list' });
    expect(r.card).toBeUndefined();
    expect(r.output).not.toContain(LIST_CARD_LINE);
  });
});

describe('the line about a card', () => {
  it('is left out where no card is drawn, so the model gives the list in its answer', async () => {
    store.addTodo('Order seed');
    store.addNote('Move the feeder pole');
    ctx = { ...ctx, drawsCards: undefined };
    expect((await todos({ action: 'list' })).output).toBe('#1 Order seed');
    for (const tool of [notesTool, macNotesTool]) {
      const r = (await tool.run({ action: 'search', text: 'feeder' } as never, ctx)) as ToolResult;
      expect(r.output).toBe('#1 (Dec 24, 2026): Move the feeder pole');
    }
  });
});

describe('the notes card', () => {
  it('shows what a search found, on the Mac too, and tells the model the user can see it', async () => {
    const id = store.addNote('Move the feeder pole\nbefore spring');
    for (const tool of [notesTool, macNotesTool]) {
      const r = (await tool.run({ action: 'search', text: 'feeder' } as never, ctx)) as ToolResult;
      expect(r.output).toBe(`#${id} (Dec 24, 2026): Move the feeder pole\nbefore spring\n${LIST_CARD_LINE}`);
      expect(r.summary).toBe('1 note');
      expect(r.card).toEqual({
        kind: 'list',
        of: 'notes',
        items: [{ id, text: 'Move the feeder pole before spring', created: NOW }],
      });
    }
  });

  it('leaves the text alone when nothing was found, and shows no list for an add or a delete', async () => {
    const none = await notes({ action: 'search', text: 'feeder' });
    expect(none.output).toBe('No notes.');
    expect(listOf(none).items).toEqual([]);
    const added = await notes({ action: 'add', text: 'Feeder mix' });
    expect(added).toEqual({ output: 'Saved note #1.', summary: 'saved' });
    expect(await notes({ action: 'delete', id: 1 })).toEqual({ output: 'Deleted note #1.', summary: 'deleted' });
  });
});

describe('the memories card', () => {
  it('shows the facts a search found, and leaves the text to the model as it was', async () => {
    const id = store.addMemory('Prefers the early ferry');
    const r = await memory({ action: 'search', text: 'ferry' });
    expect(r.output).toBe(`#${id} (Dec 24, 2026): Prefers the early ferry`);
    expect(r.card).toEqual({
      kind: 'list',
      of: 'memories',
      items: [{ id, text: 'Prefers the early ferry', created: NOW }],
    });
    expect((await memory({ action: 'save', text: 'Likes tea' })).card).toBeUndefined();
    expect((await memory({ action: 'delete', id })).card).toBeUndefined();
  });

  it('keeps past conversations to the text, and draws no empty card when they are all there is', async () => {
    storeEpisode({
      sessionId: 'abcdef0123',
      title: 'Ferry trip',
      summary: 'Planned the ferry.',
      topics: ['ferry'],
      mode: 'chat',
      cwd: '/x',
      at: NOW,
    });
    const r = await memory({ action: 'search', text: 'ferry' });
    expect(r.output).toContain('Past conversations:');
    expect(r.card).toBeUndefined();
    const id = store.addMemory('Prefers the early ferry');
    expect(idsOf(await memory({ action: 'search', text: 'ferry' }))).toEqual([id]);
    // Nothing at all is still an empty list.
    expect(listOf(await memory({ action: 'search', text: 'walrus' })).items).toEqual([]);
  });
});

describe('the todo store', () => {
  it('ticks and unticks one todo, and succeeds when it is already so', () => {
    const [a, b] = [store.addTodo('Feed'), store.addTodo('Clean')];
    const done = () =>
      store
        .listTodos(true)
        .filter((t) => t.done)
        .map((t) => t.id);
    expect(store.setTodoDone(a, true)).toBe(true);
    expect(store.setTodoDone(a, true)).toBe(true);
    expect(done()).toEqual([a]);
    expect(store.setTodoDone(a, false)).toBe(true);
    expect(done()).toEqual([]);
    expect(store.setTodoDone(b + 1, true)).toBe(false);
    expect(done()).toEqual([]);
  });

  it('never gives a deleted todo’s id to another, so an old card cannot tick the wrong one', () => {
    const [a, b] = [store.addTodo('Feed'), store.addTodo('Clean')];
    store.deleteTodo(b);
    store.deleteTodo(a);
    store.closeDb();
    const next = store.addTodo('Call the bank');
    expect(next).toBe(b + 1);
    expect(store.setTodoDone(b, true)).toBe(false);
  });
});
