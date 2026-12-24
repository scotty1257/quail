import { act, createElement, type ReactElement, type ReactNode } from 'react';
import type { Root } from 'react-dom/client';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { SessionRow } from '../src/engine/protocol/results';
import { RECENT_LIMIT, recentItems } from '../web/src/recent';
import { type SavedStore, savedStore, useSaved } from '../web/src/saved';
import { renameLostText } from '../web/src/views/renames';
import { FakeEvent, type FakeNode, installFakeWindow } from './fake-dom';

/*
 * A rename while the list changes under it, on the Conversations page and in the sidebar's Recent: the list is read
 * again whenever a conversation starts, stops or is changed elsewhere, and what was typed must not go with the row.
 */

interface Item {
  id?: string;
  label?: string;
  onClick?: () => void;
}
// A stand-in whose items are buttons: Astryx's own menu needs a layout the fake document doesn't have.
vi.mock('@astryxdesign/core/DropdownMenu', () => ({
  DropdownMenu: ({ items }: { items: Item[] }) =>
    items.map((item) =>
      item.label ? createElement('button', { key: item.id, type: 'button', onClick: item.onClick }, item.label) : null,
    ),
}));
vi.mock('@astryxdesign/core/Spinner', () => ({ Spinner: () => null }));
vi.mock('@astryxdesign/core/AlertDialog', () => ({ AlertDialog: () => null }));

const win = installFakeWindow();
Object.assign(win.document, { hasFocus: () => true });
vi.stubGlobal('CSS', { supports: () => false, escape: (s: string) => s });
class Observer {
  observe() {}
  unobserve() {}
  disconnect() {}
}
vi.stubGlobal('ResizeObserver', Observer);

let createRoot: typeof import('react-dom/client').createRoot;
let SessionsPage: typeof import('../web/src/views/Sessions').SessionsPage;
let RecentList: typeof import('../web/src/views/Shell').RecentList;
let useRecentMenu: typeof import('../web/src/views/RecentMenu').useRecentMenu;
let root: Root | undefined;
beforeAll(async () => {
  ({ createRoot } = await import('react-dom/client'));
  ({ SessionsPage } = await import('../web/src/views/Sessions'));
  ({ RecentList } = await import('../web/src/views/Shell'));
  ({ useRecentMenu } = await import('../web/src/views/RecentMenu'));
});
afterEach(async () => {
  await act(async () => root?.unmount());
  root = undefined;
});
afterAll(() => vi.unstubAllGlobals());

const DAY = 24 * 60 * 60 * 1000;
const row = (id: string, title: string, o: Partial<SessionRow> = {}) =>
  ({ id, title, mode: 'chat', model: 'm', cwd: '/x', created: 1, updated: Date.now() - 40 * DAY, ...o }) as SessionRow;

/** Draws `view` over a store whose engine holds `rows`, which the test changes as another device would. */
async function page(view: (saved: SavedStore) => ReactElement, rows: SessionRow[]) {
  const engine = { rows };
  const request = async (method: string) => (method === 'sessions.list' ? { sessions: engine.rows } : {});
  const saved = savedStore(request as never);
  const node = win.document.createElement('div');
  win.document.body.appendChild(node);
  root = createRoot(node as unknown as Element);
  const settle = () => act(async () => void (await new Promise((r) => setTimeout(r, 0))));
  await act(async () => root?.render(view(saved)));
  await settle();
  /** The rename form's field, or null while no row is being renamed. */
  const field = () =>
    (node.querySelector('form')?.querySelector('input') ?? null) as (FakeNode & { value: string }) | null;
  return {
    field,
    text: () => node.textContent,
    /** Presses the first row's Rename and types `title` in its field. */
    rename: async (title: string) => {
      const button = node.querySelectorAll('button').find((b) => b.textContent === 'Rename');
      await act(async () => void button?.dispatchEvent(new FakeEvent('click')));
      const input = field();
      if (!input) throw new Error('the rename form did not open');
      input.value = title;
      await act(async () => void input.dispatchEvent(new FakeEvent('input')));
    },
    changeElsewhere: async (next: SessionRow[]) => {
      engine.rows = next;
      saved.refresh();
      await settle();
    },
  };
}

/** Recent as main.tsx draws it, with the app's error line under it. */
function Sidebar({ saved, said }: { saved: SavedStore; said: string[] }): ReactNode {
  const rows = useSaved(saved, RECENT_LIMIT).rows ?? [];
  const { menu } = useRecentMenu({
    saved,
    request: (async () => ({})) as never,
    onError: (message) => void (message && said.push(message)),
  });
  return createElement(RecentList, {
    recent: recentItems(rows.slice(0, RECENT_LIMIT), undefined),
    current: 'home',
    menu,
  } as never);
}

const conversations = (saved: SavedStore) =>
  createElement(SessionsPage, { request: (async () => ({})) as never, saved, query: '', onQuery() {} });

const PARSER = row('a', 'Fix the parser');
const TRIP = row('b', 'Lisbon trip', { updated: Date.now() - 50 * DAY });

describe('renaming on the Conversations page', () => {
  it('says that the conversation was deleted on another device, with the title that was typed', async () => {
    const p = await page(conversations, [PARSER, TRIP]);
    await p.rename('Parser fixes');
    await p.changeElsewhere([TRIP]);
    expect(p.field()).toBeNull();
    expect(p.text()).toContain('“Fix the parser” was deleted, so its new title was not saved: Parser fixes');
  });

  it('says so when it was the only one', async () => {
    const p = await page(conversations, [PARSER]);
    await p.rename('Parser fixes');
    await p.changeElsewhere([]);
    expect(p.text()).toContain('was not saved: Parser fixes');
  });

  it('says nothing when no title was typed', async () => {
    const p = await page(conversations, [PARSER, TRIP]);
    await p.rename('Fix the parser');
    await p.changeElsewhere([TRIP]);
    expect(p.text()).not.toContain('was deleted');
  });

  it('goes on in the new row of a conversation that moved to another group', async () => {
    const p = await page(conversations, [PARSER, TRIP]);
    await p.rename('Parser fixes');
    await p.changeElsewhere([{ ...PARSER, updated: Date.now() }, TRIP]);
    expect(p.field()?.value ?? p.field()?.getAttribute('value')).toBe('Parser fixes');
    expect(p.text()).not.toContain('was not saved');
  });
});

describe('renaming in Recent', () => {
  const said: string[] = [];
  const sidebar = (saved: SavedStore) => createElement(Sidebar, { saved, said });
  afterEach(() => void said.splice(0));

  it('says that the conversation was deleted on another device, with the title that was typed', async () => {
    const p = await page(sidebar, [PARSER, TRIP]);
    await p.rename('Parser fixes');
    await p.changeElsewhere([TRIP]);
    expect(p.field()).toBeNull();
    expect(said).toEqual(['“Fix the parser” was deleted, so its new title was not saved: Parser fixes']);
  });

  it('goes on in the new row of a conversation that moved to another group', async () => {
    const p = await page(sidebar, [PARSER, TRIP]);
    await p.rename('Parser fixes');
    await p.changeElsewhere([{ ...PARSER, updated: Date.now() }, TRIP]);
    expect(p.field()?.value ?? p.field()?.getAttribute('value')).toBe('Parser fixes');
    expect(said).toEqual([]);
  });
});

describe('renameLostText', () => {
  const lost = { id: 'a', was: 'Fix the parser', typed: 'Parser fixes ' };

  it('does not call a conversation deleted that newer ones may have pushed off a full list', () => {
    const text = '“Fix the parser” is no longer in the list, so its new title was not saved: Parser fixes';
    expect(renameLostText(lost, { rows: [TRIP], limit: 1 })).toBe(text);
    expect(renameLostText(lost, { rows: [PARSER, TRIP], limit: 200 })).toBe(text);
  });
});
