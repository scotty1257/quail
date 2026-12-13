import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as store from '../src/store/db';

const tempDb = () => join(mkdtempSync(join(tmpdir(), 'quail-db-')), 'quail.db');

afterEach(() => store.closeDb());

describe('getDb with a second quail process', () => {
  it('fails cleanly while another handle holds the write lock, then opens a complete database', () => {
    const path = tempDb();
    const other = new DatabaseSync(path);
    other.exec('PRAGMA journal_mode = WAL; CREATE TABLE other (x); BEGIN IMMEDIATE; INSERT INTO other VALUES (1);');
    expect(() => store.getDb(path, 50)).toThrow(/locked|busy/i);
    other.exec('COMMIT');
    other.close();
    // The failed attempt must not be cached: this call initialises a fresh handle with every table.
    const db = store.getDb(path);
    expect(() => db.prepare('SELECT COUNT(*) FROM sessions').get()).not.toThrow();
    const cols = (db.prepare('PRAGMA table_info(memories)').all() as { name: string }[]).map((c) => c.name);
    expect(cols).toContain('embedding');
  });

  it('waits for a lock held briefly by another process instead of throwing', async () => {
    const path = tempDb();
    const { spawn } = await import('node:child_process');
    const holder = spawn(
      process.execPath,
      [
        '-e',
        `const { DatabaseSync } = require('node:sqlite');
         const db = new DatabaseSync(${JSON.stringify(path)});
         db.exec('PRAGMA journal_mode = WAL; CREATE TABLE other (x); BEGIN IMMEDIATE; INSERT INTO other VALUES (1);');
         process.stdout.write('locked\\n');
         setTimeout(() => { db.exec('COMMIT'); db.close(); }, 400);`,
      ],
      { stdio: ['ignore', 'pipe', 'inherit'] },
    );
    await new Promise<void>((resolve) => holder.stdout.once('data', () => resolve()));
    const db = store.getDb(path);
    expect(() => db.prepare('SELECT COUNT(*) FROM sessions').get()).not.toThrow();
    await new Promise((resolve) => holder.once('exit', resolve));
  });

  it('tolerates a column another process added first', () => {
    const db = new DatabaseSync(':memory:');
    db.exec('CREATE TABLE t (a)');
    store.addColumn(db, 't', 'b', 'BLOB');
    expect(() => store.addColumn(db, 't', 'b', 'BLOB')).not.toThrow();
    db.close();
  });
});

describe('session id prefixes are matched literally', () => {
  const save = (id: string) =>
    store.saveSession({ id, mode: 'chat', model: 'm', title: id, cwd: '/x' }, [{ role: 'user', content: 'hi' }]);

  it('does not treat % or _ in a prefix as wildcards', () => {
    store.getDb(tempDb());
    save('aaaa1111');
    save('bbbb2222');
    expect(store.loadSession('%')).toBeUndefined();
    expect(store.loadSession('a_aa')).toBeUndefined();
    expect(store.deleteSessions(['%%%%']).deleted).toBe(0);
    expect(store.deleteSessions(['____']).deleted).toBe(0);
    expect(store.sessionStats().count).toBe(2);
    expect(store.loadSession('aaaa')?.id).toBe('aaaa1111');
    expect(store.deleteSessions(['bbbb']).deleted).toBe(1);
  });

  it('searches for a backslash literally', () => {
    store.getDb(tempDb());
    store.saveSession({ id: 'cccc3333', mode: 'chat', model: 'm', title: 'open C:\\Users\\me', cwd: '/x' }, []);
    save('dddd4444');
    expect(store.searchSessions('C:\\Users').map((s) => s.id)).toEqual(['cccc3333']);
    expect(store.searchSessions('\\%')).toEqual([]);
  });
});

describe('a session whose saved messages are damaged', () => {
  /** Stored messages that stop in the middle of a string, and ones that parse but are not a list of messages. */
  const CUT = '[{"role":"user","content":"cut of';
  const WRONG_SHAPE = '{"role":"user"}';
  const save = (id: string, messages?: string) => {
    store.saveSession({ id, mode: 'chat', model: 'm', title: id, cwd: '/x' }, [{ role: 'user', content: 'hi' }]);
    if (messages !== undefined)
      store.getDb().prepare('UPDATE sessions SET messages = ? WHERE id = ?').run(messages, id);
  };
  const savedIds = () =>
    store
      .listSessions(undefined, 50)
      .map((r) => r.id)
      .sort();

  it('is found and deleted by its whole id, without its messages being read', () => {
    store.getDb(tempDb());
    save('aaaa1111', CUT);
    save('bbbb2222', WRONG_SHAPE);
    save('cccc3333');
    expect(() => store.loadSession('aaaa1111')).toThrow();
    expect(['aaaa1111', 'bbbb2222', 'cccc3333'].map(store.hasSession)).toEqual([true, true, true]);
    expect(store.deleteSessionsById(['aaaa1111', 'bbbb2222'])).toBe(2);
    expect(savedIds()).toEqual(['cccc3333']);
  });

  it('is renamed, since a rename touches only the title', () => {
    store.getDb(tempDb());
    save('aaaa1111', CUT);
    expect(store.renameSession('aaaa1111', 'Lost notes')).toBe(true);
    expect(store.listSessions(undefined, 5)).toMatchObject([{ id: 'aaaa1111', title: 'Lost notes' }]);
  });

  it('is deleted by quail sessions rm, by a prefix of its id', async () => {
    store.getDb(tempDb());
    save('aaaa1111', CUT);
    save('bbbb2222', WRONG_SHAPE);
    save('cccc3333');
    const { sessionsCommand } = await import('../src/cli/sessions');
    const said: string[] = [];
    const log = vi.spyOn(console, 'log').mockImplementation((...words) => void said.push(words.join(' ')));
    try {
      sessionsCommand({} as never, { rest: ['rm', 'aaaa', 'bbbb2222'] } as never);
    } finally {
      log.mockRestore();
    }
    expect(said).toEqual(['Deleted 2 sessions.']);
    expect(savedIds()).toEqual(['cccc3333']);
  });
});

describe('a session is found and deleted by its whole id', () => {
  const save = (id: string) =>
    store.saveSession({ id, mode: 'chat', model: 'm', title: id, cwd: '/x' }, [{ role: 'user', content: 'hi' }]);

  it('matches the id as it is written: no prefix, no wildcard, no other case', () => {
    store.getDb(tempDb());
    save('abcd1111');
    save('abcd1111-longer');
    const near = ['abcd', 'abcd111', 'abcd1111-', '%', 'abcd____', 'abcd1111%', 'ABCD1111', 'abcd1111 ', 'abcd1111\0'];
    expect(near.filter(store.hasSession)).toEqual([]);
    expect(store.deleteSessionsById(near)).toBe(0);
    expect(store.sessionStats().count).toBe(2);
    // The shorter id is its own session, not a prefix of the longer one.
    expect(store.hasSession('abcd1111')).toBe(true);
    expect(store.deleteSessionsById(['abcd1111', 'abcd1111', 'nobody'])).toBe(1);
    expect(store.listSessions(undefined, 5).map((r) => r.id)).toEqual(['abcd1111-longer']);
  });
});

describe('searching sessions matches the text of messages, not their JSON', () => {
  it('finds quoted text as the user typed it, and ignores JSON keys', () => {
    store.getDb(tempDb());
    store.saveSession({ id: 'ssss7777', mode: 'chat', model: 'm', title: 'quoted', cwd: '/x' }, [
      { role: 'user', content: 'read "config" file' },
    ]);
    store.saveSession({ id: 'tttt8888', mode: 'chat', model: 'm', title: 'greeting', cwd: '/x' }, [
      { role: 'user', content: 'hello world' },
    ]);
    const ids = (q: string) => store.searchSessions(q).map((s) => s.id);
    expect(ids('"config"')).toEqual(['ssss7777']);
    expect(ids('read "config"')).toEqual(['ssss7777']);
    expect(ids('role')).toEqual([]);
    expect(ids('content')).toEqual([]);
    expect(ids('hello')).toEqual(['tttt8888']);
  });

  it('still finds a session by its title', () => {
    store.getDb(tempDb());
    store.saveSession({ id: 'uuuu9999', mode: 'code', model: 'm', title: 'Fix parser', cwd: '/x' }, [
      { role: 'user', content: 'look at the lexer' },
    ]);
    expect(store.searchSessions('parser').map((s) => s.id)).toEqual(['uuuu9999']);
  });
});

describe('searching sessions when one has damaged saved messages', () => {
  /** Stored messages that do not parse, and ones that parse but are not a list of messages. */
  const DAMAGED = [
    '[{"role":"user","content":"hello cut of',
    '',
    '{"role":"user","content":"hello"}',
    '"hello"',
    '7',
    'null',
    '["hello", 5, null, [], {"role":"user"}, {"role":"user","content":["hello"]}, {"content":{"text":"hello"}}]',
  ];
  const seed = () => {
    store.getDb(tempDb());
    store.saveSession({ id: 'good1111', mode: 'chat', model: 'm', title: 'greeting', cwd: '/x' }, [
      { role: 'user', content: 'hello world' },
    ]);
    for (const [n, messages] of DAMAGED.entries()) {
      const id = `bad${n}-0000`;
      store.saveSession({ id, mode: 'chat', model: 'm', title: `Lost notes ${n}`, cwd: '/x' }, []);
      store.getDb().prepare('UPDATE sessions SET messages = ? WHERE id = ?').run(messages, id);
    }
    store.saveSession({ id: 'good2222', mode: 'chat', model: 'm', title: 'later', cwd: '/x' }, [
      { role: 'user', content: 'nothing' },
      { role: 'assistant', content: 'hello again' },
    ]);
  };
  const ids = (q: string) =>
    store
      .searchSessions(q, 50)
      .map((s) => s.id)
      .sort();

  it('finds the healthy sessions that match, whatever the damaged ones hold', () => {
    seed();
    expect(ids('hello')).toEqual(['good1111', 'good2222']);
    expect(ids('nobody wrote this')).toEqual([]);
  });

  it('finds a damaged session by its title', () => {
    seed();
    expect(ids('lost notes')).toEqual(DAMAGED.map((_, n) => `bad${n}-0000`));
    expect(ids('notes 3')).toEqual(['bad3-0000']);
  });
});

describe('pinned facts and summary are saved with the session', () => {
  const pinned = { task: 'add tabs', constraints: ['use tabs'], decisions: ['keep the API'], files: [], progress: '' };
  it('loads back the pinned facts and summary it was saved with', () => {
    store.getDb(tempDb());
    store.saveSession(
      { id: 'pppp1010', mode: 'code', model: 'm', title: 'pinned', cwd: '/x' },
      [{ role: 'user', content: 'hi' }],
      '',
      { pinned, summary: 'Task: add tabs' },
    );
    const row = store.loadSession('pppp1010');
    expect(row?.pinned).toEqual(pinned);
    expect(row?.summary).toBe('Task: add tabs');
  });

  it('loads a session saved without them (before this was kept) with no pinned facts', () => {
    store.getDb(tempDb());
    store.saveSession({ id: 'qqqq1111', mode: 'chat', model: 'm', title: 'old', cwd: '/x' }, []);
    const row = store.loadSession('qqqq1111');
    expect(row?.pinned).toBeUndefined();
    expect(row?.summary).toBeUndefined();
  });

  it('loads undefined pinned facts when the stored JSON is damaged', () => {
    store.getDb(tempDb());
    store.saveSession({ id: 'rrrr1212', mode: 'chat', model: 'm', title: 'bad', cwd: '/x' }, [], '', { pinned });
    store.getDb().prepare(`UPDATE sessions SET pinned = '{not json' WHERE id = ?`).run('rrrr1212');
    expect(store.loadSession('rrrr1212')?.pinned).toBeUndefined();
  });

  it('opens a database made before the pinned column existed, and loads its sessions', () => {
    const path = tempDb();
    const old = new DatabaseSync(path);
    old.exec(`CREATE TABLE sessions (id TEXT PRIMARY KEY, mode TEXT NOT NULL, model TEXT NOT NULL, title TEXT,
      cwd TEXT NOT NULL, created INTEGER NOT NULL, updated INTEGER NOT NULL, messages TEXT NOT NULL DEFAULT '[]',
      egress TEXT)`);
    old.exec(`INSERT INTO sessions VALUES ('oldd0001', 'chat', 'm', 't', '/x', 1, 1, '[]', NULL)`);
    old.close();
    store.closeDb();
    store.getDb(path);
    const row = store.loadSession('oldd0001');
    expect(row?.title).toBe('t');
    expect(row?.pinned).toBeUndefined();
  });
});
