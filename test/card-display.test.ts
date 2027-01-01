import { describe, expect, it } from 'vitest';
import { OUTPUT_LIMIT_CHARS } from '../src/engine/host';
import { decodeFrame, MAX_FRAME_BYTES } from '../src/engine/protocol';
import { agentEventSchema } from '../src/engine/protocol/events';
import {
  buildCalcCard,
  buildClockCard,
  buildGraphCard,
  buildJsonCard,
  buildListCard,
  buildMatchesCard,
  buildPageCard,
  buildProblemsCard,
  buildTableCard,
  CARD_MAX_CALC_LINES,
  CARD_MAX_CELL,
  CARD_MAX_COLUMNS,
  CARD_MAX_FILES,
  CARD_MAX_HITS,
  CARD_MAX_ITEMS,
  CARD_MAX_JSON,
  CARD_MAX_JSON_DEPTH,
  CARD_MAX_PROBLEMS,
  CARD_MAX_ROWS,
  CARD_MAX_TABLE_TEXT,
  type CardDisplay,
  cardPlacement,
  cardSurvivesFailure,
  type GraphCard,
  keptCard,
  type ListCard,
  type MatchesCard,
  mergeCards,
  type PageCard,
  readCardDisplay,
  type TableCard,
  tableFromJson,
} from '../src/interaction/card';

const table: TableCard = {
  kind: 'table',
  title: 'Commits',
  columns: [{ label: 'hash' }, { label: 'lines', numeric: true }],
  rows: [
    ['abc', 3],
    ['', null],
    [true, -1.5],
  ],
  more: 2,
};
const calc: CardDisplay = { kind: 'calc', lines: [{ expression: '2+2', result: '4' }] };
const page: PageCard = {
  kind: 'page',
  url: 'https://example.com/a',
  site: 'example.com',
  title: 'A page',
  description: 'About a thing',
  words: 900,
  minutes: 4,
  published: '2026-12-01',
  cut: true,
};
const list: ListCard = {
  kind: 'list',
  of: 'todos',
  items: [{ id: 3, text: 'Renew passport', due: '2026-12-31', done: true, created: 1_700_000_000_000 }],
  changed: 3,
  more: 1,
};
const matches: MatchesCard = {
  kind: 'matches',
  query: 'foo',
  files: [{ path: 'src/a.ts', hits: [{ line: 3, text: 'const foo = 1;', spans: [[6, 9]] }] }],
  total: 4,
  more: 3,
};
const problems: CardDisplay = {
  kind: 'problems',
  items: [{ file: 'src/a.ts', line: 1, column: 2, severity: 'error', message: 'Nope', code: 'TS2304' }],
  more: 1,
};
const json: CardDisplay = { kind: 'json', text: '{"a":[1,2]}' };
const clock: CardDisplay = {
  kind: 'clock',
  at: 1_700_000_000_000,
  zones: [{ label: 'Tokyo', timeZone: 'Asia/Tokyo' }],
};

const graph: GraphCard = { kind: 'graph', formulas: ['sin(x)', 'x^2/4'], x: [-5, 5], y: [-1.4, 6.6] };

const times = <T>(n: number, make: (i: number) => T): T[] => Array.from({ length: n }, (_, i) => make(i));
const hit = matches.files[0].hits[0];
const file = matches.files[0];
const item = list.items[0];
const problem = (problems as Extract<CardDisplay, { kind: 'problems' }>).items[0];
const line = (calc as Extract<CardDisplay, { kind: 'calc' }>).lines[0];
const zone = (clock as Extract<CardDisplay, { kind: 'clock' }>).zones[0];
const nested = (depth: number) => `${'['.repeat(depth)}${']'.repeat(depth)}`;
const bytes = (card: unknown) => Buffer.byteLength(JSON.stringify(card));
const cellRows = (cell: unknown) => ({ ...table, columns: [{ label: 'a' }], rows: [[cell]] });
const hitWith = (over: object) => ({ ...matches, files: [{ ...file, hits: [{ ...hit, ...over }] }] });

/** A tool_end event carrying `card`, as the hub would frame it. */
const toolEnd = (card: unknown, output = 'text') => ({
  type: 'tool_end',
  id: 'c1',
  name: 'mcp__db__query',
  label: 'query',
  ms: 12,
  result: { output, summary: 'done', card },
});

describe('reading a card', () => {
  const VALID: Record<string, CardDisplay> = {
    table,
    'a table with no rows': { kind: 'table', columns: [{ label: 'a' }], rows: [] },
    calc,
    'calc lines with more left out': { ...calc, more: 2 } as CardDisplay,
    page,
    list,
    'an empty list': { kind: 'list', of: 'notes', items: [] },
    matches,
    'a partial total': { ...matches, partial: true },
    'a hit on an empty line': hitWith({ text: '', spans: undefined }) as MatchesCard,
    'JSON nested to the limit': { kind: 'json', text: nested(CARD_MAX_JSON_DEPTH) },
    'JSON with brackets inside its strings': { kind: 'json', text: JSON.stringify(['['.repeat(500)]) },
    problems,
    json,
    clock,
    graph,
  };

  it.each(Object.entries(VALID))('round-trips %s as a fresh copy, and the hub frame takes it', (_name, card) => {
    expect(agentEventSchema.safeParse(toolEnd(JSON.parse(JSON.stringify(card)))).success).toBe(true);
    const read = readCardDisplay(JSON.parse(JSON.stringify(card)));
    expect(read).toEqual(JSON.parse(JSON.stringify(card)));
    expect(readCardDisplay(card)).not.toBe(card);
  });

  const INVALID: Record<string, unknown> = {
    'not an object': 'card',
    null: null,
    'an unknown kind': { kind: 'chart' },
    'the merged pages view': { kind: 'pages', pages: [page] },
    'an extra key': { ...table, href: 'https://example.com' },
    'an extra key on a calc card': { ...calc, title: 'Sums' },
    'no calc lines left out, said': { ...calc, more: 0 },
    'a fraction of a calc line left out': { ...calc, more: 1.5 },
    [`${CARD_MAX_ROWS + 1} rows`]: {
      kind: 'table',
      columns: [{ label: 'a' }],
      rows: times(CARD_MAX_ROWS + 1, () => [1]),
    },
    'no columns': { kind: 'table', columns: [], rows: [] },
    'too many columns': { kind: 'table', columns: times(CARD_MAX_COLUMNS + 1, () => ({ label: 'a' })), rows: [] },
    'an empty column label': { ...table, columns: [{ label: '' }, { label: 'b' }], rows: [] },
    'a long column label': { ...table, columns: [{ label: 'x'.repeat(41) }, { label: 'b' }], rows: [] },
    'numeric false': { ...table, columns: [{ label: 'a', numeric: false }, { label: 'b' }] },
    'an extra key on a column': { ...table, columns: [{ label: 'a', width: 3 }, { label: 'b' }] },
    'an empty title': { ...table, title: '' },
    'a long title': { ...table, title: 'x'.repeat(81) },
    'more of zero': { ...table, more: 0 },
    'a row shorter than the columns': { ...table, rows: [['a']] },
    'a row longer than the columns': { ...table, rows: [['a', 1, 2]] },
    'a cell with an escape': cellRows('\x1b[31mred'),
    'a cell with a newline': cellRows('a\nb'),
    'a cell with a bidi override': cellRows('a\u202eb'),
    'a long cell': cellRows('x'.repeat(CARD_MAX_CELL + 1)),
    'an object cell': cellRows({}),
    'an undefined cell': cellRows(undefined),
    'a NaN cell': cellRows(Number.NaN),
    'an infinite cell': cellRows(Number.POSITIVE_INFINITY),
    'a cell with a lone high surrogate': cellRows('a\ud800b'),
    'a hit with a lone low surrogate': hitWith({ text: 'foo \udc00 foo here' }),
    'JSON holding a raw lone surrogate': { kind: 'json', text: '["\ud800"]' },
    'more table text than the cap': {
      kind: 'table',
      columns: [{ label: 'a' }],
      rows: times(CARD_MAX_TABLE_TEXT / CARD_MAX_CELL + 1, () => ['x'.repeat(CARD_MAX_CELL)]),
    },
    'a graph of nothing': { ...graph, formulas: [] },
    'a graph of five formulas': { ...graph, formulas: times(5, () => 'x') },
    'a formula that does not compile': { ...graph, formulas: ['x', 'x +'] },
    'a formula in t': { ...graph, formulas: ['t^2'] },
    'a formula past the cap': { ...graph, formulas: [`x${'+x'.repeat(100)}`] },
    'a formula with a tab': { ...graph, formulas: ['x +\t1'] },
    'a formula that is no string': { ...graph, formulas: [1] },
    'a graph with its x the wrong way round': { ...graph, x: [5, -5] },
    'a graph with no width': { ...graph, x: [1, 1] },
    'a graph past the x cap': { ...graph, x: [0, 1e7] },
    'a graph with no height': { ...graph, y: [2, 2] },
    'a graph of an infinite height': { ...graph, y: [0, Number.POSITIVE_INFINITY] },
    'a graph with three ends': { ...graph, x: [0, 1, 2] },
    'a graph without a height': { kind: 'graph', formulas: ['x'], x: [0, 1] },
    'an extra key on a graph': { ...graph, title: 'Waves' },
    'no calc lines': { kind: 'calc', lines: [] },
    'too many calc lines': { kind: 'calc', lines: times(CARD_MAX_CALC_LINES + 1, () => line) },
    'an empty expression': { kind: 'calc', lines: [{ ...line, expression: '' }] },
    'a long result': { kind: 'calc', lines: [{ ...line, result: '1'.repeat(201) }] },
    'a javascript URL': { ...page, url: 'javascript:alert(1)' },
    'a file URL': { ...page, url: 'file:///etc/passwd' },
    'a URL with a user name': { ...page, url: 'https://bank.example@evil.example/' },
    'an empty page title': { ...page, title: '' },
    'a long page title': { ...page, title: 'x'.repeat(201) },
    'an empty site': { ...page, site: '' },
    'a long description': { ...page, description: 'x'.repeat(301) },
    'negative words': { ...page, words: -1 },
    'fractional minutes': { ...page, minutes: 1.5 },
    'a date that is not one': { ...page, published: '2026-02-30' },
    'cut false': { ...page, cut: false },
    'an unknown list': { ...list, of: 'secrets' },
    'too many items': { ...list, items: times(CARD_MAX_ITEMS + 1, () => item) },
    'an empty item': { ...list, items: [{ ...item, text: '' }] },
    'a long item': { ...list, items: [{ ...item, text: 'x'.repeat(501) }] },
    'a fractional id': { ...list, items: [{ ...item, id: 1.5 }] },
    'done false': { ...list, items: [{ ...item, done: false }] },
    'an extra key on an item': { ...list, items: [{ ...item, secret: 1 }] },
    'a changed id that is not one': { ...list, changed: '3' },
    'no files': { ...matches, files: [] },
    'too many files': { ...matches, files: times(CARD_MAX_FILES + 1, () => file), total: 100 },
    'too many hits': { ...matches, files: [{ ...file, hits: times(CARD_MAX_HITS + 1, () => hit) }], total: 999 },
    'a file with no hits': { ...matches, files: [{ ...file, hits: [] }] },
    'an empty path': { ...matches, files: [{ ...file, path: '' }] },
    'line zero': hitWith({ line: 0 }),
    'a long hit': hitWith({ text: 'x'.repeat(301) }),
    'a span past the end': hitWith({ spans: [[6, 99]] }),
    'an empty span': hitWith({ spans: [[6, 6]] }),
    'a negative span': hitWith({ spans: [[-1, 2]] }),
    'overlapping spans': hitWith({
      spans: [
        [1, 4],
        [3, 5],
      ],
    }),
    'a long query': { ...matches, query: 'x'.repeat(201) },
    'a total under the hits shown': { ...matches, total: 0 },
    'a partial that is not true': { ...matches, partial: false },
    'no problems': { kind: 'problems', items: [] },
    'too many problems': { kind: 'problems', items: times(CARD_MAX_PROBLEMS + 1, () => problem) },
    'an unknown severity': { kind: 'problems', items: [{ ...problem, severity: 'note' }] },
    'an empty message': { kind: 'problems', items: [{ ...problem, message: '' }] },
    'a long message': { kind: 'problems', items: [{ ...problem, message: 'x'.repeat(301) }] },
    'column zero': { kind: 'problems', items: [{ ...problem, column: 0 }] },
    'text that is not JSON': { kind: 'json', text: '{a:1}' },
    'JSON over the cap': { kind: 'json', text: JSON.stringify('x'.repeat(CARD_MAX_JSON)) },
    'JSON holding an escape': { kind: 'json', text: '{"a":"\\u001b[31m"}' },
    'JSON holding a raw bidi override': { kind: 'json', text: '{"a\u202e":1}' },
    'JSON nested too deep': { kind: 'json', text: nested(CARD_MAX_JSON_DEPTH + 1) },
    'objects nested too deep': { kind: 'json', text: `${'{"a":'.repeat(101)}1${'}'.repeat(101)}` },
    'a long path': { ...matches, files: [{ ...file, path: 'x'.repeat(1025) }] },
    'a long problem file': { kind: 'problems', items: [{ ...problem, file: 'x'.repeat(1025) }] },
    'a long problem code': { kind: 'problems', items: [{ ...problem, code: 'x'.repeat(81) }] },
    'a long due date': { ...list, items: [{ ...item, due: 'x'.repeat(81) }] },
    'a long site': { ...page, site: 'x'.repeat(201) },
    'a total the hits and more do not add up to': { ...matches, total: 500, more: undefined },
    'more that is not the total less the hits': { ...matches, more: 2 },
    'no zones': { ...clock, zones: [] },
    'four zones': { ...clock, zones: times(4, () => zone) },
    'an unknown time zone': { ...clock, zones: [{ ...zone, timeZone: 'Mars/Olympus' }] },
    'an empty zone label': { ...clock, zones: [{ ...zone, label: '' }] },
    'a negative time': { ...clock, at: -1 },
    'a time past any date': { ...clock, at: 9e15 },
  };

  it.each(Object.entries(INVALID))('refuses %s, and so does the hub frame', (_name, value) => {
    expect(readCardDisplay(value)).toBeUndefined();
    expect(agentEventSchema.safeParse(toolEnd(value)).success).toBe(false);
  });

  it('lets a tool result without a card through the hub frame as before', () => {
    expect(agentEventSchema.safeParse(toolEnd(undefined)).success).toBe(true);
  });
});

describe('building a table', () => {
  it('cleans every string and marks a column of numbers as numeric', () => {
    const card = buildTableCard({
      title: ' \x1b[1mFiles ',
      columns: ['na\u202eme', 'size', 'none'],
      rows: [
        ['a\nb', 1, null],
        [{ k: 1 }, null, undefined],
      ],
    });
    expect(card).toEqual({
      kind: 'table',
      title: '[1mFiles',
      columns: [{ label: 'name' }, { label: 'size', numeric: true }, { label: 'none' }],
      rows: [
        ['a b', 1, null],
        ['{"k":1}', null, null],
      ],
    });
  });

  it('cuts 10,000 rows and 200 columns to the caps and counts the rows left out', () => {
    const columns = times(200, (i) => `c${i}`);
    const card = buildTableCard({ columns, rows: times(10_000, () => times(200, () => 1)) });
    expect(card?.columns).toHaveLength(CARD_MAX_COLUMNS);
    expect(card?.rows).toHaveLength(CARD_MAX_ROWS);
    expect(card?.more).toBe(10_000 - CARD_MAX_ROWS);
  });

  it('drops the rows that would pass the text cap, and the largest table fits a frame', () => {
    const wide = times(CARD_MAX_COLUMNS, () => '€'.repeat(400));
    const card = buildTableCard({
      title: '€'.repeat(200),
      columns: wide,
      rows: times(CARD_MAX_ROWS, () => wide),
    });
    const kept = Math.floor(CARD_MAX_TABLE_TEXT / (CARD_MAX_COLUMNS * CARD_MAX_CELL));
    expect(card?.rows).toHaveLength(kept);
    expect(card?.more).toBe(CARD_MAX_ROWS - kept);
    expect(bytes(card)).toBeLessThan(MAX_FRAME_BYTES);
  });

  it('gives nothing for input it cannot show honestly', () => {
    expect(buildTableCard({ columns: [], rows: [] })).toBeUndefined();
    expect(buildTableCard({ columns: [' '], rows: [] })).toBeUndefined();
    expect(buildTableCard({ columns: ['a'], rows: [[Number.NaN]] })).toBeUndefined();
    expect(buildTableCard({ columns: ['a'], rows: [[1n]] })).toBeUndefined();
    expect(buildTableCard({ columns: ['a', 'b'], rows: [[1]] })).toBeUndefined();
  });
});

describe('a table from JSON', () => {
  it('takes the union of keys in first-seen order, a missing one as null, and keeps "42" a string', () => {
    expect(tableFromJson([{ a: 1 }, { b: 'x', a: '42' }], 'T')).toEqual({
      kind: 'table',
      title: 'T',
      columns: [{ label: 'a' }, { label: 'b' }],
      rows: [
        [1, null],
        ['42', 'x'],
      ],
    });
  });

  it('reads an object wrapping one array, titled by its key', () => {
    expect(tableFromJson({ total: 2, items: [{ n: 1 }, { n: 2 }] })).toEqual({
      kind: 'table',
      title: 'items',
      columns: [{ label: 'n', numeric: true }],
      rows: [[1], [2]],
    });
  });

  it('writes a nested value as its JSON cut to the cell cap', () => {
    const card = tableFromJson([{ a: { deep: 'x'.repeat(500) } }, { a: [1, 2] }]);
    expect(card?.rows[0][0]).toHaveLength(CARD_MAX_CELL);
    expect(card?.rows[1][0]).toBe('[1,2]');
  });

  it('does not borrow a missing key from the prototype', () => {
    const card = tableFromJson(JSON.parse('[{"constructor":1,"__proto__":2},{}]'));
    expect(card?.rows).toEqual([
      [1, 2],
      [null, null],
    ]);
  });

  const many = Object.fromEntries(times(CARD_MAX_COLUMNS + 1, (i) => [`k${i}`, i]));
  it.each([
    ['one row', [{ a: 1 }]],
    ['an array of strings', ['a', 'b']],
    ['rows mixed with scalars', [{ a: 1 }, 2]],
    ['rows that are arrays', [[1], [2]]],
    ['more than 12 columns', [many, many]],
    ['rows with no keys', [{}, {}]],
    ['two wrapped arrays', { a: [{ n: 1 }, { n: 2 }], b: [] }],
    ['a wrapped array of scalars', { items: [1, 2] }],
    ['an object with no array', { a: 1 }],
    ['a scalar', 7],
    ['null', null],
  ])('says %s is not a table', (_name, value) => {
    expect(tableFromJson(value)).toBeUndefined();
  });

  it('says an empty key or an overflowing number is not a table', () => {
    expect(tableFromJson([{ '': 1 }, { '': 2 }])).toBeUndefined();
    expect(tableFromJson(JSON.parse('[{"a":1e999},{"a":1}]'))).toBeUndefined();
  });

  it('says rows with an integer too large to hold exactly are not a table', () => {
    for (const text of ['[{"id":1234567890123456789},{"id":2}]', '[{"a":{"id":-9007199254740993}},{"a":1}]'])
      expect(tableFromJson(JSON.parse(text)), text).toBeUndefined();
    expect(tableFromJson([{ id: Number.MAX_SAFE_INTEGER }, { id: 0.5 }])?.rows).toHaveLength(2);
  });

  it('trims 10,000 rows and counts them', () => {
    expect(tableFromJson(times(10_000, (i) => ({ i })))?.more).toBe(10_000 - CARD_MAX_ROWS);
  });
});

describe('the other builders', () => {
  it('writes a lone surrogate as the replacement mark, which JSON does not have to escape', () => {
    const card = buildCalcCard({ lines: [{ expression: 'a\ud800b\udc00', result: '😀' }] });
    expect(card?.lines).toEqual([{ expression: 'a\ufffdb\ufffd', result: '😀' }]);
  });

  it('cuts calc lines and clock zones to their caps', () => {
    const built = buildCalcCard({ lines: times(20, () => ({ expression: '1 +\n1', result: '2' })) });
    expect(built?.lines).toHaveLength(CARD_MAX_CALC_LINES);
    expect(built?.more).toBe(12);
    expect(built?.lines[0].expression).toBe('1 + 1');
    expect(buildClockCard({ at: 5, zones: times(5, () => zone) })?.zones).toHaveLength(3);
    expect(buildCalcCard({ lines: [] })).toBeUndefined();
    expect(buildClockCard({ at: 5, zones: [{ label: 'x', timeZone: 'No/Where' }] })).toBeUndefined();
  });

  it('carries a graph’s formulas and ranges, and is no card for what can’t be drawn', () => {
    expect(buildGraphCard(graph)).toEqual(graph);
    expect(buildGraphCard({ ...graph, formulas: ['x^2+y^2=1'] })).toBeUndefined();
    expect(buildGraphCard({ ...graph, x: [1, 1] })).toBeUndefined();
  });

  it('builds a page card, leaving out what it cannot show', () => {
    const card = buildPageCard({
      url: 'HTTPS://Example.com',
      site: 'Example',
      title: 'T\n'.repeat(500),
      description: ' ',
      words: 10.4,
      minutes: 1,
      published: 'yesterday',
    });
    expect(card).toEqual({
      kind: 'page',
      url: 'https://example.com/',
      site: 'Example',
      title: card?.title,
      words: 10,
      minutes: 1,
    });
    expect(card?.title).toHaveLength(200);
    expect(buildPageCard({ ...page, url: 'javascript:alert(1)' })).toBeUndefined();
    expect(buildPageCard({ ...page, title: '\u202e' })).toBeUndefined();
  });

  it('cuts a list to 50 and adds what it dropped to what was already left out', () => {
    const card = buildListCard({
      of: 'todos',
      items: times(60, (id) => ({ id, text: 'a\nb', due: '', done: false })),
      more: 5,
    });
    expect(card?.items).toHaveLength(CARD_MAX_ITEMS);
    expect(card?.items[0]).toEqual({ id: 0, text: 'a b' });
    expect(card?.more).toBe(15);
    expect(buildListCard({ of: 'notes', items: [{ id: 1, text: ' ' }] })).toBeUndefined();
  });

  it('takes a todo as the store gives it, done as 1 or 0', () => {
    const card = buildListCard({
      of: 'todos',
      items: [
        { id: 1, text: 'a', done: 1, due: null },
        { id: 2, text: 'b', done: 0 },
      ],
    });
    expect(card?.items).toEqual([
      { id: 1, text: 'a', done: true },
      { id: 2, text: 'b' },
    ]);
  });

  it('moves spans with the text it cleans, and drops those it cut away', () => {
    const text = `\t\t  const  \u202efoo = 'foo';`;
    const at = text.indexOf('foo');
    const last = text.lastIndexOf('foo');
    const card = buildMatchesCard({
      files: [
        {
          path: 'a.ts',
          hits: [
            {
              line: 1,
              text,
              spans: [
                [last, last + 3],
                [at, at + 3],
                [0, 2],
                [4, 999],
              ],
            },
          ],
        },
      ],
    });
    const built = card?.files[0].hits[0];
    expect(built?.spans?.map(([s, e]) => built.text.slice(s, e))).toEqual(['foo', 'foo']);
  });

  it('highlights the right letters or none on a cut line with emoji', () => {
    const text = `😀 foo ${'x'.repeat(400)} foo`;
    const card = buildMatchesCard({
      files: [
        {
          path: 'a',
          hits: [
            {
              line: 1,
              text,
              spans: [
                [3, 6],
                [text.length - 3, text.length],
              ],
            },
          ],
        },
      ],
    });
    expect(card?.files[0].hits[0].spans).toEqual([[3, 6]]);
  });

  it('cuts matches to 30 files and 200 hits, counting what it left out', () => {
    const card = buildMatchesCard({
      query: 'x',
      files: times(40, (f) => ({ path: `f${f}`, hits: times(10, (i) => ({ line: i + 1, text: 'x' })) })),
    });
    expect(card?.files).toHaveLength(20);
    expect(card?.total).toBe(400);
    expect(card?.more).toBe(200);
    const thin = buildMatchesCard({ files: times(40, (f) => ({ path: `f${f}`, hits: [{ line: 1, text: 'x' }] })) });
    expect(thin?.files).toHaveLength(CARD_MAX_FILES);
    expect(thin?.more).toBe(10);
    expect(buildMatchesCard({ files: [{ path: 'a', hits: [] }] })).toBeUndefined();
  });

  it('cuts problems to 50 and cleans them', () => {
    const card = buildProblemsCard({
      items: times(60, () => ({ ...problem, message: '\x1b[31mbad\nworse', code: '' })),
    });
    expect(card?.kind === 'problems' && card.items).toHaveLength(CARD_MAX_PROBLEMS);
    expect(card?.items[0].message).toBe('[31mbad worse');
    expect(card?.items[0]).not.toHaveProperty('code');
    expect(card?.more).toBe(10);
  });

  it('cleans the strings inside JSON without touching its numbers, and never trims it', () => {
    const card = buildJsonCard('{"a\u202e": "\\u001b[31mred\\nline", "big": 12345678901234567890}');
    expect(card?.text).toBe('{"a": "[31mred line", "big": 12345678901234567890}');
    expect(buildJsonCard('nope')).toBeUndefined();
    expect(buildJsonCard(JSON.stringify('x'.repeat(CARD_MAX_JSON)))).toBeUndefined();
    expect(buildJsonCard(JSON.stringify(times(1_000_000, () => 1)))).toBeUndefined();
  });

  it('refuses JSON nested past the limit, however deep, without overflowing', () => {
    expect(buildJsonCard(nested(CARD_MAX_JSON_DEPTH))).toBeDefined();
    expect(buildJsonCard(nested(CARD_MAX_JSON_DEPTH + 1))).toBeUndefined();
    expect(buildJsonCard(nested(CARD_MAX_JSON / 2))).toBeUndefined();
  });

  it('does not read a line again for every span past the cut', () => {
    const text = 'a b '.repeat(1000);
    const spans = times(2000, (i): [number, number] => [i * 2, i * 2 + 1]);
    const started = performance.now();
    const card = buildMatchesCard({
      files: [{ path: 'a', hits: times(CARD_MAX_HITS, () => ({ line: 1, text, spans })) }],
    });
    expect(performance.now() - started).toBeLessThan(3000);
    expect(card?.files[0].hits[0].spans?.length).toBeGreaterThan(100);
  }, 30_000);

  it('reads only so many spans from one line, however many land nowhere', () => {
    const invisible = '\u200e'.repeat(3900);
    const hidden = times(3900, (i): [number, number] => [i, i + 1]);
    const started = performance.now();
    buildMatchesCard({
      files: [{ path: 'a', hits: times(CARD_MAX_HITS, () => ({ line: 1, text: `${invisible}x`, spans: hidden })) }],
    });
    expect(performance.now() - started).toBeLessThan(3000);
    const text = 'ab '.repeat(400);
    const spans = times(400, (i): [number, number] => [i * 3, i * 3 + 1]);
    const many = buildMatchesCard({ files: [{ path: 'a', hits: [{ line: 1, text, spans }] }] });
    expect(many?.files[0].hits[0].spans).toHaveLength(100);
  }, 30_000);

  it('marks a total that is only a floor', () => {
    const files = [{ path: 'a', hits: [{ line: 1, text: 'x' }] }];
    const card = buildMatchesCard({ files, partial: true });
    expect(card).toMatchObject({ total: 1, partial: true });
    expect(readCardDisplay(card)).toEqual(card);
    expect(buildMatchesCard({ files, partial: false })).not.toHaveProperty('partial');
    expect(readCardDisplay({ ...card, partial: false })).toBeUndefined();
  });

  it('agrees with itself about the matches it leaves out', () => {
    const one = [{ path: 'a', hits: [{ line: 1, text: 'x' }] }];
    expect(buildMatchesCard({ files: one, total: 500 })).toMatchObject({ total: 500, more: 499 });
    expect(buildMatchesCard({ files: one, more: 4 })).toMatchObject({ total: 5, more: 4 });
    expect(buildMatchesCard({ files: one, total: 1 })).not.toHaveProperty('more');
  });

  it('skips a list item it cannot show and counts it', () => {
    const card = buildListCard({
      of: 'notes',
      items: [
        { id: 1, text: ' ' },
        { id: 2, text: 'kept' },
      ],
      more: 3,
    });
    expect(card).toEqual({ kind: 'list', of: 'notes', items: [{ id: 2, text: 'kept' }], more: 4 });
    const many = buildListCard({ of: 'notes', items: times(60, (id) => ({ id, text: id ? 'x' : '' })) });
    expect(many?.items).toHaveLength(CARD_MAX_ITEMS);
    expect(many?.more).toBe(10);
  });

  it('skips a problem it cannot show, and drops a bad line or column alone', () => {
    const card = buildProblemsCard({
      items: [
        { ...problem, message: ' ' },
        { ...problem, line: 0, column: 1.5 },
      ],
    });
    expect(card?.items).toEqual([{ file: 'src/a.ts', severity: 'error', message: 'Nope', code: 'TS2304' }]);
    expect(card?.more).toBe(1);
    expect(buildProblemsCard({ items: [{ ...problem, file: '' }] })).toBeUndefined();
  });

  it('skips a hit or a file it cannot show and counts the hits', () => {
    const good = { line: 2, text: 'x' };
    const card = buildMatchesCard({
      files: [
        { path: ' ', hits: [good, good] },
        { path: 'a', hits: [{ line: 0, text: 'x' }, good] },
        { path: 'b', hits: [{ line: -1, text: 'x' }] },
      ],
    });
    expect(card).toEqual({ kind: 'matches', files: [{ path: 'a', hits: [good] }], total: 5, more: 4 });
    expect(buildMatchesCard({ files: [{ path: 'a', hits: [{ line: 0, text: 'x' }] }] })).toBeUndefined();
  });

  it.each([3999, 9000])('keeps a match behind %i spaces of indentation', (indent) => {
    const text = `${' '.repeat(indent)}foo`;
    const card = buildMatchesCard({ files: [{ path: 'a', hits: [{ line: 1, text, spans: [[indent, indent + 3]] }] }] });
    expect(card?.files[0].hits[0]).toEqual({ line: 1, text: 'foo', spans: [[0, 3]] });
  });

  it('marks a line it cut before the card would have', () => {
    const text = `foo${' '.repeat(5000)}bar`;
    const card = buildMatchesCard({
      files: [
        {
          path: 'a',
          hits: [
            {
              line: 1,
              text,
              spans: [
                [0, 3],
                [text.length - 3, text.length],
              ],
            },
          ],
        },
      ],
    });
    expect(card?.files[0].hits[0]).toEqual({ line: 1, text: 'foo …', spans: [[0, 3]] });
  });

  /** The largest card of every kind a builder makes from `unit` repeated, and matches of one-letter spans. */
  const largest = (unit: string) => {
    const long = unit.repeat(5000);
    const spans = times(300, (i): [number, number] => [i, i + 1]);
    return [
      buildTableCard({
        title: long,
        columns: times(CARD_MAX_COLUMNS, () => long),
        rows: times(CARD_MAX_ROWS, () => times(CARD_MAX_COLUMNS, () => long)),
      }),
      buildCalcCard({ lines: times(9, () => ({ expression: long, result: long })) }),
      buildPageCard({
        ...page,
        url: `https://example.com/${'a'.repeat(2000)}`,
        site: long,
        title: long,
        description: long,
      }),
      buildListCard({ of: 'memories', items: times(99, (id) => ({ id, text: long, due: long })) }),
      buildMatchesCard({
        query: long,
        files: times(40, () => ({ path: long, hits: times(10, () => ({ line: 999_999_999, text: long, spans })) })),
      }),
      buildProblemsCard({
        items: times(99, () => ({ file: long, severity: 'error' as const, message: long, code: long })),
      }),
      // One string of the unit up to the cap: a quote or a backslash escaped, anything else as it is.
      buildJsonCard(
        unit === '"' || unit === '\\'
          ? JSON.stringify(unit.repeat(CARD_MAX_JSON / 2 - 1))
          : `"${unit.repeat(CARD_MAX_JSON - 2)}"`,
      ),
      buildClockCard({ at: 1, zones: times(3, () => ({ ...zone, label: long })) }),
      buildGraphCard({ ...graph, formulas: times(4, () => 'x+'.repeat(99) + 'x') }),
    ];
  };

  // Three bytes a unit, two bytes once escaped, and a lone surrogate, which JSON would write as six (\udxxx).
  it.each(['€', '"', '\\', '\ud800'])('fits the largest card of each kind of %j in one whole frame', (unit) => {
    // The output the hub sends beside a card is cut to OUTPUT_LIMIT_CHARS; a control character costs most.
    const output = '\u0001'.repeat(OUTPUT_LIMIT_CHARS);
    for (const card of largest(unit)) {
      expect(card).toBeDefined();
      const event = toolEnd(card, output);
      const line = JSON.stringify({ kind: 'event', sessionId: 's1', seq: 1, turnId: 't1', at: 1, event });
      expect(Buffer.byteLength(line), card?.kind).toBeLessThan(MAX_FRAME_BYTES);
      expect(decodeFrame(line).ok, card?.kind).toBe(true);
    }
  });
});

describe('where a card goes and whether a failure keeps it', () => {
  it('keeps shell and search output folded, and lifts the rest into the answer', () => {
    for (const card of [table, calc, page, list, clock, graph]) {
      expect(cardPlacement(card, 'mcp__db__query')).toBe('answer');
    }
    for (const name of ['run_command', 'grep', 'code_nav']) expect(cardPlacement(table, name)).toBe('detail');
    for (const card of [matches, problems, json]) expect(cardPlacement(card, 'mcp__db__query')).toBe('detail');
  });

  it('gives what a finished call shows: any card, or only a surviving one when it failed', () => {
    expect(keptCard(table, false)).toBe(table);
    expect(keptCard(table, undefined)).toBe(table);
    expect(keptCard(table, true)).toBeUndefined();
    expect(keptCard(problems, true)).toBe(problems);
    expect(keptCard(undefined, false)).toBeUndefined();
  });

  it('keeps only a problems card from a failed call', () => {
    expect(cardSurvivesFailure(problems)).toBe(true);
    for (const card of [table, calc, page, list, matches, json, clock, graph])
      expect(cardSurvivesFailure(card)).toBe(false);
  });
});

describe('merging the cards of a turn', () => {
  const calcOf = (n: number) => ({ kind: 'calc' as const, lines: times(n, () => line) });

  it('joins adjacent calc cards and counts the lines past eight', () => {
    const merged = mergeCards([
      { id: 'a', card: calcOf(5) },
      { id: 'b', card: calcOf(5) },
      { id: 't', card: table },
      { id: 'c', card: calcOf(1) },
    ]);
    expect(merged.map((m) => m.id)).toEqual(['a', 't', 'c']);
    expect(merged[0].card).toEqual({ ...calcOf(CARD_MAX_CALC_LINES), more: 2 });
    expect(merged[2].card).toEqual(calcOf(1));
  });

  it('adds what each calc card had already left out', () => {
    const ten = buildCalcCard({ lines: times(10, () => line) }) as CardDisplay;
    const merged = mergeCards([
      { id: 'a', card: ten },
      { id: 'b', card: calcOf(3) },
    ]);
    expect(merged[0].card).toEqual({ ...calcOf(CARD_MAX_CALC_LINES), more: 5 });
    const other = mergeCards([
      { id: 'a', card: calcOf(3) },
      { id: 'b', card: ten },
    ]);
    expect(other[0].card).toEqual({ ...calcOf(CARD_MAX_CALC_LINES), more: 5 });
  });

  it('joins calc cards that only a page lifted elsewhere kept apart', () => {
    const merged = mergeCards([
      { id: 'p', card: page },
      { id: 'a', card: calcOf(1) },
      { id: 'q', card: page },
      { id: 'b', card: calcOf(1) },
    ]);
    expect(merged.map((m) => [m.id, m.card.kind])).toEqual([
      ['p', 'pages'],
      ['a', 'calc'],
    ]);
    expect(merged[1].card).toEqual(calcOf(2));
  });

  it('joins every page card into one where the first was', () => {
    const merged = mergeCards([
      { id: 'a', card: page },
      { id: 'c', card: calc },
      { id: 'b', card: { ...page, title: 'B' } },
    ]);
    expect(merged).toEqual([
      { id: 'a', card: { kind: 'pages', pages: [page, { ...page, title: 'B' }] } },
      { id: 'c', card: calc },
    ]);
    expect(mergeCards([{ id: 'a', card: page }])).toEqual([{ id: 'a', card: page }]);
  });
});
