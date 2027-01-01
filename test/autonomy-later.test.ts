import type * as ChildProcess from 'node:child_process';
import { EventEmitter } from 'node:events';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createActions } from '../src/autonomy/actions';
import { createDesk, type Desk } from '../src/autonomy/desk';
import type { Json } from '../src/autonomy/digest';
import type { EffectDraft, EffectRow } from '../src/autonomy/effect';
import { checkEpochOnce } from '../src/autonomy/epoch';
import { OWNER_SAID } from '../src/autonomy/label';
import { NUMBERS } from '../src/autonomy/numbers';
import { runEffect } from '../src/autonomy/run';
import { readConfig } from '../src/config';
import { goesOut } from '../src/interaction/assistantcard';
import { createKeeper } from '../src/keeper/keeper';
import type { Keeper } from '../src/keeper/types';
import { passwordText } from '../src/mail/account';
import { configPath, mailPasswordPath } from '../src/paths';
import { writePrivateFile } from '../src/privatefs';
import { addGrant, addToInbox, proposeRow, readEffect, startRunning, stopRunning } from '../src/store/assistant';
import { closeDb, getDb } from '../src/store/db';
import { assistantTool } from '../src/tools/assistant/assistant';
import { mailTool } from '../src/tools/assistant/mail';
import { parseArgs, type ToolContext, type ToolDef } from '../src/tools/registry';
import { countdown } from '../web/src/assistant';
import { type FakeParts, fakeParts } from './fakes/keeper-parts';
import { startMailServer } from './fakes/mail-server';
import { noStandIns, standIn } from './fakes/performers';
import { realTempDir, stubHome } from './helpers';

/*
 * A mail at a set time, from the tool's call to the mail server: the time on the card is the one it goes out at,
 * whatever became of the Mac, the thread or the files by then, it goes once or not at all, and the owner hears of it
 * when it doesn't. A time that can't be meant is refused, and never taken for "now".
 */

vi.mock('../src/autonomy/perform', async (real) => (await import('./fakes/performers')).withStandIns(await real()));
vi.mock('node:child_process', async (original) => {
  const own = await original<typeof ChildProcess>();
  const spawn = (file: string, ...rest: unknown[]) =>
    file === '/usr/bin/caffeinate'
      ? (Object.assign(new EventEmitter(), { kill: () => true, unref: () => {} }) as never)
      : (own.spawn as (...a: unknown[]) => unknown)(file, ...rest);
  return { ...own, spawn };
});

// Some go through minutes of the keeper's time a pass at a time, beside a mail server on this Mac.
vi.setConfig({ testTimeout: 20_000 });

const SECOND = 1000;
const MINUTE = 60 * SECOND;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const A_PASS = 16 * SECOND;
const ANA = 'ana@example.com';
const OWN = 'me@example.com';
const THREAD = 'lunch-1@example.com';
const ZURICH = 'Europe/Zurich';

/** 14:22 on Monday 28 December in Zurich, and the eight o'clock after it. */
const NOW = Date.UTC(2026, 11, 28, 13, 22);
const AT = Date.UTC(2026, 11, 29, 7);
const TOMORROW = '2026-12-29 08:00';
const SAID = `Tuesday 29 December 2026, 08:00 (${ZURICH})`;
const IS_OVER = 'Its time has passed. Say yes and it goes now.';

let server: Awaited<ReturnType<typeof startMailServer>>;
let desk: Desk;
let dir: string;
let keepers: { keeper: Keeper; parts: FakeParts }[] = [];

function settings({ on = true, source = false, more = '' } = {}): void {
  mkdirSync(dirname(configPath()), { recursive: true });
  const { address, imap, smtp } = server.account;
  const host = (h: { host: string; port: number }) => `${h.host}:${h.port}`;
  const mail = `[mail]\naddress = "${address}"\nimap = "${host(imap)}"\nsmtp = "${host(smtp)}"\n`;
  writeFileSync(configPath(), `[assistant]\non = ${on}\n\n[sources]\nmail = ${source}\n\n${mail}${more}`);
}

beforeEach(async () => {
  dir = realTempDir('later');
  stubHome(join(dir, 'home'));
  vi.stubEnv('TZ', ZURICH);
  vi.stubEnv('QUAIL_DB', join(dir, 'quail.db'));
  vi.stubEnv('QUAIL_DATA_DIR', join(dir, 'data'));
  vi.stubEnv('QUAIL_STATE_DIR', join(dir, 'state'));
  vi.useFakeTimers({ toFake: ['Date'], now: NOW });
  server = await startMailServer();
  settings();
  writePrivateFile(mailPasswordPath(), passwordText(server.account, server.password));
  startRunning(NOW);
  checkEpochOnce();
  desk = createDesk(readConfig(configPath()), () => {});
  keepers = [];
});
afterEach(async () => {
  for (const { keeper } of keepers) await keeper.stop();
  noStandIns();
  closeDb();
  await server.close();
  rmSync(mailPasswordPath(), { force: true });
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

// What a call makes

type Args = Record<string, Json>;
const mail = (over: Args = {}): Args => ({
  ...{ action: 'send', to: ANA, subject: 'Keys', text: 'Under the mat.', at: TOMORROW },
  ...over,
});
const reply = (over: Args = {}): Args => ({ action: 'send', thread: THREAD, text: 'At one.', at: TOMORROW, ...over });

const context = () => ({ config: readConfig(configPath()) }) as ToolContext;
function parsed(tool: ToolDef, args: Args): Record<string, unknown> {
  const made = parseArgs(tool, { ...args });
  if (!made.ok) throw new Error(made.error);
  return made.args;
}
const made = (args: Args, tool = mailTool as unknown as ToolDef) =>
  tool.effect?.(parsed(tool, args) as never, context()) as EffectDraft | { problem: string };
const cardOf = (args: Args = mail(), tool?: ToolDef) => made(args, tool) as EffectDraft;
/** Why there is no such act: the tool's problem with the call, or what it refuses by the clock and the settings. */
async function against(args: Args, tool = mailTool as unknown as ToolDef): Promise<string | undefined> {
  const draft = made(args, tool);
  if ('problem' in draft) return draft.problem;
  return (await tool.refusal?.(parsed(tool, args) as never, context()))?.output;
}

let causes = 0;
/** The card of a call, as a background run writes it. */
function propose(args: Args = mail(), over: Partial<Parameters<typeof proposeRow>[1]> = {}): EffectRow {
  const draft = cardOf(args);
  causes++;
  return proposeRow(
    draft,
    {
      ...{ tool: 'mail', args: draft.args ?? args, key: `${causes}`.padEnd(40, 'f'), cause: `job:${causes}` },
      ...{ control: OWNER_SAID, content: OWNER_SAID, model: 'local/ornith', origin: 'mission', state: 'waiting' },
      ...over,
    } as Parameters<typeof proposeRow>[1],
    Date.now(),
  );
}
const rowNow = ({ id }: { id: number }) => readEffect(id) as EffectRow;
/** A yes to the card as it is now. */
function yes({ id }: { id: number }, edit?: Args) {
  const { digest, why } = rowNow({ id });
  return desk.answer(id, digest, { answer: 'yes', why: why ?? undefined, ...(edit && { edit }) }, 'desktop');
}
/** A mail the owner has said yes to the evening before. */
async function planned(args?: Args): Promise<EffectRow> {
  const card = propose(args);
  expect(await yes(card)).toMatchObject({ ok: true });
  expect(rowNow(card)).toMatchObject({ state: 'held', due: AT, notBefore: AT });
  return card;
}
const newest = () => readEffect(Number(getDb().prepare('SELECT max(id) AS id FROM effects').get()?.id)) as EffectRow;

// What comes in

let uids = 0;
function arrives(id = THREAD, got = Date.now() - 10 * MINUTE): void {
  const references = id === THREAD ? [] : [THREAD];
  const data = { uid: ++uids, validity: 1, from: ANA, to: [OWN], cc: [], messageId: id, references };
  addToInbox(
    {
      ...{ source: 'mail', external: `in:${id}`, kind: 'mail.new', at: got, who: `mail:${ANA}`, thread: THREAD },
      ...{ title: 'Lunch', body: 'At one?', data: { ...data, files: [], proven: true } as never },
      label: { writers: [`mail:${ANA}`], holds: { mail: [ANA, OWN] } },
    },
    got,
  );
}
/** What the mail source says of itself: when it last looked, and how that went. */
const source = (state: string, looked: number | null) =>
  getDb()
    .prepare("INSERT OR REPLACE INTO sources (name, state, looked, changed) VALUES ('mail', ?, ?, ?)")
    .run(state, looked, Date.now());

// The keeper, whose clock is the Mac's

const setClock = (ms: number) => vi.setSystemTime(ms);
function partsAt(ms: number): FakeParts {
  setClock(ms);
  const parts = fakeParts({ start: ms });
  const { advance } = parts.clock;
  // The desk and the tools ask the Mac's own clock, so it goes along a pass at a time.
  parts.clock.advance = async (left) => {
    for (let rest = left; rest > 0; rest -= SECOND) {
      await advance(Math.min(rest, SECOND));
      setClock(parts.now());
    }
    if (left === 0) await advance(0);
  };
  return parts;
}
async function keepAt(ms: number): Promise<FakeParts> {
  const parts = partsAt(ms);
  const keeper = createKeeper(readConfig(configPath()), parts);
  keepers.push({ keeper, parts });
  keeper.start();
  await parts.clock.advance(0);
  return parts;
}
/** Lets this much time pass, and an act that began in it come to its end at the mail server. */
async function pass(parts: FakeParts, ms: number): Promise<void> {
  await parts.clock.advance(ms);
  await vi.waitFor(
    () => expect(getDb().prepare("SELECT 1 FROM effects WHERE state = 'sending'").get()).toBeUndefined(),
    { timeout: 10_000, interval: 10 },
  );
  await new Promise((resolve) => setImmediate(resolve));
  await parts.clock.advance(SECOND);
}
async function sleepTo(parts: FakeParts, ms: number): Promise<void> {
  parts.shifted += ms - parts.now();
  setClock(parts.now());
  await parts.clock.advance(SECOND);
}
const stopAll = async () => {
  for (const { keeper } of keepers.splice(0)) await keeper.stop();
};
const asksAgain = ({ id }: { id: number }) => ({
  ...{ what: 'failed', effect: id, how: 'again', title: `Send a mail to ${ANA}` },
});
const isLate = ({ id }: { id: number }) => ({ ...asksAgain({ id }), how: 'late' });
const sent = () => server.box.box('Sent')?.mails.length;

describe('the card of a mail at a set time', () => {
  it.each([
    ['mail', mailTool, mail()],
    ['assistant', assistantTool, mail({ action: 'mail' })],
  ])('of the tool %s has the time and the zone on it, and the moment in its row', async (_, tool, args) => {
    const draft = cardOf(args, tool as unknown as ToolDef);
    expect(draft.shown.rows.at(-1)).toEqual({ label: 'Goes out', value: SAID });
    expect(draft).toMatchObject({ notBefore: AT, args: { action: 'send', at: `${TOMORROW} ${ZURICH}` } });
    expect(await against(args, tool as unknown as ToolDef)).toBeUndefined();
  });

  it('is the same from the arguments its row keeps, in whatever zone the Mac is then', () => {
    const draft = cardOf();
    vi.stubEnv('TZ', 'America/New_York');
    expect(cardOf(draft.args as Args)).toEqual(draft);
    expect(cardOf()).toMatchObject({ notBefore: AT + 6 * HOUR });
  });

  it('has no time when the call gives none, or a blank one', () => {
    for (const at of [undefined, '', '  ']) {
      const { at: _, ...args } = mail();
      const draft = cardOf(at === undefined ? args : { ...args, at });
      expect(draft).not.toHaveProperty('notBefore');
      expect(draft.args).not.toHaveProperty('at');
      expect(draft.shown.rows.map(({ label }) => label)).toEqual(['To', 'Subject']);
    }
  });

  it('takes the ways a small model writes a time', () => {
    for (const at of ['2026-12-29T08:00', '2026-12-29 8:00', ' 2026-12-29 08:00:00 '])
      expect(cardOf(mail({ at }))).toEqual(cardOf());
  });

  it.each<[string, string, string | RegExp]>([
    [
      'one that has passed',
      '2026-12-28 08:00',
      /^Monday 28 December 2026, 08:00 \(.*\) has passed.* Give a later time/,
    ],
    ['this very minute', '2026-12-28 14:22', /has passed/],
    ['one over 60 days ahead', '2027-03-01 08:00', /at most 60 days ahead/],
    ['a far one', '9999-12-31 08:00', /at most 60 days ahead/],
    ['words', 'tomorrow at eight', /^Quail can't read "tomorrow at eight" as a time\. Write at as YYYY-MM-DD HH:MM/],
    ['a time without its day', '08:00', /^Quail can't read/],
    ['a day without its time', '2026-12-29', /^Quail can't read/],
    ['seconds', '2026-12-29 08:00:30', /^Quail can't read/],
    ['a zone there is not', '2026-12-29 08:00 Europe/Nowhere', /^Quail can't read/],
    ['a day that is none', '2027-02-30 08:00', /doesn't exist/],
    ['an hour that is none', '2026-12-29 25:00', /doesn't exist/],
  ])('is refused for %s', async (_, at, said) => {
    expect(await against(mail({ at }))).toMatch(said);
    expect(await against(mail({ action: 'mail', at }), assistantTool as unknown as ToolDef)).toMatch(said);
  });

  it('is refused for a time the clocks skip, and for one they show twice', async () => {
    setClock(Date.UTC(2027, 2, 20));
    expect(await against(mail({ at: '2027-03-28 02:30' }))).toMatch(/doesn't exist: the clocks go forward/);
    expect(cardOf(mail({ at: '2027-03-28 03:00' })).notBefore).toBe(Date.UTC(2027, 2, 28, 1));
    setClock(Date.UTC(2027, 9, 20));
    expect(await against(mail({ at: '2027-10-31 02:30' }))).toMatch(/comes twice, because the clocks go back/);
    expect(cardOf(mail({ at: '2027-10-31 03:00' })).notBefore).toBe(Date.UTC(2027, 9, 31, 2));
  });

  it('is refused for what is done at once, and never does it now in its place', () => {
    arrives();
    const { id } = getDb().prepare('SELECT id FROM inbox').get() as { id: number };
    for (const args of [
      { ...mail(), action: 'draft' },
      { action: 'archive', ids: [id], at: TOMORROW },
    ] as Args[])
      expect(made(args)).toEqual({ problem: expect.stringMatching(/^at is only for action=send/) });
  });

  it('is refused while the assistant is off, since nobody would send it', async () => {
    settings({ on: false });
    expect(await against(mail())).toBe('Quail can only send later while the assistant is on. Turn it on first.');
    const { at: _, ...atOnce } = mail();
    expect(await against(atOnce)).toBeUndefined();
  });
});

describe('a mail the owner said yes to for a time', () => {
  it('stands there until then and goes out at it, once', async () => {
    const card = propose();
    expect(await yes(card)).toEqual({ ok: true, text: 'It goes out at 08:00 on 29 December.' });
    expect(desk.view().held).toMatchObject([{ id: card.id, due: AT, can: expect.arrayContaining(['takeBack']) }]);
    const parts = await keepAt(AT - 5 * MINUTE);
    await pass(parts, 4 * MINUTE + 50 * SECOND);
    expect(sent()).toBe(0);
    await pass(parts, A_PASS + 10 * SECOND);
    expect(rowNow(card).state).toBe('done');
    await pass(parts, 5 * MINUTE);
    expect(sent()).toBe(1);
    expect(parts.notices).toEqual([]);
  });

  it('goes out some two minutes after the Mac woke, when it slept over the time for 20 minutes', async () => {
    const card = await planned();
    const parts = await keepAt(AT - 10 * MINUTE);
    await sleepTo(parts, AT + 20 * MINUTE);
    await pass(parts, MINUTE);
    expect(sent()).toBe(0);
    await pass(parts, MINUTE + A_PASS);
    expect(rowNow(card).state).toBe('done');
    expect(sent()).toBe(1);
  });

  it('goes out some two minutes after a start, and is asked about again when that is too late', async () => {
    const early = await planned();
    const parts = await keepAt(AT + NUMBERS.setLateMs - 10 * MINUTE);
    await pass(parts, MINUTE);
    expect(sent()).toBe(0);
    await pass(parts, 2 * MINUTE);
    expect(rowNow(early).state).toBe('done');
    await stopAll();

    setClock(NOW);
    const late = await planned(mail({ text: 'The other one.' }));
    const then = await keepAt(AT + NUMBERS.setLateMs + MINUTE);
    await pass(then, 5 * MINUTE);
    expect(rowNow(late)).toMatchObject({
      state: 'waiting',
      why: expect.stringMatching(/08:00.*Say yes and it goes now\.$/),
    });
    expect(sent()).toBe(1);
    expect(then.notices).toEqual([asksAgain(late)]);
    // The one yes to that is enough, and it goes at once.
    expect(await yes(late)).toMatchObject({ ok: true });
    expect(sent()).toBe(2);
  });

  it('doesn’t go out after Stop at 7:59', async () => {
    const card = await planned();
    const parts = await keepAt(AT - MINUTE);
    expect(await desk.takeBack(card.id, 'desktop')).toEqual({ ok: true, text: 'Stopped.' });
    await pass(parts, 5 * MINUTE);
    expect(rowNow(card).state).toBe('stopped');
    expect(sent()).toBe(0);
    expect(parts.notices).toEqual([]);
  });

  it('was either stopped or sent when Stop comes as it goes out, and Stop says which', async () => {
    const act = standIn('mail.send');
    const card = await planned();
    let told: unknown;
    act.onAct = () => {
      told = desk.takeBack(card.id, 'desktop');
    };
    const parts = await keepAt(AT - 3 * MINUTE);
    await pass(parts, 4 * MINUTE);
    expect(await told).toEqual({ ok: false, text: 'It had already gone out.' });
    expect(rowNow(card).state).toBe('done');
    expect(act.did).toHaveLength(1);
  });

  it('stands still in a pause, and goes out after it', async () => {
    const card = await planned();
    const parts = await keepAt(AT - 3 * MINUTE);
    stopRunning(Date.now());
    await pass(parts, 10 * MINUTE);
    expect(rowNow(card).state).toBe('held');
    startRunning(Date.now());
    await pass(parts, 3 * MINUTE);
    expect(rowNow(card).state).toBe('done');
    expect(sent()).toBe(1);
  });

  it('doesn’t go out while the assistant is switched off', async () => {
    const card = await planned();
    const parts = await keepAt(AT - 3 * MINUTE);
    settings({ on: false });
    await pass(parts, 10 * MINUTE);
    expect(rowNow(card).state).toBe('held');
    expect(sent()).toBe(0);
  });

  it('goes out at the moment the card said when the Mac is in another zone by then', async () => {
    const card = await planned();
    vi.stubEnv('TZ', 'America/New_York');
    const parts = await keepAt(AT - 3 * MINUTE);
    await pass(parts, 2 * MINUTE + 30 * SECOND);
    expect(sent()).toBe(0);
    await pass(parts, MINUTE);
    expect(rowNow(card)).toMatchObject({
      state: 'done',
      shown: { rows: expect.arrayContaining([{ label: 'Goes out', value: SAID }]) },
    });
    expect(sent()).toBe(1);
  });

  it('goes out at the clock’s time of the day it is for, over a change to summer time', async () => {
    setClock(Date.UTC(2027, 2, 27, 12));
    const card = propose(mail({ at: '2027-03-28 08:00' }));
    await yes(card);
    expect(rowNow(card).due).toBe(Date.UTC(2027, 2, 28, 6)); // 18 hours later on the clock, 17 and some in fact
  });

  it('sends nothing when a file changed by then, and the owner hears of it once', async () => {
    const plan = join(dir, 'plan.txt');
    writeFileSync(plan, 'Draft one');
    const card = await planned(mail({ files: [plan] }));
    writeFileSync(plan, 'Draft two');
    const parts = await keepAt(AT - 3 * MINUTE);
    await pass(parts, 5 * MINUTE);
    expect(rowNow(card)).toMatchObject({
      state: 'failed',
      why: expect.stringMatching(/plan\.txt.*changed.*Nothing was sent/),
    });
    expect(sent()).toBe(0);
    await stopAll();
    const again = await keepAt(AT + 10 * MINUTE);
    await pass(again, 5 * MINUTE);
    const notice = { what: 'failed', effect: card.id, title: `Send a mail with a file to ${ANA}` };
    expect([parts.notices, again.notices]).toEqual([[notice], []]);
  });

  it('is not sent when the server can’t be reached at that time, and the owner hears of it once', async () => {
    const card = await planned();
    await server.close();
    const parts = await keepAt(AT - 3 * MINUTE);
    await pass(parts, 5 * MINUTE);
    expect(rowNow(card).state).toBe('failed');
    await stopAll();
    const again = await keepAt(AT + 10 * MINUTE);
    await pass(again, 5 * MINUTE);
    const notice = { what: 'failed', effect: card.id, title: `Send a mail to ${ANA}` };
    expect([parts.notices, again.notices]).toEqual([[notice], []]);
    server = await startMailServer();
  });

  it('is not sent a second time by a quail that starts after one died in the middle of it', async () => {
    const act = standIn('mail.send');
    act.seeing = 'unsure';
    const card = await planned();
    setClock(AT);
    getDb().prepare("UPDATE effects SET state = 'sending', changed = ? WHERE id = ?").run(AT, card.id);
    const parts = await keepAt(AT + 20 * MINUTE);
    await parts.clock.advance(5 * MINUTE);
    expect(rowNow(card).state).toBe('unknown');
    expect(act.asked).toEqual([]);
    expect(parts.notices).toMatchObject([{ what: 'unknown', effect: card.id }]);
  });

  it('is sent once by two quails and over a restart', async () => {
    const card = await planned();
    const parts = await keepAt(AT - 3 * MINUTE);
    await pass(parts, 4 * MINUTE);
    await stopAll();
    const again = await keepAt(AT + 5 * MINUTE);
    await pass(again, 5 * MINUTE);
    expect(rowNow(card).state).toBe('done');
    expect(sent()).toBe(1);
  });
});

describe('an answer at a set time', () => {
  beforeEach(() => arrives());

  it('is asked about again when they have written since, once, and one yes sends it then', async () => {
    const card = await planned(reply());
    arrives('lunch-2@example.com', AT - HOUR);
    const parts = await keepAt(AT - 3 * MINUTE);
    await pass(parts, 5 * MINUTE);
    const { state, why } = rowNow(card);
    expect(state).toBe('waiting');
    expect(why).toMatch(new RegExp(`^${ANA} has written again.*${IS_OVER.replaceAll('.', '\\.')}$`));
    await stopAll();
    const again = await keepAt(AT + 10 * MINUTE);
    await pass(again, 5 * MINUTE);
    expect([parts.notices, again.notices]).toEqual([[asksAgain(card)], []]);
    expect(sent()).toBe(0);
    expect(await yes(card)).toMatchObject({ ok: true });
    expect(sent()).toBe(1);
  });

  it('waits until the mail source has looked, while a mail that answers nobody goes', async () => {
    settings({ source: true });
    source('offline', AT - HOUR);
    const [answer, other] = [await planned(reply()), await planned()];
    const parts = await keepAt(AT - 3 * MINUTE);
    source('offline', AT - HOUR);
    await pass(parts, 17 * MINUTE);
    expect(parts.notices).toEqual([]);
    await pass(parts, 3 * MINUTE);
    expect([answer, other].map((r) => rowNow(r).state)).toEqual(['held', 'done']);
    expect(parts.notices).toEqual([isLate(answer)]);
    const { shown, ...view } = desk.view().held[0];
    expect(goesOut(view, Date.now())).toBe('as soon as quail can');
    const ctx = { ...context(), mayRead: () => true } as unknown as ToolContext;
    const status = await assistantTool.run({ action: 'status' } as never, ctx);
    expect(JSON.stringify(status)).toContain(`#${answer.id} goes out as soon as quail can, unless you stop it`);
    source('starting', Date.now()); // opened, and it hasn't looked yet
    await pass(parts, MINUTE);
    expect(rowNow(answer).state).toBe('held');
    source('ok', Date.now());
    await pass(parts, MINUTE);
    expect(rowNow(answer).state).toBe('done');
    expect(sent()).toBe(2);
    expect(parts.notices).toEqual([isLate(answer)]);
  });

  it('is not called late after a sleep before the source had its time to look, nor twice over a restart', async () => {
    settings({ source: true });
    const card = await planned(reply());
    const parts = await keepAt(AT - 3 * MINUTE);
    source('ok', AT - 3 * MINUTE);
    await sleepTo(parts, AT + HOUR);
    await pass(parts, MINUTE);
    expect(parts.notices).toEqual([]);
    await pass(parts, 3 * MINUTE);
    expect(parts.notices).toEqual([isLate(card)]);
    await stopAll();
    const again = await keepAt(AT + 2 * HOUR);
    await pass(again, 5 * MINUTE);
    expect(again.notices).toEqual([]);
    expect(rowNow(card).state).toBe('held');
  });

  it.each([
    ['limited', 0, 'done'],
    ['ok', -6 * MINUTE, 'held'],
    ['ok', 6 * MINUTE, 'held'], // by a clock that was set back since, so nobody knows when that was
    ['denied', 0, 'held'],
  ])('with the source %s that looked %i ms from now is %s', async (state, looked, comes) => {
    settings({ source: true });
    const card = await planned(reply());
    setClock(AT);
    source(state, AT + looked);
    const row = await runEffect(card.id, { now: Date.now, signal: new AbortController().signal });
    expect(row.state).toBe(comes);
  });

  it('is asked about again when the source could not look for too long', async () => {
    settings({ source: true });
    const card = await planned(reply());
    const parts = await keepAt(AT + NUMBERS.setLateMs - 3 * MINUTE);
    source('failed', AT - DAY);
    await pass(parts, 2 * MINUTE + 30 * SECOND);
    expect(rowNow(card).state).toBe('held');
    await pass(parts, 2 * MINUTE);
    expect(rowNow(card).state).toBe('waiting');
    expect(parts.notices).toEqual([isLate(card), asksAgain(card)]);
    expect(sent()).toBe(0);
  });

  it('is no longer held for a standing yes when the source can’t look: the owner decides, and hears of it', async () => {
    settings({ source: true });
    const expires = NOW + 90 * DAY;
    const of = { kind: 'mail.send', scope: `to:${ANA}`, from: 'anyone', mayTell: [], mission: null } as const;
    const grant = addGrant({ ...of, perDay: 9, expires }, { said: 'Answer Ana.', on: 'desktop', now: NOW });
    const card = propose(reply(), { state: 'held', due: NOW, by: 'grant', grant } as never);
    const parts = await keepAt(AT - 3 * MINUTE);
    source('offline', AT - HOUR);
    await pass(parts, 60 * MINUTE);
    expect(rowNow(card)).toMatchObject({
      state: 'waiting',
      why: expect.stringMatching(/^Quail couldn't look whether/),
    });
    expect(parts.notices.filter(({ what }) => what !== 'held')).toEqual([asksAgain(card)]);
    expect(sent()).toBe(0);
  });

  it('goes at its time when quail looks at no mail by itself', async () => {
    const card = await planned(reply());
    const parts = await keepAt(AT - 3 * MINUTE);
    await pass(parts, 4 * MINUTE);
    expect(rowNow(card).state).toBe('done');
  });

  it('goes at once when the owner presses Send now, whatever the source does', async () => {
    settings({ source: true });
    const card = await planned(reply());
    setClock(AT + 5 * MINUTE);
    source('offline', null);
    expect(await desk.sendNow(card.id, 'desktop')).toMatchObject({ ok: true });
    expect(rowNow(card).state).toBe('done');
  });

  it('is not told of again when Send now has just said that it was not sent', async () => {
    const act = Object.assign(standIn('mail.send'), { acting: 'refuses' });
    const [failed, asked] = [await planned(reply()), await planned(reply({ text: 'At two.' }))];
    const parts = await keepAt(AT - HOUR);
    expect(await desk.sendNow(failed.id, 'desktop')).toMatchObject({ ok: false });
    act.stale = () => 'Ana has written again.';
    expect(await desk.sendNow(asked.id, 'desktop')).toMatchObject({ ok: false });
    await pass(parts, 5 * MINUTE);
    expect([failed, asked].map((r) => rowNow(r).state)).toEqual(['failed', 'waiting']);
    expect(parts.notices).toEqual([]);
  });
});

describe('a card that is answered after its time', () => {
  it('says first that it would go now, and the yes to that sends it', async () => {
    const card = propose();
    setClock(AT + MINUTE);
    expect(await yes(card)).toMatchObject({ ok: false, text: expect.stringContaining(IS_OVER) });
    expect(rowNow(card)).toMatchObject({ state: 'waiting', why: IS_OVER });
    expect(sent()).toBe(0);
    expect(await yes(card)).toMatchObject({ ok: true });
    expect(sent()).toBe(1);
  });

  it('is asked about again in a chat too, where the question stood open over the time', async () => {
    const draft = cardOf();
    const source = { origin: () => 'chat', cause: 'chat:1', model: () => 'local/ornith', session: () => null } as const;
    setClock(AT + MINUTE);
    const told = await createActions(source as never).actNow(
      { ...draft, tool: 'mail', args: draft.args as never, control: OWNER_SAID },
      ...(['owner', 'call-1', new AbortController().signal] as const),
    );
    expect(newest()).toMatchObject({ state: 'waiting', why: IS_OVER });
    expect(told.output).not.toMatch(/Sent/);
    expect(sent()).toBe(0);
  });

  it('can be asked again, and says in that card that it would go now', async () => {
    const card = await planned();
    await desk.takeBack(card.id, 'desktop');
    setClock(AT + MINUTE);
    expect(desk.again(card.id, 'desktop')).toMatchObject({ ok: true });
    expect(newest()).toMatchObject({ state: 'waiting', why: expect.stringContaining(IS_OVER) });
    expect(await yes(newest())).toMatchObject({ ok: true });
    expect(sent()).toBe(1);
  });
});

describe('a yes the desk does not take', () => {
  it('while the assistant is off says so, and leaves the card for when it is on again', async () => {
    const card = propose();
    settings({ on: false });
    expect(await yes(card)).toEqual({
      ok: false,
      text: 'Quail can only send later while the assistant is on. Turn it on first.',
    });
    expect(rowNow(card).state).toBe('waiting');
    settings();
    expect(await yes(card)).toMatchObject({ ok: true });
    expect(rowNow(card).state).toBe('held');
  });

  it('while the assistant is off leaves a card too that is for too many days ahead by now', async () => {
    const card = propose();
    setClock(AT - 61 * DAY); // the clock was set back
    settings({ on: false });
    expect(await yes(card)).toMatchObject({ ok: false, text: expect.stringContaining('Turn it on first.') });
    expect(rowNow(card).state).toBe('waiting');
  });

  it('while the assistant is off leaves a card too whose time is over, and sends it once it is on', async () => {
    const card = propose();
    setClock(AT + MINUTE);
    expect(await yes(card)).toEqual({ ok: false, text: IS_OVER });
    settings({ on: false });
    expect(await yes(card)).toMatchObject({ ok: false, text: expect.stringContaining('Turn it on first.') });
    expect(rowNow(card).state).toBe('waiting');
    settings();
    expect(await yes(card)).toMatchObject({ ok: true });
    expect(sent()).toBe(1);
  });

  it('after its time has every reason on the card first, also one that came after the card said it goes now', async () => {
    const act = standIn('mail.send');
    const card = propose();
    setClock(AT + MINUTE);
    expect(await yes(card)).toMatchObject({ ok: false });
    expect(rowNow(card).why).toBe(IS_OVER);
    settings({ more: '\n[permissions]\nask = ["mail"]\n' });
    const rule = 'an "ask" rule in your permissions.';
    expect(await yes(card)).toEqual({ ok: false, text: `${rule} ${IS_OVER}` });
    act.stale = () => 'Ana has written again.';
    expect(await yes(card)).toMatchObject({ ok: false });
    expect(rowNow(card)).toMatchObject({ state: 'waiting', why: `${rule} Ana has written again. ${IS_OVER}` });
    expect(await yes(card)).toMatchObject({ ok: true });
    expect(act.did).toHaveLength(1);
  });
});

it('is not sent when the time on its card is not the one its call sets', async () => {
  const draft = cardOf();
  const rows = draft.shown.rows.map((r) => (r.label === 'Goes out' ? { ...r, value: 'Tomorrow at nine' } : r));
  const { id } = proposeRow(
    { ...draft, shown: { ...draft.shown, rows } },
    {
      ...{ tool: 'mail', args: mail(), key: 'x'.repeat(40), cause: 'job:x', control: OWNER_SAID, content: OWNER_SAID },
      ...{ model: 'local/ornith', origin: 'mission', state: 'held', due: AT, by: 'owner' },
    } as Parameters<typeof proposeRow>[1],
    NOW,
  );
  setClock(AT);
  expect(await runEffect(id, { now: Date.now, signal: new AbortController().signal })).toMatchObject({
    state: 'failed',
  });
  expect(sent()).toBe(0);
});

it.each(['GMT', 'Etc/GMT', 'UTC'])('keeps its time when the Mac’s zone is %s, which its yes reads back', async (TZ) => {
  vi.stubEnv('TZ', TZ);
  const card = propose();
  expect(await yes(card)).toMatchObject({ ok: true });
  expect(rowNow(card)).toMatchObject({ state: 'held', due: Date.UTC(2026, 11, 29, 8) });
});

describe('a card with a time that the owner changes', () => {
  it('goes at the new time, which is on the card that takes its place', async () => {
    const card = propose();
    expect(await yes(card, { at: '2026-12-30 09:15' })).toEqual({
      ...{ ok: true, text: 'It goes out at 09:15 on 30 December.' },
    });
    expect(newest().shown.rows.at(-1)?.value).toBe(`Wednesday 30 December 2026, 09:15 (${ZURICH})`);
  });

  it('means the clock its card names, though the Mac is in another zone by now', async () => {
    const card = propose();
    vi.stubEnv('TZ', 'America/New_York');
    expect(await yes(card, { at: '2026-12-30 08:00' })).toMatchObject({ ok: true });
    expect(newest()).toMatchObject({ state: 'held', due: AT + DAY });
  });

  it.each<[string, string, RegExp]>([
    ['no time', '', /time/],
    ['blanks', '  ', /time/],
    ['a time that has passed', '2026-12-28 08:00', /has passed/],
    ['one too far away', '2027-06-01 08:00', /at most 60 days/],
    ['one that can’t be read', 'soon', /can't read/],
  ])('stays as it is when they give %s', async (_, at, said) => {
    const card = propose();
    expect(await yes(card, { at })).toEqual({ ok: false, text: expect.stringMatching(said) });
    expect(rowNow(card)).toMatchObject({ state: 'waiting', notBefore: AT });
    expect(newest().id).toBe(card.id);
    expect(sent()).toBe(0);
  });

  it('keeps its time when they change only the text', async () => {
    await yes(propose(), { text: 'Under the pot.' });
    expect(newest()).toMatchObject({ state: 'held', due: AT, shown: { body: 'Under the pot.' } });
  });

  it('can’t be given a time when it has none', async () => {
    const { at: _, ...atOnce } = mail();
    const card = propose(atOnce);
    expect(await yes(card, { at: TOMORROW })).toMatchObject({ ok: false });
    expect(rowNow(card).state).toBe('waiting');
    expect(sent()).toBe(0);
  });

  it('can be given a later time after its own, and then says no longer that it goes now', async () => {
    const card = propose();
    setClock(AT + MINUTE);
    expect(await yes(card, { at: '2026-12-30 08:00' })).toMatchObject({ ok: false });
    expect(await yes(card, { at: '2026-12-30 08:00' })).toMatchObject({ ok: true });
    expect(newest()).toMatchObject({ state: 'held', due: AT + DAY, why: null });
    expect(sent()).toBe(0);
  });

  it('doesn’t say that it goes now once it has a later time, also when the yes to that comes to nothing', async () => {
    const act = standIn('mail.send');
    const card = propose();
    setClock(AT + MINUTE);
    expect(await yes(card)).toMatchObject({ ok: false });
    expect(rowNow(card).why).toBe(IS_OVER);
    act.stale = ({ id }) => {
      if (id !== card.id) throw new Error('the disk is full');
      return undefined;
    };
    await yes(card, { at: '2026-12-30 08:00' }).catch(() => {});
    expect(newest()).toMatchObject({ after: card.id, state: 'waiting', why: null });
  });

  it('can have its text changed after its time, once they have read that it goes now', async () => {
    const card = propose();
    setClock(AT + MINUTE);
    expect(await yes(card, { text: 'Under the pot.' })).toMatchObject({ ok: false });
    expect(await yes(card, { text: 'Under the pot.' })).toMatchObject({ ok: true });
    expect(newest()).toMatchObject({ state: 'done', shown: { body: 'Under the pot.' } });
    expect(sent()).toBe(1);
  });
});

it('the page doesn’t say that one goes out now while it waits for quail long after its time', () => {
  expect(countdown(AT, AT + 30 * SECOND, 0)).toBe('Going out now.');
  expect(countdown(AT, AT + 20 * MINUTE, 0)).toBe('Goes out as soon as Quail can');
});
