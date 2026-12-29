import { describe, expect, it } from 'vitest';
import type { SessionRow } from '../src/engine/protocol/results';
import type { SavedFrame } from '../web/src/connection';
import { LAST_LIST_KEY, lastList } from '../web/src/lastlist';
import { RECENT_LIMIT, recentItems } from '../web/src/recent';
import { savedStore } from '../web/src/saved';

/*
 * The sidebar's copy of its list, which the app shows from launch until the engine answers: over the real store, an
 * engine that answers with `rows`, and a storage that outlives the page as localStorage does.
 */

const row = (id: string, updated: number, over: Partial<SessionRow> = {}): SessionRow => ({
  id,
  mode: 'code',
  model: 'm',
  title: `Title ${id}`,
  cwd: '/p',
  created: 1,
  updated,
  ...over,
});

const settle = () => new Promise((r) => setTimeout(r, 0));

function fakeStorage(text?: string) {
  const kept = new Map<string, string>(text === undefined ? [] : [[LAST_LIST_KEY, text]]);
  let writes = 0;
  return {
    getItem: (key: string) => kept.get(key) ?? null,
    setItem: (key: string, value: string) => {
      writes += 1;
      kept.set(key, value);
    },
    text: () => kept.get(LAST_LIST_KEY),
    writes: () => writes,
  };
}

/** A window opened on `storage`, whose engine answers sessions.list with what `engine.rows` holds then. */
function openWindow(storage: ReturnType<typeof fakeStorage>, engine: { rows: SessionRow[]; fails?: boolean }) {
  const saved = savedStore((async () => {
    if (engine.fails) throw new Error('The list could not be read.');
    return { sessions: [...engine.rows] };
  }) as never);
  let tell: (frame: SavedFrame) => void = () => {};
  const last = lastList({
    storage,
    saved,
    onSaved: (fn) => {
      tell = fn;
    },
  });
  return {
    saved,
    /** The rows the sidebar draws. */
    ids: () => (saved.view().rows ?? last()).map((r) => r.id),
    last,
    /** The sidebar asks for its rows, as its first render does. */
    async answer() {
      saved.subscribe(() => {}, RECENT_LIMIT);
      saved.refresh();
      await settle();
    },
    deleted: (...ids: string[]) => tell({ kind: 'saved', deleted: ids }),
  };
}

const lastIds = (storage: ReturnType<typeof fakeStorage>) => openWindow(storage, { rows: [] }).ids();

describe('the last known list', () => {
  it('is drawn at the next launch until the engine answers, which corrects it', async () => {
    const storage = fakeStorage();
    const first = openWindow(storage, { rows: [row('p', 1, { pinnedAt: 5 }), row('a', 30), row('b', 20)] });
    expect(first.ids()).toEqual([]);
    await first.answer();

    const next = openWindow(storage, { rows: [row('a', 30, { title: 'Renamed' })] });
    expect(next.ids()).toEqual(['p', 'a', 'b']);
    expect(recentItems(next.last())[0]).toEqual({
      id: 'p',
      title: 'Title p',
      updated: 1,
      pinned: true,
      mode: 'code',
      cwd: '/p',
    });
    await next.answer();
    expect(next.ids()).toEqual(['a']);
    expect(openWindow(storage, { rows: [] }).last()[0].title).toBe('Renamed');
  });

  it('does not count as loaded, so the pages that list more go on waiting for the engine', async () => {
    const storage = fakeStorage();
    await openWindow(storage, { rows: [row('a', 1)] }).answer();
    expect(openWindow(storage, { rows: [] }).saved.view().rows).toBeUndefined();
  });

  it('keeps only what a row of the sidebar needs, and no more rows than it lists', async () => {
    const storage = fakeStorage();
    const long = row('s0', 99, { description: 'About it', snippet: 'words said', waiting: 2 });
    const many = Array.from({ length: 30 }, (_, i) => row(`s${i + 1}`, 90 - i));
    await openWindow(storage, { rows: [long, ...many] }).answer();
    const kept = JSON.parse(storage.text() ?? '');
    expect(kept).toHaveLength(RECENT_LIMIT);
    expect(kept[0]).toEqual({ id: 's0', title: 'Title s0', updated: 99, mode: 'code', cwd: '/p', waiting: 2 });
  });

  it('keeps room for the newest when many are pinned, as the sidebar does', async () => {
    const storage = fakeStorage();
    const pinned = Array.from({ length: 12 }, (_, i) => row(`p${i}`, 1, { pinnedAt: 50 - i }));
    const rows = [...pinned, row('a', 30), row('b', 20)];
    const drawn = recentItems(rows).map((r) => r.id);
    await openWindow(storage, { rows }).answer();
    expect(lastIds(storage)).toEqual(drawn);
  });

  it('drops a deleted conversation at once, and does not take it back from a list read before', async () => {
    const storage = fakeStorage();
    const engine = { rows: [row('a', 30), row('b', 20)] };
    const win = openWindow(storage, engine);
    await win.answer();
    win.deleted('a');
    expect(lastIds(storage)).toEqual(['b']);
    // An answer that was on its way as the conversation went still has it.
    engine.rows = [row('a', 30), row('b', 20)];
    await win.answer();
    expect(lastIds(storage)).toEqual(['b']);
  });

  it("drops a deleted conversation another window's list put there", async () => {
    const storage = fakeStorage();
    const b = openWindow(storage, { rows: [row('a', 30)] });
    await b.answer();
    // Window A has an old conversation open, so its list holds that one too.
    const a = openWindow(storage, { rows: [row('a', 30), row('old', 1)] });
    await a.answer();
    b.deleted('old');
    expect(lastIds(storage)).toEqual(['a']);
  });

  it("puts a window's newer answer over what another window wrote since, though it is the one it had", async () => {
    const storage = fakeStorage();
    const b = openWindow(storage, { rows: [row('a', 30)] });
    await b.answer();
    await openWindow(storage, { rows: [row('a', 30), row('gone', 1)] }).answer();
    await b.answer();
    expect(lastIds(storage)).toEqual(['a']);
  });

  it("does not put a window's old rows over another window's newer ones when a load fails", async () => {
    const storage = fakeStorage();
    const engine = { rows: [row('a', 30)], fails: false };
    const old = openWindow(storage, engine);
    await old.answer();
    await openWindow(storage, { rows: [row('new', 40), row('a', 30)] }).answer();
    engine.fails = true;
    await old.answer();
    expect(old.saved.view().error).toBe('The list could not be read.');
    expect(lastIds(storage)).toEqual(['new', 'a']);
  });

  it('is written only when it changed', async () => {
    const storage = fakeStorage();
    const engine = { rows: [row('a', 30)] };
    const win = openWindow(storage, engine);
    await win.answer();
    engine.rows = [row('a', 30)];
    await win.answer();
    expect(storage.writes()).toBe(1);
  });

  it('ignores what it cannot read, row by row', () => {
    for (const text of ['', '{', 'null', '7', '"a"', '{"id":"a"}', '[null, 3, "a", []]']) {
      expect(lastIds(fakeStorage(text))).toEqual([]);
    }
    const good = { id: 'a', title: null, updated: 5 };
    const text = JSON.stringify([
      { ...good, id: '' },
      { ...good, id: 7 },
      { ...good, id: 'x', title: { evil: 1 } },
      { ...good, id: 'y', updated: 'soon' },
      { ...good, pinnedAt: 'yes', mode: 'root', waiting: -1, cwd: 7, extra: 1 },
      { ...good, title: 'The same id again' },
    ]);
    expect(openWindow(fakeStorage(text), { rows: [] }).last()).toEqual([good]);
  });

  it('is empty, and stops nothing, when the storage refuses', async () => {
    const refuses = () => {
      throw new Error('no storage');
    };
    const win = openWindow({ ...fakeStorage(), getItem: refuses, setItem: refuses }, { rows: [row('a', 1)] });
    expect(win.ids()).toEqual([]);
    await win.answer();
    expect(win.ids()).toEqual(['a']);
  });
});
