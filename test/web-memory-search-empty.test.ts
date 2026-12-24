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
// The page's drawing and menu are not what is under test.
vi.mock('../web/src/views/Nest', () => ({ NothingYet: (p: { text: string }) => createElement('p', null, p.text) }));
vi.mock('@astryxdesign/core/DropdownMenu', () => ({ DropdownMenu: () => null }));
let createRoot: typeof import('react-dom/client').createRoot;
let MemoryPage: typeof import('../web/src/views/Memory').MemoryPage;
beforeAll(async () => {
  ({ createRoot } = await import('react-dom/client'));
  ({ MemoryPage } = await import('../web/src/views/Memory'));
});
afterAll(() => vi.unstubAllGlobals());

describe('a memory search that matches nothing', () => {
  it('does not say nothing is remembered', async () => {
    const fact = { uid: 'u1', kind: 'fact', text: 'Likes green tea', source: 'user', created: 0, sensitive: false };
    const request = (async (method: string, p: { query?: string }) => {
      if (method === 'memory.list') return { memories: p.query ? [] : [fact] };
      if (method === 'memory.profile') return { profile: null };
      if (method === 'memory.people') return { people: [] };
      return { episodes: [] };
    }) as never;
    Object.assign(win.document, { getElementById: () => null });
    const container = win.document.createElement('div');
    win.document.body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    await act(async () => root.render(createElement(MemoryPage, { request, query: 'coffee', onQuery: () => {} })));
    expect(container.textContent).not.toContain('Nothing remembered yet');
    expect(container.textContent).toContain('matches that search');
    await act(async () => root.unmount());
  });

  it('keeps the empty-memory text when nothing is stored and nothing is searched', async () => {
    const request = (async (method: string) => {
      if (method === 'memory.list') return { memories: [] };
      if (method === 'memory.profile') return { profile: null };
      if (method === 'memory.people') return { people: [] };
      return { episodes: [] };
    }) as never;
    Object.assign(win.document, { getElementById: () => null });
    const container = win.document.createElement('div');
    win.document.body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    await act(async () => root.render(createElement(MemoryPage, { request, query: '', onQuery: () => {} })));
    expect(container.textContent).toContain('Nothing remembered yet');
    await act(async () => root.unmount());
  });
});

describe('a past conversation that was deleted', () => {
  it('keeps its summary, and only one still saved is a link', async () => {
    const past = (sessionId: string, saved: boolean) => ({
      sessionId,
      title: sessionId,
      summary: 'A trip.',
      at: 0,
      saved,
    });
    const request = (async (method: string) => {
      if (method === 'memory.list') return { memories: [] };
      if (method === 'memory.profile') return { profile: null };
      if (method === 'memory.people') return { people: [] };
      return { episodes: [past('kept', true), past('deleted', false)] };
    }) as never;
    Object.assign(win.document, { getElementById: () => null });
    const container = win.document.createElement('div');
    win.document.body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    await act(async () => root.render(createElement(MemoryPage, { request, query: '', onQuery: () => {} })));
    expect(container.textContent).toContain('deleted');
    expect(container.querySelectorAll('a').map((a) => a.getAttribute('href'))).toEqual(['/c/kept']);
    await act(async () => root.unmount());
  });
});
