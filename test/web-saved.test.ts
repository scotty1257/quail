import { describe, expect, it, vi } from 'vitest';
import type { SessionRow } from '../src/engine/protocol/results';
import { RequestError } from '../web/src/connection';
import { RECENT_LIMIT } from '../web/src/recent';
import { type SavedStore, type SavedView, savedRows, savedStore } from '../web/src/saved';
import { SESSIONS_LIMIT } from '../web/src/sessions';

/*
 * The saved-conversations store over a fake engine: an in-memory list that answers the sessions.* methods the store
 * sends, as src/engine/data.ts does (pinned first, newest first; a refusal is a RequestError with the engine's code).
 */

const row = (id: string, updated: number, over: Partial<SessionRow> = {}): SessionRow => ({
  id,
  mode: 'chat',
  model: 'm',
  title: `Title ${id}`,
  cwd: '/p',
  created: 1,
  updated,
  ...over,
});

/** The fake engine: its rows, every request it was sent, and the ids it refuses to change, as an open one is. */
function fakeEngine(rows: SessionRow[]) {
  const saved = new Map(rows.map((r) => [r.id, { ...r }]));
  const sent: [string, Record<string, unknown>][] = [];
  const busy = new Set<string>();
  let pins = 1000;
  const find = (id: string) => {
    const r = saved.get(id);
    if (!r) throw new RequestError('notFound', `No saved conversation has the id ${id}.`);
    if (busy.has(id)) throw new RequestError('busy', 'That conversation is open. Close it, then delete it.');
    return r;
  };
  const ordered = () =>
    [...saved.values()].sort((a, b) => (b.pinnedAt ?? 0) - (a.pinnedAt ?? 0) || b.updated - a.updated);
  const request = async (method: string, params: Record<string, unknown>): Promise<unknown> => {
    sent.push([method, params]);
    switch (method) {
      case 'sessions.list': {
        const query = typeof params.query === 'string' ? params.query.toLowerCase() : '';
        const isIn = (r: SessionRow) => params.folder === undefined || r.cwd === params.folder;
        const hits = ordered().filter((r) => isIn(r) && (r.title ?? '').toLowerCase().includes(query));
        return { sessions: hits.slice(0, (params.limit as number | undefined) ?? 50) };
      }
      case 'sessions.rename':
        find(params.sessionId as string).title = params.title as string;
        return { renamed: true };
      case 'sessions.pin': {
        const r = find(params.sessionId as string);
        if (params.pinned) r.pinnedAt = ++pins;
        else delete r.pinnedAt;
        return { pinned: params.pinned };
      }
      case 'sessions.delete':
        for (const id of params.sessionIds as string[]) find(id);
        for (const id of params.sessionIds as string[]) saved.delete(id);
        return { deleted: (params.sessionIds as string[]).length };
      default:
        throw new Error(`The fake engine has no ${method}.`);
    }
  };
  return { request: request as never, sent, saved, busy };
}

/** Waits for the store's batched load and the fake engine's answer. */
const settle = () => new Promise((r) => setTimeout(r, 0));

/** A listener wanting `limit` rows, keeping each view it was told of. */
function listen(store: SavedStore, limit: number) {
  const seen: SavedView[] = [];
  const stop = store.subscribe(() => seen.push(store.view()), limit);
  return { seen, stop, rows: () => savedRows(store.view(), limit)?.map((r) => r.id) };
}

describe('the saved-conversations store', () => {
  it('loads as many rows as its largest listener wants, pinned first and then the newest', async () => {
    const engine = fakeEngine([row('a', 30), row('b', 20), row('p', 10, { pinnedAt: 5 })]);
    const store = savedStore(engine.request);
    const recent = listen(store, RECENT_LIMIT);
    await settle();
    expect(engine.sent).toEqual([['sessions.list', { limit: RECENT_LIMIT }]]);
    expect(recent.rows()).toEqual(['p', 'a', 'b']);
    // The page wants more: until they come, it has nothing to show, while Recent keeps its rows.
    const page = listen(store, SESSIONS_LIMIT);
    expect(page.rows()).toBeUndefined();
    await settle();
    expect(engine.sent.at(-1)).toEqual(['sessions.list', { limit: SESSIONS_LIMIT }]);
    expect(page.rows()).toEqual(['p', 'a', 'b']);
    expect(recent.rows()).toEqual(['p', 'a', 'b']);
  });

  it('sends one request for refreshes asked together, and keeps only the answer to the latest', async () => {
    const engine = fakeEngine([row('a', 1)]);
    const store = savedStore(engine.request);
    listen(store, RECENT_LIMIT);
    store.refresh();
    store.refresh();
    await settle();
    expect(engine.sent).toHaveLength(1);

    // An answer that comes back after a later request was sent is dropped, so it cannot undo the later one.
    const answers: ((rows: SessionRow[]) => void)[] = [];
    const slow = savedStore(
      (async () => new Promise((resolve) => answers.push((rows) => resolve({ sessions: rows })))) as never,
    );
    const l = listen(slow, RECENT_LIMIT);
    await settle();
    slow.refresh();
    await settle();
    answers[1]([row('new', 2)]);
    await settle();
    answers[0]([row('old', 1)]);
    await settle();
    expect(l.rows()).toEqual(['new']);
  });

  it('keeps the rows it had when a load fails, and says why until one succeeds', async () => {
    const engine = fakeEngine([row('a', 1)]);
    let refuse = false;
    const store = savedStore((async (method: string, params: Record<string, unknown>) => {
      if (refuse) throw new Error('The engine is busy.');
      return (engine.request as (m: string, p: unknown) => Promise<unknown>)(method, params);
    }) as never);
    const l = listen(store, RECENT_LIMIT);
    await settle();
    refuse = true;
    store.refresh();
    await settle();
    expect(store.view().error).toBe('The engine is busy.');
    expect(l.rows()).toEqual(['a']);
    refuse = false;
    store.refresh();
    await settle();
    expect(store.view().error).toBeUndefined();
  });

  it('searches titles and messages with the page’s limit, without changing the list', async () => {
    const engine = fakeEngine([row('a', 2, { title: 'Fix the parser' }), row('b', 1, { title: 'Lunch' })]);
    const store = savedStore(engine.request);
    const l = listen(store, RECENT_LIMIT);
    await settle();
    expect((await store.search('  parser ')).map((r) => r.id)).toEqual(['a']);
    expect(engine.sent.at(-1)).toEqual(['sessions.list', { query: 'parser', limit: SESSIONS_LIMIT }]);
    expect(l.rows()).toEqual(['a', 'b']);
  });

  it('lists and searches one folder, and leaves the list every page shares as it is', async () => {
    const here = { cwd: '/p/site' };
    const engine = fakeEngine([row('new', 9), row('a', 2, { ...here, title: 'Fix the parser' }), row('b', 1, here)]);
    const store = savedStore(engine.request);
    const l = listen(store, RECENT_LIMIT);
    await settle();
    expect((await store.inFolder('/p/site'))?.map((r) => r.id)).toEqual(['a', 'b']);
    expect(engine.sent.at(-1)).toEqual(['sessions.list', { folder: '/p/site', limit: SESSIONS_LIMIT }]);
    expect((await store.search(' parser ', '/p/site')).map((r) => r.id)).toEqual(['a']);
    const params = { folder: '/p/site', query: 'parser', limit: SESSIONS_LIMIT };
    expect(engine.sent.at(-1)).toEqual(['sessions.list', params]);
    store.refresh();
    await settle();
    expect(l.rows()).toEqual(['new', 'a', 'b']);
  });

  it('can’t list one folder on an older engine, which it asks once, and searches every conversation there', async () => {
    const engine = fakeEngine([row('a', 2, { cwd: '/p/site' }), row('b', 1)]);
    let refused = 0;
    const store = savedStore((async (method: string, params: Record<string, unknown>) => {
      if (!('folder' in params)) return (engine.request as (m: string, p: unknown) => Promise<unknown>)(method, params);
      refused += 1;
      throw new RequestError('invalid', 'The page sent a request the engine could not read.');
    }) as never);
    expect((await store.search('title', '/p/site')).map((r) => r.id)).toEqual(['a', 'b']);
    expect(await store.inFolder('/p/site')).toBeUndefined();
    expect(refused).toBe(1);
  });

  it('gives a search its hits once the connection is back when it dropped before the answer', async () => {
    const engine = fakeEngine([row('a', 2, { title: 'Fix the parser' })]);
    let drops = 2;
    const store = savedStore((async (method: string, params: Record<string, unknown>) => {
      if (drops-- > 0) throw new RequestError('offline', 'The connection dropped.');
      return (engine.request as (m: string, p: unknown) => Promise<unknown>)(method, params);
    }) as never);
    expect((await store.search('parser')).map((r) => r.id)).toEqual(['a']);
  });

  it('asks once for the titles that hold the words, and leaves asking again after a drop to the action search', async () => {
    const asked: unknown[] = [];
    let drops = 1;
    const store = savedStore((async (method: string, params: unknown) => {
      asked.push([method, params]);
      if (drops-- > 0) throw new RequestError('offline', 'The connection dropped.');
      return { sessions: [row('a', 1)] };
    }) as never);
    await expect(store.titles(' parser ')).rejects.toThrow('The connection dropped.');
    expect((await store.titles(' parser ')).map((r) => r.id)).toEqual(['a']);
    const request = ['sessions.list', { query: 'parser', titles: true, limit: 6 }];
    expect(asked).toEqual([request, request]);
  });

  it('finds no titles on an older engine, which it asks once, and passes on any other refusal', async () => {
    let sent = 0;
    let code: 'invalid' | 'unavailable' = 'unavailable';
    const store = savedStore((async () => {
      sent += 1;
      throw new RequestError(code, 'No.');
    }) as never);
    await expect(store.titles('a')).rejects.toThrow('No.');
    code = 'invalid';
    expect(await store.titles('a')).toEqual([]);
    expect(await store.titles('ab')).toEqual([]);
    expect(sent).toBe(2);
  });

  it('renames through the engine, and every listener sees the new title', async () => {
    const engine = fakeEngine([row('a', 2), row('b', 1)]);
    const store = savedStore(engine.request);
    const recent = listen(store, RECENT_LIMIT);
    const page = listen(store, SESSIONS_LIMIT);
    await settle();
    const edits = store.view().edits;
    await store.rename('b', 'Lisbon trip');
    await settle();
    expect(engine.sent).toContainEqual(['sessions.rename', { sessionId: 'b', title: 'Lisbon trip' }]);
    const title = (v: SavedView | undefined) => v?.rows?.find((r) => r.id === 'b')?.title;
    expect(title(recent.seen.at(-1))).toBe('Lisbon trip');
    expect(title(page.seen.at(-1))).toBe('Lisbon trip');
    expect(store.view().edits).toBe(edits + 1);
  });

  it('pins a conversation to the top and unpins it back into its place', async () => {
    const engine = fakeEngine([row('a', 3), row('b', 2), row('c', 1)]);
    const store = savedStore(engine.request);
    const l = listen(store, SESSIONS_LIMIT);
    await settle();
    await store.pin('c', true);
    await settle();
    expect(l.rows()).toEqual(['c', 'a', 'b']);
    expect(store.view().rows?.[0].pinnedAt).toBeDefined();
    await store.pin('c', false);
    await settle();
    expect(l.rows()).toEqual(['a', 'b', 'c']);
  });

  it('deletes each in turn, reports what became of each, and every listener loses the ones that went', async () => {
    const engine = fakeEngine([row('a', 3), row('open', 2), row('c', 1)]);
    engine.busy.add('open');
    const store = savedStore(engine.request);
    const recent = listen(store, RECENT_LIMIT);
    const page = listen(store, SESSIONS_LIMIT);
    await settle();
    const progress: number[] = [];
    const outcome = await store.remove(['a', 'open', 'gone'], (n) => progress.push(n));
    await settle();
    expect(progress).toEqual([1, 2, 3]);
    expect(outcome).toEqual({
      deleted: ['a'],
      gone: ['gone'],
      failed: [{ id: 'open', reason: 'That conversation is open. Close it, then delete it.', code: 'busy' }],
    });
    expect(recent.rows()).toEqual(['open', 'c']);
    expect(page.rows()).toEqual(['open', 'c']);
  });

  it('changes nothing ahead of the engine: a refused rename or pin rejects with its sentence and the list stays', async () => {
    const engine = fakeEngine([row('a', 2), row('open', 1)]);
    engine.busy.add('open');
    const store = savedStore(engine.request);
    const l = listen(store, RECENT_LIMIT);
    await settle();
    const before = store.view();
    await expect(store.rename('open', 'New')).rejects.toThrow('That conversation is open.');
    await expect(store.pin('missing', true)).rejects.toThrow('No saved conversation has the id missing.');
    await settle();
    expect(store.view()).toBe(before);
    expect(l.seen).toHaveLength(1);
    expect(engine.sent.filter(([m]) => m === 'sessions.list')).toHaveLength(1);
  });

  it('reads the list and the search again when the engine says it changed elsewhere, once for changes together', async () => {
    const engine = fakeEngine([row('a', 1), row('b', 2)]);
    const store = savedStore(engine.request);
    const l = listen(store, RECENT_LIMIT);
    await settle();
    const loads = () => engine.sent.filter(([method]) => method === 'sessions.list').length;
    const { edits } = store.view();
    const before = loads();
    engine.saved.delete('a');
    for (let i = 0; i < 5; i++) store.changedElsewhere();
    await vi.waitFor(() => expect(l.rows()).toEqual(['b']));
    expect(loads()).toBe(before + 1);
    expect(store.view().edits).toBe(edits + 1);
  });

  it('asks for the row of the conversation on screen too, which may be older than the rows it wants', async () => {
    const engine = fakeEngine([row('a', 1)]);
    const store = savedStore(engine.request);
    listen(store, RECENT_LIMIT);
    store.onScreen('old');
    await settle();
    store.onScreen(undefined);
    store.refresh();
    await settle();
    expect(engine.sent).toEqual([
      ['sessions.list', { limit: RECENT_LIMIT, include: 'old' }],
      ['sessions.list', { limit: RECENT_LIMIT }],
    ]);
  });

  it('stops asking for that row once an older engine has refused it, and shows the list without it', async () => {
    const engine = fakeEngine([row('a', 1)]);
    const send = engine.request as unknown as (method: string, params: Record<string, unknown>) => Promise<unknown>;
    let refusals = 0;
    const store = savedStore((async (method: string, params: Record<string, unknown>) => {
      if (!('include' in params)) return send(method, params);
      refusals += 1;
      throw new RequestError('invalid', 'params: Unrecognized key: "include"');
    }) as never);
    const l = listen(store, RECENT_LIMIT);
    store.onScreen('old');
    for (let i = 0; i < 3; i++) {
      store.refresh();
      await settle();
    }
    expect(l.rows()).toEqual(['a']);
    expect(store.view().error).toBeUndefined();
    // Five that it can't read, and the engine closes the connection.
    expect(refusals).toBe(1);
  });

  it('leaves the list alone while it deletes several itself, and reads it once at the end', async () => {
    const engine = fakeEngine([row('a', 1), row('b', 2), row('c', 3)]);
    // The engine tells every page of each delete, the one that asked for it too.
    const send = engine.request as unknown as (method: string, params: Record<string, unknown>) => Promise<unknown>;
    const store: SavedStore = savedStore((async (method: string, params: Record<string, unknown>) => {
      const reply = await send(method, params);
      if (method === 'sessions.delete') store.changedElsewhere();
      return reply;
    }) as never);
    const l = listen(store, RECENT_LIMIT);
    await settle();
    const { edits } = store.view();
    await store.remove(['a', 'b']);
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(l.rows()).toEqual(['c']);
    expect(store.view().edits).toBe(edits + 1);
  });

  it('stops telling a listener that has gone, and loads nothing with none left', async () => {
    const engine = fakeEngine([row('a', 1)]);
    const store = savedStore(engine.request);
    const l = listen(store, RECENT_LIMIT);
    await settle();
    l.stop();
    store.refresh();
    await settle();
    expect(l.seen).toHaveLength(1);
    expect(engine.sent).toHaveLength(1);
  });
});
