import { createElement, type ReactNode, useState } from 'react';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { SessionRow } from '../src/engine/protocol/results';
import { type Route, routePath } from '../web/src/router';
import { type SavedStore, savedStore } from '../web/src/saved';
import { SESSIONS_LIMIT } from '../web/src/sessions';
import { fakePage } from './mounted-page';
import { chatIn, refusal } from './projects-support';

/*
 * Conversations opened with a project picked, as a project's "All conversations" leads to it: the address names the
 * folder, the project selector shows it, and choosing another one there changes the address.
 */

vi.mock('@astryxdesign/core/DropdownMenu', () => import('./fake-menu'));
// A stand-in that is its options as buttons: Astryx's own opens a list that needs a layout.
vi.mock('@astryxdesign/core/Selector', () => ({
  Selector: ({ label, value, options, onChange }: SelectorProps) =>
    createElement(
      'div',
      { 'data-selector': label, 'data-value': value },
      options.map((o) =>
        createElement('button', { key: o.value, type: 'button', onClick: () => onChange(o.value) }, o.label),
      ),
      createElement('button', { type: 'button', onClick: () => onChange(null) }, `Any ${label}`),
    ),
}));
interface SelectorProps {
  label: string;
  value?: string;
  options: { value: string; label: string }[];
  onChange: (value: string | null) => void;
}

const page = fakePage();
let SessionsPage: typeof import('../web/src/views/Sessions').SessionsPage;
beforeAll(async () => {
  ({ SessionsPage } = await import('../web/src/views/Sessions'));
});
afterEach(() => page.close());
afterAll(() => vi.unstubAllGlobals());

const ROWS: SessionRow[] = [chatIn('/w/site', 'a'), chatIn('/w/site', 'b'), chatIn('/w/notes', 'c', { mode: 'work' })];

/** The page over its address, as main.tsx draws it; `go` opens another address, as a link or Back does. */
let go: (route: Route & { page: 'sessions' }) => void;
let address: string;
function Conversations({ saved, from }: { saved: SavedStore; from: Route & { page: 'sessions' } }): ReactNode {
  const [route, setRoute] = useState(from);
  go = setRoute;
  address = routePath(route);
  return createElement(SessionsPage, {
    request: (async () => ({})) as never,
    saved,
    query: route.q ?? '',
    onQuery: (q) => setRoute({ ...route, q }),
    folder: route.folder,
    onFolder: (folder) => setRoute({ ...route, folder }),
  });
}

/**
 * An engine with these conversations. It answers as the real one does: a folder's are found by its real path too,
 * which they carry, and the limit is of those.
 */
function engine(rows: SessionRow[], links: Record<string, string> = {}) {
  const world = { rows, asked: [] as Params[], before: (_: Params): unknown => undefined };
  const saved = savedStore((async (_: string, params: Params) => {
    world.asked.push(params);
    await world.before(params);
    const { folder, query = '', limit = 50 } = params;
    const isIn = (s: SessionRow) => folder === undefined || s.cwd === (links[folder] ?? folder);
    const found = world.rows.filter((s) => isIn(s) && s.title?.toLowerCase().includes(query.toLowerCase()));
    return { sessions: found.sort((x, y) => y.updated - x.updated).slice(0, limit) };
  }) as never);
  return { world, saved, asked: () => world.asked.filter((p) => p.folder !== undefined) };
}
interface Params {
  folder?: string;
  query?: string;
  limit?: number;
}

const show = async (from: Route & { page: 'sessions' }, { saved } = engine(ROWS)) => {
  await page.show(createElement(Conversations, { saved, from }));
  await settle();
};
/** Lets what the page asked for be answered, and drawn. */
const settle = async (wait = 0) => {
  const { act } = await import('react');
  await act(async () => void (await new Promise((r) => setTimeout(r, wait))));
  for (let tick = 0; tick < 6; tick++) await act(async () => void (await new Promise((r) => setTimeout(r, 0))));
};
/** A promise a test keeps open until it says so. */
function held() {
  let go = () => {};
  const until = new Promise<void>((resolve) => {
    go = resolve;
  });
  return { until, go };
}
const count = () => page.win.document.querySelector('.page-count')?.textContent.replace(', ', '');
const chips = () => page.win.document.querySelectorAll('.chip').map((chip) => chip.getAttribute('aria-label'));
/** The projects on offer. */
const projects = () =>
  page.win.document
    .querySelectorAll('[data-selector]')
    .find((n) => n.getAttribute('data-selector') === 'Project')
    ?.querySelectorAll('button')
    .map((option) => option.textContent);
/** The ids of the rows listed. */
const listed = () =>
  page.win.document.querySelectorAll('[data-session]').map((row) => row.getAttribute('data-session'));

describe('Conversations with a project picked', () => {
  it('lists the ones in the folder the address names', async () => {
    await show({ page: 'sessions', folder: '/w/notes' });
    expect(listed()).toEqual(['c']);
  });

  it('puts the project chosen there in the address, with the search kept, and takes it out again', async () => {
    await show({ page: 'sessions', q: 'about' });
    await page.press('site');
    expect(listed()).toEqual(['a', 'b']);
    expect(address).toBe('/sessions?q=about&folder=%2Fw%2Fsite');
    await page.press('Clear filters');
    expect(address).toBe('/sessions?q=about');
    expect(listed()).toHaveLength(3);
  });

  it('follows the address while it stays open', async () => {
    await show({ page: 'sessions', folder: '/w/notes' });
    const { act } = await import('react');
    await act(async () => go({ page: 'sessions', folder: '/w/site' }));
    expect(listed()).toEqual(['a', 'b']);
    await act(async () => go({ page: 'sessions' }));
    expect(listed()).toHaveLength(3);
  });

  it('says that nothing matches for a folder without any, with the way back to all of them', async () => {
    await show({ page: 'sessions', folder: '/w/gone' });
    expect(listed()).toEqual([]);
    await page.press('Clear filters');
    expect(listed()).toHaveLength(3);
    expect(address).toBe('/sessions');
  });
});

describe('a project whose conversations are older than the ones the page loads', () => {
  const newer = Array.from({ length: SESSIONS_LIMIT }, (_, i) => chatIn('/w/busy', `n${i}`, { updated: 1000 + i }));
  const old = ['x', 'y', 'z'].map((id, i) => chatIn('/w/old', id, { updated: 9 - i, mode: i ? 'code' : 'work' }));

  it('is listed whole, with its own count, and the list the sidebar reads stays as it is', async () => {
    const e = engine([...newer, ...old]);
    await show({ page: 'sessions', folder: '/w/old' }, e);
    expect(listed()).toEqual(['x', 'y', 'z']);
    expect(e.asked()).toEqual([{ folder: '/w/old', limit: SESSIONS_LIMIT }]);
    expect(count()).toBe('3');
    expect(chips()).toEqual(['All 3', 'Code 2', 'Work 1']);
    expect(page.text()).not.toContain('These are the newest');
    // The other projects can still be chosen.
    expect(projects()).toEqual(['Any project', 'busy', 'old', 'Any Project']);
    expect(e.saved.view().rows).toHaveLength(SESSIONS_LIMIT);
    await page.press('Work 1');
    expect(listed()).toEqual(['x']);
    expect(count()).toBe('1 of 3');
  });

  it('is searched whole too, by the engine, in that folder', async () => {
    const e = engine([...newer, ...old, chatIn('/w/busy', 'other', { title: 'About x too' })]);
    await show({ page: 'sessions', folder: '/w/old', q: 'about x' }, e);
    await settle(200);
    expect(listed()).toEqual(['x']);
    expect(e.asked()).toContainEqual({ folder: '/w/old', query: 'about x', limit: SESSIONS_LIMIT });
  });

  it('gives way to the next project at once, with nothing of its own left in that one’s list', async () => {
    const e = engine([...newer, ...old, ...ROWS.map((s) => ({ ...s, updated: 2000 }))]);
    await show({ page: 'sessions', folder: '/w/old', q: 'about' }, e);
    await settle(200);
    expect(listed()).toEqual(['x', 'y', 'z']);
    const answer = held();
    e.world.before = () => answer.until;
    const { act } = await import('react');
    await act(async () => go({ page: 'sessions', folder: '/w/notes', q: 'about' }));
    expect(listed()).toEqual(['c']);
    // Its list is there before the search has looked through it.
    e.world.before = ({ query }) => (query ? answer.until : undefined);
    e.saved.refresh();
    await settle();
    expect(listed()).toEqual(['c']);
    expect(count()).toBe('1');
    answer.go();
    await settle(200);
    expect(listed()).toEqual(['c']);
  });

  it('is read again when a conversation in it changes', async () => {
    const e = engine([...newer, ...old]);
    await show({ page: 'sessions', folder: '/w/old' }, e);
    e.world.rows = e.world.rows.filter((s) => s.id !== 'y');
    e.saved.refresh();
    await settle();
    expect(listed()).toEqual(['x', 'z']);
  });
});

describe('a project reached through a link', () => {
  const links = { '/w/link': '/real/site' };
  const rows = [
    chatIn('/real/site', 'a'),
    chatIn('/real/site', 'b', { title: 'Broken feed' }),
    chatIn('/w/notes', 'c'),
  ];

  it('lists its conversations, which carry the folder’s real path, and searches them', async () => {
    await show({ page: 'sessions', folder: '/w/link' }, engine(rows, links));
    expect(listed()).toEqual(['a', 'b']);
    // One project, by the name it was opened by.
    expect(projects()).toEqual(['Any project', 'link', 'notes', 'Any Project']);
    await page.close();
    await show({ page: 'sessions', folder: '/w/link', q: 'feed' }, engine(rows, links));
    await settle(200);
    expect(listed()).toEqual(['b']);
  });

  it('says that it is loading, and not that nothing is in it, while the engine is asked', async () => {
    const e = engine(rows, links);
    const answer = held();
    e.world.before = ({ folder }) => (folder ? answer.until : undefined);
    await show({ page: 'sessions', folder: '/w/link' }, e);
    expect(page.text()).toContain('Loading conversations…');
    expect(page.text()).not.toMatch(/match|Clear search/);
    answer.go();
    await settle();
    expect(listed()).toEqual(['a', 'b']);
  });
});

describe('an engine that can’t say what is in a folder', () => {
  it('older than the page: the ones among the newest are listed, as they were, and nothing is said of it', async () => {
    const e = engine(ROWS);
    e.world.before = ({ folder }) => {
      if (folder) throw refusal('The page sent a request the engine could not read.', 'invalid');
    };
    await show({ page: 'sessions', folder: '/w/site' }, e);
    expect(listed()).toEqual(['a', 'b']);
    expect(count()).toBe('2 of 3');
    expect(page.text()).not.toContain('could not read');
    e.saved.refresh();
    await settle();
    expect(e.asked()).toHaveLength(1);
  });

  it('for now: it says why, lists the ones it has, and Retry asks again', async () => {
    const e = engine([...ROWS, chatIn('/w/site', 'z', { updated: 0 })]);
    let isLocked = true;
    e.world.before = ({ folder }) => {
      if (folder && isLocked) throw refusal('The history is locked.');
    };
    await show({ page: 'sessions', folder: '/w/site' }, e);
    expect(listed()).toEqual(['a', 'b', 'z']);
    expect(page.text()).toContain("Couldn't load the project's conversations: The history is locked.");
    isLocked = false;
    await page.press('Retry');
    expect(page.text()).not.toContain('locked');
    expect(count()).toBe('3');
  });
});
