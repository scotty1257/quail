import { act, createElement } from 'react';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { installFakeWindow } from './fake-dom';

const win = installFakeWindow();
vi.stubGlobal('CSS', { supports: () => false, escape: (s: string) => s });
vi.stubGlobal(
  'ResizeObserver',
  class {
    observe() {}
    disconnect() {}
  },
);
vi.stubGlobal(
  'MutationObserver',
  class {
    observe() {}
    disconnect() {}
    takeRecords() {
      return [];
    }
  },
);
let exportItem: (() => void) | undefined;
vi.mock('../web/src/views/Nest', () => ({ NothingYet: () => null }));
// The menu is not under test: keep the Export item's handler.
vi.mock('@astryxdesign/core/DropdownMenu', () => ({
  DropdownMenu: (p: { items: { label?: string; onClick?: () => void }[] }) => {
    exportItem = p.items.find((i) => /export/i.test(i.label ?? ''))?.onClick;
    return null;
  },
}));
let createRoot: typeof import('react-dom/client').createRoot;
let MemoryPage: typeof import('../web/src/views/Memory').MemoryPage;
beforeAll(async () => {
  ({ createRoot } = await import('react-dom/client'));
  ({ MemoryPage } = await import('../web/src/views/Memory'));
});
afterAll(() => vi.unstubAllGlobals());

describe('exporting memory while a search is typed', () => {
  it('exports everything remembered, not only the matches', async () => {
    const fact = (uid: string, text: string) => ({ uid, kind: 'fact', text, source: 'user', created: 0 });
    const all = [fact('1', 'Likes green tea'), fact('2', 'Lives in Porto')];
    const request = (async (method: string, p: { query?: string }) => {
      if (method === 'memory.list') return { memories: p.query ? all.slice(0, 1) : all };
      if (method === 'memory.profile') return { profile: null };
      if (method === 'memory.people') return { people: [] };
      return { episodes: [] };
    }) as never;
    let saved: Blob | undefined;
    vi.spyOn(URL, 'createObjectURL').mockImplementation((b) => {
      saved = b as Blob;
      return 'blob:x';
    });
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
    Object.assign(win.document, { getElementById: () => null });
    const make = win.document.createElement.bind(win.document);
    vi.spyOn(win.document, 'createElement').mockImplementation((tag: string) =>
      Object.assign(make(tag), tag === 'a' ? { click: () => {} } : {}),
    );
    const container = win.document.createElement('div');
    win.document.body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    await act(async () => root.render(createElement(MemoryPage, { request, query: 'tea', onQuery: () => {} })));
    await act(async () => exportItem?.());
    expect(await saved?.text()).toContain('Lives in Porto');
    await act(async () => root.unmount());
  });
});
