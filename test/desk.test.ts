import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { copyFileSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { SQLInputValue } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  type AllowFrom,
  type Answer,
  createDesk,
  type Desk,
  isStrong,
  mayGrant,
  type Surface,
  settleAfterStart,
  type Told,
} from '../src/autonomy/desk';
import type { Json } from '../src/autonomy/digest';
import type { EffectRow, FileShown } from '../src/autonomy/effect';
import { fieldsOf } from '../src/autonomy/effectview';
import { checkEpoch, checkEpochOnce } from '../src/autonomy/epoch';
import type { Need } from '../src/autonomy/grant';
import type { Kind } from '../src/autonomy/kinds';
import { join as joined, type Label, OWNER_SAID, UNLABELLED } from '../src/autonomy/label';
import type { GrantDraft } from '../src/autonomy/offer';
import { readState } from '../src/autonomy/state';
import { daySaid } from '../src/autonomy/words';
import { type Config, DEFAULTS, readConfig } from '../src/config';
import * as checkoutMod from '../src/git/checkout';
import type { EffectView, OutcomeView } from '../src/interaction/assistant';
import { HeldRows } from '../src/keeper/held';
import { keeperLockPath } from '../src/keeper/lockpath';
import { Troubles } from '../src/keeper/troubles';
import type { NewItem } from '../src/keeper/types';
import { configPath, epochPath } from '../src/paths';
import * as privatefs from '../src/privatefs';
import * as store from '../src/store/assistant';
import { addTodo, closeDb, getDb, inTransaction, listTodos, todoById } from '../src/store/db';
import { noteWritten } from '../src/store/nudges';
import { takeLock } from '../src/store/oslock';
import { effectTool } from '../src/tools/assistant/effecttools';
import type { ToolDef } from '../src/tools/registry';
import { ASKED_ABOUT, COPIED_TO_BOB, calm, ELSEWHERE_THEN, mood } from './fakes/effect-tools';
import { type FakePerformer, noStandIns, standIn } from './fakes/performers';
import { realTempDir, stubHome } from './helpers';

// Of quail's own performers only those that need no app: what the others do, or whether they are there yet, is not for here.
vi.mock('../src/autonomy/perform', async (real) => {
  const own = await real<typeof import('../src/autonomy/perform')>();
  const performerOf = (kind: Kind) => own.performerOf(/^(todo|memory)\./.test(kind) ? kind : ('' as Kind));
  return (await import('./fakes/performers')).withStandIns({ ...own, performerOf });
});
vi.mock('../src/tools/assistant/effecttools', async (real) =>
  (await import('./fakes/effect-tools')).withFakeTools(await real()),
);
vi.mock('node:child_process', async (real) => {
  const own = await real<typeof import('node:child_process')>();
  return { ...own, spawn: vi.fn(), execFileSync: vi.fn(own.execFileSync) };
});

/*
 * The one door for what the owner does. Most of it is about what must not come of a press: nothing is done that they
 * didn't read, and no standing yes is given but at the Mac, for what was shown, from quail's own rows.
 */

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
/** Two in the afternoon by this Mac's clock, whatever its time zone is. */
const NOW = new Date(2026, 11, 28, 14, 22).getTime();
const ANA = 'ana@example.com';
const BOB = 'bob@example.com';
const FROM_ANA: Label = { writers: [`mail:${ANA}`], holds: { mail: [ANA] } };
const FROM_A_PAGE: Label = { writers: ['site:evil.example'], holds: {} };
const HOSTED = 'openrouter/anthropic/claude-sonnet-5';
const SURFACES: Surface[] = ['desktop', 'terminal', 'passkey', 'web', 'phone'];
const AT_THE_MAC = SURFACES.filter(mayGrant);
const ELSEWHERE = SURFACES.filter((on) => !mayGrant(on));

type Row = Record<string, SQLInputValue>;

const exec = (sql: string) => getDb().exec(sql);
const get = (sql: string, o: Row = {}) => getDb().prepare(sql).get(o);
const all = (sql: string, o: Row = {}) => getDb().prepare(sql).all(o);
const countIn = (table: string, where = '1') => Number(get(`SELECT count(*) AS n FROM ${table} WHERE ${where}`)?.n);

/** Writes a row as it is given, past every function that would check it. Gives its id. */
function insert(table: string, row: Row): number {
  const names = Object.keys(row);
  const sql = `INSERT INTO ${table} (${names}) VALUES (${names.map((name) => `:${name}`)})`;
  return Number(getDb().prepare(sql).run(row).lastInsertRowid);
}

const settings = (toml = '') => {
  mkdirSync(dirname(configPath()), { recursive: true });
  writeFileSync(configPath(), `[assistant]\non = true\n${toml}`);
};

const config: Config = { ...structuredClone(DEFAULTS), models: { ...DEFAULTS.models, chat: 'local/ornith' } };
let desk: Desk;
let changed = vi.fn();
let home: string;

beforeEach(() => {
  home = realTempDir('desk-home');
  mkdirSync(join(home, 'Quail'));
  stubHome(home);
  vi.stubEnv('QUAIL_DB', join(realTempDir('desk'), 'quail.db'));
  vi.stubEnv('QUAIL_DATA_DIR', realTempDir('desk-data'));
  vi.stubEnv('QUAIL_STATE_DIR', join(realTempDir('desk-state'), 'quail'));
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'], now: NOW });
  vi.mocked(spawn).mockImplementation((() =>
    Object.assign(new EventEmitter(), { kill: vi.fn(), unref: () => {} })) as never);
  settings();
  store.startRunning(NOW);
  checkEpochOnce(); // which writes the mark of a new database, once
  changed = vi.fn();
  desk = createDesk(config, changed);
});
afterEach(() => {
  closeDb();
  noStandIns();
  calm();
  vi.restoreAllMocks();
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

// Rows to answer

interface Call {
  tool: string;
  args: { [name: string]: Json };
}
const mail = (text = 'Yes, Thursday.', to = ANA): Call => ({ tool: 'mail', args: { to, text } });
const todo = (text = 'Call the dentist'): Call => ({ tool: 'todos', args: { action: 'add', text } });
const reminder = (list = 'Quail', title = 'Milk'): Call => ({ tool: 'reminders', args: { list, title } });

let count = 0;
const NO_RUN = { run: { id: 'r', purpose: 'initiative', ref: '', cause: 'c', pieces: [], ownWords: '' } };

/** What the tool says this call would do, as a background run asks it. */
function draftFor({ tool, args }: Call) {
  const asked = effectTool(tool)?.effect?.(args as never, { background: NO_RUN, hasRead: OWNER_SAID, config } as never);
  if (!asked || 'problem' in asked) throw new Error(`no draft: ${JSON.stringify(asked)}`);
  return asked;
}

/** A row as quail writes one: a card, unless `o` says otherwise. */
function propose(call: Call, o: Partial<store.NewEffect> = {}, now = Date.now()): EffectRow {
  count++;
  const draft = draftFor(call);
  const from = { model: 'local/ornith', origin: 'initiative', control: OWNER_SAID, content: OWNER_SAID } as const;
  const args = (draft.args ?? call.args) as store.NewEffect['args'];
  const own = { ...from, tool: call.tool, args, key: `key ${count}`, cause: `job:${count}` };
  return store.proposeRow(draft, { ...own, state: 'waiting', ...o } as store.NewEffect, now);
}
const BY_OWNER = { state: 'held', due: NOW, by: 'owner', on: 'desktop' } as const;
const held = (call: Call, grant: number, due = NOW + 10 * MINUTE) =>
  propose(call, { state: 'held', due, by: 'grant', grant });

const row = (id: number) => store.readEffect(id) as EffectRow;
const stateOf = (id: number) => get('SELECT state FROM effects WHERE id = :id', { id })?.state;
const last = () => row(Number(get('SELECT max(id) AS id FROM effects')?.id));
const inbox = () => all("SELECT kind, external FROM inbox WHERE source = 'quail' ORDER BY id").map((r) => r.kind);
const live = () => store.readGrants(Date.now());
const seenIn = (id: number, ...lists: ('waiting' | 'held' | 'unknown')[]) => {
  const view = desk.view();
  return (lists.length ? lists : (['waiting', 'held', 'unknown'] as const))
    .flatMap((name) => view[name])
    .find((e) => e.id === id);
};
const receipt = (id: number) => desk.receipts({ ids: [id] })[0] as EffectView;

/** What a page that draws the card now sends back with a yes. */
const drawn = (id: number, { fromNowOn }: Partial<Answer>): Partial<Answer> => ({
  why: row(id)?.why ?? undefined,
  ...(fromNowOn && { said: receipt(id)?.offer }),
});
const yes = (e: EffectRow, o: Partial<Answer> = {}, on: Surface = 'desktop') =>
  desk.answer(e.id, e.digest, { answer: 'yes', ...drawn(e.id, o), ...o }, on);
const no = (e: EffectRow, on: Surface = 'desktop') => desk.answer(e.id, e.digest, { answer: 'no' }, on);

const TO_ANA: GrantDraft = {
  ...{ kind: 'mail.send', scope: `to:${ANA}`, from: [`mail:${ANA}`], mayTell: [], mission: null, perDay: 10 },
  expires: NOW + 90 * DAY,
};
const TODOS: GrantDraft = { ...TO_ANA, kind: 'todo.add', scope: 'todos', from: 'anyone' };
const mayDo = (o: Partial<GrantDraft> = {}, now = NOW) =>
  store.addGrant({ ...TO_ANA, ...o }, { said: 'Go on.', on: 'desktop', now });

/** Allows it as the owner does who read the sentence: the first press shows it, and the second sends it back. */
function allow(from: AllowFrom, on: Surface = 'desktop'): Told {
  const told = desk.allow(from, on);
  return told.ok || told.said === undefined ? told : desk.allow(from, on, told.said);
}

/** Answers setup in the same way: the first press shows what there is to read, and the second sends it back. */
function setUp(...[outcome, say, on, travel]: Parameters<Desk['setUp']>): Told {
  const told = desk.setUp(outcome, say, on, travel);
  return told.ok || told.said === undefined ? told : desk.setUp(outcome, say, on, travel, told.said);
}

/** What the keeper does with the rows that are due now, when the owner is here. */
const keeperLooks = () =>
  new HeldRows(
    config,
    { now: Date.now, presence: () => undefined, notify: () => {} },
    {
      ...{ troubles: new Troubles(() => {}), mayGoOn: () => true, couldStop: () => true, isCatchingUp: () => false },
      acting: async (act) => void (await act(new AbortController().signal)),
    },
  ).doWhatIsDue();

/** Lets `ms` go by. */
const later = (ms: number) => vi.setSystemTime(Date.now() + ms);

describe('where the owner is', () => {
  it('says what they may do there', () => {
    expect(SURFACES.filter(mayGrant)).toEqual(['desktop', 'terminal']);
    expect(SURFACES.filter(isStrong)).toEqual(['desktop', 'terminal', 'passkey']);
  });
});

describe('a yes', () => {
  it('does what the card shows, at once, and says what came of it', async () => {
    const card = propose(todo());
    expect(await yes(card, {}, 'phone')).toEqual({ ok: true, text: 'Added to your to-dos: Call the dentist.' });
    expect(listTodos().map((t) => t.text)).toEqual(['Call the dentist']);
    expect(row(card.id)).toMatchObject({ state: 'done', decidedBy: 'owner', decidedOn: 'phone', grant: null });
    expect(changed).toHaveBeenCalled();
  });

  it('counts once, and for the card they read', async () => {
    const card = propose(todo());
    const answered = { ok: false, text: 'That was already answered, or it is too late for it.' };
    expect(await desk.answer(card.id, 'another card', { answer: 'yes' }, 'desktop')).toEqual(answered);
    expect(stateOf(card.id)).toBe('waiting');
    expect(changed).not.toHaveBeenCalled();
    await Promise.all([yes(card), yes(card)]);
    expect(await yes(card)).toEqual(answered);
    expect(listTodos()).toHaveLength(1);
    expect(await desk.answer(99, 'x', { answer: 'yes' }, 'desktop')).toMatchObject({ ok: false });
  });

  it('is nothing but the word itself', async () => {
    const card = propose(todo());
    for (const answer of ['Yes', 'maybe', undefined, true])
      expect(await yes(card, { answer } as never)).toEqual({ ok: false, text: 'Answer it with yes or no.' });
    expect(stateOf(card.id)).toBe('waiting');
    expect(listTodos()).toEqual([]);
  });

  it('is no use when its time is over, which it says, also while the card is still there', async () => {
    const card = propose(todo());
    later(8 * DAY);
    const late = { ok: false, text: 'Its time had passed, so nothing was done.' };
    expect(await yes(card)).toEqual(late);
    expect(row(card.id)).toMatchObject({ state: 'expired', why: late.text });
    expect(inbox()).toEqual(['effect.expired']);
    expect(listTodos()).toEqual([]);
  });

  it('comes too late when the time is over by the time it is written', async () => {
    mood.until = NOW + MINUTE;
    standIn('mail.send');
    const card = propose(mail());
    const tool = effectTool('mail') as ToolDef;
    vi.spyOn(tool as Required<ToolDef>, 'refusal').mockImplementation(async () => {
      later(2 * MINUTE);
      return undefined;
    });
    expect(await yes(card)).toEqual({ ok: false, text: 'Its time had passed, so nothing was done.' });
    expect(row(card.id).decidedBy).toBeNull();
  });

  it('does nothing when the call would do something else by now', async () => {
    const act = standIn('mail.send');
    const card = propose(mail());
    mood.title = 'Send a mail to everybody';
    expect(await yes(card)).toEqual({
      ok: false,
      text: 'This is no longer what you were shown, so nothing was done.',
    });
    expect(stateOf(card.id)).toBe('expired');
    expect(act.asked).toEqual([]);
  });

  it('does nothing when the tool can’t do it any more, in its own words', async () => {
    const id = addTodo('Water the plants');
    const card = propose({ tool: 'todos', args: { action: 'done', id } });
    getDb().prepare('UPDATE todos SET done = 1 WHERE id = ?').run(id);
    const told = await yes(card);
    expect(told).toMatchObject({ ok: false, text: row(card.id).why });
    expect(stateOf(card.id)).toBe('expired');
  });

  it('goes by the rules of today', async () => {
    const card = propose(todo());
    settings('[permissions]\ndeny = ["todos"]\n');
    expect(await yes(card)).toEqual({ ok: false, text: "Your permissions don't allow this any more." });
    expect(stateOf(card.id)).toBe('expired');
    expect(listTodos()).toEqual([]);
  });

  it('has to be given again when it asks for another reason, which the owner has not read', async () => {
    const act = standIn('mail.send');
    const card = propose(mail(), { why: 'You have not said quail may do this by itself.' });
    mood.alwaysAsk = 'it names a place outside';
    const again = { ok: false, text: 'The reason it asks has changed. Read it again.' };
    expect(await yes(card)).toEqual(again);
    expect(row(card.id)).toMatchObject({ state: 'waiting', why: 'it names a place outside' });
    expect(act.asked).toEqual([]);
    expect(await yes(card)).toMatchObject({ ok: true });
  });

  it('counts for the reason the page showed, whatever another one has been told since', async () => {
    const act = standIn('mail.send');
    const card = propose(mail(), { why: 'You have not said quail may do this by itself.' });
    const old = { answer: 'yes', why: String(card.why) } as const;
    mood.alwaysAsk = 'it names a place outside';
    const again = { ok: false, text: 'The reason it asks has changed. Read it again.' };
    const answer = (o: Answer) => desk.answer(card.id, card.digest, o, 'web');
    expect(await Promise.all([answer(old), answer(old)])).toEqual([again, again]);
    desk.view();
    expect(await answer(old)).toEqual(again);
    expect(await answer({ answer: 'yes' })).toEqual(again);
    expect(act.asked).toEqual([]);
    expect(await answer({ answer: 'yes', why: 'it names a place outside' })).toMatchObject({ ok: true });
  });

  it('keeps the reason as one line, whoever wrote it', async () => {
    standIn('mail.send');
    const card = propose(mail());
    mood.alwaysAsk = 'it goes to\n\u001b[2Janother place';
    expect(await yes(card)).toMatchObject({ ok: false });
    expect(row(card.id).why).toMatch(/^it goes to .*another place$/);
    expect(await yes(card)).toMatchObject({ ok: true });
  });

  const NEWS = 'Ana has written again since this was drafted.';

  it('has to be given again after news, which is then on the card, and counts once that was read', async () => {
    const act = standIn('mail.send');
    act.stale = () => NEWS;
    const card = propose(mail());
    expect(await yes(card)).toEqual({ ok: false, text: `${NEWS} Read it again.` });
    expect(row(card.id)).toMatchObject({ state: 'waiting', why: NEWS });
    expect(await yes(card)).toEqual({ ok: true, text: `Done: Send a mail to ${ANA}.` });
    expect(act.did).toHaveLength(1);
    expect(row(card.id)).toMatchObject({ state: 'done', why: null });
  });

  it('counts after news also when a rule asks as well: both are on the card at once', async () => {
    const act = standIn('mail.send');
    act.stale = () => NEWS;
    mood.alwaysAsk = 'it names a place outside';
    const card = propose(mail());
    expect(await yes(card)).toMatchObject({ ok: false });
    expect(row(card.id).why).toBe(`it names a place outside. ${NEWS}`);
    expect(await yes(card)).toMatchObject({ ok: true });
    expect(act.did).toHaveLength(1);
  });

  it('for a later time goes out in spite of news that was read, and not of what came after it', async () => {
    const act = standIn('mail.send');
    let news = `${NEWS} That was at 14:20.`;
    act.stale = () => news;
    const at = { tool: 'mail', args: { to: ANA, text: 'Hello.', at: '2026-12-29 08:00' } };
    const [one, other] = [propose(at), propose({ ...at, args: { ...at.args, text: 'Bye.' } })];
    for (const card of [one, other]) {
      await yes(card);
      expect(await yes(card)).toEqual({ ok: true, text: 'It goes out at 08:00 on 29 December.' });
      expect(seenIn(card.id, 'held')?.why).toBeUndefined();
    }
    expect(await desk.sendNow(one.id, 'desktop')).toMatchObject({ ok: true });
    news = `${NEWS} That was at 15:05.`;
    expect(await desk.sendNow(other.id, 'desktop')).toEqual({ ok: false, text: `${news} Read it again.` });
    expect(stateOf(other.id)).toBe('waiting');
    expect(act.did.map(({ id }) => id)).toEqual([one.id]);
    await yes(other);
    await desk.takeBack(other.id, 'desktop');
    expect(receipt(other.id)).toMatchObject({ state: 'stopped', why: undefined });
  });

  it('has nothing more to say of news that was read while it is done', async () => {
    const act = standIn('mail.send');
    act.stale = () => NEWS;
    let during: EffectView | undefined;
    act.onAct = ({ id }) => {
      during = receipt(id);
    };
    const card = propose(mail());
    await yes(card);
    expect(receipt(card.id).why).toBe(NEWS);
    await yes(card);
    expect(during).toMatchObject({ state: 'sending', why: undefined });
  });

  it('is no yes to what the tool refuses', async () => {
    const act = standIn('mail.send');
    const card = propose(mail());
    mood.refusal = { output: 'That address does not exist.', isError: true };
    expect(await yes(card)).toEqual({ ok: false, text: 'That address does not exist.' });
    expect(row(card.id)).toMatchObject({ state: 'expired', why: 'That address does not exist.' });
    expect(act.asked).toEqual([]);
  });

  it('writes nothing when the settings can’t be read, since they may deny it', async () => {
    const card = propose(todo());
    writeFileSync(configPath(), '[assistant\n');
    expect(await yes(card)).toMatchObject({ ok: false, text: expect.stringMatching(/^Nothing was done: Could not/) });
    expect(row(card.id)).toMatchObject({ state: 'waiting', decided: null });
  });

  it('leaves the card of a newer quail alone', async () => {
    const card = propose(todo());
    exec('DROP TRIGGER IF EXISTS effects_frozen');
    const other = insert('effects', {
      ...(get('SELECT * FROM effects WHERE id = :id', { id: card.id }) as Row),
      ...{ id: 77, key: 'new', digest: 'new', tool: 'fax' },
    });
    expect(await desk.answer(other, 'new', { answer: 'yes' }, 'desktop')).toMatchObject({ ok: false });
    expect(stateOf(other)).toBe('waiting');
  });

  it('is asked as the call was the first time: with the label of the run, and in a chat without one', async () => {
    standIn('mail.send');
    await yes(propose(mail(), { control: FROM_ANA, content: FROM_ANA }));
    await yes(propose(mail('No.'), { origin: 'chat', control: FROM_ANA, content: FROM_ANA }));
    const [run, chat] = mood.asked.filter((ctx) => ctx.model);
    expect(run).toMatchObject({
      hasRead: FROM_ANA,
      model: 'local/ornith',
      background: { run: { purpose: 'initiative' } },
    });
    expect(run.carries()).toMatchObject({ holds: ['mail'], background: true });
    expect(chat.background).toBeUndefined();
    expect(chat.carries()).toMatchObject({ holds: ['mail'], background: false });
  });

  it('counts while quail is paused: they have just asked for it', async () => {
    desk.pause({});
    expect(await yes(propose(todo()))).toMatchObject({ ok: true });
    expect(listTodos()).toHaveLength(1);
  });

  it('waits for the time the owner set', async () => {
    const act = standIn('mail.send');
    const card = propose({ tool: 'mail', args: { to: ANA, text: 'Hello.', at: '2026-12-29 08:00' } });
    expect(await yes(card)).toEqual({ ok: true, text: 'It goes out at 08:00 on 29 December.' });
    expect(stateOf(card.id)).toBe('held');
    expect(act.asked).toEqual([]);
  });

  it('says when it went wrong, and when nobody can tell', async () => {
    const act = standIn('mail.send');
    act.acting = 'refuses';
    expect(await yes(propose(mail()))).toEqual({ ok: false, text: 'There is no such place.' });
    act.acting = 'breaks before';
    act.seeing = 'unsure';
    expect(await yes(propose(mail()))).toMatchObject({ ok: false, text: expect.stringContaining("can't tell") });
    expect(last().state).toBe('unknown');
  });

  it('can take as long as its performer says, for whoever waits for it', () => {
    const act = standIn('mail.send');
    const { id } = propose(mail());
    expect(desk.takes(id)).toBe(MINUTE); // for one that says nothing about it
    act.takes = () => ({ ms: 30 * MINUTE });
    expect(desk.takes(id)).toBe(30 * MINUTE);
    expect(desk.takes(id + 1)).toBe(0); // there is none
  });

  it('is taken back when it could not be begun, so that nothing happens after they are gone', async () => {
    standIn('mail.send');
    const card = propose(mail());
    exec(
      "CREATE TRIGGER stuck BEFORE UPDATE OF state ON effects WHEN new.state = 'sending' BEGIN SELECT RAISE(ABORT, 'disk full'); END",
    );
    expect(await yes(card)).toEqual({ ok: false, text: "Quail couldn't begin this: disk full." });
    expect(row(card.id)).toMatchObject({ state: 'expired', why: "Quail couldn't begin this: disk full." });
  });
});

describe('a yes after the time on the card', () => {
  const late = { tool: 'mail', args: { to: ANA, text: 'Hello.', at: '2026-12-29 08:00' } };
  const IS_OVER = 'Its time has passed. Say yes and it goes now.';

  it('counts once they have read that it goes now, with all the other reasons', async () => {
    const act = standIn('mail.send');
    act.stale = () => 'Ana has written again.';
    mood.alwaysAsk = 'it names a place outside';
    const card = propose(late);
    vi.setSystemTime(new Date(2026, 11, 29, 8, 1));
    expect(await yes(card)).toMatchObject({ ok: false });
    expect(row(card.id).why).toBe(`it names a place outside. Ana has written again. ${IS_OVER}`);
    expect(await yes(card)).toMatchObject({ ok: true });
    expect(act.did).toHaveLength(1);
  });

  it('doesn’t count for news that came after they read it', async () => {
    const act = standIn('mail.send');
    const card = propose(late);
    vi.setSystemTime(new Date(2026, 11, 29, 8, 1));
    await yes(card);
    act.stale = () => 'Ana has written again.';
    expect(await yes(card)).toMatchObject({ ok: false });
    expect(row(card.id)).toMatchObject({ state: 'waiting', why: `Ana has written again. ${IS_OVER}` });
    expect(act.asked).toEqual([]);
  });
});

describe('a no', () => {
  it('counts from anywhere, once, and whoever waits hears of it', async () => {
    for (const on of SURFACES) {
      const card = propose(todo(`For ${on}`));
      expect(await no(card, on)).toEqual({ ok: true, text: "Quail won't do that." });
      expect(row(card.id)).toMatchObject({ state: 'declined', decidedBy: 'owner', decidedOn: on });
      expect(await no(card, on)).toMatchObject({ ok: false });
      expect(await yes(card)).toMatchObject({ ok: false });
    }
    expect(inbox()).toEqual(SURFACES.map(() => 'effect.declined'));
    expect(listTodos()).toEqual([]);
  });
});

describe('Change it', () => {
  const FROM_JOB = { control: FROM_ANA, content: FROM_ANA, job: 7, run: 'run-7', session: 'talk-7' };

  it('does the owner’s version, which keeps whose words led to it', async () => {
    const act = standIn('mail.send');
    const card = propose(mail(), { ...FROM_JOB, mission: 'm1', origin: 'mission' });
    expect(await yes(card, { edit: { text: 'No, Friday.' } })).toMatchObject({ ok: true });
    expect(row(card.id)).toMatchObject({ state: 'edited', decidedBy: 'owner', decidedOn: 'desktop' });
    const own = last();
    expect(own).toMatchObject({
      ...{ ...FROM_JOB, mission: 'm1', origin: 'mission', cause: card.cause, model: card.model },
      ...{ state: 'done', after: card.id, args: { to: ANA, text: 'No, Friday.' }, decidedBy: 'owner' },
    });
    expect(own.key).not.toBe(card.key);
    expect(act.did.map((e) => e.args.text)).toEqual(['No, Friday.']);
    expect(inbox()).toEqual(['effect.edited', 'effect.done']);
  });

  it.each<[string, { [name: string]: Json }, string | RegExp]>([
    ['a value that is no good', { at: '2026-02-40' }, '"2026-02-40" doesn\'t exist on the calendar.'],
    ['an empty text', { text: '  ' }, 'Write a text first.'],
    ['another person', { to: BOB }, "to can't be changed here. Press No, and ask for it."],
    ['a value of another type', { text: { much: 1 } }, /text/],
  ])('writes nothing for %s', async (_, edit, text) => {
    standIn('mail.send');
    const card = propose({ tool: 'mail', args: { ...mail().args, at: '2026-12-30' } });
    const told = await yes(card, { edit });
    expect(told).toEqual({ ok: false, text: typeof text === 'string' ? text : expect.stringMatching(text) });
    expect(row(card.id)).toMatchObject({ state: 'waiting', decided: null });
    expect(countIn('effects')).toBe(1);
    expect(changed).not.toHaveBeenCalled();
  });

  it('writes nothing when the tool refuses the changed call', async () => {
    const act = standIn('mail.send');
    const card = propose(mail());
    mood.refusal = { output: 'Not with that text.', isError: true };
    expect(await yes(card, { edit: { text: 'Hm.' } })).toEqual({ ok: false, text: 'Not with that text.' });
    expect(countIn('effects')).toBe(1);
    expect(stateOf(card.id)).toBe('waiting');
    expect(act.asked).toEqual([]);
  });

  it.each<[string, Call]>([
    ['goes to somebody else as well', mail(COPIED_TO_BOB)],
    ['lands somewhere else', mail(ELSEWHERE_THEN)],
  ])('writes nothing when the changed call %s', async (_, { args }) => {
    standIn('mail.send');
    const card = propose(mail());
    expect(await yes(card, { edit: { text: args.text } })).toEqual({
      ok: false,
      text: 'That would go somewhere else. Press No, and ask for it.',
    });
    expect(countIn('effects')).toBe(1);
    expect(stateOf(card.id)).toBe('waiting');
  });

  // The owner read the card and not only the field they changed, so all that a plain yes needs is needed here too.
  it.each<[string, { [name: string]: Json }]>([
    ['with another text', { text: 'Hm.' }],
    ['with no change at all', {}],
  ])('is nothing when the card is no longer what they read, %s', async (_, edit) => {
    const act = standIn('mail.send');
    const card = propose(mail());
    mood.title = 'Send a mail to everybody';
    expect(await yes(card, { edit })).toEqual({
      ok: false,
      text: 'This is no longer what you were shown, so nothing was done.',
    });
    expect(stateOf(card.id)).toBe('expired');
    const denied = propose(mail('Denied.'));
    settings('[permissions]\ndeny = ["mail"]\n');
    expect(await yes(denied, { edit })).toEqual({ ok: false, text: "Your permissions don't allow this any more." });
    expect(stateOf(denied.id)).toBe('expired');
    expect(countIn('effects')).toBe(2);
    expect(act.asked).toEqual([]);
  });

  describe('of a mail with files', () => {
    const PLAN: FileShown = { name: 'plan.pdf', path: '/Users/ana/plan.pdf', size: 9, sha256: 'aa', start: 'Day one' };
    const LIST: FileShown = { name: 'list.txt', path: '/Users/ana/list.txt', size: 3, sha256: 'bb' };
    const FILES = [PLAN, LIST];

    it('sends the owner’s text when the files are the same', async () => {
      const act = standIn('mail.send');
      mood.files = () => structuredClone(FILES);
      const card = propose(mail());
      expect(await yes(card, { edit: { text: 'Hm.' } })).toMatchObject({ ok: true });
      expect(act.did.map((e) => [e.args.text, e.shown.files])).toEqual([['Hm.', FILES]]);
    });

    // The tool reads them for the card as it was, and again for the changed one: no card had what came in between.
    it.each<[string, typeof FILES | undefined]>([
      ['has other bytes', [{ ...PLAN, sha256: 'cc' }, LIST]],
      ['has another size', [{ ...PLAN, size: 10 }, LIST]],
      ['has another name', [{ ...PLAN, name: 'other.pdf' }, LIST]],
      ['is in another folder', [{ ...PLAN, path: '/Users/ana/old/plan.pdf' }, LIST]],
      ['begins otherwise', [{ ...PLAN, start: 'Day two' }, LIST]],
      ['comes in another order', [LIST, PLAN]],
      ['is one more', [...FILES, { ...LIST, name: 'more.txt' }]],
      ['is one less', [PLAN]],
      ['is not there at all', undefined],
    ])('ends the card when a file that is swapped between the two looks %s', async (_, swapped) => {
      const act = standIn('mail.send');
      for (const edit of [{ text: 'Hm.' }, { text: String(mail().args.text) }]) {
        mood.files = () => FILES;
        const card = propose(mail());
        let looks = 0;
        mood.files = () => (++looks === 1 ? FILES : swapped);
        expect(await yes(card, { edit })).toEqual({
          ok: false,
          text: 'This is no longer what you were shown, so nothing was done.',
        });
        expect(looks).toBe(2);
        expect(stateOf(card.id)).toBe('expired');
      }
      expect(countIn('effects')).toBe(2);
      expect(act.asked).toEqual([]);
    });

    it('ends one that had none and has some by the second look', async () => {
      standIn('mail.send');
      const card = propose(mail());
      let looks = 0;
      mood.files = () => (++looks === 1 ? undefined : FILES);
      expect(await yes(card, { edit: { text: 'Hm.' } })).toMatchObject({ ok: false });
      expect(stateOf(card.id)).toBe('expired');
    });

    it('never changes which files go', async () => {
      const args = { to: ANA, subject: 'Plan', text: 'Here.', at: '2026-12-30', files: [PLAN.path] };
      for (const kind of ['mail.send', 'mail.sendFiles', 'mail.draft'])
        expect(fieldsOf({ kind, args }).map(({ name }) => name)).toEqual(['subject', 'text', 'at']);
      standIn('mail.send');
      const card = propose(mail());
      expect(await yes(card, { edit: { files: ['/Users/ana/other.pdf'] } })).toEqual({
        ok: false,
        text: "files can't be changed here. Press No, and ask for it.",
      });
      expect(stateOf(card.id)).toBe('waiting');
    });
  });

  it.each<[string, (act: FakePerformer) => void, string]>([
    ['a rule', () => settings('[permissions]\nask = ["mail"]\n'), 'an "ask" rule in your permissions'],
    ['news', (act) => Object.assign(act, { stale: () => 'Ana has written again.' }), 'Ana has written again.'],
  ])('has to be given again when %s asks for another reason', async (_, happen, why) => {
    const act = standIn('mail.send');
    const card = propose(mail());
    happen(act);
    expect(await yes(card, { edit: { text: 'Hm.' } })).toMatchObject({ ok: false });
    expect(row(card.id)).toMatchObject({ state: 'waiting', why });
    expect(countIn('effects')).toBe(1);
    expect(act.asked).toEqual([]);
    expect(await yes(card, { edit: { text: 'Hm.' } })).toMatchObject({ ok: true });
    expect(act.did.map((e) => e.args.text)).toEqual(['Hm.']);
  });

  it('leaves their version as a card when the change itself is a reason to ask', async () => {
    const act = standIn('mail.send');
    const card = propose(mail(), { why: 'You have not said quail may do this by itself.' });
    const again = { ok: false, text: 'The reason it asks has changed. Read it again.' };
    expect(await yes(card, { edit: { text: ASKED_ABOUT } })).toEqual(again);
    expect(stateOf(card.id)).toBe('edited');
    expect(last()).toMatchObject({ state: 'waiting', after: card.id, why: 'it names a place outside' });
    expect(act.asked).toEqual([]);
    expect(await yes(last())).toMatchObject({ ok: true });
  });

  it('is no other version when nothing was changed', async () => {
    standIn('mail.send');
    const card = propose(mail());
    await yes(card, { edit: { text: String(card.args.text) } });
    expect(stateOf(card.id)).toBe('done');
    expect(countIn('effects')).toBe(1);
  });

  it('is not there on a phone', async () => {
    standIn('mail.send');
    const card = propose(mail());
    const told = await yes(card, { edit: { text: 'Hm.' } }, 'phone');
    expect(told).toEqual({ ok: false, text: 'You can change it in Quail on your Mac.' });
    expect(stateOf(card.id)).toBe('waiting');
  });

  it('offers no fields for a kind that has none, nor one that the call doesn’t have', () => {
    standIn('mail.send');
    expect(seenIn(propose(todo()).id)).toMatchObject({ can: ['answer', 'fromNowOn'] });
    const { can, fields } = seenIn(propose(mail()).id) as EffectView;
    expect(can).toEqual(['answer', 'change', 'fromNowOn']);
    expect(fields).toEqual([{ name: 'text', label: 'Text', type: 'text', value: 'Yes, Thursday.' }]);
  });
});

const NOW_BY_ITSELF = 'Quail now does this by itself.';
const ON_THE_MAC = 'You can allow that in Quail on your Mac.';

describe('Do it, and from now on', () => {
  it.each(AT_THE_MAC)('gives a standing yes with what the card says, from %s', async (on) => {
    standIn('mail.send');
    const card = propose(mail(), { control: FROM_ANA, content: FROM_ANA });
    const { offer, stillAsks } = seenIn(card.id) as EffectView;
    expect(offer).toMatch(
      /^Send mail to ana@example\.com by itself, when only your words or ana@example\.com's led to it/,
    );
    expect(stillAsks).toMatch(/^It still asks when/);
    const told = await yes(card, { fromNowOn: true }, on);
    expect(told).toEqual({
      ok: true,
      text: `Done: Send a mail to ${ANA}. ${NOW_BY_ITSELF} The first ones wait 10 minutes each.`,
    });
    expect(live()).toMatchObject([TO_ANA]);
    expect(get('SELECT said, made_on FROM grants')).toEqual({ said: offer, made_on: on });
    expect(row(card.id)).toMatchObject({ state: 'done', decidedBy: 'owner', grant: null });
  });

  it.each(ELSEWHERE)('is refused from %s, and nothing is written', async (on) => {
    const card = propose(todo());
    expect(await yes(card, { fromNowOn: true }, on)).toEqual({
      ok: false,
      text: `${ON_THE_MAC} Press Do it for this one.`,
    });
    expect(stateOf(card.id)).toBe('waiting');
    expect(countIn('grants')).toBe(0);
    expect(changed).not.toHaveBeenCalled();
  });

  it.each<[string, () => EffectRow, string]>([
    [
      'words from a web page led to it',
      () => propose(mail(), { control: FROM_A_PAGE }),
      'Quail always asks when words from a web page (evil.example) led to it.',
    ],
    [
      'the list may be shared',
      () => propose(reminder('Family')),
      "Quail asks each time: it can't see who shares this list. By itself it only writes in the list Quail.",
    ],
    [
      'the tool asks each time',
      () => {
        mood.asks = 'other people may see it';
        return propose(mail(), { why: 'other people may see it' });
      },
      'Quail asks each time when other people may see it.',
    ],
    [
      'the kind is never allowed',
      () => propose({ tool: 'memory', args: { action: 'save', text: 'I like tea.' } }),
      'Quail always asks before this.',
    ],
  ])('is refused when %s, which the card says', async (_, make, why) => {
    standIn('mail.send');
    standIn('reminder.add');
    const card = make();
    const view = seenIn(card.id);
    expect(view?.noOffer).toBe(why);
    expect(view?.offer).toBeUndefined();
    expect(view?.can).not.toContain('fromNowOn');
    expect(await yes(card, { fromNowOn: true })).toEqual({ ok: false, text: why });
    expect(stateOf(card.id)).toBe('waiting');
    expect(countIn('grants')).toBe(0);
  });

  it.each<[string, string, string]>([
    ['their rules ask', '[permissions]\nask = ["mail"]\n', 'Quail asks each time: an "ask" rule in your permissions.'],
    ['their rules forbid it', '[permissions]\ndeny = ["mail"]\n', "Your permissions don't allow this."],
    ['the tool always asks', '', 'Quail asks each time: it names a place outside.'],
  ])('is not there when %s, since it would change nothing', async (_, toml, why) => {
    standIn('mail.send');
    const card = propose(mail());
    const { offer } = seenIn(card.id) as EffectView;
    settings(toml);
    if (!toml) mood.alwaysAsk = 'it names a place outside';
    expect(seenIn(card.id)).toMatchObject({ noOffer: why, can: ['answer', 'change'] });
    expect(await yes(card, { fromNowOn: true, said: offer })).toEqual({ ok: false, text: why });
    expect(countIn('grants')).toBe(0);
    expect(stateOf(card.id)).toBe('waiting');
  });

  it('is refused for a kind that nothing does yet', async () => {
    const card = propose(reminder());
    expect(await yes(card, { fromNowOn: true })).toMatchObject({ ok: false });
    expect(countIn('grants')).toBe(0);
  });

  it('is not for what a chat asked: it would cover nothing quail does by itself', async () => {
    standIn('mail.send');
    const card = propose(mail(), { origin: 'chat' });
    const view = seenIn(card.id);
    expect(view).toMatchObject({ can: ['answer', 'change'] });
    expect(view?.noOffer).toBeUndefined();
    expect(await yes(card, { fromNowOn: true })).toMatchObject({ ok: false });
    expect(countIn('grants')).toBe(0);
  });

  it('twice at one place has all of both, and what the first one held goes out', async () => {
    const act = standIn('mail.send');
    const before = mayDo({ expires: NOW + 80 * DAY, perDay: 7, mayTell: ['calendar'] });
    const waits = held(mail('Held.'), before);
    const card = propose(mail('Second.'), { control: { writers: [`mail:${BOB}`], holds: {} } });
    const offer = seenIn(card.id)?.offer;
    expect(offer).toContain(`This takes the place of what you allowed on ${daySaid(NOW)}, and has all of it.`);
    expect(await yes(card, { fromNowOn: true })).toMatchObject({ ok: true });
    expect(live()).toMatchObject([{ from: [`mail:${ANA}`, `mail:${BOB}`], mayTell: ['calendar'], perDay: 10 }]);
    const [grant] = live();
    expect(get('SELECT said FROM grants WHERE id = :id', { id: grant.id })?.said).not.toContain('takes the place');
    expect(row(waits.id)).toMatchObject({ state: 'held', grant: grant.id });
    later(11 * MINUTE);
    expect(await desk.sendNow(waits.id, 'desktop')).toMatchObject({ ok: true });
    expect(act.did.map((e) => e.args.text)).toEqual(['Second.', 'Held.']);
  });

  it('ends one whose time was up, and adds nothing of it', async () => {
    standIn('mail.send');
    const old = mayDo({ expires: NOW - DAY, mayTell: ['calendar'] }, NOW - 91 * DAY);
    const waits = held(mail('Held.'), old);
    expect(await yes(propose(mail('Second.')), { fromNowOn: true })).toMatchObject({ ok: true });
    expect(live()).toMatchObject([{ from: [], mayTell: [] }]);
    expect(row(waits.id).grant).toBe(old);
  });

  it('takes the place of one that can’t be read, and widens nothing by it', async () => {
    standIn('mail.send');
    mayDo();
    exec("UPDATE grants SET reads_from = 'broken'");
    expect(await yes(propose(mail()), { fromNowOn: true })).toMatchObject({ ok: true });
    expect(live()).toMatchObject([{ from: [] }]);
  });

  it('is refused with the new sentence when what is allowed there has changed since it was shown', async () => {
    standIn('mail.send');
    const card = propose(mail());
    const shown = seenIn(card.id)?.offer;
    mayDo({ mayTell: ['calendar'] });
    const now = seenIn(card.id)?.offer as string; // another window draws it, and this one still has the old sentence
    expect(now).toContain('what your calendar says');
    const refused = { ok: false, text: `Read what you would allow now, then press it again: ${now}`, said: now };
    const press = () => yes(card, { fromNowOn: true, said: shown });
    expect(await Promise.all([press(), press()])).toEqual([refused, refused]);
    expect(await press()).toEqual(refused);
    expect(stateOf(card.id)).toBe('waiting');
    expect(countIn('grants')).toBe(1);
    expect(await yes(card, { fromNowOn: true, said: refused.said })).toMatchObject({ ok: true });
    expect(live()).toMatchObject([{ mayTell: ['calendar'] }]);
  });

  it('is refused when the caller doesn’t say which sentence the owner read, however often it was drawn', async () => {
    const card = propose(todo());
    const { offer } = seenIn(card.id) as EffectView;
    for (let press = 0; press < 2; press++)
      expect(await yes(card, { fromNowOn: true, said: undefined })).toMatchObject({ ok: false, said: offer });
    expect(countIn('grants')).toBe(0);
    expect(stateOf(card.id)).toBe('waiting');
  });

  it('is given with the yes or not at all', async () => {
    const card = propose(todo());
    exec("CREATE TRIGGER full BEFORE INSERT ON grants BEGIN SELECT RAISE(ABORT, 'disk full'); END");
    expect(await yes(card, { fromNowOn: true })).toEqual({ ok: false, text: 'Nothing was done: disk full.' });
    expect(stateOf(card.id)).toBe('waiting');
    expect(listTodos()).toEqual([]);
  });

  it('is not given when there is news, since there is no yes then', async () => {
    const act = standIn('mail.send');
    const card = propose(mail());
    const tool = effectTool('mail') as Required<ToolDef>;
    vi.spyOn(tool, 'refusal').mockImplementation(async () => {
      act.stale = () => 'Ana has written again.'; // while the tool looks
      return undefined;
    });
    expect(await yes(card, { fromNowOn: true })).toEqual({ ok: false, text: 'Ana has written again. Read it again.' });
    expect(countIn('grants')).toBe(0);
    expect(row(card.id).decided).toBeNull();
  });

  it('pressed twice at once is told the second time that it was answered, and not to read what it gave', async () => {
    const card = propose(todo());
    const press = () => yes(card, { fromNowOn: true });
    expect(await Promise.all([press(), press()])).toEqual([
      { ok: true, text: `Added to your to-dos: Call the dentist. ${NOW_BY_ITSELF}` },
      { ok: false, text: 'That was already answered, or it is too late for it.' },
    ]);
    expect(countIn('grants')).toBe(1);
    expect(listTodos()).toHaveLength(1);
  });

  it('is refused, and the yes with it, when what is allowed there changes while the tool looks', async () => {
    const act = standIn('mail.send');
    const card = propose(mail());
    vi.spyOn(effectTool('mail') as Required<ToolDef>, 'refusal').mockImplementation(async () => {
      mayDo({ mayTell: ['calendar'] }); // in another window
      return undefined;
    });
    expect(await yes(card, { fromNowOn: true })).toMatchObject({
      ...{ ok: false, said: expect.stringContaining('what your calendar says') },
    });
    expect(row(card.id)).toMatchObject({ state: 'waiting', decided: null });
    expect(countIn('grants')).toBe(1);
    expect(act.asked).toEqual([]);
  });

  it('writes no version of the owner’s while they have not read what they would allow', async () => {
    standIn('mail.send');
    const card = propose(mail());
    const said = seenIn(card.id)?.offer;
    mayDo({ mayTell: ['calendar'] });
    expect(await yes(card, { edit: { text: 'No.' }, fromNowOn: true, said })).toMatchObject({ ok: false });
    expect(countIn('effects')).toBe(1);
    expect(stateOf(card.id)).toBe('waiting');
  });

  it('comes with the owner’s own version, and still names whose words led to it', async () => {
    standIn('mail.send');
    const card = propose(mail(), { control: FROM_ANA, content: FROM_ANA });
    expect(await yes(card, { edit: { text: 'No.' }, fromNowOn: true })).toMatchObject({ ok: true });
    expect(live()).toMatchObject([{ from: [`mail:${ANA}`] }]);
  });

  it('is for the mission alone when a mission asked, and only that person’s words may lead to it', async () => {
    standIn('mail.send');
    mayDo({ mission: 'm1', kind: 'todo.add', scope: 'todos', from: 'anyone', expires: NOW + 5 * DAY });
    const card = propose(mail('First.'), { mission: 'm1', origin: 'mission', control: FROM_A_PAGE });
    expect(await yes(card, { fromNowOn: true })).toMatchObject({ ok: true });
    expect(live()[1]).toMatchObject({
      ...{ kind: 'mail.send', mission: 'm1', from: [`mail:${ANA}`], mayTell: [], perDay: 1 },
      expires: NOW + 5 * DAY,
    });
    expect(receipt(card.id).can).not.toContain('fromNowOn');
    expect(allow({ effect: card.id })).toEqual({ ok: false, text: 'Its mission has standing yeses of its own.' });
  });

  it('for what can be undone ends with the mission too, and not months after it', async () => {
    mayDo({ mission: 'm1', expires: NOW + 5 * DAY });
    const card = propose(todo(), { mission: 'm1', origin: 'mission' });
    expect(await yes(card, { fromNowOn: true })).toMatchObject({ ok: true });
    expect(live()[1]).toMatchObject({ kind: 'todo.add', mission: 'm1', expires: NOW + 5 * DAY });
  });

  it('is not there for a mission that is over, or that has nothing to tell until when it goes on', async () => {
    standIn('mail.send');
    const about = { mission: 'm1', origin: 'mission' } as const;
    mayDo({ expires: NOW + 80 * DAY });
    mayDo({ mission: 'm2', expires: NOW + 5 * DAY });
    desk.end(mayDo({ mission: 'm1', expires: NOW + 5 * DAY }));
    const why = "Quail asks each time: it can't tell until when this mission goes on.";
    for (const card of [propose(mail(), about), propose(todo(), about)]) {
      const view = seenIn(card.id) as EffectView;
      expect(view.noOffer).toBe(why);
      expect(view.can).not.toContain('fromNowOn');
      expect(await yes(card, { fromNowOn: true })).toEqual({ ok: false, text: why });
    }
    expect(live().filter(({ mission }) => mission === 'm1')).toEqual([]);
  });

  it('is not on the receipt of a mission, whose standing yeses are its own', async () => {
    standIn('mail.send');
    mayDo({ ...TODOS, mission: 'm1', expires: NOW + 5 * DAY });
    const card = propose(mail(), { mission: 'm1', origin: 'mission' });
    expect(seenIn(card.id)?.can).toContain('fromNowOn');
    await yes(card);
    expect(receipt(card.id)).toMatchObject({ state: 'done', can: [] });
  });
});

/** Something quail did on the owner's yes, on this day. */
function saidYes(call: Call, at: number, o: Partial<store.NewEffect> = {}): number {
  const { id } = propose(call, { ...BY_OWNER, due: at, ...o } as Partial<store.NewEffect>, at);
  exec(`UPDATE effects SET state = 'sending' WHERE id = ${id}`);
  exec(`UPDATE effects SET state = 'done', receipt = '{"text":"Sent."}', changed = ${at} WHERE id = ${id}`);
  return id;
}

describe('an offer', () => {
  /** Three yeses in a row, on two days. */
  const threeYeses = (o: Partial<store.NewEffect> = {}) =>
    [-2 * DAY, -DAY, -DAY + MINUTE].map((ago, i) => saidYes(mail(`Yes ${i}.`), NOW + ago, o)).at(-1) as number;

  it('comes after three yeses on two days, with what it would have covered', () => {
    standIn('mail.send');
    saidYes(mail('One.'), NOW - 3 * DAY);
    expect(desk.view().offers).toEqual([]);
    const effect = threeYeses();
    expect(desk.view().offers).toEqual([
      {
        from: { effect },
        said: expect.stringMatching(
          /^Send mail to ana@example\.com by itself, when only your words led to it: up to 10 a day/,
        ),
        stillAsks: expect.any(String),
        record: 'You have said yes to this 4 times in a row.',
        covers: 'In the last 30 days it would have covered 4 of the 4 you answered.',
      },
    ]);
  });

  it('says how many of those the owner had said no to, and leaves out what is asked about each time', async () => {
    standIn('mail.send');
    vi.setSystemTime(NOW - 4 * DAY);
    await no(propose(mail('Never.')));
    vi.setSystemTime(NOW);
    saidYes(mail('Ana asked.'), NOW - 3 * DAY, { control: FROM_A_PAGE });
    saidYes(mail(ASKED_ABOUT), NOW - 3 * DAY);
    threeYeses();
    expect(desk.view().offers[0]?.covers).toBe(
      'In the last 30 days it would have covered 4 of the 5 you answered, and one of those you had said no to.',
    );
    mood.asks = 'other people may see it';
    expect(desk.view().offers).toEqual([]);
    mood.asks = undefined;
    expect(desk.view().offers).toHaveLength(1);
    settings('[permissions]\nask = ["mail"]\n');
    expect(desk.view().offers).toEqual([]);
  });

  it('is not made from chats, missions, a place that may be shared, or where one is in force', () => {
    standIn('mail.send');
    standIn('reminder.add');
    threeYeses({ origin: 'chat' });
    threeYeses({ mission: 'm1', origin: 'mission' });
    for (const ago of [2, 1, 1]) saidYes(reminder('Family', `Milk ${count}`), NOW - ago * DAY);
    expect(desk.view().offers).toEqual([]);
    const effect = threeYeses();
    expect(desk.view().offers).toHaveLength(1);
    expect(receipt(effect).can).toEqual(['fromNowOn']);
    mayDo();
    expect(desk.view().offers).toEqual([]);
    expect(receipt(effect).can).toEqual([]);
  });

  it('is one of two at most, the newest first', () => {
    standIn('mail.send');
    for (const to of [ANA, BOB, 'eve@example.com'])
      for (const ago of [2, 1, 1]) saidYes(mail(`Yes ${count}.`, to), NOW - ago * DAY);
    const offers = desk.view().offers.map(({ said }) => said.split(' ')[3]);
    expect(offers).toEqual(['eve@example.com', BOB]);
  });

  it('goes away for 30 days or for good, and the receipt keeps its button', () => {
    standIn('mail.send');
    const effect = threeYeses();
    expect(desk.notNow(effect, false)).toEqual({ ok: true, text: "Quail doesn't offer this for 30 days." });
    expect(changed).toHaveBeenCalled();
    expect(desk.view().offers).toEqual([]);
    expect(receipt(effect).can).toContain('fromNowOn');
    vi.setSystemTime(NOW + 30 * DAY + 1);
    for (const ago of [2, 1, 1]) saidYes(mail(`Yes ${count}.`), Date.now() - ago * DAY);
    expect(desk.view().offers).toHaveLength(1);
    expect(desk.notNow(effect, true)).toEqual({ ok: true, text: "Quail doesn't offer this again." });
    vi.setSystemTime(NOW + 4000 * DAY);
    for (const ago of [2, 1, 1]) saidYes(mail(`Yes ${count}.`), Date.now() - ago * DAY);
    expect(desk.view().offers).toEqual([]);
    expect(countIn('grants')).toBe(0);
  });

  it('is allowed at the Mac alone, with what the offer says', () => {
    standIn('mail.send');
    const effect = threeYeses();
    const said = desk.view().offers[0]?.said;
    for (const on of ELSEWHERE) expect(desk.allow({ effect }, on)).toEqual({ ok: false, text: ON_THE_MAC });
    expect(countIn('grants')).toBe(0);
    expect(desk.allow({ effect }, 'terminal')).toMatchObject({ ok: false, said });
    expect(countIn('grants')).toBe(0);
    expect(desk.allow({ effect }, 'terminal', said)).toMatchObject({ ok: true });
    expect(get('SELECT said, made_on FROM grants')).toEqual({ said, made_on: 'terminal' });
    expect(desk.allow({ effect }, 'terminal')).toEqual({ ok: true, text: 'Quail does this by itself already.' });
    expect(countIn('grants')).toBe(1);
  });

  it('is only for what was done', () => {
    standIn('mail.send');
    const card = propose(mail());
    expect(allow({ effect: card.id })).toEqual({ ok: false, text: 'It needs your answer first.' });
    expect(allow({ effect: 99 })).toMatchObject({ ok: false });
    expect(countIn('grants')).toBe(0);
  });

  it('is not in force already when the one there may tell less', () => {
    standIn('mail.send');
    const effect = saidYes(mail(), NOW, { content: { ...OWNER_SAID, holds: { calendar: [] } } });
    mayDo();
    expect(desk.allow({ effect }, 'desktop')).toMatchObject({
      ...{ ok: false, said: expect.stringContaining('what your calendar says') },
    });
    expect(allow({ effect })).toMatchObject({ ok: true });
    expect(live()).toMatchObject([{ from: [`mail:${ANA}`], mayTell: ['calendar'] }]);
  });

  it('counts for the sentence that was read, when what is allowed there has changed since', () => {
    standIn('mail.send');
    const effect = saidYes(mail(), NOW);
    const said = receipt(effect).offer;
    mayDo({ from: [], mayTell: ['calendar'], perDay: 1 });
    const told = desk.allow({ effect }, 'desktop', said);
    expect(told).toMatchObject({ ok: false, said: expect.stringContaining('what your calendar says') });
    expect(desk.allow({ effect }, 'desktop', said)).toEqual(told);
    expect(countIn('grants')).toBe(1);
  });
});

describe('a starter', () => {
  const starter = (name: string) => desk.view().starters.find((s) => s.name === name);

  it('is there when quail can do all of it, and is refused by name before that', () => {
    expect(desk.view().starters.map(({ name }) => name)).toEqual(['todos']);
    for (const name of ['files', 'drafts', 'answer', 'nothing'])
      expect(allow({ starter: name })).toEqual({ ok: false, text: "Quail can't do that yet." });
    standIn('file.write');
    expect(desk.view().starters.map(({ name }) => name)).toEqual(['todos', 'files']);
    expect(countIn('grants')).toBe(0);
  });

  it('gives all of it or nothing, from the Mac alone', () => {
    for (const on of ELSEWHERE) expect(desk.allow({ starter: 'todos' }, on)).toMatchObject({ ok: false });
    exec(
      "CREATE TRIGGER half BEFORE INSERT ON grants WHEN new.kind = 'todo.done' BEGIN SELECT RAISE(ABORT, 'disk full'); END",
    );
    expect(allow({ starter: 'todos' })).toEqual({ ok: false, text: 'Nothing was done: disk full.' });
    expect(countIn('grants')).toBe(0);
    exec('DROP TRIGGER half');
    expect(starter('todos')).toMatchObject({ on: false, ticked: true, from: 'anyone', mayTell: [] });
    const gives = String(starter('todos')?.gives);
    expect(gives.split('\n')).toHaveLength(2);
    expect(desk.allow({ starter: 'todos' }, 'desktop', gives.split('\n')[0])).toMatchObject({ said: gives });
    expect(countIn('grants')).toBe(0);
    expect(desk.allow({ starter: 'todos' }, 'desktop', gives)).toEqual({ ok: true, text: NOW_BY_ITSELF });
    expect(live().map(({ kind }) => kind)).toEqual(['todo.add', 'todo.done']);
    expect(starter('todos')?.on).toBe(true);
    expect(desk.allow({ starter: 'todos' }, 'desktop')).toMatchObject({ ok: true });
    expect(countIn('grants')).toBe(2);
  });

  /** An event as a look-up of quail's showed it. */
  const seeEventIn = (calendar: string, canChange = true) => {
    const times = { allDay: false, start: '2026-12-31 14:00', end: '2026-12-31 14:45' };
    const data = { ...times, title: 'Dentist', calendar, canChange, repeats: false, guests: 0 };
    store.see([{ what: 'event', external: `in ${calendar}`, label: OWNER_SAID, data }], NOW);
  };

  it('takes a place only from the list it shows', () => {
    standIn('event.move');
    seeEventIn('Home');
    seeEventIn('Holidays', false);
    expect(starter('move-events')?.place).toEqual({ label: 'Calendar', typed: false, choices: ['Quail', 'Home'] });
    for (const place of ['Family', 'Holidays'])
      expect(allow({ starter: 'move-events', place })).toEqual({
        ok: false,
        text: 'Quail has not seen a calendar of that name. Choose one of the list.',
      });
    expect(allow({ starter: 'move-events' })).toEqual({ ok: false, text: 'Choose a calendar first.' });
    expect(countIn('grants')).toBe(0);
    expect(allow({ starter: 'move-events', place: 'Home' })).toMatchObject({ ok: true });
    expect(live()).toMatchObject([{ kind: 'event.move', scope: 'calendar:Home' }]);
  });

  it('with a place shows what it gives there before it gives it, and not what it gives elsewhere', () => {
    standIn('event.move');
    seeEventIn('Home');
    const first = desk.allow({ starter: 'move-events', place: 'Home' }, 'desktop');
    const said = String((first as { said?: string }).said);
    expect(said).toContain('Home');
    expect(first).toEqual({ ok: false, text: `Read what you would allow now, then press it again: ${said}`, said });
    expect(desk.allow({ starter: 'move-events', place: 'Quail' }, 'desktop', said)).toMatchObject({ ok: false });
    expect(countIn('grants')).toBe(0);
    expect(desk.allow({ starter: 'move-events', place: 'Home' }, 'desktop', said)).toMatchObject({ ok: true });
    expect(get('SELECT said FROM grants')).toEqual({ said });
  });

  it('takes one whole address for somebody to answer, once there is an account', () => {
    standIn('mail.send');
    noteWritten([{ address: BOB }], NOW - DAY);
    expect(starter('answer')).toMatchObject({ problem: 'Set up mail first: quail mail setup.', on: false });
    expect(allow({ starter: 'answer', place: ANA })).toMatchObject({ ok: false });
    settings('[mail]\naddress = "me@example.com"\n');
    expect(starter('answer')).toMatchObject({ problem: undefined, place: { typed: true, choices: [BOB] } });
    for (const place of ['ana', `${ANA},${BOB}`, ''])
      expect(allow({ starter: 'answer', place })).toMatchObject({ ok: false });
    expect(countIn('grants')).toBe(0);
    expect(allow({ starter: 'answer', place: ANA })).toMatchObject({ ok: true });
    expect(live()).toMatchObject([TO_ANA]);
  });

  it('is not there already when somebody else’s words may lead to the same', () => {
    standIn('mail.send');
    settings('[mail]\naddress = "me@example.com"\n');
    mayDo({ from: [`mail:${BOB}`], mayTell: ['calendar'], perDay: 100 });
    const press = () => allow({ starter: 'answer', place: ANA });
    expect(press()).toEqual({ ok: true, text: `${NOW_BY_ITSELF} The first ones wait 10 minutes each.` });
    expect(live()).toMatchObject([{ from: [`mail:${ANA}`, `mail:${BOB}`], mayTell: ['calendar'], perDay: 100 }]);
    expect(press()).toEqual({ ok: true, text: 'Quail does this by itself already.' });
    expect(countIn('grants')).toBe(2);
  });

  it('gives files only in quail’s own folder, by its real path, and not while there is none', () => {
    standIn('file.write');
    rmSync(join(home, 'Quail'), { recursive: true });
    expect(starter('files')).toMatchObject({ on: false, problem: expect.any(String) });
    expect(allow({ starter: 'files' })).toMatchObject({ ok: false });
    expect(countIn('grants')).toBe(0);
    mkdirSync(join(home, 'Quail'));
    expect(allow({ starter: 'files' })).toMatchObject({ ok: true });
    expect(live()).toMatchObject([{ scope: `folder:${join(home, 'Quail')}` }]);
  });
});

describe('a standing yes', () => {
  const ended = () => desk.view().ended;

  it('ends when the owner says so, from anywhere, and what it held asks', async () => {
    standIn('mail.send');
    const id = mayDo();
    const waits = held(mail(), id);
    expect(desk.end(id)).toEqual({ ok: true, text: 'Quail asks each time from now on.' });
    expect(desk.end(id)).toMatchObject({ ok: true });
    expect(desk.view().grants).toEqual([]);
    expect(ended()).toMatchObject([{ id, ended: { at: NOW, why: 'You ended it.' } }]);
    expect(await desk.sendNow(waits.id, 'desktop')).toMatchObject({ ok: false });
    expect(stateOf(waits.id)).toBe('waiting');
  });

  it('ends though it can’t be read', () => {
    const id = mayDo();
    exec("UPDATE grants SET reads_from = 'broken'");
    desk.end(id);
    expect(countIn('grants', 'ended IS NULL')).toBe(0);
  });

  it('can be allowed again for two weeks after its end, as it was, with a new date', () => {
    standIn('mail.send');
    const id = mayDo({ perDay: 4, mayTell: ['calendar'] });
    expect(allow({ grant: id })).toMatchObject({ ok: false }); // it is still there
    desk.end(id);
    later(13 * DAY);
    for (const on of ELSEWHERE) expect(desk.allow({ grant: id }, on)).toEqual({ ok: false, text: ON_THE_MAC });
    expect(countIn('grants')).toBe(1);
    expect(ended()).toHaveLength(1);
    // What the page shows of it has the old last day in it, so that isn't what they agree to now.
    const until = Date.now() + 90 * DAY;
    const told = desk.allow({ grant: id }, 'desktop', ended()[0]?.said);
    expect(told).toMatchObject({ ok: false, said: expect.stringContaining(daySaid(until)) });
    expect(countIn('grants')).toBe(1);
    expect(allow({ grant: id })).toMatchObject({ ok: true });
    expect(live()).toMatchObject([{ ...TO_ANA, perDay: 4, mayTell: ['calendar'], expires: until }]);
    expect(ended()).toEqual([]);
  });

  it('is not allowed again for more a day than quail does of its kind', () => {
    standIn('mail.send');
    const id = mayDo({ perDay: 1000 }); // from a quail that did more
    desk.end(id);
    expect(allow({ grant: id })).toMatchObject({ ok: true });
    expect(live()).toMatchObject([{ perDay: 10 }]);
  });

  it('can’t come back after two weeks, for a mission, or as something no offer would give', () => {
    standIn('mail.send');
    standIn('reminder.add');
    const end = (o: Partial<GrantDraft>) => {
      const id = mayDo(o);
      desk.end(id);
      return id;
    };
    const old = end({ scope: 'to:old@example.com' });
    later(14 * DAY);
    const ids = [
      ...[old, end({ mission: 'm1' }), end({ from: 'anyone' }), end({ mayTell: ['mail'] })],
      ...[end({ from: ['site:evil.example'] }), end({ kind: 'mail.sendFiles' })],
      end({ kind: 'reminder.add', scope: 'list:Family', from: 'anyone' }),
    ];
    for (const id of ids) expect(allow({ grant: id })).toMatchObject({ ok: false });
    expect(live()).toEqual([]);
  });

  it('runs out by itself, and can be kept in its last two weeks', () => {
    standIn('mail.send');
    const id = mayDo({ expires: NOW + 20 * DAY });
    expect(desk.renew(id, 'desktop')).toEqual({ ok: false, text: `It lasts until ${daySaid(NOW + 20 * DAY)}.` });
    later(7 * DAY);
    for (const on of ELSEWHERE) expect(desk.renew(id, on)).toEqual({ ok: false, text: ON_THE_MAC });
    expect(live()[0]?.expires).toBe(NOW + 20 * DAY);
    const until = Date.now() + 90 * DAY;
    expect(desk.renew(id, 'terminal')).toEqual({ ok: true, text: `Quail goes on with this until ${daySaid(until)}.` });
    expect(desk.view().grants).toMatchObject([{ id, expires: until, said: expect.stringContaining(daySaid(until)) }]);
    vi.setSystemTime(until);
    expect(desk.renew(id, 'desktop')).toEqual({ ok: false, text: 'That one has ended.' });
    expect(ended()).toMatchObject([{ id, ended: { at: until, why: 'Its time was up.' } }]);
  });

  it('is not kept when it is one that no offer could give', () => {
    standIn('mail.send');
    const id = mayDo({ mayTell: ['mail'], expires: NOW + DAY });
    expect(desk.renew(id, 'desktop')).toEqual({ ok: false, text: 'Quail always asks before this.' });
    expect(live()[0]?.expires).toBe(NOW + DAY);
  });

  it('of a mission isn’t kept beyond it', () => {
    standIn('mail.send');
    const id = mayDo({ mission: 'm1', expires: NOW + DAY });
    expect(desk.renew(id, 'desktop')).toMatchObject({ ok: false });
    expect(live()[0]?.expires).toBe(NOW + DAY);
  });

  it('says how far it is trusted, how often it was used, and why it is on trial again', () => {
    standIn('mail.send');
    const id = mayDo({}, NOW - 9 * DAY);
    const byIt = (ago: number) => ({ state: 'held', due: NOW - ago, by: 'grant', grant: id }) as const;
    for (const day of [4, 3, 2, 1, 0]) saidYes(mail(`Day ${day}.`), NOW - day * DAY, byIt(day * DAY));
    const view = () => desk.view().grants[0];
    expect(view()).toMatchObject({
      ...{ title: `Send mail to ${ANA}`, stage: 'Trusted', used: 5, usedToday: 1, perDay: 10, lastUsed: NOW },
      ...{ from: [`mail:${ANA}`], mayTell: [], mission: undefined, takenBack: undefined },
    });
    settings('[models]\nassistant = "local/other"\n');
    expect(view()).toMatchObject({
      stage: 'On trial, 0 of 5',
      trialWhy: 'On trial again: quail now works with local/other.',
    });
    settings();
    later(MINUTE);
    store.stopHeld(held(mail('Stop.'), id).id);
    expect(view()).toMatchObject({ stage: 'On trial, 0 of 5', trialWhy: expect.stringMatching(/you stopped one\.$/) });
  });

  it('is asked about once the owner often puts back what it did, and goes on when they say so', () => {
    const id = mayDo(TODOS, NOW - DAY);
    const undoOne = (n: number) => {
      const done = saidYes(todo(`Undo ${n}`), Date.now(), { state: 'held', due: Date.now(), by: 'grant', grant: id });
      exec(`UPDATE effects SET state = 'undone' WHERE id = ${done}`);
    };
    [1, 2].forEach(undoOne);
    expect(desk.view().grants[0]?.takenBack).toBeUndefined();
    undoOne(3);
    expect(desk.view().grants[0]).toMatchObject({
      takenBack: 'You took back 3 of the last 3. Go on?',
      stage: undefined,
    });
    later(MINUTE);
    expect(desk.goOn(id)).toEqual({ ok: true, text: 'Quail goes on, and you can still undo each one.' });
    expect(desk.view().grants[0]?.takenBack).toBeUndefined();
    expect(countIn('grants')).toBe(1);
    desk.end(id);
    expect(desk.goOn(id)).toMatchObject({ ok: false });
  });
});

describe('Stop and Send now', () => {
  it('stops what waits to go out, from anywhere, once', async () => {
    const act = standIn('mail.send');
    const grant = mayDo();
    for (const on of SURFACES) {
      const waits = held(mail(`For ${on}`), grant);
      expect(seenIn(waits.id, 'held')).toMatchObject({ can: ['takeBack', 'sendNow'], due: NOW + 10 * MINUTE });
      const told = { ok: true, text: 'Stopped. Quail asks before the next one for a day.' };
      expect(await desk.takeBack(waits.id, on)).toEqual(told);
      expect(await desk.takeBack(waits.id, on)).toEqual(told);
      expect(stateOf(waits.id)).toBe('stopped');
      expect(await desk.sendNow(waits.id, on)).toEqual({ ok: false, text: 'It had already gone out.' });
    }
    expect(inbox()).toEqual(SURFACES.map(() => 'effect.stopped'));
    expect(act.asked).toEqual([]);
  });

  it('comes too late for one that is out, and is nothing for a card', async () => {
    const act = standIn('mail.send');
    act.acting = 'breaks before';
    act.seeing = 'unsure';
    const card = propose(mail());
    expect(await desk.takeBack(card.id, 'desktop')).toMatchObject({
      ok: false,
      text: expect.stringMatching(/Press No/),
    });
    expect(stateOf(card.id)).toBe('waiting');
    await yes(card);
    expect(await desk.takeBack(card.id, 'desktop')).toEqual({ ok: false, text: 'It had already gone out.' });
    expect(stateOf(card.id)).toBe('unknown');
    expect(await desk.takeBack(99, 'desktop')).toEqual({ ok: false, text: "Quail can't find that any more." });
  });

  it('says that one whose time ran out, as in a sleep, did not go out', async () => {
    const waits = held(mail(), mayDo());
    exec(`UPDATE effects SET state = 'expired' WHERE id = ${waits.id}`);
    const told = { ok: false, text: "This didn't go out: its time was over." };
    expect(await desk.takeBack(waits.id, 'phone')).toEqual(told);
  });

  it('says why it was put off for now, and no more of that once it was stopped', async () => {
    const act = standIn('mail.send');
    act.wait = () => 'You are using the Mac.';
    const waits = held(mail(), mayDo(), NOW);
    await keeperLooks();
    expect(seenIn(waits.id, 'held')).toMatchObject({ due: NOW + MINUTE, why: 'You are using the Mac.' });
    await desk.takeBack(waits.id, 'desktop');
    expect(receipt(waits.id)).toMatchObject({ state: 'stopped', why: undefined });
    expect(act.asked).toEqual([]);
  });

  it('sends what is held at once, though it had a time of its own', async () => {
    const act = standIn('mail.send');
    const waits = held(mail(), mayDo());
    expect(await desk.sendNow(waits.id, 'web')).toEqual({ ok: true, text: `Done: Send a mail to ${ANA}.` });
    expect(act.did).toHaveLength(1);
    expect(await desk.sendNow(waits.id, 'web')).toMatchObject({ ok: false });
    expect(act.did).toHaveLength(1);
  });

  it('does not send what waits for an answer, nor what quail does by itself while it is paused', async () => {
    const act = standIn('mail.send');
    const card = propose(mail());
    expect(await desk.sendNow(card.id, 'desktop')).toEqual({ ok: false, text: 'It needs your answer first.' });
    const waits = held(mail('Held.'), mayDo());
    desk.pause({});
    expect(await desk.sendNow(waits.id, 'desktop')).toEqual({
      ok: false,
      text: 'Quail is paused, so it does nothing by itself. Press Resume first.',
    });
    expect(row(waits.id)).toMatchObject({ state: 'held', due: NOW + 10 * MINUTE });
    expect(act.asked).toEqual([]);
    const own = propose(mail('Mine.'), { ...BY_OWNER, due: NOW + DAY }); // what they said yes to needs no Resume
    expect(await desk.sendNow(own.id, 'desktop')).toMatchObject({ ok: true });
    expect(act.did.map((e) => e.args.text)).toEqual(['Mine.']);
  });

  it('says that it may still go out when it could not be begun', async () => {
    const act = standIn('mail.send');
    const waits = held(mail(), mayDo());
    exec(
      "CREATE TRIGGER stuck BEFORE UPDATE OF state ON effects WHEN new.state = 'sending' BEGIN SELECT RAISE(ABORT, 'disk full'); END",
    );
    expect(await desk.sendNow(waits.id, 'desktop')).toEqual({
      ok: false,
      text: "Quail couldn't begin this: disk full. It may still be done later: press Stop if you don't want that.",
    });
    expect(stateOf(waits.id)).toBe('held');
    expect(act.asked).toEqual([]);
  });

  it('does not send what is past its time', async () => {
    const act = standIn('mail.send');
    mood.until = NOW + MINUTE;
    const waits = held(mail(), mayDo());
    later(2 * MINUTE);
    expect(await desk.sendNow(waits.id, 'desktop')).toEqual({
      ok: false,
      text: 'Its time had passed, so nothing was done.',
    });
    expect(stateOf(waits.id)).toBe('expired');
    expect(act.asked).toEqual([]);
  });
});

describe('Undo', () => {
  /** A to-do that quail added on the owner's yes. */
  const added = async () => {
    const card = propose(todo());
    await yes(card);
    return card.id;
  };

  it('puts it back, from anywhere, and says the same when it is pressed twice', async () => {
    const id = await added();
    expect(receipt(id)).toMatchObject({ state: 'done', can: ['takeBack', 'fromNowOn'] });
    const told = { ok: true, text: `Put back: ${row(id).shown.title}.` };
    expect(await Promise.all([desk.takeBack(id, 'phone'), desk.takeBack(id, 'desktop')])).toEqual([told, told]);
    expect(await desk.takeBack(id, 'desktop')).toEqual(told);
    expect(listTodos()).toEqual([]);
    expect(receipt(id)).toMatchObject({ state: 'undone', can: [] });
    expect(inbox()).toEqual(['effect.done', 'effect.undone']);
  });

  it('leaves what the owner has changed since', async () => {
    const id = await added();
    const [{ id: todoId }] = listTodos();
    getDb().prepare("UPDATE todos SET text = 'Call her' WHERE id = ?").run(todoId);
    expect(await desk.takeBack(id, 'desktop')).toEqual({
      ok: false,
      text: 'You have changed it since, so quail left it as it is.',
    });
    expect(stateOf(id)).toBe('done');
    expect(todoById(todoId)?.text).toBe('Call her');
  });

  it('says it was put back also to the second of two presses, for which there is nothing left to do', async () => {
    let times = 0;
    Object.assign(standIn('reminder.add'), { undo: async () => (times++ ? 'changed' : 'undone') });
    const card = propose(reminder());
    await yes(card);
    const told = { ok: true, text: `Put back: ${card.shown.title}.` };
    const both = await Promise.all([desk.takeBack(card.id, 'desktop'), desk.takeBack(card.id, 'web')]);
    expect(both).toEqual([told, told]);
    expect(inbox()).toEqual(['effect.done', 'effect.undone']);
  });

  it('isn’t there for what can’t be put back', async () => {
    standIn('mail.send');
    const card = propose(mail());
    await yes(card);
    expect(receipt(card.id).can).not.toContain('takeBack');
    expect(await desk.takeBack(card.id, 'desktop')).toEqual({ ok: false, text: "This can't be undone." });
    expect(stateOf(card.id)).toBe('done');
  });

  it('never says that nothing was done when it went wrong half way', async () => {
    const act = standIn('reminder.add');
    Object.assign(act, { undo: async () => Promise.reject(new Error('Reminders does not answer')) });
    const card = propose(reminder());
    await yes(card);
    const told = await desk.takeBack(card.id, 'desktop');
    expect(told).toEqual({
      ok: false,
      text: "Quail couldn't put it back: Reminders does not answer. Look there to see how it is.",
    });
    expect(stateOf(card.id)).toBe('done');
  });
});

describe('what nobody could tell', () => {
  async function unknown() {
    const act = standIn('mail.send');
    act.acting = 'breaks before';
    act.seeing = 'unsure';
    const card = propose(mail(`Unsure ${count}`));
    await yes(card);
    return card.id;
  }

  it('is done or not as the owner says, once', async () => {
    const [one, other] = [await unknown(), await unknown()];
    expect(seenIn(one, 'unknown')?.can).toEqual(['settle']);
    expect(desk.settle(one, true, 'web')).toEqual({ ok: true, text: 'Noted: it was done.' });
    expect(row(one)).toMatchObject({
      state: 'done',
      why: null,
      receipt: { text: expect.stringContaining('you said') },
    });
    expect(desk.settle(other, false, 'web')).toMatchObject({ ok: true });
    expect(row(other)).toMatchObject({ state: 'failed', receipt: null, why: 'You looked, and it was not done.' });
    for (const id of [one, other]) expect(desk.settle(id, false, 'web')).toMatchObject({ ok: false });
    expect(stateOf(one)).toBe('done');
    expect(inbox().slice(-2)).toEqual(['effect.done', 'effect.failed']);
  });

  it('is asked of its performer first, which may know what else there was', async () => {
    const id = await unknown();
    const settled = vi.fn(() => ({ text: 'Sent to Ana, and not to Bob.' }));
    Object.assign(standIn('mail.send'), { settled });
    expect(desk.settle(id, false, 'desktop')).toEqual({ ok: true, text: 'Noted: it was done.' });
    expect(settled).toHaveBeenCalledWith(expect.objectContaining({ id }), false);
    expect(row(id)).toMatchObject({ state: 'done', receipt: { text: 'Sent to Ana, and not to Bob.' } });
  });

  it('is not settled before quail has looked itself, also when it was stopped halfway, and says when that is', () => {
    const { id } = propose(mail(), { ...BY_OWNER } as Partial<store.NewEffect>);
    exec(`UPDATE effects SET state = 'sending', changed = ${NOW - DAY} WHERE id = ${id}`);
    for (const happened of [true, false])
      expect(desk.settle(id, happened, 'terminal')).toEqual({
        ok: false,
        text: "Quail can't note that yet. Quail checks by itself how this ended, some minutes after the longest this can take, and asks you if it can't tell. While the assistant is off or paused, it does that only once you have opened the Quail app again.",
      });
    expect(stateOf(id)).toBe('sending');
  });

  it('is not said of what was not begun, nor again of what has an end', async () => {
    const [card, waits, done] = [propose(mail()), held(mail('Two.'), mayDo()), propose(mail('Three.'))];
    standIn('mail.send');
    await yes(done);
    const told = [card, waits, done].map(({ id }) => desk.settle(id, true, 'terminal').text);
    expect(told).toEqual([
      'It needs your answer first.',
      'Quail has not done this yet.',
      'Quail knows by now what came of this.',
    ]);
    expect([card, waits, done].map(({ id }) => stateOf(id))).toEqual(['waiting', 'held', 'done']);
  });
});

describe('Ask again', () => {
  /** One that failed. */
  async function failed(o: Partial<store.NewEffect> = {}) {
    const act = standIn('mail.send');
    act.acting = 'refuses';
    const card = propose(mail(), o);
    await yes(card);
    act.acting = 'does it';
    return card;
  }

  it('makes a new card of what was not done, with whose words led to it', async () => {
    const card = await failed({ control: FROM_ANA, content: FROM_ANA, mission: 'm1', origin: 'mission' });
    expect(receipt(card.id)).toMatchObject({ state: 'failed', can: ['again'], why: 'There is no such place.' });
    expect(desk.again(card.id, 'web')).toEqual({ ok: true, text: 'It waits for your answer again.' });
    const next = last();
    expect(next).toMatchObject({
      ...{ state: 'waiting', after: card.id, control: FROM_ANA, content: FROM_ANA, mission: 'm1' },
      ...{ digest: card.digest, cause: card.cause, args: card.args, decidedBy: null },
    });
    expect(receipt(card.id).can).toEqual([]);
    expect(desk.again(card.id, 'web')).toMatchObject({ ok: false });
    expect(countIn('effects')).toBe(2);
    expect(await yes(next)).toMatchObject({ ok: true });
  });

  it('says at once that a rule asks, so that a yes to it counts the first time', async () => {
    const card = await failed();
    settings('[permissions]\nask = ["mail"]\n');
    desk.again(card.id, 'desktop');
    expect(last().why).toBe('an "ask" rule in your permissions');
    expect(await yes(last())).toMatchObject({ ok: true });
  });

  it('is for what failed, ran out or was stopped alone', async () => {
    standIn('mail.send');
    const card = propose(mail());
    expect(desk.again(card.id, 'desktop')).toMatchObject({ ok: false });
    await yes(card);
    expect(desk.again(card.id, 'desktop')).toMatchObject({ ok: false });
    expect(countIn('effects')).toBe(1);
  });

  it('writes no second card, and none for what can’t be any more', async () => {
    const card = await failed();
    propose(mail());
    expect(desk.again(card.id, 'desktop')).toEqual({ ok: false, text: 'The same is waiting for you already.' });
    await no(last());
    mood.until = NOW - MINUTE;
    expect(desk.again(card.id, 'desktop')).toEqual({ ok: false, text: 'It is too late for this one.' });
    mood.until = undefined;
    settings('[permissions]\ndeny = ["mail"]\n');
    expect(desk.again(card.id, 'desktop')).toMatchObject({ ok: false });
    expect(countIn('effects')).toBe(2);
  });

  it('is done once, whatever became of the second one', async () => {
    const card = await failed();
    desk.again(card.id, 'desktop');
    await no(last());
    expect(desk.again(card.id, 'desktop')).toEqual({ ok: false, text: 'You have asked for this again already.' });
    expect(countIn('effects')).toBe(2);
  });

  it('is no card for somebody else', async () => {
    const card = await failed();
    mood.also = BOB;
    expect(desk.again(card.id, 'desktop')).toEqual({
      ok: false,
      text: 'It would go somewhere else now, so ask quail for it.',
    });
    expect(countIn('effects')).toBe(1);
  });

  it('shows what the tool makes of it now, which may differ from the old card', async () => {
    const card = await failed();
    mood.title = `Send Ana a mail`;
    expect(desk.again(card.id, 'desktop')).toMatchObject({ ok: true });
    expect(last().shown.title).toBe('Send Ana a mail');
    expect(last().digest).not.toBe(card.digest);
  });
});

describe('That was wrong', () => {
  it('ends what allowed it, from anywhere, and can’t call a mail back', async () => {
    standIn('mail.send');
    const grant = mayDo();
    const other = mayDo({ kind: 'todo.add', scope: 'todos', from: 'anyone' });
    const id = saidYes(mail(), NOW, { state: 'held', due: NOW, by: 'grant', grant });
    expect(receipt(id).can).toEqual(['wrong']);
    const told = {
      ok: true,
      text: `Noted. Quail asks again before it sends mail to ${ANA}. What went out can't be called back.`,
    };
    expect(desk.wrong(id, 'phone')).toEqual(told);
    expect(live().map((g) => g.id)).toEqual([other]);
    expect(get('SELECT ended_why AS why FROM grants WHERE id = :id', { id: grant })?.why).toBe(
      'You said one was wrong.',
    );
    expect(row(id).wrong).toBe(NOW);
    later(MINUTE);
    expect(desk.wrong(id, 'phone')).toEqual(told);
    expect(row(id).wrong).toBe(NOW);
    expect(receipt(id).can).toEqual(['fromNowOn']);
  });

  it('names Undo where there is one', () => {
    const grant = mayDo(TODOS);
    const id = saidYes(todo(), NOW, { state: 'held', due: NOW, by: 'grant', grant });
    expect(receipt(id).can).toEqual(['takeBack', 'wrong']);
    expect(desk.wrong(id, 'desktop')).toEqual({
      ok: true,
      text: 'Noted. Quail asks again from now on. Press Undo to take this one back.',
    });
    expect(live()).toEqual([]);
  });

  it('is nothing for what the owner said yes to, or what is still held', () => {
    standIn('mail.send');
    const grant = mayDo();
    const own = saidYes(mail(), NOW);
    expect(desk.wrong(own, 'desktop')).toEqual({ ok: false, text: 'You said yes to this one yourself.' });
    expect(desk.wrong(held(mail('Held.'), grant).id, 'desktop')).toMatchObject({ ok: false });
    expect(live()).toHaveLength(1);
  });
});

describe('Pause and Resume', () => {
  it('stops everything, for good or until a time, from wherever the owner is', () => {
    expect(desk.pause({})).toEqual({ ok: true, text: 'Paused. Nothing is watched, recorded or sent.' });
    expect(readState()).toMatchObject({ running: false, paused: { since: NOW } });
    expect(desk.view()).toMatchObject({ state: 'paused', status: 'Paused. Nothing is watched, recorded or sent.' });
    expect(changed).toHaveBeenCalled();
    desk.resume('desktop');
    const eight = new Date(2026, 11, 29, 8).getTime();
    const said = 'Paused until 08:00 on 29 December.';
    expect(desk.pause({ until: eight })).toEqual({ ok: true, text: said });
    expect(desk.view()).toMatchObject({ status: said, paused: { until: eight } });
    desk.resume('desktop');
    expect(desk.pause({ until: NOW })).toMatchObject({ ok: false });
    expect(readState().running).toBe(true);
  });

  it('ends no pause sooner for somebody who may only pause for longer', () => {
    const pause = (minutes?: number) =>
      desk.pause({ until: minutes === undefined ? undefined : NOW + minutes * 60_000, onlyLonger: true });
    const longer = { ok: false, text: expect.stringMatching(/^Quail is paused for longer than that already\./) };
    expect(pause(60)).toMatchObject({ ok: true });
    expect(pause(59)).toEqual(longer);
    expect(readState().paused).toEqual({ since: NOW, until: NOW + 60 * 60_000 });
    expect(pause(60)).toMatchObject({ ok: true });
    expect(pause(61)).toMatchObject({ ok: true });
    expect(pause()).toMatchObject({ ok: true });
    expect(pause(100_000)).toEqual(longer);
    expect(readState().paused).toEqual({ since: NOW });
    expect(desk.pause({ until: NOW + 60_000 })).toMatchObject({ ok: true });
  });

  it('says so when quail was never started', () => {
    exec('DELETE FROM assistant_state');
    expect(desk.pause({})).toEqual({ ok: false, text: 'Quail was not started, so there is nothing to pause.' });
  });

  it('goes on when the owner says so, but not from a phone, and not while it is switched off', () => {
    desk.pause({});
    expect(desk.resume('phone')).toEqual({ ok: false, text: 'Press Resume in Quail on your Mac.' });
    writeFileSync(configPath(), '[assistant]\non = false\n');
    expect(desk.resume('desktop')).toMatchObject({ ok: false, text: expect.stringContaining('switched off') });
    settings();
    expect(readState().running).toBe(false);
    for (const on of SURFACES.filter((s) => s !== 'phone')) {
      expect(desk.resume(on)).toEqual({ ok: true, text: 'Quail goes on.' });
      expect(readState()).toEqual({ running: true });
      desk.pause({});
    }
  });

  it('takes the records there are for the right ones, and ends what others allowed', () => {
    const grant = mayDo();
    writeFileSync(epochPath(), '{"epoch":"another","sent":7,"times":7}\n');
    expect(desk.resume('web')).toMatchObject({ ok: true });
    expect(live()).toEqual([]);
    expect(get('SELECT ended_why AS why FROM grants WHERE id = :id', { id: grant })?.why).toMatch(/were replaced/);
    expect(JSON.parse(readFileSync(epochPath(), 'utf8')).epoch).not.toBe('another');
    expect(checkEpoch()).toBe('same');
    expect(readState()).toEqual({ running: true });
  });

  it('starts nothing when the mark can’t be written', () => {
    desk.pause({});
    vi.spyOn(privatefs, 'writePrivateFile').mockImplementation(() => {
      throw new Error('disk full');
    });
    expect(desk.resume('desktop')).toMatchObject({ ok: false, text: expect.stringMatching(/^Nothing was done/) });
    expect(readState().running).toBe(false);
  });

  it('says on the page that the records were replaced', () => {
    writeFileSync(epochPath(), '{"epoch":"another","sent":7,"times":7}\n');
    checkEpoch();
    expect(desk.view()).toMatchObject({
      ...{ state: 'paused', recordsReplaced: NOW },
      status: expect.stringMatching(/^Quail's records were replaced on 28 December/),
    });
  });
});

describe('setup', () => {
  const onDisk = () => readConfig(configPath());
  const hosted = `[models]\nchat = "${HOSTED}"\n`;
  const outcome = (name: string) => desk.view().outcomes.find((o) => o.name === name);

  it('says whether mail is set up, so that the page asks for the account before the question about mail', () => {
    settings();
    expect(desk.view().mailSetUp).toBe(false);
    settings('[mail]\naddress = "me@example.com"\n');
    expect(desk.view().mailSetUp).toBe(true);
    expect(JSON.stringify(desk.view())).not.toContain('me@example.com');
  });

  it('sets all of an answer at once: the sources, what may go out and the starters', () => {
    settings(`# mine\n[models]\nassistant = "${HOSTED}"\n[share]\ncalendar = false\n`);
    standIn('reminder.add');
    standIn('event.add');
    const { asks, gives, ...rest } = outcome('day') as OutcomeView;
    expect(asks).toBe(`Tell me when to leave, what moved and what overlaps. Your calendar then goes to ${HOSTED}.`);
    expect(rest).toEqual({ name: 'day' });
    const travel = { from: ' Home,\nMain St 1 ', by: 'bike' as const };
    expect(desk.setUp('day', 'yes', 'desktop', travel, `${asks}\n${gives}`)).toMatchObject({ ok: true });
    expect(onDisk()).toMatchObject({
      sources: { calendar: true, reminders: true, mail: false },
      share: { calendar: true, mail: false },
      assistant: { on: true, travelFrom: 'Home, Main St 1', travelBy: 'bike' },
    });
    expect(readFileSync(configPath(), 'utf8')).toContain('# mine');
    expect(live().map(({ kind }) => kind)).toEqual(['todo.add', 'todo.done', 'reminder.add', 'event.add']);
    expect(outcome('day')).toMatchObject({ say: 'yes', missing: undefined });
  });

  it.each(['yes', 'here'] as const)('gives only the standing yeses whose sentences were read, with %s', (say) => {
    const before = readFileSync(configPath(), 'utf8');
    const gives = String(outcome('day')?.gives);
    const [one, other] = gives.split('\n');
    expect(one).toMatch(/^Add to-dos by itself, whatever led to it: up to 60 a day/);
    expect(other).toMatch(/^Tick off to-dos by itself/);
    const press = (said?: string) => desk.setUp('day', say, 'desktop', undefined, said);
    for (const said of [undefined, '', one, other, outcome('day')?.asks])
      expect(press(said)).toEqual({
        ...{ ok: false, text: `Read what you would allow now, then answer again: ${gives}`, said: gives },
      });
    expect(countIn('grants')).toBe(0);
    expect(readFileSync(configPath(), 'utf8')).toBe(before);
    expect(outcome('day')?.say).toBeUndefined();
    expect([press(gives), press(gives)]).toMatchObject([{ ok: true }, { ok: true }]);
    expect(all('SELECT said FROM grants ORDER BY id').map(({ said }) => said)).toEqual([one, other]);
    expect(outcome('day')).toMatchObject({ say, gives: undefined });
  });

  it('is answered at the Mac alone', () => {
    const before = readFileSync(configPath(), 'utf8');
    for (const on of ELSEWHERE)
      for (const say of ['yes', 'here', 'no'] as const)
        expect(desk.setUp('day', say, on)).toEqual({ ok: false, text: 'You can set this up in Quail on your Mac.' });
    expect(readFileSync(configPath(), 'utf8')).toBe(before);
    expect(countIn('grants')).toBe(0);
    expect(outcome('day')?.say).toBeUndefined();
  });

  it('lets nothing leave the Mac for an answer that didn’t say so', () => {
    const elsewhere = `[models]\nassistant = "${HOSTED}"\n`;
    settings(`${elsewhere}[share]\ncalendar = false\n`);
    expect(desk.setUp('day', 'here', 'desktop')).toMatchObject({ ok: false, said: outcome('day')?.gives });
    expect(setUp('day', 'here', 'desktop')).toMatchObject({ ok: true });
    expect(onDisk()).toMatchObject({ sources: { calendar: true }, share: { calendar: false } });
    expect(outcome('day')).toMatchObject({ say: 'here', missing: undefined });
  });

  it('sends nothing to a model that the question didn’t name', () => {
    const another = 'openrouter/openai/gpt-6';
    const withModel = (model: string) => `[models]\nassistant = "${model}"\n[share]\nmail = false\n`;
    settings(withModel(HOSTED));
    const read = outcome('mail')?.asks;
    settings(withModel(another));
    const now = outcome('mail')?.asks;
    expect(now).toContain(another);
    for (const said of [undefined, read])
      expect(desk.setUp('mail', 'yes', 'desktop', undefined, said)).toEqual({
        ...{ ok: false, text: `Read what you would allow now, then answer again: ${now}`, said: now },
      });
    expect(onDisk()).toMatchObject({ sources: { mail: false }, share: { mail: false } });
    expect(outcome('mail')?.say).toBeUndefined();
    expect(desk.setUp('mail', 'yes', 'desktop', undefined, now)).toMatchObject({ ok: true });
    expect(onDisk()).toMatchObject({ sources: { mail: true }, share: { mail: true } });
  });

  it('turns nothing on for an answer that is none of the three', () => {
    const before = readFileSync(configPath(), 'utf8');
    for (const say of ['Yes', 'later', undefined, true])
      expect(desk.setUp('day', say as never, 'desktop')).toEqual({
        ...{ ok: false, text: 'Answer it with yes, here or no.' },
      });
    expect(readFileSync(configPath(), 'utf8')).toBe(before);
    expect(countIn('grants')).toBe(0);
    expect(outcome('day')?.say).toBeUndefined();
  });

  it('asks nothing about where data goes with a model on this Mac, and so shares nothing', () => {
    expect(outcome('mail')?.asks).toBe('Draft answers to my mail.');
    desk.setUp('mail', 'yes', 'desktop');
    expect(onDisk()).toMatchObject({ sources: { mail: true }, share: { mail: false } });
    expect(outcome('mail')?.missing).toBeUndefined();
    settings(`[sources]\nmail = true\n[models]\nassistant = "${HOSTED}"\n`);
    expect(outcome('mail')?.missing).toBe(
      `Your mail may not go to ${HOSTED}. Allow it, or choose a model on this Mac.`,
    );
  });

  it('says when there is no model on this Mac', () => {
    desk = createDesk({ ...config, models: { ...config.models, chat: HOSTED } }, changed);
    settings(hosted);
    expect(desk.setUp('mail', 'here', 'desktop')).toEqual({
      ok: false,
      text: 'There is no model on this Mac to do it with. Choose one under Models.',
    });
    expect(onDisk().sources.mail).toBe(false);
  });

  it('remembers a no, and changes nothing for it', () => {
    const before = readFileSync(configPath(), 'utf8');
    expect(desk.setUp('mail', 'no', 'terminal')).toEqual({ ok: true, text: 'Quail leaves that alone.' });
    expect(outcome('mail')).toMatchObject({ say: 'no' });
    expect(outcome('mail')?.missing).toBeUndefined();
    expect(readFileSync(configPath(), 'utf8')).toBe(before);
  });

  it('is all or nothing', () => {
    standIn('mail.draft');
    const before = readFileSync(configPath(), 'utf8');
    expect(desk.setUp('mail', 'yes', 'desktop')).toEqual({ ok: false, text: 'Set up mail first: quail mail setup.' });
    exec(
      "CREATE TRIGGER half BEFORE INSERT ON grants WHEN new.kind = 'todo.done' BEGIN SELECT RAISE(ABORT, 'disk full'); END",
    );
    expect(setUp('day', 'yes', 'desktop')).toEqual({ ok: false, text: 'Nothing was done: disk full.' });
    exec('DROP TRIGGER half');
    vi.spyOn(privatefs, 'writePrivateFile').mockImplementationOnce(() => {
      throw new Error('disk full');
    });
    expect(setUp('day', 'yes', 'desktop')).toEqual({ ok: false, text: 'Nothing was done: disk full.' });
    expect(countIn('grants')).toBe(0);
    expect(readFileSync(configPath(), 'utf8')).toBe(before);
    expect(outcome('day')?.say).toBeUndefined();
  });

  it('gives a starter once, and leaves the wider one that is there', () => {
    const id = mayDo({ ...TODOS, perDay: 60 });
    expect(outcome('day')?.gives).toMatch(/^Tick off to-dos[^\n]*$/);
    setUp('day', 'yes', 'desktop');
    expect(live().find(({ kind }) => kind === 'todo.add')?.id).toBe(id);
    expect(countIn('grants')).toBe(2);
  });
});

describe('a question', () => {
  const ask = (o: Row = {}) =>
    insert('questions', {
      ...{ runner: 'missions', ref: 'm1', text: 'Which day?', choices: '["Tuesday","Friday"]', otherwise: 'Tuesday' },
      ...{ label: JSON.stringify(FROM_ANA), until: NOW + DAY, made: NOW, changed: NOW, ...o },
    });
  /** What whoever asked is given. */
  const answered = () => {
    const item = get("SELECT * FROM inbox WHERE kind = 'question.answered'");
    return { ...item, label: JSON.parse(String(item?.label)) } as Row & { label: unknown };
  };

  it('is on the page with whose words led to it, and takes one answer, from anywhere', () => {
    const id = ask();
    expect(desk.view().questions).toMatchObject([
      { id, text: 'Which day?', choices: ['Tuesday', 'Friday'], otherwise: 'Tuesday', until: NOW + DAY },
    ]);
    expect(desk.view().questions[0]?.because.join(' ')).toContain(ANA);
    expect(desk.reply(id, '  Not before May. ', 'phone')).toEqual({ ok: true, text: 'Quail has your answer.' });
    expect(get('SELECT state, answer, answered_on FROM questions')).toEqual({
      ...{ state: 'answered', answer: 'Not before May.', answered_on: 'phone' },
    });
    const item = answered();
    expect(item).toMatchObject({ source: 'quail', external: `question:${id}`, who: 'owner', body: 'Not before May.' });
    expect(item.label).toEqual(OWNER_SAID);
    expect(String(item.title)).not.toContain('Which day');
    expect(desk.reply(id, 'Tuesday', 'desktop')).toMatchObject({ ok: false });
    expect(desk.view().questions).toEqual([]);
    expect(inbox()).toEqual(['question.answered']);
  });

  // A model wrote the choices, after it had read a stranger's mail. To tap one is no way to make its words the owner's.
  it.each<[string, string, string, string]>([
    ['as it is', '["Tuesday","Friday"]', 'Friday', 'Friday'],
    ['with a space around it', '["Tuesday"," Friday "]', ' Friday ', 'Friday'],
    ['with what nobody can see', '["Tuesday","Fri\u200bday\u2028now"]', 'Fri\u200bday\u2028now', 'Fri day now'],
  ])('keeps whose words led to it for a choice, %s', (_, choices, tapped, body) => {
    const id = ask({ choices });
    expect(desk.reply(id, tapped, 'desktop')).toMatchObject({ ok: true });
    expect(answered()).toMatchObject({ who: null, body, label: joined(FROM_ANA, OWNER_SAID) });
    expect(get('SELECT answer FROM questions')?.answer).toBe(body);
  });

  it('that can’t be read vouches for no answer', () => {
    const id = ask({ choices: '{' });
    expect(desk.reply(id, 'Friday', 'desktop')).toMatchObject({ ok: true });
    expect(answered()).toMatchObject({ who: null, body: 'Friday', label: UNLABELLED });
  });

  it('takes no answer when its time is over, and no empty or endless one', () => {
    expect(desk.reply(ask({ until: NOW }), 'Friday', 'desktop')).toMatchObject({ ok: false });
    const id = ask();
    expect(desk.reply(id, '  ', 'desktop')).toEqual({ ok: false, text: 'Write an answer first.' });
    expect(desk.reply(id, 'x'.repeat(4001), 'desktop')).toMatchObject({ ok: false });
    expect(inbox()).toEqual([]);
  });
});

describe('a mission', () => {
  const UNTIL = NOW + 10 * DAY;
  const NEED: Need = {
    ...{ kind: 'mail.send', scope: `to:${ANA}`, from: [`mail:${ANA}`], mayTell: ['calendar'], perDay: 3 },
  };
  const NEEDS: Need[] = [NEED, { kind: 'todo.add', scope: 'todos', from: 'anyone', mayTell: [], perDay: 5 }];

  it('gets exactly what its plan shows, at the Mac alone, until it ends', () => {
    standIn('mail.send');
    mayDo({ perDay: 10, mayTell: ['mail'] }); // the owner's own, which it doesn't touch
    for (const on of ELSEWHERE) expect(desk.allowMission('m1', NEEDS, UNTIL, on)).toMatchObject({ ok: false });
    expect(countIn('grants')).toBe(1);
    expect(desk.allowMission('m1', NEEDS, UNTIL, 'desktop')).toMatchObject({ ok: true });
    expect(live().slice(1)).toMatchObject(NEEDS.map((need) => ({ ...need, mission: 'm1', expires: UNTIL })));
    expect(desk.view().grants.map(({ mission }) => mission)).toEqual([undefined, 'm1', 'm1']);
    expect(desk.allowMission('m1', [{ ...NEED, perDay: 1 }], UNTIL, 'desktop')).toMatchObject({ ok: true });
    expect(live().filter((g) => g.mission && g.kind === 'mail.send')).toMatchObject([{ perDay: 1 }]);
  });

  it.each<[string, Partial<Need>, boolean]>([
    ['goes on when the new plan allows as much', { perDay: 4 }, true],
    ['asks when the new plan allows less', { perDay: 1 }, false],
    ['asks when fewer people’s words may lead to it', { from: [] }, false],
    ['asks when it may tell less', { mayTell: [] }, false],
  ])('has what an earlier plan held: it %s', async (_, other, goesOn) => {
    const act = standIn('mail.send');
    desk.allowMission('m1', [NEED], UNTIL, 'desktop');
    const by = { state: 'held', due: NOW + MINUTE, by: 'grant', grant: live()[0].id } as const;
    const waits = propose(mail(), { ...by, mission: 'm1', origin: 'mission' });
    desk.allowMission('m1', [{ ...NEED, ...other }], UNTIL, 'desktop');
    expect(await desk.sendNow(waits.id, 'desktop')).toMatchObject({ ok: goesOn });
    expect(stateOf(waits.id)).toBe(goesOn ? 'done' : 'waiting');
    expect(act.did).toHaveLength(goesOn ? 1 : 0);
  });

  it('gets nothing without its name: that would be a standing yes for all', () => {
    standIn('mail.send');
    for (const mission of ['', undefined, null])
      expect(desk.allowMission(mission as never, NEEDS, UNTIL, 'desktop')).toMatchObject({ ok: false });
    expect(countIn('grants')).toBe(0);
  });

  it.each<[string, object, number?]>([
    ['a kind that is always asked about', { kind: 'mail.sendFiles' }],
    ['a kind nobody knows', { kind: 'bank.pay' }],
    ['a kind that nothing does yet', { kind: 'message.send', scope: 'chat:ana', from: [] }],
    ['anybody’s words for a mail', { from: 'anyone' }],
    ['a web page’s words for a mail', { from: ['site:evil.example'] }],
    ['telling what no standing yes tells', { mayTell: ['mail'] }],
    ['telling something with a to-do', { kind: 'todo.done', scope: 'todos', from: 'anyone' }],
    ['more a day than quail does of it', { perDay: 1000 }],
    ['none a day', { perDay: 0 }],
    ['the same place twice', { ...NEEDS[1] }],
    ['a time that is over', {}, NOW],
  ])('gets nothing at all when the plan asks for %s', (_, other, until = UNTIL) => {
    standIn('mail.send');
    standIn('mail.sendFiles');
    expect(desk.allowMission('m1', [NEEDS[1], { ...NEED, ...other }] as never, until, 'desktop')).toMatchObject({
      ok: false,
    });
    expect(countIn('grants')).toBe(0);
  });

  it('gets nothing when the transaction it is part of fails, which it hears of', () => {
    standIn('mail.send');
    exec(
      "CREATE TRIGGER half BEFORE INSERT ON grants WHEN new.kind = 'todo.add' BEGIN SELECT RAISE(ABORT, 'disk full'); END",
    );
    const approve = () =>
      inTransaction(() => {
        store.putStateRow('plan', 'approved', NOW);
        desk.allowMission('m1', NEEDS, UNTIL, 'desktop');
      });
    expect(approve).toThrow('disk full');
    expect(countIn('grants')).toBe(0);
    expect(countIn('assistant_state', "name = 'plan'")).toBe(0);
  });

  /** All that a mission can leave behind, and the same of another. */
  function ofMission(mission: string) {
    const grant = mayDo({ mission });
    const about = { mission, origin: 'mission' } as const;
    const card = propose(mail(`Card ${mission}`), about);
    const waits = propose(mail(`Held ${mission}`), { ...about, state: 'held', due: NOW + MINUTE, by: 'grant', grant });
    const own = { runner: 'missions', ref: mission, until: UNTIL, made: NOW, changed: NOW };
    const question = insert('questions', { ...own, text: 'Which day?', label: JSON.stringify(OWNER_SAID) });
    const wait = insert('waits', { ...own, match: '{}', since: 0 });
    return () => [
      get('SELECT ended IS NULL AS live FROM grants WHERE id = :id', { id: grant })?.live,
      ...[stateOf(card.id), stateOf(waits.id)],
      get('SELECT state FROM questions WHERE id = :id', { id: question })?.state,
      get('SELECT state FROM waits WHERE id = :id', { id: wait })?.state,
    ];
  }

  it('ends with all that is its own, and nothing else', () => {
    standIn('mail.send');
    const [one, other] = [ofMission('m1'), ofMission('m2')];
    desk.endMission('m1', 'The mission is done.');
    expect(one()).toEqual([0, 'expired', 'expired', 'lapsed', 'dropped']);
    expect(other()).toEqual([1, 'waiting', 'held', 'open', 'open']);
    expect(get('SELECT ended_why AS why FROM grants WHERE ended IS NOT NULL')?.why).toBe('The mission is done.');
    expect(all("SELECT why FROM effects WHERE state = 'expired'").map(({ why }) => why)).toEqual([
      'The mission is done.',
      'The mission is done.',
    ]);
    expect(changed).toHaveBeenCalled();
  });

  it('ends whole or not at all', () => {
    standIn('mail.send');
    const one = ofMission('m1');
    exec("CREATE TRIGGER stuck BEFORE UPDATE ON waits BEGIN SELECT RAISE(ABORT, 'disk full'); END");
    expect(() => desk.endMission('m1', 'Done.')).toThrow('disk full');
    expect(one()).toEqual([1, 'waiting', 'held', 'open', 'open']);
  });

  it('ends in the middle of a write: what goes out ends by itself, and nothing follows it', async () => {
    const act = standIn('mail.send');
    const grant = mayDo({ mission: 'm1' });
    const about = { mission: 'm1', origin: 'mission' } as const;
    const goesOut = propose(mail('Now.'), about);
    const next = propose(mail('Next.'), { ...about, state: 'held', due: NOW, by: 'grant', grant });
    act.onAct = () => desk.endMission('m1', 'You stopped the mission.');
    expect(await yes(goesOut)).toMatchObject({ ok: true });
    expect(stateOf(goesOut.id)).toBe('done');
    expect(stateOf(next.id)).toBe('expired');
    expect(await desk.sendNow(next.id, 'desktop')).toMatchObject({ ok: false });
    expect(act.did.map((e) => e.args.text)).toEqual(['Now.']);
  });
});

describe('the page', () => {
  it('counts up when anything changed, in this quail or its settings, and not else', async () => {
    const first = desk.view().rev;
    expect(first).toBeGreaterThanOrEqual(NOW);
    expect(desk.view().rev).toBe(first);
    propose(todo());
    const second = desk.view().rev;
    expect(second).toBeGreaterThan(first);
    settings('[share]\nmail = true\n');
    expect(desk.view().rev).toBeGreaterThan(second);
  });

  it('counts up when only the receipts changed, which the view doesn’t have', async () => {
    const card = propose(todo());
    await yes(card);
    const first = desk.view();
    exec(`UPDATE effects SET state = 'undone' WHERE id = ${card.id}`);
    const second = desk.view();
    expect(second).toEqual({ ...first, rev: second.rev });
    expect(second.rev).toBeGreaterThan(first.rev);
  });

  it('counts up when only the time changed what it shows', () => {
    const card = propose(todo());
    insert('spending', { at: NOW, what: 'run', model: HOSTED, usd: 0.25 });
    const first = desk.view();
    later(1000);
    expect(desk.view().rev).toBe(first.rev);
    later(DAY);
    const second = desk.view(); // it is another day
    expect([first.spending.today, second.spending.today]).toEqual([0.25, 0]);
    expect(second.rev).toBeGreaterThan(first.rev);
    later(7 * DAY);
    const third = desk.view(); // nobody took the card back, and there is no yes to it any more
    expect(stateOf(card.id)).toBe('waiting');
    expect([second.waiting.length, third.waiting.length]).toEqual([1, 0]);
    expect(third.rev).toBeGreaterThan(second.rev);
  });

  it('reads the rules once for all it shows, by the checkout it looks up, and never when there is nothing to ask about', () => {
    standIn('mail.send');
    // Reading a project's saved rules looks its checkout up (projectKey → knownCheckout); it no longer spawns git.
    const checkoutLookups = (look: () => unknown) => {
      const spy = vi.spyOn(checkoutMod, 'knownCheckout');
      spy.mockClear();
      look();
      const n = spy.mock.calls.length;
      spy.mockRestore();
      return n;
    };
    expect(checkoutLookups(() => desk.view())).toBe(0);
    propose(todo());
    desk.view(); // the first one also asks which folder is the project's, which quail keeps
    const once = checkoutLookups(() => desk.view());
    expect(once).toBeGreaterThan(0);
    for (const n of [1, 2, 3]) propose(todo(`More ${n}`));
    for (const ago of [2, 1, 1]) saidYes(mail(`Yes ${count}.`), NOW - ago * DAY);
    expect(desk.view().offers).toHaveLength(1);
    expect(checkoutLookups(() => desk.view())).toBe(once);
    expect(checkoutLookups(() => desk.receipts({}))).toBe(once);
  });

  it('is there though a tool breaks on a card, which can still be turned down or stopped', async () => {
    standIn('mail.send');
    const done = saidYes(mail('Done.', BOB), NOW);
    const [waits, card] = [held(mail('Held.'), mayDo()), propose(mail())];
    vi.spyOn(effectTool('mail') as Required<ToolDef>, 'effect').mockImplementation(() => {
      throw new Error('boom');
    });
    expect(seenIn(card.id)).toMatchObject({
      ...{ can: ['answer', 'change'], noOffer: "Quail can't look at this again now." },
    });
    expect(seenIn(waits.id, 'held')).toMatchObject({ can: ['takeBack', 'sendNow'] });
    expect(desk.receipts({ ids: [done, waits.id, card.id] })).toHaveLength(3);
    expect(await yes(card)).toEqual({ ok: false, text: 'Nothing was done: boom.' });
    expect(await no(card)).toMatchObject({ ok: true });
    expect(await desk.takeBack(waits.id, 'desktop')).toMatchObject({ ok: true });
  });

  it('says how the assistant is', () => {
    const page = () => desk.view();
    expect(page()).toMatchObject({ on: true, state: 'starting' });
    mkdirSync(dirname(keeperLockPath()), { recursive: true });
    const lock = takeLock(keeperLockPath(), 0);
    expect(page()).toMatchObject({ state: 'working', status: 'Working.' });
    settings('[sources]\nmail = true\n');
    insert('sources', { name: 'mail', state: 'ok', looked: NOW - 2 * MINUTE, changed: NOW });
    expect(page().status).toBe('Working. Quail last looked at your mail 2 minutes ago.');
    insert('jobs', { runner: 'recall', due: NOW, state: 'running', made: NOW, changed: NOW });
    expect(page().status).toBe('Working on something now.');
    lock?.release();
    desk = createDesk(config, changed, () => 'elsewhere');
    expect(page()).toMatchObject({ state: 'elsewhere', status: 'Another quail on this Mac is doing the work.' });
    writeFileSync(configPath(), '');
    expect(page()).toMatchObject({ on: false, state: 'off', status: 'Off.' });
  });

  it('shows the sources as they are, and what is missing for what the owner wanted', () => {
    standIn('mail.send');
    desk.setUp('mail', 'yes', 'desktop');
    expect(desk.view().outcomes.find(({ name }) => name === 'mail')?.missing).toBeUndefined();
    insert('sources', { name: 'mail', state: 'denied', said: 'The password is no longer right.', changed: NOW });
    const view = desk.view();
    expect(view.sources.find(({ name }) => name === 'mail')).toEqual({
      ...{ name: 'mail', label: 'Mail', on: true, state: 'denied', said: 'The password is no longer right.' },
      ...{ looked: undefined, shared: [{ kind: 'mail', on: false }] },
    });
    expect(view.outcomes.find(({ name }) => name === 'mail')?.missing).toBe('The password is no longer right.');
  });

  it('shows what today cost, and how much of it nobody could say', () => {
    const spent = (at: number, usd: number | null, what = 'run') =>
      insert('spending', { at, what, model: HOSTED, usd });
    spent(NOW - DAY, 5);
    spent(NOW, 0.25);
    spent(NOW, 0.5);
    spent(NOW, null);
    // A talk has a limit of its own, and takes nothing from the one shown here.
    spent(NOW, 2, 'live');
    spent(NOW, null, 'live');
    expect(desk.view().spending).toEqual({ today: 0.75, unknown: 1, most: 3 });
  });

  it('shows a card that can’t be read, with nothing to press, and never does it', async () => {
    const card = propose(todo());
    exec('DROP TRIGGER IF EXISTS effects_frozen');
    exec("DROP TRIGGER IF EXISTS effects_state; UPDATE effects SET shown = '{'");
    expect(seenIn(card.id, 'waiting')).toMatchObject({
      can: [],
      digest: '',
      shown: { title: "Quail can't read this entry." },
    });
    expect(await yes(card)).toEqual({ ok: false, text: "Quail can't read this entry." });
    expect(listTodos()).toEqual([]);
  });

  it('warns on a card for somebody quail has seen no mail with', () => {
    standIn('mail.send');
    const card = propose(mail());
    expect(seenIn(card.id)?.heed).toBe('Quail has seen no mail between you and this address.');
    noteWritten([{ address: ANA }], NOW);
    expect(seenIn(card.id)?.heed).toBeUndefined();
  });

  const EVE = 'eve@evil.example';
  const MAIL = { from: EVE, to: [], cc: [], messageId: 'm@evil.example', references: [], files: [] };
  const inMail = (o: { kind: string; who?: NewItem['who']; data: Json }) =>
    store.addToInbox({ external: 'x', source: 'mail', at: NOW, title: 'Hi', label: FROM_A_PAGE, ...o }, NOW);

  // Whoever writes a mail writes all of this too, so none of it may quiet the word of care about where an answer goes.
  it.each<[string, { [name: string]: Json }, string?]>([
    ['the name', { name: ANA }],
    ['the Message-ID', { messageId: ANA, references: [ANA], inReplyTo: ANA }],
    ['a file', { files: [{ name: ANA, type: 'text/plain', bytes: 1 }] }],
    ['those it went to as well', { to: [ANA], cc: [ANA] }],
    ['the Message-ID that the owner’s answer names', { to: [EVE], inReplyTo: ANA, references: [ANA] }, 'mail.sent'],
  ])('warns when a stranger’s mail has the address only in %s', (_, data, kind = 'mail.new') => {
    standIn('mail.send');
    inMail({ kind, data: { ...MAIL, ...data } });
    expect(seenIn(propose(mail()).id)?.heed).toBe('Quail has seen no mail between you and this address.');
  });

  it.each<[string, Parameters<typeof inMail>[0]]>([
    ['a mail from them', { kind: 'mail.new', data: { ...MAIL, from: 'Ana@Example.com' } }],
    ['one from before', { kind: 'mail.old', data: { ...MAIL, from: ANA } }],
    ['one that is proven to be theirs', { kind: 'mail.new', who: `mail:${ANA}`, data: { ...MAIL, from: EVE } }],
    ['one the owner sent them', { kind: 'mail.sent', who: 'owner', data: { to: ['Ana@example.com'], cc: [] } }],
    ['one of which they got a copy', { kind: 'mail.sent', who: 'owner', data: { to: [BOB], cc: [ANA] } }],
  ])('doesn’t warn when quail has seen %s', (_, item) => {
    standIn('mail.send');
    exec(
      "INSERT INTO inbox (source, external, rev, kind, at, got, title, data, label) VALUES ('mail', 'a', '', 'mail.new', 0, 0, '', '{', '{}')",
    );
    inMail(item);
    expect(seenIn(propose(mail()).id)?.heed).toBeUndefined();
  });

  it('has no such word for a message, which is no mail', () => {
    const about = { kind: 'message.send', scope: `chat:${ANA}`, recipients: [ANA] };
    const from = { model: 'local/ornith', origin: 'initiative', control: OWNER_SAID, content: OWNER_SAID } as const;
    const { id } = store.proposeRow(
      { ...about, shown: { title: 'Send Ana a message', rows: [] } },
      { ...from, ...mail(), key: 'message', cause: 'job:message', state: 'waiting' },
    );
    expect(seenIn(id)?.heed).toBeUndefined();
  });

  it('finds receipts by what they say, the newest first', async () => {
    for (const text of ['Buy 100% juice', 'Buy milk', 'Call Ana']) await yes(propose(todo(text)));
    const waiting = propose(todo('Buy wine'));
    const found = (o: Parameters<Desk['receipts']>[0]) => desk.receipts(o).map(({ shown }) => shown.title);
    expect(found({})).toHaveLength(3);
    expect(found({ find: 'buy' })).toEqual([expect.stringContaining('milk'), expect.stringContaining('juice')]);
    expect(found({ find: '0%' })).toHaveLength(1);
    expect(found({ find: '%' })).toHaveLength(1);
    expect(found({ before: 2 })).toHaveLength(1);
    expect(desk.receipts({ ids: [waiting.id, 1] }).map(({ id }) => id)).toEqual([waiting.id, 1]);
    expect(desk.receipts({ ids: [1] })[0]?.decided).toBe('You, on the Mac');
  });
});

describe('records that were replaced', () => {
  /** Puts an older copy in the place of the database, which nobody in this quail has compared with its mark yet. */
  function putBackAnOlderCopy() {
    const older = join(realTempDir('desk-older'), 'quail.db');
    closeDb();
    copyFileSync(String(process.env.QUAIL_DB), older);
    vi.stubEnv('QUAIL_DB', older);
    writeFileSync(epochPath(), '{"epoch":"another","sent":7,"times":7}\n');
  }

  // What they allowed before may have been ended since that copy, so nothing may be built on it.
  it.each<[string, (card: EffectRow, before: number) => unknown, string[]]>([
    ['with a card', (card) => yes(card, { fromNowOn: true }), ['todo.add']],
    ['by a starter', () => allow({ starter: 'todos' }), ['todo.add', 'todo.done']],
    ['by keeping one', (_, before) => desk.renew(before, 'desktop'), []],
    ['in setup', () => setUp('day', 'yes', 'desktop'), ['todo.add', 'todo.done']],
    ['with a plan', () => desk.allowMission('m1', [{ ...TODOS, perDay: 5 }], NOW + DAY, 'desktop'), ['todo.add']],
  ])('end all that was allowed before anything new is, %s', async (_, press, given) => {
    standIn('mail.send');
    const before = mayDo({ expires: NOW + DAY });
    const card = propose(todo());
    putBackAnOlderCopy();
    await press(card, before);
    expect(get('SELECT ended_why AS why FROM grants WHERE id = :id', { id: before })?.why).toMatch(/were replaced/);
    expect(live().map(({ kind }) => kind)).toEqual(given);
    expect(readState().running).toBe(false);
  });
});

describe('after a start', () => {
  it('looks after what a quail left when it died', async () => {
    standIn('mail.send');
    const { id } = propose(mail(), BY_OWNER as Partial<store.NewEffect>);
    exec(`UPDATE effects SET state = 'sending', changed = ${NOW - DAY} WHERE id = ${id}`);
    expect(await settleAfterStart(NOW)).toEqual({ changed: true, isLeft: false });
    expect(stateOf(id)).toBe('failed');
    expect(await settleAfterStart(NOW)).toEqual({ changed: false, isLeft: false });
  });

  it('says that an act is left, for one it is too early to tell about', async () => {
    standIn('mail.send');
    const { id } = propose(mail(), BY_OWNER as Partial<store.NewEffect>);
    exec(`UPDATE effects SET state = 'sending', changed = ${NOW - MINUTE} WHERE id = ${id}`);
    expect(await settleAfterStart(NOW)).toEqual({ changed: false, isLeft: true });
    expect(stateOf(id)).toBe('sending');
  });
});
