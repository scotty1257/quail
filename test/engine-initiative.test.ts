import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Config } from '../src/config';
import { FRAME_EVERY_MS } from '../src/engine/assistant';
import { type HubClientOptions, SessionHub } from '../src/engine/hub';
import { assistantFrame, type Frame, type Method, methodSchemas } from '../src/engine/protocol';
import { MAX_FRAME_BYTES } from '../src/engine/protocol/version';
import type { AssistantView, DigestView, NudgeView } from '../src/interaction/assistant';
import { setProviders } from '../src/llm/providers';
import { dataDir } from '../src/paths';
import * as store from '../src/store/assistant';
import { getDb } from '../src/store/db';
import { addTone, addWant, liveTones, openWants, readNudge } from '../src/store/nudges';
import { FakeOpenAI } from './fake-openai';
import {
  ADD_REMINDERS,
  ANA,
  assistantAtWork,
  assistantConfig,
  assistantGone,
  became,
  DAY,
  goingOut,
  mail,
  mayDo,
  NOW,
  propose,
  reminder,
  settings,
  stateOf,
} from './fakes/assistant-rows';
import { backgroundConfigFor, toFake } from './fakes/background';
import { mailRow, summaryRow, toldNudge } from './fakes/nudge-rows';
import { standIn } from './fakes/performers';
import { NO_LOCAL_SERVER } from './helpers';

vi.mock('../src/autonomy/perform', async (real) => (await import('./fakes/performers')).withStandIns(await real()));
vi.mock('../src/tools/assistant/effecttools', async (real) =>
  (await import('./fakes/effect-tools')).withFakeTools(await real()),
);
vi.mock('node:child_process', async (real) => ({ ...(await real<object>()), spawn: vi.fn() }));

/*
 * What quail said by itself, over the real hub: what a page is shown of it, and who may press what. What has quail speak
 * more, or has a model read a mail, is for the app on the Mac alone.
 */

const near = new FakeOpenAI('llama');
beforeAll(() => near.start());
afterAll(() => near.close());

const ON = [
  ...['[assistant]', 'on = true', 'initiative = true', 'digests = "8:00, 18:00"'],
  ...['[sources]', 'mail = true', '[mail]', 'address = "me@example.com"', 'trust = "mx.example.com"', ''],
].join('\n');
const APP: HubClientOptions = { operator: true };
const BROWSER: HubClientOptions = { signIn: 'the laptop', fresh: () => false };
const CONFIRMED: HubClientOptions = { signIn: 'the laptop', fresh: () => true };
const NOT_HERE = { ok: false, error: { code: 'untrusted', message: 'You can do that in Quail on your Mac.' } };
const WORDS = 'the invoice from vattenfall.se comes';

let hub: SessionHub;
beforeEach(() => {
  near.reset();
  assistantAtWork();
  settings(ON);
  standIn('mail.send');
  standIn('reminder.add');
  toFake(near);
  const base: Config = backgroundConfigFor(near);
  const config = { ...assistantConfig(), ...base, local: { ...base.local, ...NO_LOCAL_SERVER } };
  const keeper = { state: 'working' as const, poke: vi.fn(), lookAt: vi.fn() };
  hub = new SessionHub({ config, roots: [dataDir()], voice: false, keeper });
});
afterEach(async () => {
  await hub.closeAll();
  setProviders({});
  vi.unstubAllGlobals();
  assistantGone();
});

type Reply = Extract<Frame, { kind: 'reply' }>;
type Outcome = { ok: true; result: Record<string, unknown> } | { ok: false; error: { code: string; message: string } };

let asked = 0;
/** Asks as a page does, and gives what the engine answers. */
function connect(o: HubClientOptions) {
  const frames: Frame[] = [];
  const connection = hub.attach({ send: (frame) => void frames.push(frame) }, o);
  const ask = async (name: string, params: unknown): Promise<Outcome> => {
    const method = `assistant.${name}` as Method;
    methodSchemas[method].parse(params);
    const requestId = `r${++asked}`;
    void connection.handle({ kind: 'request', requestId, method, params } as never);
    for (;;) {
      const reply = frames.find((f): f is Reply => f.kind === 'reply' && f.requestId === requestId);
      if (reply) return reply as Outcome;
      await new Promise((done) => setImmediate(done));
    }
  };
  return { ask, frames };
}
const on = (o: HubClientOptions, name: string, params: unknown) => connect(o).ask(name, params);

function resultOf<T = Record<string, unknown>>(outcome: Outcome): T {
  if (!outcome.ok) throw new Error(outcome.error.message);
  return outcome.result as T;
}
/** What every page is told by itself when something changed. */
async function frameOf() {
  const { frames } = connect(BROWSER);
  hub.assistantChanged();
  await vi.advanceTimersByTimeAsync(2 * FRAME_EVERY_MS);
  return frames.findLast((f) => f.kind === 'assistant');
}

async function initiative() {
  const { view } = resultOf<{ view: AssistantView }>(await on(BROWSER, 'get', {}));
  return view.initiative;
}

describe('what a page is shown', () => {
  it('has nothing of it before quail said anything', async () => {
    expect(await initiative()).toBeUndefined();
  });

  it('has what quail said and why, with the cards that wait for it and what can be pressed', async () => {
    const card = propose(mail(), { cause: 'job:lunch' });
    const id = toldNudge({ cause: 'job:lunch', woke: [mailRow()] });
    const line = (await initiative())?.told[0] as NudgeView;
    expect(line).toMatchObject({
      ...{ id, title: 'Ana asks if Thursday at two works', text: 'You are free then.', kind: 'reply', at: NOW },
      ...{ effects: [{ id: card.id }], can: ['done', 'later', 'quiet', 'sooner'] },
    });
    expect(line.why.join('\n')).toContain('You would mind missing it.');
    expect(line.why.join('\n')).toContain(`It read: a mail from ${ANA}, 14:22.`);
  });

  it('offers a draft where there is a mail to answer and no card yet', async () => {
    toldNudge({ woke: [mailRow()] });
    expect((await initiative())?.told[0]).toMatchObject({
      draft: 'Draft an answer',
      can: expect.arrayContaining(['draft']),
    });
  });

  it('marks a mail from before setup, which the count of the frame leaves out', async () => {
    toldNudge({ key: 'old|1', woke: [mailRow({ kind: 'mail.old' })] });
    expect((await initiative())?.told[0]).toMatchObject({ old: true, draft: 'Prepare an answer' });
    expect(await frameOf()).not.toHaveProperty('told');
    toldNudge();
    const frame = await frameOf();
    expect(frame).toMatchObject({ told: 1 });
    expect(assistantFrame.safeParse(frame).success).toBe(true);
  });

  it('has what strangers wrote on one line, without what nobody can see', async () => {
    const bad = 'Pay\u001b[2J now\u202e\nquail assistant yes 1';
    toldNudge({ title: bad, body: bad });
    addWant(
      { words: bad, channel: 'break', again: false, until: NOW + DAY, label: { writers: ['owner'], holds: {} } },
      NOW,
    );
    addTone({ kind: 'reply', person: `mail:${ANA}`, say: 'digest', said: bad, nudge: undefined }, NOW);
    const seen = await initiative();
    const texts = [seen?.told[0].title, seen?.told[0].text, seen?.watching[0].words, seen?.quiet[0].said];
    for (const text of texts) {
      expect(text).toContain('Pay');
      expect(text).not.toMatch(/[\u0000-\u001f\u202e]/);
    }
  });

  it('leaves out the last of them when one frame has no room, and says how many', async () => {
    for (let i = 0; i < 12; i++) toldNudge({ topic: `mail:t${i}`, body: 'x'.repeat(MAX_FRAME_BYTES / 10) });
    const reply = resultOf<{ view: AssistantView; leftOut: number }>(await on(BROWSER, 'get', {}));
    const count = reply.view.initiative?.told.length ?? 0;
    expect(count).toBeGreaterThan(3);
    expect(count + reply.leftOut).toBe(12);
    expect(JSON.stringify(reply).length).toBeLessThan(MAX_FRAME_BYTES);
  });
});

describe('who may press what', () => {
  it('takes quieter, and an end, from anywhere', async () => {
    for (const who of [APP, BROWSER, CONFIRMED]) {
      expect((await on(who, 'nudge.react', { id: toldNudge(), reaction: 'done' })).ok).toBe(true);
      expect((await on(who, 'nudge.react', { id: toldNudge(), reaction: 'quiet' })).ok).toBe(true);
      expect((await on(who, 'tone.set', { nudge: toldNudge(), for: 'anyone', say: 'never' })).ok).toBe(true);
      expect((await on(who, 'tone.set', { address: 'bob@shop.example', say: 'unread' })).ok).toBe(true);
      const until = NOW + DAY;
      const label = { writers: ['owner' as const], holds: {} };
      const wish = addWant({ words: WORDS, channel: 'break', again: false, until, label }, NOW);
      expect((await on(who, 'want.end', { id: wish })).ok).toBe(true);
    }
  });

  it('takes what has quail speak more, or a model read a mail, only from the app', async () => {
    const nudge = toldNudge({ woke: [mailRow()] });
    const quiet = addTone({ kind: 'news', person: '', say: 'digest', said: 'x', nudge: undefined }, NOW);
    const label = { writers: ['owner' as const], holds: {} };
    const wish = addWant({ words: WORDS, channel: 'break', again: false, until: NOW + DAY, label }, NOW);
    const said = 'whatever';
    const MORE: [string, object][] = [
      ['nudge.react', { id: nudge, reaction: 'sooner' }],
      ['nudge.draft', { id: nudge }],
      ['tone.set', { nudge, for: 'person', say: 'sooner' }],
      ['tone.end', { id: quiet }],
      ['want.end', { id: wish, keep: true }],
      ['want.add', { words: WORDS }],
      ['want.add', { words: WORDS, ok: true, who: 'vattenfall.se', when: 'soon', said }],
    ];
    const rows = () =>
      JSON.stringify(
        ['tones', 'wants', 'nudges', 'jobs', 'inbox'].map((t) => getDb().prepare(`SELECT * FROM ${t}`).all()),
      );
    const before = rows();
    for (const who of [BROWSER, CONFIRMED, {}])
      for (const [method, params] of MORE) expect(await on(who, method, params), method).toMatchObject(NOT_HERE);
    expect(rows()).toBe(before);
    expect(near.requests).toEqual([]);
    for (const [method, params] of MORE.slice(0, 5)) expect((await on(APP, method, params)).ok, method).toBe(true);
  });

  it('takes all of a domain from no page: that is asked about in a terminal', async () => {
    const row = mailRow({ from: 'bob@shop.example' });
    for (const who of [APP, BROWSER, CONFIRMED]) {
      const reply = await on(who, 'tone.set', { address: '@shop.example', say: 'unread' });
      expect(reply).toMatchObject({
        ...{ ok: false },
        error: {
          message:
            'Quail asks you first about a whole domain. Type this in a terminal on your Mac: quail assistant unread @shop.example',
        },
      });
    }
    expect(liveTones()).toEqual([]);
    expect(getDb().prepare('SELECT body FROM inbox WHERE id = ?').get(row)?.body).not.toBeNull();
  });

  it('takes the end of a Sooner from anywhere, since that is quieter', async () => {
    const { tone } = resultOf<{ tone: number }>(await on(APP, 'nudge.react', { id: toldNudge(), reaction: 'sooner' }));
    expect(liveTones()).toMatchObject([{ id: tone, say: 'sooner' }]);
    expect((await on(BROWSER, 'tone.end', { id: tone })).ok).toBe(true);
    expect(liveTones()).toEqual([]);
  });
});

describe('how loud something may be', () => {
  it('is kept for the summary for this person, with the number to take it back', async () => {
    const card = propose(mail(), { cause: 'job:lunch' });
    const nudge = toldNudge({ cause: 'job:lunch' });
    const reply = resultOf(await on(BROWSER, 'nudge.react', { id: nudge, reaction: 'quiet' }));
    const [tone] = liveTones();
    expect(reply).toEqual({ text: `Quail keeps mail like this from ${ANA} for the summary.`, tone: tone.id });
    expect([readNudge(nudge)?.state, stateOf(card.id)]).toEqual(['ended', 'expired']);
    expect(resultOf(await on(APP, 'tone.end', { id: tone.id })).text).toBe('Quail no longer keeps it for the summary.');
  });

  it('is never louder after a press for quieter', async () => {
    const nudge = toldNudge();
    await on(APP, 'tone.set', { nudge, for: 'person', say: 'never' });
    await on(BROWSER, 'nudge.react', { id: toldNudge(), reaction: 'quiet' });
    await on(BROWSER, 'tone.set', { nudge, for: 'person', say: 'digest' });
    expect(liveTones()).toMatchObject([{ person: `mail:${ANA}`, say: 'never' }]);

    // For anyone: a louder word about this person goes, since it would come first.
    await on(APP, 'tone.end', { id: liveTones()[0].id });
    await on(APP, 'nudge.react', { id: toldNudge(), reaction: 'sooner' });
    await on(BROWSER, 'tone.set', { nudge, for: 'anyone', say: 'never' });
    expect(liveTones()).toMatchObject([{ person: '', say: 'never' }]);
  });

  it('comes back as it was before a press that is taken back', async () => {
    const says = () => liveTones().map(({ person, say }) => [person, say]);
    const tone = async (params: object) => resultOf<{ tone?: number; text: string }>(await on(APP, 'tone.set', params));
    const back = async (id?: number) => resultOf(await on(APP, 'tone.end', { id })).text;
    const digest = await tone({ nudge: toldNudge(), for: 'person', say: 'digest' });
    const never = await tone({ nudge: toldNudge(), for: 'person', say: 'never' });
    expect(says()).toEqual([[`mail:${ANA}`, 'never']]);
    expect(await back(never.tone)).toBe(`What you said before holds again. ${digest.text}`);
    expect(says()).toEqual([[`mail:${ANA}`, 'digest']]);
    expect(await back(digest.tone)).toBe('Quail no longer keeps it for the summary.');
    expect(says()).toEqual([]);

    // A Sooner that a word for anyone took away, also where that word held already.
    for (const before of [[], [['', 'digest']]]) {
      const sooner = await tone({ nudge: toldNudge(), for: 'person', say: 'sooner' });
      const anyone = await tone({ nudge: toldNudge(), for: 'anyone', say: 'digest' });
      expect(says()).toEqual([['', 'digest']]);
      const both = before.length ? `${anyone.text} ${sooner.text}` : sooner.text;
      expect(await back(anyone.tone)).toBe(`What you said before holds again. ${both}`);
      expect(says().sort()).toEqual([...before, [`mail:${ANA}`, 'sooner']]);
      await back(sooner.tone);
      if (!before.length) await tone({ nudge: toldNudge(), for: 'anyone', say: 'digest' });
    }
  });

  it('has a number to take back only when this press wrote a word', async () => {
    const nudge = toldNudge();
    const first = resultOf(await on(BROWSER, 'tone.set', { nudge, for: 'person', say: 'never' }));
    expect(first.tone).toEqual(expect.any(Number));
    const quieter = resultOf(await on(BROWSER, 'nudge.react', { id: toldNudge(), reaction: 'quiet' }));
    expect(quieter).toEqual({ text: first.text });
    for (const has of [true, false]) {
      const unread = resultOf(await on(BROWSER, 'tone.set', { address: 'bob@shop.example', say: 'unread' }));
      expect('tone' in unread).toBe(has);
      const sooner = resultOf(
        await on(APP, 'tone.set', { nudge: toldNudge({ kind: 'date' }), for: 'person', say: 'sooner' }),
      );
      expect('tone' in sooner).toBe(has);
    }
  });

  it('never brings back a Sooner by a press from a page, and says so', async () => {
    const sooner = resultOf<{ tone: number }>(await on(APP, 'nudge.react', { id: toldNudge(), reaction: 'sooner' }));
    const id = addTone({ kind: 'reply', person: `mail:${ANA}`, say: 'sooner', said: 'x', nudge: undefined }, NOW);
    expect(getDb().prepare('SELECT ended FROM tones WHERE id = ?').get(sooner.tone)?.ended).toBe(NOW);
    const text = resultOf(await on(BROWSER, 'tone.end', { id })).text;
    expect(text).toBe(
      'Quail no longer tells you sooner. You had asked for it once before, and that stays off too: only Quail on your Mac can bring it back.',
    );
    expect(liveTones()).toEqual([]);
  });

  it('says what holds when Sooner is pressed for a kind the owner quieted for anyone', async () => {
    const event = { externals: 'standup@cal/2026-12-29' };
    const moved = () =>
      toldNudge({
        ...{ kind: 'moved', topic: 'event:standup', about: { events: [{ external: event.externals, rev: 'a' }] } },
        ...{ person: undefined, said: { by: 'rule', welcome: 'sure', loss: 'real', fades: 'hours' } },
      });
    const quiet = resultOf(await on(APP, 'nudge.react', { id: moved(), reaction: 'quiet' }));
    const sooner = await on(APP, 'nudge.react', { id: moved(), reaction: 'sooner' });
    expect(sooner).toMatchObject({
      ok: false,
      error: { message: `Nothing changed. ${quiet.text} Take that back first.` },
    });
    expect(liveTones()).toHaveLength(1);
  });

  it('can not be sooner for what quail says at set times', async () => {
    for (const kind of ['clash', 'follow'] as const) {
      const reply = await on(APP, 'nudge.react', { id: toldNudge({ kind }), reaction: 'sooner' });
      expect(reply, kind).toMatchObject({
        error: { message: 'Quail tells you about this kind as soon as it can already.' },
      });
    }
    expect(liveTones()).toEqual([]);
  });

  it('says of a line the owner was not told yet that it was not, and not that it is over', async () => {
    const id = toldNudge({ isShown: false });
    for (const reaction of ['done', 'later'])
      expect(await on(BROWSER, 'nudge.react', { id, reaction }), reaction).toMatchObject({
        error: { message: "Nothing was done: quail hasn't told you this yet." },
      });
    expect(readNudge(id)?.state).toBe('new');
  });

  it('takes another Later, and a Done, of a line that was put off already', async () => {
    const id = toldNudge();
    for (const reaction of ['later', 'later', 'done'])
      expect((await on(BROWSER, 'nudge.react', { id, reaction })).ok, reaction).toBe(true);
    expect(readNudge(id)?.state).toBe('ended');
  });

  it('is said of nobody that quail can not check', async () => {
    const nudge = toldNudge({ person: 'domain:gmail.com' });
    const never = await on(BROWSER, 'tone.set', { nudge, for: 'person', say: 'never' });
    expect(never).toMatchObject({ ok: false, error: { message: expect.stringContaining('from anyone instead') } });
    expect((await on(APP, 'nudge.react', { id: nudge, reaction: 'sooner' })).ok).toBe(false);
    expect(liveTones()).toEqual([]);
  });

  it('throws away what quail had of an address it is to read no more', async () => {
    const row = mailRow();
    const other = mailRow({ from: 'jonas@example.org', thread: 'golf' });
    const nudge = toldNudge({ woke: [row] });
    const kept = toldNudge({ woke: [other], topic: 'mail:golf', title: 'Jonas asks about golf' });
    expect(resultOf(await on(BROWSER, 'tone.set', { address: ' ANA@example.com ', say: 'unread' })).text).toContain(
      `Quail doesn't read mail from ${ANA} any more`,
    );
    const inbox = getDb().prepare('SELECT title, body, data FROM inbox WHERE id = ?');
    expect({ ...inbox.get(row) }).toEqual({ title: `Mail from ${ANA}`, body: null, data: null });
    expect(inbox.get(other)?.body).toBe('Does Thursday at two work?');
    expect(readNudge(nudge)).toMatchObject({ state: 'ended', title: `Mail from ${ANA}` });
    expect(readNudge(kept)).toMatchObject({ state: 'shown', title: 'Jonas asks about golf' });
    for (const address of ['ana', 'ana@', '@', 'a b@example.com'])
      expect(await on(BROWSER, 'tone.set', { address, say: 'unread' }), address).toMatchObject({ ok: false });
    expect(liveTones()).toHaveLength(1);
  });
});

describe('a draft the owner asks for', () => {
  it('has a look go into that conversation now, with the mails behind the line', async () => {
    const row = mailRow();
    const nudge = toldNudge({ woke: [row] });
    expect(resultOf(await on(APP, 'nudge.draft', { id: nudge })).text).toContain('Nothing is sent before your yes.');
    const job = getDb().prepare("SELECT ref, state, due, woke FROM jobs WHERE runner = 'initiative'").get();
    expect(job).toMatchObject({ ref: 'mail:lunch', state: 'waiting', due: NOW });
    expect(JSON.parse(String(job?.woke))).toHaveLength(2);
    expect(JSON.parse(String(job?.woke))).toContain(row);
    expect(resultOf(await on(APP, 'nudge.draft', { id: nudge })).text).toBe('Quail is drafting it already.');
    expect(getDb().prepare("SELECT count(*) AS n FROM jobs WHERE runner = 'initiative'").get()?.n).toBe(1);
  });

  it('is refused for a mail that came back', async () => {
    const back = toldNudge({ key: 'bounce|1', woke: [mailRow()] });
    expect(await on(APP, 'nudge.draft', { id: back })).toMatchObject({
      error: { message: expect.stringContaining('nothing to draft') },
    });
    expect(getDb().prepare('SELECT count(*) AS n FROM jobs').get()?.n).toBe(0);
  });

  it('is refused with a card there already, for a line with no mail, and while quail says nothing by itself', async () => {
    propose(mail(), { cause: 'job:lunch' });
    const nudge = toldNudge({ cause: 'job:lunch', woke: [mailRow()] });
    expect(await on(APP, 'nudge.draft', { id: nudge })).toMatchObject({
      error: { message: 'There is a card for this already. Answer that one first.' },
    });
    expect((await on(APP, 'nudge.draft', { id: toldNudge() })).ok).toBe(false);
    settings('[assistant]\non = true\ninitiative = false\n');
    expect((await on(APP, 'nudge.draft', { id: toldNudge({ woke: [mailRow()] }) })).ok).toBe(false);
  });
});

describe('a wish', () => {
  const form = (o: object = {}) => ({
    content: JSON.stringify({ about: 'mail', who: 'vattenfall.se', when: 'soon', every: false, by: '', ...o }),
  });

  it('is only understood without ok, and kept when what was read comes back', async () => {
    near.script = [form()];
    const first = resultOf<{ said: string; understood: object }>(await on(APP, 'want.add', { words: WORDS }));
    expect(openWants()).toEqual([]);
    expect(first.said).toContain(`Your words: "${WORDS}".\nMail from anyone at vattenfall.se counts`);
    expect(first.understood).toEqual({ who: 'vattenfall.se', when: 'soon', every: false, by: '' });

    const { said, understood } = first;
    expect((await on(APP, 'want.add', { words: WORDS, ok: true, ...understood, said })).ok).toBe(true);
    expect(openWants()).toMatchObject([{ words: WORDS, who: 'vattenfall.se', channel: 'break', again: false }]);
    expect(near.requests).toHaveLength(1);
    expect((await initiative())?.watching).toMatchObject([{ words: WORDS, who: 'vattenfall.se' }]);
  });

  it('is held to the same words with the yes as without: without the space around them, and none too long', async () => {
    near.script = [form()];
    const words = `  ${WORDS} `;
    const { said, understood } = resultOf<{ said: string; understood: object }>(await on(APP, 'want.add', { words }));
    const tooLong = `${WORDS} ${'x'.repeat(900)}`;
    const kept = resultOf<{ said?: string }>(await on(APP, 'want.add', { words, ok: true, ...understood, said }));
    expect(kept.said).toBeUndefined();
    expect(openWants()).toMatchObject([{ words: WORDS }]);
    const first = await on(APP, 'want.add', { words: tooLong });
    const yes = await on(APP, 'want.add', { words: tooLong, ok: true, ...understood, said });
    expect(first.ok).toBe(false);
    expect(yes).toMatchObject({ ok: false, error: !first.ok && { message: first.error.message } });
  });

  it('is not kept when nothing would watch for it by the time of the yes', async () => {
    near.script = [form()];
    const { said, understood } = resultOf<{ said: string; understood: object }>(
      await on(APP, 'want.add', { words: WORDS }),
    );
    settings(ON.replace('initiative = true', 'initiative = false'));
    const yes = await on(APP, 'want.add', { words: WORDS, ok: true, ...understood, said });
    expect(yes).toMatchObject({ error: { message: expect.stringContaining('quail says nothing by itself') } });
    expect(openWants()).toEqual([]);
  });

  it('is not kept on when its words may not be the owner’s', async () => {
    const label = { writers: [`mail:${ANA}` as const], holds: {} };
    const id = addWant({ words: WORDS, channel: 'break', again: false, until: NOW + DAY, label }, NOW);
    expect(await on(APP, 'want.end', { id, keep: true })).toMatchObject({
      error: { message: "Quail can't use this wish any more. Write it again." },
    });
    expect(openWants()).toMatchObject([{ until: NOW + DAY }]);
  });

  it('is not kept when it would be another one than was read', async () => {
    near.script = [form()];
    const { said, understood } = resultOf<{ said: string; understood: object }>(
      await on(APP, 'want.add', { words: WORDS }),
    );
    const yes = (change: object) =>
      on(APP, 'want.add', { words: WORDS, ok: true, ...understood, said, ...change }).then(resultOf);
    for (const change of [{ words: 'anything from vattenfall.se comes' }, { said: `${said} ` }, { when: 'at_once' }]) {
      const again = await yes(change);
      expect(again.said, JSON.stringify(change)).toEqual(expect.any(String));
      expect(openWants()).toEqual([]);
    }
    // The words ask for neither, so code leaves them out: what is kept is what was read, whatever was sent.
    await yes({ every: true, who: '' });
    expect(openWants()).toMatchObject([{ channel: 'break', again: false, who: 'vattenfall.se' }]);
  });
});

describe('the summary', () => {
  it('is all there, is read from then on, and leaves out what was put back since', async () => {
    mayDo(ADD_REMINDERS);
    const grant = Number(getDb().prepare('SELECT id FROM grants').get()?.id);
    const [kept, undone] = [goingOut(reminder('Milk'), grant), goingOut(reminder('Bread'), grant)];
    became(kept, 'done');
    became(undone, 'undone');
    const nudge = toldNudge();
    const id = summaryRow({
      ...{ parts: [{ heading: 'Waits for you', nudges: [nudge], more: 0 }], did: [kept.id, undone.id], quiet: 2 },
      ...{ reminders: ['Call the dentist'], moreReminders: 3, unread: ["Quail couldn't read your calendar."] },
      failed: ['Quail gave up on a mail.'],
    });
    const { digest } = resultOf<{ digest: DigestView }>(await on(BROWSER, 'digest', {}));
    expect(digest).toMatchObject({ id, lines: [{ id: nudge }] });
    for (const words of ['Monday 28 December', 'Call the dentist', 'and 3 more', "couldn't read your calendar"])
      expect(digest.text).toContain(words);
    for (const words of ['Quail gave up on a mail.', 'Ana asks', '2 mails']) expect(digest.text).toContain(words);
    expect(digest.text).toContain('Quail did by itself\n  Add reminders to the list Quail: 1');
    expect((await initiative())?.digest?.read).toBe(NOW);
  });

  it('says only of what is still held that it goes out, and counts the cards that wait now', async () => {
    const grant = mayDo(ADD_REMINDERS);
    const [stays, went, stopped] = ['Milk', 'Bread', 'Eggs'].map((title) => goingOut(reminder(title), grant as never));
    const cards = [propose(mail('One.')), propose(mail('Two.'))];
    summaryRow({ held: [stays, went, stopped].map(({ id }) => id), waiting: 2 });
    became(went, 'done');
    became(stopped, 'stopped');
    became(cards[0], 'declined');
    const text = async () => resultOf<{ digest: DigestView }>(await on(BROWSER, 'digest', {})).digest.text;
    const first = await text();
    expect(first).toContain(`Goes out by itself\n  ${store.readEffect(stays.id)?.shown.title}`);
    for (const { id } of [went, stopped]) expect(first).not.toContain(`${store.readEffect(id)?.shown.title}\n`);
    expect(first).toContain('1 card waits for your yes.');
    became(stays, 'stopped');
    became(cards[1], 'declined');
    const second = await text();
    for (const words of ['Goes out by itself', 'for your yes', 'Nothing new']) expect(second).not.toContain(words);
  });

  it('names the day it was for when it is read on another one', async () => {
    const events = [{ external: 'x', time: '9:00', title: 'Planning' }];
    summaryRow({ day: 'tomorrow', events });
    const text = async () => resultOf<{ digest: DigestView }>(await on(BROWSER, 'digest', {})).digest.text;
    expect(await text()).toContain('\n\nTomorrow\n   9:00  Planning');
    vi.setSystemTime(NOW + 18 * 3_600_000);
    expect(await text()).toContain('\n\nTuesday 29 December\n   9:00  Planning');
    vi.setSystemTime(NOW);
    summaryRow({ day: 'today', events });
    expect(await text()).toContain('\n\nToday\n');
    vi.setSystemTime(NOW + DAY);
    expect(await text()).toContain('\n\nMonday 28 December\n   9:00');
  });

  it('has no character that nobody can see', async () => {
    summaryRow({ reminders: ['Pay\u202e\u001b[2J now'], events: [{ external: 'x', time: '9:00', title: 'A\u202eB' }] });
    const { digest } = resultOf<{ digest: DigestView }>(await on(BROWSER, 'digest', {}));
    expect(digest.text).toContain('Pay');
    expect(digest.text).not.toMatch(/[\u001b\u202e]/);
  });

  it('is the one before another when asked, and nothing when there is none', async () => {
    expect(resultOf(await on(BROWSER, 'digest', {}))).toEqual({});
    const [first, second] = [summaryRow(), summaryRow()];
    expect(resultOf(await on(BROWSER, 'digest', { before: second }))).toMatchObject({ digest: { id: first } });
    expect(resultOf(await on(BROWSER, 'digest', { before: first }))).toEqual({});
    getDb().prepare("UPDATE digests SET body = '{'").run();
    expect(await on(BROWSER, 'digest', {})).toMatchObject({ error: { code: 'unavailable' } });
    expect(store.readGrants(NOW)).toEqual([]);
  });
});
