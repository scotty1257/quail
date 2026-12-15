import { act, createElement } from 'react';
import type { Root } from 'react-dom/client';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { Request } from '../web/src/views/page';
import { type FakeNode, installFakeWindow } from './fake-dom';

/*
 * Memory's status line in a running page: React's client renderer on a fake document. The menu closes when an item is
 * pressed, so while a rebuild or an undo runs the page itself has to say so, under the title, where a screen reader
 * hears it. The menu is a stand-in that keeps its items, and the test presses one by calling its onClick.
 */

interface Item {
  id: string;
  label: string;
  onClick: () => void;
}
const seen = vi.hoisted(() => ({ items: [] as Item[] }));

vi.mock('@astryxdesign/core/DropdownMenu', () => ({
  DropdownMenu: (props: { items: Item[] }) => {
    seen.items = props.items;
    return null;
  },
}));

// The loading spinner reads the page by id to announce itself, which the fake document does not model.
vi.mock('@astryxdesign/core/Spinner', () => ({ Spinner: () => null }));

const win = installFakeWindow();
let createRoot: typeof import('react-dom/client').createRoot;
let MemoryPage: typeof import('../web/src/views/Memory').MemoryPage;
const mounted: { root: Root; node: FakeNode }[] = [];

beforeAll(async () => {
  ({ createRoot } = await import('react-dom/client'));
  ({ MemoryPage } = await import('../web/src/views/Memory'));
});

afterEach(async () => {
  for (const { root, node } of mounted.splice(0)) {
    await act(async () => root.unmount());
    node.parentNode?.removeChild(node);
  }
});

afterAll(() => {
  vi.unstubAllGlobals();
});

/** A request the test settles: the page's loads answer at once, and the pressed action waits for `finish`. */
function engine(slow: string) {
  let finish: (r: Record<string, unknown>) => void = () => {};
  const request = ((method: string, params: Record<string, unknown>) => {
    if (method === slow && (method !== 'memory.profile' || params.rebuild)) {
      return new Promise<Record<string, unknown>>((resolve) => {
        finish = resolve;
      });
    }
    if (method === 'memory.list') return Promise.resolve({ memories: [] });
    if (method === 'memory.profile') return Promise.resolve({ profile: null });
    if (method === 'memory.people') return Promise.resolve({ people: [] });
    return Promise.resolve({ episodes: [] });
  }) as Request;
  return { request, finish: (r: Record<string, unknown> = {}) => act(async () => finish(r)) };
}

/** The Memory page, loaded, with its status line. */
async function page(request: Request) {
  const node = win.document.createElement('div');
  win.document.body.appendChild(node);
  const root = createRoot(node as unknown as Element);
  mounted.push({ root, node });
  await act(async () => root.render(createElement(MemoryPage, { request, query: '', onQuery: () => {} })));
  const status = () => {
    const found = node.querySelector('.memory-status');
    if (!found) throw new Error('the page has no status line');
    return found;
  };
  const press = (id: string) =>
    act(async () => {
      const item = seen.items.find((i) => i.id === id);
      if (!item) throw new Error(`no menu item ${id}`);
      item.onClick();
    });
  return { status, press };
}

describe("Memory's status line", () => {
  it('is in the page and says nothing until an action runs, so a screen reader hears the words when they come', async () => {
    const { status } = await page(engine('none').request);
    expect(status().getAttribute('role')).toBe('status');
    expect(status().getAttribute('aria-live')).toBe('polite');
    expect(status().textContent).toBe('');
  });

  it('says the profile is rebuilding while Rebuild runs, and goes quiet when it is done', async () => {
    const slow = engine('memory.profile');
    const { status, press } = await page(slow.request);
    await press('rebuild');
    expect(status().textContent).toBe('Rebuilding profile…');
    await slow.finish({ profile: null });
    expect(status().textContent).toBe('');
  });

  it('says the last change is being undone while Undo runs', async () => {
    const slow = engine('memory.undo');
    const { status, press } = await page(slow.request);
    await press('undo');
    expect(status().textContent).toBe('Undoing the last change…');
    await slow.finish({ notice: 'Undid adding a fact.' });
    expect(status().textContent).toBe('');
  });
});
