import { join } from 'node:path';
import type { SQLInputValue } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { EffectState } from '../src/autonomy/effect';
import { closeDb, getDb } from '../src/store/db';
import { tempDir } from './helpers';

/**
 * What the database itself refuses (01-core.md, 5.2), whatever a later change writes in `effects`. Only a DELETE is not
 * refused: nothing may delete a row there, or its act could be begun again.
 */

/** Every state, and those it may go to. An act that began (`sending`) can only end: nothing leads back to `held`. */
const MOVES: Record<EffectState, readonly EffectState[]> = {
  waiting: ['held', 'declined', 'edited', 'expired'],
  held: ['sending', 'waiting', 'stopped', 'expired'],
  sending: ['done', 'failed', 'unknown'],
  unknown: ['done', 'failed'],
  done: ['undone'],
  failed: [],
  declined: [],
  edited: [],
  stopped: [],
  expired: [],
  undone: [],
};
const STATES = Object.keys(MOVES) as EffectState[];

/** What was proposed. No yes is a yes to a row in which one of these changed. */
const FROZEN = [
  'id',
  'key',
  'cause',
  'kind',
  'scope',
  'recipients',
  'tool',
  'args',
  'digest',
  'shown',
  'control',
  'content',
  'model',
  'origin',
  'mission',
  'job',
  'run',
  'session',
  'after',
  'made',
  'not_before',
];
/** SQLite's other names for `id`, which a trigger on `UPDATE OF id` doesn't see. */
const ID_TOO = ['rowid', 'oid', '_rowid_'];
/** What became of it. */
const MOVING = [
  'state',
  'why',
  'expires',
  'due',
  'decided',
  'decided_by',
  'decided_on',
  'grant_id',
  'changed',
  'receipt',
  'wrong',
];

let count = 0;

/** Writes a row of `effects` as it is given, past every function that would check it. Gives its id. */
function addRow(columns: Record<string, SQLInputValue> = {}): number {
  count++;
  const row: Record<string, SQLInputValue> = {
    key: `key ${count}`,
    cause: 'job:1',
    kind: 'mail.send',
    scope: 'to:ana@example.com',
    recipients: '["ana@example.com"]',
    tool: 'mail',
    args: '{}',
    digest: `digest ${count}`,
    shown: '{}',
    control: '{}',
    content: '{}',
    model: 'ornith',
    origin: 'initiative',
    made: 1,
    expires: 9,
    state: 'waiting',
    changed: 1,
    ...columns,
  };
  const names = Object.keys(row);
  const sql = `INSERT INTO effects (${names}) VALUES (${names.map((name) => `:${name}`)})`;
  return Number(getDb().prepare(sql).run(row).lastInsertRowid);
}

/** What a statement that writes a row of `effects` again takes from the first one. */
const COPIED = [...FROZEN.filter((c) => c !== 'id' && c !== 'key'), 'expires', 'decided_by', 'changed'];

const stateOf = (id: number) => getDb().prepare('SELECT state FROM effects WHERE id = ?').get(id)?.state;

beforeEach(() => {
  getDb(join(tempDir('moves'), 'quail.db'));
});
afterEach(closeDb);

describe('what an effect can become', () => {
  it.each(STATES)('from %s', (from) => {
    const reached = STATES.filter((to) => {
      const id = addRow({ state: from, decided_by: 'owner' });
      const move = () => getDb().prepare('UPDATE effects SET state = ? WHERE id = ?').run(to, id);
      if (to !== from && !MOVES[from].includes(to)) expect(move, `${from} to ${to}`).toThrow('cannot make this move');
      else move();
      return stateOf(id) === to && to !== from;
    });
    expect(reached.sort()).toEqual([...MOVES[from]].sort());
  });

  it('is not changed by writing it again, under the same key or the same id', () => {
    const id = addRow({ key: 'the same', state: 'done', decided_by: 'owner' });
    const ONCE = 'an effect is written once';
    expect(() => addRow({ key: 'the same' })).toThrow(ONCE);
    expect(() => addRow({ id })).toThrow(ONCE);
    // OR REPLACE deletes the row that is in the way, and no trigger on an update sees that.
    for (const [how, end] of [
      ['INSERT OR REPLACE', ''],
      ['REPLACE', ''],
      ['INSERT', "ON CONFLICT (key) DO UPDATE SET state = 'held'"],
    ])
      for (const [theKey, theId] of [
        ['key', 'id'],
        ['key', 'id + 1'],
        ["'another'", 'id'],
      ]) {
        const again = `${how} INTO effects (id, key, state, ${COPIED})
          SELECT ${theId}, ${theKey}, 'held', ${COPIED} FROM effects WHERE id = ${id} ${end}`;
        expect(() => getDb().exec(again), again).toThrow(ONCE);
      }
    expect(getDb().prepare('SELECT id, key, state FROM effects').all()).toEqual([
      { id, key: 'the same', state: 'done' },
    ]);
  });

  it('is not a card in the place of one just like it, which stays', () => {
    const card = addRow({ digest: 'the same' });
    const held = addRow({ digest: 'the same', state: 'held', decided_by: 'rule' });
    const add = `INTO effects (key, state, ${COPIED})
      SELECT 'another', 'waiting', ${COPIED} FROM effects WHERE id = ${card}`;
    const back = `effects SET state = 'waiting' WHERE id = ${held}`;
    for (const how of ['INSERT', 'INSERT OR REPLACE'])
      expect(() => getDb().exec(`${how} ${add}`), how).toThrow('an effect is written once');
    for (const how of ['UPDATE', 'UPDATE OR REPLACE'])
      expect(() => getDb().exec(`${how} ${back}`), how).toThrow('a card just like it waits already');
    expect([stateOf(card), stateOf(held)]).toEqual(['waiting', 'held']);
    getDb().exec(`UPDATE effects SET state = 'declined' WHERE id = ${card}`);
    getDb().exec(`UPDATE ${back}`);
    expect(stateOf(held)).toBe('waiting');
  });

  it('can be a card just like a row that is none, and that one goes on beside it', () => {
    const held = addRow({ digest: 'the same', state: 'held', decided_by: 'rule' });
    const card = addRow({ digest: 'the same' });
    getDb().exec(`UPDATE effects SET state = 'sending' WHERE id = ${held}`);
    expect([stateOf(held), stateOf(card)]).toEqual(['sending', 'waiting']);
  });
});

describe('what was proposed', () => {
  it.each([...FROZEN, ...ID_TOO])('keeps its %s', (column) => {
    const done = addRow({ id: 77, key: '77', state: 'done', decided_by: 'owner' });
    const id = addRow();
    for (const how of ['UPDATE', 'UPDATE OR REPLACE']) {
      const change = getDb().prepare(`${how} effects SET ${column} = 77 WHERE id = ?`);
      expect(() => change.run(id), how).toThrow('an effect is frozen once it is written');
    }
    expect([stateOf(done), stateOf(id)]).toEqual(['done', 'waiting']);
  });

  it('can still get an answer and an end', () => {
    const id = addRow();
    for (const column of MOVING.filter((c) => c !== 'state' && c !== 'decided_by'))
      getDb().prepare(`UPDATE effects SET ${column} = 5 WHERE id = ?`).run(id);
    getDb().prepare("UPDATE effects SET decided_by = 'owner', state = 'held' WHERE id = ?").run(id);
    expect(stateOf(id)).toBe('held');
  });

  it('has no column that is neither: a new one is put in the trigger, or in the list of what may change', () => {
    const columns = getDb().prepare('PRAGMA table_info(effects)').all();
    expect(columns.map((c) => c.name).sort()).toEqual([...FROZEN, ...MOVING].sort());
  });
});

describe('a row nobody decided on', () => {
  it.each(['held', 'sending', 'done', 'failed', 'unknown', 'stopped', 'undone'])('is never %s', (state) => {
    expect(() => addRow({ state })).toThrow(/CHECK/);
    addRow({ state, decided_by: 'rule' });
  });

  it('does not become held either', () => {
    const id = addRow();
    expect(() => getDb().prepare("UPDATE effects SET state = 'held' WHERE id = ?").run(id)).toThrow(/CHECK/);
  });

  it('names the standing yes when it was one', () => {
    expect(() => addRow({ state: 'held', decided_by: 'grant' })).toThrow(/CHECK/);
    addRow({ state: 'held', decided_by: 'grant', grant_id: 1 });
  });

  it('was decided by the owner, a standing yes or a rule, and by nothing else', () => {
    expect(() => addRow({ state: 'held', decided_by: 'model' })).toThrow(/CHECK/);
    expect(() => addRow({ origin: 'web' })).toThrow(/CHECK/);
    expect(() => addRow({ state: 'sent' })).toThrow(/CHECK/);
  });
});
