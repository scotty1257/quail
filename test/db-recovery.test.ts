import { existsSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import * as store from '../src/store/db';
import { tempDir } from './helpers';

afterEach(() => store.closeDb());

describe('a corrupt quail.db', () => {
  it('is set aside with a timestamp, a fresh one takes its place, and a notice says what was lost and where', () => {
    const dir = tempDir('db-corrupt');
    const path = join(dir, 'quail.db');
    writeFileSync(path, 'this is not a sqlite database, just garbage bytes '.repeat(200));
    const db = store.getDb(path);
    expect(db.prepare('SELECT count(*) AS n FROM sessions').get()).toEqual({ n: 0 });
    const backups = readdirSync(dir).filter((f) => f.startsWith('quail.db.corrupt-'));
    expect(backups).toHaveLength(1);
    const notice = store.takeDbRecovery();
    expect(notice).toContain(join(dir, backups[0]));
    expect(notice).toMatch(/sessions, memories, notes and todos/);
    expect(store.takeDbRecovery()).toBeUndefined();
  });

  it('a healthy database opens as before, with no notice', () => {
    const path = join(tempDir('db-ok'), 'quail.db');
    store.getDb(path);
    store.closeDb();
    store.getDb(path);
    expect(store.takeDbRecovery()).toBeUndefined();
    expect(existsSync(path)).toBe(true);
  });
});

describe('replacing a memory', () => {
  it('keeps the old fact when writing the new one fails', () => {
    const db = store.getDb(join(tempDir('db-mem'), 'quail.db'));
    const old = store.addMemory('Lives in Porto.');
    db.exec("CREATE TEMP TRIGGER fail BEFORE INSERT ON memories BEGIN SELECT RAISE(ABORT, 'disk full'); END");
    expect(() => store.replaceMemory(old, 'Moved to Lisbon.')).toThrow(/disk full/);
    db.exec('DROP TRIGGER fail');
    expect(store.allMemories().map((m) => m.text)).toEqual(['Lives in Porto.']);
    const id = store.replaceMemory(old, 'Moved to Lisbon.', [0.5, 0.25]);
    expect(store.allMemories().map((m) => [m.id, m.text])).toEqual([[id, 'Moved to Lisbon.']]);
  });
});

describe('telling the user about a replaced database', () => {
  it('quail doctor names a set-aside database file in the data directory', async () => {
    const { dataDirCheck } = await import('../src/doctor/setup');
    const { dataDir } = await import('../src/paths');
    const { mkdirSync } = await import('node:fs');
    mkdirSync(dataDir(), { recursive: true });
    writeFileSync(join(dataDir(), 'quail.db.corrupt-2026-12-11T10-00-00-000Z'), 'x');
    const check = dataDirCheck();
    expect(check.status).toBe('warn');
    expect(check.detail).toContain('quail.db.corrupt-2026-12-11T10-00-00-000Z');
  });
});
