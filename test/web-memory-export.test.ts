import { act, createElement } from 'react';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { installFakeWindow } from './fake-dom';
import { oneLine, SAVED_WORDS, shownInTerminal, shownOnPage } from './markdown-words';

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
let cutLine: typeof import('../web/src/views/Memory').cutLine;
beforeAll(async () => {
  ({ createRoot } = await import('react-dom/client'));
  ({ MemoryPage, cutLine } = await import('../web/src/views/Memory'));
});
afterEach(() => vi.restoreAllMocks());
afterAll(() => vi.unstubAllGlobals());

const fact = (uid: string, text: string) => ({ uid, kind: 'fact', text, source: 'user', created: 0 });

/** Draws the Memory page over `memoryList`, runs `use` with what it shows, and returns what Export then saves. */
async function exported(
  memoryList: (p: { query?: string; after?: string }) => { memories: unknown[]; more?: number },
  query: string,
  use: (shown: string) => void = () => {},
): Promise<string | undefined> {
  const request = (async (method: string, p: { query?: string; after?: string }) => {
    if (method === 'memory.list') return memoryList(p);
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
  await act(async () => root.render(createElement(MemoryPage, { request, query, onQuery: () => {} })));
  use(container.textContent ?? '');
  await act(async () => exportItem?.());
  await act(async () => root.unmount());
  return saved?.text();
}

describe('exporting memory', () => {
  it('exports everything remembered while a search is typed, not only the matches', async () => {
    const all = [fact('1', 'Likes green tea'), fact('2', 'Lives in Porto')];
    const text = await exported((p) => ({ memories: p.query ? all.slice(0, 1) : all }), 'tea');
    expect(text).toContain('Lives in Porto');
  });

  it('exports what did not fit in the list too, and the page says the list is cut', async () => {
    const pages: Record<string, { memories: unknown[]; more?: number }> = {
      first: { memories: [fact('1', 'Likes green tea'), fact('2', 'Lives in Porto')], more: 2 },
      '2': { memories: [fact('3', 'Is a nurse')], more: 1 },
      '3': { memories: [fact('4', 'Is allergic to penicillin')] },
    };
    const text = await exported(
      (p) => pages[p.after ?? 'first'],
      '',
      (shown) => expect(shown).toContain('These are the newest 2 of 4. Search looks through all of them.'),
    );
    expect(text?.match(/^- .*(?= \()/gm)).toEqual([
      '- Likes green tea',
      '- Lives in Porto',
      '- Is a nurse',
      '- Is allergic to penicillin',
    ]);
  });
});

describe('a memory in the exported file, which is Markdown', () => {
  it.each(SAVED_WORDS)('reads as it was saved: %j', async (text) => {
    const file = (await exported(() => ({ memories: [fact('1', text), fact('2', 'Lives in Porto')] }), '')) ?? '';
    for (const shown of [shownInTerminal(file), shownOnPage(file)]) {
      expect(shown).toContain(`${oneLine(text)} (fact, `);
      expect(shown).toContain('Lives in Porto (fact, ');
    }
  });
});

describe('cutLine', () => {
  it('says how much of the list is shown, only when some is left out', () => {
    expect(cutLine({ shown: 2, searching: false })).toBeUndefined();
    expect(cutLine({ shown: 2100, more: 900, searching: false })).toBe(
      'These are the newest 2,100 of 3,000. Search looks through all of them.',
    );
    expect(cutLine({ shown: 2100, more: 900, searching: true })).toBe(
      'These are the newest 2,100 of 3,000 matches. Add a word to narrow it down.',
    );
  });
});
