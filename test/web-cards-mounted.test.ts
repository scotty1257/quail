import { act, createElement, type ReactElement } from 'react';
import type { Root } from 'react-dom/client';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Block } from '../src/interaction/blocks';
import type { CardDisplay } from '../src/interaction/card';
import { diffFocus, setDiffOpen } from '../web/src/diffpane';
import type { TickTodo } from '../web/src/ticks';
import { FakeEvent, type FakeNode, installFakeWindow } from './fake-dom';

/*
 * The tool cards in a running page, where the transcript hands each one what it needs: the opened row's card, the
 * output it stands in for, and the paths that open in the Changes pane.
 */

let win = installFakeWindow();
let createRoot: typeof import('react-dom/client').createRoot;
let Transcript: typeof import('../web/src/views/Transcript').Transcript;
let CardView: typeof import('../web/src/views/CardView').CardView;
const mounted: Root[] = [];

beforeAll(async () => {
  ({ createRoot } = await import('react-dom/client'));
  ({ Transcript } = await import('../web/src/views/Transcript'));
  ({ CardView } = await import('../web/src/views/CardView'));
});

beforeEach(() => {
  win = installFakeWindow();
});

afterEach(async () => {
  for (const root of mounted.splice(0)) await act(async () => root.unmount());
  setDiffOpen('s1', false);
  vi.unstubAllGlobals();
});

async function mount(element: ReactElement): Promise<FakeNode> {
  const node = win.document.createElement('div');
  win.document.body.appendChild(node);
  const root = createRoot(node as unknown as Element);
  mounted.push(root);
  await act(async () => root.render(element));
  return node;
}

const press = (node: FakeNode) => act(async () => void node.dispatchEvent(new FakeEvent('click')));
const buttons = (node: FakeNode, words: string) =>
  node.findAll((n) => n.localName === 'button' && n.textContent.includes(words));
const button = (node: FakeNode, words: string) => {
  const [found] = buttons(node, words);
  if (!found) throw new Error(`no button says ${words}`);
  return found;
};

const turnId = 't1';
const tool = (id: string, name: string, over: Record<string, unknown>) =>
  ({ id, callId: id, kind: 'tool', turnId, name, label: id, state: 'done', ms: 8, summary: '', ...over }) as Block;
const user = { id: 'u', kind: 'user', turnId, text: 'Look' } as Block;
const reply = { id: 'a', kind: 'assistant', turnId, text: 'Here.', streaming: false, toolCalls: [] } as Block;
const MATCHES: CardDisplay = {
  kind: 'matches',
  query: 'x',
  files: [{ path: 'src/parser.ts', hits: [{ line: 1, text: 'the matched line' }] }],
  total: 1,
};
/** A search too long for its row's line, which cuts it short. */
const LONG = 'export function (parse|read|write)[A-Z][a-z]+Config in src, test and web';

const transcript = (blocks: Block[], over: Record<string, unknown> = {}) =>
  mount(
    createElement(Transcript, {
      blocks,
      onAnswer: async () => true,
      mode: 'work',
      folder: '/work',
      session: 's1',
      ...over,
    }),
  );

describe('an opened tool row with a card', () => {
  const edit = tool('e1', 'edit_file', { label: 'src/parser.ts', summary: '+2 -1' });

  it('draws the card, its output on Show output, and a path the turn changed that opens in Changes', async () => {
    const grep = tool('g1', 'grep', { label: 'needle', card: MATCHES });
    const node = await transcript([user, grep, edit, reply], { cardOutputs: { g1: 'src/parser.ts:1:raw' } });
    expect(node.querySelector('.tool-card')).toBeNull();
    await press(button(node, 'needle'));
    expect(node.querySelector('.tool-card')?.textContent).toContain('the matched line');
    await press(button(node, 'Show output'));
    expect(node.querySelector('.tool-card-output')?.textContent).toBe('src/parser.ts:1:raw');
    await press(button(node, 'Show card'));
    await press(button(node, 'src/parser.ts, open in Changes'));
    expect(diffFocus('s1')).toMatchObject({ path: 'src/parser.ts', scope: 'turn' });
  });

  it('opens a file by the end of its path for a compiler, and never for a search', async () => {
    const changed = tool('e1', 'edit_file', { label: 'web/src/parser.ts', summary: '+2 -1' });
    const problems = { kind: 'problems', items: [{ file: 'src/parser.ts', severity: 'error', message: 'No' }] };
    const grep = tool('g1', 'grep', { label: 'needle', card: MATCHES });
    const build = tool('r1', 'run_command', { label: 'tsc', card: problems });
    const searched = await transcript([user, grep, changed, reply]);
    await press(button(searched, 'needle'));
    expect(buttons(searched, 'open in Changes')).toEqual([]);
    const built = await transcript([user, build, changed, reply]);
    await press(button(built, 'tsc'));
    await press(button(built, 'src/parser.ts, open in Changes'));
    expect(diffFocus('s1')?.path).toBe('web/src/parser.ts');
  });

  it('writes out above the card a call its row cuts short, without its output', async () => {
    const card = { ...MATCHES };
    const long = tool('g1', 'grep', { label: LONG, summary: '1 match', card });
    const lastOutput = { name: 'grep', label: LONG, text: 'RAW OUTPUT' };
    const node = await transcript([user, long, edit, reply], { lastOutput, cardOutputs: { g1: 'RAW OUTPUT' } });
    await press(button(node, LONG));
    expect(node.querySelector('.tool-more')?.textContent).toBe(`grep ${LONG}\n1 match`);
    expect(node.querySelector('.tool-card')).not.toBeNull();
    expect(node.textContent).not.toContain('RAW OUTPUT');
    const short = await transcript([user, tool('g2', 'grep', { label: 'needle', card }), edit, reply]);
    await press(button(short, 'needle'));
    expect(short.querySelector('.tool-more')).toBeNull();
  });
});

describe('a todo list in the transcript', () => {
  const list = () => tool('l1', 'todos', { card: { kind: 'list', of: 'todos', items: [{ id: 7, text: 'Feed' }] } });
  const boxes = (node: FakeNode) => node.querySelectorAll('[role="checkbox"]');
  const checked = (node: FakeNode) => boxes(node).map((box) => box.getAttribute('aria-checked'));

  it('has boxes that work, in a finished conversation too, and only drawn ones where nothing can answer', async () => {
    for (const mode of ['chat', 'work']) {
      const onTick = vi.fn<TickTodo>(async () => ({ done: true, at: 1 }));
      const node = await transcript([user, list(), reply], { mode, onTick });
      await press(boxes(node)[0]);
      expect(onTick).toHaveBeenLastCalledWith(7, true);
      expect(checked(node)).toEqual(['true']);
    }
    expect(boxes(await transcript([user, list(), reply]))).toEqual([]);
  });

  it('keeps what was ticked while quail worked once the turn ends and its steps fold', async () => {
    const steps = ['a', 'b', 'c', 'd', 'e'].map((id) => tool(id, 'read_file', {}));
    const blocks = [user, list(), ...steps];
    const props = {
      onAnswer: async () => true,
      mode: 'work',
      session: 's1',
      onTick: async () => ({ done: true, at: 1 }),
    };
    const node = win.document.createElement('div');
    win.document.body.appendChild(node);
    const root = createRoot(node as unknown as Element);
    mounted.push(root);
    const draw = (now: Block[], live: boolean) =>
      act(async () => root.render(createElement(Transcript, { ...props, blocks: now, live })));
    await draw(blocks.slice(0, 2), true);
    const box = boxes(node)[0];
    await press(box);
    await draw([...blocks, reply], false);
    // The fold draws the card again: this test is worth nothing unless it does.
    expect(boxes(node)[0]).not.toBe(box);
    expect(checked(node)).toEqual(['true']);
  });
});

describe('a card on the page', () => {
  const show = (card: CardDisplay, over: Record<string, unknown> = {}) =>
    mount(
      createElement(CardView, { card, slot: { place: 'answer' }, now: 0, locale: 'en-US', timeZone: 'UTC', ...over }),
    );

  it('comes back from its output as the reader left it, with a branch he opened still drawn', async () => {
    const card: CardDisplay = { kind: 'json', text: '{"shut":{"deep":"inside"}}' };
    const node = await show(card, { slot: { place: 'detail', output: 'raw' } });
    const branch = node.querySelectorAll('details')[1];
    await act(async () => {
      Object.assign(branch, { open: true });
      branch.dispatchEvent(new FakeEvent('toggle', { bubbles: false }));
    });
    expect(node.textContent).toContain('inside');
    await press(button(node, 'Show output'));
    await press(button(node, 'Show card'));
    expect(node.textContent).toContain('inside');
    expect(node.querySelectorAll('details')[1]).toBe(branch);
  });

  /** Gives a box that scrolls sideways its widths, as a browser would, and tells the page it scrolled. */
  const scrollTo = (box: FakeNode, scrollLeft: number) =>
    act(async () => {
      Object.assign(box, { scrollWidth: 500, clientWidth: 300, scrollLeft });
      box.dispatchEvent(new FakeEvent('scroll', { bubbles: false }));
    });

  it('marks a box that scrolls sideways while there is more of it to see, and not at its end', async () => {
    const cards: [string, CardDisplay][] = [
      ['.card-table', { kind: 'table', columns: [{ label: 'A' }], rows: [['x']] }],
      ['.card-json', { kind: 'json', text: '{"a":1}' }],
      ['.card-calc-expression', { kind: 'calc', lines: [{ expression: '1+1', result: '2' }] }],
    ];
    for (const [selector, card] of cards) {
      const box = (await show(card)).querySelector(selector) as FakeNode;
      expect(box.hasAttribute('data-more'), selector).toBe(false);
      await scrollTo(box, 0);
      expect(box.hasAttribute('data-more'), selector).toBe(true);
      await scrollTo(box, 200);
      expect(box.hasAttribute('data-more'), selector).toBe(false);
    }
  });

  it('looks again when the box or what is in it changes size', async () => {
    const watched = new Map<unknown, () => void>();
    vi.stubGlobal(
      'ResizeObserver',
      class {
        constructor(private readonly fire: () => void) {}
        observe(el: unknown) {
          watched.set(el, this.fire);
        }
        disconnect() {}
      },
    );
    const node = await show({ kind: 'table', columns: [{ label: 'A' }], rows: [['x']] });
    const box = node.querySelector('.card-table') as FakeNode;
    for (const [el, scrollWidth] of [
      [box, 500],
      [box.querySelector('table'), 300],
    ] as const) {
      Object.assign(box, { scrollWidth, clientWidth: 300, scrollLeft: 0 });
      await act(async () => watched.get(el)?.());
      expect(box.hasAttribute('data-more')).toBe(scrollWidth === 500);
    }
  });

  it('lets the keyboard reach a calculation wider than its card, and keeps it there at the end', async () => {
    const node = await show({ kind: 'calc', lines: [{ expression: '1+1', result: '2' }] });
    const box = node.querySelector('.card-calc-expression') as FakeNode;
    expect(box.getAttribute('tabindex')).toBeNull();
    for (const left of [0, 200]) {
      await scrollTo(box, left);
      expect(box.getAttribute('tabindex')).toBe('0');
      expect(box.getAttribute('aria-label')).toBe('Expression');
    }
  });
});
