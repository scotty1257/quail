import { describe, expect, it } from 'vitest';
import { agentEventSchema } from '../src/engine/protocol/events';
import type { Block } from '../src/interaction/blocks';
import {
  buildSources,
  type CitationSegment,
  citationLinks,
  citationPieces,
  citationTitle,
  findCitations,
  readSources,
  SOURCE_TITLE_MAX,
  SOURCE_URL_MAX,
  SOURCES_MAX,
  type Source,
  sourcesForAnswer,
  sourcesForItems,
} from '../src/interaction/citations';
import type { ToolResult } from '../src/tools/registry';
import type { NewItem } from '../src/ui/transcript';

const A: Source = { title: 'Alpha', url: 'https://alpha.example/a' };
const B: Source = { title: 'Beta', url: 'https://beta.example/b' };
const C: Source = { title: 'Gamma', url: 'http://gamma.example/' };
const FIVE: Source[] = [
  A,
  B,
  C,
  { title: 'Delta', url: 'https://d.example/' },
  { title: '', url: 'https://e.example/' },
];

/** The citation groups in `text` with five sources, as [raw, numbers] pairs. */
const groups = (text: string, count = 5) =>
  findCitations(text, count).flatMap((s) => (s.kind === 'cite' ? [[s.raw, s.numbers]] : []));

/** The segments put back together: every character of the text, in order, nothing added. */
const joined = (segments: CitationSegment[]) => segments.map((s) => (s.kind === 'cite' ? s.raw : s.text)).join('');

describe('findCitations', () => {
  it('finds a single number and keeps the text around it', () => {
    expect(findCitations('Paris is the capital [1].', 5)).toEqual([
      { kind: 'text', text: 'Paris is the capital ' },
      { kind: 'cite', raw: '[1]', numbers: [1] },
      { kind: 'text', text: '.' },
    ]);
  });

  it('reads lists with and without spaces', () => {
    expect(groups('a [1,2] b [1, 2, 3] c [ 4 ]')).toEqual([
      ['[1,2]', [1, 2]],
      ['[1, 2, 3]', [1, 2, 3]],
      ['[ 4 ]', [4]],
    ]);
  });

  it('reads adjacent groups as two', () => {
    expect(groups('fact[1][2].')).toEqual([
      ['[1]', [1]],
      ['[2]', [2]],
    ]);
  });

  it('expands ranges written with a hyphen or an en dash', () => {
    expect(groups('x [1-3] y [2–4] z [1, 3-5]')).toEqual([
      ['[1-3]', [1, 2, 3]],
      ['[2–4]', [2, 3, 4]],
      ['[1, 3-5]', [1, 3, 4, 5]],
    ]);
  });

  it('lists a number once, in the order first written', () => {
    expect(groups('[2, 1, 2, 1-2]')).toEqual([['[2, 1, 2, 1-2]', [2, 1]]]);
  });

  it('leaves alone what is not a citation', () => {
    for (const text of [
      '[x]',
      '[ ]',
      '[]',
      '[0]',
      '[01]',
      '[1](https://example.com)',
      '[-1]',
      '[1.5]',
      '[1,]',
      '[,1]',
      '[3-1]',
      '[1-1-2]',
      '[1;2]',
      '[1\n]',
      '[[1]]x',
      '[a1]',
    ]) {
      expect(groups(text), text).toEqual(text === '[[1]]x' ? [['[1]', [1]]] : []);
    }
  });

  it('leaves a group as text when any number in it has no source', () => {
    expect(groups('[6]')).toEqual([]);
    expect(groups('[1, 6]')).toEqual([]);
    expect(groups('[4-6]')).toEqual([]);
    expect(groups('In [2024] it rained [1].')).toEqual([['[1]', [1]]]);
    expect(groups('[1]', 0)).toEqual([]);
  });

  it('refuses a range that would expand past the cap', () => {
    expect(groups('[1-500]', 1000)).toEqual([]);
    expect(groups('[1-20]', 1000)[0]?.[1]).toHaveLength(20);
    expect(groups('[1-21]', 1000)).toEqual([]);
  });

  it('keeps every character of the text, in order', () => {
    const text = 'a [1] b [x] c [1, 2][3] d [1](u) e [9] f';
    expect(joined(findCitations(text, 5))).toBe(text);
  });

  it('gives one text segment for text without citations, and none for empty text', () => {
    expect(findCitations('no sources here', 5)).toEqual([{ kind: 'text', text: 'no sources here' }]);
    expect(findCitations('', 5)).toEqual([]);
  });

  it('finds a citation at the start and the end', () => {
    expect(findCitations('[1] and [2]', 5)).toEqual([
      { kind: 'cite', raw: '[1]', numbers: [1] },
      { kind: 'text', text: ' and ' },
      { kind: 'cite', raw: '[2]', numbers: [2] },
    ]);
  });
});

describe('citationLinks', () => {
  it('gives each number its source', () => {
    expect(citationLinks({ numbers: [1, 3] }, FIVE)).toEqual([
      { n: 1, url: A.url, title: 'Alpha' },
      { n: 3, url: C.url, title: 'Gamma' },
    ]);
  });

  it('skips a number with no source', () => {
    expect(citationLinks({ numbers: [2, 9, 0] }, [A, B])).toEqual([{ n: 2, url: B.url, title: 'Beta' }]);
    expect(citationLinks({ numbers: [1] }, [])).toEqual([]);
  });
});

describe('readSources', () => {
  it('takes a list of titles and web addresses, as a fresh copy', () => {
    const list = [A, B, C];
    const read = readSources(list);
    expect(read).toEqual(list);
    expect(read).not.toBe(list);
    expect(read?.[0]).not.toBe(A);
  });

  const refused: Record<string, unknown> = {
    'not a list': A,
    'an empty list': [],
    'a list over the cap': Array.from({ length: SOURCES_MAX + 1 }, () => A),
    'an item that is not an object': [A, 'https://b.example/'],
    'an item with an extra key': [{ ...A, snippet: 'x' }],
    'an item without a title': [{ url: A.url }],
    'a title that is not text': [{ title: 1, url: A.url }],
    'a title over the cap': [{ ...A, title: 'x'.repeat(SOURCE_TITLE_MAX + 1) }],
    'a title with a line break': [{ ...A, title: 'a\nb' }],
    'a title with an escape sequence': [{ ...A, title: 'a\u001b[31mb' }],
    'a title with a direction override': [{ ...A, title: 'Caf‮gnp.exe' }],
    'a javascript address': [{ ...A, url: 'javascript:alert(1)' }],
    'a data address': [{ ...A, url: 'data:text/html,<b>x</b>' }],
    'a file address': [{ ...A, url: 'file:///etc/passwd' }],
    'an address that does not parse': [{ ...A, url: 'http://[not a url' }],
    'a relative address': [{ ...A, url: '/a/b' }],
    'an address with a user name': [{ ...A, url: 'https://google.com@evil.example/' }],
    'an address with a password': [{ ...A, url: 'https://u:p@evil.example/' }],
    'an address with a space': [{ ...A, url: 'https://a.example/a b' }],
    'an address with a line break': [{ ...A, url: 'https://a.example/a\nb' }],
    'an address not in canonical form': [{ ...A, url: 'HTTPS://A.EXAMPLE/' }],
    'an address over the cap': [{ ...A, url: `https://a.example/${'x'.repeat(SOURCE_URL_MAX)}` }],
    'one bad item among good ones': [A, { ...B, url: 'javascript:x' }, C],
  };
  it.each(Object.entries(refused))('refuses %s', (_, value) => {
    expect(readSources(value)).toBeUndefined();
  });

  it('takes a title written right to left and an empty title', () => {
    const list = [
      { title: 'مقهى القدس', url: A.url },
      { title: '', url: B.url },
    ];
    expect(readSources(list)).toEqual(list);
  });
});

describe('buildSources', () => {
  it('numbers hits by position, keeping only the title and the address', () => {
    expect(buildSources([{ ...A, snippet: 'x' } as Source, B])).toEqual([A, B]);
  });

  it('makes a title plain text of one line within the cap', () => {
    const [one] = buildSources([{ title: ` A‮\nB\t${'c'.repeat(SOURCE_TITLE_MAX)} `, url: 'https://a.example/' }]) ?? [];
    expect(one.title.startsWith('A B ccc')).toBe(true);
    expect(one.title.length).toBeLessThanOrEqual(SOURCE_TITLE_MAX);
    expect(one.title.endsWith('…')).toBe(true);
    expect(readSources([one])).toEqual([one]);
  });

  it('writes an address in canonical form', () => {
    expect(buildSources([{ title: 't', url: 'HTTPS://Example.COM/a b' }])).toEqual([
      { title: 't', url: 'https://example.com/a%20b' },
    ]);
  });

  it('stops at the first hit it cannot use, so every number still names the hit it named', () => {
    const built = buildSources([A, { title: 'bad', url: 'javascript:x' }, B]);
    expect(built).toEqual([A]);
    expect(buildSources([{ title: 'bad', url: 'ftp://x.example/' }, A])).toBeUndefined();
  });

  it('keeps at most the cap', () => {
    expect(buildSources(Array.from({ length: SOURCES_MAX + 5 }, () => A))).toHaveLength(SOURCES_MAX);
  });

  it('gives nothing for no hits', () => {
    expect(buildSources([])).toBeUndefined();
  });
});

describe('the frame schema and readSources', () => {
  const frame = (sources: unknown) =>
    agentEventSchema.safeParse({
      type: 'tool_end',
      id: 'c1',
      name: 'web_search',
      label: 'q',
      ms: 1,
      result: { output: 'x', sources },
    }).success;

  it('agree on every value above', () => {
    const values: unknown[] = [[A, B, C], [{ title: 'مقهى', url: A.url }], ...Object.values(refused())];
    for (const value of values)
      expect(frame(value), JSON.stringify(value)).toBe(readSources(value) !== undefined && value !== undefined);
  });

  it('let a result without sources through', () => {
    expect(frame(undefined)).toBe(true);
  });
});

/** The same corpus as readSources' refusals, for the schema to agree with. */
function refused(): Record<string, unknown> {
  return {
    list: A,
    empty: [],
    over: Array.from({ length: SOURCES_MAX + 1 }, () => A),
    extra: [{ ...A, snippet: 'x' }],
    control: [{ ...A, title: 'a\nb' }],
    bidi: [{ ...A, title: 'a‮b' }],
    long: [{ ...A, title: 'x'.repeat(SOURCE_TITLE_MAX + 1) }],
    js: [{ ...A, url: 'javascript:alert(1)' }],
    user: [{ ...A, url: 'https://google.com@evil.example/' }],
    space: [{ ...A, url: 'https://a.example/a b' }],
    upper: [{ ...A, url: 'HTTPS://A.EXAMPLE/' }],
    longUrl: [{ ...A, url: `https://a.example/${'x'.repeat(SOURCE_URL_MAX)}` }],
  };
}

const user = (turnId: string, id = `${turnId}:u`): Block => ({ id, kind: 'user', turnId, text: 'q' });
const answer = (turnId: string, id = `${turnId}:a`): Block => ({
  id,
  kind: 'assistant',
  turnId,
  text: 'x [1]',
  streaming: false,
  toolCalls: [],
});
const tool = (turnId: string, extra: Partial<Extract<Block, { kind: 'tool' }>> = {}): Block => ({
  id: `${turnId}:t${Math.random()}`,
  kind: 'tool',
  turnId,
  callId: 'c',
  name: 'web_search',
  label: 'q',
  state: 'done',
  ...extra,
});

describe('sourcesForAnswer', () => {
  it('takes the sources of the last search before the answer, in its turn', () => {
    const blocks = [user('t1'), tool('t1', { sources: [A] }), tool('t1', { sources: [B] }), tool('t1'), answer('t1')];
    expect(sourcesForAnswer(blocks, 4)).toEqual([B]);
  });

  it('never takes sources from a later search or another turn', () => {
    const blocks = [user('t1'), tool('t1', { sources: [A] }), answer('t1'), user('t2'), answer('t2')];
    expect(sourcesForAnswer(blocks, 4)).toBeUndefined();
    const later = [user('t1'), answer('t1'), tool('t1', { sources: [A] }), answer('t1', 't1:b')];
    expect(sourcesForAnswer(later, 1)).toBeUndefined();
    expect(sourcesForAnswer(later, 3)).toEqual([A]);
  });

  it('gives nothing for an index out of range', () => {
    expect(sourcesForAnswer([], 0)).toBeUndefined();
    expect(sourcesForAnswer([user('t1')], 5)).toBeUndefined();
  });
});

const toolItem = (result: Partial<ToolResult>): NewItem => ({
  kind: 'tool',
  name: 'web_search',
  label: 'q',
  risk: 'network',
  result: { output: '', ...result },
  ms: 1,
});
const md: NewItem = { kind: 'md', rendered: 'x [1]', first: true, source: 'x [1]' };

describe('sourcesForItems', () => {
  it('takes the sources of the last search before the answer, since the last message', () => {
    const items = [
      { kind: 'user', text: 'q' },
      toolItem({ sources: [A] }),
      toolItem({ sources: [B] }),
      md,
    ] as NewItem[];
    expect(sourcesForItems(items, 3)).toEqual([B]);
  });

  it('stops at the owner’s message', () => {
    const items = [toolItem({ sources: [A] }), { kind: 'user', text: 'q' }, md] as NewItem[];
    expect(sourcesForItems(items, 2)).toBeUndefined();
  });

  it('skips a failed call and sources it cannot read', () => {
    const items = [
      toolItem({ sources: [A] }),
      toolItem({ sources: [B], isError: true }),
      toolItem({ sources: [{ title: 'x', url: 'javascript:x' }] }),
      md,
    ] as NewItem[];
    expect(sourcesForItems(items, 3)).toEqual([A]);
  });
});

describe('citationPieces', () => {
  it('splits a group as written, marking each number written in it', () => {
    expect(citationPieces('[1, 3-5]')).toEqual([
      { text: '[' },
      { text: '1', n: 1 },
      { text: ', ' },
      { text: '3', n: 3 },
      { text: '-' },
      { text: '5', n: 5 },
      { text: ']' },
    ]);
    expect(citationPieces('[2]')).toEqual([{ text: '[' }, { text: '2', n: 2 }, { text: ']' }]);
  });

  it('gives back the raw text when joined', () => {
    for (const raw of ['[1]', '[ 4 ]', '[1,2]', '[2–4]', '[10, 12]'])
      expect(
        citationPieces(raw)
          .map((p) => p.text)
          .join(''),
      ).toBe(raw);
  });
});

describe('citationTitle', () => {
  it('names the page and its site', () => {
    expect(citationTitle({ title: 'Alpha', url: 'https://www.alpha.example/a' })).toBe('Alpha (alpha.example)');
  });

  it('names the site alone when the page has no title', () => {
    expect(citationTitle({ title: '', url: 'https://e.example/' })).toBe('e.example');
  });
});
