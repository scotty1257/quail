import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { act, createElement, type ReactNode } from 'react';
import type { Root } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { ContextBreakdown } from '../src/interaction/contextview';
import type { Connection } from '../web/src/connection';
import type * as Menu from '../web/src/views/ContextMenu';
import { contrast, declared, ROOT, THEMES, themeValue } from './css';
import { FakeNode, installFakeWindow } from './fake-dom';

const seen = vi.hoisted(() => ({ popover: undefined as Record<string, unknown> | undefined }));
/** The popover's own opening is Astryx's; its stand-in draws the contents while it is open. */
vi.mock('@astryxdesign/core/Popover', () => ({
  Popover: (props: { isOpen: boolean; content: ReactNode }) => {
    seen.popover = props as unknown as Record<string, unknown>;
    return props.isOpen ? props.content : null;
  },
}));

const win = installFakeWindow();
// A Collapsible looks for its chevron with `:scope >`, which the fake document can't read; it copes with none.
const query = FakeNode.prototype.querySelector;
FakeNode.prototype.querySelector = function (this: FakeNode, selector: string) {
  return selector.startsWith(':scope') ? null : query.call(this, selector);
};

const B: ContextBreakdown = {
  used: 21_000,
  measured: true,
  budget: 123_000,
  compactAt: 95_000,
  free: 74_000,
  buffer: 28_000,
  images: 2,
  categories: [
    { id: 'system', name: 'System prompt', tokens: 6000, parts: [{ name: 'How to work', tokens: 6000 }] },
    { id: 'messages', name: 'Messages', tokens: 15_000, parts: [{ name: 'Tool results', tokens: 15_000 }] },
  ],
  largest: [{ name: '#2 read_file result', tokens: 8000 }],
};

let views: typeof Menu;
let createRoot: typeof import('react-dom/client').createRoot;
beforeAll(async () => {
  views = await import('../web/src/views/ContextMenu');
  ({ createRoot } = await import('react-dom/client'));
});
afterAll(() => vi.unstubAllGlobals());

const text = (markup: string) => markup.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ');

describe("the context menu's contents", () => {
  const html = () => renderToStaticMarkup(createElement(views.ContextDetails, { breakdown: B }));

  it('says how full the context is, a row for each category and the space left, and what the numbers leave out', () => {
    const words = text(html());
    expect(words).toContain('About 21k of 123k usable tokens (17%)');
    for (const row of [
      'System prompt 6.0k tokens, 5%',
      'Free space 74k tokens, 60%',
      'Compaction buffer 28k tokens, 23%',
    ])
      expect(words).toContain(row);
    expect(words).toContain('Quail summarizes older turns past 95k tokens.');
    expect(words).toContain('The total includes 2 images');
  });

  it('draws a hundred cells a screen reader skips, each in its category’s look', () => {
    const grid = /<div class="context-grid" aria-hidden="true">(.*?)<\/div>/.exec(html())?.[1] ?? '';
    expect(grid.match(/context-cell/g)).toHaveLength(100);
    expect(grid.match(/context-system/g)).toHaveLength(5);
    expect(grid.match(/context-messages/g)).toHaveLength(12);
  });

  it('opens a category to its parts, the messages to their largest items too; empty space opens to nothing', () => {
    const out = html();
    expect(out.match(/aria-expanded="false"/g)).toHaveLength(2);
    expect(text(out)).toMatch(/How to work 6\.0k/);
    expect(text(out)).toMatch(/Largest items #2 read_file result 8\.0k/);
  });

  it.each(THEMES)('colours each category 3:1 or more off the menu in the %s theme', (theme) => {
    const ground = pick(themeValue('color-background-popover'), theme);
    for (const token of [
      'color-accent',
      'color-syntax-keyword',
      'color-success',
      'color-syntax-type',
      'color-text-secondary',
    ])
      expect(contrast(pick(themeValue(token), theme), ground), token).toBeGreaterThanOrEqual(3);
  });
});

describe('the numbers of every row', () => {
  it('stand in one column: a row with no chevron keeps the width Astryx draws one at, and the gap before it', () => {
    const gap = declared('.context-row > .astryx-collapsible-trigger', 'gap');
    expect(gap).toBeDefined();
    for (const row of ['.context-row-plain', '.context-parts'])
      expect(declared(row, 'padding-inline-end'), row).toBe(`calc(var(--text-large-size) + ${gap})`);
    const collapsible = readFileSync(
      join(ROOT, 'node_modules/@astryxdesign/core/src/Collapsible/Collapsible.tsx'),
      'utf8',
    );
    expect(collapsible).toMatch(/chevron: \{[^}]*width: typeScaleVars\['--text-large-size'\]/);
  });
});

/** The `theme`'s side of a light-dark() pair of hex colours. */
function pick(value: string | undefined, theme: string): string {
  const pair = /light-dark\((#\w+),\s*(#\w+)\)/.exec(value ?? '');
  if (!pair) throw new Error(`not a pair of colours: ${value}`);
  return theme === 'light' ? pair[1] : pair[2];
}

describe('the context menu', () => {
  let root: Root | undefined;
  afterEach(() => act(async () => root?.unmount()));

  /** The menu over an engine that answers `session.context` with `answer`. */
  async function mount(answer: () => Promise<unknown>, o: { open?: boolean; blocked?: boolean } = {}) {
    const request = vi.fn(answer);
    const onClose = vi.fn();
    const focus = vi.fn();
    const container = win.document.createElement('div') as FakeNode;
    win.document.body.appendChild(container);
    root = createRoot(container as unknown as Element);
    const props = {
      connection: { request } as unknown as Connection,
      sessionId: 's1',
      open: o.open ?? true,
      blocked: o.blocked ?? false,
      onClose,
      onOpen: () => {},
      anchorRef: { current: { focus, getBoundingClientRect: () => ({ top: 0, bottom: 0 }) } as unknown as HTMLElement },
    };
    await act(async () => root?.render(createElement(views.SessionContextMenu, props)));
    return { request, onClose, container };
  }

  it('asks the engine for the conversation’s context as it opens, and not before', async () => {
    const shut = await mount(async () => B, { open: false });
    expect(shut.request).not.toHaveBeenCalled();
    const { request, container } = await mount(async () => B);
    expect(request).toHaveBeenCalledWith('session.context', { sessionId: 's1' });
    expect(container.textContent).toContain('About 21k of 123k usable tokens');
    expect(seen.popover).toMatchObject({ label: 'Context', alignment: 'end', role: 'dialog', padding: 0 });
  });

  it('says it is reading, and says why when it could not, with a way to try again', async () => {
    const waiting = await mount(() => new Promise(() => {}));
    expect(waiting.container.textContent).toContain('Reading the context…');
    const failed = await mount(async () => Promise.reject(new Error('The engine is away.')));
    expect(failed.container.textContent).toContain("Couldn't load the context: The engine is away.");
    expect(failed.container.textContent).toContain('Retry');
  });

  it('stays shut, and says so, while a command’s question is showing', async () => {
    const { request, onClose } = await mount(async () => B, { blocked: true });
    expect(request).not.toHaveBeenCalled();
    expect(seen.popover).toMatchObject({ isOpen: false, isEnabled: false });
    expect(onClose).toHaveBeenCalled();
  });
});
