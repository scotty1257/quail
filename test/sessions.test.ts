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
    expect(store.deleteSessions(['bb'])).toBe(0); // too short to be safe
    expect(store.deleteSessions(['bbbb'])).toBe(1);
    expect(store.sessionStats().count).toBe(1);
    expect(store.pruneSessions(1)).toBe(0);
    store
      .getDb()
      .prepare('UPDATE sessions SET updated = ?')
      .run(Date.now() - 10 * 86_400_000);
    expect(store.pruneSessions(7)).toBe(1);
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
    store.saveSession({ id: 'eeee5555', mode: 'code', model: 'm', title: 'old code', cwd: '/proj' }, []);
    await new Promise((r) => setTimeout(r, 5));
    store.saveSession({ id: 'ffff6666', mode: 'chat', model: 'm', title: 'new chat', cwd: '/proj' }, []);
    expect(store.latestSession(undefined, '/proj')?.id).toBe('ffff6666');
    expect(store.latestSession('code', '/proj')?.id).toBe('eeee5555');
  });
});

describe('title repair', () => {
  it('recomputes raw titles from the first message', async () => {
    const store = await import('../src/store/db');
    const { stripContext } = await import('../src/attachments');
    store.saveSession({ id: 'cccc3333', mode: 'chat', model: 'm', title: '<context> Current time: now', cwd: '/x' }, [
      { role: 'user', content: '<context>\nCurrent time: now\n</context>\n\nplan my week' },
    ]);
    expect(store.repairTitles(stripContext)).toBe(1);
    expect(store.loadSession('cccc')?.title).toBe('plan my week');
    expect(store.repairTitles(stripContext)).toBe(0);
  });
});
