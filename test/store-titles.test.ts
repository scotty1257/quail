import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import * as store from '../src/store/db';

/* The search of ⌘P and ctrl+p: saved conversations by their title alone, however many there are. */

beforeEach(() => void store.getDb(join(mkdtempSync(join(tmpdir(), 'quail-titles-')), 'quail.db')));
afterEach(() => store.closeDb());

/** Saves a conversation last active at `updated`, whose one message says `said`. */
function save(id: string, title: string | null, updated: number, said = 'hello') {
  store.saveSession({ id, mode: 'chat', model: 'm', title, cwd: '/w' }, [{ role: 'user', content: said }]);
  store.getDb().prepare('UPDATE sessions SET updated = ? WHERE id = ?').run(updated, id);
}
const found = (words: string, limit = 6) => store.searchTitles(words, limit).map((s) => s.id);

describe('searchTitles', () => {
  it('finds the words of a title in any order, case and form of an accent, and never those of a message', () => {
    save('cafe', 'Le Café de Zoë', 1);
    save('said', 'Lunch', 2, 'le café de zoë');
    for (const words of ['café', 'CAFÉ', 'cafe\u0301', 'zoë café', 'ZOË le'])
      expect(found(words), words).toEqual(['cafe']);
    expect(found('café lunch')).toEqual([]);
  });

  it('puts the best fit first, then the newest, a pinned one in its own place', () => {
    save('inside', 'My parser', 9);
    save('old', 'Parser one', 1);
    save('new', 'Parser two', 2);
    store.pinSession('old', true);
    expect(found('parser')).toEqual(['new', 'old', 'inside']);
    expect(found('parser', 2)).toEqual(['new', 'old']);
    // One mode's, before the rest are cut.
    store.saveSession({ id: 'code', mode: 'code', model: 'm', title: 'A parser', cwd: '/w' }, []);
    expect(store.searchTitles('parser', 1, 'code').map((s) => s.id)).toEqual(['code']);
  });

  it('finds one older than thousands of others', () => {
    save('oldest', 'Trip to Lisbon', 1);
    const add = store
      .getDb()
      .prepare(
        "INSERT INTO sessions (id, mode, model, title, cwd, created, updated) VALUES (?, 'chat', 'm', ?, '/w', 1, ?)",
      );
    store.getDb().exec('BEGIN');
    for (let i = 0; i < 3000; i++) add.run(`s${i}`, `Notes ${i}`, i + 2);
    store.getDb().exec('COMMIT');
    expect(found('lisbon')).toEqual(['oldest']);
  });

  it('leaves out one without a title, and takes % and _ for what they are', () => {
    save('none', null, 1);
    save('half', '50% off', 2);
    for (const words of ['null', 'untitled', '_', '%%']) expect(found(words), words).toEqual([]);
    expect(found('%')).toEqual(['half']);
  });

  it('finds one whose messages cannot be read, as they are not read', () => {
    save('cut', 'Damaged notes', 1);
    store.getDb().prepare("UPDATE sessions SET messages = '[{' WHERE id = 'cut'").run();
    expect(store.searchTitles('damaged', 6)).toEqual([
      {
        id: 'cut',
        mode: 'chat',
        model: 'm',
        title: 'Damaged notes',
        cwd: '/w',
        created: expect.any(Number),
        updated: 1,
      },
    ]);
  });
});
