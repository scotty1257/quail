import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { stripVTControlCharacters } from 'node:util';
import { renderToString } from 'ink';
import type { Message } from 'ollama';
import { createElement } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { sessionsCommand } from '../src/cli/sessions';
import {
  clipToWords,
  DESCRIPTION_CHARS,
  DESCRIPTION_READ_CHARS,
  type DescriptionSource,
  describeConversation,
  INSPECT_CHARS,
  inspectConversation,
} from '../src/interaction/describe';
import { inputBlock, untypedBlock } from '../src/interaction/pipedtext';
import type { CommandHost, PickItem } from '../src/interaction/slash';
import { cmdResume } from '../src/interaction/slash/session';
import { storeEpisode } from '../src/memory/episodes';
import * as store from '../src/store/db';
import { digitPick, filterItems, Select } from '../src/ui/components';
import { displayWidth } from '../src/ui/graphemes';

const LONG =
  'Please look at the parser in src/parse.ts and tell me why it drops the last token whenever the input ends without a trailing newline, then fix it and add a test';

/** A source whose user messages are read as an older save stores them: contents without a kind. */
function describeTexts(source: Omit<DescriptionSource, 'userMessages'> & { userMessages?: Iterable<string> }) {
  const { userMessages, ...rest } = source;
  function* rows(texts: Iterable<string>) {
    for (const content of texts) yield { content };
  }
  return describeConversation({ ...rest, ...(userMessages ? { userMessages: rows(userMessages) } : {}) });
}

describe('describeConversation', () => {
  it("is the saved summary's first sentence when there is one", () => {
    expect(
      describeTexts({
        title: 'Lisbon trip',
        summary: 'The user planned four days in Lisbon in May. Flights were booked with TAP.',
        userMessages: ['never read'],
      }),
    ).toBe('The user planned four days in Lisbon in May.');
  });

  it('does not end the sentence inside a number, a version or a file name', () => {
    expect(describeTexts({ summary: 'Moved quail.db to v2.1 and paid 3.50 for it. Then stopped.' })).toBe(
      'Moved quail.db to v2.1 and paid 3.50 for it.',
    );
  });

  it('cuts a long summary sentence on a word boundary, with an ellipsis', () => {
    const out = describeTexts({ summary: `${LONG}. Then more.` }) as string;
    expect(out.length).toBeLessThanOrEqual(DESCRIPTION_CHARS + 1);
    expect(out.endsWith('…')).toBe(true);
    // Every word of the description is a whole word of the source.
    expect(LONG.startsWith(out.slice(0, -1))).toBe(true);
    expect(LONG[out.length - 1]).toBe(' ');
  });

  it('falls back to the start of the first message the user typed, on one line', () => {
    const out = describeTexts({ title: 'Renamed by hand', userMessages: [`${LONG}\n\nand a second paragraph`] });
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
    expect(describeTexts({ userMessages: messages() })).toMatch(/^Please look at the parser/);
    expect(read).toHaveLength(3);
  });

  it('skips a message stored as a harness message, whatever its text', () => {
    const userMessages = [
      { content: 'Run the checks again', kind: 'harness' },
      { content: LONG, kind: 'owner' },
    ];
    expect(describeConversation({ userMessages })).toMatch(/^Please look at the parser/);
  });

  it('never reads the messages when a summary describes the conversation', () => {
    const messages = {
      [Symbol.iterator]() {
        throw new Error('the messages were read');
      },
    } as Iterable<string>;
    expect(describeTexts({ summary: 'Planned a trip.', userMessages: messages })).toBe('Planned a trip.');
  });

  it("drops the context quail added and the attachments' placeholders", () => {
    const content = [
      '<context>\ntime: now\n</context>',
      '',
      `What is in [image: shot.png] and in [pasted #2 · 40 lines] that explains why the build of the desktop app fails on a clean checkout of main?`,
      '',
      '<attached_files>\n<file path="a.ts">x</file>\n</attached_files>',
    ].join('\n');
    const out = describeTexts({ title: 'Build failure', userMessages: [content] }) as string;
    // An attachment is named for what it is: taking its placeholder out would leave "What is in and in that".
    expect(out).toMatch(/^What is in an image and in pasted text that explains why the build/);
    expect(out).not.toMatch(/context|attached_files|image:|pasted #|\[/);
  });

  describe('when text was piped in', () => {
    const LETTER = 'Dear Ann,\nI am allergic to peanuts.';
    const alone = { content: LETTER, ownWords: untypedBlock(LETTER) };
    const typed = (words: string) => {
      const ownWords = `${words}${inputBlock(LETTER)}`;
      return { content: `<context>\nnow\n</context>\n\n${ownWords}`, ownWords };
    };

    it('is the words that were typed', () => {
      expect(describeConversation({ title: 'Renamed', userMessages: [typed('summarise this')] })).toBe(
        'summarise this',
      );
      const older = { content: typed('summarise this').content };
      expect(describeConversation({ title: 'Renamed', userMessages: [older] })).toBe('summarise this');
      const later = [alone, { content: 'what does Bob want?', ownWords: 'what does Bob want?' }];
      expect(describeConversation({ title: 'Renamed', userMessages: later })).toBe('what does Bob want?');
    });

    it('says so when nothing was typed, or no more than the title has', () => {
      expect(describeConversation({ title: null, userMessages: [alone] })).toBe('Piped text');
      expect(describeConversation({ title: 'summarise this', userMessages: [typed('summarise this')] })).toBe(
        'Piped text',
      );
    });
  });

  it('says nothing when the first message only repeats the title', () => {
    expect(describeTexts({ title: 'How do I reverse a list?', userMessages: ['How do I  reverse a list?'] })).toBe(
      undefined,
    );
    expect(describeTexts({ title: null, userMessages: [] })).toBe(undefined);
    // A message that is only an attachment has no words to describe the conversation by.
    expect(describeTexts({ title: 'x', userMessages: ['[image: a.png]'] })).toBe(undefined);
  });

  describe('under a title that is the start of the same message', () => {
    const typed =
      'Why is the parser dropping the last token whenever the input ends without a trailing newline? Fix it and add a test';

    it('carries on where the title stops, from the start of the word it was cut in', () => {
      // A title is the first 70 characters of the first message, so it can stop inside a word, as here in "without".
      const title = typed.slice(0, typed.indexOf('without') + 4);
      expect(describeTexts({ title, userMessages: [typed] })).toBe(
        '… without a trailing newline? Fix it and add a test',
      );
    });

    it('carries on from the next word when the title stops between words', () => {
      const title = 'Why is the parser dropping the last token';
      expect(describeTexts({ title, userMessages: [typed] })).toBe(
        '… whenever the input ends without a trailing newline? Fix it and add a test',
      );
      // The context quail put in front of the words is not part of the comparison.
      expect(describeTexts({ title, userMessages: [`<context>\nnow\n</context>\n\n${typed}`] })).toMatch(
        /^… whenever the input/,
      );
    });

    it('shows nothing when nothing is left to add', () => {
      expect(describeTexts({ title: typed.slice(0, 70), userMessages: [typed.slice(0, 70)] })).toBe(undefined);
      // Only an attachment or a question mark is left: neither says what the conversation is about.
      expect(describeTexts({ title: 'Compare these', userMessages: ['Compare these [image: a.png]'] })).toBe(undefined);
      expect(describeTexts({ title: 'Thanks', userMessages: ['Thanks!'] })).toBe(undefined);
    });

    it('names an attachment the title stopped inside, instead of printing the end of its placeholder', () => {
      const message = 'Look at [image: screenshot-of-the-page.png] and say what is wrong with the layout';
      expect(describeTexts({ title: 'Look at [image: screensh', userMessages: [message] })).toBe(
        '… an image and say what is wrong with the layout',
      );
    });

    it('cuts a long continuation like any description', () => {
      const out = describeTexts({ title: LONG.slice(0, 70), userMessages: [`${LONG}, ${LONG}`] }) as string;
      expect(out.startsWith('… ')).toBe(true);
      expect(out.endsWith('…')).toBe(true);
      expect(out.length).toBeLessThanOrEqual(DESCRIPTION_CHARS + 3);
      expect(out).not.toMatch(/Please look at the parser in src/);
    });

    it('starts from the beginning under a title the owner wrote', () => {
      expect(describeTexts({ title: 'Parser bug', userMessages: [typed] })).toMatch(/^Why is the parser/);
    });
  });

  describe("the summary's first sentence", () => {
    const first = (summary: string) => describeTexts({ summary });

    it('does not stop at an abbreviation or an initial', () => {
      expect(first('The U.S. Senate voted on the bill in March. Then it adjourned.')).toBe(
        'The U.S. Senate voted on the bill in March.',
      );
      expect(first('Dr. Okafor explained the dosage to the user. More followed.')).toBe(
        'Dr. Okafor explained the dosage to the user.',
      );
      expect(first('The user asked about St. Petersburg vs. Moscow for a week. They chose one.')).toBe(
        'The user asked about St. Petersburg vs. Moscow for a week.',
      );
      expect(first('J. R. Hartley wrote a book about fly fishing. It sold.')).toBe(
        'J. R. Hartley wrote a book about fly fishing.',
      );
    });

    it('takes the next sentence too when the first says too little to describe anything', () => {
      expect(first('Done. The parser now reads to the end of the input. More was said.')).toBe(
        'Done. The parser now reads to the end of the input.',
      );
      // A summary that is one short sentence is still shown whole.
      expect(first('Planned a trip.')).toBe('Planned a trip.');
    });
  });

  describe('a message of many megabytes', () => {
    /** The quickest of three runs, in ms: a busy machine slows one run, not all three. */
    const quickest = (run: () => void) =>
      Math.min(
        ...[0, 1, 2].map(() => {
          const start = performance.now();
          run();
          return performance.now() - start;
        }),
      );

    it('is cut without reading it all: the time does not grow with the message', () => {
      const pasted = 'A'.repeat(20_000_000);
      expect(clipToWords(pasted, 120)).toBe(`${'A'.repeat(120)}…`);
      // Spreading 20 MB into code points took about 290 ms; a bounded cut takes microseconds.
      expect(quickest(() => clipToWords(pasted, 120))).toBeLessThan(60);
      const spaced = `Summarise this log for me ${'lorem ipsum dolor '.repeat(1_200_000)}`;
      expect(describeTexts({ userMessages: [spaced] })).toMatch(/^Summarise this log for me lorem/);
      expect(quickest(() => describeTexts({ title: 'Log', userMessages: [spaced] }))).toBeLessThan(60);
    });

    it('still cuts between whole characters', () => {
      expect(clipToWords('😀'.repeat(500), 10)).toBe(`${'😀'.repeat(10)}…`);
    });

    it('looks only at the start of a message: words past DESCRIPTION_READ_CHARS are never reached', () => {
      const far = `${'x'.repeat(DESCRIPTION_READ_CHARS)} and the words out here`;
      expect(describeTexts({ userMessages: [far] })).not.toMatch(/out here/);
      // What quail attached after the words has lost its closing tag to the cut, and is still left out.
      const attached = `Read this file\n\n<attached_files>\n${'y'.repeat(DESCRIPTION_READ_CHARS)}\n</attached_files>`;
      expect(describeTexts({ title: 'Renamed', userMessages: [attached] })).toBe('Read this file');
      // A block in front of the words that runs past the cut hides them: there is no description, not the block's text.
      const buried = `<api_reference>\n${'z'.repeat(DESCRIPTION_READ_CHARS)}\n</api_reference>\n\nWhat does it say?`;
      expect(describeTexts({ title: 'Renamed', userMessages: [buried] })).toBe(undefined);
    });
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

  it('passes over a message whose content is not text, as a damaged row can hold', () => {
    const damaged = [
      { role: 'user', content: null },
      { role: 'assistant', content: [{ type: 'text', text: 'not how quail saves it' }] },
      { role: 'user', content: 'What is left to read?' },
      { role: 'assistant' },
    ] as unknown as { role: string; content: string }[];
    expect(inspectConversation(damaged)).toEqual({
      messages: 1,
      first: 'What is left to read?',
      last: { role: 'user', text: 'What is left to read?' },
    });
  });

  it('gives the words typed for piped text, or says that it was piped in', () => {
    const letter = 'Dear Ann, I am allergic to peanuts.';
    const ownWords = `summarise this${inputBlock(letter)}`;
    const typed = { role: 'user', content: ownWords, ownWords };
    const alone = { role: 'user', content: letter, ownWords: untypedBlock(letter) };
    expect(inspectConversation([typed])).toMatchObject({ messages: 1, first: 'summarise this' });
    expect(inspectConversation([alone])).toEqual({
      messages: 1,
      first: 'Piped text',
      last: { role: 'user', text: 'Piped text' },
    });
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

  it('never shows the text that was piped in, nor the tags around it', async () => {
    const letter = 'Dear Ann, I am allergic to peanuts.';
    const messages = (content: string, ownWords: string) => [
      { role: 'user', kind: 'owner', content, ownWords } as Message,
    ];
    const block = `summarise this${inputBlock(letter)}`;
    const session = { mode: 'chat', model: 'm', cwd: '/p/site' };
    store.saveSession({ ...session, id: 's-typed', title: 'summarise this' }, messages(block, block));
    store.saveSession({ ...session, id: 's-alone', title: null }, messages(letter, untypedBlock(letter)));
    const rows = store.describeSessions(store.listSessions(undefined, 10));
    expect(rows.map((r) => r.description)).toEqual(['Piped text', 'Piped text']);
    // A search still finds what is in the text, by its own words and not by the tags quail put round it.
    const found = (await store.searchSessions('dear ann')).map((r) => [r.id, r.snippet]);
    expect(Object.fromEntries(found)).toEqual({ 's-typed': `summarise this ${letter}`, 's-alone': letter });
    expect(await store.searchSessions('input')).toEqual([]);
  });

  it('lists a conversation whose saved messages are damaged, and says so in place of a description', () => {
    save('s-bad', 'Damaged', ['hello']);
    save('s-bad-episode', 'Damaged too', ['hello']);
    // An episode written before the damage does not describe it now: what matters about the row is that it is lost.
    episode('s-bad-episode', 'It was summarised before the damage.');
    store.getDb().prepare(`UPDATE sessions SET messages = '[{"role":"user","content":"cut of'`).run();
    const rows = store.describeSessions(store.listSessions(undefined, 10));
    expect(rows.map((r) => [r.id, r.description]).sort()).toEqual([
      ['s-bad', 'Its saved messages are damaged and cannot be read.'],
      ['s-bad-episode', 'Its saved messages are damaged and cannot be read.'],
    ]);
  });

  it('reads only the start of a first message that is megabytes long', () => {
    save('s-huge', 'Renamed', [`Summarise this log for me ${'lorem ipsum dolor '.repeat(300_000)}`]);
    const contents: unknown[] = [];
    const db = store.getDb();
    const prepare = db.prepare.bind(db);
    vi.spyOn(db, 'prepare').mockImplementation((sql: string) => {
      const statement = prepare(sql);
      const get = statement.get.bind(statement) as (...args: unknown[]) => Record<string, unknown> | undefined;
      statement.get = ((...args: unknown[]) => {
        const row = get(...args);
        if (row && 'content' in row) contents.push(row.content);
        return row;
      }) as typeof statement.get;
      return statement;
    });
    const [row] = store.describeSessions(store.listSessions(undefined, 10));
    expect(row.description).toMatch(/^Summarise this log for me lorem/);
    expect(contents).toHaveLength(1);
    expect((contents[0] as string).length).toBeLessThanOrEqual(DESCRIPTION_READ_CHARS);
  });

  it('does not describe a conversation that holds a message whose content is not text: it is damaged', () => {
    save('s-odd', 'Odd', ['hello']);
    store
      .getDb()
      .prepare(`UPDATE sessions SET messages = ? WHERE id = 's-odd'`)
      .run(
        JSON.stringify([
          { role: 'user', content: [{ type: 'text', text: 'an array' }] },
          { role: 'user', content: null },
          { role: 'user', content: 'What was actually typed here?' },
        ]),
      );
    // Continuing it is refused, so the list does not describe it as if it could be carried on.
    expect(store.describeSessions(store.listSessions(undefined, 10))[0].description).toBe(
      'Its saved messages are damaged and cannot be read.',
    );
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

    it('measures that width in columns: a Japanese sentence takes two for each character', () => {
      save('dddd4444', 'Tokyo', ['hi']);
      episode(
        'dddd4444',
        '東京への四日間の旅行を計画し、航空券とホテルを比較して予約した。そのあと美術館の予定も決めた。',
      );
      Object.defineProperty(process.stdout, 'columns', { value: 60, configurable: true });
      const lines = printed();
      delete (process.stdout as { columns?: number }).columns;
      const under = lines[lines.findIndex((l) => l.includes('dddd4444')) + 1];
      expect(under.trim()).toMatch(/^東京への四日間.*…$/);
      expect(displayWidth(under)).toBeLessThanOrEqual(60);
      // It uses the room there is: no more than one wide character short of the edge.
      expect(displayWidth(under)).toBeGreaterThanOrEqual(58);
    });
  });

  describe('a search with a damaged conversation saved', () => {
    const damage = (id: string, messages: string) =>
      store.getDb().prepare('UPDATE sessions SET messages = ? WHERE id = ?').run(messages, id);
    beforeEach(() => {
      save('aaaa1111', 'Lisbon', ['flights to lisbon']);
      save('bbbb2222', 'Lost notes', ['hi']);
      damage('bbbb2222', '[{"role":"user","content":"flights cut of');
      save('cccc3333', 'Wrong shape', ['hi']);
      damage('cccc3333', '{"role":"user","content":"flights"}');
      save('dddd4444', 'Porto', ['trains to porto']);
    });

    it('quail sessions search prints the conversations that match', async () => {
      const lines: string[] = [];
      vi.spyOn(console, 'log').mockImplementation((line = '') => void lines.push(String(line)));
      await sessionsCommand({} as never, { rest: ['search', 'flights'] } as never);
      await sessionsCommand({} as never, { rest: ['search', 'lost', 'notes'] } as never);
      const rows = lines.map(stripVTControlCharacters).filter((l) => /^ {2}[a-d]{4}\d{4} /.test(l));
      expect(rows.map((l) => l.trim().slice(0, 8))).toEqual(['aaaa1111', 'bbbb2222']);
    });

    it('quail sessions list says under each damaged conversation that it is damaged', () => {
      const lines: string[] = [];
      vi.spyOn(console, 'log').mockImplementation((line = '') => void lines.push(String(line)));
      sessionsCommand({} as never, { rest: ['list'] } as never);
      const printed = lines.map(stripVTControlCharacters);
      const under = (id: string) => printed[printed.findIndex((l) => l.includes(id)) + 1].trim();
      expect(under('bbbb2222')).toBe('Its saved messages are damaged and cannot be read.');
      expect(under('cccc3333')).toBe('Its saved messages are damaged and cannot be read.');
      expect(under('aaaa1111')).toBe('flights to lisbon');
    });

    it('/resume and /sessions <words> say it on the damaged row of the picker', async () => {
      const details = async (cmd: string, arg: string) => {
        const pick = vi.fn(async () => undefined);
        const host = {
          session: () => ({ id: 'current', mode: 'chat' }),
          busy: () => false,
          notice: vi.fn(),
          pick,
        } as unknown as CommandHost;
        await cmdResume({ host, cmd, args: arg, arg, rest: arg ? arg.split(' ') : [] });
        const { items } = (pick.mock.calls[0] as unknown as [{ items: PickItem[] }])[0];
        return Object.fromEntries(items.map((i) => [i.value, i.detail]));
      };
      expect(await details('/resume', '')).toEqual({
        aaaa1111: 'flights to lisbon',
        bbbb2222: 'Its saved messages are damaged and cannot be read.',
        cccc3333: 'Its saved messages are damaged and cannot be read.',
        dddd4444: 'trains to porto',
      });
      expect(await details('/sessions', 'lost notes')).toEqual({
        bbbb2222: 'Its saved messages are damaged and cannot be read.',
      });
    });

    it('/sessions <words> lists the conversations that match', async () => {
      const picked = async (arg: string) => {
        const pick = vi.fn(async () => undefined);
        const notice = vi.fn();
        const host = {
          session: () => ({ id: 'current', mode: 'chat' }),
          busy: () => false,
          notice,
          pick,
        } as unknown as CommandHost;
        await cmdResume({ host, cmd: '/sessions', args: arg, arg, rest: arg.split(' ') });
        expect(notice).not.toHaveBeenCalled();
        return (pick.mock.calls[0] as unknown as [{ items: PickItem[] }])[0].items.map((i) => i.value);
      };
      expect(await picked('flights')).toEqual(['aaaa1111']);
      expect(await picked('lost notes')).toEqual(['bbbb2222']);
    });
  });

  describe('a search that finds words in the messages', () => {
    const said = `${'We went on about other things. '.repeat(8)}Then the tram to Belém came.`;
    beforeEach(() => {
      save('aaaa1111', 'Plans', [LONG, said]);
      episode('aaaa1111', 'The user planned four days away. Flights were booked.');
    });

    it('quail sessions search shows them under the title, within the width of the terminal', async () => {
      const lines: string[] = [];
      vi.spyOn(console, 'log').mockImplementation((line = '') => void lines.push(String(line)));
      Object.defineProperty(process.stdout, 'columns', { value: 60, configurable: true });
      await sessionsCommand({} as never, { rest: ['search', 'tram'] } as never);
      delete (process.stdout as { columns?: number }).columns;
      const under = stripVTControlCharacters(lines[lines.findIndex((l) => l.includes('aaaa1111')) + 1]);
      expect(under).toContain('Then the tram to');
      expect(under.length).toBeLessThanOrEqual(60);
    });

    it('/sessions <words> shows them in the picker, and its list without a search shows the description', async () => {
      const shown = async (arg: string) => {
        const pick = vi.fn(async () => undefined);
        const host = {
          session: () => ({ id: 'current', mode: 'chat' }),
          busy: () => false,
          notice: vi.fn(),
          pick,
        } as unknown as CommandHost;
        await cmdResume({ host, cmd: '/sessions', args: arg, arg, rest: arg ? [arg] : [] });
        const { items } = (pick.mock.calls[0] as unknown as [{ items: PickItem[] }])[0];
        const picker = createElement(Select<string>, { title: 'Resume', items, onSelect() {}, onCancel() {} });
        return renderToString(picker, { columns: 60 });
      };
      expect(await shown('tram')).toContain('Then the tram to');
      expect(await shown('')).toContain('The user planned four days away.');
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
        busy: () => false,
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

describe('picking a row by its digit', () => {
  // Rows with a detail are two lines tall, so the picker shows six of them at a time.
  const six = { filter: '', offset: 0, visible: 6, count: 20 };

  it('picks a row that is on screen', () => {
    expect(digitPick('1', six)).toBe(0);
    expect(digitPick('6', six)).toBe(5);
  });

  it('does not pick a row the window is not showing', () => {
    expect(digitPick('7', six)).toBeUndefined();
    expect(digitPick('8', six)).toBeUndefined();
    // Scrolled down by three, rows 4 to 9 are the ones shown.
    const scrolled = { ...six, offset: 3 };
    expect(digitPick('8', scrolled)).toBe(7);
    expect(digitPick('3', scrolled)).toBeUndefined();
  });

  it('picks nothing past the end of the list, while a filter is typed, or for another key', () => {
    expect(digitPick('5', { filter: '', offset: 0, visible: 12, count: 3 })).toBeUndefined();
    expect(digitPick('2', { ...six, filter: 'lis' })).toBeUndefined();
    expect(digitPick('0', six)).toBeUndefined();
    expect(digitPick('a', six)).toBeUndefined();
    expect(digitPick('12', six)).toBeUndefined();
  });

  it('numbers only the rows a digit can reach', () => {
    const many = Array.from({ length: 20 }, (_, n) => ({ label: `Row ${n + 1}`, value: n, detail: `About ${n + 1}` }));
    const out = renderToString(
      createElement(Select<number>, { title: 'Resume a session', items: many, onSelect() {}, onCancel() {} }),
      { columns: 80 },
    );
    expect(out).toContain('6. Row 6');
    expect(out).not.toContain('Row 7');
  });
});
