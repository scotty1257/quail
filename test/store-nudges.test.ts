import { spawn } from 'node:child_process';
import { join, resolve } from 'node:path';
import type { SQLInputValue } from 'node:sqlite';
import { text } from 'node:stream/consumers';
import { build } from 'esbuild';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { type Label, OWNER_SAID, UNLABELLED } from '../src/autonomy/label';
import { NUMBERS } from '../src/autonomy/numbers';
import { type Asks, counts, wayOf } from '../src/initiative/gate';
import { reasonOf, toneFor, weigh } from '../src/initiative/weigh';
import { channelFor, type Moment } from '../src/initiative/when';
import { whyWords } from '../src/initiative/why';
import type { AssistantNotice, RunnerName } from '../src/keeper/types';
import { readEffect, wake } from '../src/store/assistant';
import { closeDb, getDb } from '../src/store/db';
import type { NewNudge, NudgeWeighed } from '../src/store/nudges';
import * as store from '../src/store/nudges';
import { realTempDir } from './helpers';

/*
 * What quail could say to the owner, and what is asked of those rows, on a real file. Which channel is right is
 * test/initiative-when.test.ts's; here a thing is said once, not while its conversation is looked at, and not any more
 * when it is no longer so.
 */

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const NOW = Date.UTC(2026, 11, 28, 9);
const ANA = 'ana@example.com';
const FROM_ANA: Label = { writers: [`mail:${ANA}`], holds: { mail: [ANA] } };

type Row = Record<string, SQLInputValue>;

beforeEach(() => vi.stubEnv('QUAIL_DB', join(realTempDir('nudges'), 'quail.db')));
afterEach(() => {
  closeDb();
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

const nudge = (o: Partial<NewNudge> = {}): NewNudge => ({
  key: 'c1',
  cause: 'c1',
  topic: 'mail:t1',
  kind: 'reply',
  person: `mail:${ANA}`,
  title: 'Ana asks if Thursday at one works',
  body: 'You are free then.',
  label: FROM_ANA,
  woke: [],
  said: { by: 'model', welcome: 'likely', loss: 'real', fades: 'hours', model: 'ornith' },
  at: NOW,
  ...o,
});
const WEIGHED: NudgeWeighed = {
  glad: 0.5,
  most: 'now',
  least: 'silent',
  because: 'worth',
  worth: { silent: 0, digest: 0.2, break: 0.5, now: 0.1 },
};

const add = (o: Partial<NewNudge> = {}, now = NOW): number => {
  const id = store.addNudge(nudge(o), now);
  if (id === undefined) throw new Error('nothing was written');
  return id;
};
const choose = (id: number, channel: 'silent' | 'digest' | 'break' | 'now' = 'break') =>
  store.chooseChannel(id, channel, WEIGHED, NOW);
const show = (id: number, now = NOW) => store.showNudge(id, { now, way: 'silent', counts: true });
/** One that the owner has been told. */
const shown = (o: Partial<NewNudge> = {}, now = NOW): number => {
  const id = add(o, now);
  choose(id);
  expect(show(id, now)).toBe(true);
  return id;
};
const read = (id: number) => store.readNudge(id);
const titles = (state: 'new' | 'ready', now = NOW) => store.openNudges(state, now).map((n) => n.title);
const withdraw = (o: Partial<Parameters<typeof store.withdrawNudges>[1]> = {}) =>
  store.withdrawNudges('mail:t1', { now: NOW, shown: true, acted: false, why: 'A newer mail came.', ...o });

/** A job in some state, past the rules for making one. */
const job = (ref: string, state: string, woke: number[] = [], runner: RunnerName = 'initiative') =>
  insert('jobs', { runner, ref, woke: JSON.stringify(woke), due: 0, state, tries: 1, made: 0, changed: 0 });
const endJob = (id: number) => exec(`UPDATE jobs SET state = 'done' WHERE id = ${id}`);

let count = 0;
/** A row of `effects` that a look proposed: a card that waits, unless `o` says otherwise. */
const card = (cause: string, o: Row = {}): number => {
  count++;
  return insert('effects', {
    key: `key ${count}`,
    cause,
    kind: 'mail.send',
    scope: `to:${ANA}`,
    recipients: JSON.stringify([ANA]),
    tool: 'mail',
    args: '{}',
    digest: `digest ${count}`,
    shown: JSON.stringify({ title: 'Answer Ana', rows: [] }),
    control: JSON.stringify(FROM_ANA),
    content: JSON.stringify(FROM_ANA),
    model: 'ornith',
    origin: 'initiative',
    made: NOW,
    expires: NOW + 30 * DAY,
    state: 'waiting',
    changed: NOW,
    ...(o.state && o.state !== 'waiting' && { decided_by: 'owner' }),
    ...o,
  });
};
const stateOf = (effect: number) => readEffect(effect)?.state;

/** A mail in the inbox. Gives its id. */
const mail = (external: string, at = NOW, data: string | null = '{"uid":7,"validity":3}', kind = 'mail.new') =>
  insert('inbox', { source: 'mail', external, kind, at, got: at, title: 'Friday', data, label: '{}' });

describe('a nudge', () => {
  it('is read as it was written', () => {
    const about = {
      events: [
        { external: 'E1', rev: '7' },
        { external: 'E2', rev: null },
      ],
      way: 'w',
    };
    const more = { about, want: 3, run: 'r', after: NOW - 1, by: NOW + HOUR, woke: [4, 5] };
    const id = add(more);
    expect(read(id)).toEqual({ ...nudge(more), id, state: 'new', made: NOW });
    const least = nudge({ key: 'c2', cause: undefined, person: undefined, body: undefined });
    expect(read(store.addNudge(least, NOW) ?? 0)).toMatchObject({ key: 'c2', body: '', woke: [] });
    expect(read(99)).toBeUndefined();
  });

  it('is written by a job that starts again in place of its first try, whatever kind it picks', () => {
    const running = job('mail:t1', 'running');
    const id = add({ kind: 'reply', title: 'first try', run: 'r1' });
    expect(titles('new')).toEqual([]); // not while its look runs
    exec("UPDATE jobs SET state = 'waiting'"); // cut off
    expect(titles('new')).toEqual([]);
    const second: Partial<NewNudge> = {
      kind: 'date',
      person: 'mail:bob@example.com',
      title: 'second try',
      body: 'x',
      label: OWNER_SAID,
      woke: [9],
      want: 2,
      run: 'r2',
      said: { by: 'model', welcome: 'sure', loss: 'serious', fades: 'days' },
      at: NOW + 1,
      after: NOW,
      by: NOW + DAY,
    };
    expect(store.addNudge(nudge(second), NOW + 5)).toBe(id);
    endJob(running);
    expect(titles('new')).toEqual(['second try']);
    expect(read(id)).toMatchObject({ ...second, made: NOW });
    expect(withdraw({ shown: false })).toBe(1); // the third try called finish()
    expect(titles('new')).toEqual([]);
  });

  it.each<Partial<NewNudge>>([
    { at: NOW + 0.5 },
    { after: NOW - 0.5 },
    { by: Number.POSITIVE_INFINITY },
    { person: 'event:a b' },
  ])('that nobody could read back is not written, and its maker hears of it: %j', (o) => {
    expect(() => add(o)).toThrow("can't be read back");
    expect(all('SELECT id FROM nudges')).toEqual([]);
    const id = add();
    expect(() => add({ title: 'second try', ...o })).toThrow("can't be read back");
    expect(read(id)?.title).toBe(nudge().title); // its first try stands
  });

  it('is not written again once its channel is chosen, nor after it was taken back', () => {
    const id = add();
    choose(id);
    expect(store.addNudge(nudge({ title: 'another' }), NOW)).toBeUndefined();
    withdraw();
    expect(store.addNudge(nudge({ title: 'another' }), NOW)).toBeUndefined();
    expect(read(id)).toMatchObject({ title: nudge().title, state: 'ended', endedWhy: 'withdrawn' });
  });

  it('has a channel chosen once, with why, and a silent one goes nowhere', () => {
    const [loud, silent] = [add(), add({ key: 'c2' })];
    expect(choose(loud, 'now')).toBe(true);
    expect(choose(loud, 'digest')).toBe(false);
    expect(read(loud)).toMatchObject({ state: 'ready', channel: 'now', weighed: WEIGHED });
    expect(choose(silent, 'silent')).toBe(true);
    expect(read(silent)).toMatchObject({ state: 'silent', channel: 'silent' });
    expect([titles('new'), titles('ready')]).toEqual([[], [nudge().title]]);
    expect(show(silent)).toBe(false);
  });

  it('is made quieter only while it could still interrupt', () => {
    const demote = (id: number) => changes(store.DEMOTE, { id, weighed: JSON.stringify(WEIGHED), now: NOW });
    const [loud, line, told] = [add(), add({ key: 'c2' }), shown({ key: 'c3' })];
    expect(demote(loud)).toBe(0); // it has no channel yet
    choose(loud, 'now');
    choose(line, 'digest');
    expect([loud, line, told].map(demote)).toEqual([1, 0, 0]);
    expect(read(loud)).toMatchObject({ state: 'ready', channel: 'digest' });
  });

  it('is given out oldest first, when its time has come', () => {
    add({ key: 'b', title: 'b', at: NOW + 2, after: NOW + 10 }, NOW + 5);
    add({ key: 'a', title: 'a', at: NOW + 1 });
    add({ key: 'c', title: 'c', at: NOW + 2 });
    expect(titles('new')).toEqual(['a', 'c']);
    expect(titles('new', NOW + 10)).toEqual(['a', 'b', 'c']);
  });

  it('can’t make a move there isn’t', () => {
    const [told, silent] = [shown(), add({ key: 'c2' })];
    choose(silent, 'silent');
    const move = (id: number, state: string) => () => exec(`UPDATE nudges SET state = '${state}' WHERE id = ${id}`);
    expect(move(told, 'new')).toThrow('cannot make this move');
    expect(move(silent, 'ready')).toThrow('cannot make this move');
    expect(move(add({ key: 'c3' }), 'shown')).toThrow('cannot make this move');
    exec(`UPDATE nudges SET state = 'ended', ended_why = 'answered' WHERE id = ${told}`);
    expect(move(told, 'shown')).toThrow('cannot make this move');
    expect(move(add({ key: 'c4' }), 'ready')).toThrow('CHECK'); // with no channel
  });

  it('is found by what it is about, oldest first', () => {
    const [first, , second] = [shown(), add({ key: 'c2', topic: 'mail:t2' }), add({ key: 'c3' })];
    const before = add({ key: 'c4' }, NOW - 1); // the time says which is older, not the id
    expect(store.nudgesAbout('mail:t1').map((n) => n.id)).toEqual([before, first, second]);
  });

  it('is found while it waits for the owner, the one they were told last first', () => {
    const waiting = () => store.shownNudges().map((n) => n.id);
    const [first, other] = [shown(), shown({ key: 'c2' }, NOW + 5)];
    add({ key: 'c3' });
    expect(waiting()).toEqual([other, first]);
    const together = shown({ key: 'c4' }, NOW + 5); // two lines of one summary
    expect(waiting()).toEqual([together, other, first]);
    store.react(first, 'later', 'desktop', NOW + 6);
    expect(waiting()).toEqual([together, other]);
    expect(show(first, NOW + 3 * HOUR)).toBe(true);
    expect(waiting()).toEqual([first, together, other]);
  });
});

describe('a second mail while quail still thinks', () => {
  it('leaves only what the newest one came to: 9:12, 10:00, 10:47', () => {
    const first = add();
    choose(first);
    expect(titles('ready')).toHaveLength(1);
    wake('initiative', 'mail:t1', { due: NOW }, NOW); // 10:00, as the mail is handed out
    expect(titles('ready', NOW + 2 * HOUR)).toEqual([]);
    const second = add({ key: 'c2', cause: 'c2', title: 'Ana takes Thursday back' });
    const kinds = ['reply', 'date', 'money', 'want', 'news'] as const;
    expect(withdraw({ kinds, keep: ['c2'] })).toBe(1);
    exec("UPDATE jobs SET state = 'done'");
    expect([titles('ready'), titles('new')]).toEqual([[], ['Ana takes Thursday back']]);
    expect([read(first)?.endedWhy, read(second)?.state]).toEqual(['withdrawn', 'new']);
  });

  it('holds back only what is about its own thread, and only for the look', () => {
    add();
    job('mail:t2', 'waiting');
    job('mail:t1', 'running', [], 'missions');
    for (const state of ['done', 'failed']) job('mail:t1', state);
    expect(titles('new')).toHaveLength(1);
  });
});

describe('showing', () => {
  it('happens once, and what the owner is told is written with it', () => {
    const id = add({ kind: 'date' });
    expect(show(id)).toBe(false); // it has no channel yet
    choose(id);
    expect(store.showNudge(id, { now: NOW + 1, way: 'sound', counts: true, digest: 4 })).toBe(true);
    expect(show(id)).toBe(false);
    expect(read(id)).toMatchObject({ state: 'shown', shown: NOW + 1, digest: 4 });
    const { title, body: text } = nudge();
    expect(all('SELECT * FROM notices').map(store.parseNotice)).toEqual([
      {
        id: 1,
        name: `nudge:${id}`,
        notice: { what: 'nudge', nudge: id, kind: 'date', title, text },
        way: 'sound',
        counts: true,
        made: NOW + 1,
        went: NOW + 1,
      },
    ]);
  });

  it('does not happen when nobody could write down that it did', () => {
    const id = add();
    choose(id);
    exec("CREATE TRIGGER refused BEFORE INSERT ON notices BEGIN SELECT RAISE(ABORT, 'no room'); END");
    expect(() => show(id)).toThrow('no room');
    expect(read(id)?.state).toBe('ready');
    expect(getDb().isTransaction).toBe(false);
  });

  it('waits for its time and for a pause, and is no use too late', () => {
    const id = add({ after: NOW + MINUTE, by: NOW + HOUR });
    choose(id);
    expect(store.showNudge(id, { now: NOW + MINUTE, way: 'wait', counts: false })).toBe(false);
    expect(show(id, NOW + MINUTE - 1)).toBe(false);
    expect(show(id, NOW + HOUR)).toBe(false);
    expect(all('SELECT * FROM notices')).toEqual([]);
    expect(show(id, NOW + MINUTE)).toBe(true);
  });

  it('counts as one of the day’s interruptions when the caller says so, for 24 hours', () => {
    shown();
    const line = add({ key: 'c2' });
    choose(line, 'digest');
    store.showNudge(line, { now: NOW + 1, digest: 1, way: 'summary', counts: false });
    shown({ key: 'c3' }, NOW + 5);
    expect(store.toldSince(NOW + 6)).toEqual([NOW, NOW + 5]);
    expect(store.toldSince(NOW + DAY)).toEqual([NOW + 5]);
  });

  it('is done by one of two quails, and counted once', { timeout: 60_000 }, async () => {
    const ids = Array.from({ length: 60 }, (_, i) => add({ key: `c${i}` }));
    for (const id of ids) choose(id);
    const quail = await bundled(`
      import { getDb } from './src/store/db';
      import { showNudge } from './src/store/nudges';
      const { ids, now } = JSON.parse(process.argv[2]);
      getDb();
      process.stdin.once('data', () => {
        console.log(JSON.stringify(ids.map((id) => showNudge(id, { now, way: 'silent', counts: true }))));
        process.exit();
      });
      console.error('open');`);
    const both = [0, 1].map(() => {
      const child = spawn(process.execPath, [quail, JSON.stringify({ ids, now: NOW })], { env: process.env });
      const said = text(child.stdout);
      return { child, open: new Promise((ready) => child.stderr.once('data', ready)), said };
    });
    try {
      await Promise.all(both.map((q) => q.open));
      for (const q of both) q.child.stdin.write('go\n');
      const [one = [], two = []] = (await Promise.all(both.map((q) => q.said))).map((s) => JSON.parse(s) as boolean[]);
      expect(ids.map((_, i) => Number(one[i]) + Number(two[i]))).toEqual(ids.map(() => 1));
    } finally {
      for (const q of both) q.child.kill('SIGKILL');
    }
    expect(all('SELECT name FROM notices')).toHaveLength(ids.length);
    expect(store.toldSince(NOW + 1)).toHaveLength(ids.length);
  });
});

/** Another quail's program, made as the released one is. */
async function bundled(contents: string): Promise<string> {
  const outfile = join(realTempDir('nudges-bundle'), 'quail.mjs');
  const root = resolve(import.meta.dirname, '..');
  const stdin = { contents, resolveDir: root, loader: 'ts' } as const;
  await build({ stdin, outfile, bundle: true, platform: 'node', format: 'esm', target: 'node22', logLevel: 'error' });
  return outfile;
}

describe('what the owner does with it', () => {
  const react = (id: number, reaction: store.Reacted, now = NOW) => store.react(id, reaction, 'desktop', now);
  const row = (id: number) =>
    get('SELECT state, ended_why, reaction, reacted, reacted_on FROM nudges WHERE id = :id', { id });

  it('is only noted when they swept it away or opened it, and the line stays', () => {
    const id = shown();
    expect(react(id, 'closed', NOW + 3)).toBe(true);
    expect(row(id)).toEqual({
      state: 'shown',
      ended_why: null,
      reaction: 'closed',
      reacted: NOW + 3,
      reacted_on: 'desktop',
    });
    expect(react(id, 'opened')).toBe(true);
    expect(react(id, 'closed')).toBe(false); // it says less than that they opened it
    expect(read(id)).toMatchObject({ state: 'shown', reaction: 'opened' });
  });

  it.each(['done', 'quiet'] as const)('ends it when they pressed %s', (reaction) => {
    const id = shown();
    expect(react(id, reaction)).toBe(true);
    expect(read(id)).toMatchObject({ state: 'ended', endedWhy: 'answered', reaction });
    expect(react(id, 'opened')).toBe(false);
  });

  it('is nothing for what they were never told, but for "sooner"', () => {
    const [fresh, ready, silent, late, gone] = ['a', 'b', 'c', 'd', 'e'].map((key) => add({ key, topic: key }));
    choose(ready as number);
    choose(silent as number, 'silent');
    changes('UPDATE nudges SET by = :now WHERE id = :id', { id: late as number, now: NOW });
    changes(store.EXPIRE, { now: NOW });
    store.withdrawNudges('e', { now: NOW, shown: true, acted: false, why: '' });
    const ids = [fresh, ready, silent, late, gone] as number[];
    expect(ids.map((id) => react(id, 'done'))).toEqual(ids.map(() => false));
    expect(ids.map((id) => react(id, 'sooner'))).toEqual([false, false, true, true, false]);
    expect(read(silent as number)).toMatchObject({ state: 'silent', reaction: 'sooner' });
    expect(read(late as number)).toMatchObject({ state: 'ended', endedWhy: 'expired', reaction: 'sooner' });
  });

  it('brings it back two hours after "later", or in the summary before that', () => {
    const [id, before] = [shown(), shown({ key: 'c2', title: 'before' })];
    expect(react(id, 'later')).toBe(true);
    expect(react(id, 'later')).toBe(false);
    expect(store.react(before, 'later', 'terminal', NOW, NOW + HOUR)).toBe(true);
    expect(titles('ready', NOW + HOUR - 1)).toEqual([]);
    expect(titles('ready', NOW + HOUR)).toEqual(['before']);
    expect(titles('ready', NOW + 2 * HOUR)).toHaveLength(2);
    const back = read(id);
    expect(back).toMatchObject({ state: 'ready', shown: NOW, channel: 'break' });
    expect(back?.reaction).toBeUndefined();
    if (back) expect(weigh(back, { tones: [] }).least).toBe('break'); // they asked for it
    expect(show(id, NOW + 2 * HOUR)).toBe(true);
    expect(store.react(before, 'later', 'terminal', NOW, NOW + 9 * HOUR)).toBe(false); // it isn't shown
  });

  it('still counts for one they put off, so "later 31" and then "done 31" ends it', () => {
    const [done, quiet, sooner] = ['a', 'b', 'c'].map((key) => shown({ key })) as [number, number, number];
    for (const id of [done, quiet, sooner]) react(id, 'later');
    expect([react(done, 'done'), react(quiet, 'quiet'), react(sooner, 'sooner')]).toEqual([true, true, true]);
    expect(read(done)).toMatchObject({ state: 'ended', endedWhy: 'answered', reaction: 'done' });
    expect(read(quiet)).toMatchObject({ state: 'ended', endedWhy: 'answered', reaction: 'quiet' });
    expect(read(sooner)).toMatchObject({ state: 'ready', reaction: 'sooner' });
    expect(store.openNudges('ready', NOW + 2 * HOUR).map((n) => n.id)).toEqual([sooner]);
  });

  it('teaches quail nothing: swept away 60 times, "leave" is said the 61st time as the first', () => {
    const leave = (i: number, now: number) => {
      const id = add(
        {
          key: `leave|E${i}|1|w`,
          cause: undefined,
          topic: `event:E${i}`,
          kind: 'leave',
          person: undefined,
          said: { by: 'rule', welcome: 'sure', loss: 'serious', fades: 'minutes' },
          at: now,
          by: now + 20 * MINUTE,
        },
        now,
      );
      const [open] = store.openNudges('new', now);
      if (open?.id !== id) throw new Error('it is not there to be said');
      const moment: Moment = {
        now,
        digestAt: now + 8 * HOUR,
        told: store.toldSince(now),
        perDay: NUMBERS.nudges.day,
        quietUntil: now + HOUR,
        meetingUntil: now + HOUR,
      };
      const w = weigh(open, { accepted: true, tones: store.liveTones() });
      const choice = channelFor(w, moment);
      const { glad, most, least } = w;
      store.chooseChannel(
        id,
        choice.channel,
        { glad, most, least, because: reasonOf(w, choice), worth: choice.worth },
        now,
      );
      const asks: Asks = { what: 'nudge', channel: 'now', pressing: w.pressing || undefined };
      const way = wayOf(asks, moment, false);
      const was = store.showNudge(id, { now, way, counts: counts(asks, way) });
      return { id, was, way, channel: choice.channel };
    };
    for (let i = 0; i < 60; i++) {
      const { id, was } = leave(i, NOW + i * MINUTE);
      expect(was, `${i}`).toBe(true);
      expect(react(id, 'closed', NOW + i * MINUTE)).toBe(true);
    }
    expect(store.toldSince(NOW + HOUR)).toHaveLength(60);
    expect(leave(60, NOW + HOUR)).toMatchObject({ was: true, way: 'sound', channel: 'now' });
  });
});

describe('time', () => {
  const expire = (now: number) => changes(store.EXPIRE, { now });

  it('ends what it is too late to say, and a week after it was said what nobody answered', () => {
    const [late, ready, told, short] = [
      add({ by: NOW + HOUR }),
      add({ key: 'c2', by: NOW + HOUR }),
      shown({ key: 'c3' }),
      shown({ key: 'c4', by: NOW + 2 * HOUR }),
    ];
    add({ key: 'c5' }); // of use for ever
    choose(ready);
    expect(expire(NOW + HOUR - 1)).toBe(0);
    expect(expire(NOW + HOUR)).toBe(2);
    expect([late, ready].map((id) => read(id)?.endedWhy)).toEqual(['expired', 'expired']);
    expect([read(late)?.channel, read(ready)?.channel]).toEqual(['silent', 'break']);
    expect(expire(NOW + 2 * HOUR)).toBe(1);
    expect(read(short)?.endedWhy).toBe('expired');
    expect(expire(NOW + 7 * DAY - 1)).toBe(0);
    expect(expire(NOW + 7 * DAY)).toBe(1);
    expect(read(told)?.endedWhy).toBe('expired');
  });
});

describe('what is taken back', () => {
  it('is of one topic, of the kinds and but for the keys that are named', () => {
    const ids = [
      add({ key: 'a', kind: 'reply' }),
      add({ key: 'b', kind: 'follow' }),
      add({ key: 'c', kind: 'date' }),
      add({ key: 'd', topic: 'mail:t2' }),
    ];
    expect(withdraw({ kinds: ['reply', 'date'], keep: ['c'] })).toBe(1);
    expect(ids.map((id) => read(id)?.state)).toEqual(['ended', 'new', 'new', 'new']);
    expect(withdraw()).toBe(2);
    expect(withdraw()).toBe(0);
    expect(read(ids[3] as number)?.state).toBe('new');
  });

  it('leaves what the owner has seen when it should, and says when they did it themselves', () => {
    const [told, waits] = [shown(), add({ key: 'c2' })];
    expect(withdraw({ shown: false, acted: true })).toBe(1);
    expect(read(waits)).toMatchObject({ state: 'ended', endedWhy: 'withdrawn' });
    expect(get(`SELECT reaction, reacted FROM nudges WHERE id = ${waits}`)).toEqual({ reaction: null, reacted: null });
    expect(read(told)?.state).toBe('shown');
    expect(withdraw({ acted: true, now: NOW + 9 })).toBe(1);
    expect(read(told)).toMatchObject({ state: 'ended', endedWhy: 'answered', reaction: 'acted' });
    expect(get(`SELECT reacted FROM nudges WHERE id = ${told}`)?.reacted).toBe(NOW + 9);
  });

  it('counts one that they put off as seen: it comes back, unless they did it themselves', () => {
    const id = shown();
    const waits = card('c1');
    store.react(id, 'later', 'desktop', NOW);
    expect(withdraw({ shown: false, acted: false })).toBe(0); // the look came to nothing
    expect([titles('ready', NOW + 2 * HOUR), stateOf(waits)]).toEqual([[nudge().title], 'waiting']);
    expect(withdraw({ acted: true, now: NOW + 9 })).toBe(1);
    expect(read(id)).toMatchObject({ state: 'ended', endedWhy: 'answered', reaction: 'acted' });
    expect(get(`SELECT reacted FROM nudges WHERE id = ${id}`)?.reacted).toBe(NOW + 9);
  });

  it('takes its waiting cards with it, and no other', () => {
    shown();
    add({ key: 'c2', cause: 'c2', topic: 'mail:t2' });
    const [mine, both, held, other] = [
      card('c1'),
      card('c1', { kind: 'reminder.add', scope: 'list:Quail' }),
      card('c1', { state: 'held', due: NOW }),
      card('c2'),
    ];
    expect(withdraw({ acted: true, why: 'You answered it yourself.' })).toBe(1);
    expect([mine, both, held, other].map(stateOf)).toEqual(['expired', 'expired', 'held', 'waiting']);
    expect(readEffect(mine)).toMatchObject({ why: 'You answered it yourself.', changed: NOW });
    expect(all("SELECT external FROM inbox WHERE kind = 'effect.expired'")).toHaveLength(2);
  });

  it('is all of it or nothing', () => {
    const id = shown();
    const waits = card('c1');
    exec("CREATE TRIGGER refused BEFORE INSERT ON inbox BEGIN SELECT RAISE(ABORT, 'no room'); END");
    expect(() => withdraw()).toThrow('no room');
    expect([read(id)?.state, stateOf(waits)]).toEqual(['shown', 'waiting']);
  });
});

describe('what is no longer so', () => {
  const agenda = (events: Record<string, string>) =>
    new Map(Object.entries(events).map(([external, rev]) => [external, { rev }]));
  const about = (events: Record<string, string | null>) => ({
    events: Object.entries(events).map(([external, rev]) => ({ external, rev })),
  });

  it('is said by the events it names, as they were', () => {
    expect(store.isStill(about({ E1: '1' }), agenda({ E1: '1', E2: '5' }))).toBe(true);
    expect(store.isStill(about({ E1: '1' }), agenda({ E1: '2' }))).toBe(false);
    expect(store.isStill(about({ E1: '1' }), agenda({}))).toBe(false);
    expect(store.isStill(about({ E1: null }), agenda({}))).toBe(true);
    expect(store.isStill(about({ E1: null }), agenda({ E1: '3' }))).toBe(false);
    expect(store.isStill(about({ E1: '1', E2: '1' }), agenda({ E1: '1', E2: '2' }))).toBe(false);
  });

  it('ends, told or not, and what is about no event stays', () => {
    const event = (key: string, rev: string | null) =>
      ({ key, cause: undefined, topic: `event:${key}`, kind: 'leave', about: about({ E1: rev }) }) as const;
    const [old, told, now, gone] = [
      add(event('a', '1')),
      shown(event('b', '1')),
      add(event('c', '2')),
      add(event('d', null)),
    ];
    const mailed = add();
    expect(store.dropStale(NOW, agenda({ E1: '2' }))).toBe(3);
    expect([old, told, gone].map((id) => read(id)?.endedWhy)).toEqual(['withdrawn', 'withdrawn', 'withdrawn']);
    expect([now, mailed].map((id) => read(id)?.state)).toEqual(['new', 'new']);
    expect(store.dropStale(NOW, agenda({ E1: '2' }))).toBe(0);
    // The job runs again after a crash: it is the same row, and what was taken back stays so.
    expect(store.addNudge(nudge(event('c', '2')), NOW)).toBe(now);
    expect(store.addNudge(nudge(event('a', '1')), NOW)).toBeUndefined();
  });
});

describe('the cards of a look', () => {
  const old = (now = NOW) => all(store.OLD_CARDS, { now, most: 5 }).map((r) => r.id);
  const settle = () => changes(store.SETTLED, { now: NOW + 2 });

  it('that came back after a yes are not too old, and leave the five places to the others', () => {
    const others = Array.from({ length: 5 }, () => card('c1', { origin: 'initiative' }));
    const back = Array.from({ length: 5 }, () => card('c1', { origin: 'initiative' }));
    expect(all(store.OLD_CARDS, { now: NOW, most: 5, back: '[]' }).map((r) => r.id)).toEqual(others);
    expect(all(store.OLD_CARDS, { now: NOW, most: 5, back: JSON.stringify(back) })).toEqual([]);
  });

  it('end the line once they are answered after it was said, and none is open', () => {
    const id = add();
    card('c1', { state: 'done', changed: NOW - 1 }); // a reminder it made by itself, before it said anything
    const waits = card('c1');
    choose(id);
    show(id);
    expect(settle()).toBe(0);
    changes("UPDATE effects SET state = 'declined', changed = :now WHERE id = :id", { id: waits, now: NOW + 1 });
    const second = card('c1', { state: 'held' });
    expect(settle()).toBe(0);
    changes("UPDATE effects SET state = 'stopped', changed = :now WHERE id = :id", { id: second, now: NOW + 1 });
    expect(settle()).toBe(1);
    expect(read(id)).toMatchObject({ state: 'ended', endedWhy: 'answered', reaction: 'acted' });
  });

  it('end a line that was put off too, so nobody is told again of what they answered', () => {
    const id = shown();
    const waits = card('c1');
    store.react(id, 'later', 'desktop', NOW);
    expect(settle()).toBe(0);
    changes("UPDATE effects SET state = 'declined', changed = :now WHERE id = :id", { id: waits, now: NOW + 1 });
    expect(settle()).toBe(1);
    expect(read(id)).toMatchObject({ state: 'ended', endedWhy: 'answered', reaction: 'acted' });
    expect(show(id, NOW + 2 * HOUR)).toBe(false);
  });

  it('end nothing that the owner was not told yet', () => {
    const id = add();
    choose(id);
    card('c1', { state: 'done', changed: NOW + 1 }); // by a standing yes
    expect(settle()).toBe(0);
    expect(read(id)?.state).toBe('ready');
  });

  it('end nothing when all quail did was before the line, or there are none', () => {
    shown();
    shown({ key: 'c2', cause: undefined });
    card('c1', { state: 'done', changed: NOW - 1 });
    expect(settle()).toBe(0);
  });

  it('that nobody answered, because they were taken back or failed, leave the line where it is', () => {
    const id = shown();
    for (const state of ['expired', 'failed', 'edited']) card('c1', { state, changed: NOW + 1 });
    expect(settle()).toBe(0);
    expect(read(id)?.state).toBe('shown');
  });

  it('go two days after the line, and when it ended or was silent', () => {
    const [told, silent, ended] = [shown(), add({ key: 'c2', cause: 'c2' }), shown({ key: 'c3', cause: 'c3' })];
    const [a, b, c] = [card('c1'), card('c2'), card('c3')];
    expect(old()).toEqual([]);
    choose(silent, 'silent');
    store.react(ended, 'done', 'web', NOW);
    expect(old()).toEqual([b, c]);
    expect(old(NOW + 2 * DAY - 1)).toEqual([b, c]);
    expect(old(NOW + 2 * DAY)).toEqual([a, b, c]);
    expect(read(told)?.state).toBe('shown');
  });

  it('are five at most, however many a newer mission has', () => {
    for (let i = 0; i < 5; i++) card(`x${i}`);
    for (let i = 0; i < 6; i++) card(`m${i}`, { origin: 'mission' });
    expect(old()).toEqual([]);
  });

  it('are five at most, and a mission’s are none of them', () => {
    card('m', { origin: 'mission' });
    for (let i = 0; i < 15; i++) {
      card(`x${i}`);
      for (const id of old()) exec(`UPDATE effects SET state = 'expired' WHERE id = ${id}`);
    }
    expect(all("SELECT cause FROM effects WHERE state = 'waiting' ORDER BY id").map((r) => r.cause)).toEqual([
      'm',
      'x10',
      'x11',
      'x12',
      'x13',
      'x14',
    ]);
  });
});

describe('an answer that somebody gets already', () => {
  const other = (since = NOW, cause = 'mine') => store.answering(`to:${ANA}`, cause, since);

  it('is one that waits, or went out since, from another cause', () => {
    expect(other()).toBeUndefined();
    const sent = card('mission', { state: 'done', origin: 'mission', changed: NOW + 5 });
    expect(other()).toEqual({ id: sent, state: 'done', changed: NOW + 5 });
    expect(other(NOW + 5)).toBeUndefined(); // she has written again since
    expect(other(NOW, 'mission')).toBeUndefined();
    for (const state of ['waiting', 'held', 'sending', 'unknown']) {
      const id = card(state, { state, kind: state === 'held' ? 'mail.sendFiles' : 'message.send' });
      expect(other(NOW + 5)).toMatchObject({ id, state });
      exec(`DELETE FROM effects WHERE id = ${id}`);
    }
  });

  it('is the newest of several, whose time quail names', () => {
    card('first', { state: 'done', changed: NOW + 5 });
    const second = card('second', { state: 'done', changed: NOW + 9 });
    expect(other()).toEqual({ id: second, state: 'done', changed: NOW + 9 });
    const waits = card('third');
    expect(other()).toMatchObject({ id: waits, state: 'waiting' });
  });

  it('is none that was refused, is for somebody else, or only a draft', () => {
    for (const state of ['declined', 'stopped', 'expired', 'failed', 'undone', 'edited'])
      card(state, { state, changed: NOW + 5 });
    card('b', { scope: 'to:bob@example.com' });
    card('d', { kind: 'mail.draft' });
    expect(other()).toBeUndefined();
  });
});

describe('the mails in play', () => {
  const inPlay = (now = NOW) => store.inPlay(now).map((m) => m.external);

  it('are those behind what quail still wants to say or look into', () => {
    const [a, b, c, d, e] = ['a', 'b', 'c', 'd', 'e'].map((name) => mail(name)) as [
      number,
      number,
      number,
      number,
      number,
    ];
    add({ woke: [a, d] });
    choose(add({ key: 'c2', topic: 'mail:t2', woke: [d] }));
    job('sort', 'waiting', [b]);
    job('x', 'waiting', [c], 'missions');
    job('y', 'done', [e]);
    shown({ key: 'c3', topic: 'mail:t3', woke: [e] });
    expect(store.inPlay(NOW)).toEqual(['a', 'b', 'd'].map((external) => ({ external, uid: 7, validity: 3 })));
    withdraw();
    expect(inPlay()).toEqual(['b', 'd']);
    expect(inPlay(NOW + 3 * DAY)).toEqual([]);
  });

  it('are only new mails, and only those the source could ask about', () => {
    const rows = [mail('old', NOW, undefined, 'mail.old'), mail('none', NOW, null), mail('bad', NOW, '{'), mail('ok')];
    const event = insert('inbox', {
      source: 'calendar',
      external: 'E',
      kind: 'mail.new',
      at: 1,
      got: NOW,
      title: '',
      label: '{}',
      data: '{"uid":8,"validity":3}',
    });
    add({ woke: [...rows, event] });
    expect(inPlay()).toEqual(['ok']);
  });
});

describe('a wish', () => {
  const MIDNIGHT = NOW + 80 * MINUTE;
  const wish = (o: Partial<store.NewWant> = {}) =>
    store.addWant(
      {
        words: 'the invoice from Vattenfall',
        channel: 'break',
        again: false,
        label: OWNER_SAID,
        until: NOW + 90 * DAY,
        ...o,
      },
      NOW,
    );
  const missing = (now = MIDNIGHT + HOUR) => all(store.MISSING, { now }).map((row) => store.parseWant(row)?.id);
  const looked = (at: number) =>
    exec(`INSERT OR REPLACE INTO sources (name, looked, changed) VALUES ('mail', ${at}, 0)`);
  const states = () => all('SELECT state FROM wants ORDER BY id').map((row) => row.state);

  it('is read as it was written, until it ends', () => {
    const given = { who: 'vattenfall.se', channel: 'now', again: true, missingBy: MIDNIGHT } as const;
    const id = wish(given);
    const other = wish();
    expect(store.openWants()).toMatchObject([
      { id, words: 'the invoice from Vattenfall', ...given, label: OWNER_SAID, state: 'open', made: NOW },
      { id: other, again: false },
    ]);
    expect(store.openWants()[1]).not.toHaveProperty('who', expect.anything());
    expect(store.endWant(id, 'ended', NOW)).toBe(true);
    expect(store.endWant(id, 'lapsed', NOW)).toBe(false);
    expect(store.endWant(other, 'lapsed', NOW)).toBe(true);
    expect([states(), store.openWants()]).toEqual([['ended', 'lapsed'], []]);
  });

  it('that quail could not read back is not written, and the owner hears of it', () => {
    expect(() => wish({ until: NOW + 0.5 })).toThrow("can't be read back");
    expect(() => wish({ missingBy: NOW + 0.5 })).toThrow("can't be read back");
    expect(all('SELECT id FROM wants')).toEqual([]);
  });

  it('whose words can’t be stood behind says so', () => {
    wish();
    exec("UPDATE wants SET label = '{'");
    expect(store.openWants()[0]?.label).toEqual(UNLABELLED);
  });

  it('is one line at 8:00, and never both "it is here" and "it has not come"', () => {
    looked(MIDNIGHT + 1);
    const want = wish({ missingBy: MIDNIGHT });
    wish(); // one with no day
    expect(missing()).toEqual([want]);
    expect(missing(MIDNIGHT - 1)).toEqual([]);
    const sort = job('sort', 'waiting', [mail('in:1')]); // 22:40
    expect(missing()).toEqual([]); // not sorted yet
    endJob(sort);
    expect(missing()).toEqual([want]);
    job('sort', 'running', [mail('in:2', MIDNIGHT + 1)]); // it came after the day
    job('mail:t1', 'waiting', [1], 'missions');
    expect(missing()).toEqual([want]);
    add({ want, kind: 'want' });
    expect(missing()).toEqual([want]); // found: whether its sender counts is for wants.ts to say
    add({ want, kind: 'want', key: `want|${want}|missing` });
    expect(missing()).toEqual([]); // said already
    exec('DELETE FROM nudges');
    looked(MIDNIGHT); // the mailbox wasn't read since
    expect(missing()).toEqual([]);
    looked(MIDNIGHT + 1);
    store.endWant(want, 'ended', NOW);
    expect(missing()).toEqual([]);
  });

  it('is not met by a second mail while the first one stands', () => {
    const want = wish();
    const found = (key: string) => get(store.FOUND, { want, key }) !== undefined;
    add({ want, kind: 'want' });
    expect([found('c2'), found('c1')]).toEqual([true, false]);
    withdraw();
    expect(found('c2')).toBe(false);
  });

  it('is met once the owner heard of it, but for one that counts every time', () => {
    const [once, always, ended] = [wish(), wish({ again: true }), wish()];
    store.endWant(ended, 'ended', NOW);
    const met = (want: number) => changes(store.MET, { want, now: NOW });
    expect([once, always, ended].map(met)).toEqual([1, 0, 0]);
    expect(states()).toEqual(['met', 'open', 'ended']);
  });
});

describe('a notice', () => {
  const waiting = (n: number): AssistantNotice => ({ what: 'waiting', count: n });
  const went = (id: number, o: Partial<Parameters<typeof store.endNotice>[1]> = {}) =>
    store.endNotice(id, { way: 'silent', counts: true, now: NOW, ...o });

  it('that still waits is replaced by its newer self, and goes out once', () => {
    store.addNotice('waiting', waiting(1), NOW);
    store.addNotice('held:4', { what: 'held', effect: 4, due: NOW, again: true }, NOW);
    store.addNotice('waiting', waiting(2), NOW + 1);
    const [first, held] = store.openNotices();
    expect(first).toMatchObject({ name: 'waiting', notice: { count: 2 }, made: NOW, counts: false });
    expect(held?.notice).toEqual({ what: 'held', effect: 4, due: NOW, again: true });
    const id = first?.id ?? 0;
    expect(store.lastNotice('waiting')).toBeUndefined();
    expect([went(id), went(id)]).toEqual([true, false]);
    store.addNotice('waiting', waiting(3), NOW + 2);
    expect(store.openNotices().map((n) => n.name)).toEqual(['held:4', 'waiting']);
    expect(store.lastNotice('waiting')).toMatchObject({ id, way: 'silent', went: NOW, counts: true });
    const newer = store.openNotices()[1]?.id ?? 0;
    expect(went(newer, { now: NOW + 3 })).toBe(true);
    expect(store.lastNotice('waiting')).toMatchObject({ id: newer, went: NOW + 3 });
  });

  it('counts, but not when macOS didn’t show it, the summary has it, or it is no longer so', () => {
    for (const name of ['a', 'b', 'c']) store.addNotice(name, waiting(1), NOW);
    const [a, b, c] = store.openNotices().map((n) => n.id) as [number, number, number];
    went(a);
    went(b, { way: 'summary', counts: false });
    expect(store.toldSince(NOW + 1)).toEqual([NOW]);
    changes(store.REFUSED, { id: a });
    expect(store.toldSince(NOW + 1)).toEqual([]);
    expect([store.dropNotice(c), store.dropNotice(a)]).toEqual([true, false]);
    expect(all('SELECT name FROM notices').map((n) => n.name)).toEqual(['a', 'b']);
  });

  it('is read whatever it is about', () => {
    const notices: AssistantNotice[] = [
      { what: 'waiting', count: 1, title: 'Answer Ana' },
      { what: 'held', effect: 1, due: 2, title: 't', again: true, screen: true },
      { what: 'unknown', effect: 1, title: 't' },
      { what: 'failed', effect: 1, title: 't' },
      { what: 'source', source: 'mail' },
      { what: 'nudge', nudge: 1, kind: 'leave', title: 't', text: 'x', more: 2 },
      { what: 'digest', digest: 1, count: 2, events: true, day: 'today' },
      { what: 'mission', id: 1, came: 'back', title: 't' },
    ];
    for (const [i, n] of notices.entries()) store.addNotice(`${i}`, n, NOW);
    expect(store.openNotices().map((n) => n.notice)).toEqual(notices);
  });
});

describe('what the owner said about how loud', () => {
  const tone = (o: Partial<store.NewTone> = {}) =>
    store.addTone({ kind: 'reply', person: `mail:${ANA}`, say: 'digest', said: 'Quail keeps it.', ...o }, NOW);

  it('counts until they take it back, and a newer word takes the place of the older', () => {
    const [first, person] = [tone({ nudge: 31 }), tone({ kind: '', say: 'never' })];
    expect(store.liveTones()).toEqual([
      { id: first, kind: 'reply', person: `mail:${ANA}`, say: 'digest', said: 'Quail keeps it.', nudge: 31, made: NOW },
      { id: person, kind: '', person: `mail:${ANA}`, say: 'never', said: 'Quail keeps it.', made: NOW },
    ]);
    const second = tone({ say: 'sooner' });
    expect(store.liveTones().map((t) => [t.id, t.say])).toEqual([
      [person, 'never'],
      [second, 'sooner'],
    ]);
    expect([store.endTone(second, NOW), store.endTone(second, NOW)]).toEqual([true, false]);
    expect(store.liveTones().map((t) => t.id)).toEqual([person]);
    expect(all('SELECT id FROM tones')).toHaveLength(3);
    tone({ say: 'never' });
    expect(store.addTone({ kind: 'reply', person: `mail:${ANA}`, say: 'digest', said: '' }, NOW + 9)).toBe(5);
    const ended = all('SELECT ended FROM tones ORDER BY id').map((t) => t.ended);
    expect(ended).toEqual([NOW, null, NOW, NOW + 9, null]); // when each of them stopped counting
  });

  it('stays as it was when the newer word can’t be written', () => {
    const id = tone();
    expect(() => tone({ say: 'unread' })).toThrow(/CHECK/); // whom quail never reads, of every kind
    expect(() => tone({ kind: '', person: '' })).toThrow(/CHECK/);
    expect(store.liveTones().map((t) => t.id)).toEqual([id]);
  });

  it('is found by the address and domain however they were typed', () => {
    tone({ person: 'mail:Ana@Example.com' });
    expect(store.liveTones()[0]?.person).toBe(`mail:${ANA}`);
    tone({ kind: 'leave', person: 'event:ABC-1', say: 'sooner' });
    expect(store.liveTones()[1]?.person).toBe('event:ABC-1'); // a calendar's own name for it
  });

  it('is found from a nudge however the mail wrote its sender', () => {
    const sayAbout = (person: NewNudge['person']) => {
      const kept = read(add({ key: `${person}`, person }))?.person;
      return toneFor(store.liveTones(), 'reply', kept);
    };
    tone({ person: 'mail:Ana@Example.com', say: 'never' });
    tone({ person: 'domain:Law.example', say: 'digest' });
    tone({ person: 'event:ABC-1', say: 'sooner' });
    expect(sayAbout('mail:ANA@example.com')).toBe('never');
    expect(sayAbout('domain:LAW.example')).toBe('digest');
    expect([sayAbout('event:ABC-1'), sayAbout('event:abc-1')]).toEqual(['sooner', undefined]);
  });

  it('names whose mail is never read, as the source asks for it', () => {
    tone({ kind: '', person: 'mail:Dr@Example.com', say: 'unread' });
    tone({ kind: '', person: '@Law.example', say: 'unread' });
    tone({ kind: '', person: 'domain:bank.example', say: 'unread' });
    tone({ kind: '', person: 'message:+4670000000', say: 'unread' });
    tone({ kind: '', person: 'event:abc@google.com', say: 'unread' });
    tone({ kind: '', say: 'never' });
    const back = tone({ kind: '', person: 'mail:x@example.com', say: 'unread' });
    store.endTone(back, NOW);
    expect(store.neverRead()).toEqual(['dr@example.com', '@law.example', '@bank.example']);
  });
});

describe('a summary', () => {
  it('is made once for its time, and is read once', () => {
    const body = { heading: 'Monday 28 December', did: [1] };
    const id = store.addDigest({ slot: '2026-12-28 08:00', since: NOW - DAY, body }, NOW);
    expect(store.addDigest({ slot: '2026-12-28 08:00', since: 0, body: {} }, NOW + 1)).toBeUndefined();
    const later = store.addDigest({ slot: '2026-12-28 18:00', since: NOW, body: {} }, NOW + 9);
    expect(store.digestBefore()?.id).toBe(later);
    expect(store.digestBefore(later)).toEqual({ id, slot: '2026-12-28 08:00', since: NOW - DAY, body, shown: NOW });
    expect(store.digestBefore(id)).toBeUndefined();
    expect([store.markDigestRead(id ?? 0, NOW + 3), store.markDigestRead(id ?? 0, NOW + 4)]).toEqual([true, false]);
    expect(store.digestBefore(later)?.read).toBe(NOW + 3);
  });
});

describe('whom the owner writes to', () => {
  it('is counted by address, with the last time and the last name', () => {
    store.noteWritten([{ address: 'Ana@Example.com', name: 'Ana' }, { address: 'bob@example.com' }], NOW);
    store.noteWritten([{ address: ANA, name: 'Ana Berg' }], NOW + DAY);
    store.noteWritten([{ address: ANA, name: 'A.' }, { address: ANA }], NOW - DAY); // older, and twice in one mail
    expect(store.correspondent('ANA@example.com')).toEqual({
      address: ANA,
      name: 'Ana Berg',
      written: 3,
      last: NOW + DAY,
    });
    store.noteWritten([{ address: ANA }], NOW + 2 * DAY);
    expect(store.correspondent(ANA)).toMatchObject({ name: 'Ana Berg', written: 4 });
    store.noteWritten([{ address: 'bob@example.com', name: 'Bob' }], NOW - DAY);
    expect(store.correspondent('bob@example.com')).toMatchObject({ name: 'Bob', last: NOW });
    expect(store.correspondent('eve@example.com')).toBeUndefined();
  });

  it('says whom the owner wrote to most since a time, the one of last week before the one of last month', () => {
    const wrote = (address: string, times: number, at: number) => {
      for (let i = 0; i < times; i++) store.noteWritten([{ address }], at);
    };
    wrote('old@example.com', 9, NOW - 100);
    wrote('bob@example.com', 1, NOW - 10);
    wrote(ANA, 3, NOW - 20);
    wrote('eve@example.com', 1, NOW - 5);
    expect(store.mostWritten(NOW - 50, 10)).toEqual([ANA, 'eve@example.com', 'bob@example.com']);
    expect(store.mostWritten(NOW - 50, 1)).toEqual([ANA]);
    expect(store.mostWritten(NOW, 10)).toEqual([]);
  });
});

/** What stands in a column that was damaged, and what an older or newer quail may have written there. */
const DAMAGED = ['', '{', 'null', '7', '"x"', '[7]', '{"x":1}', '[{"x":1}]'];

describe('a row that can’t be read', () => {
  const set = (table: string, column: string, value: string) =>
    changes(`UPDATE ${table} SET ${column} = :value`, { value });

  it.each(DAMAGED)('is not said, and ends, when what it says or is about is damaged: %j', (value) => {
    const [a, b] = [add({ key: 'a' }), add({ key: 'b' })];
    changes('UPDATE nudges SET said = :value WHERE id = :id', { id: a, value });
    changes('UPDATE nudges SET about = :value WHERE id = :id', { id: b, value });
    const good = add({ key: 'c' });
    expect(store.openNudges('new', NOW).map((n) => n.id)).toEqual([good]);
    expect(store.dropStale(NOW, new Map())).toBe(2);
    expect(all("SELECT id FROM nudges WHERE state = 'ended' ORDER BY id").map((r) => r.id)).toEqual([a, b]);
  });

  it('is not said when nobody knows what kind it is or who it is from', () => {
    for (const [column, value] of [
      ['kind', 'fun'],
      ['person', 'Ana'],
    ] as const) {
      const id = add({ key: column });
      changes(`UPDATE nudges SET ${column} = :value WHERE id = :id`, { id, value });
    }
    expect(titles('new')).toEqual([]);
    exec("UPDATE nudges SET state = 'ready', channel = 'now'");
    expect(all('SELECT id FROM nudges').map((r) => show(Number(r.id)))).toEqual([false, false]);
    expect(all('SELECT * FROM notices')).toEqual([]);
  });

  it.each(DAMAGED.filter((value) => value !== '[7]'))(
    'has no mails behind it, so it is a line at most: %j',
    (value) => {
      mail('a');
      add({ woke: [1] });
      set('nudges', 'woke', value);
      const [open] = store.openNudges('new', NOW);
      expect(open?.woke).toEqual([]);
      expect(open && weigh(open, { tones: [] }).most).toBe('digest');
      expect(() => store.inPlay(NOW)).not.toThrow();
    },
  );

  it.each(DAMAGED)('has a label nobody may act on, and no reason to give: %j', (value) => {
    const id = add();
    choose(id);
    set('nudges', 'label', value);
    set('nudges', 'weighed', value);
    const row = read(id);
    expect(row?.label.writers).toEqual(UNLABELLED.writers);
    expect(row).toMatchObject({ state: 'ready', channel: 'break' });
    expect(row?.weighed).toBeUndefined();
    expect(row && whyWords(row, {}).join(' ')).toContain('Judged by ornith.');
  });

  it('holds up neither the mails in play nor a wish, but quail doesn’t say that nothing came', () => {
    exec(`INSERT INTO sources (name, looked, changed) VALUES ('mail', ${NOW}, 0)`);
    store.addWant({ words: 'x', channel: 'break', again: false, missingBy: 1, label: OWNER_SAID, until: NOW }, NOW);
    add({ woke: [mail('a')] });
    const sort = job('sort', 'waiting');
    const missing = () => all(store.MISSING, { now: NOW });
    expect(missing()).toHaveLength(1);
    set('jobs', 'woke', '[1');
    expect(store.inPlay(NOW).map((m) => m.external)).toEqual(['a']);
    expect(missing()).toEqual([]); // the mail may be in it
    endJob(sort);
    expect(missing()).toHaveLength(1);
  });

  it.each(DAMAGED)('is a notice nobody can put into words, or a summary without them: %j', (value) => {
    store.addNotice('waiting', { what: 'waiting', count: 1 }, NOW);
    set('notices', 'notice', value);
    expect(store.openNotices()).toEqual([]);
    store.addDigest({ slot: 's', since: 5, body: { heading: 'x' } }, NOW);
    set('digests', 'body', value);
    expect(store.digestBefore()).toMatchObject({ slot: 's', since: 5, shown: NOW }); // so the next one knows where to begin
  });
});

describe('the tables', () => {
  /** Every statement the module has to offer, by name. */
  const STATEMENTS = Object.entries(store).filter(
    (entry): entry is [string, string] => typeof entry[1] === 'string' && /^(INSERT|UPDATE|SELECT) /.test(entry[1]),
  );
  const planOf = (sql: string) => all(`EXPLAIN QUERY PLAN ${sql}`).map((step) => String(step.detail));

  it('are made once, and opening the database again changes nothing', () => {
    const id = shown();
    const made = all('SELECT name, sql FROM sqlite_schema ORDER BY name');
    expect(made.map((m) => m.name)).toEqual(
      expect.arrayContaining(['nudges', 'notices', 'wants', 'tones', 'digests', 'correspondents']),
    );
    closeDb();
    expect(all('SELECT name, sql FROM sqlite_schema ORDER BY name')).toEqual(made);
    expect(read(id)?.state).toBe('shown');
  });

  it.each(STATEMENTS)('%s reads no table from end to end', (_name, sql) => {
    // The open wishes are read whole, by an index that holds no other.
    const scanned = planOf(sql).filter(
      (step) => step.startsWith('SCAN') && !/VIRTUAL TABLE|INDEX wants_open/.test(step),
    );
    expect(scanned).toEqual([]);
  });

  it('go by what there is least of: an id, a topic, what is open', () => {
    const KEY = 'INTEGER PRIMARY KEY';
    const by: Record<string, string> = {
      ADD: '',
      OPEN: 'n USING INDEX nudges_state (state=?)',
      CHOOSE: KEY,
      DEMOTE: KEY,
      SHOW: KEY,
      WITHDRAW: 'INDEX nudges_topic (topic=?)',
      DROP: KEY,
      LATER: KEY,
      REACT: KEY,
      SETTLED: 'nudges USING INDEX nudges_state (state=?)',
      EXPIRE: 'INDEX nudges_state (state=?)',
      OLD_CARDS: 'e USING INDEX effects_state (state=?)',
      ANSWERING: 'INDEX effects_record (kind=? AND scope=?)',
      IN_PLAY: `i USING ${KEY}`,
      FOUND: 'INDEX nudges_want (want=?)',
      MET: KEY,
      MISSING: 'j USING INDEX jobs_state (state=?)',
      ASK: '',
      WENT: KEY,
      REFUSED: KEY,
      TOLD: 'INDEX notices_went (went>?)',
    };
    expect(STATEMENTS.map(([name]) => name).sort()).toEqual(Object.keys(by).sort());
    for (const [name, sql] of STATEMENTS) expect(planOf(sql).join('\n'), name).toContain(by[name]);
  });
});
