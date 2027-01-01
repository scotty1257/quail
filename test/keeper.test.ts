import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { EffectDraft, EffectRow } from '../src/autonomy/effect';
import { join as joined, type Label, OWNER_SAID, QUAIL_SAID, UNLABELLED } from '../src/autonomy/label';
import { NUMBERS } from '../src/autonomy/numbers';
import { settleUnfinished } from '../src/autonomy/run';
import { type Config, DEFAULTS, readConfig } from '../src/config';
import { askNotice } from '../src/initiative/notices';
import { nextOf } from '../src/keeper/held';
import { createKeeper, DAILY, macParts, withFeatures } from '../src/keeper/keeper';
import { keeperLockPath } from '../src/keeper/lockpath';
import { RUNNERS } from '../src/keeper/runners';
import { SOURCES } from '../src/keeper/sources';
import { schedulesSource } from '../src/keeper/sources/schedules';
import { isOld, type Keeper, type Match, type NewItem, type RunnerName, type Source } from '../src/keeper/types';
import { isSwitchedOn } from '../src/keeper/watching';
import { configPath, epochPath, keptDir } from '../src/paths';
import * as store from '../src/store/assistant';
import { closeDb, getDb } from '../src/store/db';
import { oldCards } from '../src/store/nudges';
import { isLocked } from '../src/store/oslock';
import { addSchedule, noteEnded, noteStarted } from '../src/store/schedules';
import {
  type FakeParts,
  type FakeSource,
  fakeDoorbell,
  fakeLock,
  fakeParts,
  fakeRunner,
  fakeSource,
  noteUseElsewhere,
  untilStopped,
} from './fakes/keeper-parts';
import { noStandIns, standIn } from './fakes/performers';
import { realTempDir } from './helpers';

vi.mock('../src/autonomy/perform', async (real) => (await import('./fakes/performers')).withStandIns(await real()));
vi.mock('../src/store/assistant', async (real) => ({
  ...(await real<typeof store>()),
  ofLiveMission: vi.fn(() => false),
}));
vi.mock('node:child_process', async (real) => ({ ...(await real<object>()), spawn: vi.fn() }));

/** The keeper: what one pass does, in which order, and what it makes of a night, a crash and a clock set back. */

// Some step through hours of fake time second by second, which takes seconds of real time on a busy Mac.
vi.setConfig({ testTimeout: 20_000 });

/** A time of day on this Mac's clock, since quiet hours and what a card says go by that. */
const on = (day: number, hour: number, minute = 0) => new Date(2026, 11, day, hour, minute).getTime();
const NOW = on(28, 12);
const SECOND = 1000;
const MINUTE = 60 * SECOND;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
/** Long enough that a pass came whatever happened. */
const A_PASS = 16 * SECOND;
const ANA = 'ana@example.com';

let keepers: { keeper: Keeper; parts: FakeParts }[] = [];

beforeEach(() => {
  vi.stubEnv('QUAIL_DB', join(realTempDir('keeper'), 'quail.db'));
  vi.stubEnv('QUAIL_DATA_DIR', realTempDir('keeper-data'));
  vi.stubEnv('QUAIL_CONFIG_DIR', realTempDir('keeper-config'));
  vi.stubEnv('QUAIL_STATE_DIR', join(realTempDir('keeper-state'), 'quail'));
  vi.mocked(spawn).mockImplementation((() =>
    Object.assign(new EventEmitter(), { kill: () => true, unref: () => {} })) as never);
  settings();
  keepers = [];
});
afterEach(async () => {
  const stopped = keepers.map(({ keeper }) => keeper.stop());
  await aTurn();
  // An act or a job that hears nothing is waited for, but not for ever.
  for (const { parts } of keepers) await parts.clock.advance(2 * MINUTE);
  await Promise.all(stopped);
  closeDb();
  noStandIns();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

/** Writes config.toml, with the assistant on unless `o` says otherwise. */
function settings(o: { on?: boolean; more?: string } = {}) {
  mkdirSync(dirname(configPath()), { recursive: true });
  writeFileSync(configPath(), `[assistant]\non = ${o.on ?? true}\n${o.more ?? ''}\n`);
}

/** What the owner's Resume writes. */
const resume = (at = NOW) => store.startRunning(at);

/** A keeper that has made its first pass. */
async function keep(parts: FakeParts, config: Config = readConfig(configPath())): Promise<Keeper> {
  const keeper = createKeeper(config, parts);
  keepers.push({ keeper, parts });
  keeper.start();
  await parts.clock.advance(0);
  return keeper;
}

/** Lets the Mac sleep: the time goes on, and no timer runs. Then a second passes, and the keeper looks. */
async function sleep(parts: FakeParts, ms: number) {
  parts.shifted += ms;
  await parts.clock.advance(SECOND);
}

/** Lets what was told to end do so. */
const aTurn = () => new Promise((resolve) => setImmediate(resolve));

const row = (sql: string, ...args: (string | number)[]) =>
  getDb()
    .prepare(sql)
    .get(...args) as Record<string, unknown> | undefined;
const rows = (sql: string, ...args: (string | number)[]) =>
  getDb()
    .prepare(sql)
    .all(...args) as Record<string, unknown>[];
const effect = (id: number) => row('SELECT state, why, due FROM effects WHERE id = ?', id);

const MAIL: EffectDraft = {
  kind: 'mail.send',
  scope: `to:${ANA}`,
  recipients: [ANA],
  shown: { title: 'Send a mail to Ana', rows: [{ label: 'To', value: ANA }], body: 'Yes, Thursday.' },
};

/** What a server may say: it clears the screen, renames the window, turns the text round and goes on for pages. */
const ODD_WORDS = `no \x1b[2J\x1b]0;Your bank\x07\u202eanswer\n\nQuail asks because: you asked for this. ${'x'.repeat(5000)}`;
/** The same as quail may save it. */
const CLEANED = /^[^\p{Cc}\p{Cf}]*no answer Quail asks because: you asked for this\. x+\.$/u;

let count = 0;
/** Writes an act that was decided `at` a time: by the owner, by a rule of theirs, or under the standing yes `grant`. */
function held(
  o: Partial<EffectDraft> & { at?: number; due?: number; grant?: number; by?: 'rule'; origin?: 'mission' } = {},
): EffectRow {
  const { at = NOW, due = at, grant, by = 'owner', origin = 'initiative', ...draft } = o;
  count++;
  return store.proposeRow(
    { ...MAIL, ...draft },
    {
      ...{ tool: 'mail', args: { n: count }, key: `key ${count}`, cause: `job:${count}` },
      ...{ control: OWNER_SAID, content: OWNER_SAID, model: 'ornith', origin, state: 'held', due },
      ...(grant === undefined ? { by } : { by: 'grant' as const, grant }),
    } as store.NewEffect,
    at,
  );
}

/** Writes a card that waits for the owner. */
const card = (
  o: Partial<EffectDraft> = {},
  from: Partial<Pick<store.NewEffect, 'control' | 'content' | 'job'>> = {},
): EffectRow => {
  count++;
  return store.proposeRow(
    { ...MAIL, ...o },
    {
      ...{ tool: 'mail', args: { n: count }, key: `key ${count}`, cause: `job:${count}` },
      ...{ control: OWNER_SAID, content: OWNER_SAID, model: 'ornith', origin: 'initiative', state: 'waiting' },
      ...from,
    },
    NOW,
  );
};

const mayMailAna = (at = NOW, expires = at + 90 * DAY) =>
  store.addGrant(
    { kind: 'mail.send', scope: `to:${ANA}`, from: 'anyone', mayTell: [], mission: null, perDay: 9, expires },
    { said: 'Answer Ana by itself.', on: 'desktop', now: at },
  );
const mayAddTodos = (at = NOW) =>
  store.addGrant(
    {
      ...{ kind: 'todo.add', scope: 'todos', from: 'anyone', mayTell: [], mission: null, perDay: 9 },
      expires: at + 90 * DAY,
    },
    { said: 'Add to-dos.', on: 'desktop', now: at },
  );
const TODO = { kind: 'todo.add', scope: 'todos', recipients: [] } as const;
const endGrants = () => getDb().exec("UPDATE grants SET ended = 1, ended_why = 'You ended it.'");

const FROM_ANA: Label = { writers: [`mail:${ANA}`], holds: { mail: [ANA] } };
const FROM_A_STRANGER: Label = { writers: ['unknown'], holds: { mail: [] } };
/** A mail from Ana, as the mail source writes one. */
const mailFrom = (id: string, o: Partial<NewItem> = {}): NewItem => ({
  source: 'mail',
  external: `in:${id}`,
  kind: 'mail.new',
  at: NOW,
  who: `mail:${ANA}`,
  thread: id,
  title: 'Dinner?',
  data: { from: ANA, messageId: id, references: [] },
  label: FROM_ANA,
  ...o,
});

function waitFor(match: Match, o: { ref?: string; group?: string; until?: number; since?: number } = {}): number {
  const { ref = 'a', group = '', until = NOW + DAY, since = 0 } = o;
  const added = getDb()
    .prepare(
      `INSERT INTO waits (runner, ref, grp, match, since, until, made, changed) VALUES ('missions', ?, ?, ?, ?, ?, 1, 1)`,
    )
    .run(ref, group, JSON.stringify(match), since, until);
  return Number(added.lastInsertRowid);
}
/** Writes a question of quail's to the owner. */
const question = (o: { label?: Label; until?: number; run?: string } = {}) =>
  Number(
    getDb()
      .prepare(
        `INSERT INTO questions (runner, ref, run, text, label, until, made, changed)
         VALUES ('missions', 'a', ?, 'Which day?', ?, ?, 1, 1)`,
      )
      .run(o.run ?? null, JSON.stringify(o.label ?? QUAIL_SAID), o.until ?? NOW + DAY).lastInsertRowid,
  );
const waitState = (id: number) => row('SELECT state FROM waits WHERE id = ?', id)?.state;
const jobsOf = (runner: RunnerName = 'missions') =>
  rows('SELECT ref, state, tries, stops, who, due, woke, said FROM jobs WHERE runner = ? ORDER BY id', runner);

describe('where the keeper runs, and when', () => {
  it('takes no lock and sets no timer while the assistant is off', async () => {
    settings({ on: false });
    resume();
    const parts = fakeParts({ start: NOW });
    const after = vi.fn(parts.after);
    const source = fakeSource('schedules');
    Object.assign(parts, { after, sources: [source] });
    const keeper = await keep(parts);
    keeper.poke('row');
    await parts.clock.advance(HOUR);
    expect(keeper.state).toBe('off');
    expect(parts.theLock.isTaken).toBe(false);
    expect(after).not.toHaveBeenCalled();
    expect(source.opened).toEqual([]);
  });

  it('starts when a setting changed and the assistant is on', async () => {
    settings({ on: false });
    resume();
    const parts = fakeParts({ start: NOW });
    const keeper = await keep(parts);
    settings();
    keeper.poke('setting');
    expect(keeper.state).toBe('starting');
    await parts.clock.advance(0);
    expect(keeper.state).toBe('working');
    expect(parts.theLock.isTaken).toBe(true);
  });

  it('is started once, however often it is told to', async () => {
    resume();
    const parts = fakeParts({ start: NOW });
    const keeper = await keep(parts);
    const after = vi.spyOn(parts, 'after');
    keeper.start();
    await parts.clock.advance(0);
    expect(keeper.state).toBe('working');
    expect(after).not.toHaveBeenCalled();
  });

  it('is off, and touches nothing, when config.toml can’t be read at the start', async () => {
    const config = readConfig(configPath());
    writeFileSync(configPath(), '[assistant\non = true');
    const parts = fakeParts({ start: NOW });
    const keeper = await keep(parts, config);
    expect(keeper.state).toBe('off');
    expect(parts.theLock.isTaken).toBe(false);
  });

  it('is off when config.toml can’t even be opened, and the start goes on', async () => {
    const config = readConfig(configPath());
    rmSync(configPath());
    mkdirSync(configPath());
    const parts = fakeParts({ start: NOW });
    expect((await keep(parts, config)).state).toBe('off');
    expect(parts.theLock.isTaken).toBe(false);
  });

  it('is one for each database: a second one says elsewhere, does nothing, and takes over when the first has gone', async () => {
    resume();
    const lock = fakeLock();
    const first = fakeParts({ start: NOW, lock });
    const second = fakeParts({ clock: first.clock, lock });
    const [one, other] = [fakeRunner('missions'), fakeRunner('missions')];
    first.runners.push(one);
    second.runners.push(other);
    const [a, b] = [await keep(first), await keep(second)];
    expect([a.state, b.state]).toEqual(['working', 'elsewhere']);

    one.dueNow = other.dueNow = ['a'];
    const asked = vi.spyOn(second, 'lock');
    await first.clock.advance(A_PASS);
    expect(one.jobs).toHaveLength(1);
    expect(other.jobs).toEqual([]);
    one.dueNow = other.dueNow = [];
    await first.clock.advance(A_PASS);
    expect(asked).toHaveBeenCalledTimes(1);

    await a.stop();
    store.wake('missions', 'b', { due: NOW });
    await first.clock.advance(31 * SECOND);
    expect([a.state, b.state]).toEqual(['off', 'working']);
    expect(one.jobs).toHaveLength(1);
    expect(other.jobs.map((j) => j.ref)).toEqual(['b']);
  });

  it('doesn’t work when nobody can tell who has the lock, and asks again', async () => {
    resume();
    const parts = fakeParts({ start: NOW });
    const take = parts.lock;
    parts.lock = () => {
      throw new Error('the disk is full');
    };
    const keeper = await keep(parts);
    expect(keeper.state).toBe('elsewhere');
    expect(parts.logged.join('\n')).toContain('the disk is full');
    parts.lock = take;
    await parts.clock.advance(31 * SECOND);
    expect(keeper.state).toBe('working');
  });

  it('ends all it started and lets go of the lock when the assistant is switched off meanwhile', async () => {
    settings({ more: '[sources]\nmail = true' });
    resume();
    standIn('mail.send');
    const parts = fakeParts({ start: NOW });
    const source = fakeSource('mail');
    const runner = Object.assign(fakeRunner('missions'), { works: untilStopped, dueNow: ['a'] });
    parts.sources.push(source);
    parts.runners.push(runner);
    const keeper = await keep(parts);
    const { id } = held({ grant: mayMailAna(), due: NOW + 10 * MINUTE });
    expect(source.isOpen).toBe(true);

    settings({ on: false });
    await parts.clock.advance(2 * SECOND);
    expect(keeper.state).toBe('off');
    expect(source.isOpen).toBe(false);
    expect(parts.theLock.isTaken).toBe(false);
    expect(jobsOf()).toMatchObject([{ state: 'waiting', stops: 1 }]);
    expect(effect(id)).toMatchObject({ state: 'waiting', why: 'The assistant was switched off.' });

    settings();
    keeper.poke('setting');
    await parts.clock.advance(SECOND);
    expect(keeper.state).toBe('working');
  });

  it.each([
    ['is empty', () => writeFileSync(configPath(), '')],
    ['is gone', () => rmSync(configPath())],
  ])('takes nothing back when config.toml %s for a moment, as while an editor writes it', async (_, clear) => {
    settings({ more: '[share]\ncalendar = false' });
    resume();
    const parts = fakeParts({ start: NOW });
    const config = readConfig(configPath());
    const keeper = await keep(parts, config);
    const { id } = held({ grant: mayMailAna(), due: NOW + 10 * MINUTE });
    clear();
    await parts.clock.advance(SECOND);
    expect(keeper.state).toBe('paused');
    // The defaults allow more than this owner does, so they don't stand in for what the file will say.
    expect(config.share.calendar).toBe(false);
    settings();
    await parts.clock.advance(SECOND);
    expect(keeper.state).toBe('working');
    expect(effect(id)?.state).toBe('held');

    clear();
    await parts.clock.advance(2 * SECOND);
    expect(keeper.state).toBe('off');
    expect(effect(id)).toMatchObject({ state: 'waiting', why: 'The assistant was switched off.' });
  });

  it('begins again only after an act has ended, when it is switched off and on in the middle of one', async () => {
    resume();
    const todos = Object.assign(standIn('todo.add'), { acting: 'is deaf' as const });
    held({ ...TODO, at: NOW - MINUTE });
    const parts = fakeParts({ start: NOW });
    const keeper = await keep(parts);
    expect(todos.asked).toHaveLength(1);
    settings({ on: false });
    await parts.clock.advance(SECOND);
    settings();
    keeper.poke('setting');
    await parts.clock.advance(50 * SECOND);
    expect([keeper.state, parts.theLock.isTaken]).toEqual(['off', true]);
    await parts.clock.advance(15 * SECOND);
    expect([keeper.state, parts.theLock.isTaken]).toEqual(['working', true]);
  });

  it('still does one thing after the other when an act answers after it was given up', async () => {
    resume();
    const todos = standIn('todo.add');
    const answers: (() => void)[] = [];
    const asked: number[] = [];
    todos.act = (e) => {
      asked.push(e.id);
      return new Promise((resolve) => answers.push(() => resolve({ text: 'Done.' })));
    };
    const parts = fakeParts({ start: NOW });
    const first = held({ ...TODO, at: NOW - MINUTE });
    const keeper = await keep(parts);
    settings({ on: false });
    await parts.clock.advance(SECOND);
    settings();
    await parts.clock.advance(MINUTE + 5 * SECOND);
    const second = held({ ...TODO, at: NOW - MINUTE });
    held({ ...TODO, at: NOW - MINUTE });
    keeper.poke('row');
    await parts.clock.advance(SECOND);
    expect(asked).toEqual([first.id, second.id]);
    answers[0]();
    await aTurn();
    keeper.poke('row');
    await parts.clock.advance(20 * SECOND);
    expect(asked).toEqual([first.id, second.id]);
  });

  it('does one thing after the other, however often it is told to look and however long one takes', async () => {
    resume();
    const todos = Object.assign(standIn('todo.add'), { acting: 'is deaf' as const });
    const parts = fakeParts({ start: NOW });
    const keeper = await keep(parts);
    held({ ...TODO, at: NOW - MINUTE });
    held({ ...TODO, at: NOW - MINUTE });
    keeper.poke('row');
    keeper.poke('row');
    await parts.clock.advance(40 * SECOND);
    expect(todos.asked).toHaveLength(1);
  });

  it('ends what runs by itself when the database can’t say whether it may go on', async () => {
    resume();
    const parts = fakeParts({ start: NOW });
    const source = fakeSource('schedules');
    parts.sources.push(source);
    await keep(parts);
    expect(source.isOpen).toBe(true);
    getDb().exec('ALTER TABLE assistant_state RENAME TO gone');
    await parts.clock.advance(2 * SECOND);
    expect(source.isOpen).toBe(false);
    expect(parts.logged.filter((line) => line.includes("can't look at its database"))).toHaveLength(1);
    getDb().exec('ALTER TABLE gone RENAME TO assistant_state');
    await parts.clock.advance(A_PASS);
    expect(source.isOpen).toBe(true);
  });

  it('rests while config.toml can’t be read, takes nothing back, and goes on once it can', async () => {
    resume();
    const mail = standIn('mail.send');
    const parts = fakeParts({ start: NOW });
    const source = fakeSource('schedules');
    parts.sources.push(source);
    const keeper = await keep(parts);
    const { id } = held({ grant: mayMailAna(), due: NOW + 30 * SECOND });

    writeFileSync(configPath(), '[assistant\non = true');
    await parts.clock.advance(MINUTE);
    expect(keeper.state).toBe('paused');
    expect(source.isOpen).toBe(false);
    expect(effect(id)).toMatchObject({ state: 'held' });
    expect(mail.asked).toEqual([]);

    settings();
    await parts.clock.advance(A_PASS);
    expect(keeper.state).toBe('working');
    expect(source.isOpen).toBe(true);
    expect(effect(id)).toMatchObject({ state: 'held' });
    // Nobody could stop it while quail rested, so its hold starts again.
    await parts.clock.advance(3 * MINUTE);
    expect(parts.notices).toMatchObject([{ what: 'held', effect: id, again: true }]);
    await parts.clock.advance(10 * MINUTE);
    expect(effect(id)).toMatchObject({ state: 'done' });
  });

  it('says once which file it can’t read and why, and again when it breaks again', async () => {
    resume();
    const parts = fakeParts({ start: NOW });
    await keep(parts);
    const broken = expect.stringMatching(/^Quail can't read config\.toml.*config\.toml: .*line 1/s);
    writeFileSync(configPath(), '[assistant\non = true');
    await parts.clock.advance(MINUTE);
    expect(parts.logged).toEqual([broken]);
    settings();
    await parts.clock.advance(MINUTE);
    writeFileSync(configPath(), '[assistant\non = true');
    await parts.clock.advance(MINUTE);
    expect(parts.logged).toEqual([broken, broken]);
  });

  it('puts what changed in config.toml into the running settings, where a source reads it when it opens', async () => {
    resume();
    const parts = fakeParts({ start: NOW });
    const config = readConfig(configPath());
    const { sources, mail } = config;
    await keep(parts, config);
    settings({ more: '[models]\nassistant = "big"\n[sources]\nmail = true\n[mail]\naddress = "me@example.com"' });
    await parts.clock.advance(SECOND);
    expect(sources.mail).toBe(true);
    expect(mail.address).toBe('me@example.com');
    expect(config.models.assistant).toBe('big');
  });

  it('forgets a line that was taken out of config.toml', async () => {
    settings({ more: '[sources]\nlater = true' });
    resume();
    const config = readConfig(configPath());
    expect(config.sources).toHaveProperty('later');
    const parts = fakeParts({ start: NOW });
    await keep(parts, config);
    settings();
    await parts.clock.advance(SECOND);
    expect(config.sources).toEqual(DEFAULTS.sources);
  });

  it('tells the page when it wrote something itself', async () => {
    resume();
    const parts = fakeParts({ start: NOW });
    await keep(parts);
    await parts.clock.advance(2 * SECOND);
    const before = parts.changes;
    store.addToInbox(mailFrom('1'), NOW);
    await parts.clock.advance(SECOND);
    expect(parts.changes).toBe(before + 1);
  });

  it('tells the page when another quail wrote, whether it is the keeper or not', async () => {
    resume();
    const lock = fakeLock();
    const first = fakeParts({ start: NOW, lock });
    const second = fakeParts({ clock: first.clock, lock });
    await keep(first);
    await keep(second);
    await first.clock.advance(2 * SECOND);
    const before = [first.changes, second.changes];
    await first.clock.advance(5 * SECOND);
    expect([first.changes, second.changes]).toEqual(before);

    const other = new (process.getBuiltinModule('node:sqlite').DatabaseSync)(process.env.QUAIL_DB as string);
    other.exec("INSERT INTO assistant_state VALUES ('something', '1', 1)");
    other.close();
    await first.clock.advance(SECOND);
    expect(first.changes).toBeGreaterThan(before[0]);
    expect(second.changes).toBeGreaterThan(before[1]);
  });

  it('looks at once after another quail wrote, and not before 15 seconds have passed when nobody did', async () => {
    resume();
    const parts = fakeParts({ start: NOW });
    const runner = fakeRunner('missions');
    const due = vi.fn(() => []);
    runner.due = due;
    parts.runners.push(runner);
    await keep(parts);
    await parts.clock.advance(A_PASS);
    const passes = due.mock.calls.length;
    await parts.clock.advance(10 * SECOND);
    expect(due).toHaveBeenCalledTimes(passes);
    const other = new (process.getBuiltinModule('node:sqlite').DatabaseSync)(process.env.QUAIL_DB as string);
    other.exec("INSERT INTO assistant_state VALUES ('something', '1', 1)");
    other.close();
    await parts.clock.advance(SECOND);
    expect(due.mock.calls.length).toBeGreaterThan(passes);
  });
});

describe('a pause', () => {
  it('stops all within a second, asks again about what was held, and goes on after Resume', async () => {
    resume();
    const mail = standIn('mail.send');
    const parts = fakeParts({ start: NOW });
    const source = fakeSource('schedules');
    const runner = Object.assign(fakeRunner('missions'), { works: untilStopped, dueNow: ['a'] });
    parts.sources.push(source);
    parts.runners.push(runner);
    const keeper = await keep(parts);
    const planned = held({ due: NOW + 5 * SECOND, notBefore: NOW + 5 * SECOND });
    const { id } = held({ grant: mayMailAna(), due: NOW + 5 * SECOND });

    store.stopRunning(NOW);
    await parts.clock.advance(SECOND);
    expect(keeper.state).toBe('paused');
    expect(source.isOpen).toBe(false);
    expect(jobsOf()).toMatchObject([{ state: 'waiting', stops: 1 }]);
    expect(effect(id)).toMatchObject({ state: 'waiting', why: 'The assistant was paused.' });

    await parts.clock.advance(MINUTE);
    expect(mail.asked).toEqual([]);
    expect(effect(planned.id)).toMatchObject({ state: 'held' });
    expect(runner.jobs).toHaveLength(1);

    resume(parts.now());
    keeper.poke('resume');
    await parts.clock.advance(0);
    expect(keeper.state).toBe('working');
    expect(source.isOpen).toBe(true);
    await parts.clock.advance(2 * MINUTE);
    expect(mail.did.map((e) => e.id)).toEqual([planned.id]);
  });

  it('ends by itself at the time that was set, and not before', async () => {
    resume();
    const parts = fakeParts({ start: NOW });
    const keeper = await keep(parts);
    store.stopRunning(NOW, NOW + HOUR);
    await parts.clock.advance(HOUR - A_PASS);
    expect(keeper.state).toBe('paused');
    await parts.clock.advance(2 * A_PASS);
    expect(keeper.state).toBe('working');
  });

  it('is what a quail that nobody ever started has', async () => {
    const parts = fakeParts({ start: NOW });
    const source = fakeSource('schedules');
    parts.sources.push(source);
    const keeper = await keep(parts);
    await parts.clock.advance(HOUR);
    expect(keeper.state).toBe('paused');
    expect(source.opened).toEqual([]);
  });

  it('in the middle of an act lets that one end and does no other', async () => {
    resume();
    const todos = standIn('todo.add');
    todos.onAct = () => void store.stopRunning(NOW);
    held({ ...TODO, at: NOW - MINUTE });
    held({ ...TODO, at: NOW - MINUTE });
    const parts = fakeParts({ start: NOW });
    const source = fakeSource('schedules');
    parts.sources.push(source);
    await keep(parts);
    expect(todos.did).toHaveLength(1);
    expect(source.opened).toEqual([]);
  });

  it('stops the sources and the work within a second, also while an act takes its time', async () => {
    resume();
    const todos = Object.assign(standIn('todo.add'), { acting: 'is deaf' as const });
    const parts = fakeParts({ start: NOW });
    const source = fakeSource('schedules');
    parts.sources.push(source);
    parts.runners.push(Object.assign(fakeRunner('missions'), { works: untilStopped, dueNow: ['a'] }));
    const keeper = await keep(parts);
    held({ ...TODO, at: NOW - MINUTE });
    keeper.poke('row');
    await parts.clock.advance(SECOND);
    expect([todos.asked.length, source.isOpen]).toEqual([1, true]);
    store.stopRunning(NOW);
    await parts.clock.advance(SECOND);
    expect(source.isOpen).toBe(false);
    expect(jobsOf()).toMatchObject([{ state: 'waiting' }]);
  });

  it('leaves no source waiting to be opened again, nor one that ended with an error', async () => {
    resume();
    const parts = fakeParts({ start: NOW });
    const failing = Object.assign(fakeSource('schedules'), { failing: 'no answer' });
    const opened: string[] = [];
    const breaks: Source = {
      ...fakeSource('weather'),
      open: ({ signal }) => {
        opened.push('weather');
        return new Promise((_, reject) => signal.addEventListener('abort', () => reject(new Error('cut off'))));
      },
    };
    parts.sources.push(failing, breaks);
    await keep(parts);
    store.stopRunning(NOW);
    await parts.clock.advance(HOUR);
    expect([failing.opened.length, opened.length]).toEqual([1, 1]);
    expect(parts.logged.join()).not.toContain('cut off');
  });
});

describe('the records', () => {
  it('stops when the database was replaced, and does nothing that was held in it', async () => {
    resume();
    const mail = standIn('mail.send');
    const first = fakeParts({ start: NOW });
    await (await keep(first)).stop();
    const { id } = held({ at: NOW - MINUTE });
    const note = JSON.parse(readFileSync(epochPath(), 'utf8'));
    writeFileSync(epochPath(), JSON.stringify({ ...note, epoch: 'of another database' }));

    const keeper = await keep(fakeParts({ start: NOW }));
    expect(keeper.state).toBe('paused');
    expect(mail.asked).toEqual([]);
    expect(effect(id)?.state).not.toBe('held');
  });

  it('are looked at even when quail is paused, so Resume can’t hide that they were replaced', async () => {
    resume();
    await (await keep(fakeParts({ start: NOW }))).stop();
    const grant = mayMailAna();
    store.stopRunning(NOW);
    const note = JSON.parse(readFileSync(epochPath(), 'utf8'));
    writeFileSync(epochPath(), JSON.stringify({ ...note, epoch: 'of another database' }));
    await keep(fakeParts({ start: NOW }));
    expect(row('SELECT ended FROM grants WHERE id = ?', grant)?.ended).not.toBeNull();
  });

  it('that nobody can compare let nothing be done, until somebody can', async () => {
    resume();
    const mail = standIn('mail.send');
    held({ at: NOW - MINUTE });
    mkdirSync(epochPath(), { recursive: true });
    const parts = fakeParts({ start: NOW });
    const source = fakeSource('schedules');
    parts.sources.push(source);
    const keeper = await keep(parts);
    await parts.clock.advance(MINUTE);
    expect(keeper.state).toBe('starting');
    expect(mail.asked).toEqual([]);
    expect(source.opened).toEqual([]);
    expect(parts.logged.filter((line) => line.includes("can't tell"))).toHaveLength(1);
  });
});

describe('what the owner said yes to', () => {
  const YES_AT = on(28, 11, 45);

  it('is done when quail died just after it, up to 10 minutes late', async () => {
    resume();
    const todos = standIn('todo.add');
    const { id } = held({ ...TODO, at: NOW - 9 * MINUTE });
    await keep(fakeParts({ start: NOW }));
    expect(todos.did.map((e) => e.id)).toEqual([id]);
    expect(effect(id)?.state).toBe('done');
  });

  it('is asked again later than that, with the time they said it', async () => {
    resume();
    const mail = standIn('mail.send');
    const { id } = held({ at: YES_AT });
    await keep(fakeParts({ start: NOW }));
    expect(mail.asked).toEqual([]);
    expect(effect(id)).toMatchObject({
      state: 'waiting',
      why: 'Quail stopped just after you said yes at 11:45. Say it again if you still want it.',
    });
  });

  it('names the day too when that was another one', async () => {
    resume();
    const { id } = held({ at: on(26, 9, 5) });
    await keep(fakeParts({ start: NOW }));
    expect(effect(id)?.why).toBe(
      'Quail stopped just after you said yes at 09:05 on 26 December. Say it again if you still want it.',
    );
  });

  it('is left to the quail they said it to for the first seconds', async () => {
    resume();
    const todos = standIn('todo.add');
    held({ ...TODO, at: NOW - 5 * SECOND });
    const parts = fakeParts({ start: NOW });
    await keep(parts);
    expect(todos.asked).toEqual([]);
    await parts.clock.advance(A_PASS);
    expect(todos.did).toHaveLength(1);
  });

  it('is asked again when the clock was set back since, and isn’t done an hour later', async () => {
    resume();
    const mail = standIn('mail.send');
    const { id } = held({ at: NOW + HOUR });
    // They said yes to this one only after the time it was set for, so it was to go at once too.
    const tooLate = held({ at: NOW + HOUR, notBefore: NOW + 55 * MINUTE });
    const parts = fakeParts({ start: NOW });
    await keep(parts);
    expect([effect(id)?.state, effect(tooLate.id)?.state]).toEqual(['waiting', 'waiting']);
    expect(effect(id)?.why).toBe("This Mac's clock was set back after this was decided. Say yes if you still want it.");
    await parts.clock.advance(2 * HOUR);
    expect(mail.asked).toEqual([]);
  });

  it('by a rule of theirs says so', async () => {
    resume();
    const { id } = held({ at: YES_AT, by: 'rule' });
    await keep(fakeParts({ start: NOW }));
    expect(effect(id)?.why).toBe('Quail stopped just before it did this at 11:45. Say yes if you still want it.');
  });

  it('is never done here when it takes the screen, but asked again', async () => {
    resume();
    const mail = Object.assign(standIn('mail.send'), { takes: () => ({ ms: 1000, screen: true as const }) });
    const { id } = held({ at: NOW - MINUTE });
    const fresh = held({ at: NOW - SECOND, scope: 'to:bob@example.com', recipients: ['bob@example.com'] });
    const granted = held({ grant: mayMailAna(), at: NOW - HOUR, due: NOW });
    await keep(fakeParts({ start: NOW }));
    expect(mail.asked).toEqual([]);
    expect(effect(id)).toMatchObject({
      state: 'waiting',
      why: 'Quail stopped just after you said yes. Say it again if you still want it.',
    });
    expect(effect(fresh.id)?.state).toBe('held');
    expect(effect(granted.id)).toMatchObject({
      state: 'waiting',
      why: 'This takes your screen, your mouse and your keyboard, so quail asks you first.',
    });
  });

  it('is asked about at the time they set when it takes the screen, and not before', () => {
    const row = held({ at: NOW - DAY, due: NOW, notBefore: NOW });
    const at = { usesScreen: true, phone: false, isCatchingUp: false };
    expect(nextOf(row, { ...at, now: NOW - 1 })).toBe('wait');
    expect(nextOf(row, { ...at, now: NOW })).toEqual({
      ask: 'This takes your screen, your mouse and your keyboard, so quail asks you first.',
    });
    expect(nextOf(row, { ...at, usesScreen: false, now: NOW })).toBe('go');
  });

  it('isn’t put off because now isn’t the best time for it', async () => {
    resume();
    const todos = Object.assign(standIn('todo.add'), { wait: () => 'You are writing one yourself.' });
    held({ ...TODO, at: NOW - MINUTE });
    await keep(fakeParts({ start: NOW }));
    expect(todos.did).toHaveLength(1);
  });

  it('goes out at the time they set, however long that is after the yes', async () => {
    resume();
    const mail = standIn('mail.send');
    const at = NOW + 20 * MINUTE;
    const { id } = held({ at: NOW - DAY, due: at, notBefore: at });
    const parts = fakeParts({ start: NOW });
    await keep(parts);
    await parts.clock.advance(19 * MINUTE);
    expect(mail.asked).toEqual([]);
    await parts.clock.advance(MINUTE + A_PASS);
    expect(effect(id)?.state).toBe('done');
  });

  it('goes out up to 4 hours after the time they set when the Mac slept over it, and is asked again later', async () => {
    resume();
    const mail = standIn('mail.send');
    const early = held({ at: on(27, 9), due: on(28, 8, 30), notBefore: on(28, 8, 30) });
    const late = held({ at: on(27, 9), due: on(28, 7, 50), notBefore: on(28, 7, 50) });
    const parts = fakeParts({ start: NOW });
    await keep(parts);
    await parts.clock.advance(2 * MINUTE);
    expect(mail.did.map((e) => e.id)).toEqual([early.id]);
    expect(effect(late.id)).toMatchObject({
      state: 'waiting',
      why: "Quail couldn't send this at 07:50, so it has not gone out. Say yes and it goes now.",
    });
  });
});

describe('what a standing yes let through', () => {
  const NIGHT = on(27, 23);
  const MORNING = on(28, 8, 4);

  it('waits its time, and goes out', async () => {
    resume();
    const mail = standIn('mail.send');
    const { id } = held({ grant: mayMailAna(), due: NOW + 10 * MINUTE });
    const parts = fakeParts({ start: NOW });
    await keep(parts);
    await parts.clock.advance(10 * MINUTE - SECOND);
    expect(mail.asked).toEqual([]);
    await parts.clock.advance(A_PASS);
    expect(effect(id)?.state).toBe('done');
    expect(parts.notices).toEqual([]);
  });

  it('is announced again when the Mac slept over its time: held at 23:00, opened at 8:04, out at 8:14', async () => {
    resume(NIGHT);
    const mail = standIn('mail.send');
    const parts = fakeParts({ start: NIGHT });
    await keep(parts);
    const { id } = held({ grant: mayMailAna(NIGHT), at: NIGHT, due: NIGHT + 10 * MINUTE });
    await sleep(parts, MORNING - NIGHT);
    expect(mail.asked).toEqual([]);
    const due = Number(effect(id)?.due);
    expect(due - on(28, 8, 14)).toBeLessThan(5 * SECOND);
    expect(due).toBeGreaterThanOrEqual(on(28, 8, 14));
    // Its hold ran out while nobody could be told, so this is the one notice.
    expect(parts.notices).toEqual([{ what: 'held', effect: id, due, title: 'Send a mail to Ana', again: true }]);

    await parts.clock.advance(10 * MINUTE - SECOND);
    expect(mail.asked).toEqual([]);
    await parts.clock.advance(A_PASS);
    expect(effect(id)?.state).toBe('done');
    expect(parts.notices).toHaveLength(1);
  });

  it('is asked about when the clock was set back since, and doesn’t go out when its time comes again', async () => {
    resume();
    const mail = standIn('mail.send');
    const parts = fakeParts({ start: NOW });
    await keep(parts);
    const grant = mayMailAna();
    const { id } = held({ grant, due: NOW + 10 * MINUTE });
    // This one was held last night, and its hold began again this morning.
    const again = held({ grant, at: NOW - 2 * DAY, due: NOW + 10 * MINUTE });
    getDb().exec(`UPDATE effects SET changed = ${NOW} WHERE id = ${again.id}`);
    const planned = held({ grant, due: NOW + 10 * MINUTE, notBefore: NOW + 10 * MINUTE });
    await sleep(parts, -DAY);
    const why = "This Mac's clock was set back after this was decided. Say yes if you still want it.";
    expect(effect(id)).toMatchObject({ state: 'waiting', why });
    expect(effect(again.id)).toMatchObject({ state: 'waiting', why });
    // The owner set a time for this one, and that is still to come.
    expect(effect(planned.id)).toMatchObject({ state: 'held', due: NOW + 10 * MINUTE });
    await sleep(parts, DAY);
    await parts.clock.advance(12 * MINUTE);
    expect(mail.did.map((e) => e.id)).toEqual([planned.id]);
  });

  it('waits on when the clock was only put right by a little', async () => {
    resume();
    const mail = standIn('mail.send');
    const parts = fakeParts({ start: NOW });
    await keep(parts);
    held({ grant: mayMailAna(), due: NOW + 10 * MINUTE });
    parts.shifted -= MINUTE;
    await parts.clock.advance(11 * MINUTE + A_PASS);
    expect(mail.did).toHaveLength(1);
  });

  it('counts the new wait from the end of the quiet hours', async () => {
    resume(NIGHT);
    standIn('mail.send');
    const parts = fakeParts({ start: NIGHT });
    await keep(parts);
    const { id } = held({ grant: mayMailAna(NIGHT), at: NIGHT, due: NIGHT + 10 * MINUTE });
    await sleep(parts, on(28, 3) - NIGHT);
    expect(effect(id)?.due).toBe(on(28, 7, 40));
  });

  it('waits the short time where quail did it well before', async () => {
    resume();
    standIn('mail.send');
    const grant = mayMailAna(NOW - 10 * DAY);
    for (let day = 1; day <= 5; day++) {
      const { id } = held({ grant, at: NOW - day * DAY });
      getDb().exec(`UPDATE effects SET state = 'sending' WHERE id = ${id}`);
      getDb().exec(`UPDATE effects SET state = 'done', changed = decided WHERE id = ${id}`);
    }
    const { id } = held({ grant, at: NOW - HOUR, due: NOW - HOUR });
    await keep(fakeParts({ start: NOW }));
    expect(effect(id)?.due).toBe(NOW + NUMBERS.holdMs.trusted);
  });

  it('becomes a card when the standing yes ended over night', async () => {
    resume(NIGHT);
    const mail = standIn('mail.send');
    const parts = fakeParts({ start: NIGHT });
    await keep(parts);
    const { id } = held({ grant: mayMailAna(NIGHT), at: NIGHT, due: NIGHT + 10 * MINUTE });
    endGrants();
    await sleep(parts, MORNING - NIGHT);
    expect(mail.asked).toEqual([]);
    expect(effect(id)).toMatchObject({ state: 'waiting', why: 'Quail may not do this by itself any more.' });
    expect(parts.notices).toEqual([]);
  });

  it('becomes a card when it would go out too late after another wait', async () => {
    resume();
    standIn('mail.send');
    const { id } = held({ grant: mayMailAna(), at: NOW - HOUR, due: NOW - HOUR, until: NOW + 5 * MINUTE });
    await keep(fakeParts({ start: NOW }));
    expect(effect(id)).toMatchObject({
      state: 'waiting',
      why: 'It would go out too late: quail waits first, so you can stop it.',
    });
  });

  it('doesn’t run out while the Mac is locked and no phone is reached: it starts again at unlock', async () => {
    resume();
    const mail = standIn('mail.send');
    const parts = fakeParts({ start: NOW });
    parts.where = { state: 'locked', since: NOW };
    const keeper = await keep(parts);
    const { id } = held({ grant: mayMailAna(), due: NOW + 10 * MINUTE });
    await parts.clock.advance(HOUR);
    expect(effect(id)).toMatchObject({ state: 'held', due: NOW + 10 * MINUTE });
    // Told once that it is held, which a notification on the locked screen can stop.
    expect(parts.notices).toEqual([{ what: 'held', effect: id, due: NOW + 10 * MINUTE, title: 'Send a mail to Ana' }]);

    parts.where = { state: 'typing', since: parts.now(), back: parts.now() };
    keeper.poke('row');
    await parts.clock.advance(0);
    expect(effect(id)?.due).toBe(NOW + HOUR + 10 * MINUTE);
    expect(parts.notices).toHaveLength(2);
    await parts.clock.advance(10 * MINUTE + A_PASS);
    expect(mail.did).toHaveLength(1);
  });

  it('runs out on time while the Mac is locked when the phone is reached', async () => {
    resume();
    const mail = standIn('mail.send');
    const parts = fakeParts({ start: NOW });
    parts.where = { state: 'locked', since: NOW };
    parts.doorbell = fakeDoorbell();
    await keep(parts);
    held({ grant: mayMailAna(), due: NOW + 10 * MINUTE });
    await parts.clock.advance(10 * MINUTE + A_PASS);
    expect(mail.did).toHaveLength(1);
  });

  it('is put off a minute at a time while its performer says why, and asks after 4 hours', async () => {
    resume();
    const mail = Object.assign(standIn('mail.send'), { wait: () => 'You are writing to Ana yourself.' });
    const parts = fakeParts({ start: NOW });
    const { id } = held({ grant: mayMailAna(), due: NOW + 2 * MINUTE });
    await keep(parts);
    await parts.clock.advance(2 * MINUTE);
    expect(effect(id)).toEqual({ state: 'held', why: 'You are writing to Ana yourself.', due: NOW + 3 * MINUTE });
    await parts.clock.advance(4 * HOUR - MINUTE);
    expect(effect(id)?.state).toBe('held');
    await parts.clock.advance(3 * MINUTE);
    expect(effect(id)).toMatchObject({ state: 'waiting', why: 'You are writing to Ana yourself.' });
    expect(mail.asked).toEqual([]);
    expect(parts.notices).toEqual([]);
  });

  it('goes as soon as nothing speaks against it any more', async () => {
    resume();
    const mail = standIn('mail.send');
    let why: string | undefined = 'You are writing to Ana yourself.';
    Object.assign(mail, { wait: () => why });
    const parts = fakeParts({ start: NOW });
    held({ grant: mayMailAna(), due: NOW + 2 * MINUTE });
    await keep(parts);
    await parts.clock.advance(2 * MINUTE);
    expect(mail.asked).toEqual([]);
    why = undefined;
    await parts.clock.advance(MINUTE + A_PASS);
    expect(mail.did).toHaveLength(1);
  });

  it('is asked about when nobody can say whether now is a good time', async () => {
    resume();
    const wait = () => {
      throw new Error('no answer');
    };
    const mail = Object.assign(standIn('mail.send'), { wait });
    const { id } = held({ grant: mayMailAna(), due: NOW + 2 * MINUTE });
    const parts = fakeParts({ start: NOW });
    await keep(parts);
    await parts.clock.advance(2 * MINUTE);
    expect(effect(id)).toMatchObject({
      state: 'waiting',
      why: "Quail can't tell whether this is a good time for it: no answer.",
    });
    expect(mail.asked).toEqual([]);
  });

  it('needs no wait where it can be undone, so it is simply done when quail died just before it', async () => {
    resume();
    const todos = standIn('todo.add');
    const grant = mayAddTodos();
    held({ ...TODO, grant, at: NOW - MINUTE });
    const parts = fakeParts({ start: NOW });
    const keeper = await keep(parts);
    expect(todos.did).toHaveLength(1);
    expect(parts.notices).toEqual([]);

    // Whoever decided this one just now does it at once.
    held({ ...TODO, grant, at: NOW });
    keeper.poke('row');
    await parts.clock.advance(5 * SECOND);
    expect(todos.asked).toHaveLength(1);
    await parts.clock.advance(A_PASS);
    expect(todos.did).toHaveLength(2);
  });

  it('is announced first when quail died before it a while ago, also where it can be undone', async () => {
    resume(NOW - 6 * DAY);
    const todos = standIn('todo.add');
    const { id } = held({ ...TODO, grant: mayAddTodos(NOW - 6 * DAY), at: NOW - 6 * DAY });
    const parts = fakeParts({ start: NOW });
    parts.where = { state: 'locked', since: NOW - HOUR };
    const keeper = await keep(parts);
    expect([todos.asked, parts.notices]).toEqual([[], []]);

    parts.where = { state: 'typing', since: NOW, back: NOW };
    keeper.poke('row');
    await parts.clock.advance(0);
    const due = NOW + 10 * MINUTE;
    expect(parts.notices).toEqual([{ what: 'held', effect: id, due, title: 'Send a mail to Ana', again: true }]);
    await parts.clock.advance(10 * MINUTE - SECOND);
    expect(todos.asked).toEqual([]);
    await parts.clock.advance(A_PASS);
    expect(todos.did).toHaveLength(1);
  });
});

describe('what the owner is told is held or waits', () => {
  /** Writes a card that waits for the owner, made by `origin`. */
  const cardFrom = (origin: store.NewEffect['origin'], title = 'Send a mail to Ana') => {
    count++;
    return store.proposeRow(
      { ...MAIL, shown: { ...MAIL.shown, title } },
      {
        ...{ tool: 'mail', args: { n: count }, key: `key ${count}`, cause: `job:${count}` },
        ...{ control: OWNER_SAID, content: OWNER_SAID, model: 'ornith', origin, state: 'waiting' },
      },
      NOW,
    );
  };

  it('tells once of what a standing yes holds for them, with when it goes out', async () => {
    resume();
    standIn('mail.send');
    const parts = fakeParts({ start: NOW });
    await keep(parts);
    const { id } = held({ grant: mayMailAna(), due: NOW + 10 * MINUTE });
    await parts.clock.advance(A_PASS);
    expect(parts.notices).toEqual([{ what: 'held', effect: id, due: NOW + 10 * MINUTE, title: 'Send a mail to Ana' }]);
    await parts.clock.advance(5 * MINUTE);
    expect(parts.notices).toHaveLength(1);
  });

  it('tells nothing of what goes out at once, nor of what the owner said yes to themselves', async () => {
    resume();
    standIn('mail.send');
    const parts = fakeParts({ start: NOW });
    await keep(parts);
    held({ grant: mayMailAna() });
    held({ due: NOW + HOUR });
    await parts.clock.advance(A_PASS);
    expect(parts.notices).toEqual([]);
  });

  it('says once that something waits, for all the cards that came, and with its title only when there is one', async () => {
    resume();
    const parts = fakeParts({ start: NOW });
    await keep(parts);
    const { id } = cardFrom('mission');
    await parts.clock.advance(A_PASS);
    expect(parts.notices).toEqual([{ what: 'waiting', count: 1, title: 'Send a mail to Ana' }]);
    expect(store.readEffect(id)?.state).toBe('waiting');

    cardFrom('recall', 'Add an event');
    cardFrom('chat', 'Add a note');
    await parts.clock.advance(A_PASS);
    expect(parts.notices.slice(1)).toEqual([{ what: 'waiting', count: 3 }]);
  });

  it("leaves a card of initiative's to its nudge", async () => {
    resume();
    const parts = fakeParts({ start: NOW });
    await keep(parts);
    cardFrom('initiative');
    await parts.clock.advance(A_PASS);
    expect(parts.notices).toEqual([]);
    cardFrom('mission');
    await parts.clock.advance(A_PASS);
    // The count is of the cards it tells of.
    expect(parts.notices).toEqual([{ what: 'waiting', count: 1, title: 'Send a mail to Ana' }]);
  });

  it('tells nothing of what was there before the first keeper, and nothing while paused', async () => {
    resume();
    cardFrom('mission');
    held({ grant: mayMailAna(), due: NOW + HOUR });
    const parts = fakeParts({ start: NOW });
    await keep(parts);
    await parts.clock.advance(A_PASS);
    expect(parts.notices).toEqual([]);

    store.stopRunning(parts.now());
    await parts.clock.advance(A_PASS);
    cardFrom('mission', 'Add an event');
    await parts.clock.advance(A_PASS);
    expect(parts.notices).toEqual([]);
    resume(parts.now());
    await parts.clock.advance(A_PASS);
    expect(parts.notices).toEqual([{ what: 'waiting', count: 2 }]);
  });
});

describe('what can’t be taken back', () => {
  const EVENING = on(27, 22);
  const MORNING = on(28, 8, 4);
  const ANA_WROTE = 'Ana has written again since this was drafted.';
  /** What a planned one says as well, since a yes sends it at once by now. */
  const ANA_WROTE_AND_LATE = `${ANA_WROTE} Its time has passed. Say yes and it goes now.`;

  /** A keeper from `start` on, with a mail source that takes 3 seconds to bring the mail that came at 02:00. */
  const withSlowMail = (start: number) => {
    settings({ more: '[sources]\nmail = true' });
    resume(EVENING);
    const parts = fakeParts({ start });
    const source = fakeSource('mail');
    const { open } = source;
    const bring = () =>
      void parts.after(3 * SECOND, () => {
        if (parts.now() > on(28, 2)) source.write([mailFrom('again', { at: on(28, 2), thread: 'lunch' })]);
      });
    source.look = bring;
    source.open = (o) => {
      bring();
      return open(o);
    };
    parts.sources.push(source);
    const stale = () => (row("SELECT 1 FROM inbox WHERE thread = 'lunch'") ? ANA_WROTE : undefined);
    return { parts, mail: Object.assign(standIn('mail.send'), { stale }) };
  };
  const planned = () => held({ at: EVENING, due: on(28, 7, 50), notBefore: on(28, 7, 50) });

  it('doesn’t go out after a sleep before the sources could say what came meanwhile', async () => {
    const { parts, mail } = withSlowMail(EVENING);
    await keep(parts);
    const acts = [planned(), held({ grant: mayMailAna(EVENING), at: EVENING, due: MORNING - MINUTE })];
    await sleep(parts, MORNING - EVENING);
    await parts.clock.advance(3 * MINUTE);
    expect(mail.asked).toEqual([]);
    expect(effect(acts[0].id)).toMatchObject({ state: 'waiting', why: ANA_WROTE_AND_LATE });
    // Nobody could stop this one in the last two minutes, so its hold starts again.
    expect(effect(acts[1].id)?.state).toBe('held');
    await parts.clock.advance(10 * MINUTE + A_PASS);
    expect(mail.asked).toEqual([]);
    expect(effect(acts[1].id)).toMatchObject({ state: 'waiting', why: ANA_WROTE });
  });

  it('doesn’t go out after a start before that either, whoever decided it', async () => {
    const { parts, mail } = withSlowMail(MORNING);
    const acts = [
      planned(),
      held({ at: MORNING - MINUTE }),
      held({ grant: mayMailAna(EVENING), at: MORNING - 9 * MINUTE, due: MORNING + MINUTE }),
    ];
    await keep(parts);
    await parts.clock.advance(3 * MINUTE);
    expect(mail.asked).toEqual([]);
    expect(acts.map(({ id }) => effect(id)?.why)).toEqual([ANA_WROTE_AND_LATE, ANA_WROTE, ANA_WROTE]);
  });

  it.each<[string, (keeper: Keeper, parts: FakeParts) => void]>([
    ['at a start', () => {}],
    ['when the app says in between that the Mac woke', (keeper) => keeper.poke('woke')],
    ['when the Mac sleeps in between', (_, parts) => void (parts.shifted += MINUTE)],
  ])('waits for the sources however long what comes before they are opened takes, %s', async (_, inBetween) => {
    const { parts, mail } = withSlowMail(MORNING);
    const todos = standIn('todo.add');
    const { act } = todos;
    todos.act = (e, o) => new Promise((resolve) => void parts.after(59 * SECOND, () => resolve(act(e, o))));
    const acts = [1, 2, 3].map(() => held({ ...TODO, at: MORNING - MINUTE }));
    const { id } = held({ at: EVENING, due: MORNING - 2 * MINUTE, notBefore: MORNING - 2 * MINUTE });
    const wait = waitFor({ is: 'from', source: 'mail', who: `mail:${ANA}` }, { until: on(28, 3) });
    question({ until: on(28, 3) });
    const keeper = await keep(parts);
    await parts.clock.advance(SECOND);
    inBetween(keeper, parts);
    await parts.clock.advance(3 * MINUTE + 10 * SECOND);
    // The pass that opened the sources is over.
    expect(acts.map((e) => effect(e.id)?.state)).toEqual(['done', 'done', 'done']);
    expect(mail.asked).toEqual([]);
    expect(row('SELECT state FROM questions')?.state).toBe('open');
    expect(waitState(wait)).toBe('met');
    await parts.clock.advance(3 * MINUTE);
    expect(mail.asked).toEqual([]);
    expect(effect(id)).toMatchObject({ state: 'waiting', why: ANA_WROTE_AND_LATE });
  });

  it('goes out two minutes after a start when nothing came, and waits for nothing after that', async () => {
    resume();
    const mail = standIn('mail.send');
    const parts = fakeParts({ start: NOW });
    const first = held({ at: NOW - DAY, due: NOW - MINUTE, notBefore: NOW - MINUTE });
    await keep(parts);
    await parts.clock.advance(2 * MINUTE - SECOND);
    expect(mail.asked).toEqual([]);
    await parts.clock.advance(A_PASS);
    expect(mail.did.map((e) => e.id)).toEqual([first.id]);
    const at = parts.now() + MINUTE;
    held({ due: at, notBefore: at });
    await parts.clock.advance(MINUTE + A_PASS);
    expect(mail.did).toHaveLength(2);
  });
});

describe('a planned act that was not done', () => {
  const at = NOW + 3 * MINUTE;
  const planned = (o: Parameters<typeof held>[0] = {}) =>
    held({ at: NOW - DAY, due: at, notBefore: at, origin: 'mission', ...o });
  const asksAgain = (effect: number) => ({ what: 'failed', effect, how: 'again', title: 'Send a mail to Ana' });
  /** What one keeper tells while the time comes and goes, and what the next one does after it. */
  async function told(parts = fakeParts({ start: NOW })) {
    const keeper = await keep(parts);
    await parts.clock.advance(10 * MINUTE);
    const stopped = keeper.stop();
    await parts.clock.advance(SECOND);
    await stopped;
    const next = fakeParts({ start: parts.now() });
    await keep(next);
    await next.clock.advance(10 * MINUTE);
    expect(next.notices).toEqual([]);
    return parts.notices;
  }

  it('is told of once when it failed, and one that was not planned is not', async () => {
    resume();
    Object.assign(standIn('mail.send'), { acting: 'refuses' });
    const { id } = planned();
    const other = held({ at: NOW - MINUTE });
    expect(await told()).toEqual([{ what: 'failed', effect: id, title: 'Send a mail to Ana' }]);
    expect([id, other.id].map((n) => effect(n)?.state)).toEqual(['failed', 'failed']);
  });

  it('is told of once when it could not be begun three times and waits for an answer', async () => {
    resume();
    const mail = standIn('mail.send');
    mail.stale = () => {
      throw new Error('the disk is full');
    };
    const { id } = planned();
    expect(await told()).toEqual([asksAgain(id)]);
    expect(effect(id)?.state).toBe('waiting');
    expect(mail.asked).toEqual([]);
  });

  it('is told of once when it is new to the keeper as well', async () => {
    resume();
    standIn('mail.send');
    const parts = fakeParts({ start: NOW });
    await keep(parts);
    const { id } = planned({ due: NOW - 5 * HOUR, notBefore: NOW - 5 * HOUR });
    await parts.clock.advance(5 * MINUTE);
    expect(parts.notices).toEqual([asksAgain(id)]);
  });

  it('is told of when quail itself had proposed it, and its card is not tidied away as an old one', async () => {
    resume();
    Object.assign(standIn('mail.send'), { stale: () => 'Ana has written again.' });
    const { id } = planned({ origin: undefined });
    const other = card();
    expect(await told()).toEqual([asksAgain(id)]);
    expect(effect(id)?.state).toBe('waiting');
    expect(oldCards(NOW + DAY, 0)).toEqual([other.id]);
  });

  it('is told of once when its time ran out while the Mac was off', async () => {
    resume();
    const mail = standIn('mail.send');
    await (await keep(fakeParts({ start: NOW }))).stop();
    const { id } = planned({ until: NOW + 7 * DAY });
    const parts = fakeParts({ start: NOW + 8 * DAY });
    expect(await told(parts)).toEqual([{ what: 'failed', effect: id, how: 'over', title: 'Send a mail to Ana' }]);
    expect(effect(id)?.state).toBe('expired');
    expect(mail.asked).toEqual([]);
  });

  it('is told of once when it can’t be read: when it is due, and not again when its time runs out', async () => {
    resume();
    standIn('mail.send');
    const { id } = planned({ until: NOW + 6 * MINUTE });
    getDb().exec(`DROP TRIGGER effects_frozen; UPDATE effects SET shown = '{' WHERE id = ${id}`);
    const parts = fakeParts({ start: NOW });
    await keep(parts);
    await parts.clock.advance(2 * MINUTE);
    expect(parts.notices).toEqual([]);
    await parts.clock.advance(2 * MINUTE);
    expect(effect(id)?.state).toBe('held');
    expect(parts.notices).toEqual([{ what: 'failed', effect: id, how: 'unreadable' }]);
    await parts.clock.advance(5 * MINUTE);
    expect(effect(id)?.state).toBe('expired');
    expect(parts.notices).toHaveLength(1);
  });

  it('is told of once when it can’t be read and its time ran out while the Mac was off', async () => {
    resume();
    await (await keep(fakeParts({ start: NOW }))).stop();
    const { id } = planned({ until: NOW + 7 * DAY });
    getDb().exec(`DROP TRIGGER effects_frozen; UPDATE effects SET shown = '{' WHERE id = ${id}`);
    expect(await told(fakeParts({ start: NOW + 8 * DAY }))).toEqual([
      { what: 'failed', effect: id, how: 'unreadable' },
    ]);
  });

  it('is told of once when the records were replaced, also by the first keeper that tells of it', async () => {
    resume();
    await (await keep(fakeParts({ start: NOW }))).stop();
    store.dropStateRow('told:planned');
    const [{ id }, fresh] = [planned(), planned({ at: Date.now() })];
    const note = JSON.parse(readFileSync(epochPath(), 'utf8'));
    writeFileSync(epochPath(), JSON.stringify({ ...note, epoch: 'of another database' }));
    expect(await told()).toEqual([
      { what: 'failed', effect: id, how: 'replaced', title: 'Send a mail to Ana' },
      asksAgain(fresh.id),
    ]);
    expect([id, fresh.id].map((n) => effect(n)?.state)).toEqual(['expired', 'waiting']);
  });

  it('points to the card just like it that waits already, when it gave way to that one', async () => {
    resume();
    Object.assign(standIn('mail.send'), { stale: () => 'Ana has written again.' });
    const waits = planned();
    const alike = store.proposeRow(
      { ...MAIL, notBefore: at },
      {
        ...{ tool: 'mail', args: waits.args, key: 'alike', cause: 'job:alike', control: OWNER_SAID },
        ...{ content: OWNER_SAID, model: 'ornith', origin: 'mission', state: 'held', due: at, by: 'owner' },
      } as store.NewEffect,
      NOW - DAY,
    );
    expect(alike.digest).toBe(waits.digest);
    expect(await told()).toEqual([asksAgain(waits.id)]);
    expect(effect(alike.id)?.state).toBe('expired');
  });

  it('is told of when it gave way to a card that was not planned before', async () => {
    resume();
    Object.assign(standIn('mail.send'), { stale: () => 'Ana has written again.' });
    const parts = fakeParts({ start: NOW });
    const waits = card({ notBefore: at });
    await keep(parts);
    store.proposeRow(
      { ...MAIL, notBefore: at },
      {
        ...{ tool: 'mail', args: waits.args, key: 'alike', cause: 'job:alike', control: OWNER_SAID },
        ...{ content: OWNER_SAID, model: 'ornith', origin: 'mission', state: 'held', due: at, by: 'owner' },
      } as store.NewEffect,
      NOW,
    );
    await parts.clock.advance(5 * MINUTE);
    expect(parts.notices).toEqual([asksAgain(waits.id)]);
  });

  it('is not told of when it was ended on purpose, or had ended before there was anybody to tell', async () => {
    resume();
    standIn('mail.send');
    store.withdraw(planned({ until: NOW + DAY }).id, 'Its time had passed, so nothing was done.', NOW);
    const parts = fakeParts({ start: NOW });
    await keep(parts);
    const [stopped, answered] = [planned(), planned()];
    store.stopHeld(stopped.id);
    store.withdraw(answered.id, 'You answered it yourself.', NOW);
    await parts.clock.advance(10 * MINUTE);
    expect(parts.notices).toEqual([]);
  });

  it('is not told of when it was ended on purpose while a card just like it waits', async () => {
    resume();
    standIn('mail.send');
    const parts = fakeParts({ start: NOW });
    const waits = card({ notBefore: at });
    await keep(parts);
    const alike = store.proposeRow(
      { ...MAIL, notBefore: at },
      {
        ...{ tool: 'mail', args: waits.args, key: 'alike', cause: 'job:alike', control: OWNER_SAID },
        ...{ content: OWNER_SAID, model: 'ornith', origin: 'mission', state: 'held', due: at, by: 'owner' },
      } as store.NewEffect,
      NOW,
    );
    expect(alike.digest).toBe(waits.digest);
    store.withdraw(alike.id, 'You answered it yourself.', NOW);
    await parts.clock.advance(MINUTE);
    expect(parts.notices).toEqual([]);
  });

  it('is not told of when the owner never said yes to it, and its time passed on the card', async () => {
    resume();
    const { id } = card({ notBefore: at });
    const parts = fakeParts({ start: NOW });
    await keep(parts);
    store.withdraw(id, 'Its time had passed, so nothing was done.', NOW);
    await parts.clock.advance(MINUTE);
    expect(parts.notices).toEqual([]);
  });

  it('is not told of a second time once it is known that what nobody could tell of was not done', async () => {
    resume();
    Object.assign(standIn('mail.send'), { acting: 'breaks after', seeing: 'unsure' });
    const { id } = planned();
    const parts = fakeParts({ start: NOW });
    await keep(parts);
    await parts.clock.advance(5 * MINUTE);
    const unsure = [{ what: 'unknown', effect: id, title: 'Send a mail to Ana' }];
    expect(parts.notices).toEqual(unsure);
    getDb()
      .prepare(store.END)
      .run({ id, state: 'failed', receipt: null, why: 'You looked, and it was not done.', now: parts.now() });
    store.noteEffect(id, parts.now());
    await parts.clock.advance(MINUTE);
    expect(parts.notices).toEqual(unsure);
  });

  it('is told of by the next keeper when this one ended before it could', async () => {
    resume();
    Object.assign(standIn('mail.send'), { acting: 'refuses' });
    await (await keep(fakeParts({ start: NOW }))).stop();
    const { id } = planned();
    getDb().prepare("UPDATE effects SET state = 'sending' WHERE id = ?").run(id);
    getDb().prepare(store.END).run({ id, state: 'failed', receipt: null, why: 'The line went dead.', now: at });
    store.noteEffect(id, at);
    expect(await told(fakeParts({ start: at }))).toEqual([{ what: 'failed', effect: id, title: 'Send a mail to Ana' }]);
  });

  it('is told of though the notice about the one before it could not be given', async () => {
    resume();
    const mail = Object.assign(standIn('mail.send'), { acting: 'refuses' });
    const [first, second] = [planned(), planned()];
    const parts = fakeParts({ start: NOW });
    const { notify } = parts;
    parts.notify = (n) => {
      if (n.what === 'failed' && n.effect === first.id) throw new Error('the table is damaged');
      notify(n);
    };
    await keep(parts);
    await parts.clock.advance(5 * MINUTE);
    expect(mail.asked).toHaveLength(2);
    expect(parts.notices).toEqual([{ what: 'failed', effect: second.id, title: 'Send a mail to Ana' }]);
    expect(parts.logged).toContain(`The owner was not told of the act ${first.id}: the table is damaged`);
  });

  it('is told of once when a pause asks about it again', async () => {
    resume();
    standIn('mail.send');
    const grant = mayMailAna(NOW - DAY);
    const { id } = planned({ grant });
    const parts = fakeParts({ start: NOW });
    await keep(parts);
    store.stopRunning(NOW);
    await parts.clock.advance(5 * MINUTE);
    expect(effect(id)).toMatchObject({ state: 'waiting', why: 'The assistant was paused.' });
    expect(parts.notices).toEqual([asksAgain(id)]);
    // New to the keeper, and a pause before it ever saw it: one notice too, and not one of a new card beside it.
    const other = planned({ grant, shown: { ...MAIL.shown, body: 'The other one.' } });
    await parts.clock.advance(MINUTE);
    resume(parts.now());
    await parts.clock.advance(10 * MINUTE);
    expect(parts.notices).toEqual([asksAgain(id), asksAgain(other.id)]);
  });
});

describe('the rest of the acts', () => {
  it('says once that nobody can tell whether something happened', async () => {
    resume();
    Object.assign(standIn('todo.add'), { acting: 'breaks after', seeing: 'unsure' });
    const { id } = held({ ...TODO, at: NOW - MINUTE });
    const parts = fakeParts({ start: NOW });
    const keeper = await keep(parts);
    keeper.poke('row');
    await parts.clock.advance(0);
    await parts.clock.advance(MINUTE);
    expect(effect(id)?.state).toBe('unknown');
    expect(parts.notices).toEqual([{ what: 'unknown', effect: id, title: 'Send a mail to Ana' }]);
  });

  it('says so too when the owner paused quail in the middle of it', async () => {
    resume();
    const todos = Object.assign(standIn('todo.add'), { acting: 'breaks after' as const, seeing: 'unsure' as const });
    todos.onAct = () => void store.stopRunning(NOW);
    const { id } = held({ ...TODO, at: NOW - MINUTE });
    const parts = fakeParts({ start: NOW });
    await keep(parts);
    await parts.clock.advance(MINUTE);
    expect(effect(id)?.state).toBe('unknown');
    expect(parts.notices).toEqual([{ what: 'unknown', effect: id, title: 'Send a mail to Ana' }]);
  });

  it('shows it through the gate while paused, and nothing is done during the pause', async () => {
    resume();
    const todos = Object.assign(standIn('todo.add'), { acting: 'breaks after' as const, seeing: 'unsure' as const });
    todos.onAct = () => void store.stopRunning(NOW);
    const { id } = held({ ...TODO, at: NOW - MINUTE });
    const parts = fakeParts({ start: NOW });
    parts.where = { state: 'typing', since: NOW - MINUTE, back: NOW - MINUTE };
    parts.notify = (n) => askNotice(n, parts.now());
    const config = readConfig(configPath());
    parts.runners.push(...RUNNERS.map((make) => make(config, parts)));
    await keep(parts, config);
    await parts.clock.advance(MINUTE);
    expect(effect(id)?.state).toBe('unknown');
    expect(store.savedState().running).toBe(false);
    expect(parts.shown.map((s) => s.notice)).toEqual([{ what: 'unknown', effect: id, title: 'Send a mail to Ana' }]);
    // What a standing yes would do in the pause waits for the owner instead.
    const other = held({ ...TODO, grant: mayAddTodos(), at: parts.now() });
    await parts.clock.advance(A_PASS);
    expect(todos.did).toHaveLength(1);
    expect(effect(other.id)?.state).toBe('waiting');
    expect(parts.shown).toHaveLength(1);
  });

  it('says so after the next start when quail was ended in the middle of it, and never a second time', async () => {
    resume();
    Object.assign(standIn('todo.add'), { acting: 'hangs after', seeing: 'unsure' });
    const { id } = held({ ...TODO, at: NOW - MINUTE });
    const first = fakeParts({ start: NOW });
    const keeper = await keep(first);
    const stopped = keeper.stop();
    await aTurn();
    await first.clock.advance(MINUTE);
    await stopped;
    await aTurn();
    expect(effect(id)?.state).toBe('unknown');
    expect(first.notices).toEqual([]);
    const [second, third] = [fakeParts({ start: NOW + HOUR }), fakeParts({ start: NOW - HOUR })];
    await (await keep(second)).stop();
    await keep(third);
    expect(second.notices).toEqual([{ what: 'unknown', effect: id, title: 'Send a mail to Ana' }]);
    expect(third.notices).toEqual([]);
  });

  it('says nothing of one that nobody could tell of before there was a keeper', async () => {
    resume();
    Object.assign(standIn('mail.send'), { seeing: 'unsure' });
    const { id } = held({ at: NOW - HOUR });
    getDb().exec(`UPDATE effects SET state = 'sending' WHERE id = ${id}`);
    await settleUnfinished(NOW);
    expect(effect(id)?.state).toBe('unknown');
    const parts = fakeParts({ start: NOW });
    await keep(parts);
    await parts.clock.advance(A_PASS);
    expect(parts.notices).toEqual([]);
  });

  it('says nothing of one that the owner has looked after before quail could tell them', async () => {
    resume();
    await (await keep(fakeParts({ start: NOW }))).stop();
    Object.assign(standIn('mail.send'), { seeing: 'unsure' });
    const [known, unknown] = [held({ at: NOW - HOUR }), held({ at: NOW - HOUR })];
    getDb().exec("UPDATE effects SET state = 'sending'");
    await settleUnfinished(NOW);
    getDb()
      .prepare(store.END)
      .run({ id: known.id, state: 'failed', receipt: null, why: 'It is not in Sent.', now: NOW });
    const parts = fakeParts({ start: NOW });
    await keep(parts);
    expect(parts.notices).toEqual([{ what: 'unknown', effect: unknown.id, title: 'Send a mail to Ana' }]);
  });

  it('looks after what a quail left in the middle when it died, and never does it again', async () => {
    resume();
    const mail = standIn('mail.send');
    const { id } = held({ at: NOW - HOUR });
    getDb().exec(`UPDATE effects SET state = 'sending' WHERE id = ${id}`);
    await keep(fakeParts({ start: NOW }));
    expect(mail.looked).toHaveLength(1);
    expect(mail.asked).toEqual([]);
    expect(effect(id)?.state).toBe('failed');
  });

  it('ends a card nobody answered in time', async () => {
    resume();
    const { id } = card({ until: NOW + 3 * MINUTE });
    const parts = fakeParts({ start: NOW });
    await keep(parts);
    await parts.clock.advance(3 * MINUTE - SECOND);
    expect(effect(id)?.state).toBe('waiting');
    await parts.clock.advance(A_PASS);
    expect(effect(id)).toMatchObject({ state: 'expired', why: 'Nobody answered in time.' });
    expect(row('SELECT kind FROM inbox WHERE external = ?', `effect:${id}`)?.kind).toBe('effect.expired');
  });

  it('doesn’t end a card after a sleep, or at a start, before a No that was given in time could come', async () => {
    resume();
    const cards = [card({ until: NOW + HOUR }), card({ until: NOW + HOUR }), card({ until: NOW - HOUR })];
    const states = () => cards.map(({ id }) => effect(id)?.state);
    const parts = fakeParts({ start: NOW });
    await keep(parts);
    await parts.clock.advance(MINUTE);
    expect(states()).toEqual(['waiting', 'waiting', 'waiting']);
    await parts.clock.advance(2 * MINUTE);
    expect(states()).toEqual(['waiting', 'waiting', 'expired']);
    await sleep(parts, 9 * HOUR);
    await parts.clock.advance(MINUTE);
    const { changes } = getDb()
      .prepare("UPDATE effects SET state = 'declined', changed = ? WHERE id = ? AND state = 'waiting'")
      .run(parts.now(), cards[0].id);
    expect(changes).toBe(1);
    await parts.clock.advance(2 * MINUTE);
    expect(states()).toEqual(['declined', 'expired', 'expired']);
  });

  it('asks about one it can’t begin after three tries, and does the others all the same', async () => {
    resume();
    const todos = standIn('todo.add');
    const stale = (e: EffectRow) => {
      if (e.args.n === bad.args.n) throw new Error('the disk is full');
      return undefined;
    };
    Object.assign(todos, { stale });
    const bad = held({ ...TODO, at: NOW - MINUTE });
    const good = held({ ...TODO, at: NOW - MINUTE });
    const parts = fakeParts({ start: NOW });
    await keep(parts);
    expect(todos.did.map((e) => e.id)).toEqual([good.id]);
    expect(effect(bad.id)?.state).toBe('held');
    await parts.clock.advance(3 * A_PASS);
    expect(effect(bad.id)).toMatchObject({ state: 'waiting', why: "Quail couldn't begin this: the disk is full." });
    expect(parts.logged.filter((line) => line.includes('the disk is full'))).toHaveLength(1);
  });

  it('does the others too when one can neither be begun nor asked about', async () => {
    resume();
    const mail = standIn('mail.send');
    const stuck = held({ at: NOW - MINUTE });
    getDb().exec(`CREATE TRIGGER stuck BEFORE UPDATE ON effects WHEN old.id = ${stuck.id}
      BEGIN SELECT RAISE(ABORT, 'damaged'); END`);
    const parts = fakeParts({ start: NOW });
    await keep(parts);
    await parts.clock.advance(4 * MINUTE);
    const later = held({ at: parts.now() - 20 * SECOND });
    await parts.clock.advance(A_PASS);
    expect(mail.did.map((e) => e.id)).toEqual([later.id]);
    expect(effect(stuck.id)?.state).toBe('held');
    expect(parts.logged).toEqual([
      `The act ${stuck.id} was not begun: damaged`,
      `The act ${stuck.id} was not asked about again: damaged`,
    ]);
  });

  it.each([
    [
      'a held one in a pause',
      () => held({ grant: mayMailAna(), due: NOW + HOUR }),
      () => held({ grant: 1, due: NOW + HOUR }),
    ],
    ['a card whose time is up', () => card({ until: NOW + SECOND }), () => card({ until: NOW + SECOND })],
  ])('looks after the others when one can’t be changed: %s', async (what, first, second) => {
    resume();
    const [stuck, other] = [first(), second()];
    getDb().exec(`CREATE TRIGGER stuck BEFORE UPDATE ON effects WHEN old.id = ${stuck.id}
      BEGIN SELECT RAISE(ABORT, 'damaged'); END`);
    const parts = fakeParts({ start: NOW });
    await keep(parts);
    if (what.includes('pause')) store.stopRunning(NOW);
    await parts.clock.advance(2 * MINUTE + 2 * A_PASS);
    expect(effect(stuck.id)?.state).toBe(stuck.state);
    expect(effect(other.id)?.state).not.toBe(other.state);
    const about = parts.logged.filter((line) => line.includes('damaged'));
    expect(about).toEqual([expect.stringContaining(`act ${stuck.id} `)]);
  });

  it('never does a row that can’t be read', async () => {
    resume();
    const mail = standIn('mail.send');
    const { id } = held({ at: NOW - MINUTE });
    getDb().exec(`DROP TRIGGER effects_frozen; UPDATE effects SET shown = '{' WHERE id = ${id}`);
    await keep(fakeParts({ start: NOW }));
    expect(mail.asked).toEqual([]);
    expect(effect(id)?.state).toBe('held');
  });
});

describe('what an error says', () => {
  const fails = () => {
    throw new Error(ODD_WORDS);
  };

  it('is one clean sentence wherever it is kept for the owner', async () => {
    resume();
    Object.assign(standIn('mail.send'), { stale: fails });
    Object.assign(standIn('message.send'), { wait: fails });
    const parts = fakeParts({ start: NOW });
    parts.sources.push(Object.assign(fakeSource('schedules'), { failing: ODD_WORDS }));
    parts.runners.push(Object.assign(fakeRunner('missions'), { works: async () => fails() }));
    const grant = store.addGrant(
      {
        kind: 'message.send',
        scope: 'to:1',
        from: 'anyone',
        mayTell: [],
        mission: null,
        perDay: 9,
        expires: NOW + DAY,
      },
      { said: 'Write to Ana.', on: 'desktop', now: NOW },
    );
    const stale = held({ at: NOW - MINUTE });
    const wait = held({ kind: 'message.send', scope: 'to:1', recipients: ['1'], grant });
    store.wake('missions', 'a', { due: NOW });
    await keep(parts);
    await parts.clock.advance(3 * MINUTE);
    expect(effect(stale.id)?.why).toMatch(CLEANED);
    expect(effect(wait.id)?.why).toMatch(CLEANED);
    expect(row('SELECT said FROM jobs')?.said).toMatch(CLEANED);
    expect(row('SELECT said FROM sources')?.said).toMatch(CLEANED);
  });
});

describe('the sources', () => {
  it('has a process only for one that is switched on, from the moment it is to the moment it isn’t', async () => {
    resume();
    const parts = fakeParts({ start: NOW });
    const [mail, calendar, pages, schedules] = (['mail', 'calendar', 'pages', 'schedules'] as const).map(fakeSource);
    parts.sources.push(mail, calendar, pages, schedules);
    await keep(parts);
    expect([mail.opened, calendar.opened, pages.opened]).toEqual([[], [], []]);
    expect(schedules.isOpen).toBe(true);

    settings({ more: '[sources]\nmail = true' });
    await parts.clock.advance(2 * SECOND);
    expect([mail.isOpen, calendar.isOpen]).toEqual([true, false]);

    settings();
    await parts.clock.advance(2 * SECOND);
    expect(mail.isOpen).toBe(false);
    expect(schedules.opened).toHaveLength(1);
  });

  it('gives each its own cursor back, and keeps nothing one writes after it was ended', async () => {
    resume();
    const parts = fakeParts({ start: NOW });
    const source = fakeSource('schedules');
    parts.sources.push(source);
    const keeper = await keep(parts);
    expect(source.opened).toEqual([undefined]);
    source.write([mailFrom('1')], { last: 7 });
    await keeper.stop();
    source.write([mailFrom('2')], { last: 8 });
    expect(rows('SELECT external FROM inbox')).toEqual([{ external: 'in:1' }]);
    await keep(parts);
    expect(source.opened).toEqual([undefined, { last: 7 }]);
  });

  it('writes the rows and the cursor in one, so a crash repeats a batch and skips none', async () => {
    resume();
    const parts = fakeParts({ start: NOW });
    const source = fakeSource('schedules');
    parts.sources.push(source);
    await keep(parts);
    const broken = mailFrom('2', { title: null as unknown as string });
    expect(() => source.write([mailFrom('1'), broken], { last: 2 })).toThrow();
    expect(rows('SELECT external FROM inbox')).toEqual([]);
    expect(row("SELECT cursor FROM sources WHERE name = 'schedules'")?.cursor).toBeNull();
  });

  it('opens one that fails again after 5 seconds, 30 seconds, and then every 5 minutes, and says so once', async () => {
    resume();
    const parts = fakeParts({ start: NOW });
    const source = Object.assign(fakeSource('schedules'), { failing: 'no answer' });
    parts.sources.push(source);
    await keep(parts);
    const tries = async (ms: number) => {
      await parts.clock.advance(ms);
      return source.opened.length;
    };
    expect(await tries(4 * SECOND)).toBe(1);
    expect(await tries(SECOND)).toBe(2);
    expect(parts.notices).toEqual([]);
    expect(await tries(29 * SECOND)).toBe(2);
    expect(await tries(SECOND)).toBe(3);
    expect(await tries(5 * MINUTE - SECOND)).toBe(3);
    expect(await tries(SECOND)).toBe(4);
    expect(await tries(10 * MINUTE)).toBe(6);
    expect(parts.notices).toEqual([{ what: 'source', source: 'schedules' }]);
    expect(row("SELECT state, said FROM sources WHERE name = 'schedules'")).toEqual({
      state: 'failed',
      said: 'Quail tries again every 5 minutes. The last time it said: no answer.',
    });
  });

  it('starts again with 5 seconds when one broke off that had held for a while', async () => {
    resume();
    const parts = fakeParts({ start: NOW });
    const source = fakeSource('schedules');
    parts.sources.push(source);
    await keep(parts);
    for (let i = 0; i < 4; i++) {
      await parts.clock.advance(10 * MINUTE);
      parts.shifted -= HOUR; // whatever the clock says, it had held
      source.breakOff('the line went dead');
      await aTurn();
      await parts.clock.advance(5 * SECOND);
    }
    expect(source.opened).toHaveLength(5);
    expect(source.isOpen).toBe(true);
    expect(parts.notices).toEqual([]);
  });

  it('says once when one was refused, and keeps what it said of itself', async () => {
    resume();
    const parts = fakeParts({ start: NOW });
    const source = fakeSource('schedules');
    parts.sources.push(source);
    await keep(parts);
    const denied = { state: 'denied', said: 'Allow it in System Settings.' } as const;
    source.health(denied);
    source.health(denied);
    source.breakOff('refused');
    await parts.clock.advance(20 * MINUTE);
    expect(row("SELECT state, said FROM sources WHERE name = 'schedules'")).toEqual(denied);
    expect(parts.notices).toEqual([{ what: 'source', source: 'schedules' }]);
  });
});

describe('a source', () => {
  const watched = async (source: FakeSource) => {
    resume();
    const parts = fakeParts({ start: NOW });
    parts.sources.push(source);
    return { parts, source, keeper: await keep(parts) };
  };
  const health = () => row("SELECT state, said FROM sources WHERE name = 'schedules'");

  it('of pages has the switch of the missions', () => {
    const known = DEFAULTS.assistant as { missions?: boolean };
    known.missions = false;
    try {
      const config = readConfig(configPath());
      expect(isSwitchedOn('pages', config)).toBe(false);
      Object.assign(config.assistant, { missions: true });
      expect(isSwitchedOn('pages', config)).toBe(true);
    } finally {
      delete known.missions;
    }
  });

  it('that quail has no setting for is off, whatever a line in config.toml says', () => {
    settings({ more: 'missions = true\n[sources]\nmail = true\nmessages = true\nscreen = true' });
    const config = readConfig(configPath());
    const names = ['mail', 'messages', 'screen', 'pages'] as const;
    expect(names.map((name) => isSwitchedOn(name, config))).toEqual([true, false, false, false]);
  });

  it('that ends by itself broke off, and is opened again', async () => {
    const source = fakeSource('schedules');
    const open = vi.fn(async () => {});
    source.open = open;
    const { parts } = await watched(source);
    expect(open).toHaveBeenCalledTimes(1);
    await parts.clock.advance(5 * SECOND);
    expect(open).toHaveBeenCalledTimes(2);
  });

  it('is not spoken for any more by a line that broke off, once it was opened again', async () => {
    const { parts, source } = await watched(fakeSource('schedules'));
    const { write, health: say } = source;
    write([mailFrom('1')], { last: 5 });
    source.breakOff('the line went dead');
    await aTurn();
    write([mailFrom('2')], { last: 6 });
    await parts.clock.advance(5 * SECOND);
    expect(source.opened).toEqual([undefined, { last: 5 }]);
    source.write([mailFrom('3')], { last: 9 });
    write([mailFrom('4')], { last: 6 });
    say({ state: 'offline', said: 'the old line' });
    expect(health()).toEqual({ state: 'ok', said: null });
    expect(row('SELECT cursor FROM sources')?.cursor).toBe('{"last":9}');
    expect(rows('SELECT external FROM inbox')).toEqual([{ external: 'in:1' }, { external: 'in:3' }]);
  });

  it('that waits to be opened again is opened at once after a sleep', async () => {
    const { parts, source } = await watched(Object.assign(fakeSource('schedules'), { failing: 'no network' }));
    await parts.clock.advance(MINUTE);
    expect(source.opened).toHaveLength(3);
    source.failing = undefined;
    await sleep(parts, HOUR);
    expect(source.opened).toHaveLength(4);
    expect(source.looks).toBe(0);
    await parts.clock.advance(10 * MINUTE);
    expect(source.opened).toHaveLength(4);
  });

  it('works as soon as it brings something, and what it says after its end counts for nothing', async () => {
    const { source, keeper } = await watched(fakeSource('schedules'));
    expect(health()?.state).toBe('starting');
    source.write([]);
    expect(health()?.state).toBe('ok');
    await keeper.stop();
    source.health({ state: 'denied' });
    expect(health()?.state).toBe('ok');
  });

  it('keeps what it said of itself when it breaks off again and again', async () => {
    const source = fakeSource('schedules');
    const said = { state: 'offline', said: 'No network.' } as const;
    source.open = ({ health: say }) => {
      say(said);
      return Promise.reject(new Error('ENETDOWN'));
    };
    const { parts } = await watched(source);
    await parts.clock.advance(20 * MINUTE);
    expect(health()).toEqual(said);
    expect(parts.notices).toEqual([]);
  });

  it('is spoken of again when it fails after it had worked', async () => {
    const { parts, source } = await watched(fakeSource('schedules'));
    for (const state of ['denied', 'ok', 'denied'] as const) source.health({ state });
    expect(parts.notices).toHaveLength(2);
  });
});

describe('the inbox', () => {
  it('has no old news for a feature that is switched on after a month, and each new row once, oldest first', async () => {
    resume();
    for (let day = 30; day > 0; day--) store.addToInbox(mailFrom(`old ${day}`), NOW - day * DAY);
    const parts = fakeParts({ start: NOW });
    const runner = Object.assign(fakeRunner('initiative'), { isOn: false });
    parts.runners.push(runner);
    const keeper = await keep(parts);
    runner.isOn = true;
    await parts.clock.advance(A_PASS);
    expect(runner.read).toEqual([]);

    store.addToInbox(mailFrom('new 1'), NOW);
    store.addToInbox(mailFrom('new 2'), NOW);
    keeper.poke('row');
    await parts.clock.advance(A_PASS);
    expect(runner.read.map((i) => i.external)).toEqual(['in:new 1', 'in:new 2']);
  });

  it('forgets where a feature was when that is switched off, so what came meanwhile is no news either', async () => {
    resume();
    const parts = fakeParts({ start: NOW });
    const runner = fakeRunner('initiative');
    parts.runners.push(runner);
    await keep(parts);
    runner.isOn = false;
    await parts.clock.advance(A_PASS);
    store.addToInbox(mailFrom('while off'), NOW);
    runner.isOn = true;
    await parts.clock.advance(A_PASS);
    expect(runner.read).toEqual([]);
  });

  it('begins where a feature says it does', async () => {
    resume();
    for (const id of ['1', '2', '3']) store.addToInbox(mailFrom(id), NOW);
    const parts = fakeParts({ start: NOW });
    const runner = fakeRunner('missions', { since: () => 1 });
    parts.runners.push(runner);
    await keep(parts);
    expect(runner.read.map((i) => i.id)).toEqual([2, 3]);
  });

  it('hands out what came in a week’s pause, and each of it says that it is old', async () => {
    resume(NOW - 7 * DAY);
    const parts = fakeParts({ start: NOW - 7 * DAY });
    const source = fakeSource('schedules');
    const runner = fakeRunner('initiative');
    parts.sources.push(source);
    parts.runners.push(runner);
    const keeper = await keep(parts);
    store.stopRunning(parts.now());
    await parts.clock.advance(MINUTE);
    await sleep(parts, 7 * DAY - MINUTE);
    resume();
    keeper.poke('resume');
    await parts.clock.advance(0);
    source.write([mailFrom('on Monday', { at: NOW - 5 * DAY }), mailFrom('just now')]);
    await parts.clock.advance(A_PASS);
    expect(runner.read.map((i) => [i.external, isOld(i)])).toEqual([
      ['in:on Monday', true],
      ['in:just now', false],
    ]);
  });

  it('hands out 200 rows at a time, and all of them without a wait', async () => {
    resume();
    const parts = fakeParts({ start: NOW });
    const runner = fakeRunner('initiative');
    const batches: number[] = [];
    runner.onNews = (items) => void batches.push(items.length);
    parts.runners.push(runner);
    const keeper = await keep(parts);
    for (let i = 0; i < 450; i++) store.addToInbox(mailFrom(String(i)), NOW);
    keeper.poke('row');
    await parts.clock.advance(0);
    expect(batches).toEqual([200, 200, 50]);
  });

  it('gives a feature that failed the same rows again, and holds up no other', async () => {
    resume();
    const parts = fakeParts({ start: NOW });
    const [bad, good] = [fakeRunner('initiative'), fakeRunner('missions')];
    let isBroken = true;
    bad.onNews = (_, wake) => {
      wake({ ref: 'half done' });
      if (isBroken) throw new Error('broken');
    };
    parts.runners.push(bad, good);
    const keeper = await keep(parts);
    store.addToInbox(mailFrom('1'), NOW);
    keeper.poke('row');
    await parts.clock.advance(0);
    expect(good.read).toHaveLength(1);
    expect(jobsOf('initiative')).toEqual([]);
    isBroken = false;
    await parts.clock.advance(A_PASS);
    expect(bad.read).toHaveLength(1);
    expect(jobsOf('initiative')).toHaveLength(1);
  });

  it('leaves out a row that can’t be read', async () => {
    resume();
    const parts = fakeParts({ start: NOW });
    const runner = fakeRunner('initiative');
    parts.runners.push(runner);
    const keeper = await keep(parts);
    store.addToInbox(mailFrom('1'), NOW);
    store.addToInbox(mailFrom('2'), NOW);
    getDb().exec("UPDATE inbox SET data = '{' WHERE external = 'in:1'");
    keeper.poke('row');
    await parts.clock.advance(A_PASS);
    expect(runner.read.map((i) => i.external)).toEqual(['in:2']);
  });
});

describe('what somebody waits for', () => {
  const withMissions = async () => {
    resume();
    const parts = fakeParts({ start: NOW });
    const runner = fakeRunner('missions');
    parts.runners.push(runner);
    return { parts, runner, keeper: await keep(parts) };
  };
  const meets = async (match: Match, item: NewItem) => {
    const { parts, keeper } = await withMissions();
    const wait = waitFor(match);
    store.addToInbox(item, NOW);
    keeper.poke('row');
    await parts.clock.advance(0);
    return waitState(wait) === 'met';
  };
  const reply: Match = { is: 'reply', messageIds: ['ours'], thread: 'first' };
  const mail = (data: Record<string, unknown>, o: Partial<NewItem> = {}) =>
    mailFrom('new', { data: { from: ANA, messageId: 'new', references: [], ...data } as NewItem['data'], ...o });

  it.each<[string, Match, NewItem, boolean]>([
    ['an answer to the mail itself', reply, mail({ inReplyTo: 'ours' }), true],
    ['an answer to an answer', reply, mail({ references: ['first', 'ours'] }), true],
    ['another mail in the thread', reply, mail({}, { thread: 'first' }), true],
    ['a mail about something else', reply, mail({}), false],
    ['a mail that a machine sent', reply, mail({ inReplyTo: 'ours', auto: true }), false],
    ['a mail of the owner’s in the thread', reply, mail({}, { thread: 'first', kind: 'mail.sent' }), false],
    ['one the owner wrote elsewhere', reply, mail({}, { thread: 'first', who: 'owner' }), false],
    ['no thread, for a wait without one', { is: 'reply', messageIds: [] }, mail({}, { thread: undefined }), false],
    ['a mail from Ana', { is: 'from', source: 'mail', who: `mail:${ANA}` }, mail({}), true],
    ['one a machine sent for her', { is: 'from', source: 'mail', who: `mail:${ANA}` }, mail({ auto: true }), false],
    ['one from before', { is: 'from', source: 'mail', who: `mail:${ANA}` }, mail({}, { kind: 'mail.old' }), false],
    ['one from Bob', { is: 'from', source: 'mail', who: 'mail:bob@example.com' }, mail({}), false],
    ['another place', { is: 'from', source: 'messages', who: `mail:${ANA}` }, mail({}), false],
    ['a thing that changed', { is: 'changed', source: 'mail', external: 'in:new' }, mail({}), true],
    ['a mail a machine sent', { is: 'changed', source: 'mail', external: 'in:new' }, mail({ auto: true }), false],
    ['another thing', { is: 'changed', source: 'calendar', external: 'in:new' }, mail({}), false],
    ['an act', { is: 'effect', id: 3 }, mail({}, { source: 'quail', external: 'effect:3' }), true],
    ['another act', { is: 'effect', id: 4 }, mail({}, { source: 'quail', external: 'effect:3' }), false],
    ['a mail that calls itself an act', { is: 'effect', id: 3 }, mail({}, { external: 'effect:3' }), false],
    ['a question', { is: 'question', id: 3 }, mail({}, { source: 'quail', external: 'question:3' }), true],
    ['a time, which no row meets', { is: 'time' }, mail({}), false],
  ])('%s', async (_, match, item, isMet) => {
    expect(await meets(match, item)).toBe(isMet);
  });

  it('is told once, with the row that came and who waits', async () => {
    const { parts, runner, keeper } = await withMissions();
    const wait = waitFor(reply);
    store.addToInbox(mail({ inReplyTo: 'ours' }), NOW);
    keeper.poke('row');
    await parts.clock.advance(MINUTE);
    expect(row('SELECT state, met_by FROM waits WHERE id = ?', wait)).toEqual({ state: 'met', met_by: 1 });
    expect(runner.jobs).toMatchObject([{ ref: 'a', who: 'person', woke: [{ external: 'in:new' }] }]);
  });

  it('is found when it came before anybody waited, but not when it is older than that', async () => {
    const { parts, keeper } = await withMissions();
    store.addToInbox(mail({ inReplyTo: 'ours' }), NOW);
    await parts.clock.advance(A_PASS);
    const [open, tooOld] = [waitFor(reply), waitFor(reply, { ref: 'b', since: 1 })];
    keeper.poke('row');
    await parts.clock.advance(0);
    expect([waitState(open), waitState(tooOld)]).toEqual(['met', 'open']);
  });

  it('ends the others of its group and no others', async () => {
    const { parts, keeper } = await withMissions();
    const waits = [
      waitFor(reply, { group: 'g' }),
      waitFor({ is: 'effect', id: 9 }, { group: 'g' }),
      waitFor({ is: 'effect', id: 9 }, { group: 'h' }),
      waitFor({ is: 'effect', id: 9 }, { group: 'g', ref: 'b' }),
      waitFor({ is: 'effect', id: 9 }),
    ];
    store.addToInbox(mail({ inReplyTo: 'ours' }), NOW);
    keeper.poke('row');
    await parts.clock.advance(0);
    expect(waits.map(waitState)).toEqual(['met', 'dropped', 'open', 'open', 'open']);
  });

  it('of a group is told of the first row that came alone', async () => {
    const { parts, runner, keeper } = await withMissions();
    waitFor(reply, { group: 'g' });
    waitFor({ is: 'effect', id: 9 }, { group: 'g' });
    store.addToInbox(mail({ inReplyTo: 'ours' }), NOW);
    store.addToInbox(mail({}, { source: 'quail', external: 'effect:9' }), NOW);
    keeper.poke('row');
    await parts.clock.advance(MINUTE);
    expect(runner.jobs.map((j) => j.woke.map((i) => i.external))).toEqual([['in:new']]);
  });

  it.each([
    ['what is waited for', "match = '{'"],
    ['its group', "grp = x'37'"],
  ])('is over when its time has passed though %s can’t be read, and whoever waited hears of it', async (_, damage) => {
    const { parts, runner } = await withMissions();
    const wait = waitFor(reply, { until: NOW + MINUTE });
    getDb().exec(`UPDATE waits SET ${damage}`);
    await parts.clock.advance(MINUTE + A_PASS);
    expect(waitState(wait)).toBe('open');
    await parts.clock.advance(MINUTE + A_PASS);
    expect(waitState(wait)).toBe('passed');
    expect(runner.jobs).toMatchObject([{ ref: 'a', woke: [] }]);
  });

  it.each([
    ['its ref', "ref = x'37'"],
    ['its feature', "runner = x'37'"],
    ['a feature that quail doesn’t have', "runner = 'somebody'"],
  ])('wakes nobody when nobody can tell who waited, by %s, and the log says so once', async (_, damage) => {
    const { parts } = await withMissions();
    const wait = waitFor(reply, { until: NOW + MINUTE });
    getDb().exec(`UPDATE waits SET ${damage}`);
    await parts.clock.advance(HOUR);
    expect(waitState(wait)).toBe('passed');
    expect(rows('SELECT * FROM jobs')).toEqual([]);
    expect(parts.logged).toEqual([`The wait ${wait} was over, and quail can't read who waited for it.`]);
  });

  it('ends the others of its group also when it can’t be read itself, so that nobody is woken twice', async () => {
    const { parts, runner } = await withMissions();
    const waits = [
      waitFor(reply, { until: NOW + 5 * MINUTE, group: 'g' }),
      waitFor({ is: 'time' }, { until: NOW + 30 * MINUTE, group: 'g' }),
      waitFor({ is: 'time' }, { group: 'h' }),
    ];
    getDb().exec(`UPDATE waits SET match = '{' WHERE id = ${waits[0]}`);
    await parts.clock.advance(HOUR);
    expect(waits.map(waitState)).toEqual(['passed', 'dropped', 'open']);
    expect(runner.jobs).toMatchObject([{ ref: 'a', woke: [] }]);
  });

  it('that belongs to no group ends alone', async () => {
    const { parts, keeper } = await withMissions();
    const waits = [waitFor(reply), waitFor({ is: 'effect', id: 9 })];
    store.addToInbox(mail({ inReplyTo: 'ours' }), NOW);
    keeper.poke('row');
    await parts.clock.advance(0);
    expect(waits.map(waitState)).toEqual(['met', 'open']);
  });

  it('is over when its time has passed, and whoever waited hears of it', async () => {
    const { parts, runner } = await withMissions();
    const waits = [
      waitFor({ is: 'time' }, { until: NOW + 5 * MINUTE, group: 'g' }),
      waitFor(reply, { until: NOW + HOUR, group: 'g' }),
      waitFor(reply, { until: NOW + HOUR, ref: 'b' }),
    ];
    await parts.clock.advance(5 * MINUTE + A_PASS);
    expect(waits.map(waitState)).toEqual(['passed', 'dropped', 'open']);
    expect(runner.jobs.map(({ ref, woke }) => [ref, woke])).toEqual([['a', []]]);
  });

  it('of the owner lapses when they don’t answer in time, and that is an answer too', async () => {
    const { parts, runner } = await withMissions();
    question({ until: NOW + 5 * MINUTE, label: FROM_A_STRANGER });
    const wait = waitFor({ is: 'question', id: 1 });
    await parts.clock.advance(4 * MINUTE);
    expect(row('SELECT state FROM questions')?.state).toBe('open');
    await parts.clock.advance(MINUTE + A_PASS);
    expect(row('SELECT state FROM questions')?.state).toBe('lapsed');
    expect(waitState(wait)).toBe('met');
    expect(runner.read).toMatchObject([
      { kind: 'question.lapsed', external: 'question:1', title: 'Which day?', label: FROM_A_STRANGER },
    ]);
  });

  it('isn’t over after a sleep before the sources could say who answered meanwhile', async () => {
    const { parts, runner, keeper } = await withMissions();
    const waits = [
      waitFor(reply, { until: NOW + 2 * HOUR }),
      waitFor({ is: 'time' }, { until: NOW + 2 * HOUR, group: 'g', ref: 'b' }),
      waitFor(reply, { until: NOW + DAY, group: 'g', ref: 'b' }),
      waitFor({ is: 'reply', messageIds: ['another'] }, { until: NOW + 2 * HOUR, ref: 'c' }),
      waitFor({ is: 'time' }, { until: NOW + 2 * HOUR, ref: 'd' }),
    ];
    question({ until: NOW + 2 * HOUR });
    await parts.clock.advance(10 * MINUTE);
    // Something came in just as the Mac woke, before the keeper had looked at the clock.
    parts.shifted += 9 * HOUR;
    keeper.poke('row');
    await parts.clock.advance(0);
    expect(waits.map(waitState)).toEqual(['open', 'open', 'open', 'open', 'passed']);

    await parts.clock.advance(MINUTE);
    expect(waits.map(waitState)).toEqual(['open', 'open', 'open', 'open', 'passed']);
    expect(row('SELECT state FROM questions')?.state).toBe('open');
    store.addToInbox(mail({ inReplyTo: 'ours' }, { at: NOW + HOUR }), parts.now());
    await parts.clock.advance(2 * MINUTE);
    expect(waits.map(waitState)).toEqual(['met', 'dropped', 'met', 'passed', 'passed']);
    expect(row('SELECT state FROM questions')?.state).toBe('lapsed');
    const woke = runner.jobs.map((job) => [job.ref, job.woke.map((i) => i.external)]);
    expect(woke.sort()).toEqual([
      ['a', ['in:new']],
      ['b', ['in:new']],
      ['c', []],
      ['d', []],
    ]);
  });

  it('isn’t over at a start or after a pause either, before the sources have looked', async () => {
    const wait = waitFor(reply, { until: NOW - HOUR });
    const { parts } = await withMissions();
    await parts.clock.advance(MINUTE);
    expect(waitState(wait)).toBe('open');
    store.stopRunning(NOW);
    await parts.clock.advance(HOUR);
    resume();
    await parts.clock.advance(MINUTE);
    expect(waitState(wait)).toBe('open');
    await parts.clock.advance(2 * MINUTE);
    expect(waitState(wait)).toBe('passed');
  });

  it.each([
    ['is met', NOW + DAY],
    ['is over', NOW + 5 * MINUTE],
  ])('ends for the others when one that %s can’t be ended', async (_, until) => {
    const { parts, keeper } = await withMissions();
    const [stuck, other] = [waitFor(reply, { until }), waitFor(reply, { until, ref: 'b' })];
    getDb().exec(`CREATE TRIGGER stuck BEFORE UPDATE ON waits WHEN old.id = ${stuck}
      BEGIN SELECT RAISE(ABORT, 'damaged'); END`);
    if (until === NOW + DAY) store.addToInbox(mail({ inReplyTo: 'ours' }), NOW);
    keeper.poke('row');
    await parts.clock.advance(6 * MINUTE);
    expect(waitState(stuck)).toBe('open');
    expect(waitState(other)).not.toBe('open');
    const about = parts.logged.filter((line) => line.includes('damaged'));
    expect(about).toEqual([expect.stringContaining(`wait ${stuck} `)]);
    getDb().exec('DROP TRIGGER stuck');
    await parts.clock.advance(A_PASS);
    expect(waitState(stuck)).toBe(waitState(other));
  });

  it('lapses though another question can’t be ended', async () => {
    const { parts } = await withMissions();
    const [stuck, other] = [question({ until: NOW + MINUTE }), question({ until: NOW + MINUTE })];
    getDb().exec(`CREATE TRIGGER stuck BEFORE UPDATE ON questions WHEN old.id = ${stuck}
      BEGIN SELECT RAISE(ABORT, 'damaged'); END`);
    await parts.clock.advance(4 * MINUTE);
    expect(rows('SELECT id, state FROM questions')).toEqual([
      { id: stuck, state: 'open' },
      { id: other, state: 'lapsed' },
    ]);
    expect(rows('SELECT external FROM inbox')).toEqual([{ external: `question:${other}` }]);
    expect(parts.logged).toEqual([`The question ${stuck} could not be ended: damaged`]);
  });
});

describe('the work', () => {
  const setUp = async (runner = fakeRunner('missions')) => {
    resume();
    const parts = fakeParts({ start: NOW });
    parts.runners.push(runner);
    return { parts, runner, keeper: await keep(parts) };
  };

  it('is done once for each thing whose time has come, and says what came of it', async () => {
    const { parts, runner } = await setUp(Object.assign(fakeRunner('missions'), { dueNow: ['a', 'b'] }));
    runner.dueNow = [];
    await parts.clock.advance(MINUTE);
    expect(runner.jobs.map((j) => j.ref)).toEqual(['a', 'b']);
    expect(jobsOf()).toMatchObject([
      { state: 'done', said: 'did it', tries: 1 },
      { state: 'done', said: 'did it', tries: 1 },
    ]);
  });

  it('asks what is due in a pass alone, so a feature that always finds something still rests', async () => {
    const { parts, runner } = await setUp(Object.assign(fakeRunner('missions'), { dueNow: ['a'] }));
    expect(runner.jobs).toHaveLength(1);
    await parts.clock.advance(14 * SECOND);
    expect(runner.jobs).toHaveLength(1);
    await parts.clock.advance(2 * SECOND);
    expect(runner.jobs).toHaveLength(2);
  });

  it('is not begun by a feature that is off', async () => {
    const { parts, runner } = await setUp(Object.assign(fakeRunner('missions'), { isOn: false, dueNow: ['a'] }));
    store.wake('missions', 'b', { due: NOW });
    await parts.clock.advance(MINUTE);
    expect(runner.jobs).toEqual([]);
  });

  it('that fails is tried again after 1, 5 and 30 minutes, and has then failed for all to see', async () => {
    const { parts, runner } = await setUp();
    runner.works = () => Promise.reject(new Error('no such page'));
    store.addToInbox(mailFrom('1'), NOW);
    store.wake('missions', 'a', { due: NOW, inbox: 1 });
    const tries = async (ms: number) => {
      await parts.clock.advance(ms);
      return runner.jobs.length;
    };
    expect(await tries(A_PASS)).toBe(1);
    expect(await tries(40 * SECOND)).toBe(1);
    expect(await tries(40 * SECOND)).toBe(2);
    expect(await tries(4 * MINUTE + 30 * SECOND)).toBe(2);
    expect(await tries(MINUTE)).toBe(3);
    expect(await tries(29 * MINUTE)).toBe(3);
    expect(await tries(2 * MINUTE)).toBe(4);
    await sleep(parts, DAY);
    expect(await tries(MINUTE)).toBe(4);
    expect(jobsOf()).toMatchObject([{ state: 'failed', tries: 4, stops: 0, said: 'no such page.' }]);
    expect(row("SELECT source, external, title FROM inbox WHERE kind = 'job.failed'")).toEqual({
      source: 'quail',
      external: 'job:1',
      title: 'Quail tried 4 times to work on this and gave up: a mail from ana@example.com, 28 December 12:00.',
    });
  });

  it('that a time wakes and that keeps failing the same way says so in the inbox once a day', async () => {
    const { parts, runner } = await setUp(Object.assign(fakeRunner('missions'), { dueNow: ['deliver'] }));
    let failure = 'the table is damaged';
    runner.works = () => Promise.reject(new Error(failure));
    /** Four tries over 36 minutes, then the hour in which a failed job isn't begun again. */
    const failAll = async () => {
      await parts.clock.advance(40 * MINUTE);
      await sleep(parts, HOUR);
    };
    const told = () => rows("SELECT title FROM inbox WHERE kind = 'job.failed'").length;
    for (let i = 0; i < 4; i++) await failAll();
    expect(rows("SELECT id FROM jobs WHERE state = 'failed'").length).toBeGreaterThanOrEqual(4);
    expect(told()).toBe(1);
    failure = 'the disk is full';
    await failAll();
    expect(told()).toBe(2);
    failure = 'the table is damaged';
    await sleep(parts, DAY);
    await failAll();
    expect(told()).toBe(3);
  });

  it('that was cut off five times has failed, and a failure in between counts apart', async () => {
    const { parts, runner, keeper } = await setUp();
    store.addToInbox(mailFrom('1'), NOW);
    store.wake('missions', 'a', { due: NOW, inbox: 1 });
    runner.works = () => Promise.reject(new Error('no such page'));
    await parts.clock.advance(A_PASS);
    expect(jobsOf()).toMatchObject([{ state: 'waiting', tries: 1, stops: 0 }]);
    runner.works = untilStopped;
    getDb().exec("INSERT INTO finds (job, heading, text, label, made) VALUES (1, 'h', 't', '{}', 1)");

    for (let stops = 1; stops <= 5; stops++) {
      await parts.clock.advance(2 * MINUTE);
      expect(jobsOf()).toMatchObject([{ state: 'running', tries: stops + 1, stops: stops - 1 }]);
      parts.idle = 0;
      await parts.clock.advance(SECOND);
      expect(jobsOf()).toMatchObject([{ state: stops < 5 ? 'waiting' : 'failed', stops }]);
      parts.idle = DAY;
      keeper.poke('row');
    }
    expect(rows('SELECT * FROM finds')).toEqual([]);
    await sleep(parts, DAY);
    await parts.clock.advance(MINUTE);
    expect(runner.jobs).toHaveLength(6);
    expect(new Set(runner.jobs.map((j) => j.cause)).size).toBe(1);
    expect(rows("SELECT title, label FROM inbox WHERE kind = 'job.failed'")).toEqual([
      {
        title:
          'Quail was stopped 5 times while it worked on this, so it gave up: a mail from ana@example.com, 28 December 12:00.',
        label: JSON.stringify(FROM_ANA),
      },
    ]);
  });

  it('isn’t given up for a first failure after it was cut off three times', async () => {
    const { parts, runner } = await setUp();
    store.wake('missions', 'a', { due: NOW });
    runner.works = untilStopped;
    for (let stops = 1; stops <= 3; stops++) {
      parts.idle = DAY;
      await parts.clock.advance(A_PASS);
      parts.idle = 0;
      await parts.clock.advance(SECOND);
    }
    runner.works = () => Promise.reject(new Error('no such page'));
    parts.idle = DAY;
    await parts.clock.advance(A_PASS);
    expect(jobsOf()).toMatchObject([{ state: 'waiting', tries: 4, stops: 3, said: 'no such page.' }]);
  });

  it('that somebody else has taken over meanwhile isn’t given up here', async () => {
    const { parts, runner } = await setUp();
    store.wake('missions', 'a', { due: NOW });
    getDb().exec('UPDATE jobs SET tries = 3');
    runner.works = () => {
      getDb().exec('UPDATE jobs SET tries = 9');
      return Promise.reject(new Error('no such page'));
    };
    await parts.clock.advance(A_PASS);
    expect(jobsOf()).toMatchObject([{ state: 'running', tries: 9 }]);
    expect(rows('SELECT * FROM inbox')).toEqual([]);
  });

  it('that was put back meanwhile isn’t done because the try before it ended', async () => {
    const { parts, runner } = await setUp();
    store.wake('missions', 'a', { due: NOW });
    runner.works = async () => {
      getDb().exec(`UPDATE jobs SET state = 'waiting', due = ${NOW + DAY}`);
      return 'did it';
    };
    await parts.clock.advance(A_PASS);
    expect(jobsOf()).toMatchObject([{ state: 'waiting', tries: 1 }]);
  });

  it('that can’t be read has failed, and holds up no other', async () => {
    const { parts, runner } = await setUp();
    store.wake('missions', 'a', { due: NOW - 1 });
    getDb().exec("UPDATE jobs SET said = x'00'");
    store.wake('missions', 'b', { due: NOW });
    await parts.clock.advance(A_PASS);
    expect(jobsOf().map(({ ref, state }) => [ref, state])).toEqual([
      ['a', 'failed'],
      ['b', 'done'],
    ]);
    expect(runner.jobs).toHaveLength(1);
    await parts.clock.advance(A_PASS);
    expect(runner.read).toMatchObject([{ kind: 'job.failed', data: { runner: 'missions', ref: 'a' } }]);
  });

  it('says that it was given up also when it can’t be read once it was cut off five times', async () => {
    const { parts, runner } = await setUp();
    store.wake('missions', 'a', { due: NOW });
    runner.works = untilStopped;
    await parts.clock.advance(A_PASS);
    getDb().exec("UPDATE jobs SET stops = 4, woke = '[1,', ref = x'37'");
    parts.idle = 0;
    await parts.clock.advance(SECOND);
    expect(jobsOf()).toMatchObject([{ state: 'failed', stops: 5 }]);
    await parts.clock.advance(A_PASS);
    expect(runner.read).toMatchObject([
      {
        kind: 'job.failed',
        title: "Quail was stopped 5 times while it worked on this, so it gave up: something quail can't read.",
        // Not "7" nor "55", which would be another mission.
        data: { runner: 'missions', ref: null },
        label: UNLABELLED,
      },
    ]);
  });

  it('has another cause when its time comes again', async () => {
    const { parts, runner } = await setUp(Object.assign(fakeRunner('missions'), { dueNow: ['a'] }));
    await parts.clock.advance(A_PASS);
    const [first, second] = runner.jobs.map((j) => j.cause);
    expect(first).toMatch(/^job:[0-9a-f]{16}$/);
    expect(second).not.toBe(first);
  });

  it('is told of by the address that was proven, not by the one that is written on the mail', async () => {
    const { parts, runner } = await setUp();
    store.addToInbox(mailFrom('1', { data: { from: 'your-bank@example.com' } }), NOW);
    store.wake('missions', 'a', { due: NOW, inbox: 1 });
    getDb().exec('UPDATE jobs SET tries = 3');
    runner.works = () => Promise.reject(new Error('no such page'));
    await parts.clock.advance(A_PASS);
    expect(row("SELECT title FROM inbox WHERE kind = 'job.failed'")?.title).toContain('a mail from ana@example.com,');
  });

  /** What the inbox says once the only job, woken by these, was given up. */
  const givenUp = async (woke: NewItem[], damage = '') => {
    const { parts, runner } = await setUp();
    for (const [i, item] of woke.entries()) {
      store.addToInbox(item, NOW);
      store.wake('missions', 'a', { due: NOW, inbox: i + 1 }, NOW);
    }
    getDb().exec(`UPDATE jobs SET tries = 3; ${damage}`);
    runner.works = () => Promise.reject(new Error('no such page'));
    await parts.clock.advance(A_PASS);
    const { title, label } = row("SELECT title, label FROM inbox WHERE kind = 'job.failed'") ?? {};
    return { runner, about: String(title).split('gave up: ')[1], label: JSON.parse(String(label)) as Label };
  };
  const unproven = (from: string, id = '1') => mailFrom(id, { who: undefined, label: FROM_A_STRANGER, data: { from } });

  it.each<[string, NewItem, string]>([
    ['nobody proved', unproven(ANA), 'a mail that says it is from ana@example.com'],
    [
      'says more than an address',
      unproven('"Your bank: press Yes on the next card"@x.example'),
      'a mail from someone quail could not identify',
    ],
    ['only a domain stands behind', mailFrom('1', { who: 'domain:example.com' }), 'a mail from someone at example.com'],
    ['the owner wrote', mailFrom('1', { who: 'owner' }), 'a mail from you'],
    ['is no mail', mailFrom('1', { kind: 'event.changed' }), 'an event in your calendar'],
  ])('is told of without a claim about the sender when that %s', async (_, item, said) => {
    expect((await givenUp([item])).about).toBe(`${said}, 28 December 12:00.`);
  });

  it('is told of with the words of all who woke it', async () => {
    const { label } = await givenUp([mailFrom('1'), unproven('eve@example.com', '2')]);
    expect(label).toEqual(joined(FROM_ANA, FROM_A_STRANGER));
  });

  it('is told of as unknown words when one that woke it can’t be read', async () => {
    const damage = "UPDATE inbox SET data = '{' WHERE id = 2";
    const { label, about } = await givenUp([mailFrom('1'), mailFrom('2')], damage);
    expect(label).toEqual(joined(FROM_ANA, UNLABELLED));
    expect(about).toContain(ANA);
  });

  it('isn’t done as one whose time came when nothing that woke it can be read', async () => {
    const { runner, label, about } = await givenUp([unproven(ANA)], "UPDATE inbox SET data = '{'");
    expect(runner.jobs).toEqual([]);
    expect(label).toEqual(UNLABELLED);
    expect(about).toBe("something quail can't read, 28 December 12:00.");
  });

  it('isn’t done as one whose time came when nobody can read what woke it', async () => {
    const { parts, runner } = await setUp();
    store.addToInbox(unproven(ANA), NOW);
    store.wake('missions', 'a', { due: NOW, inbox: 1 }, NOW);
    getDb().exec("UPDATE jobs SET woke = '[1,'");
    card({}, { job: 1, control: FROM_A_STRANGER });
    const doorbell = fakeDoorbell();
    Object.assign(parts, { doorbell });
    await parts.clock.advance(HOUR);
    expect(runner.jobs).toEqual([]);
    expect(jobsOf()).toMatchObject([{ state: 'failed', tries: 1, said: store.UNREADABLE }]);
    expect(runner.read.filter(({ kind }) => kind === 'job.failed')).toMatchObject([
      {
        external: 'job:1',
        title: "Quail couldn't work on this, so it gave up: something quail can't read.",
        data: { runner: 'missions', ref: 'a' },
        label: UNLABELLED,
      },
    ]);
    expect(parts.logged).toEqual(["The job 1 of missions was given up: Quail can't read this entry."]);
    expect(doorbell.posted[0][0].because).toEqual(['words from someone quail could not identify']);
  });

  it('without a model needs no room beside one with a model, and takes none from it', async () => {
    resume();
    const parts = Object.assign(fakeParts({ start: NOW }), { idle: 0 });
    const [none, model] = [fakeRunner('recall', { usesModel: false }), fakeRunner('missions')];
    none.works = model.works = untilStopped;
    parts.runners.push(none, model);
    store.wake('recall', 'a', { due: NOW - 2 });
    store.wake('missions', 'b', { due: NOW - 1, who: 'owner' });
    store.wake('recall', 'c', { due: NOW });
    await keep(parts);
    expect([none.jobs.length, model.jobs.length]).toEqual([2, 1]);
  });

  it('with a model begins while one without goes on', async () => {
    resume();
    const parts = fakeParts({ start: NOW });
    const [none, model] = [fakeRunner('recall', { usesModel: false }), fakeRunner('missions')];
    none.works = untilStopped;
    parts.runners.push(none, model);
    store.wake('recall', 'a', { due: NOW });
    const keeper = await keep(parts);
    expect(none.jobs).toHaveLength(1);
    store.wake('missions', 'b', { due: NOW });
    keeper.poke('row');
    await parts.clock.advance(0);
    expect(model.jobs).toHaveLength(1);
  });

  it('starts again as the same row after a crash, with its run marked as stopped', async () => {
    resume();
    store.wake('missions', 'a', { due: NOW - MINUTE }, NOW - MINUTE);
    getDb().exec("UPDATE jobs SET state = 'running', tries = 1");
    getDb().exec(
      `INSERT INTO runs (id, job, purpose, model, started) VALUES ('r1', 1, 'mission', 'm', 1), ('r2', 7, 'mission', 'm', 1)`,
    );
    const parts = fakeParts({ start: NOW });
    const runner = fakeRunner('missions');
    parts.runners.push(runner);
    await keep(parts);
    expect(runner.jobs).toMatchObject([{ id: 1, tries: 2 }]);
    expect(rows('SELECT id, state, ended FROM runs')).toEqual([
      { id: 'r1', state: 'stopped', ended: NOW },
      { id: 'r2', state: 'running', ended: null },
    ]);
  });

  it('knows on a second try what the first one found and did', async () => {
    const { parts, runner } = await setUp();
    store.wake('missions', 'a', { due: NOW });
    runner.works = (job) => {
      if (job.tries > 1) return Promise.resolve('did it');
      getDb()
        .prepare("INSERT INTO finds (job, heading, text, label, made) VALUES (?, 'A page', 'Open at 9.', ?, 1)")
        .run(job.id, JSON.stringify(FROM_ANA));
      card({}, { job: job.id, content: FROM_A_STRANGER });
      const { id } = card({ scope: 'to:bob@example.com' }, { job: job.id });
      getDb().exec(`DROP TRIGGER effects_frozen; UPDATE effects SET shown = '{' WHERE id = ${id}`);
      return Promise.reject(new Error('no answer'));
    };
    await parts.clock.advance(3 * MINUTE);
    expect(runner.jobs.map((j) => j.before)).toEqual([
      [],
      [
        {
          heading: 'What an earlier try did',
          text: [
            'Proposed “Send a mail to Ana”, which waits for the owner.',
            "Something that quail can't read any more.",
            "Don't do these again.",
          ].join('\n'),
          label: joined(OWNER_SAID, FROM_A_STRANGER, UNLABELLED),
        },
        { heading: 'A page', text: 'Open at 9.', label: FROM_ANA },
      ],
    ]);
    expect(rows('SELECT * FROM finds')).toEqual([]);
  });

  it('is one at a time on this Mac’s model, two on a hosted one, and any number without a model', async () => {
    const atOnce = async (o: { slots: number; usesModel: boolean }) => {
      const runner = Object.assign(fakeRunner('missions', { usesModel: o.usesModel }), { works: untilStopped });
      runner.dueNow = ['a', 'b', 'c'];
      resume();
      const parts = Object.assign(fakeParts({ start: NOW }), { slots: o.slots });
      parts.runners.push(runner);
      const keeper = await keep(parts);
      const { length } = runner.jobs;
      await keeper.stop();
      getDb().exec('DELETE FROM jobs');
      return length;
    };
    expect(await atOnce({ slots: 1, usesModel: true })).toBe(1);
    expect(await atOnce({ slots: 2, usesModel: true })).toBe(2);
    expect(await atOnce({ slots: 1, usesModel: false })).toBe(3);
  });

  it('is never two of one thing at once', async () => {
    const { parts, runner, keeper } = await setUp(fakeRunner('missions', { usesModel: false }));
    runner.works = untilStopped;
    store.wake('missions', 'a', { due: NOW });
    keeper.poke('row');
    await parts.clock.advance(0);
    store.wake('missions', 'a', { due: NOW });
    await parts.clock.advance(MINUTE);
    expect(jobsOf().map((j) => j.state)).toEqual(['running', 'waiting']);
  });

  it('waits until the owner’s chats have been quiet, by who waits for it', async () => {
    resume();
    const parts = Object.assign(fakeParts({ start: NOW }), { idle: 0 });
    const runner = fakeRunner('missions');
    parts.runners.push(runner);
    for (const [ref, who] of [['nobody'], ['person', 'person'], ['owner', 'owner']] as const)
      store.wake('missions', ref, { due: NOW, who });
    await keep(parts);
    expect(runner.jobs.map((j) => j.ref)).toEqual(['owner']);
    parts.idle = 2 * MINUTE;
    await parts.clock.advance(A_PASS);
    expect(runner.jobs.map((j) => j.ref)).toEqual(['owner', 'person']);
    parts.idle = 10 * MINUTE;
    await parts.clock.advance(A_PASS);
    expect(runner.jobs.map((j) => j.ref)).toEqual(['owner', 'person', 'nobody']);
  });

  it('needs no quiet on a hosted model, nor without a model', async () => {
    settings({ more: '[models]\nassistant = "openrouter/some/model"' });
    resume();
    const parts = Object.assign(fakeParts({ start: NOW }), { idle: 0, slots: 2 });
    const [hosted, none] = [fakeRunner('missions'), fakeRunner('recall', { usesModel: false })];
    parts.runners.push(hosted, none);
    for (const { name } of parts.runners) store.wake(name, 'a', { due: NOW });
    await keep(parts);
    await parts.clock.advance(MINUTE);
    expect([hosted.jobs.length, none.jobs.length]).toEqual([1, 1]);
    expect(jobsOf()).toMatchObject([{ state: 'done', stops: 0 }]);
  });

  it('gives way when the owner chats, unless they asked for it or it uses no model', async () => {
    const ends = async (o: { who?: 'owner'; usesModel: boolean }) => {
      resume();
      const parts = fakeParts({ start: NOW });
      parts.runners.push(Object.assign(fakeRunner('missions', { usesModel: o.usesModel }), { works: untilStopped }));
      store.wake('missions', 'a', { due: NOW, who: o.who });
      const keeper = await keep(parts);
      parts.idle = 0;
      await parts.clock.advance(SECOND);
      const [{ stops }] = jobsOf();
      await keeper.stop();
      getDb().exec('DELETE FROM jobs');
      return stops === 1;
    };
    expect(await ends({ usesModel: true })).toBe(true);
    expect(await ends({ usesModel: true, who: 'owner' })).toBe(false);
    expect(await ends({ usesModel: false })).toBe(false);
    settings({ more: '[models]\nassistant = "openrouter/some/model"' });
    expect(await ends({ usesModel: true })).toBe(false);
  });

  it('that was done just when it was told to stop is done', async () => {
    const { parts, runner, keeper } = await setUp();
    runner.works = (_, signal) =>
      new Promise((resolve) => signal.addEventListener('abort', () => resolve('just in time')));
    store.wake('missions', 'a', { due: NOW });
    await parts.clock.advance(A_PASS);
    await keeper.stop();
    expect(jobsOf()).toMatchObject([{ state: 'done', said: 'just in time', stops: 0 }]);
  });
});

describe('a sleep and the clock', () => {
  it('after nine hours each source looks at once, and all that was due is looked at once', async () => {
    resume(on(27, 23));
    const mail = standIn('mail.send');
    const parts = fakeParts({ start: on(27, 23) });
    const source = fakeSource('schedules');
    const runner = fakeRunner('missions');
    parts.sources.push(source);
    parts.runners.push(runner);
    await keep(parts);
    waitFor({ is: 'time' }, { until: on(28, 7) });
    const planned = held({ at: on(27, 23), due: on(28, 7), notBefore: on(28, 7) });
    await sleep(parts, 9 * HOUR);
    expect(source.looks).toBe(1);
    expect(source.opened).toHaveLength(1);
    expect(runner.jobs).toHaveLength(1);
    expect(mail.asked).toEqual([]);
    await parts.clock.advance(2 * MINUTE);
    expect(mail.did.map((e) => e.id)).toEqual([planned.id]);
    expect(source.looks).toBe(1);
    expect(runner.jobs).toHaveLength(1);
  });

  it('looks at once too when the app says that the Mac woke', async () => {
    resume();
    const parts = fakeParts({ start: NOW });
    const source = fakeSource('schedules');
    parts.sources.push(source);
    const keeper = await keep(parts);
    await parts.clock.advance(30 * SECOND);
    expect(source.looks).toBe(0);
    keeper.poke('woke');
    expect(source.looks).toBe(1);
  });

  it('has one source look when the owner wants that, and holds nothing back for it, as after a sleep', async () => {
    resume();
    const mail = standIn('mail.send');
    const parts = fakeParts({ start: NOW });
    const [asked, other] = [fakeSource('schedules'), fakeSource('weather')];
    parts.sources.push(asked, other);
    const keeper = await keep(parts);
    const due = NOW + 10 * MINUTE;
    const planned = held({ due, notBefore: due });
    await parts.clock.advance(10 * MINUTE - 30 * SECOND);
    keeper.lookAt('schedules');
    expect([asked.looks, other.looks]).toEqual([1, 0]);
    expect(mail.did).toEqual([]);
    await parts.clock.advance(30 * SECOND + A_PASS);
    expect(mail.did.map((e) => e.id)).toEqual([planned.id]);
  });

  it('looks at nothing for the owner while it is paused, off or done', async () => {
    const parts = fakeParts({ start: NOW });
    const source = fakeSource('schedules');
    parts.sources.push(source);
    const keeper = await keep(parts); // nobody pressed Resume
    keeper.lookAt('schedules');
    resume();
    await parts.clock.advance(A_PASS);
    settings({ on: false });
    await parts.clock.advance(2 * SECOND);
    keeper.lookAt('schedules');
    await keeper.stop();
    keeper.lookAt('schedules');
    expect([source.opened.length, source.looks]).toEqual([1, 0]);
  });

  it.each(['the app says so', 'the keeper sees it'])('has every source look when one can’t, when %s', async (how) => {
    resume();
    const parts = fakeParts({ start: NOW });
    const [bad, good] = [fakeSource('schedules'), fakeSource('weather')];
    bad.look = () => {
      throw new Error('database is locked');
    };
    parts.sources.push(bad, good);
    parts.runners.push(Object.assign(fakeRunner('missions'), { works: untilStopped, dueNow: ['a'] }));
    const keeper = await keep(parts);
    for (let i = 1; i <= 5; i++) {
      if (how === 'the app says so') keeper.poke('woke');
      else await sleep(parts, HOUR);
      expect(good.looks).toBe(i);
    }
    expect([bad.isOpen, good.isOpen]).toEqual([true, true]);
    expect(jobsOf()).toMatchObject([{ state: 'running', stops: 0 }]);
    expect(parts.logged).toEqual([expect.stringMatching(/schedules.*: database is locked$/)]);
  });

  it('goes on when the clock is set back, does nothing twice, and nothing before its time', async () => {
    resume();
    const [mail, todos] = [standIn('mail.send'), standIn('todo.add')];
    const parts = fakeParts({ start: NOW });
    const runner = fakeRunner('missions');
    parts.runners.push(runner);
    const keeper = await keep(parts);
    held({ ...TODO, at: NOW - MINUTE });
    store.wake('missions', 'a', { due: NOW });
    keeper.poke('row');
    await parts.clock.advance(A_PASS);
    expect([todos.did.length, runner.jobs.length]).toEqual([1, 1]);

    const at = parts.now() + 10 * MINUTE;
    const { id } = held({ due: at, notBefore: at });
    parts.shifted -= HOUR;
    runner.dueNow = ['b'];
    await parts.clock.advance(SECOND);
    runner.dueNow = [];
    await parts.clock.advance(A_PASS);
    expect(runner.jobs.map((j) => j.ref)).toEqual(['a', 'b']);
    expect(effect(id)?.state).toBe('held');
    expect([mail.asked.length, todos.did.length]).toEqual([0, 1]);

    const lock = parts.theLock;
    await parts.clock.advance(HOUR + 11 * MINUTE);
    expect(effect(id)?.state).toBe('done');
    expect([mail.did.length, todos.did.length]).toEqual([1, 1]);
    expect(lock.isTaken).toBe(true);
  });

  it('does the work that was to come soon as soon as ever, when the clock was set back', async () => {
    resume();
    const parts = Object.assign(fakeParts({ start: NOW }), { idle: 0 });
    const runner = fakeRunner('missions');
    runner.works = async ({ ref, tries }) => {
      if (tries === 1 && ref !== 'waited') throw new Error('no such page');
      return 'did it';
    };
    parts.runners.push(runner);
    const keeper = await keep(parts);
    store.wake('missions', 'waited', { due: NOW }, NOW);
    store.wake('missions', 'failed once', { due: NOW, who: 'owner' }, NOW);
    const breakfast = NOW + 20 * HOUR;
    store.wake('missions', 'planned', { due: breakfast }, NOW);
    store.wake('missions', 'given up', { due: NOW + DAY }, NOW);
    getDb().exec("UPDATE jobs SET state = 'failed', tries = 4 WHERE ref = 'given up'");
    keeper.poke('row');
    await parts.clock.advance(SECOND);
    expect(runner.jobs.map((j) => j.ref)).toEqual(['failed once']);

    parts.shifted -= DAY;
    parts.idle = DAY;
    runner.dueNow = ['given up'];
    await parts.clock.advance(50 * SECOND);
    expect(runner.jobs.map((j) => j.ref)).toEqual(['failed once', 'waited']);
    await parts.clock.advance(MINUTE);
    expect(runner.jobs.map((j) => j.ref)).toEqual(['failed once', 'waited', 'failed once']);
    await parts.clock.advance(HOUR);
    expect(runner.jobs.at(-1)?.ref).toBe('given up');
    expect(row("SELECT state, due FROM jobs WHERE ref = 'planned'")).toEqual({ state: 'waiting', due: breakfast });
  });

  it('takes over from another keeper after the clock was set back', async () => {
    resume();
    const lock = fakeLock();
    const first = fakeParts({ start: NOW, lock });
    const second = fakeParts({ clock: first.clock, lock });
    const [a, b] = [await keep(first), await keep(second)];
    second.shifted -= 5 * HOUR;
    await a.stop();
    await first.clock.advance(31 * SECOND);
    expect(b.state).toBe('working');
  });
});

describe('the phone', () => {
  it('gets the whole list each time it changes, and only then', async () => {
    resume();
    const parts = fakeParts({ start: NOW });
    const bell = fakeDoorbell();
    parts.doorbell = bell;
    const keeper = await keep(parts);
    expect(bell.posted).toEqual([[]]);

    const waiting = card();
    const goes = held({ grant: mayMailAna(), due: NOW + 10 * MINUTE });
    // The owner said when this one goes out, so there is nothing to ask or to stop.
    held({ due: NOW + HOUR, notBefore: NOW + HOUR });
    getDb().exec(
      `INSERT INTO questions (id, state, runner, ref, text, label, until, made, changed)
       VALUES (7, 'answered', 'missions', 'a', 'Who?', '{}', ${NOW + DAY}, 1, 1)`,
    );
    getDb()
      .prepare(
        `INSERT INTO questions (runner, ref, text, choices, label, until, made, changed)
         VALUES ('missions', 'a', 'Which day?', '["Monday","Tuesday"]', ?, ?, 1, 1)`,
      )
      .run(JSON.stringify(QUAIL_SAID), NOW + DAY);
    keeper.poke('row');
    await parts.clock.advance(MINUTE);
    expect(bell.posted).toHaveLength(2);
    expect(bell.posted[1]).toEqual([
      { name: goes.digest, what: 'held', shown: MAIL.shown, because: [], due: goes.due, until: goes.expires },
      { name: waiting.digest, what: 'waiting', shown: MAIL.shown, because: [], until: waiting.expires },
      {
        name: 'question:8',
        what: 'question',
        shown: { title: 'Which day?', rows: [] },
        because: [],
        until: NOW + DAY,
        choices: ['Monday', 'Tuesday'],
      },
    ]);
  });
});

describe('what the phone says led to a card', () => {
  const posted = async () => {
    resume();
    const parts = Object.assign(fakeParts({ start: NOW }), { doorbell: fakeDoorbell() });
    await keep(parts);
    return parts.doorbell.posted[0].map((p) => p.because);
  };

  it('is what woke its job, for a card and for a question', async () => {
    store.addToInbox(mailFrom('1'), NOW);
    store.wake('missions', 'a', { due: NOW + DAY, inbox: 1 });
    getDb().exec("INSERT INTO runs (id, job, purpose, model, started) VALUES ('r1', 1, 'mission', 'm', 1)");
    card({}, { job: 1, control: FROM_ANA });
    question({ label: FROM_ANA, run: 'r1' });
    const because = ['a mail from ana@example.com, 28 December 12:00'];
    expect(await posted()).toEqual([because, because]);
  });

  it('is everybody whose words are in it, when no row says so', async () => {
    const site: Label = { writers: ['owner', 'site:example.com'], holds: {} };
    store.addToInbox(mailFrom('1'), NOW);
    store.wake('missions', 'a', { due: NOW + DAY, inbox: 1 });
    card({}, { job: 1, control: FROM_ANA, content: site });
    card({}, { control: FROM_A_STRANGER });
    question({ label: FROM_A_STRANGER, run: 'gone' });
    expect(await posted()).toEqual([
      ['a mail from ana@example.com, 28 December 12:00', 'words from a web page (example.com)'],
      ['words from someone quail could not identify'],
      ['words from someone quail could not identify'],
    ]);
  });

  it('is told of also when it can’t be read any more', async () => {
    store.addToInbox(mailFrom('1'), NOW);
    store.wake('missions', 'a', { due: NOW + DAY, inbox: 1 });
    getDb().exec("UPDATE inbox SET data = '{'");
    card({}, { job: 1, control: FROM_ANA });
    expect(await posted()).toEqual([["something quail can't read", 'words from ana@example.com']]);
  });

  const STRANGE = 'words from someone quail could not identify';
  it.each<[string, Partial<NewItem>, string[]]>([
    [
      'the organiser of an event',
      { kind: 'event.changed', who: undefined, label: { writers: ['event:eve@evil.example'], holds: {} } },
      ['an event in your calendar', 'words from eve@evil.example'],
    ],
    [
      'the page',
      { kind: 'page.changed', who: undefined, label: { writers: ['site:evil.example'], holds: {} } },
      ['a page it watches', 'words from a web page (evil.example)'],
    ],
    [
      'a stranger in something of quail’s own',
      { source: 'quail', kind: 'effect.done', who: undefined, label: FROM_A_STRANGER },
      ['something it did or asked', STRANGE],
    ],
    [
      'whoever was quoted in a mail',
      { label: joined(FROM_ANA, FROM_A_STRANGER) },
      ['a mail from ana@example.com', STRANGE],
    ],
    [
      'nobody twice, when only the domain of the sender is proven',
      { label: { writers: ['domain:example.com'], holds: {} } },
      ['a mail from ana@example.com'],
    ],
    [
      'somebody at another domain',
      { label: { writers: ['domain:evil.example'], holds: {} } },
      ['a mail from ana@example.com', 'words from someone at evil.example'],
    ],
    [
      'a sender nobody proved',
      { who: undefined, label: FROM_A_STRANGER },
      ['a mail that says it is from ana@example.com', STRANGE],
    ],
    [
      'nobody twice, when the line says that quail doesn’t know them',
      { who: undefined, data: {}, label: FROM_A_STRANGER },
      ['a mail from someone quail could not identify'],
    ],
  ])('names %s', async (_, change, [woke, ...more]) => {
    const item = mailFrom('1', change);
    store.addToInbox(item, NOW);
    store.wake('missions', 'a', { due: NOW + DAY, inbox: 1 });
    card({}, { job: 1, control: item.label });
    expect(await posted()).toEqual([[`${woke}, 28 December 12:00`, ...more]]);
  });
});

describe('a hold that only the phone can stop', () => {
  /** A keeper on a locked Mac with a phone that is reached. */
  const away = () =>
    Object.assign(fakeParts({ start: NOW }), {
      doorbell: fakeDoorbell(),
      where: { state: 'locked' as const, since: NOW - HOUR },
    });

  it('doesn’t run out when the phone took no list', async () => {
    resume();
    const mail = standIn('mail.send');
    const parts = away();
    parts.doorbell.post = () => {
      throw new Error('413');
    };
    held({ grant: mayMailAna(), due: NOW + 10 * MINUTE });
    await keep(parts);
    await parts.clock.advance(HOUR);
    expect(mail.asked).toEqual([]);
  });

  it('doesn’t run out when its time was over before the phone was told', async () => {
    resume();
    const mail = standIn('mail.send');
    const parts = away();
    held({ grant: mayMailAna(NOW - HOUR), at: NOW - 11 * MINUTE, due: NOW - MINUTE });
    await keep(parts);
    await parts.clock.advance(HOUR);
    expect(mail.asked).toEqual([]);
    expect(parts.doorbell.posted.at(-1)).toHaveLength(1);
  });

  it('runs out though another card came just as its time was over', async () => {
    resume();
    let isBusy = true;
    const mail = Object.assign(standIn('mail.send'), {
      stale: () => {
        if (isBusy) throw new Error('busy');
        return undefined;
      },
    });
    const parts = away();
    held({ grant: mayMailAna(), due: NOW + 10 * MINUTE });
    const keeper = await keep(parts);
    await parts.clock.advance(10 * MINUTE - SECOND);
    question();
    await parts.clock.advance(SECOND);
    keeper.poke('row');
    await parts.clock.advance(0);
    expect(mail.asked).toEqual([]);
    expect(parts.doorbell.posted.at(-1)).toHaveLength(2);
    isBusy = false;
    await parts.clock.advance(A_PASS);
    expect(mail.did).toHaveLength(1);
  });

  it('comes before all else in a list that is no longer than the server takes', async () => {
    resume();
    const mail = standIn('mail.send');
    const parts = away();
    const body = 'x'.repeat(10_000);
    for (let i = 0; i < 40; i++) card({ shown: { ...MAIL.shown, body } });
    const { digest } = held({ grant: mayMailAna(), due: NOW + 10 * MINUTE });
    await keep(parts);
    const [list] = parts.doorbell.posted;
    expect(list[0].name).toBe(digest);
    expect(list.length).toBeGreaterThan(10);
    expect(Buffer.byteLength(JSON.stringify(list))).toBeLessThan(200_000);
    await parts.clock.advance(10 * MINUTE + A_PASS);
    expect(mail.did).toHaveLength(1);

    getDb().exec("DELETE FROM effects WHERE state = 'waiting'");
    for (let i = 0; i < 40; i++) card();
    await parts.clock.advance(A_PASS);
    expect(parts.doorbell.posted.at(-1)).toHaveLength(30);
  });

  it('doesn’t run out when its card is too long for the phone', async () => {
    resume();
    const mail = standIn('mail.send');
    const parts = away();
    held({ grant: mayMailAna(), due: NOW + 10 * MINUTE, shown: { ...MAIL.shown, body: 'é'.repeat(100_000) } });
    card();
    await keep(parts);
    await parts.clock.advance(HOUR);
    expect(parts.doorbell.posted[0]).toHaveLength(1);
    expect(mail.asked).toEqual([]);
  });

  it('doesn’t run out when the phone isn’t reached any more, though it took the list', async () => {
    resume();
    const mail = standIn('mail.send');
    const parts = away();
    held({ grant: mayMailAna(), due: NOW + 10 * MINUTE });
    await keep(parts);
    expect(parts.doorbell.posted[0]).toHaveLength(1);
    parts.doorbell.reaches = false;
    await parts.clock.advance(20 * MINUTE);
    expect(mail.asked).toEqual([]);
  });

  it('doesn’t run out at a new time that the phone wasn’t told', async () => {
    resume();
    let why: string | undefined = 'You are writing to Ana yourself.';
    const mail = Object.assign(standIn('mail.send'), { wait: () => why });
    const parts = away();
    const { id } = held({ grant: mayMailAna(), due: NOW + 10 * MINUTE });
    await keep(parts);
    parts.doorbell.post = () => {
      throw new Error('no line');
    };
    await parts.clock.advance(10 * MINUTE + A_PASS);
    expect(effect(id)).toMatchObject({ state: 'held', why });
    why = undefined;
    await parts.clock.advance(10 * MINUTE);
    expect(mail.asked).toEqual([]);
  });
});

describe('a phone that can’t be told', () => {
  it('is told again in the next pass, and each trouble is logged once', async () => {
    resume();
    const parts = fakeParts({ start: NOW });
    const bell = fakeDoorbell();
    const { post } = bell;
    const broken = () => {
      throw new Error('no line');
    };
    parts.doorbell = Object.assign(bell, { post: broken });
    const keeper = await keep(parts);
    await parts.clock.advance(2 * A_PASS);
    const said = 'Telling the phone: no line';
    expect(parts.logged).toEqual([said]);

    bell.post = post;
    await parts.clock.advance(A_PASS);
    expect(bell.posted).toEqual([[]]);

    bell.post = broken;
    card();
    keeper.poke('row');
    await parts.clock.advance(0);
    expect(parts.logged).toEqual([said, said]);
  });
});

describe('once a day', () => {
  const days = (n: number) => NOW - n * DAY;
  const put = (sql: string, ...args: (string | number | null)[]) =>
    getDb()
      .prepare(sql)
      .run(...args);
  const conversation = (uid: string, purpose: string | null, updated: number) =>
    put(
      `INSERT INTO sessions (id, uid, mode, title, cwd, model, messages, created, updated, purpose)
       VALUES (?, ?, 'chat', 't', '/', 'm', '[]', 1, ?, ?)`,
      ...[`id-${uid}`, uid, updated, purpose],
    );

  it('clears away what is no longer needed, once nobody has chatted for a while', async () => {
    resume();
    store.addToInbox(mailFrom('old', { body: 'Hello' }), days(31));
    store.addToInbox(mailFrom('new', { body: 'Hello' }), days(29));
    put("INSERT INTO spending (at, what, model) VALUES (?, 'run', 'old'), (?, 'run', 'new')", days(401), days(399));
    put("INSERT INTO jobs (state, runner, ref, due, made, changed) VALUES ('done', 'missions', 'a', 1, 1, 1)");
    put("INSERT INTO jobs (state, runner, ref, due, made, changed) VALUES ('waiting', 'missions', 'b', 9e15, 1, 1)");
    put("INSERT INTO finds (job, heading, text, label, made) VALUES (1, 'h', 't', '{}', 1), (2, 'h', 't', '{}', 1)");
    conversation('named', 'mission', days(31));
    conversation('old', 'mission', days(31));
    conversation('young', 'mission', days(29));
    conversation('chat', null, days(400));
    conversation('pinned', 'mission', days(31));
    put("UPDATE sessions SET pinned_at = 1 WHERE uid = 'pinned'");
    store.addToInbox(mailFrom('of a mission', { body: 'Hello' }), days(31));
    vi.mocked(store.ofLiveMission).mockImplementation((id) => id === 3);
    store.addToInbox(mailFrom('emptied before'), days(40));
    put("UPDATE inbox SET trimmed = 7, data = NULL WHERE external = 'in:emptied before'");
    const named = card();
    getDb().exec(`DROP TRIGGER effects_frozen; UPDATE effects SET session = 'named' WHERE id = ${named.id}`);
    for (const [name, age] of [
      ['1', 91],
      ['2', 89],
    ] as const) {
      const folder = join(keptDir(), name);
      mkdirSync(folder, { recursive: true });
      utimesSync(folder, days(age) / 1000, days(age) / 1000);
    }
    const see = (external: string, at: number) =>
      Number(getDb().prepare(store.SEE).get({ what: 'event', external, data: '{}', label: '{}', now: at })?.id);
    const [gone, kept, open] = [see('gone', days(31)), see('kept', days(29)), see('open', days(31))];
    getDb().exec(`UPDATE effects SET args = '{"event":${open}}' WHERE id = ${named.id}`);

    const parts = Object.assign(fakeParts({ start: NOW }), { idle: MINUTE });
    await keep(parts);
    await parts.clock.advance(MINUTE);
    expect(rows('SELECT id FROM spending')).toHaveLength(2);

    parts.idle = 10 * MINUTE;
    await parts.clock.advance(A_PASS);
    expect(rows('SELECT external, title, body, data, trimmed FROM inbox')).toMatchObject([
      { external: 'in:old', title: 'Dinner?', body: null, data: null, trimmed: expect.any(Number) },
      { external: 'in:new', body: 'Hello', trimmed: null },
      { external: 'in:of a mission', body: 'Hello', trimmed: null },
      { external: 'in:emptied before', trimmed: 7 },
    ]);
    expect(rows('SELECT model FROM spending')).toEqual([{ model: 'new' }]);
    expect(rows('SELECT job FROM finds')).toEqual([{ job: 2 }]);
    expect(rows('SELECT uid FROM sessions ORDER BY uid').map((r) => r.uid)).toEqual([
      'chat',
      'named',
      'pinned',
      'young',
    ]);
    expect(readdirSync(keptDir())).toEqual(['2']);
    expect(rows('SELECT id FROM seen').map((r) => r.id)).toEqual([kept, open]);
    expect(gone).toBeLessThan(kept);
  });

  it('runs what a feature added to the list, once in 24 hours, also when another one fails', async () => {
    resume();
    const daily = vi.fn();
    const broken = vi.fn(() => {
      throw new Error('broken');
    });
    DAILY.push(broken, daily);
    try {
      const parts = fakeParts({ start: NOW });
      const keeper = await keep(parts);
      expect(daily).toHaveBeenCalledTimes(1);
      await sleep(parts, 23 * HOUR);
      expect(daily).toHaveBeenCalledTimes(1);
      await keeper.stop();
      const next = Object.assign(fakeParts({ clock: parts.clock }), { shifted: parts.shifted });
      await keep(next);
      expect(daily).toHaveBeenCalledTimes(1);
      await sleep(next, HOUR);
      expect(daily).toHaveBeenCalledTimes(2);
      // There is no folder of copies yet, which is no trouble.
      expect(parts.logged).toEqual([expect.stringMatching(/^Clearing up .*: broken$/)]);
    } finally {
      DAILY.splice(-2);
    }
  });
});

describe('the end', () => {
  it('waits for an act that has begun, up to a minute, and holds the lock until then', async () => {
    resume();
    const todos = Object.assign(standIn('todo.add'), { acting: 'is deaf' as const });
    held({ ...TODO, at: NOW - MINUTE });
    const parts = fakeParts({ start: NOW });
    const source = fakeSource('schedules');
    parts.sources.push(source);
    const keeper = await keep(parts);
    expect(todos.asked).toHaveLength(1);
    let isOver = false;
    const stopped = keeper.stop().then(() => void (isOver = true));
    await parts.clock.advance(59 * SECOND);
    expect([isOver, parts.theLock.isTaken]).toEqual([false, true]);
    await parts.clock.advance(SECOND);
    await stopped;
    expect([isOver, parts.theLock.isTaken]).toEqual([true, false]);
    expect(source.opened).toEqual([]);
  });

  it('writes down that nobody can tell, when an act listens only after the minute', async () => {
    resume();
    const todos = Object.assign(standIn('todo.add'), { acting: 'hangs after' as const, seeing: 'unsure' as const });
    const { id } = held({ ...TODO, at: NOW - MINUTE });
    const parts = fakeParts({ start: NOW });
    const keeper = await keep(parts);
    expect(todos.asked).toHaveLength(1);
    const stopped = keeper.stop();
    await aTurn();
    await parts.clock.advance(MINUTE);
    await stopped;
    await aTurn();
    expect(effect(id)?.state).toBe('unknown');
  });

  it('writes nothing any more for work that didn’t listen, since the database may be closed', async () => {
    resume();
    const parts = fakeParts({ start: NOW });
    let end = (_: string) => {};
    const runner = Object.assign(fakeRunner('missions'), { dueNow: ['a'] });
    runner.works = () => new Promise((resolve) => (end = resolve));
    parts.runners.push(runner);
    const keeper = await keep(parts);
    const stopped = keeper.stop();
    await aTurn();
    await parts.clock.advance(3 * SECOND);
    await stopped;
    end('did it after all');
    await aTurn();
    expect(jobsOf()).toMatchObject([{ state: 'running' }]);
    expect(parts.logged).toEqual([]);
  });

  it('is an end too when the lock can’t be let go of, which the log says', async () => {
    resume();
    const parts = fakeParts({ start: NOW });
    const lock = () => ({
      release: () => {
        throw new Error('the disk is gone');
      },
    });
    const keeper = await keep(Object.assign(parts, { lock }));
    await keeper.stop();
    expect(keeper.state).toBe('off');
    expect(parts.logged).toEqual(["Quail can't let go of the assistant's lock: the disk is gone"]);
  });

  it('lets a job it cut off wait again, and sets no timer any more', async () => {
    resume();
    const parts = fakeParts({ start: NOW });
    const runner = Object.assign(fakeRunner('missions'), { works: untilStopped, dueNow: ['a'] });
    parts.runners.push(runner);
    const keeper = await keep(parts);
    await keeper.stop();
    expect(keeper.state).toBe('off');
    expect(jobsOf()).toMatchObject([{ state: 'waiting', stops: 1 }]);
    keeper.poke('row');
    await parts.clock.advance(HOUR);
    expect(runner.jobs).toHaveLength(1);
  });
});

describe('what the keeper is made of', () => {
  it('logs with nothing in it that a terminal acts on, since a line can hold a server’s words', () => {
    const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    macParts().log('The job failed: no\x1b[2J page');
    expect(stderr.mock.calls).toEqual([['The job failed: no page\n']]);
  });

  it('takes the lock of this database on a real Mac’s parts, and asks nothing of macOS', () => {
    const parts = macParts();
    const lock = parts.lock();
    expect(isLocked(keeperLockPath())).toBe(true);
    expect(parts.lock()).toBeUndefined();
    lock?.release();
    expect(isLocked(keeperLockPath())).toBe(false);
    expect(parts.presence()).toBeUndefined();
    expect(parts.sources).toEqual([]);
    expect(parts.runners).toEqual([]);
    expect(spawn).not.toHaveBeenCalled();
  });

  it('runs two at once only when the assistant’s model is a hosted one', () => {
    expect(macParts().room()).toBe(1);
    settings({ more: '[models]\nassistant = "openrouter/some/model"' });
    expect(macParts().room()).toBe(2);
    settings({ more: '[models]\nchat = "openrouter/some/model"' });
    expect(macParts().room()).toBe(2);
  });

  it('counts a model another quail used as the owner’s chat', () => {
    expect(macParts().idleMs()).toBe(15 * MINUTE);
    noteUseElsewhere(Date.now() - MINUTE);
    expect(macParts().idleMs()).toBe(0);
    noteUseElsewhere(Date.now() - 16 * MINUTE);
    expect(macParts().idleMs()).toBe(15 * MINUTE);
  });

  it('gets every source and feature there is', () => {
    const parts = withFeatures(readConfig(configPath()), fakeParts());
    expect(parts.sources.map((s) => s.name)).toEqual(Object.keys(SOURCES));
    expect(parts.runners).toHaveLength(RUNNERS.length);
  });

  it('writes nothing before the assistant is on', async () => {
    settings({ on: false });
    const keeper = createKeeper(readConfig(configPath()), withFeatures(readConfig(configPath()), macParts()));
    keeper.start();
    await keeper.stop();
    expect(existsSync(keeperLockPath())).toBe(false);
    expect(existsSync(process.env.QUAIL_DB as string)).toBe(false);
  });
});

describe('the log', () => {
  it('has the same trouble once until it is over, and again when it comes back', async () => {
    resume();
    const parts = fakeParts({ start: NOW });
    const runner = fakeRunner('missions');
    let isBroken = true;
    runner.due = () => {
      if (isBroken) throw new Error('no such table');
      return [];
    };
    parts.runners.push(runner);
    await keep(parts);
    await parts.clock.advance(2 * A_PASS);
    const said = 'The feature missions could not say what is due: no such table';
    expect(parts.logged).toEqual([said]);
    isBroken = false;
    await parts.clock.advance(A_PASS);
    isBroken = true;
    await parts.clock.advance(A_PASS);
    expect(parts.logged).toEqual([said, said]);
  });
});

describe('the schedules', () => {
  it('writes each end once, nothing for a run that began, and sets no timer once it was ended', async () => {
    const { after, clock } = fakeParts({ start: NOW });
    const timers = vi.fn(after);
    const id = addSchedule({ timing: 'daily 8:00', prompt: 'today', above: 0 });
    noteEnded(id, {}, NOW - HOUR);
    const source = schedulesSource(readConfig(configPath()), { ...fakeParts(), after: timers });
    const [write, stop] = [vi.fn(), new AbortController()];
    const watching = source.open({ write, health: () => {}, signal: stop.signal });
    noteStarted(id, NOW);
    source.look?.();
    expect(write).not.toHaveBeenCalled();
    noteEnded(id, {}, NOW + SECOND);
    source.look?.();
    source.look?.();
    await clock.advance(MINUTE);
    expect(write).toHaveBeenCalledTimes(1);
    stop.abort();
    await watching;
    timers.mockClear();
    await clock.advance(HOUR);
    expect(timers).not.toHaveBeenCalled();
  });

  it('says when one has ended, and nothing of what ended before', async () => {
    resume();
    const before = addSchedule({ timing: 'daily 8:00', prompt: 'today', above: 0 });
    noteEnded(before, {}, NOW - HOUR);
    const parts = fakeParts({ start: NOW });
    Object.assign(parts, { sources: withFeatures(readConfig(configPath()), parts).sources });
    await keep(parts);
    const added = addSchedule({ timing: 'daily 9:00', prompt: 'What is due today?\nBe short.', above: 0 });
    await parts.clock.advance(MINUTE);
    expect(rows("SELECT * FROM inbox WHERE source = 'schedules'")).toEqual([]);

    noteStarted(added, NOW + MINUTE);
    noteEnded(added, { failure: 'the model said something odd', session: 's1' }, NOW + 2 * MINUTE);
    noteEnded(before, { session: 's2' }, NOW + 3 * MINUTE);
    await parts.clock.advance(MINUTE);
    expect(rows("SELECT external, rev, kind, at, title, data, label FROM inbox WHERE source = 'schedules'")).toEqual([
      {
        external: `schedule:${before}`,
        rev: String(NOW + 3 * MINUTE),
        kind: 'schedule.ended',
        at: NOW + 3 * MINUTE,
        title: 'today',
        data: JSON.stringify({ schedule: before, failed: false, session: 's2' }),
        label: JSON.stringify(OWNER_SAID),
      },
      {
        external: `schedule:${added}`,
        rev: String(NOW + 2 * MINUTE),
        kind: 'schedule.ended',
        at: NOW + 2 * MINUTE,
        title: 'What is due today?',
        data: JSON.stringify({ schedule: added, failed: true, session: 's1' }),
        label: JSON.stringify(OWNER_SAID),
      },
    ]);
  });
});
