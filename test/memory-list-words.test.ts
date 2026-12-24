import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { shownInTerminal, shownOnPage } from './markdown-words';

/*
 * The lists of /memory are Markdown, and a memory's words in them are not: whatever a memory says is shown as it was
 * saved, in the terminal and by `quail memory` (src/ui/markdown.ts) and on the page (web/src/markdown.tsx).
 */

vi.mock('../src/llm/client', () => ({ embed: vi.fn(), listModels: async () => [], complete: vi.fn() }));

const { DEFAULTS } = await import('../src/config');
const store = await import('../src/store/db');
const journal = await import('../src/store/memory');
const { linkEntities } = await import('../src/memory/classify');
const { storeEpisode } = await import('../src/memory/episodes');
const { storeProfile } = await import('../src/memory/profile');
const { runMemoryCommand } = await import('../src/memory/commands');

const run = async (...args: string[]) => (await runMemoryCommand(structuredClone(DEFAULTS), args)).markdown ?? '';

const WORDS = [
  'Likes *green* tea and **strong** coffee',
  'Calls the file _notes_ or __init__.py, never snake_case',
  'Types `npm test`, and ``` before code',
  'Writes <b>bold</b> and <!-- notes -->',
  'Reads &amp; and &lt; as they are, R&D too',
  'Keeps [x](y), ![x](y), [x][y], [ ] and [1]',
  '# is the first key of the code',
  '- is how lists start',
  '+ and > start a line too',
  '1. is the first step',
  '2) is the second',
  'First line\nsecond line',
  'First line\n\n- third line\n===\n:--',
  'Splits with a | b\n| - | - |',
  'Pays $x$ or $5 and $10, never \\(x\\) or \\[y\\]',
  'Stores things in C:\\temp\\',
  'Strikes ~~this~~ and ~that~',
];

beforeEach(() => {
  vi.stubEnv('QUAIL_DEVICE', 'here');
  store.closeDb();
  store.getDb(join(mkdtempSync(join(tmpdir(), 'quail-memwords-')), 'quail.db'));
});

describe.each([
  ['the terminal and quail memory', shownInTerminal],
  ['the page', shownOnPage],
])('a memory in a list, in %s', (_, shown) => {
  const flat = (text: string) => text.replace(/\s+/g, ' ');
  const longestWord = (text: string) => text.split(/\W+/).reduce((a, b) => (b.length > a.length ? b : a));

  it.each(WORDS)('shows as it was saved: %j', async (text) => {
    const r = journal.addRecord({ text, source: 'user' });
    expect(shown(await run())).toContain(`${flat(text)} #1`);
    expect(shown(await run('search', longestWord(text)))).toContain(`${flat(text)} #1`);
    journal.editRecord(r.uid, 'Changed.');
    expect(shown(await run('history', '1'))).toContain(`added: ${flat(text)}`);
  });

  it('shows the device, the past conversations, the people and the profile as they are, too', async () => {
    vi.stubEnv('QUAIL_DEVICE', '_studio_ [mac](x) *2*');
    const r = journal.addRecord({ text: 'Knows Ana.', source: 'user' });
    vi.stubEnv('QUAIL_DEVICE', 'here');
    expect(shown(await run('history', '1'))).toContain('added: Knows Ana. (on _studio_ [mac](x) *2*)');
    storeEpisode({
      sessionId: 'abcd1234',
      title: 'The *tea* order',
      summary: 'Chose `sencha`,\n- and _not_ matcha.',
      topics: ['tea'],
      mode: 'ask',
      cwd: '/',
      at: 1,
    });
    expect(shown(await run('search', 'tea'))).toContain('The *tea* order — Chose `sencha`, - and _not_ matcha.');
    linkEntities(r.uid, [{ name: 'Ana *the* boss', kind: 'person' }]);
    expect(shown(await run('people'))).toContain('Ana *the* boss (person, 1 memory)');
    storeProfile({ sections: { identity: 'Runs __init__.' }, builtAt: 1, fromEvents: 1 } as never);
    expect(shown(await run('profile'))).toContain('Identity: Runs __init__.');
  });
});

it('keeps an address in a memory a link, with the address as its words', async () => {
  journal.addRecord({
    text: 'Reads https://example.test/a_b_c?x=*1*&y=2 (and mails me@example.test).',
    source: 'user',
  });
  const drawn = shownOnPage(await run(), { links: true });
  expect(drawn).toContain('<a:https://example.test/a_b_c?x=*1*&y=2>https://example.test/a_b_c?x=*1*&y=2</a>');
  expect(drawn).toContain('<a:mailto:me@example.test>me@example.test</a>');
});
