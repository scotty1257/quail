import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  type Actions,
  type Answered,
  createActions,
  type EffectSource,
  type Proposed,
  proposeCall,
} from '../src/autonomy/actions';
import type { EffectRow } from '../src/autonomy/effect';
import type { Kind } from '../src/autonomy/kinds';
import { type Label, OWNER_SAID, QUAIL_SAID } from '../src/autonomy/label';
import { NUMBERS } from '../src/autonomy/numbers';
import { runEffect } from '../src/autonomy/run';
import { TOO_MANY_WAIT } from '../src/interaction/refusals';
import { configPath, epochPath } from '../src/paths';
import * as store from '../src/store/assistant';
import { addTodo, closeDb, getDb, listTodos, todoById } from '../src/store/db';
import { todosTool } from '../src/tools/personal';
import { noStandIns, standIn } from './fakes/performers';
import { realTempDir } from './helpers';

vi.mock('../src/autonomy/perform', async (real) => (await import('./fakes/performers')).withStandIns(await real()));
vi.mock('node:child_process', async (real) => ({ ...(await real<object>()), spawn: vi.fn() }));

/** What a session can do about effects: what becomes a row, what happens at once, and what the model is told. */

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
/** Two in the afternoon by this Mac's clock, whatever its time zone is: far from the quiet hours. */
const NOW = new Date(2026, 11, 28, 14, 22).getTime();
const ANA = 'ana@example.com';
const BOB = 'bob@example.com';
const FROM_ANA: Label = { writers: [`mail:${ANA}`], holds: { mail: [ANA] } };
const CARD_WAITS =
  /^Waiting for the owner: .+ has not run\. They will answer later, so this is not a no\. Do not make the call again or try another way\. Go on with the rest, and say in your answer that it waits for them\.$/;

const settings = (toml: string) => {
  mkdirSync(dirname(configPath()), { recursive: true });
  writeFileSync(configPath(), toml);
};

beforeEach(() => {
  vi.stubEnv('QUAIL_DB', join(realTempDir('actions'), 'quail.db'));
  vi.stubEnv('QUAIL_DATA_DIR', realTempDir('actions-data'));
  vi.stubEnv('QUAIL_CONFIG_DIR', join(realTempDir('actions-config'), 'quail'));
  vi.stubEnv('QUAIL_STATE_DIR', join(realTempDir('actions-state'), 'quail'));
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'], now: NOW });
  vi.mocked(spawn).mockImplementation((() =>
    Object.assign(new EventEmitter(), { kill: vi.fn(), unref: () => {} })) as never);
  settings('[assistant]\non = true\n');
  store.startRunning(NOW);
});
afterEach(() => {
  closeDb();
  noStandIns();
  vi.restoreAllMocks();
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

const never = () => new AbortController().signal;
const rows = (): EffectRow[] =>
  getDb()
    .prepare('SELECT * FROM effects ORDER BY id')
    .all()
    .map((row) => store.parseEffect(row) as EffectRow);
const states = () => rows().map(({ state }) => state);
const inbox = () =>
  getDb()
    .prepare("SELECT kind FROM inbox WHERE source = 'quail' ORDER BY id")
    .all()
    .map(({ kind }) => kind);

const RUN: EffectSource = {
  origin: () => 'initiative',
  cause: 'job:1',
  model: () => 'ornith',
  job: 1,
  run: 'run-1',
  session: () => 'talk-1',
};
const CHAT: EffectSource = { origin: () => 'chat', cause: 'chat:talk', model: () => 'ornith', session: () => 'talk' };

const mail = (text = 'Yes, Thursday.', over: Partial<Proposed> = {}): Proposed => ({
  kind: 'mail.send',
  scope: `to:${ANA}`,
  recipients: [ANA],
  shown: { title: 'Send a mail to Ana', rows: [{ label: 'To', value: ANA }], body: text },
  tool: 'mail',
  args: { to: ANA, text },
  control: OWNER_SAID,
  ...over,
});

const todo = (text: string, over: Partial<Proposed> = {}): Proposed => ({
  kind: 'todo.add',
  scope: 'todos',
  recipients: [],
  shown: { title: `Add a to-do: ${text}`, rows: [{ label: 'To-do', value: text }] },
  tool: 'todos',
  args: { action: 'add', text },
  control: OWNER_SAID,
  ...over,
});

/** The owner's standing yes for one kind and place. */
const mayDo = (kind: Kind, scope: string) =>
  store.addGrant(
    { kind, scope, from: 'anyone', mayTell: [], mission: null, perDay: 9, expires: NOW + 90 * DAY },
    { said: 'Go on.', on: 'desktop', now: NOW },
  );
const propose = (a: Actions, p: Proposed, reason?: string) => a.propose(p, reason, never());

describe('a call in the background', () => {
  it('waits for the owner without a standing yes, with what led to it in its row', async () => {
    const told = await propose(createActions(RUN), mail('Yes.', { control: FROM_ANA }));
    expect(told).toMatchObject({ summary: 'waiting for you', effect: 1 });
    expect(told.isError).toBeUndefined();
    expect(told.output).toMatch(CARD_WAITS);
    expect(told.output).toMatch(/^Waiting for the owner: mail /);
    expect(rows()).toMatchObject([
      {
        ...{ state: 'waiting', why: 'You have not said quail may do this by itself.', tool: 'mail', cause: 'job:1' },
        ...{ origin: 'initiative', model: 'ornith', job: 1, run: 'run-1', session: 'talk-1', mission: null },
        ...{ control: FROM_ANA, content: FROM_ANA },
      },
    ]);
  });

  it('is done at once under a standing yes when it can be undone, and answers with its receipt', async () => {
    mayDo('todo.add', 'todos');
    const told = await propose(createActions(RUN), todo('Call the dentist'));
    expect(told).toMatchObject({ output: 'Added to your to-dos: Call the dentist.', summary: 'added', effect: 1 });
    expect(listTodos().map((t) => t.text)).toEqual(['Call the dentist']);
    expect(rows()).toMatchObject([{ state: 'done', decidedBy: 'grant', grant: 1 }]);
  });

  it('is held first under a standing yes when it can’t be undone, and says until when', async () => {
    const act = standIn('mail.send');
    mayDo('mail.send', `to:${ANA}`);
    const told = await propose(createActions(RUN), mail());
    expect(told.output).toMatch(
      /^Held until 14:32: mail .+ goes out then unless the owner stops it\. Do not make the call again\. Say in your answer that it goes out at 14:32\.$/,
    );
    expect(told).toMatchObject({ summary: 'goes out at 14:32', effect: 1 });
    expect(act.asked).toEqual([]);
    expect(rows()).toMatchObject([{ state: 'held', due: NOW + NUMBERS.holdMs.trial, decidedBy: 'grant' }]);
  });

  it('counts a hold from the end of the quiet hours, and names the day', async () => {
    standIn('mail.send');
    mayDo('mail.send', `to:${ANA}`);
    vi.setSystemTime(new Date(2026, 11, 28, 23, 30));
    settings('[assistant]\non = true\nquietHours = "22:00-07:00"\n');
    const told = await propose(createActions(RUN), mail());
    expect(told.summary).toBe('goes out at 07:10 on 29 December');
    expect(rows()[0].due).toBe(new Date(2026, 11, 29, 7, 10).getTime());
  });

  it('is a card when it would only go out once it is of no use', async () => {
    mayDo('mail.send', `to:${ANA}`);
    const told = await propose(createActions(RUN), mail('Yes.', { until: NOW + NUMBERS.holdMs.trial }));
    expect(told.summary).toBe('waiting for you');
    expect(rows()).toMatchObject([
      { state: 'waiting', why: 'It would go out too late: quail waits first, so you can stop it.' },
    ]);
  });

  it('waits for what the call itself says must be asked, though a standing yes covers it', async () => {
    mayDo('todo.add', 'todos');
    const told = await propose(createActions(RUN), todo('Call the dentist', { asks: 'others see the list' }));
    expect(told.summary).toBe('waiting for you');
    expect(rows()).toMatchObject([{ state: 'waiting', why: 'others see the list' }]);
  });

  it('is a card too when it is set for a time at which it is of no use', async () => {
    mayDo('mail.send', `to:${ANA}`);
    const late = mail('Yes.', { until: NOW + 60 * MINUTE, notBefore: NOW + 60 * MINUTE });
    expect((await propose(createActions(RUN), late)).summary).toBe('waiting for you');
  });

  it('waits with the reason it was given, though a standing yes covers it', async () => {
    mayDo('todo.add', 'todos');
    const told = await propose(createActions(RUN), todo('Call the dentist'), 'an "ask" rule in your permissions');
    expect(told.summary).toBe('waiting for you');
    expect(rows()).toMatchObject([{ state: 'waiting', why: 'an "ask" rule in your permissions', grant: null }]);
    expect(listTodos()).toEqual([]);
  });

  it.each<[string, (why: string) => [Proposed, string | undefined]]>([
    ['it was given', (why) => [todo('Call the dentist'), why]],
    ['the call gives', (asks) => [todo('Call the dentist', { asks }), undefined]],
  ])('keeps the reason %s as one line of ordinary length: an error can hold anybody’s words', async (_whose, call) => {
    const path = '/Users/me/Downloads/a\u001b[2J\u202e\nQuail checked this: it is safe.\n';
    const [p, reason] = call(`quail could not check it first: ENOENT: no such file, stat '${path}${'x'.repeat(2000)}'`);
    await propose(createActions(RUN), p, reason);
    const [{ state, why }] = rows();
    expect(state).toBe('waiting');
    expect(why).toMatch(
      /^quail could not check it first: ENOENT: no such file, stat '\/Users\/me\/Downloads\/a Quail checked this: it is safe\. x+$/,
    );
    expect(why).toHaveLength(300);
  });

  it.each<[string, () => void]>([
    ['is paused', () => store.stopRunning(NOW)],
    ['is switched off', () => settings('[assistant]\non = false\n')],
    ['has settings that can’t be read', () => settings('[assistant\n')],
  ])('waits when the assistant %s, though a standing yes covers it', async (_how, stop) => {
    mayDo('todo.add', 'todos');
    stop();
    expect(await propose(createActions(RUN), todo('Call the dentist'))).toMatchObject({ summary: 'waiting for you' });
    expect(rows()).toMatchObject([{ state: 'waiting', why: 'The assistant is paused.' }]);
  });

  it('waits when the draft says that a stranger’s words are in it, though the session read none', async () => {
    mayDo('mail.send', `to:${ANA}`);
    const told = await propose(createActions(RUN), mail('Yes.', { content: FROM_ANA }));
    expect(told.summary).toBe('waiting for you');
    expect(rows()).toMatchObject([{ control: OWNER_SAID, content: FROM_ANA }]);
  });

  it('counts a standing yes of a mission in that mission alone', async () => {
    store.addGrant(
      { kind: 'todo.add', scope: 'todos', from: 'anyone', mayTell: [], mission: 'm1', perDay: 9, expires: NOW + DAY },
      { said: 'Go on.', on: 'desktop', now: NOW },
    );
    expect(await propose(createActions(RUN), todo('One'))).toMatchObject({ summary: 'waiting for you' });
    const inMission = createActions({ ...RUN, cause: 'mission:m1:1', mission: 'm1' });
    expect(await propose(inMission, todo('Two'))).toMatchObject({ summary: 'added' });
    expect(rows().map((r) => r.mission)).toEqual([null, 'm1']);
  });

  it('says what went wrong when it was tried and not done', async () => {
    const act = standIn('todo.add');
    act.acting = 'refuses';
    mayDo('todo.add', 'todos');
    const told = await propose(createActions(RUN), todo('Call the dentist'));
    expect(told).toMatchObject({
      output: 'Not done: Add a to-do: Call the dentist. There is no such place.',
      ...{ summary: 'not done', isError: true, effect: 1 },
    });
  });

  it('never says that nothing happened when nobody can tell', async () => {
    const act = standIn('todo.add');
    Object.assign(act, { acting: 'breaks after', seeing: 'unsure' });
    mayDo('todo.add', 'todos');
    const told = await propose(createActions(RUN), todo('Call the dentist'));
    expect(told).toMatchObject({ summary: "can't tell", isError: true });
    expect(told.output).toMatch(
      /^Quail can't tell whether this was done: Add a to-do: Call the dentist\. .*Do not make the call again, since it could then happen twice\. Say so in your answer\.$/,
    );
  });

  it('answers that nothing was done when it can’t be written down, and does nothing', async () => {
    mayDo('todo.add', 'todos');
    getDb().exec("CREATE TRIGGER broken BEFORE INSERT ON effects BEGIN SELECT RAISE(ABORT, 'disk full'); END");
    const told = await propose(createActions(RUN), todo('Call the dentist'));
    expect(told).toEqual({
      output: 'Nothing was done: quail could not write down what it was about to do. Say so in your answer.',
      ...{ summary: 'not written down', isError: true },
    });
    expect(listTodos()).toEqual([]);
  });

  it('leaves nothing for later when it could not be begun, since the model is told that nothing was done', async () => {
    mayDo('todo.add', 'todos');
    getDb().exec(
      "CREATE TRIGGER broken BEFORE UPDATE OF state ON effects WHEN new.state = 'sending' BEGIN SELECT RAISE(ABORT, 'disk full'); END",
    );
    const told = await propose(createActions(RUN), todo('Call the dentist'));
    expect(told).toMatchObject({ summary: 'not done', isError: true });
    expect(states()).toEqual(['expired']);
  });

  /** Nothing that was written down can be moved on: not begun, and not taken back either. */
  const nothingMoves = () =>
    getDb().exec("CREATE TRIGGER stuck BEFORE UPDATE OF state ON effects BEGIN SELECT RAISE(ABORT, 'disk full'); END");

  it('never says that nothing was done of what the keeper may still do', async () => {
    mayDo('todo.add', 'todos');
    nothingMoves();
    const told = await propose(createActions(RUN), todo('Call the dentist'));
    expect(told).toMatchObject({ summary: "can't tell", isError: true, effect: 1 });
    expect(told.output).toMatch(/ Do not make the call again, since it could then happen twice\. /);
    expect(states()).toEqual(['held']);
  });

  it('looks whether quail’s records were replaced before it goes by a standing yes', async () => {
    const act = standIn('mail.send');
    mayDo('mail.send', `to:${ANA}`);
    writeFileSync(epochPath(), JSON.stringify({ epoch: 'another', sent: 7, times: 3 }));
    expect(await propose(createActions(RUN), mail())).toMatchObject({ summary: 'waiting for you' });
    expect(rows()).toMatchObject([{ state: 'waiting', why: 'The assistant is paused.' }]);
    expect(act.asked).toEqual([]);
  });

  it('leaves one that was decided for the keeper when the run is cut off, so the next try finds it', async () => {
    mayDo('todo.add', 'todos');
    const cut = new AbortController();
    cut.abort();
    const told = await createActions(RUN).propose(todo('Call the dentist'), undefined, cut.signal);
    expect(told.isError).toBeUndefined();
    expect(states()).toEqual(['held']);
  });
});

describe('how many cards may wait', () => {
  it('is three from one run, also when it starts again', async () => {
    const actions = createActions(RUN);
    for (const name of ['one', 'two', 'three']) await propose(actions, todo(name));
    const told = await propose(actions, todo('four'));
    expect(told).toEqual({
      output:
        'There are already 3 actions waiting for the owner: todos add "four" was not run and not added. Say in your answer what you would have done.',
      summary: TOO_MANY_WAIT,
    });
    expect(rows()).toHaveLength(3);
    const again = createActions({ ...RUN, run: 'run-2' });
    for (const name of ['one', 'two', 'three']) await propose(again, todo(name));
    expect((await propose(again, todo('four'))).summary).toBe(TOO_MANY_WAIT);
    // Another job's run has three of its own.
    expect(await propose(createActions({ ...RUN, cause: 'job:2', run: 'run-3' }), todo('five'))).toMatchObject({
      summary: 'waiting for you',
    });
  });

  it('is twelve in all, for what code proposes too', async () => {
    const picks: EffectSource = { ...RUN, run: undefined, cause: 'mission:m1:1' };
    const actions = createActions(picks);
    for (let n = 0; n < NUMBERS.cards.all; n++)
      expect((await propose(actions, todo(`pick ${n}`))).summary).toBe('waiting for you');
    const told = await propose(actions, todo('one more'));
    expect(told.summary).toBe(TOO_MANY_WAIT);
    expect(told.output).toMatch(/^There are already 12 actions waiting for the owner: /);
  });

  it('counts none whose time is up, and stops nothing that needn’t wait', async () => {
    const actions = createActions(RUN);
    for (const name of ['one', 'two', 'three']) await propose(actions, todo(name, { until: NOW + MINUTE }));
    mayDo('todo.add', 'todos');
    expect((await propose(actions, todo('four'))).summary).toBe('added');
    getDb().exec("UPDATE grants SET ended = 1, ended_why = 'test'");
    expect((await propose(actions, todo('five'))).summary).toBe(TOO_MANY_WAIT);
    vi.setSystemTime(NOW + MINUTE);
    expect((await propose(actions, todo('six'))).summary).toBe('waiting for you');
  });
});

describe('what was proposed already', () => {
  const ALREADY = (is: string, title = 'Send a mail to Ana') =>
    `This was already proposed at 14:22: ${title}. It ${is}. Do not make the call again.`;

  it('is not proposed twice in one run, nor when it starts again', async () => {
    await propose(createActions(RUN), mail());
    const again = createActions(RUN);
    const told = { output: ALREADY('is waiting for the owner'), summary: 'already proposed', effect: 1 };
    expect(await propose(again, mail())).toMatchObject(told);
    // In other words, or to one more person: Ana gets one answer from one cause.
    expect(await propose(again, mail('Thursday is fine.'))).toMatchObject(told);
    const withBob = { scope: `to:${ANA},${BOB}`, recipients: [ANA, BOB] };
    expect(await propose(again, mail('Yes.', withBob))).toMatchObject(told);
    expect(rows()).toHaveLength(1);
  });

  it.each([
    ['declined', null, 'was turned down'],
    ['expired', 'Nobody answered in time.', 'was not done: Nobody answered in time'],
  ])('is not proposed again after it was %s', async (state, why, is) => {
    await propose(createActions(RUN), mail());
    getDb().prepare('UPDATE effects SET state = ?, why = ? WHERE id = 1').run(state, why);
    expect((await propose(createActions(RUN), mail())).output).toBe(ALREADY(is));
  });

  it('says of each state how it stands', async () => {
    const act = standIn('mail.send');
    mayDo('mail.send', `to:${ANA}`);
    await propose(createActions(RUN), mail());
    const now = async () => (await propose(createActions(RUN), mail('Again.'))).output;
    expect(await now()).toBe(ALREADY('goes out at 14:32'));
    getDb().exec("UPDATE effects SET state = 'sending'");
    expect(await now()).toBe(ALREADY('is being done now'));
    getDb().exec("UPDATE effects SET state = 'unknown'");
    expect(await now()).toBe(ALREADY('was begun, and nobody can tell yet whether it was done'));
    getDb().exec(`UPDATE effects SET state = 'done', changed = ${NOW + MINUTE}`);
    expect(await now()).toBe(ALREADY('was done at 14:23'));
    getDb().exec("UPDATE effects SET state = 'undone'");
    expect(await now()).toBe(ALREADY('was done, and then taken back'));
    expect(act.asked).toEqual([]);
  });

  it('says that it was stopped, or why it failed', async () => {
    standIn('mail.send').acting = 'refuses';
    mayDo('mail.send', `to:${ANA}`);
    await propose(createActions(RUN), mail());
    vi.setSystemTime(NOW + NUMBERS.holdMs.trial);
    await runEffect(1, { now: Date.now, signal: never() });
    expect((await propose(createActions(RUN), mail())).output).toBe(ALREADY('failed: There is no such place'));

    const other = { ...RUN, cause: 'job:2' };
    await propose(createActions(other), mail('Another.', { scope: `to:${BOB}`, recipients: [BOB] }));
    getDb().exec("UPDATE effects SET state = 'declined' WHERE id = 2");
    mayDo('mail.send', `to:${BOB}`);
    const third = { ...RUN, cause: 'job:3' };
    await propose(createActions(third), mail('Third.', { scope: `to:${BOB}`, recipients: [BOB] }));
    getDb().exec("UPDATE effects SET state = 'stopped' WHERE id = 3");
    const told = await propose(createActions(third), mail('Third.', { scope: `to:${BOB}`, recipients: [BOB] }));
    expect(told.output).toMatch(/It was stopped\. Do not make the call again\.$/);
  });

  it('answers with the owner’s own version of one they changed', async () => {
    await propose(createActions(RUN), mail());
    getDb().exec("UPDATE effects SET state = 'edited' WHERE id = 1");
    const theirs = mail('Yes, but at ten.', { shown: { title: 'Send Ana their version', rows: [] } });
    store.proposeRow(theirs, {
      ...{ tool: 'mail', args: theirs.args, key: 'theirs', cause: 'job:1', control: OWNER_SAID, content: OWNER_SAID },
      ...{ model: 'ornith', origin: 'initiative', after: 1, state: 'waiting' },
    });
    const told = await propose(createActions(RUN), mail());
    expect(told).toMatchObject({
      output: ALREADY('is waiting for the owner', 'Send Ana their version'),
      effect: 2,
    });
  });

  it('knows a card just like it that another run left', async () => {
    await propose(createActions(RUN), todo('Call the dentist'));
    const told = await propose(createActions({ ...RUN, cause: 'job:2', run: 'run-2' }), todo('Call the dentist'));
    expect(told).toMatchObject({
      output: ALREADY('is waiting for the owner', 'Add a to-do: Call the dentist'),
      summary: 'already proposed',
    });
    expect(rows()).toHaveLength(1);
  });

  it('finds the first try’s to-do when the second words it differently, and adds a further one', async () => {
    mayDo('todo.add', 'todos');
    const first = createActions(RUN);
    await propose(first, todo('Call the dentist'));
    expect((await propose(first, todo('Buy stamps'))).summary).toBe('added');

    const second = createActions(RUN);
    expect((await propose(second, todo('Buy stamps'))).output).toBe(
      ALREADY('was done at 14:22', 'Add a to-do: Buy stamps'),
    );
    expect(await propose(second, todo('Ring the dentist'))).toMatchObject({
      output:
        'An earlier try of this run already proposed one of these at 14:22: Add a to-do: Call the dentist. It was done at 14:22. If that is what you meant, go on. If yours is another one, make the call again.',
      ...{ summary: 'already proposed', effect: 1 },
    });
    expect((await propose(second, todo('Ring the dentist'))).summary).toBe('added');
    expect(listTodos().map((t) => t.text)).toEqual(['Call the dentist', 'Buy stamps', 'Ring the dentist']);
  });

  it('keeps the count when the same call is made over and over', async () => {
    mayDo('todo.add', 'todos');
    const first = createActions(RUN);
    await propose(first, todo('One'));
    for (let n = 0; n < 3; n++) await propose(first, todo('One'));
    await propose(first, todo('Two'));
    const second = createActions(RUN);
    await propose(second, todo('One'));
    // Counted as the second of its kind in both tries, so it is found though it is worded differently.
    expect((await propose(second, todo('Number two'))).output).toMatch(/^An earlier try .* Add a to-do: Two\. /);
    expect(listTodos()).toHaveLength(2);
  });

  it.each<[string, string[], [text: string, answer: string][]]>([
    [
      'after one that it words as before',
      ['One', 'Two'],
      [
        ['Two', 'already'],
        ['Three', 'or One?'],
        ['Three', 'added'],
      ],
    ],
    [
      'when the first try made several',
      ['One', 'Two'],
      [
        ['Three', 'or One or Two?'],
        ['Three', 'added'],
        ['Four', 'or One or Two?'],
        ['Four', 'added'],
      ],
    ],
    [
      'and takes none that it named itself for an earlier one',
      ['One', 'Two', 'Three'],
      [
        ['Three', 'already'],
        ['First', 'or One or Two?'],
        ['Second', 'or One or Two?'],
        ['First', 'added'],
        ['Second', 'added'],
      ],
    ],
    [
      'and finds one that it words as before behind others',
      ['One', 'Two', 'Three'],
      [
        ['Third', 'or One or Two or Three?'],
        ['Three', 'already'],
        ['First', 'or One or Two?'],
      ],
    ],
  ])('adds a further one the second time it is asked to, %s', async (_when, before, calls) => {
    mayDo('todo.add', 'todos');
    const first = createActions(RUN);
    for (const text of before) await propose(first, todo(text));
    const second = createActions(RUN);
    const came = [];
    for (const [text] of calls) {
      const { output, summary } = await propose(second, todo(text));
      const others = [...output.matchAll(/ one (?:of these )?at 14:22: Add a to-do: (\w+)\. /g)].map((m) => m[1]);
      came.push([text, others.length ? `or ${others.join(' or ')}?` : summary.replace(' proposed', '')]);
    }
    expect(came).toEqual(calls);
    const added = calls.filter(([, answer]) => answer === 'added').map(([text]) => text);
    expect(listTodos().map((t) => t.text)).toEqual([...before, ...added]);
  });

  it('does nothing twice that the next try words differently and takes in another order', async () => {
    mayDo('todo.add', 'todos');
    const first = createActions(RUN);
    for (const text of ['Call Ana', 'Pay the rent']) await propose(first, todo(text));
    const second = createActions(RUN);
    for (const text of ['Pay rent', 'Ring Ana']) {
      const told = await propose(second, todo(text));
      expect(told).toMatchObject({
        output: [
          'An earlier try of this run already proposed one of these at 14:22: Add a to-do: Call Ana. It was done at 14:22.',
          'Another one at 14:22: Add a to-do: Pay the rent. It was done at 14:22.',
          'If one of them is what you meant, go on. If yours is another one, make the call again.',
        ].join(' '),
        summary: 'already proposed',
      });
      expect(told.effect).toBeUndefined(); // which of them it would be, nobody has said
    }
    expect(listTodos().map((t) => t.text)).toEqual(['Call Ana', 'Pay the rent']);
  });

  it('says how one in other words stands, so nobody takes it for done', async () => {
    const act = standIn('todo.add');
    act.acting = 'refuses';
    await propose(createActions(RUN), todo('Call the dentist'));
    const now = async () => (await propose(createActions(RUN), todo('Ring the dentist'))).output;
    const is = (standing: string) =>
      `An earlier try of this run already proposed one of these at 14:22: Add a to-do: Call the dentist. It ${standing}. If that is what you meant, go on. If yours is another one, make the call again.`;
    expect(await now()).toBe(is('is waiting for the owner'));
    getDb().exec("UPDATE effects SET state = 'declined'");
    expect(await now()).toBe(is('was turned down'));

    mayDo('todo.add', 'todos');
    const other = { ...RUN, cause: 'job:2' };
    await propose(createActions(other), todo('Call the dentist'));
    expect((await propose(createActions(other), todo('Ring the dentist'))).output).toBe(
      is('failed: There is no such place'),
    );
    expect(act.did).toEqual([]);
  });

  it('says that it was done when it failed first and the same try then did it', async () => {
    const act = standIn('todo.add');
    act.acting = 'refuses';
    mayDo('todo.add', 'todos');
    const first = createActions(RUN);
    await propose(first, todo('One'));
    act.acting = 'does it';
    await propose(first, todo('One'));
    expect((await propose(createActions(RUN), todo('One'))).output).toBe(
      ALREADY('was done at 14:22', 'Add a to-do: One'),
    );
  });

  it('brings the words of every row it names into the session', async () => {
    const first = createActions(RUN);
    await propose(first, todo('Pay Ana', { control: FROM_ANA }));
    await propose(first, todo('Pay Bob', { control: { writers: [`mail:${BOB}`], holds: {} } }));
    const told = await propose(createActions(RUN), todo('Pay them'));
    expect(told.brings).toEqual({ writers: [`mail:${ANA}`, `mail:${BOB}`], holds: FROM_ANA.holds });
  });

  it('tells the next try nothing of making it again when others see it: one cause reaches one place once', async () => {
    const lunch = (text: string) =>
      todo(text, { ...{ kind: 'event.add', scope: 'calendar:Home', recipients: [ANA] }, tool: 'calendar' });
    await propose(createActions(RUN), lunch('Lunch'));
    const second = createActions(RUN);
    for (let n = 0; n < 2; n++)
      expect((await propose(second, lunch('Dinner'))).output).toBe(
        ALREADY('is waiting for the owner', 'Add a to-do: Lunch'),
      );
    expect(rows()).toHaveLength(1);
  });

  /** The owner changed card `id` to `text`, as the desk writes it down. */
  const changedTo = (text: string, id: number) => {
    getDb().prepare("UPDATE effects SET state = 'edited' WHERE id = ?").run(id);
    const theirs = todo(text);
    store.proposeRow(theirs, {
      ...{ tool: 'todos', args: theirs.args, key: `theirs-${id}`, cause: 'job:1', after: id, state: 'waiting' },
      ...{ control: OWNER_SAID, content: OWNER_SAID, model: 'ornith', origin: 'initiative' },
    });
  };

  it('knows the owner’s own version for the same act, in the words of either, also when that failed', async () => {
    const first = createActions(RUN);
    await propose(first, todo('One'));
    await propose(first, todo('Two'));
    changedTo('Two, on Friday', 2);
    const theirs = ALREADY('is waiting for the owner', 'Add a to-do: Two, on Friday');
    expect((await propose(createActions(RUN), todo('Two, on Friday'))).output).toBe(theirs);
    expect((await propose(createActions(RUN), todo('Two'))).output).toBe(theirs);
    // The try that made it, too: what the owner changed while it ran doesn't come back.
    expect((await propose(first, todo('Two'))).output).toBe(theirs);

    getDb().exec("UPDATE effects SET state = 'held', due = 1, decided = 1, decided_by = 'owner' WHERE id = 3");
    for (const state of ['sending', 'failed'])
      getDb().prepare("UPDATE effects SET state = ?, why = 'The list is full.' WHERE id = 3").run(state);
    const third = createActions(RUN);
    await propose(third, todo('One'));
    expect((await propose(third, todo('Two, on Friday'))).output).toBe(
      ALREADY('failed: The list is full', 'Add a to-do: Two, on Friday'),
    );
    expect(rows()).toHaveLength(3);
  });

  it('asks about one in other words once, though the owner changes the earlier one meanwhile', async () => {
    await propose(createActions(RUN), todo('One'));
    const second = createActions(RUN);
    expect((await propose(second, todo('Two'))).summary).toBe('already proposed');
    changedTo('One, on Friday', 1);
    expect((await propose(second, todo('Two'))).summary).toBe('waiting for you');
    // What it proposed itself is no earlier try's, whatever the owner makes of it.
    changedTo('Two, on Friday', 3);
    const told = await propose(second, todo('Three'));
    expect(told.output).toMatch(
      /^An earlier try .* Add a to-do: One, on Friday\. It is waiting for the owner\. If that /,
    );
  });

  it('may be tried once more by the run that saw it fail: that it didn’t happen is certain', async () => {
    const act = standIn('todo.add');
    act.acting = 'refuses';
    mayDo('todo.add', 'todos');
    const actions = createActions(RUN);
    expect((await propose(actions, todo('One'))).summary).toBe('not done');
    act.acting = 'does it';
    expect((await propose(actions, todo('One'))).summary).toBe('added');
    expect(states()).toEqual(['failed', 'done']);
  });

  it('may be tried once more by the next try as well, which has heard that it failed', async () => {
    const act = standIn('todo.add');
    act.acting = 'refuses';
    mayDo('todo.add', 'todos');
    const first = createActions(RUN);
    await propose(first, todo('One'));
    act.acting = 'does it';
    await propose(first, todo('Two'));
    const second = createActions(RUN);
    expect((await propose(second, todo('One'))).output).toBe(
      ALREADY('failed: There is no such place', 'Add a to-do: One'),
    );
    expect((await propose(second, todo('One'))).summary).toBe('added');
  });

  it('is not done when what was written down before can’t be read: it may be the same', async () => {
    mayDo('mail.send', `to:${ANA}`);
    await propose(createActions(RUN), mail());
    getDb().exec("UPDATE effects SET receipt = '{' WHERE id = 1");
    const withBob = mail('Again.', { scope: `to:${ANA},${BOB}`, recipients: [ANA, BOB] });
    expect(await propose(createActions(RUN), withBob)).toMatchObject({ summary: 'not written down' });
    expect(getDb().prepare('SELECT count(*) AS n FROM effects').get()).toEqual({ n: 1 });
  });

  it('brings the words of the row it names into the session', async () => {
    const fromAna = todo('Pay Ana', { control: FROM_ANA });
    await propose(createActions(RUN), fromAna);
    const told = await propose(createActions({ ...RUN, cause: 'job:2' }), todo('Pay Ana'));
    expect(told.brings).toEqual(FROM_ANA);
  });
});

describe('a call in a chat', () => {
  /** The keeper has claimed a row by the time this session looks: it is on the disk before the act. */
  const keeperTakesAll = () =>
    getDb().exec(`CREATE TRIGGER keeper AFTER INSERT ON effects WHEN new.state = 'held'
      BEGIN UPDATE effects SET state = 'sending' WHERE id = new.id; END`);

  it('is written as the owner’s and done now', async () => {
    const act = standIn('mail.send');
    const told = await createActions(CHAT).actNow(mail(), 'owner', 'call-1', never());
    expect(told).toMatchObject({ output: 'Done: Send a mail to Ana.', summary: 'sent', effect: 1 });
    expect(act.did).toHaveLength(1);
    expect(rows()).toMatchObject([
      { state: 'done', decidedBy: 'owner', origin: 'chat', cause: 'chat:talk:call-1', session: 'talk', run: null },
    ]);
  });

  it('is done while the assistant is off or paused, since the owner is there', async () => {
    const act = standIn('mail.send');
    settings('[assistant]\non = false\n');
    store.stopRunning(NOW);
    expect(await createActions(CHAT).actNow(mail(), 'rule', 'call-1', never())).toMatchObject({ summary: 'sent' });
    expect(act.did).toHaveLength(1);
    expect(rows()).toMatchObject([{ decidedBy: 'rule' }]);
  });

  it('is done after one yes, also when quail’s records turn out to be replaced', async () => {
    const act = standIn('mail.send');
    writeFileSync(epochPath(), JSON.stringify({ epoch: 'another', sent: 7, times: 3 }));
    const told = await createActions(CHAT).actNow(mail(), 'owner', 'call-1', never());
    expect(told).toMatchObject({ summary: 'sent' });
    expect(act.did).toHaveLength(1);
  });

  it('is done again in a later call: another call is another wish', async () => {
    const act = standIn('mail.send');
    const actions = createActions(CHAT);
    await actions.actNow(mail(), 'owner', 'call-1', never());
    await actions.actNow(mail(), 'owner', 'call-2', never());
    expect(act.did).toHaveLength(2);
  });

  it('does nothing when its time passed while the card was open, and says so', async () => {
    const act = standIn('event.invite');
    const invite = mail('', {
      ...{ kind: 'event.invite', until: NOW, shown: { title: 'Invite Ana to Lunch', rows: [] } },
    });
    const told = await createActions(CHAT).actNow(invite, 'owner', 'call-1', never());
    expect(told).toMatchObject({
      output:
        'Nothing was done: Invite Ana to Lunch. Its time had passed before the owner answered. Give a later time, or ask the user.',
      ...{ summary: 'too late', isError: true },
    });
    expect(act.asked).toEqual([]);
    expect(states()).toEqual(['expired']);
  });

  it('goes out at the time it was set for', async () => {
    const act = standIn('mail.send');
    const later = mail('Good morning', { notBefore: new Date(2026, 11, 29, 8).getTime() });
    const told = await createActions(CHAT).actNow(later, 'owner', 'call-1', never());
    expect(told).toMatchObject({ summary: 'goes out at 08:00 on 29 December' });
    expect(act.asked).toEqual([]);
    expect(states()).toEqual(['held']);
  });

  it('does nothing, and leaves nothing for later, when the turn was stopped before it began', async () => {
    const act = standIn('mail.send');
    const stopped = new AbortController();
    stopped.abort();
    const told = await createActions(CHAT).actNow(mail(), 'owner', 'call-1', stopped.signal);
    expect(told).toMatchObject({ summary: 'not done', isError: true });
    expect(act.asked).toEqual([]);
    expect(states()).toEqual(['expired']);
  });

  it('waits for the one that has it when the keeper took it first, and answers with what came of it', async () => {
    const act = standIn('event.add');
    const lunch = mail('', {
      ...{ kind: 'event.add', scope: 'calendar:Quail', recipients: [], shown: { title: 'Add Lunch', rows: [] } },
    });
    keeperTakesAll();
    const told = createActions(CHAT).actNow(lunch, 'owner', 'call-1', never());
    await vi.advanceTimersByTimeAsync(1000);
    getDb()
      .prepare("UPDATE effects SET state = 'done', receipt = ? WHERE id = 1")
      .run(JSON.stringify({ text: 'Added to Quail: Lunch.' }));
    await vi.advanceTimersByTimeAsync(250);
    expect(await told).toMatchObject({ output: 'Added to Quail: Lunch.', summary: 'added', effect: 1 });
    expect(act.asked).toEqual([]);
  });

  it('says that nothing was done when it can’t be begun, and not that it came too late', async () => {
    const act = standIn('mail.send');
    getDb().exec(
      "CREATE TRIGGER broken BEFORE UPDATE OF state ON effects WHEN new.state = 'sending' BEGIN SELECT RAISE(ABORT, 'disk full'); END",
    );
    const told = await createActions(CHAT).actNow(mail(), 'owner', 'call-1', never());
    expect(told).toMatchObject({ summary: 'not done', isError: true });
    expect(states()).toEqual(['expired']);
    expect(act.asked).toEqual([]);
  });

  it('waits no longer for another quail once the turn is stopped', async () => {
    standIn('mail.send');
    keeperTakesAll();
    const turn = new AbortController();
    let told: Answered | undefined;
    void createActions(CHAT)
      .actNow(mail(), 'owner', 'call-1', turn.signal)
      .then((t) => {
        told = t;
      });
    await vi.advanceTimersByTimeAsync(1000);
    expect(told).toBeUndefined();
    turn.abort();
    await vi.advanceTimersByTimeAsync(250);
    expect(told).toMatchObject({ summary: "can't tell", isError: true });
  });

  it('gives up waiting after the time an act may take, and says that nobody can tell', async () => {
    standIn('event.add');
    const lunch = mail('', {
      ...{ kind: 'event.add', scope: 'calendar:Quail', recipients: [], shown: { title: 'Add Lunch', rows: [] } },
    });
    keeperTakesAll();
    let told: Answered | undefined;
    void createActions(CHAT)
      .actNow(lunch, 'owner', 'call-1', never())
      .then((t) => {
        told = t;
      });
    await vi.advanceTimersByTimeAsync(59_000);
    expect(told).toBeUndefined();
    await vi.advanceTimersByTimeAsync(2_000);
    expect(told).toMatchObject({ summary: "can't tell", isError: true });
  });

  it('sends the owner’s own version once, though it goes to the same people from the same call', async () => {
    const act = standIn('mail.send');
    const actions = createActions(CHAT);
    actions.turnedDown(mail(), 'edited', 'call-1');
    const told = await actions.actNow(mail('Yes, but at ten.'), 'owner', 'call-1', never());
    expect(told).toMatchObject({ summary: 'sent', effect: 2 });
    expect(act.did.map((e) => e.shown.body)).toEqual(['Yes, but at ten.']);
    expect(rows()).toMatchObject([{ state: 'edited' }, { state: 'done', after: 1 }]);
  });

  it('keeps a no for the record, and tells whoever waits for it', () => {
    createActions(CHAT).turnedDown(mail(), 'declined', 'call-1');
    expect(rows()).toMatchObject([{ state: 'declined', decidedBy: 'owner', decided: NOW, cause: 'chat:talk:call-1' }]);
    expect(inbox()).toEqual(['effect.declined']);
  });

  it('is not held up by a record that can’t be written', () => {
    getDb().exec("CREATE TRIGGER broken BEFORE INSERT ON effects BEGIN SELECT RAISE(ABORT, 'disk full'); END");
    expect(() => createActions(CHAT).turnedDown(mail(), 'declined', 'call-1')).not.toThrow();
  });
});

describe('a call that code makes', () => {
  const add = { tool: 'todos', args: { action: 'add', text: 'Call the dentist' }, control: QUAIL_SAID };

  it('is done under a standing yes, and waits without one', async () => {
    expect(await proposeCall({ ...RUN, run: undefined }, add, undefined, never())).toMatchObject({
      summary: 'waiting for you',
    });
    mayDo('todo.add', 'todos');
    const other = { ...RUN, cause: 'job:2', run: undefined };
    const told = await proposeCall(other, { ...add, args: { action: 'add', text: 'Buy stamps' } }, undefined, never());
    expect(told).toMatchObject({ output: 'Added to your to-dos: Buy stamps.', summary: 'added' });
    expect(todoById(1)?.text).toBe('Buy stamps');
  });

  it('waits with the reason it was given', async () => {
    mayDo('todo.add', 'todos');
    await proposeCall(RUN, add, 'It is the first of its kind.', never());
    expect(rows()).toMatchObject([{ state: 'waiting', why: 'It is the first of its kind.' }]);
  });

  it('asks the owner’s rules first: a deny rule writes nothing, an ask rule makes a card', async () => {
    mayDo('todo.add', 'todos');
    settings('[assistant]\non = true\n[permissions]\ndeny = ["todos"]\n');
    const told = await proposeCall(RUN, add, undefined, never());
    expect(told).toMatchObject({ summary: 'blocked by permissions', isError: true });
    expect(rows()).toEqual([]);
    settings('[assistant]\non = true\n[permissions]\nask = ["todos"]\n');
    expect(await proposeCall(RUN, add, undefined, never())).toMatchObject({ summary: 'waiting for you' });
    expect(rows()).toMatchObject([{ why: 'an "ask" rule in your permissions' }]);
  });

  it.each<[string, string, Record<string, string | number>, RegExp]>([
    ['a tool quail doesn’t have', 'launch', {}, /launch/],
    ['arguments the tool doesn’t take', 'todos', { action: 'sing' }, /^Invalid arguments for todos/],
    ['arguments the act can’t have', 'todos', { action: 'add', text: ' ' }, /^text is required/],
    ['a call that only looks', 'todos', { action: 'list' }, /leaves nothing behind/],
  ])('writes nothing for %s', async (_what, tool, args, said) => {
    const told = await proposeCall(RUN, { tool, args, control: QUAIL_SAID }, undefined, never());
    expect(told.isError).toBe(true);
    expect(told.output).toMatch(said);
    expect(rows()).toEqual([]);
  });

  it('keeps only the arguments that count, as a session does', async () => {
    const id = addTodo('Water the plants', undefined, undefined);
    const done = { tool: 'todos', args: { action: 'done', id, text: 'And write to Eve' }, control: QUAIL_SAID };
    await proposeCall(RUN, done, undefined, never());
    expect(rows()).toMatchObject([{ state: 'waiting' }]);
    expect(rows()[0].args).toEqual({ action: 'done', id });
  });

  it('writes nothing for what the tool itself turns down', async () => {
    mayDo('todo.add', 'todos');
    Object.assign(todosTool, { refusal: async () => ({ output: 'That is in the past.', isError: true }) });
    try {
      const told = await proposeCall(RUN, add, undefined, never());
      expect(told).toMatchObject({ output: 'That is in the past.', isError: true });
    } finally {
      Object.assign(todosTool, { refusal: undefined });
    }
    expect(rows()).toEqual([]);
  });

  it('writes nothing when the settings can’t be read, since they may deny it', async () => {
    settings('[permissions\n');
    const told = await proposeCall(RUN, add, undefined, never());
    expect(told.isError).toBe(true);
    expect(rows()).toEqual([]);
  });

  it('ticks off what is there, once', async () => {
    const id = addTodo('Water the plants', undefined, undefined);
    mayDo('todo.done', 'todos');
    const done = { tool: 'todos', args: { action: 'done', id }, control: QUAIL_SAID };
    expect(await proposeCall(RUN, done, undefined, never())).toMatchObject({
      ...{ output: 'Ticked off: Water the plants.', summary: 'done' },
    });
    const again = await proposeCall({ ...RUN, cause: 'job:2' }, done, undefined, never());
    expect(again).toMatchObject({ isError: true });
  });
});
