import { act, createElement } from 'react';
import type { Root } from 'react-dom/client';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { FakeEvent, type FakeNode, installFakeWindow } from './fake-dom';

/*
 * Renaming a Conversations row in place, in a running page: React's client renderer on a fake document. The field
 * has no Save or Cancel button, so leaving it must cancel, or a phone (no Esc key) could never back out of a rename.
 */

const win = installFakeWindow();
// The window has the focus unless a test says another app took it.
let pageHasFocus = true;
Object.assign(win.document, { hasFocus: () => pageHasFocus });

let createRoot: typeof import('react-dom/client').createRoot;
let SessionItem: typeof import('../web/src/views/Sessions').SessionItem;
let RecentRename: typeof import('../web/src/views/Shell').RecentRename;
const mounted: { root: Root; nodes: FakeNode[] }[] = [];

beforeAll(async () => {
  ({ createRoot } = await import('react-dom/client'));
  ({ SessionItem } = await import('../web/src/views/Sessions'));
  ({ RecentRename } = await import('../web/src/views/Shell'));
});

afterEach(async () => {
  pageHasFocus = true;
  for (const { root, nodes } of mounted.splice(0)) {
    await act(async () => root.unmount());
    for (const node of nodes) node.parentNode?.removeChild(node);
  }
});

afterAll(() => {
  vi.unstubAllGlobals();
});

const TOO_LONG = "A conversation's name can be at most 120 characters. Shorten it and try again.";

/** A row with its rename field open, beside a button the focus can go to. `rename` answers the save. */
async function renamingRow(rename: (id: string, title: string) => Promise<void> = async () => {}) {
  const list = win.document.createElement('ul');
  const elsewhere = win.document.createElement('button');
  win.document.body.appendChild(list);
  win.document.body.appendChild(elsewhere);
  const root = createRoot(list as unknown as Element);
  mounted.push({ root, nodes: [list, elsewhere] });
  const renames: [string, string][] = [];
  const actions = {
    rename: (id: string, title: string) => {
      renames.push([id, title]);
      return rename(id, title);
    },
  };
  await act(async () =>
    root.render(
      createElement(SessionItem, {
        session: { id: 's1', mode: 'chat', model: 'm', title: 'Fix the parser', cwd: '/x', created: 1, updated: 1 },
        selected: false,
        actions: actions as never,
        onSelect() {},
        onDelete() {},
        onInspect() {},
        startRenaming: true,
      }),
    ),
  );
  // The row's first input is its checkbox; the title's field is the one in the rename form.
  const field = () => list.querySelector('form')?.querySelector('input') ?? null;
  return { list, elsewhere, field, renames };
}

describe('renaming a row in place', () => {
  it('starts in the field, holding the title', async () => {
    const { field } = await renamingRow();
    expect(field()).not.toBeNull();
    expect(win.document.activeElement).toBe(field());
  });

  it('cancels when the focus leaves for the rest of the page, as a tap away does, and leaves it there', async () => {
    const { list, elsewhere, field, renames } = await renamingRow();
    await act(async () => elsewhere.focus());
    expect(field()).toBeNull();
    expect(list.querySelector('a')?.getAttribute('class')).toBe('row-title');
    expect(renames).toEqual([]);
    // The focus stays where it went: it is not taken back to the row's ⋯.
    expect(win.document.activeElement).toBe(elsewhere);
  });

  it('cancels with Esc, and gives the focus back to the row’s ⋯, where Rename was chosen', async () => {
    const { list, field, renames } = await renamingRow();
    const input = field() as FakeNode;
    await act(async () => {
      input.dispatchEvent(new FakeEvent('keydown', { key: 'Escape' }));
    });
    expect(field()).toBeNull();
    expect(renames).toEqual([]);
    expect(win.document.activeElement).toBe(list.querySelector('.session-more'));
  });

  it('stays open at the Escape that ends an input method’s composition', async () => {
    const { field } = await renamingRow();
    for (const init of [{ isComposing: true }, { keyCode: 229 }])
      await act(async () => void field()?.dispatchEvent(new FakeEvent('keydown', { key: 'Escape', ...init })));
    expect(field()).not.toBeNull();
  });

  it('stays open while it saves, when the focus leaves it', async () => {
    let finish = () => {};
    const { elsewhere, field, renames } = await renamingRow(
      () =>
        new Promise<void>((resolve) => {
          finish = resolve;
        }),
    );
    const input = field() as FakeNode;
    await act(async () => {
      input.closest('form')?.dispatchEvent(new FakeEvent('submit'));
    });
    expect(renames).toEqual([['s1', 'Fix the parser']]);
    await act(async () => elsewhere.focus());
    expect(field()).not.toBeNull();
    await act(async () => finish());
    expect(field()).toBeNull();
  });

  it('says beside the field why a title was refused, which the top of the page may be too far away to show', async () => {
    const { list, field } = await renamingRow(async () => Promise.reject(new Error(TOO_LONG)));
    const input = field() as FakeNode;
    await act(async () => void input.closest('form')?.dispatchEvent(new FakeEvent('submit')));
    expect(field()?.value).toBe('Fix the parser');
    expect(list.querySelector('form')?.textContent).toContain(TOO_LONG);
    expect(input.getAttribute('aria-invalid')).toBe('true');
  });

  it('stays open when another app takes the focus, so it is still there when the owner comes back', async () => {
    const { elsewhere, field } = await renamingRow();
    pageHasFocus = false;
    await act(async () => elsewhere.focus());
    expect(field()).not.toBeNull();
  });
});

it('a rename in the sidebar says why it was refused beside its field, which on a phone covers the page', async () => {
  const drawer = win.document.createElement('div');
  win.document.body.appendChild(drawer);
  const root = createRoot(drawer as unknown as Element);
  mounted.push({ root, nodes: [drawer] });
  const closed = vi.fn();
  const item = { id: 's1', title: 'Fix the parser', updated: 1 };
  const rename = async () => Promise.reject(new Error(TOO_LONG));
  await act(async () => root.render(createElement(RecentRename, { item, rename, onClose: closed })));
  await act(async () => void drawer.querySelector('form')?.dispatchEvent(new FakeEvent('submit')));
  expect(drawer.querySelector('form')?.textContent).toContain(TOO_LONG);
  expect(drawer.querySelector('input')?.value).toBe('Fix the parser');
  expect(closed).not.toHaveBeenCalled();
});
