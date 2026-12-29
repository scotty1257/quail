import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as store from '../src/store/db';
import { tempDir } from './helpers';

const HERE = '/x';

/** Saves a conversation with one message; `purpose` marks it as one that quail had with itself in the background. */
function save(
  id: string,
  o: { purpose?: string; mode?: string; words?: string; updated?: number } = {},
): store.SavedAt {
  const about = store.aboutColumns({
    ...{ mode: o.mode ?? 'chat', model: 'm', title: `About ${id}`, egress: '' },
    purpose: o.purpose ?? '',
  });
  const messages = [{ role: 'user', content: o.words ?? 'the harbour at noon' }];
  const saved = store.saveNewConversation({ id, cwd: HERE }, about, { messages });
  if (o.updated) store.getDb().prepare('UPDATE sessions SET updated = ? WHERE id = ?').run(o.updated, id);
  return saved;
}

const purposeOf = (id: string) =>
  (store.getDb().prepare('SELECT purpose FROM sessions WHERE id = ?').get(id) as { purpose: string | null }).purpose;
const ids = (rows: { id: string }[]) => rows.map((r) => r.id);

beforeEach(() => {
  vi.stubEnv('QUAIL_DB', `${tempDir('background-saved')}/q.db`);
  store.getDb();
});
afterEach(() => store.closeDb());

describe('a conversation quail had with itself in the background', () => {
  // The newest of all, so that every list and `quail -c` would begin with it.
  beforeEach(() => {
    save('chat0001', { updated: 1000 });
    save('back0001', { purpose: 'draft', updated: 2000 });
  });

  it('is in no list of the owner’s conversations', () => {
    expect(ids(store.listSessions())).toEqual(['chat0001']);
    expect(ids(store.listSessions('chat'))).toEqual(['chat0001']);
    expect(ids(store.listSessions(undefined, 15, [HERE]))).toEqual(['chat0001']);
    expect(store.sessionsIn([HERE], 5)).toMatchObject({ total: 1, latest: [{ id: 'chat0001' }] });
    expect(store.sessionStats()).toEqual({ count: 1 });
  });

  it('is not put in a list because a page has it open', () => {
    expect(store.sessionRow('chat0001')).toMatchObject({ id: 'chat0001' });
    expect(store.sessionRow('back0001')).toBeUndefined();
  });

  it('is not the newest one that `quail -c` goes on with, in its mode or in any', () => {
    expect(store.latestSession('chat', HERE)?.id).toBe('chat0001');
    expect(store.latestSession(undefined, HERE)?.id).toBe('chat0001');
  });

  it('says nothing of when a folder was last used', () => {
    save('back0002', { purpose: 'mission', mode: 'work', updated: 3000 });
    expect(store.lastUseIn([HERE])).toEqual({ used: 1000 });
  });

  it('is found by no search, by its words or by its title', async () => {
    expect(ids(await store.searchSessions('harbour', 10))).toEqual(['chat0001']);
    expect(ids(await store.searchSessions('harbour', 10, undefined, [HERE]))).toEqual(['chat0001']);
    expect(ids(store.searchTitles('about', 10))).toEqual(['chat0001']);
  });

  it('is not among the pinned ones either', () => {
    for (const id of ['chat0001', 'back0001']) store.pinSession(id, true);
    expect(ids(store.pinnedSessions())).toEqual(['chat0001']);
  });

  it('can be opened by its id, as the Assistant page does', () => {
    expect(store.loadSessionById('back0001')?.id).toBe('back0001');
    expect(store.loadSession('back0001')?.id).toBe('back0001');
  });

  it('is not what the start of an id means, which the owner has from their lists', () => {
    save('both1111', { updated: 1000 });
    save('both2222', { purpose: 'draft', updated: 2000 });
    expect(store.sessionIdFor('both')).toBe('both1111');
    expect(store.sessionIdFor('back')).toBeUndefined();
    expect(store.deleteSessions(['both', 'back'])).toEqual({ deleted: 1, ambiguous: [], missing: ['back'] });
    expect(store.deleteSessions(['back0001'])).toEqual({ deleted: 1, ambiguous: [], missing: [] });
  });

  // deleteOldRuns (src/keeper/daily.ts) does that, which knows the ones that a card links to.
  it('is not cleared away with the owner’s old ones, and not counted among them', () => {
    store.pinSession('back0001', true);
    save('back0002', { purpose: 'draft', updated: 1000 });
    expect(store.pruneSessions(7)).toEqual({ deleted: 1, keptPinned: 0 });
    expect(store.loadSessionById('back0001')?.id).toBe('back0001');
    expect(store.loadSessionById('back0002')?.id).toBe('back0002');
  });
});

describe('whose conversation a row is', () => {
  it('is kept when nothing says otherwise', () => {
    const at = save('back0001', { purpose: 'draft' });
    store.saveAbout(at, store.aboutColumns({ mode: 'chat', model: 'other', title: null, egress: '' }));
    expect(purposeOf('back0001')).toBe('draft');
  });

  it('is cleared for good by a save as a chat', () => {
    const at = save('back0001', { purpose: 'draft' });
    const about = store.aboutColumns({ mode: 'chat', model: 'm', title: null, egress: '', purpose: '' });
    store.saveConversation(at, about, { messages: [{ role: 'user', content: 'mine now' }] });
    expect(purposeOf('back0001')).toBeNull();
    expect(ids(store.listSessions())).toEqual(['back0001']);
  });

  it('is none for a chat, new or saved whole', () => {
    save('chat0001');
    store.saveSession({ id: 'chat0002', mode: 'chat', model: 'm', title: null, cwd: HERE }, []);
    expect([purposeOf('chat0001'), purposeOf('chat0002')]).toEqual([null, null]);
  });
});

describe('the lists', () => {
  const planOf = (ask: () => unknown): string[] => {
    const prepare = vi.spyOn(store.getDb(), 'prepare');
    ask();
    const asked = prepare.mock.calls.map(([sql]) => sql);
    prepare.mockRestore();
    return asked.map((sql) =>
      (store.getDb().prepare(`EXPLAIN QUERY PLAN ${sql}`).all() as { detail: string }[])
        .map((s) => s.detail)
        .join(' | '),
    );
  };

  // In its order and without a look at each row, as it was before there were others to leave out.
  it.each<[string, () => unknown]>([
    ['of all', () => store.listSessions()],
    ['of one mode', () => store.listSessions('chat')],
    ['of one folder', () => store.listSessions(undefined, 15, ['/x', '/real/x'])],
    ['by title', () => store.searchTitles('about', 10)],
    ['by title in one mode', () => store.searchTitles('about', 10, 'chat')],
    ['how many there are', () => store.sessionStats()],
  ])('find the owner’s own by an index that holds no others: %s', (_, ask) => {
    for (const plan of planOf(ask)) expect(plan).toMatch(/sessions USING (COVERING )?INDEX sessions_\w+_owners/);
  });

  it('have no index left from before that holds them all', () => {
    const path = `${tempDir('old')}/q.db`;
    store.closeDb();
    vi.stubEnv('QUAIL_DB', path);
    store.getDb().exec('CREATE INDEX sessions_cwd ON sessions(cwd, updated DESC, mode)');
    store.closeDb();
    const left = store.getDb().prepare("SELECT name FROM sqlite_master WHERE name = 'sessions_cwd'").all();
    expect(left).toEqual([]);
  });
});
