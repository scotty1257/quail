import { type ChildProcessWithoutNullStreams, spawn } from 'node:child_process';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { build } from 'esbuild';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { decide } from '../src/autonomy/decide';
import { digestOf, type Json } from '../src/autonomy/digest';
import type { EffectDraft } from '../src/autonomy/effect';
import { type Label, OWNER_SAID, UNLABELLED } from '../src/autonomy/label';
import { NUMBERS } from '../src/autonomy/numbers';
import type { GrantDraft } from '../src/autonomy/offer';
import { enough, RECORD } from '../src/autonomy/record';
import { noteRecording, onState, readState, recordingNow } from '../src/autonomy/state';
import type { NewItem, RunnerName } from '../src/keeper/types';
import { configPath, dbPath } from '../src/paths';
import * as store from '../src/store/assistant';
import { EMPTIED, NO_ARGS } from '../src/store/assistant-schema';
import { addTodo, closeDb, getDb, inTransaction, listTodos } from '../src/store/db';
import { realTempDir } from './helpers';

/*
 * The assistant's tables and what is asked of them, on a real file, and where two quails could both get something, with
 * two processes. Who may do what is the database's to say here: a pause, an ended standing yes and a second yes have to
 * hold whatever another process is in the middle of.
 */

const NOW = Date.UTC(2026, 11, 27, 12);
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const ANA = 'ana@example.com';
const BOB = 'bob@example.com';
const FROM_ANA: Label = { writers: [`mail:${ANA}`], holds: { mail: [ANA] } };

type Row = Record<string, SQLInputValue>;

beforeEach(() => {
  vi.stubEnv('QUAIL_DB', join(realTempDir('assistant'), 'quail.db'));
  vi.stubEnv('QUAIL_CONFIG_DIR', realTempDir('assistant-config'));
});
afterEach(() => {
  closeDb();
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

const exec = (sql: string) => getDb().exec(sql);
const changes = (sql: string, o: Row): number => Number(getDb().prepare(sql).run(o).changes);
const get = (sql: string, o: Row = {}) => getDb().prepare(sql).get(o);
const all = (sql: string, o: Row = {}) => getDb().prepare(sql).all(o);

/** Writes a row as it is given, past every function that would check it. Gives its id. */
function insert(table: string, row: Row): number {
  const names = Object.keys(row);
  const sql = `INSERT INTO ${table} (${names}) VALUES (${names.map((name) => `:${name}`)})`;
  return Number(getDb().prepare(sql).run(row).lastInsertRowid);
}

let count = 0;
const SHOWN = JSON.stringify({ title: 'Send a mail to Ana', rows: [{ label: 'To', value: ANA }], body: 'Yes.' });

/** A row of `effects`: a card that waits, unless `o` says otherwise. */
function addEffect(o: Row = {}): number {
  count++;
  return insert('effects', {
    key: `key ${count}`,
    cause: `job:${count}`,
    kind: 'mail.send',
    scope: `to:${ANA}`,
    recipients: JSON.stringify([ANA]),
    tool: 'mail',
    args: '{"to":"ana@example.com"}',
    digest: `digest ${count}`,
    shown: SHOWN,
    control: JSON.stringify(FROM_ANA),
    content: JSON.stringify(FROM_ANA),
    model: 'ornith',
    origin: 'mission',
    made: NOW,
    expires: NOW + DAY,
    state: 'waiting',
    changed: NOW,
    ...o,
  });
}
const effect = (id: number) => get('SELECT * FROM effects WHERE id = :id', { id });
const digest = (id: number) => String(effect(id)?.digest);

const GRANT: GrantDraft = {
  kind: 'mail.send',
  scope: `to:${ANA}`,
  from: [`mail:${ANA}`],
  mayTell: ['calendar'],
  mission: null,
  perDay: 3,
  expires: NOW + 90 * DAY,
};
const grant = (o: Partial<GrantDraft> = {}) =>
  store.addGrant({ ...GRANT, ...o }, { said: 'Answer Ana by itself.', on: 'desktop', now: NOW });

/** A held row that a standing yes let through, due now. */
const heldBy = (grantId: number, o: Row = {}) =>
  addEffect({ state: 'held', due: NOW, decided: NOW, decided_by: 'grant', grant_id: grantId, ...o });

const claim = (id: number, now = NOW) => changes(store.CLAIM, { id, now });

/** Does `act` once, between the statement of this quail's own connection with `part` in it and the next one. */
function justAfter(part: string, act: () => void): void {
  const handle = getDb();
  let next: 'wait' | 'act' | 'done' = 'wait';
  const look = (sql: string) => {
    if (next === 'act') {
      next = 'done';
      act();
    } else if (next === 'wait' && sql.includes(part)) next = 'act';
  };
  const { prepare, exec: run } = handle;
  vi.spyOn(handle, 'prepare').mockImplementation((sql) => {
    look(sql);
    return prepare.call(handle, sql);
  });
  vi.spyOn(handle, 'exec').mockImplementation((sql) => {
    look(sql);
    run.call(handle, sql);
  });
}

/** Makes every row that is added to `table` fail, as a full disk would. */
const refuse = (table: string, which = '1') =>
  exec(`CREATE TRIGGER refused BEFORE INSERT ON ${table} WHEN ${which} BEGIN SELECT RAISE(ABORT, 'no room'); END`);

/** Every statement the module has to offer, by name. */
const STATEMENTS = Object.entries(store).filter(
  (entry): entry is [string, string] =>
    typeof entry[1] === 'string' && /^(INSERT|UPDATE|SELECT|DELETE|WITH) /.test(entry[1]),
);

describe('the tables', () => {
  it('are made once, and opening the database again changes nothing', () => {
    store.startRunning(NOW);
    const id = addEffect();
    const made = all('SELECT name, sql FROM sqlite_schema ORDER BY name');
    closeDb();
    expect(all('SELECT name, sql FROM sqlite_schema ORDER BY name')).toEqual(made);
    expect(effect(id)?.state).toBe('waiting');
    expect(store.savedState().running).toBe(true);
  });

  it('are added to a database from before, whose rows stay, and an older quail still writes in it', () => {
    mkdirSync(dirname(dbPath()), { recursive: true });
    const old = new DatabaseSync(dbPath());
    old.exec(`
      CREATE TABLE sessions (id TEXT PRIMARY KEY, mode TEXT NOT NULL, model TEXT NOT NULL, title TEXT,
        cwd TEXT NOT NULL, created INTEGER NOT NULL, updated INTEGER NOT NULL, messages TEXT NOT NULL DEFAULT '[]');
      CREATE TABLE todos (id INTEGER PRIMARY KEY, text TEXT NOT NULL, due TEXT, done INTEGER NOT NULL DEFAULT 0,
        created INTEGER NOT NULL);
      INSERT INTO sessions VALUES ('s', 'chat', 'ornith', 'A talk', '/', 1, 1, '[{"role":"user","content":"hi"}]');
      INSERT INTO todos VALUES (7, 'call Ana', NULL, 0, 1);`);
    const addOne = old.prepare("INSERT INTO todos (id, text, due, created) VALUES (?, 'from the older one', NULL, 2)");
    addOne.run(8);
    expect(get("SELECT label, purpose, title FROM sessions WHERE id = 's'")).toEqual({
      label: null,
      purpose: null,
      title: 'A talk',
    });
    expect(all('SELECT id, label, effect FROM todos')).toEqual([7, 8].map((id) => ({ id, label: null, effect: null })));
    addOne.run(9);
    old.close();
    expect(listTodos().map((t) => t.id)).toEqual([7, 8, 9]);
  });

  it('let the text of a card that came to nothing go in a database from before too', () => {
    const id = addEffect();
    exec(`DROP TRIGGER effects_frozen; CREATE TRIGGER effects_frozen BEFORE UPDATE OF args, shown ON effects
      BEGIN SELECT RAISE(ABORT, 'an effect is frozen once it is written'); END`);
    closeDb();
    const empty = (more = '') =>
      exec(`UPDATE effects SET args = '${NO_ARGS}', shown = '${EMPTIED}'${more} WHERE id = ${id}`);
    expect(() => empty()).toThrow('frozen');
    exec(`UPDATE effects SET state = 'expired' WHERE id = ${id}`);
    for (const other of ["scope = 'to:eva@example.com'", "digest = 'x'"])
      expect(() => empty(`, ${other}`), other).toThrow('frozen');
    expect(() => exec(`UPDATE effects SET shown = '{}' WHERE id = ${id}`)).toThrow('frozen');
    empty();
    expect(effect(id)).toMatchObject({ args: NO_ARGS, shown: EMPTIED });
  });

  it('leave nothing readable in the file of what was deleted', () => {
    expect(get('PRAGMA secure_delete')).toEqual({ secure_delete: 1 });
    expect(get('PRAGMA synchronous')).toEqual({ synchronous: 2 });
    const secret = 'the words Ana wrote that nobody may find again';
    for (let i = 0; i < 40; i++) store.addToInbox(item({ external: `<${i}>`, body: `${secret} ${i}` }), NOW);
    closeDb();
    expect(readFileSync(dbPath(), 'latin1')).toContain(secret);
    exec('UPDATE inbox SET body = NULL');
    closeDb();
    expect(readFileSync(dbPath(), 'latin1')).not.toContain(secret);
  });
});

describe('a yes', () => {
  const yes = (id: number, o: Row = {}) =>
    changes(store.YES, { id, digest: digest(id), on: 'desktop', now: NOW, ...o });

  it('counts for what was shown, in time, once', () => {
    const id = addEffect({ why: 'It asks.', due: NOW + 9 });
    expect(yes(id, { digest: 'another' })).toBe(0);
    expect(yes(id, { now: NOW + DAY })).toBe(0);
    expect(effect(id)?.state).toBe('waiting');
    expect(yes(id)).toBe(1);
    expect(effect(id)).toMatchObject({ state: 'held', due: NOW, decided: NOW, decided_by: 'owner', why: null });
    expect(yes(id)).toBe(0);
  });

  it('keeps the news that was on the card, so that it isn’t asked about again', () => {
    const id = addEffect({ why: 'It asks.' });
    expect(yes(id, { news: 'Ana has written again.' })).toBe(1);
    expect(effect(id)).toMatchObject({ state: 'held', why: 'Ana has written again.' });
  });

  it.each(['declined', 'edited', 'expired', 'stopped', 'done', 'failed', 'unknown', 'sending', 'undone', 'held'])(
    'does not count for a row that is %s',
    (state) => {
      expect(yes(addEffect({ state, decided_by: 'owner' }))).toBe(0);
    },
  );

  it('waits for the time the owner set, and one given after it is due at once', () => {
    const at = NOW + 20 * HOUR;
    const id = addEffect({ not_before: at, expires: at + DAY });
    yes(id);
    expect(effect(id)?.due).toBe(at);
    expect(claim(id, at - 1)).toBe(0);
    exec(`UPDATE effects SET state = 'waiting' WHERE id = ${id}`);
    yes(id, { now: at + 5 });
    expect(effect(id)?.due).toBe(at + 5);
    expect(claim(id, at + 5)).toBe(1);
  });

  it('is the owner’s from then on, though a standing yes had let the row through before', () => {
    const id = heldBy(grant());
    exec(`UPDATE effects SET state = 'waiting' WHERE id = ${id}`);
    yes(id, { on: 'phone' });
    expect(effect(id)).toMatchObject({ decided_by: 'owner', decided_on: 'phone', grant_id: null });
    expect(claim(id)).toBe(1); // though quail doesn't run
  });
});

/** What may happen to a standing yes after a row was held under it, so that it isn't one for that row any more. */
const DAMAGED_GRANT: [column: string, value: SQLInputValue][] = [
  ['reads_from', '{'],
  ['may_tell', ''],
  ['expires', 'x'], // text, which SQLite sorts after every number
  ['per_day', 'many'],
  ['kind', 'todo.add'],
  ['scope', 'to:else'],
];

describe('the claim', () => {
  it('needs quail to run and the standing yes to be in force, at the last moment', () => {
    const g = grant();
    const id = heldBy(g);
    expect(claim(id)).toBe(0);
    store.startRunning(NOW);
    exec(`UPDATE grants SET ended = 1 WHERE id = ${g}`);
    expect(claim(id)).toBe(0);
    exec(`UPDATE grants SET ended = NULL, expires = ${NOW} WHERE id = ${g}`);
    expect(claim(id)).toBe(0);
    exec(`UPDATE grants SET expires = ${NOW + 1} WHERE id = ${g}`);
    store.stopRunning(NOW);
    expect(claim(id)).toBe(0);
    store.startRunning(NOW);
    expect(claim(id)).toBe(1);
    expect(effect(id)?.state).toBe('sending');
  });

  it.each(DAMAGED_GRANT)('is not had, nor a new hold, under a standing yes whose %s became %j', (column, value) => {
    store.startRunning(NOW);
    const g = grant();
    const id = heldBy(g);
    const good = get('SELECT * FROM grants')?.[column] ?? null;
    const set = (v: SQLInputValue) => changes(`UPDATE grants SET ${column} = :v WHERE id = ${g}`, { v });
    set(value);
    expect(store.readGrants(NOW).filter((r) => r.kind === 'mail.send' && r.scope === `to:${ANA}`)).toEqual([]);
    expect(changes(store.HOLD_AGAIN, { id, now: NOW, due: NOW + MINUTE })).toBe(0);
    expect(claim(id)).toBe(0);
    set(good);
    expect(claim(id)).toBe(1);
  });

  it('is not had, nor a new hold, under the standing yes of another mission', () => {
    store.startRunning(NOW);
    const [ofM2, ofAll] = [grant({ mission: 'm2' }), grant()];
    const had = (g: number, mission: string | null) => {
      const id = heldBy(g, { mission });
      return [changes(store.HOLD_AGAIN, { id, now: NOW, due: NOW + MINUTE }), claim(id, NOW + MINUTE)];
    };
    expect(had(ofM2, 'm1')).toEqual([0, 0]);
    expect(had(ofM2, null)).toEqual([0, 0]);
    expect(had(ofM2, 'm2')).toEqual([1, 1]);
    for (const mission of ['m1', 'm2', null]) expect(had(ofAll, mission)).toEqual([1, 1]);
  });

  it('needs neither for what the owner or a rule of theirs said yes to', () => {
    for (const by of ['owner', 'rule'])
      expect(claim(addEffect({ state: 'held', due: NOW, decided_by: by, grant_id: 99 }))).toBe(1);
  });

  it('is had once, when it is due, and not when it is of no use any more', () => {
    const id = addEffect({ state: 'held', due: NOW, decided_by: 'owner' });
    expect(claim(id, NOW - 1)).toBe(0);
    expect(claim(id, NOW + DAY)).toBe(0);
    expect(effect(id)?.state).toBe('held'); // so the caller can write that it expired
    expect(claim(id)).toBe(1);
    expect(claim(id)).toBe(0);
    expect(claim(addEffect())).toBe(0);
  });

  it('is followed by one end, and what nobody could tell about can still get a real one', () => {
    const end = (id: number, state: string) =>
      changes(store.END, { id, state, receipt: '{"text":"Sent."}', why: null, now: NOW + 5 });
    const id = addEffect({ state: 'held', due: NOW, decided_by: 'owner' });
    expect(end(id, 'done')).toBe(0);
    claim(id);
    expect(end(id, 'unknown')).toBe(1);
    expect(end(id, 'done')).toBe(1);
    expect(end(id, 'failed')).toBe(0);
    expect(store.readEffect(id)).toMatchObject({ state: 'done', receipt: { text: 'Sent.' }, changed: NOW + 5 });
  });
});

describe('a hold nobody was here to stop', () => {
  const due = NOW + 10 * MINUTE;
  const NIGHT = NOW - 9 * HOUR;
  const again = (id: number) => changes(store.HOLD_AGAIN, { id, now: NOW, due });
  /** Held at 23:00 for ten minutes; the Mac opens at 8:04. */
  const heldAtNight = (o: Row = {}, g: Partial<GrantDraft> = {}) =>
    heldBy(grant(g), { due: NIGHT + 10 * MINUTE, decided: NIGHT, ...o });

  it('starts again', () => {
    store.startRunning(1);
    const id = heldAtNight();
    expect(again(id)).toBe(1);
    expect(again(id)).toBe(0); // it isn't late any more
    expect(claim(id)).toBe(0);
    expect(claim(id, due)).toBe(1);
  });

  it('does not when the row would be of no use by then', () => {
    store.startRunning(1);
    expect(again(heldAtNight({ expires: due }))).toBe(0);
  });

  it('does not when its standing yes ends before', () => {
    store.startRunning(1);
    expect(again(heldAtNight({}, { expires: due }))).toBe(0);
    expect(again(heldAtNight({ scope: 'to:else' }, { expires: due + 1, scope: 'to:else' }))).toBe(1);
  });

  it('does not when its standing yes was ended, or quail is paused', () => {
    store.startRunning(1);
    const id = heldAtNight();
    exec('UPDATE grants SET ended = 1');
    expect(again(id)).toBe(0);
    exec('UPDATE grants SET ended = NULL');
    store.stopRunning(NOW);
    expect(again(id)).toBe(0);
    store.startRunning(NOW);
    expect(again(id)).toBe(1);
  });

  it('is nothing for a yes of the owner’s', () => {
    store.startRunning(1);
    expect(again(addEffect({ state: 'held', due: NIGHT, decided_by: 'owner' }))).toBe(0);
  });
});

describe('what no longer makes sense', () => {
  it.each(['waiting', 'held'])('is taken back while it is %s, and whoever waits for it hears of it', (state) => {
    const id = addEffect({ state, decided_by: 'owner', due: NOW, content: JSON.stringify(OWNER_SAID) });
    expect(store.withdraw(id, 'Ana wrote again.', NOW)).toBe(true);
    expect(effect(id)).toMatchObject({ state: 'expired', why: 'Ana wrote again.', changed: NOW });
    expect(all('SELECT * FROM inbox').map(store.parseInbox)).toEqual([
      {
        id: 1,
        source: 'quail',
        external: `effect:${id}`,
        rev: 'expired',
        kind: 'effect.expired',
        at: NOW,
        got: NOW,
        title: 'Send a mail to Ana',
        label: { writers: [`mail:${ANA}`, 'owner'], holds: { mail: [ANA] } },
      },
    ]);
    // Taking back is not the owner saying stop.
    expect(get(store.STOPPED, { kind: 'mail.send', scope: `to:${ANA}`, now: NOW, ms: DAY })).toBeUndefined();
  });

  it('is not taken back when nobody could be told', () => {
    const id = addEffect();
    refuse('inbox');
    expect(() => store.withdraw(id, 'Dropped.', NOW)).toThrow('no room');
    expect(effect(id)).toMatchObject({ state: 'waiting', why: null });
  });

  it.each(['sending', 'done', 'unknown', 'failed', 'declined', 'stopped'])('stays when it is %s', (state) => {
    const id = addEffect({ state, decided_by: 'owner' });
    expect(store.withdraw(id, 'Too late.', NOW)).toBe(false);
    expect(effect(id)?.state).toBe(state);
    expect(all('SELECT * FROM inbox')).toEqual([]);
  });

  it('is taken back though it can’t be read, and nothing is said about whose words it held', () => {
    const id = addEffect({ shown: '{' });
    expect(store.withdraw(id, 'Dropped.', NOW)).toBe(true);
    expect(all('SELECT * FROM inbox').map(store.parseInbox)).toMatchObject([
      { title: store.UNREADABLE, label: UNLABELLED },
    ]);
    expect(store.withdraw(999, 'No such row.', NOW)).toBe(false);
  });
});

describe('what the owner does to a row', () => {
  const stateOf = (id: number) => effect(id)?.state;
  const heard = (id: number) => all('SELECT kind FROM inbox WHERE external = :e ORDER BY id', { e: `effect:${id}` });

  it('turns down the card they read, once, and says where', () => {
    const id = addEffect({ why: 'Quail always asks before this.' });
    const turnDown = (o: Row = {}) =>
      changes(store.TURN_DOWN, { id, digest: digest(id), state: 'declined', on: 'phone', now: NOW, ...o });
    expect(turnDown({ digest: 'another card' })).toBe(0);
    expect(turnDown()).toBe(1);
    expect(effect(id)).toMatchObject({ state: 'declined', decided: NOW, decided_by: 'owner', decided_on: 'phone' });
    expect(turnDown({ state: 'edited' })).toBe(0);
  });

  it('stops what is held, whoever let it through, and nothing that has begun', () => {
    const [byQuail, byOwner] = [heldBy(grant()), addEffect({ state: 'held', due: NOW, decided_by: 'owner' })];
    expect([byQuail, byOwner].map((id) => store.stopHeld(id, NOW + 1))).toEqual([true, true]);
    expect([byQuail, byOwner].map(stateOf)).toEqual(['stopped', 'stopped']);
    expect(heard(byQuail)).toEqual([{ kind: 'effect.stopped' }]);
    expect(store.stopHeld(byQuail, NOW + 2)).toBe(false);
    expect(effect(byQuail)?.changed).toBe(NOW + 1);
    for (const state of ['waiting', 'sending', 'done']) {
      const id = addEffect({ state, decided_by: 'owner' });
      expect(store.stopHeld(id, NOW)).toBe(false);
      expect(stateOf(id)).toBe(state);
    }
    expect(heard(byQuail)).toHaveLength(1);
  });

  it('is not stopped when nobody could be told', () => {
    const id = heldBy(grant());
    refuse('inbox');
    expect(() => store.stopHeld(id, NOW)).toThrow('no room');
    expect(stateOf(id)).toBe('held');
  });

  it('sends now what is held for later, and never what waits for a yes', () => {
    store.startRunning(NOW);
    const later = heldBy(grant(), { due: NOW + HOUR });
    expect(claim(later)).toBe(0);
    expect(changes(store.SEND_NOW, { id: later, now: NOW })).toBe(1);
    expect(claim(later)).toBe(1);
    const card = addEffect();
    expect(changes(store.SEND_NOW, { id: card, now: NOW })).toBe(0);
    expect(effect(card)).toMatchObject({ state: 'waiting', due: null });
    // It only ever makes it sooner: one that is due already keeps the time that says since when.
    const due = heldBy(Number(effect(later)?.grant_id), { due: NOW - MINUTE });
    changes(store.SEND_NOW, { id: due, now: NOW });
    expect(effect(due)?.due).toBe(NOW - MINUTE);
  });

  it('takes back what was done, and says once that a standing yes was wrong', () => {
    const id = heldBy(grant(), { state: 'done' });
    expect(changes(store.WRONG, { id, now: NOW + 1 })).toBe(1);
    expect(changes(store.WRONG, { id, now: NOW + 2 })).toBe(0);
    expect(effect(id)).toMatchObject({ state: 'done', wrong: NOW + 1, changed: NOW });
    expect(changes(store.UNDONE, { id, now: NOW + 3 })).toBe(1);
    expect(effect(id)).toMatchObject({ state: 'undone', changed: NOW + 3 });
    expect(changes(store.UNDONE, { id, now: NOW + 4 })).toBe(0);
    // Their own yes has no standing yes to be wrong about.
    expect(changes(store.WRONG, { id: addEffect({ state: 'done', decided_by: 'owner' }), now: NOW })).toBe(0);
  });

  it('gives a card another reason only while it is one', () => {
    const [card, done] = [addEffect(), addEffect({ state: 'done', decided_by: 'owner' })];
    const says = (id: number) => changes(store.ASKS_BECAUSE, { id, why: 'Ana has written again.', now: NOW + 5 });
    expect([says(card), says(done)]).toEqual([1, 0]);
    expect(effect(card)).toMatchObject({ why: 'Ana has written again.', changed: NOW + 5 });
  });
});

describe('an offer that was put away', () => {
  const offers = (now = NOW) => all(store.OFFERABLE, { now }).map((o) => o.scope);
  const putOff = (until: number) => changes(store.PUT_OFF, { kind: 'mail.send', scope: `to:${ANA}`, until, now: NOW });

  it('comes back when its time is over, and the last answer counts', () => {
    addEffect({ state: 'done', decided_by: 'owner', decided: NOW });
    expect(offers()).toEqual([`to:${ANA}`]);
    putOff(NOW + DAY);
    expect(offers()).toEqual([]);
    expect(offers(NOW + DAY)).toEqual([`to:${ANA}`]);
    putOff(NOW + 2 * DAY);
    expect(offers(NOW + DAY)).toEqual([]);
  });
});

describe('a place to choose', () => {
  const event = (calendar: string, canChange: boolean) => ({
    ...{ title: 'Dentist', calendar, start: '2026-12-31 14:00:00', end: '2026-12-31 14:45:00' },
    ...{ allDay: false, repeats: false, guests: 0, canChange },
  });

  it('is a list or a calendar that a look-up showed, and that can be changed', () => {
    const label = OWNER_SAID;
    const note = (items: Parameters<typeof store.see>[0], at: number) => store.see(items, at);
    const milk = { title: 'Milk', list: 'Groceries', due: null };
    note([{ what: 'reminder', external: 'r1', label, data: milk }], NOW);
    note([{ what: 'reminder', external: 'r2', label, data: { ...milk, list: 'Home' } }], NOW + 1);
    note([{ what: 'reminder', external: 'r3', label, data: { ...milk, title: 'Eggs' } }], NOW + 2);
    note([{ what: 'event', external: 'e1', label, data: event('Home', true) }], NOW);
    note([{ what: 'event', external: 'e2', label, data: event('Birthdays', false) }], NOW);
    insert('seen', { what: 'reminder', external: 'r4', data: '{"list":7}', label: '{}', at: NOW + 3 });
    expect(store.seenPlaces('reminder')).toEqual(['Groceries', 'Home']);
    expect(store.seenPlaces('event')).toEqual(['Home']);
  });
});

describe('a question', () => {
  const ask = (o: Row = {}) =>
    insert('questions', {
      runner: 'missions',
      ref: 'm1',
      text: 'Which day?',
      label: JSON.stringify(FROM_ANA),
      until: NOW + DAY,
      made: NOW,
      changed: NOW,
      ...o,
    });
  const reply = (id: number, answer: string, now = NOW) => get(store.REPLY, { id, answer, on: 'web', now });

  it('is answered once, and while somebody waits for it', () => {
    const id = ask();
    expect(store.parseQuestion(reply(id, 'Thursday'))).toMatchObject({
      ...{ id, state: 'answered', answer: 'Thursday', answered_on: 'web' },
    });
    expect(reply(id, 'Friday')).toBeUndefined();
    expect(reply(ask({ until: NOW }), 'Thursday')).toBeUndefined();
    expect(reply(ask({ state: 'lapsed' }), 'Thursday')).toBeUndefined();
  });
});

describe('the record', () => {
  const place = { kind: 'mail.send', scope: `to:${ANA}` };
  const did = (daysAgo: number, g: number, o: Row = {}) => {
    const at = NOW - daysAgo * DAY;
    return heldBy(g, { state: 'done', decided: at, changed: at, ...o });
  };

  it('counts what a standing yes let through in a day, whatever became of it, but not what was stopped', () => {
    const g = grant();
    const other = grant({ scope: 'to:else' });
    const used = (id: number | null) => get(store.USED, { now: NOW, grant: id })?.n;
    for (const state of ['held', 'sending', 'done', 'failed', 'unknown', 'undone']) did(0.5, g, { state });
    for (const state of ['stopped', 'waiting', 'expired']) did(0.1, g, { state });
    did(1, g); // a day ago to the minute
    did(0.2, other);
    addEffect({ state: 'done', decided: NOW, decided_by: 'owner' });
    expect(used(g)).toBe(6);
    expect(used(other)).toBe(1);
    expect(used(null)).toBe(7);
  });

  it('remembers for a day that the owner stopped one at this place', () => {
    did(0.5, grant(), { state: 'stopped' });
    const stopped = (o: Row = {}) =>
      get(store.STOPPED, { ...place, now: NOW, ms: RECORD.stoppedMs, ...o }) !== undefined;
    expect(stopped()).toBe(true);
    expect(stopped({ now: NOW + 12 * HOUR })).toBe(false);
    expect(stopped({ scope: 'to:else' })).toBe(false);
    expect(stopped({ kind: 'mail.archive' })).toBe(false);
  });

  it('is that of one model and one standing yes, and starts anew after each time it went wrong', () => {
    const g = grant();
    const tally = (o: Partial<Parameters<typeof store.tally>[0]> = {}) =>
      store.tally({ ...place, by: 'grant', grant: g, model: 'ornith', ...o });
    for (const days of [9, 9, 8, 7, 7]) did(days, g);
    expect(tally()).toEqual({ times: 5, days: 3 });
    expect(enough(tally(), RECORD.trusted)).toBe(true);
    expect(tally({ model: 'a new one' }).times).toBe(0);
    expect(tally({ grant: g + 1 }).times).toBe(0);
    expect(tally({ by: 'owner', grant: undefined, model: undefined }).times).toBe(0);
    expect(tally({ scope: 'to:else' }).times).toBe(0);
    for (const state of ['held', 'sending', 'failed']) did(1, g, { state }); // no word yet of how these went
    expect(tally().times).toBe(5);
    exec("DELETE FROM effects WHERE state <> 'done'");
    did(6, g, { state: 'undone' });
    expect(tally().times).toBe(0);
    did(5, g);
    expect(tally().times).toBe(1);
    did(4, g, { wrong: NOW - 3 * DAY });
    did(3.5, g); // before the owner said that the one of the day before was wrong
    expect(tally().times).toBe(0);
    for (const state of ['declined', 'edited', 'stopped', 'unknown']) {
      did(2, g, { changed: NOW - 2 * DAY + 1 });
      expect(tally().times, state).toBe(1);
      did(1.9, g, { state });
      expect(tally().times, state).toBe(0);
      exec(`DELETE FROM effects WHERE decided > ${NOW - 3 * DAY}`);
    }
  });
});

describe('what one cause already led to', () => {
  const same = (cause: string, to: string[], o: Row = {}) =>
    get(store.EARLIER, {
      cause,
      recipients: JSON.stringify(to),
      key: 'none',
      digest: 'none',
      kind: 'mail.send',
      ...o,
    })?.id;
  const done = (o: Row) => addEffect({ state: 'done', decided_by: 'owner', ...o });

  it('reaches one person once, also by way of a Cc and after a no', () => {
    const id = done({ cause: 'j' });
    expect(same('j', [BOB, ANA])).toBe(id);
    expect(same('j', [BOB, ANA], { kind: 'message.send' })).toBe(id);
    expect(same('j', [BOB])).toBeUndefined();
    expect(same('k', [ANA])).toBeUndefined();
    expect(same('j', [ANA], { kind: 'mail.draft' })).toBeUndefined();
    const no = addEffect({ cause: 'n', state: 'declined' });
    expect(same('n', [ANA, BOB])).toBe(no);
  });

  it('invites one person once to what starts then, and apart from any mail', () => {
    const invite = (when: string) => ({ kind: 'event.invite', args: JSON.stringify({ when }) });
    const id = done({ cause: 'i', ...invite('2026-12-31 13:00') });
    const asked = (to: string[], when: string, kind = 'event.invite') => same('i', to, { kind, when });
    expect(asked([BOB, ANA], '2026-12-31 13:00')).toBe(id);
    expect(asked([BOB], '2026-12-31 13:00')).toBeUndefined();
    expect(asked([ANA], '2026-12-31 14:00')).toBeUndefined();
    expect(asked([ANA], '2026-12-31 13:00', 'mail.send')).toBeUndefined();
    // One that failed certainly didn't go out, so it may be asked for with one more of them.
    done({ cause: 'i', state: 'failed', ...invite('2026-12-31 15:00') });
    expect(asked([BOB, ANA], '2026-12-31 15:00')).toBeUndefined();
  });

  it('answers as ever for a mail and an event, which have no start to go by', () => {
    const args = JSON.stringify({ when: '2026-12-31 13:00' });
    done({ cause: 'm', kind: 'event.invite', args });
    const event = { kind: 'event.add', recipients: '[]', key: 'event', digest: 'lunch' };
    // The invitation is no earlier one of either, though it has the same people, or the same start.
    expect(same('m', [ANA], { when: null })).toBeUndefined();
    expect(same('m', [], { ...event, when: null })).toBeUndefined();
    const mail = done({ cause: 'm' });
    const added = done({ cause: 'm', ...event, args });
    for (const o of [{}, { when: null }] as Row[]) {
      expect(same('m', [BOB, ANA], o)).toBe(mail);
      expect(same('m', [BOB], o)).toBeUndefined();
      expect(same('m', [], { kind: 'event.add', key: 'event', digest: 'dinner', ...o })).toBe(added);
      expect(same('m', [], { kind: 'event.add', key: 'next', digest: 'lunch', ...o })).toBe(added);
      expect(same('m', [], { kind: 'event.add', key: 'next', digest: 'dinner', ...o })).toBeUndefined();
    }
  });

  it('is tried again when it failed, and is nothing when the owner wrote their own version', () => {
    done({ cause: 'f', state: 'failed' });
    addEffect({ cause: 'e', state: 'edited' });
    expect(same('f', [ANA])).toBeUndefined();
    expect(same('e', [ANA])).toBeUndefined();
  });

  it('is found by its key, and the same call goes before the same key', () => {
    const reminder = { cause: 'r', kind: 'reminder.add', recipients: '[]' };
    const first = done({ ...reminder, key: 'first', digest: 'call Ana' });
    const second = done({ ...reminder, key: 'second', digest: 'buy milk' });
    const again = (key: string, d: string) => same('r', [], { key, digest: d, kind: 'reminder.add' });
    expect(again('first', 'phone Ana')).toBe(first);
    expect(again('first', 'buy milk')).toBe(second);
    expect(again('third', 'something new')).toBeUndefined();
  });

  it('stops the run when whom it reached can’t be read, rather than write to them twice', () => {
    done({ cause: 'd', recipients: '["ana' });
    expect(() => same('d', [ANA])).toThrow(/malformed JSON/);
  });
});

describe('jobs', () => {
  const wake = (inbox?: number, due = NOW, who?: 'owner' | 'person', ref = 'm1', runner: RunnerName = 'missions') =>
    store.wake(runner, ref, { due, who, inbox }, NOW);
  const next = (o: Row = {}) =>
    store.parseJob(get(store.NEXT_JOB, { now: NOW, runners: '["missions"]', free: '["missions"]', idle: 0, ...o }));
  const cut = (id: number | null = null) => all(store.CUT_OFF, { id, due: NOW, now: NOW });

  it('are one for each matter, with every reason for it and the sooner time', () => {
    wake(1, NOW + 5);
    wake(2);
    wake(undefined, NOW + 9);
    expect(all('SELECT * FROM jobs').map(store.parseJob)).toMatchObject([{ woke: [1, 2], due: NOW, state: 'waiting' }]);
    wake(3, NOW, undefined, 'm2');
    expect(all('SELECT ref FROM jobs')).toHaveLength(2);
  });

  it('take a new reason though the old ones can’t be read', () => {
    wake(1);
    exec("UPDATE jobs SET woke = '[1'");
    wake(2);
    expect(next()).toMatchObject({ woke: [2] });
  });

  it('never run twice at once for one matter, and one that was cut off keeps its id, five times', () => {
    wake(1);
    const first = next();
    expect(first).toMatchObject({ tries: 1, state: 'running' });
    wake(3);
    expect(next()).toBeUndefined();
    cut();
    expect(next()).toMatchObject({ id: first?.id, tries: 2, stops: 1 });
    exec(`UPDATE jobs SET state = 'done' WHERE id = ${first?.id}`);
    const second = next();
    expect(second?.woke).toEqual([3]);
    for (let i = 1; i < NUMBERS.stops; i++) {
      expect(cut(second?.id)).toEqual([{ id: second?.id, state: 'waiting' }]);
      expect(next()?.id).toBe(second?.id);
    }
    expect(cut(second?.id)).toEqual([{ id: second?.id, state: 'failed' }]);
    expect(get('SELECT said FROM jobs WHERE id = :id', { id: second?.id ?? 0 })?.said).toBe('cut off 5 times');
    expect(next()).toBeUndefined();
  });

  it('go on when the owner’s chat cuts off another one', () => {
    wake(1);
    wake(2, NOW, undefined, 'm2');
    const [first, second] = [next(), next()];
    expect(cut(second?.id)).toEqual([{ id: second?.id, state: 'waiting' }]);
    expect(all("SELECT id, stops FROM jobs WHERE state = 'running'")).toEqual([{ id: first?.id, stops: 0 }]);
    expect(next()?.id).toBe(second?.id);
    expect(cut()).toHaveLength(2); // after a crash, all of them
  });

  it('of two runners about the same matter run side by side', () => {
    wake(1);
    wake(1, NOW, undefined, 'm1', 'recall');
    const both = { runners: '["missions","recall"]', free: '["missions","recall"]' };
    expect([next(both)?.runner, next(both)?.runner]).toEqual(['missions', 'recall']);
  });

  it('are only given to runners that are on, when they are due', () => {
    wake(1, NOW + 1);
    expect(next()).toBeUndefined();
    expect(next({ now: NOW + 1, runners: '["recall"]' })).toBeUndefined();
    expect(next({ now: NOW + 1 })).toBeDefined();
  });

  it('wait on this Mac until the chats have been quiet, the shorter the more somebody waits for it', () => {
    wake(undefined, NOW - 9, undefined, 'idea');
    wake(undefined, NOW, 'person', 'ana');
    for (const who of [undefined, 'person', 'owner', 'person'] as const) wake(undefined, NOW, who, 'pressed');
    const ref = (idle: number, free = '[]') => next({ idle, free })?.ref;
    expect(ref(0)).toBe('pressed');
    expect(ref(NUMBERS.quietMs.person - 1)).toBeUndefined();
    expect(ref(NUMBERS.quietMs.person)).toBe('ana');
    expect(ref(NUMBERS.quietMs.nobody - 1)).toBeUndefined();
    expect(ref(0, '["missions"]')).toBe('idea');
  });

  it('are done for the owner first and for nobody last, though the others are older', () => {
    wake(undefined, NOW - 9, undefined, 'idea');
    wake(undefined, NOW - 5, 'person', 'ana');
    wake(undefined, NOW, 'owner', 'pressed');
    expect([next(), next(), next()].map((job) => job?.ref)).toEqual(['pressed', 'ana', 'idea']);
  });

  it('that a time asks for are not made twice, and one that failed rests an hour', () => {
    const due = (now = NOW) => changes(store.DUE_JOB, { runner: 'nudges', ref: 'n1', now });
    expect(due()).toBe(1);
    expect(due()).toBe(0);
    exec("UPDATE jobs SET state = 'running'");
    expect(due()).toBe(0);
    exec("UPDATE jobs SET state = 'failed'");
    expect(due(NOW + HOUR - 1)).toBe(0);
    expect(due(NOW + HOUR)).toBe(1);
    exec("UPDATE jobs SET state = 'done'");
    expect(due(NOW + HOUR)).toBe(1);
  });
});

/** Something that happened. */
const item = (o: Partial<NewItem> = {}): NewItem => ({
  source: 'mail',
  external: '<1@example.com>',
  kind: 'mail.new',
  at: NOW,
  who: `mail:${ANA}`,
  title: 'Friday',
  body: 'Is Friday good?',
  data: { to: [ANA] },
  label: FROM_ANA,
  ...o,
});

describe('the inbox', () => {
  it('holds the same thing in the same state once, whoever saw it', () => {
    expect(store.addToInbox(item(), NOW)).toBe(true);
    expect(store.addToInbox(item({ title: 'Seen again' }), NOW + 1)).toBe(false);
    expect(store.addToInbox(item({ rev: 'moved' }), NOW)).toBe(true);
    expect(store.parseInbox(get('SELECT * FROM inbox'))).toEqual({ id: 1, rev: '', got: NOW, ...item() });
  });

  it('is read by a runner from the newest row on when it is switched on, after a month or a week off', () => {
    let external = 0;
    const put = () => store.addToInbox(item({ external: `<${external++}>` }), NOW);
    const pass = (on: string[], since: number | null = null) => {
      changes(store.CURSORS_OFF, { on: JSON.stringify(on) });
      for (const runner of on) changes(store.CURSOR_ON, { runner, since });
    };
    const upto = (runner = 'initiative') =>
      get('SELECT upto FROM inbox_readers WHERE runner = :runner', { runner })?.upto;
    pass(['nudges']);
    expect(upto('nudges')).toBe(0);
    for (let i = 0; i < 30; i++) put();
    pass(['initiative']);
    expect([upto(), upto('nudges')]).toEqual([30, undefined]);
    put();
    pass(['initiative']);
    expect(upto()).toBe(30);
    pass([]);
    put();
    pass(['initiative', 'recall'], 4);
    expect([upto(), upto('recall')]).toEqual([4, 4]);
    pass(['recall']);
    pass(['recall', 'initiative']);
    expect(upto()).toBe(32);
  });
});

describe('a chat', () => {
  it('is not told the words of a to-do quail added by itself', () => {
    const mine = heldBy(grant(), { state: 'done' });
    const agreed = addEffect({ state: 'done', decided_by: 'owner' });
    const allowed = addEffect({ state: 'done', decided_by: 'rule' });
    const todo = (text: string, by: number | null) => insert('todos', { text, created: 0, effect: by });
    addTodo('typed');
    todo('by itself', mine);
    todo('after a yes', agreed);
    todo('by a rule', allowed);
    todo('its row is gone', 999);
    insert('todos', { text: 'ticked', created: 0, done: 1 });
    expect(all(store.TODOS_FOR_CHAT).map((t) => t.text)).toEqual(['typed', 'after a yes']);
    expect(listTodos()).toHaveLength(5);
  });
});

describe('standing yeses', () => {
  it('are read as they were given, while they are in force', () => {
    const id = grant();
    expect(store.readGrants(NOW)).toEqual([{ id, ...GRANT }]);
    expect(store.readGrants(GRANT.expires)).toEqual([]);
    exec('UPDATE grants SET ended = 1');
    expect(store.readGrants(NOW)).toEqual([]);
  });

  it('are one for a kind and place, beside those of missions', () => {
    grant();
    expect(() => grant()).toThrow(/UNIQUE/);
    grant({ mission: 'm1' });
    expect(() => grant({ mission: 'm1' })).toThrow(/UNIQUE/);
    grant({ kind: 'message.send' });
    expect(store.readGrants(NOW)).toHaveLength(3);
  });

  it('all end at a place where the owner said that it was wrong, a mission’s too', () => {
    grant();
    grant({ mission: 'm1' });
    const other = grant({ scope: 'to:else' });
    const end = () => changes(store.END_GRANTS, { kind: 'mail.send', scope: `to:${ANA}`, now: NOW, why: 'wrong' });
    expect(end()).toBe(2);
    expect(end()).toBe(0);
    expect(store.readGrants(NOW).map((g) => g.id)).toEqual([other]);
    grant();
  });

  it('are listed with what the owner agreed to, those that ended lately too', () => {
    const [lasting, short, old] = [
      grant(),
      grant({ scope: 'to:a', expires: NOW + DAY }),
      grant({ scope: 'to:b', expires: NOW + HOUR }),
    ];
    exec(`UPDATE grants SET ended = ${NOW + 5}, ended_why = 'You ended it.' WHERE id = ${lasting}`);
    expect(store.grantRecord(lasting)).toEqual({
      ...{ id: lasting, ...GRANT, said: 'Answer Ana by itself.', made: NOW },
      ...{ ended: NOW + 5, endedWhy: 'You ended it.' },
    });
    expect(store.grantRecord(short)?.ended).toBeUndefined();
    expect(store.grantRecords(NOW).map(({ id }) => id)).toEqual([lasting, short, old]);
    // Since then: neither what was ended before it, nor what had run out by then.
    expect(store.grantRecords(NOW + HOUR).map(({ id }) => id)).toEqual([short]);
    exec("UPDATE grants SET reads_from = 'x'");
    expect(store.grantRecords(NOW)).toEqual([]);
    expect(store.grantRecord(short)).toBeUndefined();
  });

  it('come from the Mac alone', () => {
    expect(() => insert('grants', { ...grantRow(), made_on: 'phone' })).toThrow(/CHECK/);
  });
});

const grantRow = (o: Row = {}): Row => ({
  kind: 'mail.send',
  scope: `to:${ANA}`,
  reads_from: '"anyone"',
  may_tell: '[]',
  per_day: 3,
  said: 'Answer Ana.',
  made: NOW,
  made_on: 'desktop',
  expires: NOW + DAY,
  ...o,
});

/** What stands in a column that was damaged, and what an older or newer quail may have written there. */
const DAMAGED = ['', '{', 'null', '7', '"x"', '[7]', '{"x":1}', '[{"x":1}]'];

describe('a row that can’t be read', () => {
  /** What `read` makes of a row of `table` for each damaged value of `column`, but those it may hold. */
  const readings = <T>(table: string, row: Row, column: string, read: (row: unknown) => T, fine: string[] = []) =>
    DAMAGED.filter((value) => !fine.includes(value)).map((value) => {
      const written = getDb();
      written.exec('SAVEPOINT damaged');
      try {
        insert(table, { ...row, [column]: value });
        return read(get(`SELECT * FROM ${table} WHERE ${column} = :value`, { value }));
      } finally {
        written.exec('ROLLBACK TO damaged; RELEASE damaged');
      }
    });
  const nothing = (list: unknown[]) => {
    expect(list.length).toBeGreaterThan(4);
    expect(list.filter((value) => value !== undefined)).toEqual([]);
  };

  it.each(['reads_from', 'may_tell'])('is no standing yes (%s)', (column) => {
    expect(store.readGrants(NOW)).toEqual([]);
    nothing(readings('grants', grantRow(), column, () => store.readGrants(NOW)[0]));
    insert('grants', grantRow());
    insert('grants', grantRow({ kind: 'message.send', [column]: '{' }));
    expect(store.readGrants(NOW).map((g) => g.kind)).toEqual(['mail.send']);
  });

  it.each(['["unknown"]', '["Ana"]', '["mail:ana@example.com","x"]', '"everyone"'])(
    'is no standing yes when it names %s as a writer',
    (reads_from) => {
      insert('grants', grantRow({ reads_from }));
      expect(store.readGrants(NOW)).toEqual([]);
    },
  );

  it('is no standing yes when it may tell something quail has no name for', () => {
    insert('grants', grantRow({ may_tell: '["calendar","health"]' }));
    expect(store.readGrants(NOW)).toEqual([]);
  });

  it.each(['recipients', 'args', 'shown', 'receipt'])('is no act (%s)', (column) => {
    const good = effect(addEffect()) as Row;
    exec('DELETE FROM effects');
    expect(store.parseEffect(good)).toBeDefined();
    const fine = { recipients: ['[]'], args: ['{"x":1}'], shown: [], receipt: ['null'] }[column];
    // 'null' in receipt is not NULL: a receipt that is null says nothing, and there never is one.
    nothing(readings('effects', good, column, store.parseEffect, column === 'receipt' ? [] : fine));
  });

  it('is no act when the card has a part this quail would not show', () => {
    const shown = { title: 'Send', rows: [], attachments: ['taxes.pdf'] };
    expect(store.readEffect(addEffect({ shown: JSON.stringify(shown) }))).toBeUndefined();
    const file = { name: 'a', path: '/a', size: 1, sha256: 'x' };
    const good = { title: 'Send', rows: [], files: [file] };
    expect(store.readEffect(addEffect({ shown: JSON.stringify(good) }))?.shown).toEqual(good);
    for (const more of [{ files: [{ ...file, signed: true }] }, { rows: [{ label: 'To', value: ANA, bcc: BOB }] }])
      expect(store.readEffect(addEffect({ shown: JSON.stringify({ ...good, ...more }) }))).toBeUndefined();
  });

  it.each(['control', 'content'] as const)('has the label nobody may act on (%s)', (column) => {
    const id = addEffect();
    const good = effect(id) as Row;
    exec('DELETE FROM effects');
    for (const label of readings('effects', good, column, (row) => store.parseEffect(row)?.[column]))
      expect(label?.writers).toEqual(UNLABELLED.writers);
  });

  it.each(['data', 'label'])('is no news (%s)', (column) => {
    store.addToInbox(item(), NOW);
    const good = get('SELECT * FROM inbox') as Row;
    exec('DELETE FROM inbox');
    if (column === 'data') {
      insert('inbox', { ...good, data: '{' });
      expect(store.parseInbox(get('SELECT * FROM inbox'))).toBeUndefined();
    } else
      for (const read of readings('inbox', good, column, store.parseInbox))
        expect(read?.label.writers).toEqual(['unknown']);
  });

  it('is no news when nobody knows where it came from or who wrote it', () => {
    store.addToInbox(item(), NOW);
    const good = get('SELECT * FROM inbox');
    expect(store.parseInbox(good)).toBeDefined();
    expect(store.parseInbox({ ...good, source: 'fax' })).toBeUndefined();
    expect(store.parseInbox({ ...good, who: 'Ana' })).toBeUndefined();
    expect(store.parseInbox(undefined)).toBeUndefined();
  });

  it('is a wait that nothing meets', () => {
    const wait = { runner: 'missions', ref: 'm', since: 1, until: 9, made: 1, changed: 1 };
    nothing(readings('waits', { ...wait, match: '' }, 'match', store.parseWait));
    const matches = [
      { is: 'reply', messageIds: ['<1>'], thread: 't' },
      { is: 'from', source: 'mail', who: `mail:${ANA}` },
      { is: 'changed', source: 'calendar', external: 'e' },
      { is: 'effect', id: 1 },
      { is: 'question', id: 2 },
      { is: 'time' },
    ];
    for (const match of matches) insert('waits', { ...wait, match: JSON.stringify(match) });
    expect(all('SELECT * FROM waits').map((row) => store.parseWait(row)?.match)).toEqual(matches);
    expect(store.parseWait(get('SELECT * FROM waits'))).toMatchObject({ id: 1, group: '', since: 1, until: 9 });
    insert('waits', { ...wait, match: '{"is":"from","source":"mail","who":"anybody"}' });
    expect(store.parseWait(all('SELECT * FROM waits ORDER BY id DESC')[0])).toBeUndefined();
  });

  it('is no job, since nobody knows what woke it', () => {
    const job = { runner: 'missions', due: 1, made: 1, changed: 1 };
    nothing(readings('jobs', job, 'woke', store.parseJob, ['[7]']));
    insert('jobs', { ...job, woke: '[7]' });
    expect(store.parseJob(get('SELECT * FROM jobs'))?.woke).toEqual([7]);
    expect(store.parseJob({ ...get('SELECT * FROM jobs'), runner: 'somebody' })).toBeUndefined();
  });

  it('is a source that takes its bearings again', () => {
    const cursors = ['', '{'].map((cursor) => {
      exec('DELETE FROM sources');
      insert('sources', { name: 'mail', state: 'ok', cursor, changed: 1 });
      return store.parseSource(get('SELECT * FROM sources'));
    });
    expect(cursors).toMatchObject([{ state: 'ok' }, { state: 'ok' }]);
    expect(cursors.map((s) => s?.cursor)).toEqual([undefined, undefined]);
    exec(`UPDATE sources SET cursor = '{"uid":7}'`);
    expect(store.parseSource(get('SELECT * FROM sources'))?.cursor).toEqual({ uid: 7 });
  });

  it('is a run that doesn’t say that nothing was left out', () => {
    const row = { id: 'r', purpose: 'mission', model: 'ornith', started: 1 };
    nothing(readings('runs', row, 'left_out', store.parseRun));
    insert('runs', { ...row, left_out: '[{"kind":"mail","count":2}]' });
    expect(store.parseRun(get('SELECT * FROM runs'))).toMatchObject({
      left_out: [{ kind: 'mail', count: 2 }],
      label: UNLABELLED,
    });
    expect(store.parseRun({ ...get('SELECT * FROM runs'), purpose: 'fun' })).toBeUndefined();
  });

  it('is a question that isn’t asked, and a draft that isn’t sent', () => {
    const question = { runner: 'missions', ref: 'm', text: 'Which day?', label: '{', until: 9, made: 1, changed: 1 };
    nothing(readings('questions', question, 'choices', store.parseQuestion));
    insert('questions', { ...question, choices: '["Thu","Fri"]' });
    expect(store.parseQuestion(get('SELECT * FROM questions'))).toMatchObject({
      choices: ['Thu', 'Fri'],
      label: UNLABELLED,
    });
    const draft = { kind: 'mail.send', label: JSON.stringify(FROM_ANA), run: 'r', made: 1 };
    nothing(readings('drafts', draft, 'args', store.parseDraft, ['{"x":1}']));
    insert('drafts', { ...draft, args: '{"to":"ana@example.com"}' });
    expect(store.parseDraft(get('SELECT * FROM drafts'))).toMatchObject({ args: { to: ANA }, label: FROM_ANA });
  });
});

describe('a proposal', () => {
  const draft: EffectDraft = {
    kind: 'mail.send',
    scope: `to:${ANA}`,
    recipients: [ANA],
    shown: { title: 'Send a mail to Ana', rows: [{ label: 'To', value: ANA }], body: 'Friday is good.' },
  };
  const base = {
    tool: 'mail',
    args: { to: ANA, text: 'Friday is good.' },
    key: 'k',
    cause: 'job:1',
    control: FROM_ANA,
    content: OWNER_SAID,
    model: 'ornith',
    origin: 'mission',
  } as const;

  it('is a card, written whole before anything happens', () => {
    const row = store.proposeRow(
      draft,
      { ...base, state: 'waiting', why: 'It asks.', mission: 'm', job: 4, run: 'r', session: 's', after: 2 },
      NOW,
    );
    expect(store.readEffect(row.id)).toEqual(row);
    expect(row).toEqual({
      id: 1,
      ...base,
      ...draft,
      digest: digestOf({ ...draft, tool: 'mail', args: base.args, shown: draft.shown as unknown as Json }),
      state: 'waiting',
      why: 'It asks.',
      mission: 'm',
      job: 4,
      run: 'r',
      session: 's',
      after: 2,
      made: NOW,
      changed: NOW,
      expires: NOW + 7 * DAY,
      notBefore: null,
      due: null,
      decided: null,
      decidedBy: null,
      decidedOn: null,
      grant: null,
      receipt: null,
      wrong: null,
    });
    expect(changes(store.YES, { id: row.id, digest: row.digest, on: 'desktop', now: NOW })).toBe(1);
  });

  it('comes to the same digest when it is read again, whatever its arguments hold', () => {
    const args = {
      text: 'Olé “é” \u{1F600}\n',
      at: null,
      n: 1.5,
      more: { b: [1, { z: true, a: [] }], a: '' },
      none: undefined,
    };
    const shown = { ...draft.shown, body: undefined, files: [{ name: 'a', path: '/a', size: 1, sha256: 'x' }] };
    const { id } = store.proposeRow({ ...draft, shown }, { ...base, args: args as never, state: 'waiting' }, NOW);
    const read = store.readEffect(id);
    if (!read) throw new Error('no row');
    expect(digestOf({ ...read, shown: read.shown as unknown as Json })).toBe(read.digest);
  });

  it('runs out when it is of no use, or a week after the day it is for', () => {
    const expires = (o: Partial<EffectDraft>, key: string) =>
      store.proposeRow({ ...draft, ...o }, { ...base, key, args: { key }, state: 'waiting' }, NOW).expires;
    expect(expires({ until: NOW + HOUR }, 'a')).toBe(NOW + HOUR);
    expect(expires({ until: NOW + 30 * DAY }, 'b')).toBe(NOW + 7 * DAY);
    expect(expires({ notBefore: NOW + 10 * DAY }, 'c')).toBe(NOW + 17 * DAY);
    expect(expires({ notBefore: NOW + 10 * DAY, until: NOW + 11 * DAY }, 'd')).toBe(NOW + 11 * DAY);
  });

  it('can be decided already, and says by whom', () => {
    const g = grant();
    const held = (key: string, by: { by: 'owner' | 'rule'; on?: string } | { by: 'grant'; grant: number }) =>
      store.proposeRow(draft, { ...base, key, state: 'held', due: NOW + 5, ...by }, NOW);
    expect(held('a', { by: 'grant', grant: g })).toMatchObject({ decidedBy: 'grant', grant: g, decided: NOW });
    expect(held('b', { by: 'owner', on: 'terminal' })).toMatchObject({ decidedBy: 'owner', decidedOn: 'terminal' });
    expect(held('c', { by: 'rule' })).toMatchObject({ decidedBy: 'rule', decidedOn: null, grant: null, due: NOW + 5 });
  });

  it('goes out at the time the owner set, whoever decided and however soon the caller would have it', () => {
    store.startRunning(NOW);
    const at = NOW + DAY;
    const g = grant();
    const planned = (due: number, by: { by: 'owner' | 'rule' } | { by: 'grant'; grant: number }) => {
      const key = `${by.by} ${due}`;
      return store.proposeRow({ ...draft, notBefore: at }, { ...base, key, state: 'held', due, ...by }, NOW);
    };
    for (const by of [{ by: 'owner' }, { by: 'rule' }, { by: 'grant', grant: g }] as const) {
      const { id, due } = planned(NOW, by);
      expect(due).toBe(at);
      expect(claim(id, at - 1)).toBe(0);
      expect(claim(id, at)).toBe(1);
      expect(planned(at + 5, by).due).toBe(at + 5); // a hold that ends later
    }
  });

  it('can still be sent before that time when the owner presses Send now', () => {
    const planned = { ...base, state: 'held', due: NOW, by: 'owner' } as const;
    const { id } = store.proposeRow({ ...draft, notBefore: NOW + DAY }, planned, NOW);
    exec(`UPDATE effects SET due = ${NOW} WHERE id = ${id}`);
    expect(claim(id)).toBe(1);
  });

  it('is not written twice, nor beside a card just like it', () => {
    store.proposeRow(draft, { ...base, state: 'waiting' }, NOW);
    expect(() => store.proposeRow(draft, { ...base, args: {}, state: 'waiting' }, NOW)).toThrow('written once');
    expect(() => store.proposeRow(draft, { ...base, key: 'k2', state: 'waiting' }, NOW)).toThrow('written once');
    expect(all('SELECT id FROM effects')).toHaveLength(1);
  });

  it('is not written when it could not be read back', () => {
    const shown = { ...draft.shown, more: 'x' };
    expect(() => store.proposeRow({ ...draft, shown }, { ...base, state: 'waiting' }, NOW)).toThrow(
      /can't be read back/,
    );
    expect(all('SELECT id FROM effects')).toEqual([]);
  });
});

describe('the world a decision is made in', () => {
  const call = { kind: 'mail.send', scope: `to:${ANA}`, recipients: [ANA], control: FROM_ANA, content: FROM_ANA };
  const decided = (model?: string, o = {}) => decide({ ...call, mission: null, ...o }, store.worldNow(NOW, model)).do;

  it('asks when there is nothing in the database', () => {
    expect(store.worldNow(NOW)).toMatchObject({ now: NOW, running: false, grants: [], usedAll: 0, perDay: 40 });
    expect(decided()).toBe('ask');
  });

  it('lets a standing yes act while quail runs, the day is not full, and nobody stopped it', () => {
    const g = grant();
    expect(decided()).toBe('ask');
    store.startRunning(NOW);
    expect(decided()).toBe('hold');
    heldBy(g, { state: 'stopped', changed: NOW - HOUR });
    expect(decided()).toBe('ask');
    exec('DELETE FROM effects');
    for (let i = 0; i < GRANT.perDay; i++) heldBy(g);
    expect(store.worldNow(NOW).used(g)).toBe(3);
    expect(decided()).toBe('ask');
    exec(`UPDATE effects SET decided = ${NOW - DAY}`);
    expect(decided()).toBe('hold');
  });

  it('trusts a standing yes with the model it went well with', () => {
    const g = grant();
    for (const days of [9, 9, 8, 7, 7])
      heldBy(g, { state: 'done', decided: NOW - days * DAY, changed: NOW - days * DAY });
    expect(store.worldNow(NOW, 'ornith').trusted(g)).toBe(true);
    expect(store.worldNow(NOW, 'a new one').trusted(g)).toBe(false);
    expect(store.worldNow(NOW).trusted(g)).toBe(false);
  });

  it('is careful about what it wasn’t asked for', () => {
    const world = store.worldNow(NOW, 'ornith');
    expect([world.used(7), world.stopped('mail.send', 'to:x'), world.trusted(7)]).toEqual([Infinity, true, false]);
  });

  it('is of one moment, though another quail is paused in the middle of it', () => {
    grant();
    store.startRunning(NOW);
    const other = new DatabaseSync(dbPath());
    justAfter('FROM grants', () => other.exec('DELETE FROM assistant_state; UPDATE grants SET ended = 1'));
    const world = store.worldNow(NOW);
    other.close();
    expect([world.grants.length, world.running]).toEqual([1, true]);
    expect([store.readGrants(NOW).length, store.savedState().running]).toEqual([0, false]);
  });

  it('doesn’t change when a row does', () => {
    const g = grant();
    store.startRunning(NOW);
    const world = store.worldNow(NOW);
    store.stopRunning(NOW);
    heldBy(g);
    expect([world.running, world.used(g), world.usedAll]).toEqual([true, 0, 0]);
    expect(inTransaction(() => store.worldNow(NOW).used(g))).toBe(1);
    expect(getDb().isTransaction).toBe(false);
  });

  it('knows of no mission that waits for a mail', () => {
    expect(store.ofLiveMission(1)).toBe(false);
  });
});

describe('whether quail runs', () => {
  const settings = (text: string) => writeFileSync(configPath(), text);
  const ON = '[assistant]\non = true\n';
  beforeEach(() => settings(ON));

  it('is no without the row that says so', () => {
    expect(readState()).toEqual({ running: false });
    store.startRunning(NOW);
    expect(readState()).toEqual({ running: true });
    exec("UPDATE assistant_state SET name = 'x'");
    expect(readState().running).toBe(false);
  });

  it.each(['', '[assistant]\non = false\n', '[assistant]\non = "yes"\n', 'assistant = true\n', '[assistant\n'])(
    'is no with these settings, read anew each time: %j',
    (text) => {
      store.startRunning(NOW);
      expect(readState().running).toBe(true);
      settings(text);
      expect(readState()).toEqual({ running: false });
    },
  );

  it('is no without settings', () => {
    store.startRunning(NOW);
    rmSync(configPath());
    expect(readState()).toEqual({ running: false });
  });

  it('says since when it is paused, and until when', () => {
    expect(store.stopRunning(NOW)).toBe(false); // never started: a pause that ends must not start it
    expect(readState()).toEqual({ running: false });
    store.startRunning(NOW);
    expect(store.stopRunning(NOW + 1, NOW + HOUR)).toBe(true);
    expect(readState()).toEqual({ running: false, paused: { since: NOW + 1, until: NOW + HOUR } });
    expect(store.stopRunning(NOW + 2)).toBe(true);
    expect(readState()).toEqual({ running: false, paused: { since: NOW + 1 } });
    store.startRunning(NOW + 3);
    expect(readState()).toEqual({ running: true });
  });

  it('is yes again when a pause with an end is over, and not a moment before', () => {
    store.startRunning(NOW);
    expect(store.endPause(NOW)).toBe(false);
    store.stopRunning(NOW, NOW + HOUR);
    expect(store.endPause(NOW + HOUR - 1)).toBe(false);
    expect(readState().running).toBe(false);
    expect(store.endPause(NOW + HOUR)).toBe(true);
    expect(readState()).toEqual({ running: true });
  });

  it('is still yes when the pause can’t be written, rather than no with nothing that says why', () => {
    store.startRunning(NOW);
    refuse('assistant_state', "new.name = 'paused'");
    expect(() => store.stopRunning(NOW)).toThrow('no room');
    expect(readState()).toEqual({ running: true });
  });

  it('is still no, and says why, when what says yes can’t be written', () => {
    store.startRunning(NOW);
    store.stopRunning(NOW);
    store.putStateRow('replaced', '1', NOW);
    refuse('assistant_state', "new.name = 'running'");
    expect(() => store.startRunning(NOW)).toThrow('no room');
    expect(readState()).toEqual({ running: false, paused: { since: NOW }, replaced: NOW });
  });

  it('lets nobody set a longer pause between the look at the old one and its end', () => {
    store.startRunning(NOW);
    store.stopRunning(NOW, NOW + HOUR);
    const other = new DatabaseSync(dbPath(), { timeout: 0 });
    const longer = vi.fn(() => other.exec("UPDATE assistant_state SET value = '{}' WHERE name = 'paused'"));
    justAfter('FROM assistant_state', () => expect(longer).toThrow(/locked/));
    expect(store.endPause(NOW + HOUR)).toBe(true);
    expect(longer).toHaveBeenCalled();
    other.close();
  });

  it('stays no without the owner after a pause with no end, one that can’t be read, and new records', () => {
    expect(store.endPause(NOW)).toBe(false);
    store.startRunning(NOW);
    store.stopRunning(NOW);
    expect(store.endPause(NOW + 99 * DAY)).toBe(false);
    for (const value of DAMAGED.concat('{"since":1,"until":"2"}', '{"until":1}')) {
      exec("DELETE FROM assistant_state WHERE name = 'paused'");
      insert('assistant_state', { name: 'paused', value, changed: 1 });
      expect(store.endPause(NOW), value).toBe(false);
      expect(readState(), value).toEqual({ running: false });
    }
    exec("DELETE FROM assistant_state WHERE name = 'paused'");
    insert('assistant_state', { name: 'paused', value: `{"since":1,"until":2}`, changed: 1 });
    store.putStateRow('replaced', '1', NOW);
    expect(store.endPause(NOW)).toBe(false);
    expect(readState()).toEqual({ running: false, paused: { since: 1, until: 2 }, replaced: NOW });
    store.startRunning(NOW);
    expect(readState()).toEqual({ running: true });
    expect(all('SELECT name FROM assistant_state')).toEqual([{ name: 'running' }]);
  });

  it('is not written by what writes the other rows', () => {
    for (const name of ['running', 'paused']) expect(() => store.putStateRow(name, '1', NOW)).toThrow(name);
    store.putStateRow('seen_day', 'a', NOW);
    store.putStateRow('seen_day', 'b', NOW + 1);
    expect(store.stateRows(['seen_day', 'else'])).toEqual(new Map([['seen_day', { value: 'b', changed: NOW + 1 }]]));
    store.dropStateRow('seen_day');
    expect(store.stateRows(['seen_day']).size).toBe(0);
  });

  it('is told to those who listen, once for each change, until they stop', () => {
    vi.useFakeTimers();
    const heard: unknown[] = [];
    const stop = onState((state) => heard.push(state));
    vi.advanceTimersByTime(5000);
    expect(heard).toEqual([]);
    store.startRunning(NOW);
    vi.advanceTimersByTime(3000);
    expect(heard).toEqual([{ running: true }]);
    settings('');
    vi.advanceTimersByTime(1000);
    expect(heard).toEqual([{ running: true }, { running: false }]);
    stop();
    settings(ON);
    vi.advanceTimersByTime(5000);
    expect(heard).toHaveLength(2);
  });

  it('is no to those who listen when the database can’t be read', () => {
    vi.useFakeTimers();
    store.startRunning(NOW);
    const heard: unknown[] = [];
    const stop = onState((state) => heard.push(state));
    exec('ALTER TABLE assistant_state RENAME TO gone');
    vi.advanceTimersByTime(1000);
    expect(heard).toEqual([{ running: false }]);
    stop();
  });
});

describe('what records', () => {
  it('is said until it is taken back, or was not said again for a minute and a half', () => {
    vi.useFakeTimers({ now: NOW });
    expect(recordingNow()).toEqual([]);
    noteRecording('live', true);
    noteRecording('screen', true);
    expect(recordingNow()).toEqual(['screen', 'live']);
    noteRecording('live', false);
    vi.setSystemTime(NOW + 80_000);
    expect(recordingNow()).toEqual(['screen']);
    noteRecording('screen', true);
    vi.setSystemTime(NOW + 169_999);
    expect(recordingNow()).toEqual(['screen']);
    vi.setSystemTime(NOW + 170_000);
    expect(recordingNow()).toEqual([]);
    vi.setSystemTime(NOW - HOUR); // the clock was set back
    expect(recordingNow()).toEqual([]);
  });
});

describe('looking things up', () => {
  /** Small by nature: a handful of runners, and the open to-dos, which every chat reads whole today too. */
  const READ_WHOLE = ['inbox_readers', 't'];
  /** What a statement counted itself, and reads again: one row, and ten. */
  const OWN_ROWS = ['bad', 'lately'];
  const planOf = (sql: string) => all(`EXPLAIN QUERY PLAN ${sql}`).map((step) => String(step.detail));

  it.each(STATEMENTS)('%s reads no table from end to end', (_name, sql) => {
    const scanned = planOf(sql).filter((step) => step.startsWith('SCAN') && !/VIRTUAL TABLE|CONSTANT ROW/.test(step));
    const names = scanned.map((step) => step.split(' ')[1] ?? '');
    expect(names.filter((name) => !READ_WHOLE.includes(name) && !OWN_ROWS.includes(name))).toEqual([]);
  });

  it('goes by what there is least of: a day, a cause, a place, a matter', () => {
    const KEY = 'INTEGER PRIMARY KEY';
    const by: Record<string, string> = {
      YES: KEY,
      CLAIM: KEY,
      END: KEY,
      HOLD_AGAIN: KEY,
      WITHDRAW: KEY,
      USED: 'INDEX effects_unasked (decided>?)',
      STOPPED: 'INDEX effects_record (kind=? AND scope=? AND changed>?)',
      TALLY: 'INDEX effects_record (kind=? AND scope=?)',
      EARLIER: 'INDEX effects_cause (cause=?)',
      DUE_JOB: 'INDEX jobs_ref (runner=? AND ref=?)',
      NEXT_JOB: 'INDEX jobs_state (state=? AND due<?)',
      CUT_OFF: 'INDEX jobs_state (state=?)',
      END_GRANTS: 'INDEX grants_live (kind=? AND scope=?)',
      CURSOR_ON: 'SEARCH inbox',
      CURSORS_OFF: 'SCAN inbox_readers',
      TODOS_FOR_CHAT: `SEARCH e USING ${KEY}`,
      WAKE: '',
      OFFERABLE: 'SEARCH effects USING INDEX effects_state (state=?)',
      ANSWERED: 'INDEX effects_record (kind=? AND scope=? AND changed>?)',
      HELD_TO_NEW: 'INDEX effects_grant (grant_id=?)',
      TAKEN_BACK: 'INDEX effects_record (kind=? AND scope=?)',
      TURN_DOWN: KEY,
      STOP: KEY,
      SEND_NOW: KEY,
      UNDONE: KEY,
      WRONG: KEY,
      ASKS_BECAUSE: KEY,
      REPLY: KEY,
      PUT_OFF: '',
      SEE: 'INDEX sqlite_autoindex_seen_1 (what=? AND external=? AND data=?)',
    };
    expect(STATEMENTS.map(([name]) => name).sort()).toEqual(Object.keys(by).sort());
    for (const [name, sql] of STATEMENTS) expect(planOf(sql).join('\n'), name).toContain(by[name]);
  });
});

/** Another quail on the same database: runs one statement or function for each of `each`, all from the time `at`. */
const OTHER_QUAIL = `
  import { createInterface } from 'node:readline';
  import * as store from './src/store/assistant';
  import { getDb } from './src/store/db';
  const once = (name, o) => {
    try {
      if (typeof store[name] === 'function') return store[name](...o) ?? true;
      const statement = getDb().prepare(store[name]);
      return store[name].includes('RETURNING') ? (statement.get(o) ?? null) : statement.run(o).changes;
    } catch (e) {
      return e.message;
    }
  };
  createInterface({ input: process.stdin }).on('line', (line) => {
    const { name, each, at } = JSON.parse(line);
    getDb();
    while (Date.now() < at);
    console.log(JSON.stringify(each.map((o) => once(name, o))));
  });
`;

describe('two quails at once', { timeout: 30_000 }, () => {
  const bundle = join(realTempDir('assistant-bundle'), 'quail.mjs');
  let started: ChildProcessWithoutNullStreams[] = [];
  beforeAll(async () => {
    await build({
      stdin: { contents: OTHER_QUAIL, resolveDir: resolve(import.meta.dirname, '..'), loader: 'ts' },
      outfile: bundle,
      bundle: true,
      platform: 'node',
      format: 'esm',
      target: 'node22',
      logLevel: 'error',
    });
  }, 60_000);
  const stopAll = () => {
    for (const child of started) child.kill('SIGKILL');
    started = [];
  };
  afterEach(stopAll);
  afterAll(stopAll);

  /** Starts one, which ends with this process: its input closes then. */
  function otherQuail() {
    const child = spawn(process.execPath, [bundle], { env: process.env as Record<string, string> });
    started.push(child);
    child.stderr.pipe(process.stderr);
    const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
    return async (name: keyof typeof store, each: unknown[], at = 0): Promise<unknown[]> => {
      child.stdin.write(`${JSON.stringify({ name, each, at })}\n`);
      return JSON.parse((await lines.next()).value ?? '[]');
    };
  }

  /** What two others got for the same list, begun at the same moment. */
  async function race(name: keyof typeof store, each: unknown[], [one, two] = [otherQuail(), otherQuail()]) {
    getDb();
    await Promise.all([one('ofLiveMission', [[1]]), two('ofLiveMission', [[1]])]); // both have it open
    const at = Date.now() + 30;
    return Promise.all([one(name, each, at), two(name, each, at)]);
  }
  const ROWS = 60;
  const many = <T>(make: (i: number) => T): T[] => Array.from({ length: ROWS }, (_, i) => make(i));
  const oneEach = many(() => 1);
  const added = ([a, b]: unknown[][]) => a?.map((n, i) => Number(n) + Number(b?.[i]));

  it('count one yes, and one claim', async () => {
    const ids = many(() => addEffect());
    const quails: [ReturnType<typeof otherQuail>, ReturnType<typeof otherQuail>] = [otherQuail(), otherQuail()];
    const yeses = ids.map((id) => ({ id, digest: digest(id), on: 'web', now: NOW }));
    expect(added(await race('YES', yeses, quails))).toEqual(oneEach);
    const claims = await race(
      'CLAIM',
      ids.map((id) => ({ id, now: NOW })),
      quails,
    );
    expect(added(claims)).toEqual(oneEach);
    const ends = ids.map((id) => ({ id, state: 'done', receipt: null, why: null, now: NOW }));
    expect(added(await race('END', ends, quails))).toEqual(oneEach);
  });

  it('take a row back or act on it, never both', async () => {
    const ids = many(() => addEffect({ state: 'held', due: NOW, decided_by: 'owner' }));
    const [one, two] = [otherQuail(), otherQuail()];
    getDb();
    await Promise.all([one('ofLiveMission', [[1]]), two('ofLiveMission', [[1]])]);
    const at = Date.now() + 30;
    const [claimed, back] = await Promise.all([
      one(
        'CLAIM',
        ids.map((id) => ({ id, now: NOW })),
        at,
      ),
      two(
        'withdraw',
        ids.map((id) => [id, 'Dropped.', NOW]),
        at,
      ),
    ]);
    expect(added([claimed, back])).toEqual(oneEach);
    expect(all("SELECT external FROM inbox WHERE rev = 'expired'")).toHaveLength(back.filter(Boolean).length);
  });

  it('see each other’s pause and each other’s end of a standing yes in the claim', async () => {
    const other = otherQuail();
    const g = grant();
    store.startRunning(NOW);
    const ids = [heldBy(g), heldBy(g), heldBy(g)];
    const claimed = async () => (await other('CLAIM', [{ id: ids.pop(), now: NOW }]))[0];
    expect(await claimed()).toBe(1);
    store.stopRunning(NOW);
    expect(await claimed()).toBe(0);
    store.startRunning(NOW);
    await other('END_GRANTS', [{ kind: 'mail.send', scope: `to:${ANA}`, now: NOW, why: 'wrong' }]);
    expect(claim(ids[0] ?? 0)).toBe(0);
  });

  it('make one job of all that woke it, and take each job once', async () => {
    const quails: [ReturnType<typeof otherQuail>, ReturnType<typeof otherQuail>] = [otherQuail(), otherQuail()];
    await race(
      'wake',
      many((i) => ['missions', 'm', { due: NOW, inbox: i }, NOW]),
      quails,
    );
    const [job] = all('SELECT * FROM jobs').map(store.parseJob);
    expect(job?.woke).toHaveLength(2 * ROWS);
    expect(
      added(
        await race(
          'DUE_JOB',
          many((i) => ({ runner: 'nudges', ref: `n${i}`, now: NOW })),
          quails,
        ),
      ),
    ).toEqual(oneEach);
    const ask = { now: NOW, runners: '["missions","nudges"]', free: '["missions","nudges"]', idle: 0 };
    const taken = (
      await race(
        'NEXT_JOB',
        many(() => ask),
        quails,
      )
    )
      .flat()
      .filter((row) => row !== null);
    expect(new Set(taken.map((row) => (row as { id: number }).id)).size).toBe(ROWS + 1);
    expect(taken).toHaveLength(ROWS + 1);
  });

  it('write one card for one act', async () => {
    const [draft, o] = [
      { kind: 'mail.send', scope: `to:${ANA}`, recipients: [ANA], shown: { title: 'Send', rows: [] } },
      { tool: 'mail', args: {}, cause: 'j', control: FROM_ANA, content: FROM_ANA, model: 'm', origin: 'mission' },
    ];
    const each = many((i) => [draft, { ...o, args: { i }, key: `k${i}`, state: 'waiting' }, NOW]);
    const [one, two] = await race('proposeRow', each);
    const written = one?.map((row, i) => [row, two?.[i]].filter((x) => typeof x === 'object').length);
    expect(written).toEqual(oneEach);
    expect(all('SELECT id FROM effects')).toHaveLength(ROWS);
  });
});
