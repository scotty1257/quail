import { chmodSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ToolDef, ToolResult } from '../src/tools/registry';
import { FakeOllama } from './fake-ollama';

// The store opens its database on first use, so it is stubbed before the modules are imported.
const dir = mkdtempSync(join(tmpdir(), 'quail-personal-answers-'));
vi.stubEnv('QUAIL_DATA_DIR', dir);
vi.stubEnv('QUAIL_CONFIG_DIR', join(dir, 'config'));
vi.stubEnv('QUAIL_DB', join(dir, 'quail.db'));
// A fake osascript that prints $FAKE_REMINDERS, with what it is told to put between fields and reminders for each , and ;
// in it. PATH has no folder with the real one.
const printing = `#!/bin/sh\nprintf %s "$FAKE_REMINDERS" | /usr/bin/sed "s/,/$3/g; s/;/$4/g"\n`;
writeFileSync(join(dir, 'osascript'), printing);
chmodSync(join(dir, 'osascript'), 0o755);
vi.stubEnv('PATH', `${dir}:/bin`);
vi.stubEnv('QUAIL_OSASCRIPT_BIN', join(dir, 'osascript'));

const { remindersTool } = await import('../src/apple');
const { DEFAULTS } = await import('../src/config');
const { createSession } = await import('../src/modes');
const store = await import('../src/store/db');
const { macNotesTool, memoryTool, notesTool, todosTool } = await import('../src/tools/personal');
const { toolCtx } = await import('./helpers');

const config = {
  ...structuredClone(DEFAULTS),
  local: { ...DEFAULTS.local, start: false },
  models: { ...DEFAULTS.models, embed: '' },
};
const ctx = toolCtx(dir, config);
const run = async (tool: ToolDef, args: object) => (await tool.run(args as never, ctx as never)) as ToolResult;
const search = (tool: ToolDef, text?: string) => run(tool, { action: 'search', text });

const realPlatform = process.platform;
const pretendPlatform = (platform: NodeJS.Platform) =>
  Object.defineProperty(process, 'platform', { value: platform, configurable: true });

beforeEach(() => {
  for (const table of ['notes', 'todos', 'memories']) store.getDb().exec(`DELETE FROM ${table}`);
});
afterAll(() => vi.unstubAllEnvs());

/** "No notes." for a search without a match, recent notes for one letter, and ten of many without a word (#378). */
describe.each([
  ['notes', notesTool],
  ["the Mac's notes", macNotesTool],
])('a search of %s', (_, tool) => {
  it('says there are none only when there are none', async () => {
    expect((await search(tool)).output).toBe('No notes.');
    expect((await search(tool, 'zebra')).output).toBe('No notes.');
    store.addNote('water the garden');
    store.addNote('plant the tulips');
    const { output, summary, isError } = await search(tool, 'zebra');
    expect(output).toBe('No note matches "zebra". There are 2 notes; leave out text to list the newest.');
    expect(summary).toBe('no match');
    expect(isError).toBeFalsy();
  });

  it('says a single letter cannot be searched for, and shows no notes as if they matched', async () => {
    store.addNote('water the garden');
    for (const text of ['C', '++', ' c ']) {
      const { output, isError } = await search(tool, text);
      expect(isError).toBe(true);
      expect(output).toContain(`"${text.trim()}" can't be searched for`);
      expect(output).toMatch(/two or more letters/);
      expect(output).not.toContain('garden');
    }
  });

  it('says how many more there are than it shows', async () => {
    for (let i = 0; i < 14; i++) store.addNote(`note ${i} about gardening`);
    for (const text of [undefined, '  ', 'gardening']) {
      const lines = (await search(tool, text)).output.split('\n');
      expect(lines).toHaveLength(11);
      expect(lines.at(-1)).toBe('… and 4 more notes. Search with other words to see them.');
    }
    expect((await search(tool, 'gardening')).summary).toBe('14 notes');
    for (let i = 4; i < 14; i++) store.addNote('tulips');
    expect((await search(tool, 'tulips')).output.split('\n')).toHaveLength(10);
  });
});

describe('a search of memory', () => {
  it('says how many more facts there are than it shows', async () => {
    for (let i = 0; i < 25; i++) store.addMemory(`Likes tea number ${i}.`);
    const found = (await search(memoryTool, 'tea')).output.split('\n');
    expect(found).toHaveLength(9);
    expect(found.at(-1)).toBe('… and 17 more memories. Search with other words to see them.');
    const newest = (await search(memoryTool)).output.split('\n');
    expect(newest).toHaveLength(21);
    expect(newest.at(-1)).toMatch(/^… and 5 more memories\./);
  });

  it('says when it shows only the closest past conversations', async () => {
    const { storeEpisode } = await import('../src/memory/episodes');
    const heading = async () => (await search(memoryTool, 'kyoto')).output.split('\n')[0];
    for (let i = 0; i < 4; i++) {
      storeEpisode({
        sessionId: `session${i}`,
        title: `Kyoto ${i}`,
        summary: 'A week in Kyoto.',
        topics: [],
        mode: 'chat',
        cwd: dir,
        at: i,
      });
      expect(await heading()).toBe(i < 3 ? 'Past conversations:' : 'Past conversations, the 3 closest:');
    }
  });

  it('says a single letter cannot be searched for', async () => {
    store.addMemory('Writes C at work.');
    const { output, isError } = await search(memoryTool, 'C');
    expect(isError).toBe(true);
    expect(output).toContain('"C" can\'t be searched for');
  });
});

describe('a blank note, todo, memory or reminder', () => {
  afterEach(() => pretendPlatform(realPlatform));

  it.each([
    ['todo', todosTool, { action: 'add', text: '  ' }],
    ['memory', memoryTool, { action: 'save', text: '  ' }],
    // A zero-width space, joiners and a direction mark: nothing that shows
    ['todo', todosTool, { action: 'add', text: '\u200d\ufeff' }],
    ['memory', memoryTool, { action: 'save', text: '\u200e \u00ad' }],
  ])('is not saved, and the answer says so (%s)', async (kind, tool, args) => {
    pretendPlatform('darwin');
    const { output, isError } = await run(tool as ToolDef, args);
    expect(isError).toBe(true);
    expect(output).toMatch(new RegExp(`^(text|title) is required: a blank ${kind} is not saved\\.`));
    expect(store.searchNotes('')).toEqual([]);
    expect(store.listTodos()).toEqual([]);
    expect(store.allMemories()).toEqual([]);
  });

  it.each<[string, ToolDef, object]>([
    ['note', notesTool as ToolDef, { action: 'add', text: ' \n ' }],
    ['note', notesTool as ToolDef, { action: 'add', text: '\u200b' }],
    ['note', macNotesTool as ToolDef, { action: 'add', text: ' \n ' }],
    ['note', macNotesTool as ToolDef, { action: 'add', text: ' \u200b\u2060\n' }],
    ['reminder', remindersTool as ToolDef, { action: 'add', title: '  ' }],
    ['reminder', remindersTool as ToolDef, { action: 'add', title: '\u200b' }],
  ])('is no act either, where one goes through its row (%s)', (kind, tool, args) => {
    expect(tool.effect?.(args as never, ctx as never)).toEqual({
      problem: expect.stringMatching(`^(text|title) is required: a blank ${kind} is not saved\\.`),
    });
  });
});

describe('reminders', () => {
  beforeEach(() => {
    pretendPlatform('darwin');
    vi.useFakeTimers({ toFake: ['Date'], now: new Date(2026, 11, 24, 11, 29, 40) });
  });
  afterEach(() => {
    pretendPlatform(realPlatform);
    vi.useRealTimers();
  });
  const refusal = (when: string) =>
    remindersTool.refusal?.({ action: 'add', title: 'Call mum', when } as never, ctx as never);

  it.each(['2025-11-20 09:00', '2026-12-24 11:28', '2026-12-24'])('refuses %s, which has passed', async (when) => {
    const { output, isError } = (await refusal(when)) ?? {};
    expect(isError).toBe(true);
    expect(output).toMatch(/has passed, so no reminder was added\. It is now Thu, Dec 24, 2026, 11:29\sAM\./);
  });

  it('takes one for this minute or later', async () => {
    for (const when of ['2026-12-24 11:29', '2027-01-02 09:00']) expect(await refusal(when), when).toBeUndefined();
  });

  describe('in the night the clocks go back', () => {
    const zone = process.env.TZ;
    afterEach(() => vi.stubEnv('TZ', zone));
    // 1:10 AM comes twice on November 1, 2026 in New York: at 05:10 and at 06:10 UTC.
    const at = (utc: string) => {
      vi.stubEnv('TZ', 'America/New_York');
      vi.setSystemTime(new Date(`2026-11-01T${utc}:00Z`));
    };

    it('says that 1:30 AM comes twice when the first one has passed, and which time works', async () => {
      at('06:10');
      const { output, isError } = (await refusal('2026-11-01 01:30')) ?? {};
      expect(isError).toBe(true);
      expect(output).toMatch(
        /1:30\sAM comes twice because the clocks go back, and the Reminders app only takes the first/,
      );
      expect(output).toMatch(/such as Sun, Nov 1, 2026, 2:30\sAM/);
      expect(output).toMatch(/has passed\. No reminder was added\. Give a time after the hour that repeats/);
      expect(await refusal('2026-11-01 02:30')).toBeUndefined();
    });

    it('takes one for the first 1:30 AM, and refuses 1:30 AM once both have passed', async () => {
      at('05:10');
      expect(await refusal('2026-11-01 01:30')).toBeUndefined();
      at('06:40');
      expect((await refusal('2026-11-01 01:30'))?.output).toMatch(/1:30\sAM has passed, so no reminder was added/);
      at('08:00');
      expect((await refusal('2026-11-01 00:30'))?.output).toMatch(/12:30\sAM has passed/);
    });
  });

  it('lists 50 and says how many more are open', async () => {
    vi.stubEnv('FAKE_REMINDERS', Array.from({ length: 57 }, (_, i) => `r${i},Task ${i},Reminders,,`).join(';'));
    const { output, summary } = await run(remindersTool, { action: 'list' });
    expect(output.split('\n')).toHaveLength(51);
    expect(output.split('\n').at(-1)).toBe('… and 7 more reminders');
    expect(summary).toBe('57 open');
  });
});

describe('the open todos chat is given with a message', () => {
  const fake = new FakeOllama();
  beforeAll(() => fake.start());
  afterAll(() => fake.close());

  it.each([
    [10, undefined],
    [13, '… and 3 more todos'],
  ])('are the first 10 of %i, and how many more there are', async (count, more) => {
    for (let i = 0; i < count; i++) store.addTodo(`task ${i}`);
    const session = createSession({
      config: {
        ...config,
        host: fake.host,
        grounding: 'off',
        checkpoints: false,
        models: { ...config.models, chat: 'small', fast: 'small', heavy: '' },
      },
      mode: 'chat',
      cwd: dir,
      model: 'small',
      skills: false,
    });
    for await (const _ of session.run('hi', { signal: ctx.signal, approve: async () => 'yes' })) {
      // The events don't matter here.
    }
    const message = fake.requests.at(-1)!.messages.findLast((m) => m.role === 'user')!.content;
    const todos = message.split('Open todos:\n')[1].split('\n');
    expect(todos.slice(0, 10).every((line: string) => /^- #\d+ task \d+$/.test(line))).toBe(true);
    if (more) expect(todos[10]).toBe(more);
    else expect(message).not.toContain('more todos');
  });
});
