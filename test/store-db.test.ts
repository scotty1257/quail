import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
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
