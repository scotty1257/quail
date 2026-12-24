import { act, createElement } from 'react';
import type { Root } from 'react-dom/client';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { Request } from '../web/src/views/page';
import { FakeEvent, type FakeNode, installFakeWindow } from './fake-dom';

/*
 * Memory's status line and Profile button in a running page: React's client renderer on a fake document. The menu
 * closes when an item is pressed, and a rebuild can take many seconds, so while a rebuild or an undo runs the page
 * itself has to say so, under the title, where a screen reader hears it. The menu is a stand-in that keeps its items,
 * and the test presses one by calling its onClick; the Profile button is pressed with a click event.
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
  vi.restoreAllMocks();
  for (const { root, node } of mounted.splice(0)) {
    await act(async () => root.unmount());
    node.parentNode?.removeChild(node);
  }
});

afterAll(() => {
  vi.unstubAllGlobals();
});

/**
 * A request the test settles: the page's loads answer at once, and the pressed action waits for `finish` (or `fail`).
 * A finished rebuild's profile is what the next load reads, as the engine stores it.
 */
function engine(slow: string) {
  let finish: (r: Record<string, unknown>) => void = () => {};
  let fail: (e: Error) => void = () => {};
  let stored: unknown = null;
  const request = ((method: string, params: Record<string, unknown>) => {
    if (method === slow && (method !== 'memory.profile' || params.rebuild)) {
      return new Promise<Record<string, unknown>>((resolve, reject) => {
        finish = (r) => {
          if (method === 'memory.profile') stored = r.profile;
          resolve(r);
        };
        fail = reject;
      });
    }
    if (method === 'memory.add') return Promise.resolve({ memory: { uid: 'new' } });
    if (method === 'memory.list') return Promise.resolve({ memories: [] });
    if (method === 'memory.profile') return Promise.resolve({ profile: stored });
    if (method === 'memory.people') return Promise.resolve({ people: [] });
    return Promise.resolve({ episodes: [] });
  }) as Request;
  return {
    request,
    finish: (r: Record<string, unknown> = {}) => act(async () => finish(r)),
    fail: (message: string) => act(async () => fail(new Error(message))),
  };
}

/** The Memory page, loaded, with its status line, its menu and its Profile button. */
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
  const profileButton = () => {
    const found = node.querySelector('.profile-head')?.querySelector('button');
    if (!found) throw new Error('the Profile heading has no button');
    return found;
  };
  const rebuild = () => act(async () => void profileButton().dispatchEvent(new FakeEvent('click', { bubbles: true })));
  const add = async (fact: string) => {
    const field = node.querySelector('form')?.querySelector('input') as FakeNode & { value: string };
    field.value = fact;
    await act(async () => void field.dispatchEvent(new FakeEvent('input')));
    await act(async () => void field.closest('form')?.dispatchEvent(new FakeEvent('submit')));
  };
  return { node, status, press, rebuild, profileButton, add };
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
    const { status, rebuild, profileButton } = await page(slow.request);
    expect(profileButton().textContent).toBe('Build profile');
    await rebuild();
    expect(status().textContent).toBe('Rebuilding profile…');
    expect(profileButton().textContent).toBe('Rebuilding…');
    expect(profileButton().getAttribute('aria-disabled')).toBe('true');
    await slow.finish({ profile: { sections: { identity: 'A nurse in Leeds.' }, builtAt: 1, fromEvents: 1 } });
    expect(status().textContent).toBe('');
  });

  it('shows the new profile once a rebuild is done', async () => {
    const slow = engine('memory.profile');
    const { node, rebuild, profileButton } = await page(slow.request);
    await rebuild();
    await slow.finish({ profile: { sections: { identity: 'A nurse in Leeds.' }, builtAt: 1, fromEvents: 1 } });
    expect(node.querySelector('.profile')?.textContent).toContain('A nurse in Leeds.');
    expect(profileButton().textContent).toBe('Rebuild');
  });

  it('says so when a rebuild from nothing gives an empty profile', async () => {
    const slow = engine('memory.profile');
    const { node, rebuild } = await page(slow.request);
    await rebuild();
    await slow.finish({ profile: { sections: { identity: '' }, builtAt: 1, fromEvents: 0 } });
    expect(node.textContent).toContain('The profile is empty: Quail found nothing about you in what it remembers.');
  });

  it("shows a failed rebuild's reason on the error line", async () => {
    const slow = engine('memory.profile');
    const { node, status, rebuild } = await page(slow.request);
    await rebuild();
    await slow.fail("The fast model (small) couldn't build the profile. Check models.fast in config.toml.");
    expect(node.querySelector('[role="alert"]')?.textContent).toContain('Check models.fast in config.toml.');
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

  it('clears the error of an action that failed as the next one starts', async () => {
    vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:x');
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
    const make = win.document.createElement.bind(win.document);
    vi.spyOn(win.document, 'createElement').mockImplementation((tag: string) =>
      Object.assign(make(tag), tag === 'a' ? { click: () => {} } : {}),
    );
    const slow = engine('memory.undo');
    const { node, press, add } = await page(slow.request);
    const error = () => node.querySelector('[role="alert"]')?.textContent ?? '';
    for (const next of [() => press('undo'), () => add('Likes tea.'), () => press('export')]) {
      await press('undo');
      await slow.fail('The database is locked.');
      expect(error()).toContain('The database is locked.');
      await next();
      expect(error()).toBe('');
      await slow.finish({ notice: 'Undid saving "Likes tea."' });
    }
  });

  it('says a second time that there is nothing to undo, as a new line for a screen reader', async () => {
    const slow = engine('memory.undo');
    const { node, press } = await page(slow.request);
    const line = () => node.querySelectorAll('[role="status"]').find((n) => n.textContent === 'Nothing to undo.');
    await press('undo');
    await slow.finish({ notice: '' });
    const first = line()?.childNodes[0];
    expect(first).toBeDefined();
    await press('undo');
    await slow.finish({ notice: '' });
    expect(line()?.childNodes[0]).toBeDefined();
    expect(line()?.childNodes[0]).not.toBe(first);
  });

  it("shows an undone memory's words as they were saved, never as Markdown", async () => {
    const said = 'Undid saving "Likes *green* tea, `strong`, _not_ [sweet](https://x.test) # 1"';
    const slow = engine('memory.undo');
    const { node, press } = await page(slow.request);
    await press('undo');
    await slow.finish({ notice: said });
    expect(node.textContent).toContain(said);
    expect(node.querySelector('em, code, a')).toBeNull();
  });
});
