import { chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { EffectDraft, EffectState } from '../src/autonomy/effect';
import { checkEpoch, checkEpochOnce, noteSent, startEpoch } from '../src/autonomy/epoch';
import { KINDS, type Kind } from '../src/autonomy/kinds';
import { OWNER_SAID } from '../src/autonomy/label';
import { NUMBERS } from '../src/autonomy/numbers';
import { runEffect } from '../src/autonomy/run';
import { configDir, dbPath, epochPath } from '../src/paths';
import * as store from '../src/store/assistant';
import { closeDb, getDb, inTransaction } from '../src/store/db';
import { type Acting, noStandIns, standIn } from './fakes/performers';
import { realTempDir } from './helpers';

vi.mock('../src/autonomy/perform', async (real) => (await import('./fakes/performers')).withStandIns(await real()));
vi.mock('node:fs', async (real) => {
  const fs = await real<typeof import('node:fs')>();
  return { ...fs, writeFileSync: vi.fn(fs.writeFileSync) };
});

/**
 * What quail does when its database is another one than the last time (I20): a new one in the place of a damaged one, or
 * an older copy the owner put back. Neither may read as "nothing was sent yet".
 */

const NOW = Date.UTC(2026, 11, 28, 9);
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const ANA = 'ana@example.com';

beforeEach(() => {
  vi.stubEnv('QUAIL_DB', join(realTempDir('epoch'), 'quail.db'));
  vi.stubEnv('QUAIL_CONFIG_DIR', join(realTempDir('epoch-config'), 'quail'));
  vi.useFakeTimers({ toFake: ['Date'], now: NOW });
});
afterEach(() => {
  closeDb();
  noStandIns();
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

const inFile = () => JSON.parse(readFileSync(epochPath(), 'utf8'));
const inDatabase = () => store.stateRows(['epoch']).get('epoch')?.value;
const row = (id: number) => getDb().prepare('SELECT * FROM effects WHERE id = ?').get(id);
/** Has a row go through these states, as others than runEffect() have it do. */
function move(id: number, ...states: EffectState[]): void {
  for (const state of states) getDb().prepare('UPDATE effects SET state = ? WHERE id = ?').run(state, id);
}

const DRAFT: EffectDraft = {
  kind: 'mail.send',
  scope: `to:${ANA}`,
  recipients: [ANA],
  shown: { title: 'Send a mail to Ana', rows: [{ label: 'To', value: ANA }] },
};

let count = 0;
/** A mail to Ana the owner said yes to `ago` ms ago, or one that a standing yes let through. Gives its id. */
function held(o: { ago?: number; draft?: Partial<EffectDraft>; grant?: number } = {}): number {
  count++;
  const decided = NOW - (o.ago ?? 0);
  const by = o.grant === undefined ? ({ by: 'owner' } as const) : ({ by: 'grant', grant: o.grant } as const);
  return store.proposeRow(
    { ...DRAFT, ...o.draft },
    {
      tool: 'mail',
      args: { text: `mail ${count}` },
      key: `key ${count}`,
      cause: `chat:${count}`,
      control: OWNER_SAID,
      content: OWNER_SAID,
      model: 'ornith',
      origin: 'chat',
      state: 'held',
      due: decided,
      ...by,
    },
    decided,
  ).id;
}
const run = (id: number) => runEffect(id, { now: Date.now, signal: new AbortController().signal });

const mayAnswerAna = () =>
  store.addGrant(
    {
      kind: 'mail.send',
      scope: `to:${ANA}`,
      from: [],
      mayTell: [],
      mission: null,
      perDay: 3,
      expires: NOW + 90 * DAY,
    },
    { said: 'Answer Ana by itself.', on: 'desktop', now: NOW },
  );

/** Puts the database as it is now aside. Gives what puts it back, as the owner does with a backup. */
function backup(): () => void {
  closeDb(); // which folds the log into the file
  const copy = `${dbPath()}.copy`;
  copyFileSync(dbPath(), copy);
  return () => {
    closeDb();
    copyFileSync(copy, dbPath());
  };
}
function loseTheDatabase(): void {
  closeDb();
  for (const end of ['', '-wal', '-shm']) rmSync(dbPath() + end, { force: true });
}

/** That quail does nothing by itself any more, and says why, and since when. */
function expectReplaced(since = NOW): void {
  expect(store.savedState()).toEqual({ running: false, paused: undefined, replaced: since });
  expect(store.readGrants(NOW)).toEqual([]);
}

describe('the mark in the database and beside the settings', () => {
  it('is written in both the first time, in a file nobody else can read', () => {
    expect(checkEpoch()).toBe('new');
    expect(inFile()).toEqual({ epoch: inDatabase(), sent: 0, times: 0 });
    expect(inFile().epoch).toMatch(/^[0-9a-f-]{36}$/);
    expect(statSync(epochPath()).mode & 0o777).toBe(0o600);
    expect(checkEpoch()).toBe('same');
    expect(store.savedState()).toEqual({ running: false });
  });

  it('is on the disk itself before it takes the place of the last one', () => {
    checkEpoch();
    noteSent(3);
    const written = vi.mocked(writeFileSync).mock.calls.filter(([path]) => String(path).startsWith(configDir()));
    expect(written.map(([, text]) => JSON.parse(String(text)).sent)).toEqual([0, 3]);
    for (const [, , how] of written) expect(how).toMatchObject({ flush: true });
  });

  it('is written beside the settings again when only that one is gone, with what the database knows was sent', async () => {
    standIn('mail.send');
    store.startRunning(NOW);
    mayAnswerAna();
    await run(held());
    const second = held();
    await run(second);
    held();
    const notSent: EffectState[][] = [
      ['waiting'],
      ['stopped'],
      ['expired'],
      ['waiting', 'declined'],
      ['waiting', 'edited'],
    ];
    for (const states of notSent) move(held(), ...states);
    const epoch = inDatabase();
    rmSync(epochPath());
    expect(checkEpoch()).toBe('same');
    expect(inFile()).toEqual({ epoch, sent: second, times: 2 });
    expect(store.savedState().running).toBe(true);
    expect(store.readGrants(NOW)).toHaveLength(1);
  });

  it('stays the same through all that quail sends, however it ends', async () => {
    store.startRunning(NOW);
    const expectSame = (when: string) => {
      expect(checkEpoch(), when).toBe('same');
      expect(store.savedState().running, when).toBe(true);
    };
    const mail = standIn('mail.send');
    mail.seeing = 'unsure';
    const whileSending: string[] = [];
    mail.onAct = () => whileSending.push(checkEpoch());
    const ends: [Acting, EffectState][] = [
      ['refuses', 'failed'],
      ['breaks after', 'unknown'],
      ['does it', 'done'],
    ];
    let last = 0;
    for (const [acting, state] of ends) {
      mail.acting = acting;
      last = held();
      expect((await run(last)).state).toBe(state);
      expectSame(state);
    }
    move(last, 'undone');
    expectSame('undone');
    expect(whileSending).toEqual(['same', 'same', 'same']);
  });

  it('is not kept of a database in memory, which is a new one each time', () => {
    vi.stubEnv('QUAIL_DB', ':memory:');
    expect(checkEpoch()).toBe('new');
    noteSent(7);
    expect(existsSync(configDir())).toBe(false);
    expect(store.savedState()).toEqual({ running: false });
  });
});

describe('a database that was replaced', () => {
  beforeEach(() => {
    checkEpoch();
    store.startRunning(NOW);
    mayAnswerAna();
  });

  it('is found out when it is a new one: paused, and it knows of no standing yes', () => {
    loseTheDatabase();
    expect(checkEpoch()).toBe('replaced');
    expectReplaced();
  });

  it('is found out when it is that of another quail', () => {
    getDb().prepare("UPDATE assistant_state SET value = 'another' WHERE name = 'epoch'").run();
    expect(checkEpoch()).toBe('replaced');
    expectReplaced();
    expect(getDb().prepare('SELECT ended, ended_why FROM grants').all()).toEqual([
      { ended: NOW, ended_why: "Quail's records were replaced." },
    ]);
  });

  it('is found out when it is an older copy that lacks what was sent since', async () => {
    const mail = standIn('mail.send');
    await run(held());
    const putBack = backup();
    expect(checkEpoch()).toBe('same');
    await run(held());
    putBack();
    expect(checkEpoch()).toBe('replaced');
    expectReplaced();
    expect(mail.did).toHaveLength(2);
  });

  it('is found out though a new row has the number of the last mail by now', async () => {
    const mail = standIn('mail.send');
    const putBack = backup();
    const sent = held();
    await run(sent);
    putBack();
    standIn('todo.add');
    const again = held();
    expect(again).toBe(sent);
    expect((await run(held({ draft: { kind: 'todo.add', scope: 'todos', recipients: [] } }))).state).toBe('done');
    expect(checkEpoch()).toBe('replaced');
    expectReplaced();
    expect((await run(again)).state).toBe('waiting');
    expect(mail.did).toHaveLength(1);
  });

  it.each([
    ['the owner’s yes', () => undefined],
    ['a standing yes', () => store.readGrants(NOW)[0]?.id],
  ])('is found out though what it lacks was held under %s while a later one went out', async (_, grant) => {
    const mail = standIn('mail.send');
    const tomorrow = held({ grant: grant(), draft: { notBefore: NOW + DAY } });
    const today = held();
    await run(today);
    const putBack = backup();
    vi.setSystemTime(NOW + DAY);
    expect((await run(tomorrow)).state).toBe('done');
    vi.setSystemTime(NOW + DAY + HOUR);
    putBack();
    expect(checkEpoch()).toBe('replaced');
    expectReplaced(NOW + DAY + HOUR);
    expect((await run(tomorrow)).state).toBe('expired');
    expect(mail.did.map(({ id }) => id)).toEqual([today, tomorrow]);
  });

  it.each<[Kind, string]>([
    ['message.send', 'chat:7'],
    ['command.run', 'folder:/tmp'],
    ['skill.run', 'skill:post#0123456789ab'],
  ])('is found out when it lacks a %s, though nobody is named who got it', async (kind, scope) => {
    const does = standIn(kind);
    const id = held({ draft: { kind, scope, recipients: [] } });
    const putBack = backup();
    expect((await run(id)).state).toBe('done');
    vi.setSystemTime(NOW + HOUR);
    putBack();
    expect(checkEpoch()).toBe('replaced');
    expectReplaced(NOW + HOUR);
    expect((await run(id)).state).toBe('expired');
    expect(does.did).toHaveLength(1);
  });

  it('is not suspected when the copy lacks only what went to nobody', async () => {
    standIn('todo.add');
    const putBack = backup();
    await run(held({ draft: { kind: 'todo.add', scope: 'todos', recipients: [] } }));
    putBack();
    expect(checkEpoch()).toBe('same');
    expect(store.savedState().running).toBe(true);
  });

  it('is taken for one when nobody can read what the file said', () => {
    for (const text of [
      '',
      '{"epoch":"',
      '{}',
      `{"epoch":"${inDatabase()}"}`,
      `{"epoch":"${inDatabase()}","sent":0}`,
      `{"epoch":"${inDatabase()}","sent":-1,"times":0}`,
    ]) {
      getDb().exec("DELETE FROM assistant_state WHERE name = 'replaced'");
      store.startRunning(NOW);
      writeFileSync(epochPath(), text);
      expect(checkEpoch(), text).toBe('replaced');
      expectReplaced();
    }
  });

  it('is not taken for one when the file is there and can’t be opened: then nothing is known', () => {
    chmodSync(epochPath(), 0);
    expect(() => checkEpoch()).toThrow(
      `Quail can't read ${epochPath()}, so it can't tell whether its records are complete. Check that file and its folder.`,
    );
    expect(store.savedState().running).toBe(true);
    expect(store.readGrants(NOW)).toHaveLength(1);
  });

  it('has each source take its bearings again, and keeps what a pause said for nobody', () => {
    store.stopRunning(NOW, NOW + DAY);
    const add = "INSERT INTO sources (name, state, cursor, changed) VALUES ('mail', 'ok', '{\"uid\":7}', 1)";
    getDb().exec(add);
    getDb().prepare("UPDATE assistant_state SET value = 'another' WHERE name = 'epoch'").run();
    expect(checkEpoch()).toBe('replaced');
    expect(getDb().prepare('SELECT state, cursor FROM sources').all()).toEqual([{ state: 'ok', cursor: null }]);
    expectReplaced();
    expect(store.endPause(NOW + 2 * DAY)).toBe(false);
  });

  it('says since when, however often it is found out again', () => {
    loseTheDatabase();
    checkEpoch();
    vi.setSystemTime(NOW + DAY);
    expect(checkEpoch()).toBe('replaced');
    expect(store.savedState().replaced).toBe(NOW);
  });

  it('is found out anew when the copy is from a time when quail waited for Resume already', async () => {
    const mail = standIn('mail.send');
    getDb().prepare("UPDATE assistant_state SET value = 'another' WHERE name = 'epoch'").run();
    checkEpoch();
    mayAnswerAna();
    const id = held({ draft: { notBefore: NOW + DAY } });
    const putBack = backup();
    startEpoch();
    store.startRunning(NOW);
    vi.setSystemTime(NOW + DAY);
    expect((await run(id)).state).toBe('done');
    putBack();
    expect(checkEpoch()).toBe('replaced');
    expect(store.savedState()).toEqual({ running: false, paused: undefined, replaced: NOW + DAY });
    expect(store.readGrants(NOW)).toEqual([]);
    expect((await run(id)).state).toBe('expired');
    expect(mail.did).toHaveLength(1);
  });

  it('leaves alone what the owner decided since it was found out', () => {
    loseTheDatabase();
    checkEpoch();
    const tomorrow = held({ draft: { notBefore: NOW + DAY } });
    mayAnswerAna();
    vi.setSystemTime(NOW + DAY);
    expect(checkEpoch()).toBe('replaced');
    expect(row(tomorrow)?.state).toBe('held');
    expect(store.readGrants(NOW)).toHaveLength(1);
    expect(store.savedState().running).toBe(false);
  });

  it('is changed whole or not at all', () => {
    loseTheDatabase();
    const id = held({ ago: DAY });
    store.startRunning(NOW);
    const refuse = `CREATE TRIGGER refused BEFORE INSERT ON assistant_state WHEN new.name = 'replaced'
      BEGIN SELECT RAISE(ABORT, 'no room'); END`;
    getDb().exec(refuse);
    expect(() => checkEpoch()).toThrow('no room');
    expect(store.savedState().running).toBe(true);
    expect(row(id)?.state).toBe('held');
  });
});

describe('what was held when the database was put back', () => {
  /** Rows of an older copy, which quail may have done since then: `make` writes them. */
  function inAnOlderCopy(make: () => number): number {
    checkEpoch();
    const id = make();
    const putBack = backup();
    getDb();
    noteSent(id + 5);
    putBack();
    return id;
  }

  it('is not done: what the owner said yes to just now is a card again', () => {
    const late = NUMBERS.yesLateMs;
    const [old, fresh] = [inAnOlderCopy(() => held({ ago: late })), held({ ago: late - 1 })];
    expect(checkEpoch()).toBe('replaced');
    expect(row(old)).toMatchObject({
      state: 'expired',
      why: "Quail's records were replaced, so nobody can tell whether this was done.",
    });
    expect(row(fresh)).toMatchObject({
      state: 'waiting',
      why: "Quail's records were replaced just after you said yes. Say it again if you still want it.",
      decided: null,
    });
    expect(getDb().prepare('SELECT external, kind FROM inbox').all()).toEqual([
      { external: `effect:${old}`, kind: 'effect.expired' },
    ]);
  });

  it('is not sent a second time, though it was done and put back within minutes', async () => {
    const mail = standIn('mail.send');
    checkEpoch();
    const id = held();
    const putBack = backup();
    expect((await run(id)).state).toBe('done');
    vi.setSystemTime(NOW + 9 * 60_000);
    putBack();
    expect(checkEpoch()).toBe('replaced');
    expect((await run(id)).state).toBe('waiting');
    expect(mail.did).toHaveLength(1);
  });

  it('is not done when it was set for a time that comes now', async () => {
    const mail = standIn('mail.send');
    const id = inAnOlderCopy(() => held({ ago: DAY, draft: { notBefore: NOW } }));
    expect((await run(id)).state).toBe('expired');
    expect(mail.asked).toEqual([]);
  });

  it('is not done under a standing yes, however fresh', async () => {
    const mail = standIn('mail.send');
    store.startRunning(NOW);
    const id = inAnOlderCopy(() => held({ grant: mayAnswerAna() }));
    expect((await run(id)).state).toBe('expired');
    expect(mail.asked).toEqual([]);
  });
});

describe('Resume', () => {
  it('starts a new mark in both, and quail goes on from there', () => {
    checkEpoch();
    loseTheDatabase();
    checkEpoch();
    const lost = inFile().epoch;
    inTransaction(() => {
      startEpoch();
      store.startRunning(NOW);
    });
    expect(inFile()).toEqual({ epoch: inDatabase(), sent: 0, times: 0 });
    expect(inFile().epoch).not.toBe(lost);
    expect(checkEpoch()).toBe('same');
    expect(store.savedState()).toEqual({ running: true });
  });

  it('knows an older copy from then on by what that one had sent', async () => {
    standIn('mail.send');
    checkEpoch();
    const id = held();
    await run(id);
    startEpoch();
    expect(inFile()).toMatchObject({ sent: id, times: 1 });
  });

  it('leaves quail stopped when only one of the two was written', () => {
    checkEpoch();
    expect(() =>
      inTransaction(() => {
        startEpoch();
        throw new Error('no room');
      }),
    ).toThrow('no room');
    expect(checkEpoch()).toBe('replaced');
  });
});

describe('what was sent', () => {
  it('is written beside the settings, never a lower one than before', () => {
    checkEpoch();
    for (const [id, sent] of [
      [4, 4],
      [9, 9],
      [6, 9],
    ]) {
      noteSent(id);
      expect(inFile()).toEqual({ epoch: inDatabase(), sent, times: 0 });
    }
  });

  it('is counted, and stays the same in an older copy that goes on sending before Resume', async () => {
    standIn('mail.send');
    checkEpoch();
    await run(held());
    const putBack = backup();
    await run(held());
    await run(held());
    expect(inFile().times).toBe(3);
    putBack();
    expect(checkEpoch()).toBe('replaced');
    await run(held());
    expect(inFile().times).toBe(3);
    expect(checkEpoch()).toBe('replaced');
  });

  it('is of the same acts in the file and in the database, whatever their kind', async () => {
    checkEpoch();
    for (const kind of Object.keys(KINDS) as Kind[])
      for (const recipients of [[], [ANA]]) {
        const what = `${kind} to ${recipients.length}`;
        standIn(kind);
        expect((await run(held({ draft: { kind, scope: 'there', recipients } }))).state, what).toBe('done');
        const written = inFile();
        rmSync(epochPath());
        checkEpoch();
        expect(written, what).toEqual(inFile());
      }
    const undoable = Object.values(KINDS).filter(({ tier }) => tier === 'undo').length;
    expect(inFile().times).toBe(2 * Object.keys(KINDS).length - undoable);
  });

  it('is not written over the mark of the records that were lost', () => {
    checkEpoch();
    noteSent(9);
    const before = inFile();
    loseTheDatabase();
    checkEpoch();
    noteSent(12);
    expect(inFile()).toEqual(before);
    getDb().exec("INSERT INTO assistant_state (name, value, changed) VALUES ('epoch', 'another', 1)");
    noteSent(12);
    expect(inFile()).toEqual(before);
    writeFileSync(epochPath(), 'broken');
    noteSent(13);
    expect(readFileSync(epochPath(), 'utf8')).toBe('broken');
  });

  it('is written though the file went since quail started, with what went out before', async () => {
    standIn('mail.send');
    checkEpoch();
    const [tomorrow, today] = [held({ draft: { notBefore: NOW + DAY } }), held()];
    await run(today);
    rmSync(epochPath());
    vi.setSystemTime(NOW + DAY);
    await run(tomorrow);
    expect(inFile()).toEqual({ epoch: inDatabase(), sent: today, times: 2 });
  });
});

describe('a process that is no keeper', () => {
  it('asks once for each database, and again when it got no answer', () => {
    const at = dirname(epochPath());
    mkdirSync(at, { recursive: true });
    chmodSync(at, 0o500);
    expect(() => checkEpochOnce()).toThrow(
      `Quail can't write ${epochPath()}, which tells whether its records are complete. Check that file and its folder.`,
    );
    chmodSync(at, 0o700);
    checkEpochOnce();
    expect(existsSync(epochPath())).toBe(true);
    rmSync(epochPath());
    checkEpochOnce();
    expect(existsSync(epochPath())).toBe(false);
    closeDb();
    vi.stubEnv('QUAIL_DB', join(realTempDir('epoch-other'), 'quail.db'));
    checkEpochOnce();
    expect(existsSync(epochPath())).toBe(true);
  });
});
