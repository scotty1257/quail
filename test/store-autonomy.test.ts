import { join } from 'node:path';
import type { SQLInputValue } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { EffectDraft } from '../src/autonomy/effect';
import { type Label, labelInChat, OWNER_SAID, UNLABELLED } from '../src/autonomy/label';
import type { GrantDraft } from '../src/autonomy/offer';
import { asksAbout, enough, RECORD } from '../src/autonomy/record';
import { gatedKinds } from '../src/llm/share';
import * as store from '../src/store/assistant';
import { closeDb, getDb } from '../src/store/db';
import { realTempDir } from './helpers';

/*
 * What the desk asks of the assistant's tables, on a real file: what may be offered, what a new or an ended standing yes
 * does to the rows of the old one, how often the owner took something back, and the numbers a look-up shows.
 */

const NOW = Date.UTC(2026, 11, 27, 12);
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const ANA = 'ana@example.com';
const TO_ANA = `to:${ANA}`;
const FROM_ANA: Label = { writers: [`mail:${ANA}`], holds: { mail: [ANA] } };

type Row = Record<string, SQLInputValue>;

beforeEach(() => vi.stubEnv('QUAIL_DB', join(realTempDir('autonomy'), 'quail.db')));
afterEach(() => {
  closeDb();
  vi.unstubAllEnvs();
});

const exec = (sql: string) => getDb().exec(sql);
const changes = (sql: string, o: Row): number => Number(getDb().prepare(sql).run(o).changes);
const get = (sql: string, o: Row = {}) => getDb().prepare(sql).get(o);
const all = (sql: string, o: Row = {}) => getDb().prepare(sql).all(o);

function insert(table: string, row: Row): number {
  const names = Object.keys(row);
  const sql = `INSERT INTO ${table} (${names}) VALUES (${names.map((name) => `:${name}`)})`;
  return Number(getDb().prepare(sql).run(row).lastInsertRowid);
}

let count = 0;
/** A row of `effects`: a mail to Ana that quail proposed and the owner said yes to, unless `o` says otherwise. */
function addEffect(o: Row = {}): number {
  count++;
  return insert('effects', {
    key: `key ${count}`,
    cause: `job:${count}`,
    kind: 'mail.send',
    scope: TO_ANA,
    recipients: JSON.stringify([ANA]),
    tool: 'mail',
    args: '{}',
    digest: `digest ${count}`,
    shown: '{"title":"Send a mail to Ana","rows":[]}',
    control: JSON.stringify(FROM_ANA),
    content: JSON.stringify(FROM_ANA),
    model: 'ornith',
    origin: 'initiative',
    made: NOW,
    expires: NOW + DAY,
    state: 'done',
    decided: NOW,
    decided_by: 'owner',
    changed: NOW,
    ...o,
  });
}
const effect = (id: number) => get('SELECT * FROM effects WHERE id = :id', { id });

const GRANT: GrantDraft = {
  kind: 'mail.send',
  scope: TO_ANA,
  from: [`mail:${ANA}`],
  mayTell: [],
  mission: null,
  perDay: 3,
  expires: NOW + 90 * DAY,
};
const grant = (o: Partial<GrantDraft> = {}) =>
  store.addGrant({ ...GRANT, ...o }, { said: 'Answer Ana by itself.', on: 'desktop', now: NOW });
const endGrant = (id: number) => exec(`UPDATE grants SET ended = ${NOW} WHERE id = ${id}`);

describe('what may be offered', () => {
  const offers = (now = NOW) => all(store.OFFERABLE, { now }).map((row) => row.scope);

  it('is a place with a card of quail’s own, newest first, with the row the offer is made from', () => {
    addEffect({ decided: NOW - DAY });
    const last = addEffect();
    const newer = addEffect({ scope: 'to:bob@example.com' });
    expect(all(store.OFFERABLE, { now: NOW })).toEqual([
      { kind: 'mail.send', scope: 'to:bob@example.com', effect: newer },
      { kind: 'mail.send', scope: TO_ANA, effect: last },
    ]);
  });

  it('is nothing from a chat alone, though the owner’s yeses in chats count', () => {
    addEffect({ origin: 'chat' });
    addEffect({ origin: 'live', decided: NOW - DAY });
    expect(offers()).toEqual([]);
    addEffect();
    expect(offers()).toEqual([TO_ANA]);
    expect(enough(store.tally({ kind: 'mail.send', scope: TO_ANA, by: 'owner' }), RECORD.offer)).toBe(true);
  });

  it('is nothing the owner said no to, that a mission did, that a standing yes let through, or of a month ago', () => {
    const g = grant({ scope: 'to:else' });
    addEffect({ state: 'declined' });
    addEffect({ scope: 'mission', mission: 'm1', origin: 'mission' });
    addEffect({ scope: 'by itself', decided_by: 'grant', grant_id: g });
    addEffect({ scope: 'by rule', decided_by: 'rule' });
    addEffect({ scope: 'old', decided: NOW - 30 * DAY });
    expect(offers()).toEqual([]);
  });

  it('is nothing while a standing yes is in force there; one of another place, kind or a mission is none', () => {
    addEffect();
    grant({ kind: 'message.send' });
    grant({ scope: 'to:else' });
    grant({ mission: 'm1' });
    expect(offers()).toEqual([TO_ANA]);
    const g = grant({ expires: NOW + DAY });
    expect(offers()).toEqual([]);
    expect(offers(NOW + DAY)).toEqual([TO_ANA]); // its time is up
    endGrant(g);
    expect(offers()).toEqual([TO_ANA]);
  });

  it('is nothing until the "Not now" of the owner is over', () => {
    addEffect();
    addEffect({ scope: 'to:bob@example.com' });
    insert('offer_answers', { kind: 'mail.send', scope: TO_ANA, until: NOW + DAY, changed: NOW });
    insert('offer_answers', { kind: 'message.send', scope: 'to:bob@example.com', until: NOW + DAY, changed: NOW });
    expect(offers()).toEqual(['to:bob@example.com']);
    expect(offers(NOW + DAY)).toEqual(['to:bob@example.com', TO_ANA]);
  });
});

describe('what the owner answered at a place', () => {
  const answered = () => all(`${store.ANSWERED} ORDER BY id`, { kind: 'mail.send', scope: TO_ANA, now: NOW });

  it('is each yes and each no to what quail proposed in a month', () => {
    const ids = ['done', 'failed', 'unknown', 'undone'].map((state) => addEffect({ state }));
    ids.push(addEffect({ state: 'declined', decided_by: null, decided: null }));
    expect(answered().map((row) => row.id)).toEqual(ids);
    expect(store.parseEffect(answered()[0])).toMatchObject({ kind: 'mail.send', recipients: [ANA], control: FROM_ANA });
  });

  it('is not what still waits, lapsed or went out by itself, nor what stands in a chat, elsewhere or long ago', () => {
    for (const state of ['waiting', 'expired', 'edited', 'held', 'stopped']) addEffect({ state });
    addEffect({ decided_by: 'grant', grant_id: 1 });
    addEffect({ decided_by: 'rule' });
    addEffect({ origin: 'chat' });
    addEffect({ origin: 'live', state: 'declined' });
    addEffect({ scope: 'to:else' });
    addEffect({ kind: 'message.send' });
    addEffect({ changed: NOW - 30 * DAY });
    expect(answered()).toEqual([]);
  });
});

describe('a standing yes that takes the place of another', () => {
  it('has what was held under the old one, and goes on with it', () => {
    store.startRunning(NOW);
    const old = grant();
    const held = addEffect({ state: 'held', decided_by: 'grant', grant_id: old, due: NOW });
    const done = addEffect({ decided_by: 'grant', grant_id: old });
    const other = addEffect({ state: 'held', decided_by: 'grant', grant_id: 99, due: NOW });
    endGrant(old);
    const claim = () => changes(store.CLAIM, { id: held, now: NOW });
    expect(claim()).toBe(0);
    const next = grant({ mayTell: ['calendar'] });
    expect(changes(store.HELD_TO_NEW, { old, new: next })).toBe(1);
    expect([held, done, other].map((id) => effect(id)?.grant_id)).toEqual([next, old, 99]);
    expect(claim()).toBe(1);
  });

  // widened() adds nothing of a yes that is not in force, so the new one may allow less than what is held needs.
  it.each<[string, SQLInputValue]>([
    ['expires', NOW],
    ['expires', 'soon'],
    ['per_day', 'many'],
    ['reads_from', '['],
    ['may_tell', '['],
  ])('has nothing of one that was not in force when it was made, its %s being %j', (column, value) => {
    store.startRunning(NOW);
    const old = grant({ mayTell: ['calendar'] });
    const held = addEffect({ state: 'held', decided_by: 'grant', grant_id: old, due: NOW });
    changes(`UPDATE grants SET ${column} = :value`, { value });
    expect(store.readGrants(NOW)).toEqual([]);
    const claim = () => changes(store.CLAIM, { id: held, now: NOW });
    expect(claim()).toBe(0);
    endGrant(old);
    expect(changes(store.HELD_TO_NEW, { old, new: grant() })).toBe(0);
    expect(claim()).toBe(0);
  });

  it('goes on with what was used of the day, or it would do more than its sentence says', () => {
    const used = (id: number) => store.worldNow(NOW).used(id);
    const old = grant();
    for (const mission of [null, 'm1', null]) addEffect({ decided_by: 'grant', grant_id: old, mission });
    endGrant(old);
    const next = grant({ mayTell: ['calendar'] });
    addEffect({ decided_by: 'grant', grant_id: next });
    expect(used(next)).toBe(4);
    const others = [{ mission: 'm1' }, { scope: 'to:else' }, { kind: 'message.send' }];
    expect(others.map((o) => used(grant(o)))).toEqual([0, 0, 0]);
  });

  it('ends with all others there when the owner says that one was wrong, and an old ending stays as it was', () => {
    const old = grant();
    endGrant(old);
    grant();
    grant({ mission: 'm1' });
    const other = grant({ scope: 'to:else' });
    const why = 'You said one was wrong.';
    expect(changes(store.END_GRANTS, { kind: 'mail.send', scope: TO_ANA, now: NOW + 5, why })).toBe(2);
    expect(store.readGrants(NOW).map((g) => g.id)).toEqual([other]);
    expect(get(`SELECT ended, ended_why FROM grants WHERE id = ${old}`)).toEqual({ ended: NOW, ended_why: null });
  });
});

describe('how often the owner took something back', () => {
  let runs = 0;
  const did = (state: string, o: Row = {}) => {
    const byItself = { decided_by: 'grant', grant_id: 1, run: `run ${++runs}`, decided: NOW + runs };
    return addEffect({ kind: 'reminder.add', scope: 'list:Quail', state, ...byItself, ...o });
  };
  const takenBack = (since = 0) => {
    const row = get(store.TAKEN_BACK, { kind: 'reminder.add', scope: 'list:Quail', since });
    return { runs: Number(row?.runs), back: Number(row?.back) };
  };

  it('is counted in runs, so that Undo all 4 is one judgement', () => {
    expect(takenBack()).toEqual({ runs: 0, back: 0 });
    for (let i = 0; i < 4; i++) did('undone', { run: 'one' });
    did('done', { run: 'one' });
    expect(takenBack()).toEqual({ runs: 1, back: 1 });
    expect(asksAbout(takenBack())).toBe(false);
  });

  it('takes a thing no run made as one of its own', () => {
    for (let i = 0; i < 3; i++) did('undone', { run: null });
    expect(takenBack()).toEqual({ runs: 3, back: 3 });
    expect(asksAbout(takenBack())).toBe(true);
  });

  it('is of the last ten, of what quail did there by itself, and since the owner said Go on', () => {
    for (let i = 0; i < 3; i++) did('undone');
    const goOn = NOW + runs;
    did('undone', { decided_by: 'owner' });
    did('undone', { scope: 'list:else' });
    did('undone', { kind: 'reminder.done' });
    did('stopped');
    expect(takenBack()).toEqual({ runs: 3, back: 3 });
    expect(takenBack(goOn)).toEqual({ runs: 0, back: 0 });
    for (let i = 0; i < 8; i++) did('done');
    expect(takenBack()).toEqual({ runs: 10, back: 2 });
  });

  // Runs have random ids, so the order of their names says nothing about when they were.
  it.each([
    ['a', 'z'],
    ['z', 'a'],
  ])('is of the last ten by time, whatever the runs are called: first %s, then %s', (before, after) => {
    for (let i = 0; i < 3; i++) did('undone', { run: `${before}${i}` });
    for (let i = 0; i < 9; i++) did('done', { run: `${after}${i}` });
    expect(takenBack()).toEqual({ runs: 10, back: 1 });
  });
});

describe('a mail at a set time', () => {
  it('waits for it though the owner said yes, for a week after it, and can’t be given another', () => {
    const at = NOW + 20 * HOUR;
    const draft: EffectDraft = {
      kind: 'mail.send',
      scope: TO_ANA,
      recipients: [ANA],
      shown: { title: 'Send a mail to Ana', rows: [] },
      notBefore: at,
    };
    const from = {
      tool: 'mail',
      args: {},
      key: 'set',
      cause: 'job:set',
      model: 'ornith',
      origin: 'initiative',
    } as const;
    const said = { control: OWNER_SAID, content: OWNER_SAID };
    const { id, digest, expires } = store.proposeRow(draft, { ...from, ...said, state: 'waiting' }, NOW);
    expect(expires).toBe(at + 7 * DAY);
    expect(changes(store.YES, { id, digest, on: 'desktop', now: NOW })).toBe(1);
    expect(changes(store.CLAIM, { id, now: at - 1 })).toBe(0);
    expect(() => exec('UPDATE effects SET not_before = 1')).toThrow(/frozen/);
    expect(changes(store.CLAIM, { id, now: at })).toBe(1);
  });
});

describe('what a look-up showed', () => {
  const dentist: store.Seen = {
    what: 'event',
    external: 'A1',
    label: { writers: ['event:praxis@example.com'], holds: { calendar: [] } },
    data: {
      title: 'Dentist',
      calendar: 'Home',
      start: '2026-12-31 14:00:00',
      end: '2026-12-31 14:45:00',
      allDay: false,
      repeats: false,
      guests: 0,
      canChange: true,
    },
  };
  const passport: store.Seen = {
    what: 'reminder',
    external: 'A1',
    label: OWNER_SAID,
    data: { title: 'Renew the passport', list: 'Quail', due: null },
  };

  it('is found by its number, as what it is', () => {
    const [event, reminder] = store.see([dentist, passport], NOW);
    expect(event).not.toBe(reminder);
    expect(store.seen(event, 'event')).toEqual(dentist);
    expect(store.seen(reminder, 'reminder')).toEqual(passport);
    expect(store.seen(event, 'reminder')).toBeUndefined();
    expect(store.seen(99, 'event')).toBeUndefined();
    expect(store.seen(event + 0.5, 'event')).toBeUndefined();
  });

  it('keeps its number while nothing about it changes, and gets another when something does', () => {
    const [id] = store.see([dentist], NOW);
    const { title, ...rest } = dentist.data;
    expect(store.see([{ ...dentist, data: { ...rest, title } }], NOW + 5)).toEqual([id]); // in another order
    expect(get('SELECT at FROM seen')).toEqual({ at: NOW + 5 });
    const [moved] = store.see([{ ...dentist, data: { ...dentist.data, start: '2026-12-31 15:00:00' } }], NOW);
    expect(moved).not.toBe(id);
    expect(store.seen(id, 'event')).toEqual(dentist); // a card made from it still says what quail saw
    expect(store.see([dentist, dentist], NOW)).toEqual([id, id]);
  });

  it('has whose words are in it as the last look found it', () => {
    const [id] = store.see([dentist], NOW);
    store.see([{ ...dentist, label: UNLABELLED }], NOW);
    expect(store.seen(id, 'event')?.label).toEqual(UNLABELLED);
  });

  // The model has to say the number, and a small model copies "#12" better than "#48211".
  it('gets small numbers, however often quail looks', () => {
    for (let i = 0; i < 50; i++) store.see([dentist, passport], NOW + i);
    expect(store.see([{ ...passport, external: 'A2' }], NOW)).toEqual([3]);
  });

  it('is all kept, or nothing', () => {
    exec(
      `CREATE TRIGGER refused BEFORE INSERT ON seen WHEN new.what = 'reminder' BEGIN SELECT RAISE(ABORT, 'no room'); END`,
    );
    expect(() => store.see([dentist, passport], NOW)).toThrow('no room');
    expect(all('SELECT * FROM seen')).toEqual([]);
    expect(store.see([], NOW)).toEqual([]);
  });

  it.each(['', '{', 'null', '[]', '{}', JSON.stringify({ ...dentist.data, guests: 'two' })])(
    'is nothing when its row can’t be read any more: %j',
    (data) => {
      const [id] = store.see([dentist], NOW);
      changes('UPDATE seen SET data = :data', { data });
      expect(store.seen(id, 'event')).toBeUndefined();
    },
  );

  it('is of nobody known and holds every kind when its label can’t be read, since a chat is told of it', () => {
    const [id] = store.see([dentist], NOW);
    exec("UPDATE seen SET label = '{'");
    const found = store.seen(id, 'event');
    expect(found).toEqual({ ...dentist, label: labelInChat('{') });
    expect(gatedKinds(found?.label as Label)).toContain('mail');
  });
});
