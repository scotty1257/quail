import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import * as store from '../src/store/db';
import * as mem from '../src/store/memory';

const tempDb = () => join(mkdtempSync(join(tmpdir(), 'quail-memstore-')), 'quail.db');

beforeEach(() => {
  store.closeDb();
  store.getDb(tempDb());
});
afterEach(() => store.closeDb());

const activeTexts = () =>
  mem
    .activeRecords()
    .map((r) => r.text)
    .sort();

describe('the journaled memory store', () => {
  it('adds a record and journals it', () => {
    const r = mem.addRecord({ text: 'Has a beagle named Pepper.', kind: 'relationship', source: 'user' });
    expect(r.uid).toMatch(/\S{8,}/);
    expect(r.kind).toBe('relationship');
    expect(r.status).toBe('active');
    const events = mem.recordHistory(r.uid);
    expect(events).toHaveLength(1);
    expect(events[0].op).toBe('add');
    expect(events[0].record.text).toBe('Has a beagle named Pepper.');
    expect(events[0].origin).toBe(mem.deviceName());
    expect(events[0].synced).toBe(false);
  });

  it('forget is a soft delete', () => {
    const r = mem.addRecord({ text: 'Drinks oat milk.', source: 'user' });
    expect(mem.forgetRecord(r.uid)).toBe(true);
    expect(activeTexts()).toEqual([]);
    expect(store.searchMemories('oat milk')).toEqual([]);
    expect(store.allMemories()).toEqual([]);
    expect(mem.recordHistory(r.uid).map((e) => e.op)).toEqual(['add', 'delete']);
    expect(mem.restoreRecord(r.uid)).toBe(true);
    expect(activeTexts()).toEqual(['Drinks oat milk.']);
    expect(store.searchMemories('oat milk').map((m) => m.text)).toEqual(['Drinks oat milk.']);
  });

  it('supersede links old to new', () => {
    const old = mem.addRecord({ text: 'Lives in Porto.', source: 'user' });
    const next = mem.supersedeRecord(old.uid, { text: 'Lives in Lisbon.', source: 'auto' });
    const oldNow = mem.recordHistory(old.uid).at(-1)?.record;
    expect(oldNow?.status).toBe('superseded');
    expect(oldNow?.supersededBy).toBe(next.uid);
    expect(activeTexts()).toEqual(['Lives in Lisbon.']);
  });

  it('edit changes the text and the search index', () => {
    const r = mem.addRecord({ text: 'Likes tea.', source: 'user' });
    expect(mem.editRecord(r.uid, 'Likes green tea.')?.text).toBe('Likes green tea.');
    expect(store.searchMemories('green').map((m) => m.text)).toEqual(['Likes green tea.']);
    expect(mem.editRecord('no-such-uid', 'x')).toBeUndefined();
  });

  it('undo reverses the newest event of this device', () => {
    const device = mem.deviceName();
    mem.addRecord({ text: 'Runs on Sundays.', source: 'auto' });
    expect(mem.undoLastEvent(device)?.op).toBe('add');
    expect(activeTexts()).toEqual([]);

    const old = mem.addRecord({ text: 'Lives in Porto.', source: 'user' });
    mem.supersedeRecord(old.uid, { text: 'Lives in Lisbon.', source: 'auto' });
    expect(mem.undoLastEvent(device)?.op).toBe('supersede');
    expect(activeTexts()).toEqual(['Lives in Porto.']);
    // The undo itself is journaled, so the next undo reaches the event before it rather than undoing the undo.
    expect(mem.undoLastEvent(device)?.op).toBe('add');
    expect(activeTexts()).toEqual([]);
    expect(mem.undoLastEvent('another-device')).toBeUndefined();
  });

  it('undo of an edit puts the earlier text back', () => {
    const r = mem.addRecord({ text: 'Likes tea.', source: 'user' });
    mem.editRecord(r.uid, 'Likes coffee.');
    mem.undoLastEvent(mem.deviceName());
    expect(activeTexts()).toEqual(['Likes tea.']);
  });

  it('applyEvent is idempotent', () => {
    const r = mem.addRecord({ text: 'Is vegetarian.', source: 'user' });
    const [event] = mem.eventsAfter(0);
    store.closeDb();
    store.getDb(tempDb());
    expect(mem.applyEvent(event)).toBe('applied');
    expect(mem.applyEvent(event)).toBe('duplicate');
    const rows = mem.activeRecords();
    expect(rows).toHaveLength(1);
    expect(rows[0].uid).toBe(r.uid);
    expect(mem.recordHistory(r.uid)).toHaveLength(1);
  });

  it('tracks what is synced and what is used', () => {
    const a = mem.addRecord({ text: 'Fact one.', source: 'user' });
    mem.addRecord({ text: 'Fact two.', source: 'user' });
    expect(mem.unsyncedEvents()).toHaveLength(2);
    mem.markSynced([mem.unsyncedEvents()[0].uid]);
    expect(mem.unsyncedEvents().map((e) => e.record.text)).toEqual(['Fact two.']);
    mem.markUsed([a.uid]);
    const used = mem.activeRecords().find((r) => r.uid === a.uid);
    expect(used?.uses).toBe(1);
    expect(used?.lastUsed).toBeGreaterThan(0);
  });

  it('keeps the old wrappers working', () => {
    const id = store.addMemory('Has two cats.');
    expect(store.allMemories().map((m) => m.id)).toEqual([id]);
    const next = store.replaceMemory(id, 'Has three cats.');
    expect(store.allMemories().map((m) => m.text)).toEqual(['Has three cats.']);
    expect(store.deleteMemory(next)).toBe(true);
    expect(store.allMemories()).toEqual([]);
    expect(store.deleteMemory(next)).toBe(false);
  });
});

describe('a database from before the journal', () => {
  it('existing rows are adopted', () => {
    store.closeDb();
    const path = tempDb();
    const old = new DatabaseSync(path);
    old.exec('CREATE TABLE memories (id INTEGER PRIMARY KEY, text TEXT NOT NULL, created INTEGER NOT NULL)');
    old.exec(`INSERT INTO memories (text, created) VALUES ('Likes tea.', 1), ('Lives in Porto.', 2)`);
    old.close();
    store.getDb(path);
    const rows = mem.activeRecords();
    expect(rows.map((r) => r.text).sort()).toEqual(['Likes tea.', 'Lives in Porto.']);
    for (const r of rows) {
      expect(r.uid).toBeTruthy();
      expect(r.kind).toBe('fact');
      expect(r.source).toBe('user');
      expect(mem.recordHistory(r.uid).map((e) => e.op)).toEqual(['add']);
    }
    // Opening again adopts nothing twice.
    store.closeDb();
    store.getDb(path);
    expect(mem.eventsAfter(0)).toHaveLength(2);
  });
});
