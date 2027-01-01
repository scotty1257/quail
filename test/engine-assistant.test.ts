import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, type Mock, vi } from 'vitest';
import { settleAfterStart } from '../src/autonomy/desk';
import type { EffectRow } from '../src/autonomy/effect';
import { CONFIG_FIELDS, type ConfigField } from '../src/config/fields';
import { FRAME_EVERY_MS, type OwnKeeper, SETTLE_AFTER_MS, settleOnceStarted } from '../src/engine/assistant';
import { serveChannel } from '../src/engine/channel';
import { type HubClientOptions, SessionHub } from '../src/engine/hub';
import { assistantFrame, type Frame, type Method, methodSchemas } from '../src/engine/protocol';
import { MAX_FRAME_BYTES, PROTOCOL, RECEIPTS_AT_ONCE } from '../src/engine/protocol/version';
import type { AssistantView, EffectView } from '../src/interaction/assistant';
import { A_MOMENT_MS } from '../src/interaction/assistantcard';
import type { KeeperState } from '../src/keeper/types';
import { setUpMail } from '../src/mail/setup';
import { configPath, dataDir } from '../src/paths';
import { closeDb, getDb } from '../src/store/db';
import {
  ANA,
  ask,
  assistantAtWork,
  assistantConfig,
  assistantGone,
  became,
  goingOut,
  liveGrants,
  mail,
  mayDo,
  propose,
  reminder,
  settings,
  stateOf,
} from './fakes/assistant-rows';
import { type FakePerformer, standIn } from './fakes/performers';
import { NO_LOCAL_SERVER, realTempDir } from './helpers';

vi.mock('../src/autonomy/perform', async (real) => (await import('./fakes/performers')).withStandIns(await real()));
vi.mock('../src/tools/assistant/effecttools', async (real) =>
  (await import('./fakes/effect-tools')).withFakeTools(await real()),
);
vi.mock('../src/mail/setup', async (real) => ({ ...(await real<object>()), setUpMail: vi.fn() }));
vi.mock('node:child_process', async (real) => ({ ...(await real<object>()), spawn: vi.fn() }));

/*
 * The assistant's methods over the real hub: who may ask for which, by the connection and never by what a request says,
 * and what a page hears of it.
 */

/** A model that isn't on this Mac. */
const HOSTED = 'openrouter/some/model';

let hub: SessionHub;
let sent: FakePerformer;
let keeper: { state: KeeperState; poke: Mock<OwnKeeper['poke']>; lookAt: Mock<OwnKeeper['lookAt']> };

/** `isHere`: the engine of Quail.app, where the assistant works. Without it, quail web. */
function start({ isHere = true } = {}): SessionHub {
  const config = { ...assistantConfig(), local: { ...assistantConfig().local, ...NO_LOCAL_SERVER } };
  const offeredModels = async () => ({ ids: [HOSTED], incomplete: false });
  return new SessionHub({ config, roots: [dataDir()], voice: false, offeredModels, ...(isHere ? { keeper } : {}) });
}

beforeEach(() => {
  assistantAtWork();
  sent = standIn('mail.send');
  vi.mocked(setUpMail).mockResolvedValue({ ok: true, text: 'Quail can read your mail.' });
  keeper = { state: 'working', poke: vi.fn(), lookAt: vi.fn() };
  hub = start();
});
afterEach(async () => {
  await hub.closeAll();
  assistantGone();
});

type Reply = Extract<Frame, { kind: 'reply' }>;
type Outcome = { ok: true; result: Record<string, unknown> } | { ok: false; error: { code: string; message: string } };

const APP: HubClientOptions = { operator: true };
/** A browser that is signed in, as whoever has its cookie is. */
const BROWSER: HubClientOptions = { signIn: 'the laptop', fresh: () => false };
/** The same within five minutes of a passkey check. */
const CONFIRMED: HubClientOptions = { signIn: 'the laptop', fresh: () => true };

let asked = 0;
function connect(o: HubClientOptions, on = hub) {
  const frames: Frame[] = [];
  const connection = on.attach({ send: (frame) => void frames.push(frame) }, o);
  const reply = (id: string) => frames.find((f): f is Reply => f.kind === 'reply' && f.requestId === id);
  /** Asks as a page does, and gives what the engine answers. */
  const askFor = async (method: Method, params: unknown, requestId = `r${++asked}`): Promise<Outcome> => {
    methodSchemas[method].parse(params);
    const handled = connection.handle({ kind: 'request', requestId, method, params } as never);
    // What waits for a clock is answered as it goes on.
    while (!reply(requestId)) await vi.advanceTimersByTimeAsync(50);
    await Promise.race([handled, vi.advanceTimersByTimeAsync(0)]);
    return reply(requestId) as Outcome;
  };
  const told = () => frames.filter((f) => f.kind === 'assistant');
  return { askFor, frames, told, handle: connection.handle, detach: connection.detach };
}

const yesTo = ({ id, digest, why }: EffectRow, more: object = {}) => ({
  ...{ id, digest, answer: 'yes', ...(why === null ? {} : { why }) },
  ...more,
});

/** What a request was answered with, when it was not refused. */
function resultOf<T>(outcome: Outcome): T {
  if (!outcome.ok) throw new Error(outcome.error.message);
  return outcome.result as T;
}
const viewIn = (outcome: Outcome) => resultOf<{ view: AssistantView }>(outcome).view;
const text = (outcome: Outcome) => (outcome.ok ? String(outcome.result.text) : outcome.error.message);

describe('who may ask the assistant for what', () => {
  /** Something to ask for with each method. That the table has them all is checked below. */
  const PARAMS: Record<Extract<Method, `assistant.${string}`>, unknown> = {
    'assistant.get': {},
    'assistant.receipts': {},
    'assistant.answer': { id: 1, digest: 'd', answer: 'no' },
    'assistant.reply': { question: 1, answer: 'Tuesday' },
    'assistant.takeBack': { id: 1 },
    'assistant.sendNow': { id: 1 },
    'assistant.settle': { id: 1, happened: true },
    'assistant.again': { id: 1 },
    'assistant.wrong': { id: 1 },
    'assistant.pause': {},
    'assistant.resume': {},
    'assistant.notNow': { effect: 1 },
    'assistant.end': { grant: 1 },
    'assistant.goOn': { grant: 1 },
    'assistant.refresh': { source: 'mail' },
    'assistant.allow': { starter: 'reminders' },
    'assistant.renew': { grant: 1 },
    'assistant.permission': { name: 'calendar' },
    'assistant.setUp': { outcome: 'day', choice: 'no' },
    'assistant.mailSetup': { address: 'me@example.com', password: 'secret' },
    'assistant.phone': { believe: 'a-passkey' },
    'assistant.nudge.react': { id: 1, reaction: 'later' },
    'assistant.nudge.draft': { id: 1 },
    'assistant.want.add': { words: 'the invoice comes' },
    'assistant.want.end': { id: 1 },
    'assistant.tone.set': { nudge: 1, for: 'person', say: 'never' },
    'assistant.tone.end': { id: 1 },
    'assistant.digest': {},
  };
  const AT_THE_MAC = [
    ...['assistant.allow', 'assistant.renew', 'assistant.permission'],
    ...['assistant.setUp', 'assistant.mailSetup', 'assistant.phone', 'assistant.nudge.draft', 'assistant.want.add'],
  ];
  const all = Object.keys(PARAMS) as (keyof typeof PARAMS)[];

  it('has a row here for every method', () => {
    expect(all.sort()).toEqual(
      Object.keys(methodSchemas)
        .filter((m) => m.startsWith('assistant.'))
        .sort(),
    );
  });

  it.each(all)('%s', async (method) => {
    const isRefused = async (o: HubClientOptions) => {
      const reply = await connect(o).askFor(method, PARAMS[method]);
      return !reply.ok && reply.error.code === 'untrusted';
    };
    expect(await isRefused(APP)).toBe(false);
    // Confirming with a passkey gives no more here: whoever has it isn't in front of the Mac.
    for (const browser of [BROWSER, CONFIRMED]) expect(await isRefused(browser)).toBe(AT_THE_MAC.includes(method));
  });

  it('takes one whose transport says nothing of a passkey for whoever has the cookie', async () => {
    const reply = await connect({}).askFor('config.set', { key: 'share.mail', value: true });
    expect(reply).toMatchObject({ ok: false, error: { code: 'needsPasskey' } });
  });

  it('does nothing of what is refused', async () => {
    const page = connect(CONFIRMED);
    const before = readFileSync(configPath(), 'utf8');
    for (const method of AT_THE_MAC as (keyof typeof PARAMS)[])
      expect(await page.askFor(method, PARAMS[method])).toEqual({
        ...{ kind: 'reply', requestId: expect.any(String), ok: false },
        error: { code: 'untrusted', message: 'You can do that in Quail on your Mac.' },
      });
    expect(setUpMail).not.toHaveBeenCalled();
    expect(liveGrants()).toEqual([]);
    expect(readFileSync(configPath(), 'utf8')).toBe(before);
  });

  it('gives a standing yes with a card in the app alone, and there only when its sentence was read', async () => {
    const card = propose(mail());
    for (const browser of [BROWSER, CONFIRMED]) {
      const reply = await connect(browser).askFor('assistant.answer', yesTo(card, { fromNowOn: true }));
      expect(reply).toMatchObject({ ok: false, error: { code: 'invalid' } });
      expect(text(reply)).toBe('You can allow that in Quail on your Mac. Press Do it for this one.');
    }
    expect([stateOf(card.id), sent.did.length, liveGrants().length]).toEqual(['waiting', 0, 0]);

    const app = connect(APP);
    const first = await app.askFor('assistant.answer', yesTo(card, { fromNowOn: true }));
    const { said } = resultOf<{ said: string }>(first);
    expect(first).toMatchObject({ ok: true, result: { text: expect.stringContaining(said) } });
    expect(stateOf(card.id)).toBe('waiting');
    expect((await app.askFor('assistant.answer', yesTo(card, { fromNowOn: true, said }))).ok).toBe(true);
    expect([stateOf(card.id), liveGrants().length]).toEqual(['done', 1]);
    expect(getDb().prepare('SELECT made_on AS "on" FROM grants').get()?.on).toBe('desktop');
  });

  it('writes down where the owner was, by the connection', async () => {
    const [one, two, three] = [propose(mail('One')), propose(mail('Two')), propose(mail('Three'))];
    await connect(APP).askFor('assistant.answer', yesTo(one));
    await connect(BROWSER).askFor('assistant.answer', yesTo(two));
    await connect(CONFIRMED).askFor('assistant.answer', yesTo(three));
    const on = getDb().prepare('SELECT decided_on AS "on" FROM effects ORDER BY id').all();
    expect(on.map((row) => row.on)).toEqual(['desktop', 'web', 'passkey']);
  });

  it('asks at each request whether the check still counts', async () => {
    let isFresh = true;
    const page = connect({ signIn: 'the laptop', fresh: () => isFresh });
    expect((await page.askFor('config.set', { key: 'share.mail', value: true })).ok).toBe(true);
    isFresh = false;
    const later = await page.askFor('config.set', { key: 'share.calendar', value: true });
    expect(later).toMatchObject({ error: { code: 'needsPasskey' } });
  });

  it('has no other way in through a command', async () => {
    const card = propose(mail());
    const page = connect(BROWSER);
    const session = await page.askFor('session.open', { cwd: dataDir(), mode: 'chat' });
    const { sessionId } = resultOf<{ sessionId: string }>(session);
    for (const line of [`/assistant yes ${card.id}`, '/assistant on', '/assistant may allow reminders'])
      await page.askFor('command.invoke', { sessionId, line });
    const opened = page.frames.filter((f) => f.kind === 'event' && f.controller?.kind === 'client.effect');
    expect(opened).toHaveLength(3);
    expect(opened[0]).toMatchObject({ controller: { effect: 'open', surface: 'assistant' } });
    expect([stateOf(card.id), sent.did.length]).toEqual(['waiting', 0]);
  });
});

describe('what a browser may set', () => {
  /** While the assistant is on, as it is here. */
  const NEEDS_PASSKEY = [
    ...['assistant.on', 'assistant.initiative', 'assistant.quietHours', 'assistant.digests', 'assistant.noticeDetails'],
    ...['assistant.spendPerDay', 'assistant.travelBy', 'assistant.travelFrom', 'assistant.phone'],
    ...['assistant.openAtLogin', 'sources.calendar', 'sources.reminders', 'sources.mail', 'share.calendar'],
    ...['share.mail', 'models.assistant', 'models.chat'],
  ];
  /** Another value than there is, of the field's kind. */
  const otherThan = ({ kind, choices, key }: ConfigField, now: unknown) => {
    if (kind === 'number') return Number(now) + 1;
    return choices?.find((c) => c !== now) ?? (key === 'assistant.quietHours' ? '21:00-06:00' : 'another');
  };
  const setNow = (key: string) =>
    key.split('.').reduce<unknown>((at, name) => (at as Record<string, unknown>)?.[name], assistantConfig());

  /** What came of setting each one, by its key. */
  async function setEach(o: HubClientOptions, value: (f: ConfigField) => unknown, on = hub) {
    const page = connect(o, on);
    const came: Record<string, string> = {};
    for (const field of CONFIG_FIELDS) {
      const reply = await page.askFor('config.set', { key: field.key, value: value(field) });
      came[field.key] = reply.ok ? 'ok' : reply.error.code;
    }
    return came;
  }
  const keysWith = (came: Record<string, string>, what: string) =>
    Object.keys(came)
      .filter((key) => came[key] === what)
      .sort();

  it('needs a passkey for each setting that turns something on or lets data out, and no other', async () => {
    const other = (f: ConfigField) => (f.kind === 'bool' ? true : otherThan(f, setNow(f.key)));
    const came = await setEach(BROWSER, other);
    expect(keysWith(came, 'needsPasskey')).toEqual([...NEEDS_PASSKEY].sort());
    // What runs on the Mac without a person stays with whoever sits there, passkey or not.
    const operators = keysWith(came, 'untrusted');
    expect(operators).toContain('mail.smtp');
    expect(operators).toContain('autoApprove');
    const confirmed = await setEach(CONFIRMED, other);
    expect(keysWith(confirmed, 'untrusted')).toEqual(operators);
    expect(keysWith(confirmed, 'needsPasskey')).toEqual([]);
    expect(keysWith(await setEach(APP, other), 'needsPasskey')).toEqual([]);
  });

  it('turns each switch off without one', async () => {
    const switches = CONFIG_FIELDS.filter((f) => f.kind === 'bool' && NEEDS_PASSKEY.includes(f.key));
    expect(switches.length).toBeGreaterThan(8);
    const page = connect(BROWSER);
    for (const { key } of switches) expect((await page.askFor('config.set', { key, value: false })).ok).toBe(true);
    expect(readFileSync(configPath(), 'utf8')).toMatch(/\[assistant\][^[]*on = false/);
  });

  it('takes nothing but the switch itself for turning it off', async () => {
    const page = connect(BROWSER);
    for (const value of ['', 0, 'false'])
      expect(await page.askFor('config.set', { key: 'sources.mail', value })).toMatchObject({
        error: { code: 'needsPasskey' },
      });
  });

  it('needs one for the chat’s model too while the assistant is on, which works with it', async () => {
    const chat = { key: 'models.chat', value: HOSTED };
    expect(await connect(BROWSER).askFor('config.set', chat)).toMatchObject({ error: { code: 'needsPasskey' } });
    expect(readFileSync(configPath(), 'utf8')).not.toContain('openrouter');
    for (const who of [CONFIRMED, APP]) expect((await connect(who).askFor('config.set', chat)).ok).toBe(true);

    settings('[assistant]\non = false\n');
    expect((await connect(BROWSER).askFor('config.set', chat)).ok).toBe(true);
    settings('[assistant');
    expect(await connect(BROWSER).askFor('config.set', chat)).toMatchObject({ error: { code: 'needsPasskey' } });
  });

  describe('with /model save', () => {
    /** Moves a new conversation to another model and has that one kept for its mode. Gives the answer, and what was said. */
    async function save(o: HubClientOptions, mode = 'chat') {
      const page = connect(o);
      const opened = await page.askFor('session.open', { cwd: dataDir(), mode });
      const { sessionId } = resultOf<{ sessionId: string }>(opened);
      const type = (line: string) => page.askFor('command.invoke', { sessionId, line });
      expect((await type(`/model ${HOSTED}`)).ok).toBe(true);
      const before = page.frames.length;
      const reply = await type('/model save');
      const said = page.frames.slice(before).flatMap((f) => {
        return f.kind === 'event' && f.event?.type === 'notice' ? [f.event.text] : [];
      });
      return { reply, said };
    }
    const saved = () => readFileSync(configPath(), 'utf8').includes(HOSTED);

    it('needs one for the chat’s model while the assistant is on, as the setting itself does', async () => {
      const refused = await save(BROWSER);
      const message = 'Confirm it is you, to change what quail may do.';
      expect(refused.reply).toMatchObject({ ok: false, error: { code: 'needsPasskey', message } });
      expect([refused.said, saved()]).toEqual([[], false]);

      for (const who of [CONFIRMED, APP]) {
        settings();
        const { reply, said } = await save(who);
        expect([reply.ok, saved()]).toEqual([true, true]);
        expect(said).toEqual([expect.stringContaining(`Saved: chat mode now starts with ${HOSTED}`)]);
      }
    });

    it('needs none for another mode, nor while the assistant is off', async () => {
      expect([(await save(BROWSER, 'code')).reply.ok, saved()]).toEqual([true, true]);
      settings('[assistant]\non = false\n');
      expect([(await save(BROWSER)).reply.ok, saved()]).toEqual([true, true]);
    });
  });

  it('says what the owner confirms', async () => {
    const reply = await connect(BROWSER).askFor('config.set', { key: 'sources.mail', value: true });
    expect(text(reply)).toBe('Confirm it is you, to change what quail may do.');
  });

  it('shows these settings as ones it can change, and those of the machine as ones it can not', async () => {
    const reply = await connect(BROWSER).askFor('config.fields', {});
    const { fields } = resultOf<{ fields: { key: string; editable: boolean }[] }>(reply);
    const editable = Object.fromEntries(fields.map((f) => [f.key, f.editable]));
    for (const key of NEEDS_PASSKEY) expect([key, editable[key]]).toEqual([key, true]);
    expect([editable['mail.smtp'], editable.sandbox]).toEqual([false, false]);
  });

  it('has the keeper look at the setting that was saved', async () => {
    await connect(APP).askFor('config.set', { key: 'sources.mail', value: true });
    expect(keeper.poke).toHaveBeenCalledWith('setting');
  });
});

describe('quail web, where the assistant does not work', () => {
  const ON_THE_MAC = 'The assistant works on your Mac. Here you can answer what it asks, and talk.';
  beforeEach(async () => {
    await hub.closeAll();
    hub = start({ isHere: false });
  });

  it('says so on its page', async () => {
    const view = viewIn(await connect(BROWSER).askFor('assistant.get', {}));
    expect([view.state, view.status]).toEqual(['elsewhere', ON_THE_MAC]);
  });

  it('turns nothing on there, with a passkey or without, and turns it off at once', async () => {
    for (const browser of [BROWSER, CONFIRMED]) {
      const page = connect(browser);
      for (const key of ['assistant.on', 'sources.mail', 'sources.calendar', 'sources.reminders']) {
        const reply = await page.askFor('config.set', { key, value: true });
        expect(reply).toMatchObject({ ok: false, error: { code: 'unavailable', message: ON_THE_MAC } });
        expect((await page.askFor('config.set', { key, value: false })).ok).toBe(true);
      }
    }
    expect(readFileSync(configPath(), 'utf8')).not.toMatch(/(on|mail|calendar|reminders) = true/);
  });

  it('has nothing to look at', async () => {
    const reply = await connect(BROWSER).askFor('assistant.refresh', { source: 'mail' });
    expect(reply).toMatchObject({ ok: false, error: { code: 'unavailable', message: ON_THE_MAC } });
  });
});

describe('a request to the assistant', () => {
  it('is done once when it came twice', async () => {
    const card = propose(mail());
    const page = connect(BROWSER);
    const [first, second] = await Promise.all([
      page.askFor('assistant.answer', yesTo(card)),
      page.askFor('assistant.answer', yesTo(card)),
    ]);
    expect(sent.did).toHaveLength(1);
    expect([first.ok, second.ok].sort()).toEqual([false, true]);
    expect(text(first.ok ? second : first)).toBe('That was already answered, or it is too late for it.');
  });

  it('is done once for one id, however often that comes, and each time has the same reply', async () => {
    const card = propose(mail());
    const page = connect(BROWSER);
    const send = () =>
      page.handle({ kind: 'request', requestId: 'same', method: 'assistant.answer', params: yesTo(card) } as never);
    await Promise.all([send(), send()]);
    await send();
    const replies = page.frames.filter((f) => f.kind === 'reply');
    const done = { ok: true, result: { text: `Done: ${card.shown.title}.` } };
    expect(replies).toEqual(Array(3).fill({ kind: 'reply', requestId: 'same', ...done }));
    expect(sent.did).toHaveLength(1);
    const back = await page.askFor('request.outcome', { asked: 'same' });
    expect(resultOf(back)).toEqual({ reply: done });
  });

  it('is another one from another sign-in, whatever its id', async () => {
    const [first, second] = [propose(mail('One')), propose(mail('Two'))];
    await connect(BROWSER).askFor('assistant.answer', yesTo(first), 'same');
    await connect({ signIn: 'the phone' }).askFor('assistant.answer', yesTo(second), 'same');
    expect(sent.did.map((e) => e.id)).toEqual([first.id, second.id]);
  });

  it('can be asked about by the page whose connection dropped, and by no other sign-in', async () => {
    const card = propose(mail());
    const page = connect(BROWSER);
    const reply = await page.askFor('assistant.answer', yesTo(card), 'lost');
    page.detach();
    const outcome = async (o: HubClientOptions) => {
      const back = await connect(o).askFor('request.outcome', { asked: 'lost' });
      return resultOf<{ reply: unknown }>(back).reply;
    };
    expect(await outcome(BROWSER)).toEqual({ ok: true, result: resultOf(reply) });
    expect(await outcome({ signIn: 'somebody else', fresh: () => true })).toBeNull();
  });

  it('is refused once the page was told that it never came', async () => {
    const card = propose(mail());
    const page = connect(BROWSER);
    await page.askFor('request.outcome', { asked: 'late' });
    const reply = await page.askFor('assistant.answer', yesTo(card), 'late');
    expect(reply).toMatchObject({ ok: false, error: { code: 'cancelled' } });
    expect(stateOf(card.id)).toBe('waiting');
  });

  it('is answered in a moment while what it began goes on, and the page hears of the end', async () => {
    const card = propose(mail());
    let finish = () => {};
    const isDone = new Promise<void>((resolve) => {
      finish = resolve;
    });
    const act = sent.act.bind(sent);
    sent.act = async (e, o) => {
      await isDone;
      return act(e, o);
    };
    const page = connect(APP);
    const at = Date.now();
    const reply = await page.askFor('assistant.answer', yesTo(card));
    expect(Date.now() - at).toBeLessThan(2 * A_MOMENT_MS);
    expect(text(reply)).toMatch(/^Quail is working on it\. .*Quitting Quail stops it/);
    expect(stateOf(card.id)).toBe('sending');
    const heard = page.told().length;
    finish();
    await vi.advanceTimersByTimeAsync(2 * FRAME_EVERY_MS);
    expect(stateOf(card.id)).toBe('done');
    expect(page.told().length).toBeGreaterThan(heard);
  });

  it('says in a sentence that something broke, and keeps that as its answer', async () => {
    const page = connect(BROWSER);
    getDb().exec('DROP TABLE questions');
    const reply = await page.askFor('assistant.reply', { question: 1, answer: 'Tuesday' });
    expect(reply.ok).toBe(false);
    const got = await page.askFor('assistant.get', {});
    expect(got).toMatchObject({ ok: false, error: { code: 'unavailable' } });
  });
});

describe('each method of the assistant', () => {
  it('does what its button says', async () => {
    const page = connect(BROWSER);
    const question = ask('When shall it be?', ['Monday', 'Tuesday']);
    expect(text(await page.askFor('assistant.reply', { question, answer: 'Tuesday' }))).toBe('Quail has your answer.');

    const refused = propose(mail('No'));
    const { id, digest } = refused;
    expect(text(await page.askFor('assistant.answer', { id, digest, answer: 'no' }))).toBe("Quail won't do that.");

    const grant = mayDo();
    const [stopped, now] = [goingOut(mail('Stop'), grant), goingOut(mail('Now'), grant)];
    expect((await page.askFor('assistant.sendNow', { id: now.id })).ok).toBe(true);
    expect(sent.did.map((e) => e.id)).toEqual([now.id]);
    expect(text(await page.askFor('assistant.takeBack', { id: stopped.id }))).toMatch(/^Stopped\./);
    expect(stateOf(stopped.id)).toBe('stopped');
    expect(text(await page.askFor('assistant.again', { id: stopped.id }))).toBe('It waits for your answer again.');
    expect(text(await page.askFor('assistant.wrong', { id: now.id }))).toMatch(/^Noted\./);

    const lost = became(propose(mail('Lost')), 'unknown');
    expect(text(await page.askFor('assistant.settle', { id: lost, happened: true }))).toBe('Noted: it was done.');

    const notNow = await page.askFor('assistant.notNow', { effect: now.id, forGood: true });
    expect(text(notNow)).toBe("Quail doesn't offer this again.");
    expect(text(await page.askFor('assistant.end', { grant }))).toBe('Quail asks each time from now on.');
  });

  it('pauses until a time, and has the keeper look when it goes on', async () => {
    const page = connect(BROWSER);
    const until = Date.now() + 3_600_000;
    await page.askFor('assistant.pause', { until });
    expect(viewIn(await page.askFor('assistant.get', {})).paused?.until).toBe(until);
    expect(keeper.poke).toHaveBeenLastCalledWith('row');
    expect(text(await page.askFor('assistant.resume', {}))).toBe('Quail goes on.');
    expect(keeper.poke).toHaveBeenCalledWith('resume');
  });

  it('sets a thing up with what the owner read, and has the keeper read the settings again', async () => {
    const app = connect(APP);
    const params = { outcome: 'day', choice: 'here', from: 'Delft', by: 'bike' };
    const first = await app.askFor('assistant.setUp', params);
    const said = first.ok ? first.result.said : undefined;
    const done = said === undefined ? first : await app.askFor('assistant.setUp', { ...params, said });
    expect(text(done)).toBe('Quail is set up for that.');
    expect(readFileSync(configPath(), 'utf8')).toMatch(/travelFrom = "Delft"/);
    expect(keeper.poke).toHaveBeenCalledWith('setting');
  });

  it('looks at a source again when it is on, and says when it is not', async () => {
    settings('[assistant]\non = true\n[sources]\nmail = true\n');
    const page = connect(BROWSER);
    expect(text(await page.askFor('assistant.refresh', { source: 'mail' }))).toBe('Quail looks again.');
    expect(keeper.lookAt.mock.calls).toEqual([['mail']]);
    // The Mac didn't sleep: told that, the keeper would hold everything back for a while.
    expect(keeper.poke).not.toHaveBeenCalled();
    const reply = await page.askFor('assistant.refresh', { source: 'calendar' });
    expect(reply).toMatchObject({ ok: false, error: { code: 'invalid' } });
    expect(text(reply)).toBe("Quail doesn't look there now. Turn Calendar on first.");
    expect(keeper.lookAt).toHaveBeenCalledOnce();
  });

  it('looks nowhere while it is paused, and says that it is', async () => {
    settings('[assistant]\non = true\n[sources]\nmail = true\n');
    const page = connect(BROWSER);
    await page.askFor('assistant.pause', {});
    const reply = await page.askFor('assistant.refresh', { source: 'mail' });
    expect(reply).toMatchObject({ ok: false, error: { code: 'invalid' } });
    expect(text(reply)).toBe('Paused. Nothing is watched, recorded or sent.');
    expect(keeper.lookAt).not.toHaveBeenCalled();
  });

  it('hears that something was not done, and puts an offer away for a month or for good', async () => {
    const page = connect(BROWSER);
    const lost = became(propose(mail('Lost')), 'unknown');
    const settled = await page.askFor('assistant.settle', { id: lost, happened: false });
    expect(text(settled)).toBe('Noted: it was not done. You can have quail ask again.');
    expect(stateOf(lost)).toBe('failed');

    const effect = became(propose(mail('Often')), 'done');
    const said = "Quail doesn't offer this for 30 days.";
    expect(text(await page.askFor('assistant.notNow', { effect }))).toBe(said);
    expect(text(await page.askFor('assistant.notNow', { effect, forGood: false }))).toBe(said);
  });

  it('goes on with a standing yes the owner was asked about, from a browser too, and not with one that ended', async () => {
    const page = connect(BROWSER);
    const grant = mayDo();
    const goOn = await page.askFor('assistant.goOn', { grant }, 'go-on');
    expect(goOn).toMatchObject({ ok: true, result: { text: 'Quail goes on, and you can still undo each one.' } });
    expect(liveGrants()).toHaveLength(1);
    // Made again, it would count the owner's take-backs from then on: one id is done once.
    const back = await page.askFor('request.outcome', { asked: 'go-on' });
    expect(resultOf(back)).toEqual({ reply: { ok: true, result: resultOf(goOn) } });
    await page.askFor('assistant.end', { grant });
    const ended = await page.askFor('assistant.goOn', { grant });
    expect(ended).toMatchObject({ ok: false, error: { code: 'invalid', message: 'That one has ended.' } });
  });

  it('says plainly what this quail has no part for yet', async () => {
    const app = connect(APP);
    const permission = await app.askFor('assistant.permission', { name: 'calendar' });
    expect(permission).toMatchObject({ ok: false, error: { code: 'unavailable' } });
    expect(text(permission)).toMatch(/System Settings/);
    const phone = await app.askFor('assistant.phone', { believe: 'a-passkey' });
    expect(phone).toMatchObject({ ok: false, error: { code: 'unavailable' } });
  });
});

describe('the mail account, set up in the app', () => {
  const PASSWORD = 'correct-horse-battery';
  const params = { address: 'me@example.com', password: PASSWORD };

  it('reads the servers as they are typed, with the usual port for one without', async () => {
    const app = connect(APP);
    const servers = { user: 'me', imap: 'imap.example.com', smtp: 'smtp.example.com:587' };
    const reply = await app.askFor('assistant.mailSetup', { ...params, ...servers });
    expect(text(reply)).toBe('Quail can read your mail.');
    expect(setUpMail).toHaveBeenCalledWith({
      ...{ ...params, user: 'me', signal: expect.any(AbortSignal) },
      ...{ imap: { host: 'imap.example.com', port: 993 }, smtp: { host: 'smtp.example.com', port: 587 } },
    });
    expect(keeper.poke).toHaveBeenCalledWith('setting');
  });

  it('asks no server when one of them is no address of one', async () => {
    const reply = await connect(APP).askFor('assistant.mailSetup', { ...params, imap: 'my mail server' });
    expect(reply).toMatchObject({ ok: false, error: { code: 'invalid' } });
    expect(text(reply)).toBe('That is not a server, such as mail.example.com or mail.example.com:993.');
    expect(setUpMail).not.toHaveBeenCalled();
  });

  it('gives the sentence of a server that refused', async () => {
    vi.mocked(setUpMail).mockResolvedValue({ ok: false, text: 'The server did not take that password.' });
    const reply = await connect(APP).askFor('assistant.mailSetup', params);
    expect(reply).toMatchObject({ ok: false, error: { message: 'The server did not take that password.' } });
  });

  it('gives up when the engine stops, which waits for it', async () => {
    let signal: AbortSignal | undefined;
    vi.mocked(setUpMail).mockImplementation(async (o) => {
      signal = o.signal;
      await new Promise((resolve) => o.signal.addEventListener('abort', resolve, { once: true }));
      return { ok: false, text: 'It was stopped.' };
    });
    const reply = connect(APP).askFor('assistant.mailSetup', params);
    await vi.waitFor(() => expect(signal?.aborted).toBe(false));
    await hub.closeAll();
    expect(signal?.aborted).toBe(true);
    expect(text(await reply)).toBe('It was stopped.');
  });

  it('has the password in no reply, no log and no file, also when it breaks', async () => {
    const printed = [vi.spyOn(process.stderr, 'write'), vi.spyOn(process.stdout, 'write')];
    const logged = (['log', 'warn', 'error', 'info', 'debug'] as const).map((name) => vi.spyOn(console, name));
    vi.mocked(setUpMail).mockRejectedValue(new Error(`AUTH PLAIN ${PASSWORD} failed`));
    const app = connect(APP);
    const reply = await app.askFor('assistant.mailSetup', params, 'with a password');
    expect(reply).toMatchObject({ ok: false, error: { code: 'unavailable' } });
    const kept = await app.askFor('request.outcome', { asked: 'with a password' });
    const said = JSON.stringify([app.frames, reply, kept, ...[...printed, ...logged].map((spy) => spy.mock.calls)]);
    expect(said).not.toContain(PASSWORD);
    const files = (dir: string): string[] =>
      readdirSync(dir).flatMap((name) => {
        const path = join(dir, name);
        return statSync(path).isDirectory() ? files(path) : [path];
      });
    for (const path of files(dataDir())) expect(readFileSync(path, 'utf8')).not.toContain(PASSWORD);
  });
});

describe('the page of the assistant', () => {
  const longMail = (n: number) => mail(`${n} ${'x'.repeat(100_000)}`);

  it('has everything when it fits', async () => {
    propose(mail());
    ask('When?');
    const reply = await connect(BROWSER).askFor('assistant.get', {});
    const view = viewIn(reply);
    expect([view.waiting.length, view.questions.length, view.state]).toEqual([1, 1, 'working']);
    expect(reply).not.toHaveProperty('result.leftOut');
  });

  it('leaves whole rows out, counted, when it does not fit in one frame', async () => {
    const all = Array.from({ length: 15 }, (_, n) => propose(longMail(n)));
    const reply = await connect(BROWSER).askFor('assistant.get', {});
    expect(Buffer.byteLength(JSON.stringify(reply))).toBeLessThanOrEqual(MAX_FRAME_BYTES);
    const { waiting } = viewIn(reply);
    const { leftOut } = resultOf<{ leftOut: number }>(reply);
    expect(leftOut).toBeGreaterThan(0);
    expect(waiting.length + leftOut).toBe(all.length);
    // The first to run out are there, so that those behind them come once these are answered.
    expect(waiting.map((e) => e.id)).toEqual(all.slice(0, waiting.length).map((e) => e.id));
    for (const { shown } of waiting) expect(shown.body?.length).toBeGreaterThan(100_000);
  });

  const receiptsIn = (reply: Outcome) => resultOf<{ receipts: EffectView[]; more?: true }>(reply);

  it('gives the receipts some at a time, and says when there may be more', async () => {
    const all = Array.from({ length: RECEIPTS_AT_ONCE + 1 }, (_, n) => became(propose(reminder(`R${n}`)), 'done'));
    const page = connect(BROWSER);
    const first = receiptsIn(await page.askFor('assistant.receipts', {}));
    expect([first.receipts.length, first.more]).toEqual([RECEIPTS_AT_ONCE, true]);
    const before = first.receipts.at(-1)?.id;
    const rest = receiptsIn(await page.askFor('assistant.receipts', { before }));
    expect([rest.receipts.map((e) => e.id), rest.more]).toEqual([[all[0]], undefined]);
    const found = receiptsIn(await page.askFor('assistant.receipts', { find: 'R7' }));
    expect(found.receipts.map((e) => e.id)).toEqual([all[7]]);
    const named = receiptsIn(await page.askFor('assistant.receipts', { ids: [all[3]] }));
    expect(named.receipts.map((e) => e.id)).toEqual([all[3]]);
  });

  it('gives fewer receipts when they are long, and those that are left come next', async () => {
    const all = Array.from({ length: 15 }, (_, n) => became(propose(longMail(n)), 'done')).reverse();
    const page = connect(BROWSER);
    const seen: number[] = [];
    for (let more: true | undefined = true; more; ) {
      const before = seen.at(-1);
      const reply = await page.askFor('assistant.receipts', before === undefined ? {} : { before });
      expect(Buffer.byteLength(JSON.stringify(reply))).toBeLessThanOrEqual(MAX_FRAME_BYTES);
      const got = receiptsIn(reply);
      expect(got.receipts.length).toBeGreaterThan(0);
      seen.push(...got.receipts.map((e) => e.id));
      more = got.more;
    }
    expect(seen).toEqual(all);
  });
});

describe('what every page hears of the assistant', () => {
  const goOn = (ms: number) => vi.advanceTimersByTimeAsync(ms);

  it('is that something changed, with no word of the owner in it', async () => {
    const [app, other] = [connect(APP), connect(BROWSER)];
    const card = propose(mail('Yes, Thursday at the dentist.'));
    ask('Shall it be Tuesday?');
    hub.assistantChanged();
    await goOn(FRAME_EVERY_MS);
    expect(app.told()).toHaveLength(1);
    expect(other.told()).toEqual(app.told());
    const [frame] = app.told();
    expect(assistantFrame.parse(frame)).toMatchObject({ state: 'working', waiting: 2, held: 0, recording: [] });
    const said = JSON.stringify(frame);
    for (const word of [ANA, 'Thursday', 'Tuesday', card.shown.title]) expect(said).not.toContain(word);
  });

  it('comes after each thing the owner did, on any page, with a higher number', async () => {
    const [app, other] = [connect(APP), connect(BROWSER)];
    const { id, digest } = propose(mail());
    await app.askFor('assistant.answer', { id, digest, answer: 'no' });
    await goOn(FRAME_EVERY_MS);
    const [first] = other.told();
    await app.askFor('assistant.pause', {});
    await goOn(FRAME_EVERY_MS);
    const last = other.told().at(-1);
    expect(last).toMatchObject({ kind: 'assistant' });
    expect((last as { rev: number }).rev).toBeGreaterThan((first as { rev: number }).rev);
    const view = viewIn(await other.askFor('assistant.get', {}));
    expect(view.rev).toBe((last as { rev: number }).rev);
  });

  it('comes at most twice a second, and the last of it is never lost', async () => {
    const page = connect(APP);
    for (let i = 0; i < 100; i++) {
      propose(reminder(`Milk ${i}`));
      hub.assistantChanged();
      await goOn(20);
    }
    expect(page.told().length).toBeGreaterThan(2);
    expect(page.told().length).toBeLessThanOrEqual(5);
    await goOn(FRAME_EVERY_MS);
    expect(page.told().at(-1)).toMatchObject({ waiting: 100 });
  });

  it('is nothing when nothing changed', async () => {
    const page = connect(APP);
    hub.assistantChanged();
    await goOn(FRAME_EVERY_MS);
    hub.assistantChanged();
    await goOn(FRAME_EVERY_MS);
    expect(page.told()).toHaveLength(1);
  });

  it('is left out when the page can not be read, and comes with the next change', async () => {
    const page = connect(APP);
    getDb().exec('ALTER TABLE questions RENAME TO gone');
    hub.assistantChanged();
    await goOn(FRAME_EVERY_MS);
    expect(page.told()).toEqual([]);
    getDb().exec('ALTER TABLE gone RENAME TO questions');
    hub.assistantChanged();
    await goOn(FRAME_EVERY_MS);
    expect(page.told()).toHaveLength(1);
  });

  describe('when a setting is saved', () => {
    /** The mark beside config.toml by which quail knows its records, which a quail whose assistant never worked has none of. */
    const marks = () => readdirSync(dirname(configPath())).filter((name) => name.startsWith('assistant-'));
    const notify = { key: 'ui.notifyAfter', value: 12 };

    /** A quail that never had an assistant: its own database, and nothing written for one. */
    async function newQuail(toml: string) {
      await hub.closeAll();
      closeDb();
      vi.stubEnv('QUAIL_DB', join(realTempDir('assistant-new'), 'quail.db'));
      vi.stubEnv('QUAIL_CONFIG_DIR', realTempDir('assistant-new-config'));
      settings(toml);
      hub = start();
      return connect(APP);
    }

    it('is nothing while the assistant is off, and nothing is written for it', async () => {
      const page = await newQuail('[assistant]\non = false\n');
      expect((await page.askFor('config.set', notify)).ok).toBe(true);
      await goOn(FRAME_EVERY_MS);
      expect(page.told()).toEqual([]);
      expect(marks()).toEqual([]);
      expect(getDb().prepare('SELECT count(*) AS n FROM assistant_state').get()?.n).toBe(0);
    });

    it('comes when the setting is one of the assistant’s, also the one that turns it off', async () => {
      const page = await newQuail('[assistant]\non = false\n');
      await page.askFor('config.set', { key: 'sources.mail', value: true });
      await goOn(FRAME_EVERY_MS);
      expect(page.told()).toHaveLength(1);
      await page.askFor('config.set', { key: 'assistant.on', value: true });
      await goOn(FRAME_EVERY_MS);
      await page.askFor('config.set', { key: 'assistant.on', value: false });
      await goOn(FRAME_EVERY_MS);
      expect(page.told().at(-1)).toMatchObject({ state: 'off' });
      expect(page.told()).toHaveLength(3);
    });

    it('comes for any setting while the assistant is on, as its page shows some of the others', async () => {
      const page = await newQuail('[assistant]\non = true\n');
      await page.askFor('config.set', { key: 'models.chat', value: 'local/other' });
      await goOn(FRAME_EVERY_MS);
      expect(page.told()).toHaveLength(1);
    });
  });

  it('does not reach a connection that has not said hello', async () => {
    const posted: string[] = [];
    let say = (_: string) => {};
    const port = {
      post: (line: string) => void posted.push(line),
      onMessage: (fn: (line: string) => void) => {
        say = fn;
      },
      onClose: () => {},
      close: () => {},
    };
    serveChannel(port, hub, { operator: false });
    hub.assistantChanged();
    await goOn(FRAME_EVERY_MS);
    expect(posted).toEqual([]);
    const { major, minor } = PROTOCOL;
    say(
      JSON.stringify({ kind: 'hello', protocol: { major, minor }, client: { name: 't', version: '1' }, requires: [] }),
    );
    expect(JSON.parse(posted[0]).capabilities).toContain('assistant');
    propose(mail());
    hub.assistantChanged();
    await goOn(FRAME_EVERY_MS);
    expect(posted.map((line) => JSON.parse(line).kind)).toEqual(['ready', 'assistant']);
  });
});

describe('an engine that stops', () => {
  it('waits for what the owner had it begin, for a while', async () => {
    const card = propose(mail());
    let finish = () => {};
    const act = sent.act.bind(sent);
    sent.act = async (e, o) => {
      await new Promise<void>((resolve) => {
        finish = resolve;
      });
      return act(e, o);
    };
    await connect(APP).askFor('assistant.answer', yesTo(card));
    let isClosed = false;
    const closed = hub.closeAll().then(() => {
      isClosed = true;
    });
    await vi.advanceTimersByTimeAsync(2_000);
    expect(isClosed).toBe(false);
    finish();
    await vi.advanceTimersByTimeAsync(0);
    await closed;
    expect(stateOf(card.id)).toBe('done');
  });

  it('waits for an Undo too', async () => {
    let finish = () => {};
    const undo = () =>
      new Promise<'undone'>((resolve) => {
        finish = () => resolve('undone');
      });
    Object.assign(standIn('reminder.add'), { undo });
    const id = became(propose(reminder()), 'done');
    const undone = connect(APP).askFor('assistant.takeBack', { id });
    let isClosed = false;
    const closed = hub.closeAll().then(() => {
      isClosed = true;
    });
    await vi.advanceTimersByTimeAsync(2_000);
    expect(isClosed).toBe(false);
    finish();
    await vi.advanceTimersByTimeAsync(50);
    await closed;
    expect(text(await undone)).toBe('Put back: Add a reminder: Milk.');
    expect(stateOf(id)).toBe('undone');
  });

  it('does not wait for ever', async () => {
    const card = propose(mail());
    sent.acting = 'is deaf';
    await connect(APP).askFor('assistant.answer', yesTo(card));
    const closed = hub.closeAll();
    await vi.advanceTimersByTimeAsync(10_000);
    await closed;
    expect(stateOf(card.id)).toBe('sending');
  });
});

describe('what a quail left when it died', () => {
  it('is looked after once, five minutes after a start, with the assistant off too', async () => {
    settings('[assistant]\non = false\n');
    const id = became(propose(mail()), 'sending', { changed: Date.now() - 60 * 60_000 });
    const [changed, log] = [vi.fn(), vi.fn()];
    settleOnceStarted({ changed, log });
    await vi.advanceTimersByTimeAsync(5 * 60_000 - 1);
    expect(stateOf(id)).toBe('sending');
    await vi.advanceTimersByTimeAsync(1);
    expect(stateOf(id)).toBe('failed');
    expect(changed).toHaveBeenCalledOnce();
    const later = became(propose(mail('Again')), 'sending', { changed: Date.now() - 60 * 60_000 });
    await vi.advanceTimersByTimeAsync(2 * SETTLE_AFTER_MS);
    expect(stateOf(later)).toBe('sending');
    await settleAfterStart(Date.now());
    expect(stateOf(later)).toBe('failed');
    expect(log).not.toHaveBeenCalled();
  });

  /** As long as Reminders, Calendar and Notes may take. */
  const AN_APPLE_ACT_MS = 70_000;

  it('is looked for again while it is too early to tell, as for one that began just before', async () => {
    settings('[assistant]\non = false\n');
    sent.takes = () => ({ ms: AN_APPLE_ACT_MS });
    const id = became(propose(mail()), 'sending', { changed: Date.now() - 10_000 });
    const changed = vi.fn();
    settleOnceStarted({ changed, log: () => {} });
    await vi.advanceTimersByTimeAsync(SETTLE_AFTER_MS);
    expect(stateOf(id)).toBe('sending');
    expect(changed).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(SETTLE_AFTER_MS);
    expect(stateOf(id)).toBe('failed');
    expect(changed).toHaveBeenCalledOnce();
    // Nothing is left now, so nobody looks any more.
    const later = became(propose(mail('Again')), 'sending', { changed: Date.now() - 60 * 60_000 });
    await vi.advanceTimersByTimeAsync(3 * SETTLE_AFTER_MS);
    expect(stateOf(later)).toBe('sending');
  });

  it('is waited for as long as it may take, until this quail quits', async () => {
    sent.takes = () => ({ ms: 30 * 60_000 });
    const id = became(propose(mail()), 'sending', { changed: Date.now() - 10_000 });
    const cancel = settleOnceStarted({ changed: () => {}, log: () => {} });
    await vi.advanceTimersByTimeAsync(30 * 60_000);
    expect(stateOf(id)).toBe('sending');
    cancel();
    await vi.advanceTimersByTimeAsync(30 * 60_000);
    expect(stateOf(id)).toBe('sending');
    settleOnceStarted({ changed: () => {}, log: () => {} });
    await vi.advanceTimersByTimeAsync(SETTLE_AFTER_MS);
    expect(stateOf(id)).toBe('failed');
  });

  it('is looked for no more by a quail that quit while it looked', async () => {
    const died = became(propose(mail()), 'sending', { changed: Date.now() - 60 * 60_000 });
    const lately = became(propose(mail('Again')), 'sending', { changed: Date.now() });
    sent.takes = () => ({ ms: AN_APPLE_ACT_MS });
    sent.seeing = 'hangs';
    const cancel = settleOnceStarted({ changed: () => {}, log: () => {} });
    await vi.advanceTimersByTimeAsync(SETTLE_AFTER_MS + 1_000);
    cancel();
    await vi.advanceTimersByTimeAsync(3 * SETTLE_AFTER_MS);
    expect([stateOf(died), stateOf(lately)]).toEqual(['unknown', 'sending']);
  });

  it('is looked for again when that failed, which the log says once', async () => {
    const id = became(propose(mail()), 'sending', { changed: Date.now() - 60 * 60_000 });
    const log = vi.fn();
    getDb().exec('ALTER TABLE effects RENAME TO gone');
    settleOnceStarted({ changed: () => {}, log });
    await vi.advanceTimersByTimeAsync(3 * SETTLE_AFTER_MS);
    expect(log.mock.calls).toEqual([[expect.stringContaining('effects')]]);
    getDb().exec('ALTER TABLE gone RENAME TO effects');
    await vi.advanceTimersByTimeAsync(SETTLE_AFTER_MS);
    expect(stateOf(id)).toBe('failed');
  });

  it('is nothing on most days, and then no page is told and nothing is written', async () => {
    const changed = vi.fn();
    settleOnceStarted({ changed, log: () => {} });
    await vi.advanceTimersByTimeAsync(2 * SETTLE_AFTER_MS);
    expect(changed).not.toHaveBeenCalled();
  });

  it('is left alone by a quail that has quit by then', async () => {
    const id = became(propose(mail()), 'sending', { changed: Date.now() - 60 * 60_000 });
    const cancel = settleOnceStarted({ changed: () => {}, log: () => {} });
    cancel();
    await vi.advanceTimersByTimeAsync(2 * SETTLE_AFTER_MS);
    expect(stateOf(id)).toBe('sending');
  });

  it('is looked after by quail web too, until it is told to stop', async () => {
    let stop = async () => {};
    vi.doMock('../src/shutdown', async (real) => ({
      ...(await real<object>()),
      stopOnSignals: (work: () => Promise<void>) => {
        stop = work;
      },
    }));
    const server = { address: () => ({ port: 4318 }), close: vi.fn() };
    vi.doMock('../src/web/server', () => ({ startWebServer: async () => server }));
    vi.doMock('../src/util/surface', async (real) => ({ ...(await real<object>()), servesBrowsers: () => {} }));
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const { webCommand } = await import('../src/cli/web');
    const id = became(propose(mail()), 'sending', { changed: Date.now() - 60 * 60_000 });
    await webCommand(assistantConfig(), { rest: [], values: { origin: 'http://localhost:4318' } } as never);
    await vi.advanceTimersByTimeAsync(SETTLE_AFTER_MS - 1);
    expect(stateOf(id)).toBe('sending');
    await vi.advanceTimersByTimeAsync(1);
    expect(stateOf(id)).toBe('failed');

    await webCommand(assistantConfig(), { rest: [], values: { origin: 'http://localhost:4318' } } as never);
    const later = became(propose(mail('Again')), 'sending', { changed: Date.now() - 60 * 60_000 });
    await stop();
    await vi.advanceTimersByTimeAsync(SETTLE_AFTER_MS);
    expect(stateOf(later)).toBe('sending');
  });

  it('goes to the log when it could not be looked after', async () => {
    const log = vi.fn();
    getDb().exec('DROP TABLE effects');
    settleOnceStarted({ changed: () => {}, log });
    await vi.advanceTimersByTimeAsync(SETTLE_AFTER_MS);
    expect(log).toHaveBeenCalledWith(expect.stringContaining('effects'));
    expect(existsSync(configPath())).toBe(true);
  });
});
