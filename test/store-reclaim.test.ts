import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdtempSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { StoredMessage } from '../src/agent/request';
import * as store from '../src/store/db';

/**
 * Twenty pictures of 5 MB made the database 134 MB larger, and it never got smaller when they were deleted: SQLite
 * keeps the pages for later. quail web's disk holds 5 GB (#497).
 */
const MB = 1_000_000;
let path = '';

beforeEach(() => {
  store.closeDb();
  path = join(mkdtempSync(join(tmpdir(), 'quail-reclaim-')), 'quail.db');
});
afterEach(() => {
  vi.useRealTimers();
  store.closeDb();
});

/** What the database takes on disk, its write-ahead log included. */
const onDisk = () => ['', '-wal'].reduce((sum, s) => sum + (existsSync(path + s) ? statSync(path + s).size : 0), 0);

const autoVacuum = () => store.getDb().prepare('PRAGMA auto_vacuum').get();

const picture = () => randomBytes(1.5 * MB).toString('base64');

function save(id: string, pictures: string[]) {
  const messages: StoredMessage[] = [
    {
      role: 'user',
      kind: 'owner',
      content: `What are these, ${id}?`,
      ...(pictures.length ? { images: pictures } : {}),
    },
    { role: 'assistant', content: 'Noise.' },
  ];
  store.saveSession({ id, mode: 'chat', model: 'small', title: id, cwd: '/tmp' }, messages);
}

async function shrinksBelow(bytes: number) {
  const deadline = Date.now() + 20_000;
  while (onDisk() > bytes) {
    if (Date.now() > deadline) throw new Error(`still ${(onDisk() / MB).toFixed(1)} MB on disk`);
    await new Promise((r) => setTimeout(r, 20));
  }
}

describe('the space deleted pictures took', { timeout: 40_000 }, () => {
  it('comes back after their conversation is deleted, and the others are as they were', async () => {
    store.getDb(path);
    const kept = picture();
    save('kept', [kept]);
    save('gone', Array.from({ length: 12 }, picture));
    expect(onDisk()).toBeGreaterThan(20 * MB);
    expect(store.deleteSessionsById(['gone'])).toBe(1);
    await shrinksBelow(12 * MB);
    expect(store.sessionImages('kept', store.loadSession('kept')?.messages ?? [])[0].images).toEqual([kept]);
  });

  it('comes back when the messages that had them are cut from a conversation', async () => {
    store.getDb(path);
    save('one', Array.from({ length: 12 }, picture));
    save('one', []);
    await shrinksBelow(12 * MB);
  });

  it('comes back at the next start when quail stopped first', async () => {
    store.getDb(path);
    save('gone', Array.from({ length: 12 }, picture));
    store.deleteSessionsById(['gone']);
    store.closeDb();
    expect(onDisk()).toBeGreaterThan(20 * MB);
    store.getDb(path);
    await shrinksBelow(12 * MB);
  });

  it('comes back when two quails made the database at the same moment', async () => {
    const other = spawn(
      process.execPath,
      [
        '-e',
        `const { DatabaseSync } = require('node:sqlite');
         const db = new DatabaseSync(${JSON.stringify(path)});
         db.exec('PRAGMA auto_vacuum = INCREMENTAL; BEGIN IMMEDIATE; CREATE TABLE other (x);');
         process.stdout.write('locked\\n');
         setTimeout(() => { db.exec('COMMIT'); db.close(); }, 400);`,
      ],
      { stdio: ['ignore', 'pipe', 'inherit'] },
    );
    await new Promise<void>((resolve) => other.stdout.once('data', () => resolve()));
    store.getDb(path);
    expect(autoVacuum()).toEqual({ auto_vacuum: 2 });
    await new Promise((resolve) => other.once('exit', resolve));
  });

  it('waits for the next save while another quail is writing, and holds nothing up', async () => {
    store.getDb(path);
    save('gone', Array.from({ length: 12 }, picture));
    store.deleteSessionsById(['gone']);
    const other = new DatabaseSync(path);
    other.exec('BEGIN IMMEDIATE');
    const started = Date.now();
    await new Promise((r) => setTimeout(r, 400)); // past the moment it is tried
    expect(Date.now() - started).toBeLessThan(2000);
    other.exec('ROLLBACK');
    other.close();
    expect(store.getDb().prepare('PRAGMA busy_timeout').get()).toEqual({ timeout: 5000 });
    save('next', []);
    await shrinksBelow(12 * MB);
  });

  // Rewriting 1 GB took 19 seconds, in which no other quail could open the database or save to it.
  it('stays in a database from before, which is not rewritten, for its later pictures to use', () => {
    const old = new DatabaseSync(path);
    old.exec(`
      CREATE TABLE sessions (id TEXT PRIMARY KEY, mode TEXT NOT NULL, model TEXT NOT NULL, title TEXT,
        cwd TEXT NOT NULL, created INTEGER NOT NULL, updated INTEGER NOT NULL, messages TEXT NOT NULL DEFAULT '[]');
      INSERT INTO sessions VALUES ('old', 'chat', 'small', 'From before', '/tmp', 1, 2, '[]');
    `);
    old.close();
    vi.useFakeTimers();
    store.getDb(path);
    expect(autoVacuum()).toEqual({ auto_vacuum: 0 });
    expect(store.loadSession('old')?.title).toBe('From before');
    save('gone', Array.from({ length: 12 }, picture));
    store.deleteSessionsById(['gone']);
    // Nothing goes on trying to give back what this database can't.
    vi.advanceTimersByTime(1000);
    expect(vi.getTimerCount()).toBe(0);
    const pages = () => store.getDb().prepare('PRAGMA page_count').get();
    const before = pages();
    save('next', Array.from({ length: 6 }, picture));
    expect(pages()).toEqual(before);
  });
});
