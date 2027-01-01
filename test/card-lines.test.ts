import { renderToString } from 'ink';
import { createElement } from 'react';
import stringWidth from 'string-width';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  CalcCard,
  CardDisplay,
  ClockCard,
  GraphCard,
  ListCard,
  MatchesCard,
  TableCard,
} from '../src/interaction/card';
import { setLinks } from '../src/links';
import { type CardLine, cardLines, terminalCard } from '../src/ui/cardlines';
import { ToolLine } from '../src/ui/components';
import { boxTable } from '../src/ui/markdown';
import { displayText } from '../src/util/text';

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
const graph: GraphCard = { kind: 'graph', formulas: ['sin(x)', 'x^2/4'], x: [-5, 5], y: [-1.3625, 6.6125] };
const ALL: CardDisplay[] = [table, calc, page, list, matches, problems, json, clock, graph];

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

  it('does not double a full stop when read aloud', () => {
    const dotted: TableCard = { kind: 'table', title: 'Why?', columns: [{ label: 'Note' }], rows: [['Done.']] };
    expect(lines(dotted, { plain: true })).toEqual(['Why? Table with 1 row.', 'Note: Done.']);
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

  it('puts ≈ before a result the calculator rounded, not after an equals sign', () => {
    const rounded: CardDisplay = { kind: 'calc', lines: [{ expression: '1 / 3', result: '≈ 0.333333333333' }] };
    expect(lines(rounded)).toEqual(['1/3 ≈ 0.333333333333']);
    expect(lines(rounded, { width: 16 })).toEqual(['1/3', '≈ 0.333333333333']);
    expect(lines(rounded, { plain: true })).toEqual(['1 / 3 ≈ 0.333333333333']);
  });

  it('puts the result under an expression too long to share its line', () => {
    expect(lines(calc, { width: 20 })).toEqual(['(86.40 × 1.18)/4', '= 25.488', '√(4!)', '= 4.89897948556636']);
  });
});

describe('calculations left out', () => {
  const more: CardDisplay = { ...(calc as CalcCard), more: 3 };

  it('are counted on a last line', () => {
    expect(lines(more).at(-1)).toBe('… 3 more calculations');
    expect(lines(more, { plain: true }).at(-1)).toBe('3 more calculations.');
    expect(lines({ ...(calc as CalcCard), more: 1 }).at(-1)).toBe('… 1 more calculation');
    expect(toneOf(draw(more), 'more calculations')).toBe('faint');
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

  it('does not put a full stop after one that is there', () => {
    const said: ListCard = {
      kind: 'list',
      of: 'todos',
      items: [
        { id: 1, text: 'Buy milk.' },
        { id: 2, text: 'Really?' },
        { id: 3, text: 'He said "go."' },
        { id: 4, text: 'Call (mum)' },
        { id: 5, text: 'Water the plants.', due: '2027-01-04' },
      ],
    };
    expect(lines(said, { plain: true })).toEqual([
      'To do: Buy milk.',
      'To do: Really?',
      'To do: He said "go."',
      'To do: Call (mum).',
      'To do: Water the plants, due 4 Jan 2027.',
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

  const WHY = 'Quail stopped counting or could not read every file.';

  it('gives a floor, never a count, when the search was not complete', () => {
    const partial = { ...(matches as MatchesCard), partial: true as const };
    expect(lines(partial).slice(-2)).toEqual(['… 7+ matches, at least 5 not shown', WHY]);
    expect(lines(partial, { plain: true }).slice(-2)).toEqual(['7+ matches, at least 5 not shown.', WHY]);
    const { more: _, ...all } = partial;
    const shown: CardDisplay = { ...all, total: 2 };
    expect(lines(shown).slice(-2)).toEqual(['… 2+ matches', WHY]);
    for (const card of [partial, shown])
      for (const plain of [false, true])
        expect(lines(card, { plain, width: 100 }).join('\n')).not.toMatch(/(?<!at least )\b\d+ more/);
  });

  it('wraps what it says of an incomplete search rather than cutting it', () => {
    const partial: CardDisplay = { ...(matches as MatchesCard), partial: true };
    const out = lines(partial, { width: 24 });
    expect(out.join(' ')).toContain('at least 5 not shown Quail stopped counting or could not read every file.');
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

  const found = (text: string, spans: [number, number][]): CardDisplay => ({
    kind: 'matches',
    files: [{ path: 'a', hits: [{ line: 1, text, spans }] }],
    total: 1,
  });
  const accented = (card: CardLine[]) =>
    card
      .flat()
      .filter((s) => s.tone === 'accent')
      .map((s) => s.text);

  it.each([
    ['a keycap', 'step 1️⃣ of the plan and more words', [5, 6] as [number, number]],
    ['a decomposed accent', 'the cafe\u0301 on the corner of the street', [4, 8] as [number, number]],
  ])('does not mark part of %s', (_name, text, span) => {
    const card = found(text, [span]);
    expect(accented(draw(card, { width: 24 }))).toEqual([]);
    for (const line of lines(card, { width: 24 })) expect(stringWidth(line)).toBeLessThanOrEqual(24);
  });

  it('starts a long line shortly before a match that would be cut off', () => {
    const text = `${'a'.repeat(100)}needle and ${'b'.repeat(40)}`;
    const card = found(text, [[100, 106]]);
    const line = lines(card, { width: 40 })[1];
    expect(line).toBe(`  1: …${'a'.repeat(10)}needle and ${'b'.repeat(12)}…`);
    expect(accented(draw(card, { width: 40 }))).toEqual(['needle']);
  });

  it('keeps a match in view on a narrow line, after wide letters too', () => {
    const card = found(`${'漢'.repeat(50)}needle`, [[50, 56]]);
    for (const width of [14, 20, 33]) {
      expect(accented(draw(card, { width }))).toEqual(['needle']);
      expect(stringWidth(lines(card, { width })[1])).toBeLessThanOrEqual(width);
    }
  });

  it('adds no ellipsis in front of a match that starts the line', () => {
    const card = found('n'.repeat(80), [[0, 70]]);
    expect(lines(card, { width: 40 })[1]).toBe(`  1: ${'n'.repeat(34)}…`);
  });

  it('leaves a line alone when its match already shows', () => {
    const card = found(`needle ${'b'.repeat(80)}`, [[0, 6]]);
    expect(lines(card, { width: 40 })[1].startsWith('  1: needle b')).toBe(true);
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

  it('does not lose a minute to the seconds past one', () => {
    const late: CardDisplay = { ...(clock as ClockCard), at: AT + 45_000 };
    expect(lines(late, { now: AT + 45_000 })).toEqual(lines(clock));
  });

  it('counts from UTC when the machine names no zone', () => {
    vi.stubEnv('TZ', '');
    expect(lines({ kind: 'clock', at: AT, zones: [{ label: 'Tokyo', timeZone: 'Asia/Tokyo' }] })).toEqual([
      'Tokyo  Thu 2:14 AM  +9 h',
    ]);
  });

  it('says its age once it is over an hour old', () => {
    expect(lines(clock, { now: AT + 60 * 60_000 })).toHaveLength(3);
    expect(lines(clock, { now: AT + 61 * 60_000 }).at(-1)).toBe('Times from Wed 23 Dec, 12:14 PM');
    expect(lines(clock, { now: AT + 400 * 24 * 3_600_000 }).at(-1)).toBe('Times from Wed 23 Dec 2026, 12:14 PM');
  });

  it('says it in words', () => {
    expect(lines(clock, { plain: true })).toEqual([
      'Tokyo: Thu 2:14 AM, 14 hours ahead.',
      'Kolkata: Wed 10:44 PM, 10 hours 30 minutes ahead.',
      'Toronto: Wed 12:14 PM, the same time as here.',
    ]);
  });
});

describe('a graph', () => {
  it('draws its curves between two axes, under a legend', () => {
    expect(lines(graph)).toEqual([
      '━━ sin(x)   ━━ x²/4',
      '  │⣀                           │                           ⣀',
      '6 ┤⠈⣆                          │                          ⣰⠁',
      '  │ ⠈⢢⡀                        │                        ⢀⡔⠁',
      '  │   ⠳⡀                       │                       ⢀⠞',
      '4 ┤    ⠈⢆                      │                      ⡰⠁',
      '  │     ⠈⠣⣄                    │                    ⣠⠜⠁',
      '  │       ⠘⠦⡀                  │                  ⢀⠴⠃',
      '  │         ⠘⢄⡀                │                ⢀⡠⠃',
      '2 ┤           ⠙⢄⡀              │              ⢀⡠⠋',
      '  │             ⠘⠦⣄            │            ⣠⠴⠃',
      '  │⠤⠤⠤⠤⠤⣀         ⠈⠓⠦⣀         │    ⣀⡠⠤⠤⠤⣤⠴⢞⡁',
      '  │      ⠉⠓⠤⣀        ⠈⠉⠲⠤⣄⣀    │⢀⡠⠒⠋⣀⣠⠤⠖⠉⠁  ⠈⠙⠢⢄⡀',
      '0 ┤─────────⠈⠓⢦⣀──────────⠈⠉⠉⣒⡲⠞⠓⠒⠉⠉⠁───────────⠙⠲⣄⡀────────',
      '  │             ⠙⠢⢤⣀     ⣀⣠⠔⠚⠁ │                   ⠈⠓⠤⣄⡀',
      '  │                 ⠉⠉⠉⠉⠉⠁     │                       ⠉⠉⠉⠉⠉',
      '  └─────┬───────────┬──────────┬──────────┬───────────┬─────',
      '       -4          -2          0          2           4',
    ]);
  });

  it('grows with the terminal, up to eighty columns', () => {
    expect(lines(graph, { width: 100 })).toEqual([
      '━━ sin(x)   ━━ x²/4',
      '   │⡀                                     │                                    ⢀',
      ' 6 ┤⠙⢆                                    │                                   ⡰⠋',
      '   │  ⠳⢄                                  │                                 ⡠⠞',
      ' 5 ┤   ⠈⠳⡀                                │                               ⢀⠞⠁',
      '   │     ⠈⢦⡀                              │                             ⢀⡴⠁',
      ' 4 ┤       ⠑⢄⡀                            │                           ⢀⡠⠊',
      '   │         ⠙⢦⡀                          │                         ⢀⡴⠋',
      ' 3 ┤           ⠘⢦⡀                        │                       ⢀⡴⠃',
      '   │             ⠈⠢⢄⡀                     │                    ⢀⡠⠔⠁',
      ' 2 ┤                ⠙⠢⣀                   │                  ⣀⠔⠋',
      '   │                  ⠈⠑⠦⣄⡀               │              ⢀⣠⠴⠊⠁',
      ' 1 ┤⠚⠉⠉⠉⠒⠒⠢⠤⣀⡀            ⠉⠓⠤⣀⡀           │   ⢀⣀⡤⠴⠒⠒⠋⢉⣉⠵⠚⠛⠤⢤⣀',
      '   │         ⠈⠙⠲⢄⡀            ⠈⠙⠒⠦⢤⣀⣀⡀    ⢀⣠⠴⠊⢉⣀⣀⡤⠴⠒⠋⠁       ⠉⠒⠤⣀',
      ' 0 ┤─────────────⠈⠑⠢⢄⡀───────────────⠈⠉⣩⠽⠋⠉⠉⠉⠉⠁──────────────────⠉⠒⠤⣀───────────',
      '   │                 ⠈⠑⠲⠤⣄⣀⡀     ⣀⣀⠤⠔⠚⠉   │                         ⠈⠉⠒⠤⢤⣀⡀',
      '-1 ┤                       ⠉⠉⠉⠉⠉⠉⠁        │                               ⠈⠉⠉⠉⠉⠉',
      '   └┬──────┬───────┬──────┬───────┬───────┬──────┬───────┬──────┬───────┬──────┬',
      '   -5     -4      -3     -2      -1       0      1       2      3       4      5',
    ]);
    expect(lines(graph, { width: 200 })).toEqual(lines(graph, { width: 100 }));
  });

  it('gives each curve a colour, and its formula the same mark', () => {
    const four: GraphCard = { kind: 'graph', formulas: ['1', '2', '3', '4'], x: [0, 1], y: [0, 5] };
    const drawn = draw(four, { width: 100 });
    const marks = drawn[0].filter((s) => s.text.startsWith('━━')).map((s) => s.tone);
    expect(marks).toEqual(['curve1', 'curve2', 'curve3', 'curve4']);
    const dots = drawn.flat().filter((s) => /[\u2800-\u28ff]/.test(s.text));
    expect([...new Set(dots.map((s) => s.tone))]).toEqual(['curve4', 'curve3', 'curve2', 'curve1']);
  });

  it('draws no line through a pole, and none outside the graph', () => {
    for (const formula of ['1/x', '1/x^2', 'tan(x)']) {
      const plot = lines({ kind: 'graph', formulas: [formula], x: [-2, 2], y: [-3, 3] }).slice(1, -2);
      const dotted = plot.map((line) => [...line].map((c) => /[\u2800-\u28ff]/.test(c)));
      const across = Math.max(...dotted.map((row) => row.length));
      for (let column = 0; column < across; column++)
        expect(
          dotted.every((row) => row[column]),
          `${formula}, column ${column}`,
        ).toBe(false);
    }
    const away = lines({ kind: 'graph', formulas: ['x+100'], x: [-2, 2], y: [-3, 3] }).slice(1);
    expect(away.join('')).not.toMatch(/[\u2800-\u28ff]/);
  });

  it('dots the points of a curve that has no more than points', () => {
    const plot = lines({ kind: 'graph', formulas: ['x!'], x: [0, 5], y: [-5, 126] }).slice(1, -2);
    expect(plot.join('').match(/[\u2800-\u28ff]/g)).toHaveLength(6);
  });

  it('wraps a legend that is longer than a line', () => {
    const long: GraphCard = { ...graph, formulas: [Array(40).fill('x').join(' + '), 'x'] };
    const [first, second] = lines(long);
    expect(first).toMatch(/^━━ x \+/);
    expect(second).toMatch(/^ {3}\S/);
  });

  const SENTENCES = [
    'Graph of sin(x); x^2/4.',
    'sin(x), for x from -5 to 5: zeros near x = -3.142, 0 and 3.142; peaks near (-4.712, 1) and (1.571, 1); lows near (-1.571, -1) and (4.712, -1).',
    'x^2/4, for x from -5 to 5: a zero near x = 0; no peaks; a low near (0, 0).',
    'sin(x) and x^2/4 cross near (0, 0) and (1.934, 0.9349).',
  ];
  it('says what the curves do in words, and where there is no room to draw them too', () => {
    expect(lines(graph, { plain: true, width: 200 })).toEqual(SENTENCES);
    expect(lines(graph, { width: 15 }).join(' ')).toBe(SENTENCES.join(' '));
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

  // The reader refuses such a card (test/card-display.test.ts); this is for one it would let through.
  const nasty = '\x1b]52;c;AAAA\x07a\u202eb\nc\x9b2Jd\u2067e';
  const NASTY: { [K in CardDisplay['kind']]: Extract<CardDisplay, { kind: K }> } = {
    table: { kind: 'table', title: nasty, columns: [{ label: nasty }], rows: [[nasty]] },
    calc: { kind: 'calc', lines: [{ expression: nasty, result: nasty }] },
    page: {
      kind: 'page',
      url: 'https://example.com',
      site: nasty,
      title: nasty,
      description: nasty,
      words: 1,
      minutes: 1,
    },
    list: { kind: 'list', of: 'todos', items: [{ id: 1, text: nasty, due: nasty }] },
    matches: { kind: 'matches', files: [{ path: nasty, hits: [{ line: 1, text: nasty, spans: [[0, 3]] }] }], total: 1 },
    problems: { kind: 'problems', items: [{ file: nasty, severity: 'error', message: nasty, code: nasty }] },
    json: { kind: 'json', text: `{"${nasty}":["${nasty}"]}` },
    clock: { kind: 'clock', at: AT, zones: [{ label: nasty, timeZone: 'Asia/Tokyo' }] },
    graph: { kind: 'graph', formulas: [nasty], x: [0, 1], y: [0, 1] },
  };

  it.each(Object.entries(NASTY))('prints %s with nothing in it that a terminal acts on', (_, card) => {
    for (const plain of [false, true])
      for (const width of [40, 100]) {
        const segs = draw(card, { plain, links: true, width }).flat();
        // Shown, and already as displayText leaves any other name or label.
        expect(segs.map((s) => s.text).join('')).toMatch(/a/);
        for (const { text, href = '' } of segs) expect([text, href]).toEqual([displayText(text), displayText(href)]);
      }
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
