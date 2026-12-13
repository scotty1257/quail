import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { stripVTControlCharacters } from 'node:util';
import { renderToString } from 'ink';
import { createElement } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { sessionsCommand } from '../src/cli/sessions';
import {
  DESCRIPTION_CHARS,
  describeConversation,
  INSPECT_CHARS,
  inspectConversation,
} from '../src/interaction/describe';
import type { CommandHost, PickItem } from '../src/interaction/slash';
import { cmdResume } from '../src/interaction/slash/session';
import { storeEpisode } from '../src/memory/episodes';
import * as store from '../src/store/db';
import { filterItems, Select } from '../src/ui/components';

const LONG =
  'Please look at the parser in src/parse.ts and tell me why it drops the last token whenever the input ends without a trailing newline, then fix it and add a test';

describe('describeConversation', () => {
  it("is the saved summary's first sentence when there is one", () => {
    expect(
      describeConversation({
        title: 'Lisbon trip',
        summary: 'The user planned four days in Lisbon in May. Flights were booked with TAP.',
        userMessages: ['never read'],
      }),
    ).toBe('The user planned four days in Lisbon in May.');
  });

  it('does not end the sentence inside a number, a version or a file name', () => {
    expect(describeConversation({ summary: 'Moved quail.db to v2.1 and paid 3.50 for it. Then stopped.' })).toBe(
      'Moved quail.db to v2.1 and paid 3.50 for it.',
    );
  });

  it('cuts a long summary sentence on a word boundary, with an ellipsis', () => {
    const out = describeConversation({ summary: `${LONG}. Then more.` }) as string;
    expect(out.length).toBeLessThanOrEqual(DESCRIPTION_CHARS + 1);
    expect(out.endsWith('…')).toBe(true);
    // Every word of the description is a whole word of the source.
    expect(LONG.startsWith(out.slice(0, -1))).toBe(true);
    expect(LONG[out.length - 1]).toBe(' ');
  });

  it('falls back to the start of the first message the user typed, on one line', () => {
    const out = describeConversation({ title: 'Renamed by hand', userMessages: [`${LONG}\n\nand a second paragraph`] });
    expect(out).toMatch(/^Please look at the parser in src\/parse\.ts/);
    expect(out).not.toContain('\n');
    expect((out as string).length).toBeLessThanOrEqual(DESCRIPTION_CHARS + 1);
  });

  it('skips harness messages, and reads no further than the first message that has words', () => {
    const read: string[] = [];
    function* messages() {
      for (const m of ['[plan approved] Go ahead.', '[automatic check] npm test failed', LONG, 'a later message']) {
        read.push(m);
        yield m;
      }
    }
    expect(describeConversation({ userMessages: messages() })).toMatch(/^Please look at the parser/);
    expect(read).toHaveLength(3);
  });

  it('never reads the messages when a summary describes the conversation', () => {
    const messages = {
      [Symbol.iterator]() {
        throw new Error('the messages were read');
      },
    } as Iterable<string>;
    expect(describeConversation({ summary: 'Planned a trip.', userMessages: messages })).toBe('Planned a trip.');
  });

  it("drops the context quail added and the attachments' placeholders", () => {
    const content = [
      '<context>\ntime: now\n</context>',
      '',
      `What is in [image: shot.png] and in [pasted #2 · 40 lines] that explains why the build of the desktop app fails on a clean checkout of main?`,
      '',
      '<attached_files>\n<file path="a.ts">x</file>\n</attached_files>',
    ].join('\n');
    const out = describeConversation({ title: 'Build failure', userMessages: [content] }) as string;
    expect(out).toMatch(/^What is in and in that explains why the build/);
    expect(out).not.toMatch(/context|attached_files|image:|pasted/);
  });

  it('says nothing when the first message only repeats the title', () => {
    expect(
      describeConversation({ title: 'How do I reverse a list?', userMessages: ['How do I  reverse a list?'] }),
    ).toBe(undefined);
    // A title is the first 70 characters of the first message: a longer message still adds to it.
    expect(describeConversation({ title: LONG.slice(0, 70), userMessages: [LONG] })).toMatch(/whenever the input/);
    expect(describeConversation({ title: null, userMessages: [] })).toBe(undefined);
    expect(describeConversation({ title: 'x', userMessages: ['[image: a.png]'] })).toBe(undefined);
  });
});

describe('inspectConversation', () => {
  const messages = [
    { role: 'system', content: 'You are quail.' },
    { role: 'user', content: '<context>\nnow\n</context>\n\nWhy does the parser drop the last token?' },
    { role: 'assistant', content: '' },
    { role: 'tool', content: 'file contents' },
    { role: 'assistant', content: 'It stops at the final newline.' },
    { role: 'user', content: '[automatic check] npm test failed' },
    { role: 'assistant', content: 'Fixed: the loop now runs to the end of the input.' },
  ];

  it('counts what a reader sees, and gives the first thing typed and the last thing said', () => {
    expect(inspectConversation(messages)).toEqual({
      messages: 3,
      first: 'Why does the parser drop the last token?',
      last: { role: 'assistant', text: 'Fixed: the loop now runs to the end of the input.' },
    });
  });

  it('cuts a long message, so a pasted file is not sent to be glanced at', () => {
    const long = `${'word '.repeat(400)}end`;
    const out = inspectConversation([{ role: 'user', content: long }]);
    expect(out.messages).toBe(1);
    expect((out.first as string).length).toBeLessThanOrEqual(INSPECT_CHARS + 1);
    expect(out.first).toMatch(/word…$/);
    expect(out.last).toEqual({ role: 'user', text: out.first });
  });

  it('has neither message for a conversation with nothing to read', () => {
    expect(inspectConversation([{ role: 'user', content: '[continue]' }])).toEqual({ messages: 0 });
    expect(inspectConversation([])).toEqual({ messages: 0 });
  });
});

describe('describeSessions', () => {
  beforeEach(() => {
    vi.stubEnv('QUAIL_DB', join(mkdtempSync(join(tmpdir(), 'quail-describe-')), 'q.db'));
    store.closeDb();
  });
  afterEach(() => {
    store.closeDb();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  const save = (id: string, title: string, contents: string[]) =>
    store.saveSession(
      { id, mode: 'chat', model: 'm', title, cwd: '/p/site' },
      contents.flatMap((content) => [
        { role: 'user', content },
        { role: 'assistant', content: 'An answer.' },
      ]),
    );
  const episode = (sessionId: string, summary: string) =>
    storeEpisode({ sessionId, title: 't', summary, topics: [], mode: 'chat', cwd: '/p/site', at: 1 });

  it('describes each listed row from its episode, or else from its first typed message', () => {
    save('s-episode', 'Lisbon', ['hi']);
    episode('s-episode', 'The user planned four days in Lisbon. Flights were booked.');
    save('s-first', 'Parser', ['[plan approved] Go ahead.', `<context>\nnow\n</context>\n\n${LONG}`]);
    save('s-same', 'hello there', ['hello there']);
    const rows = store.describeSessions(store.listSessions(undefined, 10));
    const described = Object.fromEntries(rows.map((r) => [r.id, r.description]));
    expect(described['s-episode']).toBe('The user planned four days in Lisbon.');
    expect(described['s-first']).toMatch(/^Please look at the parser/);
    expect(described['s-same']).toBeUndefined();
    expect('description' in (rows.find((r) => r.id === 's-same') as object)).toBe(false);
    expect(rows.find((r) => r.id === 's-first')).toMatchObject({ mode: 'chat', title: 'Parser', cwd: '/p/site' });
  });

  it('lists a conversation whose saved messages are damaged, without a description', () => {
    save('s-bad', 'Damaged', ['hello']);
    save('s-bad-episode', 'Damaged too', ['hello']);
    episode('s-bad-episode', 'It was summarised before the damage.');
    store.getDb().prepare(`UPDATE sessions SET messages = '[{"role":"user","content":"cut of'`).run();
    const rows = store.describeSessions(store.listSessions(undefined, 10));
    expect(rows.map((r) => [r.id, r.description]).sort()).toEqual([
      ['s-bad', undefined],
      ['s-bad-episode', 'It was summarised before the damage.'],
    ]);
  });

  it('finds each row by its id and reads one message from it, never a scan of every conversation', () => {
    save('s1', 'One', [LONG]);
    save('s2', 'Two', ['hi']);
    episode('s2', 'It has an episode.');
    const listed = store.listSessions(undefined, 10);
    const plans: string[] = [];
    const db = store.getDb();
    const prepare = db.prepare.bind(db);
    vi.spyOn(db, 'prepare').mockImplementation((sql: string) => {
      for (const row of prepare(`EXPLAIN QUERY PLAN ${sql}`).all() as { detail: string }[]) plans.push(row.detail);
      return prepare(sql);
    });
    expect(store.describeSessions(listed).map((r) => r.description)).not.toContain(undefined);
    const onSessions = plans.filter((p) => /\b(sessions|episodes|s)\b/.test(p));
    expect(onSessions.length).toBeGreaterThan(0);
    for (const plan of onSessions) expect(plan).toMatch(/^SEARCH .* USING .*INDEX/);
  });

  describe('quail sessions list', () => {
    const printed = () => {
      const lines: string[] = [];
      vi.spyOn(console, 'log').mockImplementation((line = '') => void lines.push(String(line)));
      sessionsCommand({} as never, { rest: ['list'] } as never);
      return lines.map(stripVTControlCharacters);
    };

    it('prints the description on its own line under the title it belongs to', () => {
      save('aaaa1111', 'Lisbon', ['hi']);
      episode('aaaa1111', 'The user planned four days in Lisbon. Flights were booked.');
      save('bbbb2222', 'hello there', ['hello there']);
      const lines = printed();
      const row = lines.findIndex((l) => l.includes('aaaa1111'));
      expect(lines[row]).toContain('Lisbon');
      expect(lines[row + 1].trim()).toBe('The user planned four days in Lisbon.');
      // It starts under the title, not under the id.
      expect(lines[row + 1].search(/\S/)).toBe(lines[row].indexOf('Lisbon'));
      // A row with nothing to add has no second line.
      const plain = lines.findIndex((l) => l.includes('bbbb2222'));
      expect(lines[plain + 1]).not.toMatch(/^\s+hello/);
    });

    it('keeps the description to the width of the terminal', () => {
      save('cccc3333', 'Parser', [LONG]);
      // Not a terminal under vitest, so there is no width to spy on: give it one for this test.
      Object.defineProperty(process.stdout, 'columns', { value: 70, configurable: true });
      const lines = printed();
      delete (process.stdout as { columns?: number }).columns;
      const under = lines[lines.findIndex((l) => l.includes('cccc3333')) + 1];
      expect(under.length).toBeLessThanOrEqual(70);
      expect(under.trim()).toMatch(/^Please look at the parser.*…$/);
    });
  });

  describe('/sessions and /resume', () => {
    it("carry each conversation's description to the picker", async () => {
      save('s-episode', 'Lisbon', ['hi']);
      episode('s-episode', 'The user planned four days in Lisbon. Flights were booked.');
      save('s-same', 'hello there', ['hello there']);
      const pick = vi.fn(async () => undefined);
      const host = {
        session: () => ({ id: 'current', mode: 'chat' }),
        notice: vi.fn(),
        pick,
      } as unknown as CommandHost;
      await cmdResume({ host, cmd: '/sessions', args: '', arg: '', rest: [] });
      const items = (pick.mock.calls[0] as unknown as [{ items: PickItem[] }])[0].items;
      expect(items.find((i) => i.label === 'Lisbon')?.detail).toBe('The user planned four days in Lisbon.');
      expect(items.find((i) => i.label === 'hello there')?.detail).toBeUndefined();
    });
  });
});

describe('a picker row with a detail', () => {
  const items = [
    { label: 'Lisbon', value: 'a', hint: 'chat · 2h ago', detail: 'The user planned four days in Lisbon.' },
    { label: 'Parser', value: 'b', hint: 'code · 1d ago' },
  ];

  it('shows the detail on the line under its label', () => {
    const out = renderToString(
      createElement(Select<string>, { title: 'Resume a session', items, onSelect() {}, onCancel() {} }),
      { columns: 100 },
    );
    const lines = out.split('\n');
    const row = lines.findIndex((l) => l.includes('Lisbon') && l.includes('chat'));
    expect(lines[row + 1]).toContain('The user planned four days in Lisbon.');
    expect(lines[row + 1]).not.toContain('Parser');
    // It starts under the label, past the arrow and the number.
    expect(lines[row + 1].indexOf('The user')).toBe(lines[row].indexOf('Lisbon'));
    expect(lines[row + 2]).toContain('Parser');
  });

  it('cuts a detail that is wider than the terminal instead of wrapping it', () => {
    const wide = [{ label: 'Parser', value: 'b', detail: LONG }];
    const out = renderToString(
      createElement(Select<string>, { title: 'Resume a session', items: wide, onSelect() {}, onCancel() {} }),
      { columns: 60 },
    );
    expect(out.split('\n').filter((l) => /Please look|trailing newline/.test(l))).toHaveLength(1);
  });

  it('is found by a word of its detail', () => {
    expect(filterItems(items, 'lisbon four').map((i) => i.value)).toEqual(['a']);
  });
});
