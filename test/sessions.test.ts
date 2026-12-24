import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';

describe('session management', () => {
  let store: typeof import('../src/store/db');
  beforeAll(async () => {
    process.env.QUAIL_DB = join(mkdtempSync(join(tmpdir(), 'qs-')), 'q.db');
    store = await import('../src/store/db');
  });
  it('renames, deletes by prefix and prunes old sessions', () => {
    store.saveSession({ id: 'aaaa1111', mode: 'chat', model: 'm', title: 'first', cwd: '/x' }, [
      { role: 'user', content: 'hi' },
    ]);
    store.saveSession({ id: 'bbbb2222', mode: 'code', model: 'm', title: 'second', cwd: '/x' }, [
      { role: 'user', content: 'yo' },
    ]);
    expect(store.renameSession('aaaa1111', 'renamed')).toBe(true);
    expect(store.loadSession('aaaa')?.title).toBe('renamed');
    expect(store.deleteSessions(['bb']).deleted).toBe(0); // too short to be safe
    expect(store.deleteSessions(['bbbb']).deleted).toBe(1);
    expect(store.sessionStats().count).toBe(1);
    expect(store.pruneSessions(1)).toEqual({ deleted: 0, keptPinned: 0 });
    store
      .getDb()
      .prepare('UPDATE sessions SET updated = ?')
      .run(Date.now() - 10 * 86_400_000);
    expect(store.pruneSessions(7)).toEqual({ deleted: 1, keptPinned: 0 });
  });
});

describe('deleting by a prefix that matches several sessions', () => {
  const first = 'abcd1111-0000-0000-0000-000000000000';
  const second = 'abcd2222-0000-0000-0000-000000000000';
  let store: typeof import('../src/store/db');
  beforeAll(async () => {
    store = await import('../src/store/db');
    for (const id of [first, second])
      store.saveSession({ id, mode: 'chat', model: 'm', title: id, cwd: '/x' }, [{ role: 'user', content: 'hi' }]);
  });

  it('deletes nothing and lists the matches when a prefix is ambiguous', () => {
    expect(store.deleteSessions(['abcd'])).toEqual({
      deleted: 0,
      ambiguous: [{ prefix: 'abcd', ids: [first, second] }],
      missing: [],
    });
    expect(store.loadSession(first)?.id).toBe(first);
    expect(store.loadSession(second)?.id).toBe(second);
  });

  // `quail sessions rm abcd1111 abcd` deleted both: with the first gone, the second id matched one session only.
  it.each([[['abcd1111', 'abcd']], [['abcd', 'abcd1111']]])('finds every id before it deletes any: %j', (ids) => {
    const [third, fourth] = ['efab1111-0000', 'efab2222-0000'];
    for (const id of [third, fourth])
      store.saveSession({ id, mode: 'chat', model: 'm', title: id, cwd: '/x' }, [{ role: 'user', content: 'hi' }]);
    expect(store.deleteSessions(ids.map((id) => id.replace('abcd', 'efab')))).toEqual({
      deleted: 1,
      ambiguous: [{ prefix: 'efab', ids: [third, fourth] }],
      missing: [],
    });
    expect(store.loadSession(third)).toBeUndefined();
    expect(store.loadSession(fourth)?.id).toBe(fourth);
    expect(store.deleteSessions([fourth])).toMatchObject({ deleted: 1 });
  });

  it('counts a session named twice once, and does not call it missing', () => {
    store.saveSession({ id: 'cafe1111-0000', mode: 'chat', model: 'm', title: 'x', cwd: '/x' }, [
      { role: 'user', content: 'hi' },
    ]);
    expect(store.deleteSessions(['cafe1111', 'cafe'])).toEqual({ deleted: 1, ambiguous: [], missing: [] });
  });

  it('deletes only the one session a longer prefix matches', () => {
    expect(store.deleteSessions(['abcd1'])).toEqual({ deleted: 1, ambiguous: [], missing: [] });
    expect(store.loadSession(first)).toBeUndefined();
    expect(store.loadSession(second)?.id).toBe(second);
  });

  it('still refuses wildcards and prefixes under four characters', () => {
    const prefixes = ['%%%%', '____', 'abc'];
    expect(store.deleteSessions(prefixes)).toEqual({ deleted: 0, ambiguous: [], missing: prefixes });
    expect(store.sessionStats().count).toBe(1);
  });
});

describe('switching a session to another mode', () => {
  it('saves the new mode, so --continue in that mode finds it', async () => {
    const store = await import('../src/store/db');
    store.saveSession({ id: 'dddd4444', mode: 'chat', model: 'm', title: 't', cwd: '/x' }, []);
    store.saveSession({ id: 'dddd4444', mode: 'code', model: 'm', title: 't', cwd: '/x' }, []);
    expect(store.loadSession('dddd4444')?.mode).toBe('code');
  });
  it('finds the newest session for a folder in any mode when no mode is given', async () => {
    const store = await import('../src/store/db');
    const said = [{ role: 'user', content: 'hello' }];
    store.saveSession({ id: 'eeee5555', mode: 'code', model: 'm', title: 'old code', cwd: '/proj' }, said);
    await new Promise((r) => setTimeout(r, 5));
    store.saveSession({ id: 'ffff6666', mode: 'chat', model: 'm', title: 'new chat', cwd: '/proj' }, said);
    expect(store.latestSession(undefined, '/proj')?.id).toBe('ffff6666');
    expect(store.latestSession('code', '/proj')?.id).toBe('eeee5555');
  });
});

describe('title repair', () => {
  it('recomputes raw titles from the first message', async () => {
    const store = await import('../src/store/db');
    const { titleFrom } = await import('../src/agent/revise');
    store.saveSession({ id: 'cccc3333', mode: 'chat', model: 'm', title: '<context> Current time: now', cwd: '/x' }, [
      { role: 'user', content: '<context>\nCurrent time: now\n</context>\n\nplan my week' },
    ]);
    expect(store.repairTitles(titleFrom)).toBe(1);
    expect(store.loadSession('cccc')?.title).toBe('plan my week');
    expect(store.repairTitles(titleFrom)).toBe(0);
  });
});
