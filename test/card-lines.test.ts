import { renderToString } from 'ink';
import { createElement } from 'react';
import stringWidth from 'string-width';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CardDisplay, ListCard, TableCard } from '../src/interaction/card';
import { setLinks } from '../src/links';
import { type CardLine, cardLines, terminalCard } from '../src/ui/cardlines';
import { ToolLine } from '../src/ui/components';
import { boxTable } from '../src/ui/markdown';

/** Wednesday 23 December 2026, 5:14 PM UTC. */
const AT = Date.UTC(2026, 11, 23, 17, 14);
const text = (line: CardLine) => line.map((s) => s.text).join('');
const draw = (card: CardDisplay, o: { width?: number; plain?: boolean; now?: number; links?: boolean } = {}) =>
  cardLines(card, { width: 60, plain: false, now: AT, links: false, ...o });
const lines = (card: CardDisplay, o?: Parameters<typeof draw>[1]) => draw(card, o).map((l) => text(l).trimEnd());
const toneOf = (card: CardLine[], part: string) => card.flat().find((s) => s.text.includes(part))?.tone;

beforeEach(() => vi.stubEnv('TZ', 'America/New_York'));
afterEach(() => {
  vi.unstubAllEnvs();
  vi.useRealTimers();
  setLinks('off');
});

const table: TableCard = {
  kind: 'table',
  title: 'Files',
  columns: [{ label: 'Name' }, { label: 'Bytes', numeric: true }, { label: 'Id', numeric: true }],
  rows: [
    ['a.ts', 1234567, 4001],
    ['日本語.ts', -20.5, 7],
    ['none', null, 8],
  ],
};
const calc: CardDisplay = {
  kind: 'calc',
  lines: [
    { expression: '86.40 * 1.18 / 4', result: '25.488' },
    { expression: 'sqrt(4!)', result: '4.89897948556636' },
  ],
};
const page: CardDisplay = {
  kind: 'page',
  url: 'https://example.com/post',
  site: 'example.com',
  title: 'How llama.cpp reuses a cached prefix',
  description:
    'Every step resends the whole conversation, so the server keeps what it has already read and only reads the new tail of it, which is why the prefix must not change.',
  words: 1500,
  minutes: 6,
  published: '2026-12-12',
};
const list: ListCard = {
  kind: 'list',
  of: 'todos',
  changed: 3,
  items: [
    { id: 1, text: 'Renew the passport', due: '2026-12-20' },
    { id: 2, text: 'Post the cards', done: true, due: '2026-12-01' },
    { id: 3, text: 'Book the dentist', due: '2027-01-04' },
  ],
  more: 4,
};
const matches: CardDisplay = {
  kind: 'matches',
  query: 'card',
  files: [
    {
      path: 'src/ui/cardlines.ts',
      hits: [
        {
          line: 12,
          text: 'const card = 🎴 card;',
          spans: [
            [6, 10],
            [16, 20],
          ],
        },
        { line: 140, text: '' },
      ],
    },
  ],
  total: 7,
  more: 5,
};
const problems: CardDisplay = {
  kind: 'problems',
  items: [
    {
      file: 'src/a.ts',
      line: 12,
      column: 5,
      severity: 'error',
      message: "Type 'string' is not a number.",
      code: 'TS2322',
    },
    { file: 'src/b.c', severity: 'warning', message: 'unused variable' },
  ],
  more: 38,
};
const json: CardDisplay = {
  kind: 'json',
  text: '{"name":"quail","big":12345678901234567890,"tags":["a",true,null],"none":{}}',
};
const clock: CardDisplay = {
  kind: 'clock',
  at: AT,
  zones: [
    { label: 'Tokyo', timeZone: 'Asia/Tokyo' },
    { label: 'Kolkata', timeZone: 'Asia/Kolkata' },
    { label: 'Toronto', timeZone: 'America/Toronto' },
  ],
};
const ALL: CardDisplay[] = [table, calc, page, list, matches, problems, json, clock];

describe('a table', () => {
  it('is boxed, numbers at the right, years and ids without separators', () => {
    expect(lines(table)).toEqual([
      'Files',
      '╭───────────┬───────────┬──────╮',
      '│ Name      │     Bytes │   Id │',
      '├───────────┼───────────┼──────┤',
      '│ a.ts      │ 1,234,567 │ 4001 │',
      '│ 日本語.ts │     -20.5 │    7 │',
      '│ none      │           │    8 │',
      '╰───────────┴───────────┴──────╯',
    ]);
    expect(lines(table, { width: 100 })).toEqual(lines(table));
  });

  const long: TableCard = {
    kind: 'table',
    columns: [{ label: 'Row', numeric: true }],
    rows: Array.from({ length: 30 }, (_, i) => [i + 1]),
    more: 170,
  };

  it('shows ten rows and counts the rest, those the card left out too', () => {
    const out = lines(long);
    expect(out).toHaveLength(15);
    expect(out.at(-1)).toBe('… 190 more rows');
    expect(lines(long, { plain: true }).at(-1)).toBe('190 more rows.');
  });

  it('cuts a long cell rather than wrapping it over many lines', () => {
    const wide: TableCard = {
      kind: 'table',
      columns: [{ label: 'A' }, { label: 'B' }],
      rows: [['x'.repeat(200), 'y']],
    };
    const out = lines(wide);
    expect(out).toHaveLength(5);
    expect(out[3]).toContain('…');
  });

  it('leaves columns out, and says so, when a box cannot hold them all', () => {
    const many: TableCard = {
      kind: 'table',
      columns: Array.from({ length: 12 }, (_, i) => ({ label: `Column ${i}` })),
      rows: [Array.from({ length: 12 }, () => 'a value')],
    };
    const out = lines(many);
    expect(out.at(-1)).toBe('… 6 more columns');
    for (const line of out) expect(stringWidth(line)).toBeLessThanOrEqual(60);
    expect(lines(many, { width: 120 }).at(-1)?.startsWith('╰')).toBe(true);
  });

  it('reads as sentences without a box', () => {
    expect(lines(table, { plain: true })).toEqual([
      'Files. Table with 3 rows.',
      'Name: a.ts; Bytes: 1,234,567; Id: 4001.',
      'Name: 日本語.ts; Bytes: -20.5; Id: 7.',
      'Name: none; Bytes: empty; Id: 8.',
    ]);
  });

  it('draws the same box for markdown as before', () => {
    const out = boxTable(['a', 'b'], [['1', '2']], [false, true], 40).map((l) => l.replace(/\x1b\[[0-9;]*m/g, ''));
    expect(out).toEqual(['╭───┬───╮', '│ a │ b │', '├───┼───┤', '│ 1 │ 2 │', '╰───┴───╯']);
  });
});

describe('a calculation', () => {
  it('is typeset on one line with the result in accent', () => {
    expect(lines(calc)).toEqual(['(86.40 × 1.18)/4 = 25.488', '√(4!) = 4.89897948556636']);
    expect(lines(calc, { width: 100 })).toEqual(lines(calc));
    expect(toneOf(draw(calc), '= 25.488')).toBe('accent');
  });

  it('puts the result under an expression too long to share its line', () => {
    expect(lines(calc, { width: 20 })).toEqual(['(86.40 × 1.18)/4', '= 25.488', '√(4!)', '= 4.89897948556636']);
  });
});

describe('a page', () => {
  it('shows the title, where it is from and two lines of description', () => {
    expect(lines(page)).toEqual([
      'How llama.cpp reuses a cached prefix',
      'example.com · 6 min read · 12 Dec 2026',
      'Every step resends the whole conversation, so the server',
      'keeps what it has already read and only reads the new tail…',
    ]);
    expect(lines(page, { width: 100 })).toEqual([
      'How llama.cpp reuses a cached prefix',
      'example.com · 6 min read · 12 Dec 2026',
      'Every step resends the whole conversation, so the server keeps what it has already read and only',
      'reads the new tail of it, which is why the prefix must not change.',
    ]);
  });

  it('says when only the start of the page was read', () => {
    expect(lines({ ...page, cut: true } as CardDisplay).at(-1)).toBe('Only the start of the page was read.');
  });
});

describe('a list', () => {
  it('ticks what is done and warns of what is overdue', () => {
    expect(lines(list)).toEqual([
      '☐ Renew the passport  due 20 Dec',
      '☑ Post the cards  due 1 Dec',
      '☐ Book the dentist  due 4 Jan 2027',
      '… 4 more todos',
    ]);
    expect(lines(list, { width: 100 })).toEqual(lines(list));
    expect(toneOf(draw(list), 'due 20 Dec')).toBe('warn');
    expect(toneOf(draw(list), 'due 1 Dec')).not.toBe('warn');
    expect(toneOf(draw(list), 'due 4 Jan')).not.toBe('warn');
    expect(toneOf(draw(list), '☐ ')).toBe('muted');
    expect(draw(list)[2][0].tone).toBe('accent');
  });

  it('is not overdue on the day it is due', () => {
    expect(toneOf(draw(list, { now: new Date('2026-12-20T23:00:00-05:00').getTime() }), 'due 20 Dec')).toBe('muted');
  });

  it('says it in words without glyphs', () => {
    expect(lines(list, { plain: true })).toEqual([
      'To do: Renew the passport, due 20 Dec, overdue.',
      'Done: Post the cards, due 1 Dec.',
      'To do: Book the dentist, due 4 Jan 2027.',
      '4 more todos.',
    ]);
  });

  it('marks notes and memories with a dot, and says an empty list is empty', () => {
    expect(lines({ kind: 'list', of: 'notes', items: [{ id: 1, text: 'Milk' }] })).toEqual(['· Milk']);
    expect(lines({ kind: 'list', of: 'todos', items: [] })).toEqual(['No open todos.']);
    expect(lines({ kind: 'list', of: 'memories', items: [] })).toEqual(['No memories.']);
  });
});

describe('search matches', () => {
  it('lists each file and its lines, the matches in accent', () => {
    expect(lines(matches)).toEqual([
      'src/ui/cardlines.ts',
      '  12: const card = 🎴 card;',
      '  140:',
      '… 5 more matches',
    ]);
    expect(lines(matches, { width: 100 })).toEqual(lines(matches));
    expect(
      draw(matches)[1]
        .filter((s) => s.tone === 'accent')
        .map((s) => s.text),
    ).toEqual(['card', 'card']);
  });

  it('links a path only when links are on', () => {
    expect(draw(matches, { links: true })[0][0].href).toBe('src/ui/cardlines.ts');
    expect(draw(matches)[0][0].href).toBeUndefined();
  });

  it('drops a highlight that would split a letter in two', () => {
    const split: CardDisplay = {
      kind: 'matches',
      files: [{ path: 'a', hits: [{ line: 1, text: '🎴x', spans: [[1, 3]] }] }],
      total: 1,
    };
    expect(draw(split)[1].some((s) => s.tone === 'accent')).toBe(false);
    expect(lines(split)[1]).toBe('  1: 🎴x');
  });

  it('keeps the end of a path too long for the line', () => {
    expect(lines(matches, { width: 14 })[0]).toBe('…/cardlines.ts');
  });
});

describe('compiler problems', () => {
  it('says where each is, then what', () => {
    expect(lines(problems)).toEqual([
      '✗ src/a.ts:12:5',
      "  Type 'string' is not a number.  TS2322",
      '▲ src/b.c',
      '  unused variable',
      '… 38 more problems',
    ]);
    expect(lines(problems, { width: 100 })).toEqual(lines(problems));
    expect(toneOf(draw(problems), '✗')).toBe('error');
    expect(toneOf(draw(problems), '▲')).toBe('warn');
    expect(draw(problems, { links: true })[0].find((s) => s.href)?.href).toBe('src/a.ts');
  });

  it('says it in words without glyphs', () => {
    expect(lines(problems, { plain: true, width: 100 })).toEqual([
      "Error in src/a.ts, line 12, column 5: Type 'string' is not a number. (TS2322)",
      'Warning in src/b.c: unused variable',
      '38 more problems.',
    ]);
  });
});

describe('JSON', () => {
  it('is indented with every number as it was written', () => {
    expect(lines(json)).toEqual([
      '{',
      '  "name": "quail",',
      '  "big": 12345678901234567890,',
      '  "tags": [',
      '    "a",',
      '    true,',
      '    null',
      '  ],',
      '  "none": {}',
      '}',
    ]);
    expect(lines(json, { width: 100 })).toEqual(lines(json));
    expect(toneOf(draw(json), '"name"')).toBe('muted');
    expect(toneOf(draw(json), '"quail"')).toBe('text');
    expect(toneOf(draw(json), '123456')).toBe('accent');
    expect(toneOf(draw(json), 'true')).toBe('warn');
  });

  it('shows twenty lines and counts the rest', () => {
    const long: CardDisplay = { kind: 'json', text: JSON.stringify(Array.from({ length: 40 }, (_, i) => i)) };
    const out = lines(long);
    expect(out).toHaveLength(21);
    expect(out.at(-1)).toBe('… 22 more lines');
    expect(lines(long, { plain: true }).at(-1)).toBe('22 more lines.');
  });
});

describe('the clock', () => {
  it('gives each place its day, time and how far ahead it is', () => {
    expect(lines(clock)).toEqual([
      'Tokyo    Thu 2:14 AM  +14 h',
      'Kolkata  Wed 10:44 PM  +10 h 30 min',
      'Toronto  Wed 12:14 PM  same time',
    ]);
    expect(lines(clock, { width: 100 })).toEqual(lines(clock));
  });

  it('counts behind with a minus sign', () => {
    vi.stubEnv('TZ', 'Asia/Tokyo');
    expect(lines({ kind: 'clock', at: AT, zones: [{ label: 'Toronto', timeZone: 'America/Toronto' }] })).toEqual([
      'Toronto  Wed 12:14 PM  -14 h',
    ]);
  });

  it('says its age once it is over an hour old', () => {
    expect(lines(clock, { now: AT + 60 * 60_000 })).toHaveLength(3);
    expect(lines(clock, { now: AT + 61 * 60_000 }).at(-1)).toBe('Time as of Wed 23 Dec, 12:14 PM');
    expect(lines(clock, { now: AT + 400 * 24 * 3_600_000 }).at(-1)).toBe('Time as of Wed 23 Dec 2026, 12:14 PM');
  });

  it('says it in words', () => {
    expect(lines(clock, { plain: true })).toEqual([
      'Tokyo: Thu 2:14 AM, 14 hours ahead.',
      'Kolkata: Wed 10:44 PM, 10 hours 30 minutes ahead.',
      'Toronto: Wed 12:14 PM, the same time as here.',
    ]);
  });
});

describe('every card', () => {
  it.each([1, 7, 14, 33, 60, 100])('keeps within %i columns', (width) => {
    for (const card of ALL)
      for (const plain of [false, true])
        for (const line of lines(card, { width, plain, now: AT + 7_200_000 }))
          expect(stringWidth(line), `${card.kind}: ${line}`).toBeLessThanOrEqual(width);
  });

  it('counts wide letters and emoji as two columns', () => {
    const wide: CardDisplay = { kind: 'list', of: 'notes', items: [{ id: 1, text: '漢字'.repeat(60) }] };
    for (const line of lines(wide, { width: 21 })) expect(stringWidth(line)).toBeLessThanOrEqual(21);
  });

  it('has no box or checkbox in plain form', () => {
    for (const card of ALL) expect(lines(card, { plain: true }).join('\n')).not.toMatch(/[│─╭╮╰╯☐☑✗▲]/);
  });

  it('never prints a control character from an old save', () => {
    const nasty = '\x1b]52;c;AAAA\x07a\u202eb\nc\x9b2Jd';
    const cards: CardDisplay[] = [
      { kind: 'table', title: nasty, columns: [{ label: nasty }], rows: [[nasty]] },
      { kind: 'calc', lines: [{ expression: nasty, result: nasty }] },
      { kind: 'page', url: 'https://example.com', site: nasty, title: nasty, description: nasty, words: 1, minutes: 1 },
      { kind: 'list', of: 'todos', items: [{ id: 1, text: nasty, due: nasty }] },
      { kind: 'matches', files: [{ path: nasty, hits: [{ line: 1, text: nasty, spans: [[0, 3]] }] }], total: 1 },
      { kind: 'problems', items: [{ file: nasty, severity: 'error', message: nasty, code: nasty }] },
      { kind: 'clock', at: AT, zones: [{ label: nasty, timeZone: 'Asia/Tokyo' }] },
    ];
    for (const card of cards)
      for (const plain of [false, true])
        for (const seg of draw(card, { plain, links: true, width: 100 }).flat())
          expect(`${seg.text}${seg.href ?? ''}`).not.toMatch(/[\x00-\x1f\x7f-\x9f\u202e]/);
  });
});

describe('which card a tool row draws', () => {
  it('draws an answer card folded or open, and a detail card only open', () => {
    expect(terminalCard({ card: table }, 'mcp__x__list', false)).toEqual(table);
    expect(terminalCard({ card: table }, 'run_command', false)).toBeUndefined();
    expect(terminalCard({ card: table }, 'run_command', true)).toEqual(table);
    expect(terminalCard({ card: matches }, 'grep', false)).toBeUndefined();
    expect(terminalCard({ card: matches }, 'grep', true)).toEqual(matches);
  });

  it('keeps only problems from a failed call, and nothing it cannot read', () => {
    expect(terminalCard({ card: table, isError: true }, 'x', true)).toBeUndefined();
    expect(terminalCard({ card: problems, isError: true }, 'run_command', true)).toEqual(problems);
    const bad = { kind: 'json', text: '{' } as CardDisplay;
    expect(terminalCard({ card: bad }, 'x', true)).toBeUndefined();
  });
});

describe('the tool row', () => {
  const render = (props: Record<string, unknown>) =>
    renderToString(createElement(ToolLine, { label: 'x', risk: 'safe', width: 80, ...props } as never), {
      columns: 80,
    }).replace(/\x1b\[[0-9;]*m/g, '');

  it('draws an answer card under the summary and on the compact row', () => {
    const result = { output: '', summary: '3 open', card: list };
    vi.useFakeTimers();
    vi.setSystemTime(AT);
    for (const compact of [false, true])
      expect(render({ name: 'todos', result, compact })).toContain('☐ Renew the passport');
  });

  it('draws a detail card in place of the raw output, only when opened', () => {
    const result = { output: '', summary: '7 matches', display: 'raw grep output', card: matches };
    const folded = render({ name: 'grep', result });
    expect(folded).toContain('raw grep output');
    expect(folded).not.toContain('12: const card');
    const open = render({ name: 'grep', result, expanded: true });
    expect(open).toContain('12: const card');
    expect(open).not.toContain('raw grep output');
  });

  it('keeps the problems of a failed compile', () => {
    const result = { output: 'tsc failed', isError: true, summary: 'exit 2', card: problems };
    expect(render({ name: 'run_command', result, expanded: true })).toContain('✗ src/a.ts:12:5');
  });

  it('draws JSON in the opened row', () => {
    const result = { output: '', summary: 'exit 0', card: json };
    expect(render({ name: 'run_command', result, expanded: true })).toContain('"name": "quail"');
  });
});
