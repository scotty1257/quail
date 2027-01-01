import { act, createElement } from 'react';
import type { Root } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Cell, ClockCard, ListCard, MatchesCard, PageCard, TableCard } from '../src/interaction/card';
import { isPlainNumberColumn, minutesAhead } from '../src/interaction/cardwords';
import {
  calcView,
  changedFile,
  clockView,
  JSON_PAGE,
  type JsonNode,
  jsonTree,
  listView,
  matchesView,
  nextSort,
  pageView,
  problemsView,
  TODO_GONE,
  tableView,
} from '../web/src/cards';
import { type Connection, type EventFrame, RequestError } from '../web/src/connection';
import { type TickTodo, tickTodo } from '../web/src/ticks';
import { CSS, declared, decls, rulesOf } from './css';
import { FakeEvent, type FakeNode, installFakeWindow } from './fake-dom';

/** Thursday 24 December 2026, 20:42:45 UTC: 45 seconds in, which a zone's difference must not turn into a minute. */
const AT = Date.UTC(2026, 11, 24, 20, 42, 45);
const HOUR = 60 * 60 * 1000;
const CLOCK = { now: AT + 60_000, locale: 'en-US', timeZone: 'UTC' };

const STATES: TableCard = {
  kind: 'table',
  title: 'States',
  columns: [{ label: 'State' }, { label: 'Birds', numeric: true }, { label: 'Year', numeric: true }],
  rows: [
    ['Texas', 9, 2024],
    ['Ohio', 1200.5, 2025],
    ['Iowa', null, 2026],
    ['Kansas', 80, 2023],
  ],
};
const many = (n: number): TableCard => ({
  kind: 'table',
  columns: [{ label: 'N', numeric: true }],
  rows: Array.from({ length: n }, (_, i) => [i]),
});
const column = (card: TableCard, at: number, sort?: Parameters<typeof tableView>[1]) =>
  tableView(card, sort).rows.map((row) => row[at]);

describe('a table card', () => {
  it('orders a numeric column by number, not by its text, with a gap last either way', () => {
    expect(column(STATES, 0, { column: 1, descending: false })).toEqual(['Texas', 'Kansas', 'Ohio', 'Iowa']);
    expect(column(STATES, 0, { column: 1, descending: true })).toEqual(['Ohio', 'Kansas', 'Texas', 'Iowa']);
  });

  it('starts a numeric column at its largest and a text one at its first, then turns, then goes back', () => {
    const down = nextSort(STATES, undefined, 1);
    expect(down).toEqual({ column: 1, descending: true });
    const up = nextSort(STATES, down, 1);
    expect(up).toEqual({ column: 1, descending: false });
    expect(nextSort(STATES, up, 1)).toBeUndefined();
    expect(nextSort(STATES, down, 0)).toEqual({ column: 0, descending: false });
  });

  it('sorts every row of a long table, not only the ones on show', () => {
    expect(column(many(14), 0, { column: 0, descending: true })[0]).toBe('13');
  });

  it('puts numbers before text, and orders numbers written as text by their value', () => {
    const sorted = (...cells: Cell[]) =>
      column({ kind: 'table', columns: [{ label: 'V' }], rows: cells.map((c) => [c]) }, 0, {
        column: 0,
        descending: false,
      });
    expect(sorted('x', -3, '10', '-5', 2, 'a', '-4')).toEqual(['-5', '-4', '-3', '2', '10', 'a', 'x']);
    expect(sorted('1.5', '1.25', '1.3')).toEqual(['1.25', '1.3', '1.5']);
  });

  it('keeps the order of the tool for equal rows, both ways', () => {
    const card: TableCard = {
      ...STATES,
      rows: [
        ['b', 1, 1],
        ['a', 1, 1],
        ['c', 2, 1],
      ] as Cell[][],
    };
    expect(column(card, 0, { column: 1, descending: false })).toEqual(['b', 'a', 'c']);
    expect(column(card, 0, { column: 1, descending: true })).toEqual(['c', 'b', 'a']);
  });

  it('writes a column to one count of decimals, grouped, but never groups a year', () => {
    expect(column(STATES, 1)).toEqual(['9.0', '1,200.5', null, '80.0']);
    expect(column(STATES, 2)).toEqual(['2024', '2025', '2026', '2023']);
  });

  it('leaves a number with a long tail as it is, and does not pad its column to match', () => {
    const card: TableCard = {
      kind: 'table',
      columns: [{ label: 'V', numeric: true }],
      rows: [[0.1 + 0.2], [1], [1e-7]],
    };
    expect(column(card, 0)).toEqual(['0.30000000000000004', '1.0000', '1e-7']);
  });

  it('shows ten rows until it is opened, and scrolls once opened past twenty', () => {
    expect(tableView(many(10)).toggle).toBeUndefined();
    const shut = tableView(many(14));
    expect([shut.rows.length, shut.toggle, shut.scrolls]).toEqual([10, 'Show all 14 rows', false]);
    const open = tableView(many(14), undefined, true);
    expect([open.rows.length, open.toggle, open.scrolls]).toEqual([14, 'Show the first 10 rows', false]);
    expect(tableView(many(21), undefined, true).scrolls).toBe(true);
  });

  it('says how many rows were left out, and then gives no count of its own', () => {
    const view = tableView({ ...STATES, more: 1104 });
    expect([view.count, view.left]).toEqual([undefined, '1,104 more rows were left out.']);
    expect(tableView(STATES).count).toBe('4 rows');
    expect(tableView({ ...STATES, more: 1 }).left).toBe('1 more row was left out.');
  });

  it('sets a column of commit hashes in the code face, and not one of plain numbers', () => {
    const of = (...cells: string[]) =>
      tableView({ kind: 'table', columns: [{ label: 'C' }], rows: cells.map((c) => [c]) }).columns[0].look;
    expect(of('bafee596', '2caae054')).toBe('code');
    expect(of('12345678', '87654321')).toBe('short');
    expect(of('x'.repeat(80))).toBe('long');
  });
});

describe('a column of names in figures', () => {
  it('is told by a word of its label', () => {
    for (const label of ['id', 'userId', 'user_id', 'Year', 'Port', 'Zip code', 'No.', 'Number'])
      expect(isPlainNumberColumn(label, [123456]), label).toBe(true);
    for (const label of ['Width', 'Note', 'Numbers', 'Airports', 'Paid'])
      expect(isPlainNumberColumn(label, [123456]), label).toBe(false);
  });

  it('is told by every value being a year, whatever gaps there are', () => {
    expect(isPlainNumberColumn('Season', [1900, null, 2100])).toBe(true);
    expect(isPlainNumberColumn('Season', [2024, 2101])).toBe(false);
    expect(isPlainNumberColumn('Season', [2024.5])).toBe(false);
    expect(isPlainNumberColumn('Season', [null])).toBe(false);
  });
});

describe('a calculation card', () => {
  const tex = (expression: string, result = '1') =>
    calcView({ kind: 'calc', lines: [{ expression, result }] }).lines[0];

  it('groups thousands and stacks a fraction at full size', () => {
    const line = tex('1234567 / 1000', '1234.5678');
    expect(line.expression).toBe('\\displaystyle \\frac{1{,}234{,}567}{1{,}000}');
    expect(line.result).toBe('\\displaystyle = 1{,}234.5678');
  });

  it('puts ≈ before a result the calculator rounded, not after an equals sign', () => {
    expect(tex('10000 / 3', '≈ 3333.33333333').result).toBe('\\displaystyle \\approx 3{,}333.33333333');
  });

  it('does not take the comma between two arguments for a separator', () => {
    expect(tex('round(12345, 2)').expression).toContain('12{,}345');
  });

  it('names itself by how many there are, and says what a merged one left out', () => {
    const line = { expression: '1+1', result: '2' };
    expect(calcView({ kind: 'calc', lines: [line] }).name).toBe('Calculation');
    const view = calcView({ kind: 'calc', lines: [line, line], more: 3 });
    expect([view.name, view.left]).toEqual(['2 calculations', '3 more calculations']);
  });
});

const PAGE: PageCard = {
  kind: 'page',
  url: 'https://example.org/quail',
  site: 'example.org',
  title: 'Quail',
  description: 'About quail.',
  words: 4100,
  minutes: 18,
  published: '2026-11-18',
  cut: true,
};

describe('a page card', () => {
  it('says its site, its length, its date in no time zone, and that only its start was read', () => {
    expect(pageView(PAGE, 'en-US').facts).toEqual([
      'example.org',
      '18 min read',
      'Nov 18, 2026',
      'Quail read only the start',
    ]);
  });

  it('gives no address for one that is not http(s)', () => {
    expect(pageView({ ...PAGE, url: 'javascript:alert(1)' }).url).toBeUndefined();
    expect(pageView({ ...PAGE, url: 'http://example.org/' }).url).toBe('http://example.org/');
  });
});

describe('a list card', () => {
  const todos: ListCard = {
    kind: 'list',
    of: 'todos',
    changed: 2,
    items: [
      { id: 1, text: 'Late', due: '2026-12-21' },
      { id: 2, text: 'Ticked', due: '2026-12-24', done: true },
      { id: 3, text: 'Now', due: '2026-12-24' },
      { id: 4, text: 'Next', due: '2026-12-25' },
      { id: 5, text: 'Later', due: '2027-01-09' },
      { id: 6, text: 'Vague', due: 'soon' },
      { id: 7, text: 'Free' },
      { id: 8, text: 'Old', done: true },
    ],
  };
  const notes = (card: ListCard, clock = CLOCK) => listView(card, clock).items.map((item) => item.note);

  it('tells each due day by the reader’s today', () => {
    expect(notes(todos)).toEqual([
      'Overdue since Dec 21',
      'Just done',
      'Today',
      'Tomorrow',
      'Sat, Jan 9',
      'soon',
      undefined,
      'Done',
    ]);
    // In Auckland it is already the 25th.
    expect(notes(todos, { ...CLOCK, timeZone: 'Pacific/Auckland' }).slice(2, 4)).toEqual([
      'Overdue since Dec 24',
      'Today',
    ]);
  });

  it('counts the open ones, unless some were left out', () => {
    expect(listView(todos, CLOCK).count).toBe('6 open');
    const cut = listView({ ...todos, more: 11 }, CLOCK);
    expect([cut.count, cut.left]).toEqual([undefined, '11 more todos were left out.']);
  });

  it('dates a note by the day it was saved, with the year once that is over', () => {
    const saved: ListCard = {
      kind: 'list',
      of: 'notes',
      items: [
        { id: 1, text: 'a', created: Date.UTC(2026, 11, 12) },
        { id: 2, text: 'b', created: Date.UTC(2025, 11, 12) },
      ],
    };
    expect(notes(saved)).toEqual(['Dec 12', 'Dec 12, 2025']);
    expect(listView(saved, CLOCK).count).toBe('2 notes');
  });

  it('has words for an empty list', () => {
    expect(listView({ kind: 'list', of: 'todos', items: [] }, CLOCK).none).toBe('Nothing on your list.');
  });
});

describe('a matches card', () => {
  const line = (text: string, spans: [number, number][]) => {
    const card: MatchesCard = {
      kind: 'matches',
      files: [{ path: 'a.ts', hits: [{ line: 4, text, spans }] }],
      total: 1,
    };
    return matchesView(card)
      .files[0].lines[0].parts.map((p) => (p.hit ? `[${p.text}]` : p.text))
      .join('');
  };

  it('marks what matched, by UTF-16 offsets', () => {
    expect(
      line('a quail, a quail', [
        [2, 7],
        [11, 16],
      ]),
    ).toBe('a [quail], a [quail]');
    expect(line('🐦 quail', [[3, 8]])).toBe('🐦 [quail]');
  });

  it('leaves unmarked a match that would split a character as it is seen', () => {
    const keycap = '1\uFE0F\u20E3 one';
    expect(line(keycap, [[0, 1]])).toBe(keycap);
    expect(line(keycap, [[0, 3]])).toBe('[1\uFE0F\u20E3] one');
    const accented = 'cafe\u0301 au lait';
    expect(line(accented, [[0, 4]])).toBe(accented);
    expect(
      line(accented, [
        [0, 4],
        [6, 8],
      ]),
    ).toBe('cafe\u0301 [au] lait');
  });

  it('counts each file and what was left out', () => {
    const hit = { line: 1, text: 'x' };
    const card: MatchesCard = {
      kind: 'matches',
      query: 'x',
      files: [
        { path: 'a', hits: [hit, hit] },
        { path: 'b', hits: [hit] },
      ],
      total: 5,
      more: 2,
    };
    const view = matchesView(card);
    expect(view.files.map((f) => f.count)).toEqual(['2 matches', '1 match']);
    expect([view.name, view.left]).toEqual(['Matches for x', ['2 more matches were left out.']]);
  });

  it('gives only a floor for a search that stopped counting or skipped a file', () => {
    const hit = { line: 1, text: 'x' };
    const card: MatchesCard = {
      kind: 'matches',
      files: [{ path: 'a', hits: [hit, hit] }],
      total: 7,
      more: 5,
      partial: true,
    };
    const why = 'Quail stopped counting or could not read every file.';
    expect(matchesView(card).left).toEqual(['7+ matches, at least 5 not shown', why]);
    expect(matchesView(card).files[0].count).toBe('2+ matches');
    const all = matchesView({ ...card, files: [{ path: 'a', hits: [hit] }], total: 1, more: undefined });
    expect([all.left, all.files[0].count]).toEqual([['1+ matches', why], '1+ matches']);
  });
});

describe('a problems card', () => {
  it('counts errors and warnings and says where each one is', () => {
    const view = problemsView({
      kind: 'problems',
      items: [
        { file: 'src/a.ts', line: 12, column: 5, severity: 'error', message: 'No', code: 'TS2345' },
        { file: 'src/b.ts', line: 3, severity: 'error', message: 'No' },
        { file: 'src/c.ts', column: 5, severity: 'warning', message: 'Hm' },
      ],
      more: 4,
    });
    expect(view.count).toBe('2 errors, 1 warning');
    expect(view.items.map((i) => `${i.word} ${i.where}`)).toEqual([
      'Error src/a.ts:12:5',
      'Error src/b.ts:3',
      'Warning src/c.ts',
    ]);
    expect(view.left).toBe('4 more problems were left out.');
  });
});

describe('a path that opens in the Changes pane', () => {
  it('is one this turn changed, whether or not it is written from the folder', () => {
    expect(changedFile('src/a.ts', ['/work/src/a.ts'], '/work')).toBe('src/a.ts');
    expect(changedFile('/work/src/a.ts', ['src/a.ts'], '/work')).toBe('src/a.ts');
    expect(changedFile('src/b.ts', ['src/a.ts'], '/work')).toBeUndefined();
  });

  it('is never a file of the same name in another folder', () => {
    expect(changedFile('package.json', ['web/package.json'], '/work')).toBeUndefined();
    expect(changedFile('src/index.ts', ['web/src/index.ts'], '/work')).toBeUndefined();
    expect(changedFile('web/package.json', ['package.json'], '/work', 'any')).toBeUndefined();
  });

  it('may start with ./, as gcc writes it', () => {
    expect(changedFile('./src/a.ts', ['src/a.ts'], '/work')).toBe('src/a.ts');
    expect(changedFile('./src/a.ts', ['web/src/a.ts'], '/work', 'any')).toBe('web/src/a.ts');
    expect(changedFile('./a.ts', ['web/a.ts'], '/work', 'any')).toBeUndefined();
    expect(changedFile('src/a.ts', ['./src/a.ts'], '/work')).toBe('src/a.ts');
  });

  it('is never the end of a changed file outside the project', () => {
    expect(changedFile('src/a.ts', ['/tmp/src/a.ts'], '/work', 'any')).toBeUndefined();
    expect(changedFile('src/a.ts', ['~/src/a.ts'], '/work', 'any')).toBeUndefined();
    expect(changedFile('src/a.ts', ['/tmp/src/a.ts', 'web/src/a.ts'], '/work', 'any')).toBe('web/src/a.ts');
  });

  it('may be the end of a changed path for a compiler, which can run in a folder of the project', () => {
    const of = (path: string, ...changed: string[]) => changedFile(path, changed, '/work', 'any');
    expect(of('src/index.ts', 'web/src/index.ts')).toBe('web/src/index.ts');
    expect(of('src/index.ts', 'web/src/index.ts', 'src/index.ts')).toBe('src/index.ts');
    // Two could be meant, or the name alone says nothing of where: then none is opened.
    expect(of('src/index.ts', 'web/src/index.ts', 'app/src/index.ts')).toBeUndefined();
    expect(of('index.ts', 'web/index.ts')).toBeUndefined();
    expect(of('/other/src/index.ts', 'src/index.ts')).toBeUndefined();
  });
});

describe('a JSON tree', () => {
  /** The tree written back out, so a test reads it at a glance. */
  const flat = (n: JsonNode): unknown =>
    n.children.length > 0 ? n.children.map((c) => [c.key, flat(c)]) : `${n.type} ${n.text}`;

  it('keeps the order, the names and the numbers as they were written', () => {
    expect(
      flat(jsonTree('{"b": 12345678901234567890, "2": "\\u00e9 \\"q\\"", "1": [true, null], "": {}, "e": []}')),
    ).toEqual([
      ['b', 'number 12345678901234567890'],
      ['2', 'string "é \\"q\\""'],
      [
        '1',
        [
          ['0', 'word true'],
          ['1', 'word null'],
        ],
      ],
      ['', 'object {}'],
      ['e', 'list []'],
    ]);
  });

  it('says how much a list and an object hold', () => {
    const tree = jsonTree('{"a": [1, 2], "b": {"c": 1}}');
    expect([tree.text, tree.size]).toEqual(['{ }', '2 keys']);
    expect(tree.children.map((c) => [c.text, c.size])).toEqual([
      ['[ ]', '2 items'],
      ['{ }', '1 key'],
    ]);
  });

  it('reads brackets, commas and colons inside a string as text', () => {
    expect(flat(jsonTree('["a:[1,2]", ":"]'))).toEqual([
      ['0', 'string "a:[1,2]"'],
      ['1', 'string ":"'],
    ]);
  });
});

describe('a clock card', () => {
  const clock = (zones: [string, string][], at = AT): ClockCard => ({
    kind: 'clock',
    at,
    zones: zones.map(([label, timeZone]) => ({ label, timeZone })),
  });
  const PORTLAND: [string, string] = ['Portland', 'America/Los_Angeles'];
  const apart = (zone: string, at = AT) => clockView(clock([PORTLAND, ['There', zone]], at), CLOCK).zones[1].apart;

  it('says each place’s time, its day where that differs, and how far it is from the reader', () => {
    const view = clockView(clock([PORTLAND, ['Tokyo', 'Asia/Tokyo']]), CLOCK);
    expect(view.name).toBe('The time in Portland and Tokyo');
    expect(view.zones).toEqual([
      { label: 'Portland', time: '12:42 PM', day: 'Thursday, Dec 24', tag: undefined, apart: 'Your time' },
      { label: 'Tokyo', time: '5:42 AM', day: 'Friday, Dec 25', tag: 'Tomorrow', apart: '17 hours ahead of you' },
    ]);
  });

  it('compares whole minutes, so 45 seconds past one take nothing off', () => {
    expect(minutesAhead(AT, 'Asia/Tokyo', 'America/New_York')).toBe(14 * 60);
    expect(minutesAhead(AT, 'America/New_York', 'Asia/Tokyo')).toBe(-14 * 60);
    expect(minutesAhead(AT, 'Asia/Kolkata', 'UTC')).toBe(330);
    expect(apart('Asia/Kolkata')).toBe('13.5 hours ahead of you');
    expect(apart('Pacific/Honolulu')).toBe('2 hours behind you');
    expect(apart('America/Denver')).toBe('1 hour ahead of you');
    expect(apart('America/Los_Angeles')).toBe('Same time as you');
  });

  it('says when it is from once it is over an hour old, and drops the day’s tag, which would be wrong by then', () => {
    const card = clock([PORTLAND, ['Tokyo', 'Asia/Tokyo']]);
    expect(clockView(card, { ...CLOCK, now: AT + HOUR }).age).toBeUndefined();
    const old = clockView(card, { ...CLOCK, now: AT + HOUR + 1 });
    expect(old.age).toBe('Times from Thu, Dec 24, 8:42 PM');
    expect(old.zones[1].tag).toBeUndefined();
  });
});

// ── the views ───────────────────────────────────────────────────────────────

let win = installFakeWindow();
let createRoot: typeof import('react-dom/client').createRoot;
let CardView: typeof import('../web/src/views/CardView').CardView;
type CardProps = Parameters<typeof CardView>[0];
const mounted: { root: Root; node: FakeNode }[] = [];

beforeAll(async () => {
  ({ createRoot } = await import('react-dom/client'));
  ({ CardView } = await import('../web/src/views/CardView'));
});

beforeEach(() => {
  win = installFakeWindow();
});

afterEach(async () => {
  for (const { root } of mounted.splice(0)) await act(async () => root.unmount());
  vi.unstubAllGlobals();
});

const props = (card: CardProps['card'], over: Partial<CardProps> = {}): CardProps => ({
  card,
  slot: { place: 'answer' },
  ...CLOCK,
  ...over,
});
const draw = (card: CardProps['card'], over?: Partial<CardProps>) =>
  renderToStaticMarkup(createElement(CardView, props(card, over)));

async function mount(card: CardProps['card'], over?: Partial<CardProps>): Promise<FakeNode> {
  const node = win.document.createElement('div');
  win.document.body.appendChild(node);
  const root = createRoot(node as unknown as Element);
  mounted.push({ root, node });
  await act(async () => root.render(createElement(CardView, props(card, over))));
  return node;
}

const press = (node: FakeNode) => act(async () => void node.dispatchEvent(new FakeEvent('click')));
const button = (node: FakeNode, words: string) => {
  const found = node.findAll((n) => n.localName === 'button' && n.textContent.includes(words))[0];
  if (!found) throw new Error(`no button says ${words}`);
  return found;
};

describe('the cards as drawn', () => {
  it('draws the header of a table as buttons, and says which one it is sorted by', async () => {
    const node = await mount(STATES);
    const headers = () => node.querySelectorAll('th');
    expect(headers().map((th) => th.getAttribute('aria-sort'))).toEqual([null, null, null]);
    await press(button(node, 'Birds'));
    expect(headers().map((th) => th.getAttribute('aria-sort'))).toEqual([null, 'descending', null]);
    expect(node.querySelectorAll('tr')[1].textContent).toContain('Ohio');
  });

  it('brings a column’s button wholly into view when the keyboard reaches it, not under a press nor on return', async () => {
    const node = await mount(STATES);
    const birds = button(node, 'Birds');
    const shown = vi.spyOn(birds, 'scrollIntoView');
    const keyboard = vi.spyOn(birds, 'matches').mockReturnValue(false);
    const reach = (from: FakeNode | null) =>
      act(async () => void birds.dispatchEvent(Object.assign(new FakeEvent('focusin'), { relatedTarget: from })));
    // A press that moved the button from under the pointer would be lost.
    await reach(button(node, 'State'));
    expect(shown).not.toHaveBeenCalled();
    keyboard.mockReturnValue(true);
    // A window that comes back focuses its button again, from nowhere: the page may have been scrolled away since.
    await reach(null);
    expect(shown).not.toHaveBeenCalled();
    await reach(button(node, 'State'));
    expect(shown).toHaveBeenCalledExactlyOnceWith({ block: 'nearest', inline: 'nearest' });
  });

  it('opens a long table and folds it back, on one button', async () => {
    const node = await mount(many(30));
    const toggle = button(node, 'Show all 30 rows');
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    await press(toggle);
    expect(node.querySelectorAll('tr')).toHaveLength(31);
    expect(button(node, 'Show the first 10 rows')).toBe(toggle);
    expect(toggle.getAttribute('aria-expanded')).toBe('true');
  });

  it('says a gap in a table in words as well as with a dash', () => {
    expect(draw(STATES)).toContain('<span class="sr-only">No value</span>');
  });

  it('names the formulas of a graph', () => {
    const out = draw({ kind: 'graph', formulas: ['sin(x)', 'x^2/4'], x: [-5, 5], y: [-1.4, 6.6] });
    expect(out).toContain('Graph of sin(x); x^2/4');
  });

  it('draws a calculation as a list of lines', () => {
    const line = { expression: '1+1', result: '2' };
    const out = draw({ kind: 'calc', lines: [line, line] });
    expect(out).toContain('aria-label="2 calculations"');
    expect(out.match(/<li/g)).toHaveLength(2);
  });

  it('links an http(s) page and no other, telling the site nothing of where it came from', () => {
    const out = draw({ ...PAGE, url: 'http://example.org/' });
    expect(out).toContain('href="http://example.org/" target="_blank" rel="noreferrer noopener"');
    expect(draw({ ...PAGE, url: 'data:text/html,x' })).not.toContain('<a');
    expect(draw(PAGE)).not.toContain('<img');
  });

  it('draws several pages of a turn as one card', () => {
    const out = draw({ kind: 'pages', pages: [PAGE, { ...PAGE, title: 'Two' }] });
    expect(out).toContain('Read 2 pages');
    expect(out.match(/<li/g)).toHaveLength(2);
    expect(out.match(/class="tool-card"/g)).toHaveLength(1);
  });

  it('draws what a page, a file or a command said as text, never as markup', () => {
    const evil = '<img src=x onerror=alert(1)>';
    const cards: CardProps['card'][] = [
      { ...PAGE, title: evil, description: evil, site: evil },
      { kind: 'table', title: evil, columns: [{ label: evil }], rows: [[evil]] },
      { kind: 'calc', lines: [{ expression: evil, result: evil }] },
      { kind: 'list', of: 'notes', items: [{ id: 1, text: evil }] },
      { kind: 'matches', files: [{ path: evil, hits: [{ line: 1, text: evil, spans: [[0, 4]] }] }], total: 1 },
      { kind: 'problems', items: [{ file: evil, severity: 'error', message: evil, code: evil }] },
      { kind: 'json', text: JSON.stringify({ [evil]: evil }) },
      { kind: 'clock', at: AT, zones: [{ label: evil, timeZone: 'UTC' }] },
    ];
    for (const card of cards) expect(draw(card), card.kind).not.toMatch(/<img/);
  });

  it('draws a todo’s box as a picture with its state in words, and not as a button', () => {
    const out = draw({
      kind: 'list',
      of: 'todos',
      items: [
        { id: 1, text: 'Feed', done: true },
        { id: 2, text: 'Clean', due: '2026-12-21' },
      ],
    });
    expect(out).toContain('<span class="sr-only">Done: </span>');
    expect(out).toContain('<span class="sr-only">To do: </span>');
    expect(out).not.toContain('<button');
  });

  const FEED: ListCard = { kind: 'list', of: 'todos', items: [{ id: 7, text: 'Feed' }] };
  const boxOf = (node: FakeNode) => node.querySelector('[role="checkbox"]') as FakeNode;
  const checked = (node: FakeNode) => boxOf(node).getAttribute('aria-checked');

  it('ticks a todo where it can, and says when it is no longer on the list', async () => {
    const said: Awaited<ReturnType<TickTodo>>[] = [{ done: true, at: 1 }];
    const onTick = vi.fn<TickTodo>(async () => said.shift() ?? 'gone');
    const node = await mount({ ...FEED }, { onTick });
    const box = boxOf(node);
    await press(box);
    expect(onTick).toHaveBeenLastCalledWith(7, true);
    expect(checked(node)).toBe('true');
    box.focus();
    await press(box);
    expect(onTick).toHaveBeenLastCalledWith(7, false);
    expect(node.querySelector('[role="status"]')?.textContent).toBe(TODO_GONE);
    // The box stays, and the focus on it, but does nothing more.
    expect(win.document.activeElement).toBe(boxOf(node));
    expect(box.getAttribute('aria-disabled')).toBe('true');
    await press(box);
    expect(onTick).toHaveBeenCalledTimes(2);
  });

  it('announces a todo that is gone once, on the card that was pressed, and only shows it on the others', async () => {
    const onTick: TickTodo = async () => 'gone';
    const [pressed, other] = [await mount({ ...FEED }, { onTick }), await mount({ ...FEED }, { onTick })];
    await press(boxOf(pressed));
    const announced = (node: FakeNode) => node.querySelector('[role="status"]')?.textContent;
    expect([announced(pressed), announced(other)]).toEqual([TODO_GONE, '']);
    // Drawn again, as after an Edit or a fold: the words are there and there is nothing new to announce.
    const again = await mount({ ...FEED }, { onTick });
    expect(announced(again)).toBe('');
    for (const node of [pressed, other, again]) {
      expect(node.textContent.split(TODO_GONE)).toHaveLength(2);
      expect(boxOf(node).getAttribute('aria-disabled')).toBe('true');
    }
  });

  it('gives every list whose markers are styled away its role, which Safari drops with them', () => {
    const line = { expression: '1+1', result: '2' };
    const cards: CardProps['card'][] = [
      FEED,
      { ...FEED, of: 'notes' },
      { kind: 'pages', pages: [PAGE, PAGE] },
      { kind: 'calc', lines: [line, line] },
      { kind: 'matches', files: [{ path: 'a.ts', hits: [{ line: 1, text: 'x' }] }], total: 1 },
      { kind: 'problems', items: [{ file: 'a', severity: 'error', message: 'No' }] },
      { kind: 'clock', at: AT, zones: [{ label: 'Portland', timeZone: 'America/Los_Angeles' }] },
    ];
    for (const card of cards) {
      const lists = draw(card).match(/<[uo]l[^>]*>/g) ?? [];
      expect(lists, card.kind).toHaveLength(1);
      expect(lists[0], card.kind).toContain('role="list"');
    }
  });

  it('puts a tick back when the engine refuses it, says why, and keeps the focus on the box', async () => {
    let fail = true;
    const onTick = vi.fn<TickTodo>(async () => {
      if (fail) throw new Error('The connection dropped.');
      return { done: true, at: 1 };
    });
    const node = await mount({ ...FEED }, { onTick });
    const box = boxOf(node);
    // There before it has anything to say, so a screen reader hears it change.
    const status = node.querySelector('[role="status"]') as FakeNode;
    expect(status.textContent).toBe('');
    box.focus();
    await press(box);
    expect(checked(node)).toBe('false');
    expect(status.textContent).toBe('Could not confirm the change. The connection dropped. Try again.');
    expect(win.document.activeElement).toBe(box);
    fail = false;
    await press(box);
    expect(checked(node)).toBe('true');
    expect(status.textContent).toBe('');
  });

  it('shows the state the engine answers with over the one it assumed', async () => {
    const node = await mount({ ...FEED }, { onTick: async () => ({ done: false, at: 1 }) });
    await press(boxOf(node));
    expect(checked(node)).toBe('false');
    expect(node.querySelector('[role="status"]')?.textContent).toBe('');
  });

  it('holds a second tick on a row until the first is answered, and leaves the other rows usable', async () => {
    const answers: ((said: { done: boolean; at: number }) => void)[] = [];
    const onTick = vi.fn<TickTodo>(() => new Promise((resolve) => answers.push(resolve)));
    const card: ListCard = { ...FEED, items: [...FEED.items, { id: 8, text: 'Clean' }] };
    const node = await mount(card, { onTick });
    const [first, second] = node.querySelectorAll('[role="checkbox"]');
    // Both in one go, before the page has drawn the first.
    await act(async () => {
      first.dispatchEvent(new FakeEvent('click'));
      first.dispatchEvent(new FakeEvent('click'));
      second.dispatchEvent(new FakeEvent('click'));
    });
    expect(onTick.mock.calls).toEqual([
      [7, true],
      [8, true],
    ]);
    await act(async () => answers[0]({ done: true, at: 1 }));
    await press(first);
    expect(onTick).toHaveBeenLastCalledWith(7, false);
  });

  it('asks the engine by todos.set, and tells a todo that is gone from a request that failed', async () => {
    const request = vi.fn();
    const tick = tickTodo({ request, onEvent: () => () => {} });
    request.mockResolvedValueOnce({ todo: { id: 7, text: 'Feed', done: true }, at: 5 });
    expect(await tick(7, true)).toEqual({ done: true, at: 5 });
    expect(request).toHaveBeenCalledWith('todos.set', { id: 7, done: true });
    request.mockRejectedValueOnce(new RequestError('notFound', 'gone'));
    expect(await tick(7, true)).toBe('gone');
    request.mockRejectedValueOnce(new RequestError('offline', 'The connection dropped.'));
    await expect(tick(7, true)).rejects.toThrow('The connection dropped.');
  });

  /**
   * A page's connection to an engine whose clock reads `clock.at`, which stamps its answers and the live cards it
   * sends (`hear`). `hold` keeps the next answers back until `settle` or `refuse`.
   */
  function engine(at = Date.now()) {
    const listeners = new Set<(frame: EventFrame) => void>();
    const clock = { at };
    const held: { settle: () => void; refuse: (e: Error) => void }[] = [];
    const holding = { on: false };
    const connection = {
      request: (_: string, { done }: { done: boolean }) => {
        const answer = { todo: { id: 7, text: 'Feed', done }, at: clock.at };
        if (!holding.on) return Promise.resolve(answer);
        return new Promise((resolve, refuse) => held.push({ settle: () => resolve(answer), refuse }));
      },
      onEvent: (fn: (frame: EventFrame) => void) => {
        listeners.add(fn);
        return () => listeners.delete(fn);
      },
    } as unknown as Pick<Connection, 'request' | 'onEvent'>;
    const hear = (card: ListCard, at?: number) =>
      act(async () => {
        const event = { type: 'tool_end', id: 'c', name: 'todos', label: '', ms: 1, result: { output: '', card } };
        const frame = { kind: 'event', sessionId: 's', seq: 1, ...(at === undefined ? {} : { at }), event };
        for (const fn of listeners) fn(frame as unknown as EventFrame);
      });
    const settle = () => act(async () => held.shift()?.settle());
    const refuse = () => act(async () => held.shift()?.refuse(new Error('The connection dropped.')));
    return { connection, clock, holding, hear, settle, refuse };
  }
  const DONE: ListCard = { ...FEED, items: [{ id: 7, text: 'Feed', done: true }] };
  const problemOf = (node: FakeNode) => node.querySelector('[role="status"]')?.textContent;
  const DROPPED = 'Could not confirm the change. The connection dropped. Try again.';

  it('keeps a tick by its todo for as long as the page is open, on every card that has it', async () => {
    const { connection } = engine();
    const first = await mount({ ...FEED }, { onTick: tickTodo(connection) });
    const second = await mount({ ...FEED }, { onTick: tickTodo(connection) });
    await press(boxOf(first));
    expect([checked(first), checked(second)]).toEqual(['true', 'true']);
    // Edit, Retry and /compact replay the conversation: the same card again, as a new object.
    expect(checked(await mount({ ...FEED }, { onTick: tickTodo(connection) }))).toBe('true');
    // Another engine's todo 7 is another todo.
    expect(checked(await mount({ ...FEED }, { onTick: tickTodo(engine().connection) }))).toBe('false');
  });

  it('goes by a card made after the tick, not by one made before it or replayed, whatever the page’s clock says', async () => {
    // The engine's clock 5 s behind the page's, and 5 s ahead of it.
    for (const apart of [-5000, 5000]) {
      const { connection, clock, hear } = engine(Date.now() + apart);
      const onTick = tickTodo(connection);
      const old = await mount({ ...FEED }, { onTick });
      await press(boxOf(old));
      await hear({ ...FEED });
      await hear({ ...FEED }, clock.at - 1000);
      expect(checked(old), `${apart}`).toBe('true');
      // quail opened it again since, so both cards say so, and the new one keeps its mark on the todo quail touched.
      const newer: ListCard = { ...FEED, changed: 7 };
      await hear(newer, clock.at + 1000);
      const fresh = await mount(newer, { onTick });
      expect([checked(old), checked(fresh)], `${apart}`).toEqual(['false', 'false']);
      expect(fresh.querySelector('[data-changed]')).not.toBeNull();
      // A later tick wins again.
      clock.at += 2000;
      await press(boxOf(old));
      expect([checked(old), checked(fresh)], `${apart}`).toEqual(['true', 'true']);
    }
  });

  it('leaves two cards that disagree as they were when a tick fails, and says why on the one pressed', async () => {
    const { connection, holding, hear, refuse } = engine();
    const onTick = tickTodo(connection);
    const old = await mount({ ...FEED }, { onTick });
    const changed: ListCard = { ...DONE, changed: 7 };
    const newer = await mount(changed, { onTick });
    holding.on = true;
    await press(boxOf(old));
    await refuse();
    expect([checked(old), checked(newer)]).toEqual(['false', 'true']);
    expect([problemOf(old), problemOf(newer)]).toEqual([DROPPED, '']);
    expect(newer.querySelector('[data-changed]')).not.toBeNull();
    // The page still knows nothing of the todo, so a frame sent again after a reconnect changes neither card.
    await hear({ ...FEED }, 1);
    expect([checked(old), checked(newer)]).toEqual(['false', 'true']);
    // The box works again, and the reason goes.
    holding.on = false;
    await press(boxOf(old));
    expect([checked(old), checked(newer)]).toEqual(['true', 'true']);
    expect(problemOf(old)).toBe('');
  });

  it('goes back to what the page knew before a tick that failed, on both cards', async () => {
    const { connection, clock, holding, hear, refuse } = engine();
    const onTick = tickTodo(connection);
    const [old, other] = [await mount({ ...FEED }, { onTick }), await mount({ ...FEED }, { onTick })];
    await press(boxOf(old));
    holding.on = true;
    await press(boxOf(old));
    expect([checked(old), checked(other)]).toEqual(['false', 'false']);
    // Older than what the page knew, so it says nothing new.
    await hear({ ...FEED }, clock.at - 1000);
    await refuse();
    expect([checked(old), checked(other)]).toEqual(['true', 'true']);
    expect([problemOf(old), problemOf(other)]).toEqual([DROPPED, '']);
  });

  it('remembers the latest card while a tick waits: used when it fails, or when made after the answer', async () => {
    for (const apart of [-5000, 5000]) {
      const cases = [
        { cards: [1000], end: 'refuse', now: 'false' },
        { cards: [1000], end: 'settle', now: 'false' },
        { cards: [-1000], end: 'settle', now: 'true' },
        // The latest by its own time, not the last to come.
        { cards: [1000, -1000], end: 'settle', now: 'false' },
      ] as const;
      for (const { cards, end, now } of cases) {
        const { connection, clock, holding, hear, ...ends } = engine(Date.now() + apart);
        const node = await mount({ ...FEED }, { onTick: tickTodo(connection) });
        holding.on = true;
        await press(boxOf(node));
        for (const after of cards) await hear(after > 0 ? { ...FEED } : { ...DONE }, clock.at + after);
        // It still shows what was pressed, and waits.
        expect(checked(node)).toBe('true');
        expect(node.querySelector('.card-todo')?.getAttribute('aria-busy')).toBe('true');
        await ends[end]();
        expect(checked(node), JSON.stringify({ apart, cards, end })).toBe(now);
        expect(node.querySelector('.card-todo')?.getAttribute('aria-busy')).toBeNull();
      }
    }
  });

  it('takes a refused tick back to a card that came meanwhile, over the state the pressed card had', async () => {
    const { connection, clock, holding, hear, refuse } = engine();
    const node = await mount({ ...FEED }, { onTick: tickTodo(connection) });
    holding.on = true;
    await press(boxOf(node));
    await hear({ ...DONE }, clock.at + 1000);
    await refuse();
    expect([checked(node), problemOf(node)]).toEqual(['true', DROPPED]);
  });

  it('says a tick is on its way: busy at once, and in words after a second, until the answer or the error', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      for (const refused of [true, false]) {
        let end = () => {};
        const onTick: TickTodo = () =>
          new Promise((resolve, reject) => {
            end = () => (refused ? reject(new Error('No.')) : resolve({ done: true, at: 1 }));
          });
        const node = await mount({ ...FEED }, { onTick });
        const row = node.querySelector('.card-todo') as FakeNode;
        const saving = node.querySelector('.card-todo-saving') as FakeNode;
        // Its place is kept from the start, so nothing moves when it shows.
        expect(saving.textContent).toBe('Saving…');
        const shown = () => [row.getAttribute('aria-busy'), row.hasAttribute('data-saving')];
        expect(shown()).toEqual([null, false]);
        await press(boxOf(node));
        expect(shown()).toEqual(['true', false]);
        await act(async () => void vi.advanceTimersByTime(999));
        expect(shown()).toEqual(['true', false]);
        await act(async () => void vi.advanceTimersByTime(1));
        expect(shown()).toEqual(['true', true]);
        await act(async () => end());
        expect(shown()).toEqual([null, false]);
      }
      // One answered within the second never says it.
      const node = await mount({ ...FEED }, { onTick: async () => ({ done: true, at: 1 }) });
      await press(boxOf(node));
      await act(async () => void vi.advanceTimersByTime(5000));
      expect(node.querySelector('.card-todo')?.hasAttribute('data-saving')).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps room for "Saving…" without showing it, and puts it where the due date is', () => {
    for (const part of ['.card-todo-saving', '.card-todo-due']) expect(declared(part, 'grid-area')).toBe('1 / 3');
    expect(declared('.card-todo-saving', 'visibility')).toBe('hidden');
    expect(declared('.card-todo[data-saving] .card-todo-saving', 'visibility')).toBe('inherit');
    expect(declared('.card-todo[data-saving] .card-todo-due', 'visibility')).toBe('hidden');
    // A narrow card has the date under the words, where nothing covers it.
    expect(declared('.tool-card[data-narrow] .card-todo-due', 'visibility')).toBe('inherit');
    expect(declared('.tool-card[data-narrow] .card-todo-due', 'grid-area')).toBe('2 / 2 / auto / -1');
  });

  it('makes a button of a path only where it opens something', async () => {
    const card: MatchesCard = {
      kind: 'matches',
      files: ['a.ts', 'b.ts'].map((path) => ({ path, hits: [{ line: 1, text: 'x' }] })),
      total: 2,
    };
    const opened = vi.fn();
    const node = await mount(card, { openerFor: (path) => (path === 'a.ts' ? () => opened(path) : undefined) });
    expect(node.querySelectorAll('button').map((b) => b.textContent)).toEqual(['a.ts, open in Changes']);
    await press(button(node, 'a.ts'));
    expect(opened).toHaveBeenCalledWith('a.ts');
  });

  it('says error and warning in words beside their icons', () => {
    const out = draw({ kind: 'problems', items: [{ file: 'a', severity: 'warning', message: 'Hm' }] });
    expect(out).toContain('Warning:');
  });

  it('draws the inside of a JSON branch once it is opened, and a long list a page at a time', async () => {
    const list = JSON.stringify({ shut: { deep: 'inside' }, long: Array.from({ length: 450 }, (_, i) => i) });
    const node = await mount({ kind: 'json', text: list });
    expect(node.textContent).not.toContain('inside');
    const [, shut, long] = node.querySelectorAll('details');
    const open = (details: FakeNode) =>
      act(async () => {
        Object.assign(details, { open: true });
        details.dispatchEvent(new FakeEvent('toggle', { bubbles: false }));
      });
    await open(shut);
    expect(node.textContent).toContain('inside');
    await open(long);
    const leaves = () => long.querySelectorAll('.card-json-leaf').length;
    expect(leaves()).toBe(JSON_PAGE);
    const more = button(node, 'Show 200 more');
    await press(more);
    expect(button(node, 'Show 50 more')).toBe(more);
    await press(more);
    expect(leaves()).toBe(450);
    expect(button(node, 'Show the first 200')).toBe(more);
  });

  it('draws the largest JSON a card holds without drawing all of it', () => {
    const wide = `[${'1,'.repeat(32_000)}1]`;
    expect(draw({ kind: 'json', text: wide }).match(/card-json-leaf/g)).toHaveLength(JSON_PAGE);
    const deep = `${'['.repeat(100)}1${']'.repeat(100)}`;
    expect(draw({ kind: 'json', text: deep }).match(/<details/g)).toHaveLength(2);
  });
});

describe('the cards’ stylesheet', () => {
  it('drops the pages’ descriptions on a phone only', () => {
    expect(declared('.card-pages .card-page-about', 'display')).toBeUndefined();
    expect(declared('.tool-card[data-narrow] .card-pages .card-page-about', 'display')).toBe('none');
  });

  it('holds a table’s hidden words in the box that scrolls, so they never widen the page', () => {
    expect(declared('.card-table', 'position')).toBe('relative');
    expect(declared('.card-table', 'isolation')).toBe('isolate');
  });

  it('keeps the sort arrow out of the width of its column, in the padding before a number and after a word', () => {
    // Placed from the name, so in a wide column it is not at the far edge, beside the next column's arrow.
    expect(declared('.card-sort-name', 'position')).toBe('relative');
    expect(declared('.card-sort-name > svg', 'position')).toBe('absolute');
    expect(declared('.card-sort-name > svg', 'inset-inline')).toBe('var(--card-arrow-side)');
    expect(declared('.card-sort-button', '--card-arrow-side')).toBe('100% auto');
    // Clear of the name on either side, and with that no wider than the padding it sits in.
    expect(declared('.card-sort-name > svg', 'margin-inline')).toBe('var(--spacing-0-5)');
    expect(declared('.card-sort-name > svg', 'width')).toBe('calc(var(--spacing-3) - var(--spacing-0-5))');
    expect(draw(STATES)).toMatch(/<span class="card-sort-name"><bdi>State<\/bdi><svg/);
    expect(declared('.card-table [data-look="number"] > .card-sort-button', '--card-arrow-side')).toBe('auto 100%');
  });

  it('never cuts a search’s short count in its row to make room for the search', () => {
    // Not for a failed search, whose detail is up to 80 characters of its error, nor without the sidebar, where the
    // count has a line of its own: there each would push the row past its edge.
    const shell = '[role="main"]:is(.astryx-app-shell-sidenav ~ * *)';
    const search = '.tool[data-tool-kind="search"]';
    expect(declared(`${shell} ${search}:not(.tool-error) .tool-detail`, 'flex-shrink')).toBe('0');
    expect(declared(`${search}:not(.tool-error) .tool-detail`, 'flex-shrink')).toBeUndefined();
    expect(declared(`${shell} ${search} .tool-detail`, 'flex-shrink')).toBeUndefined();
  });

  it('caps a narrow table’s held column, header and cells alike, and keeps the focus clear of all of it', () => {
    const narrow = '.tool-card[data-narrow]';
    const widest = 'calc(var(--spacing-8) * 4)';
    for (const part of [`${narrow} .card-table-first`, `${narrow} .card-table th:first-child .card-sort-name`]) {
      expect(declared(part, 'max-width'), part).toBe(widest);
      expect(declared(part, 'width'), part).toBe('max-content');
    }
    // The cap, the padding on either side of it and the line at its end.
    expect(declared(`${narrow} .card-table`, 'scroll-padding-inline-start')).toBe(
      'calc(var(--spacing-8) * 4 + var(--card-inset) + var(--spacing-3) + var(--border-width))',
    );
  });

  it('draws a todo’s box in the system’s colours when those are forced, where its own three become one', () => {
    const forced = rulesOf(CSS).filter((r) => r.at.includes('@media (forced-colors: active)'));
    const colourOf = (selector: string) =>
      forced.filter((r) => r.selectors.includes(selector)).flatMap((r) => decls(r.body).map(([, v]) => v));
    for (const box of ['.card-tick', '.card-tick[data-done]']) {
      expect(colourOf(box), box).toEqual(['CanvasText']);
      expect(colourOf(`${box}::before`), box).toEqual(['Canvas']);
    }
    expect(colourOf('.card-tick > svg')).toEqual(['auto']);
  });

  it('draws a line on the start of every clock on both axes, and clips those at the card’s edge', () => {
    // However many clocks fit on a row, only the lines between two of them are left.
    for (const side of ['block', 'inline']) {
      expect(declared('.card-clock-zone', `border-${side}-start`), side).toBe('var(--card-line)');
      expect(declared('.card-clock-zone', `margin-${side}-start`), side).toBe('calc(var(--border-width) * -1)');
    }
    expect(declared('.card-clock', 'overflow')).toBe('hidden');
  });

  it('fades the end of what scrolls sideways only while it is marked as having more', () => {
    for (const box of ['.card-table', '.card-json', '.card-calc-expression']) {
      expect(declared(`${box}[data-more]`, 'mask-image'), box).toMatch(/^linear-gradient\(to right,.*transparent\)$/);
      expect(declared(box, 'mask-image'), box).toBeUndefined();
    }
  });
});

describe('a typeset expression', () => {
  it('has room at its end for the bar of a root, which reaches 2px past it and would read as more to scroll to', () => {
    expect(declared('.card-calc-expression', 'padding-inline-end')).toBe('var(--spacing-1)');
  });
});

describe('the output a card stands in for', () => {
  const card = many(3);
  const slot = { place: 'detail', output: 'raw text' } as const;

  it('swaps with the card on one button that keeps the focus, and brings Copy with it', async () => {
    const node = await mount(card, { slot });
    const swap = button(node, 'Show output');
    expect(node.querySelectorAll('button').some((b) => b.getAttribute('aria-label') === 'Copy output')).toBe(false);
    swap.focus();
    await press(swap);
    expect(node.querySelector('.tool-card-output')?.textContent).toBe('raw text');
    expect(node.querySelectorAll('button').some((b) => b.getAttribute('aria-label') === 'Copy output')).toBe(true);
    expect(button(node, 'Show card')).toBe(swap);
    expect(win.document.activeElement).toBe(swap);
    await press(swap);
    expect(node.querySelector('.tool-card-output')).toBeNull();
  });

  it('comes back to the card as the reader left it', async () => {
    const node = await mount(card, { slot });
    await press(button(node, 'N'));
    await press(button(node, 'Show output'));
    await press(button(node, 'Show card'));
    expect(node.querySelector('th')?.getAttribute('aria-sort')).toBe('descending');
  });

  it('is not offered where there is none, nor on a card in the answer', () => {
    expect(draw(card, { slot: { place: 'detail' } })).not.toContain('Show output');
    expect(draw(card, { slot: { place: 'answer', output: 'raw text' } })).not.toContain('Show output');
  });
});
