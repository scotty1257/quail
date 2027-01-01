import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { EffectDraft } from '../src/autonomy/effect';
import { type Label, OWNER_SAID } from '../src/autonomy/label';
import { NUMBERS } from '../src/autonomy/numbers';
import { readConfig } from '../src/config';
import { nextDigestAt, pressNudge } from '../src/initiative/deliver';
import { askNotice } from '../src/initiative/notices';
import { DELIVER, NOTICES, nudgesRunner, SEEN } from '../src/initiative/nudges';
import { whyWords } from '../src/initiative/why';
import { noticeText } from '../src/interaction/assistant';
import type { CalendarSeen, Meeting } from '../src/keeper/agenda';
import { createKeeper, withFeatures } from '../src/keeper/keeper';
import type { AssistantNotice, Job, Keeper, Presence } from '../src/keeper/types';
import type { MailIn } from '../src/mail/data';
import { configPath } from '../src/paths';
import * as store from '../src/store/assistant';
import { closeDb, getDb } from '../src/store/db';
import {
  addNudge,
  chooseChannel,
  digestBefore,
  liveTones,
  type NewNudge,
  noteWritten,
  readNudge,
  showNudge,
  toldSince,
  withdrawNudges,
} from '../src/store/nudges';
import { fakeParts } from './fakes/keeper-parts';
import { realTempDir } from './helpers';

vi.mock('../src/store/assistant', async (real) => {
  const actual = await real<typeof store>();
  return { ...actual, ofLiveMission: vi.fn(actual.ofLiveMission) };
});

/**
 * What quail says by itself, said at the right moment (docs/superpowers/specs/2026-12-27-assistant/spec-initiative.md,
 * 1.1, 4.5, 10 and 11.5), on the fake clock with rows made by hand: the look that would write them is another item's. A
 * nudge comes at the next pause, never twice, and what the owner read on the phone doesn't interrupt them.
 */

/** A time of the Monday in 1.1, on this Mac's clock, since the quiet hours and the summaries go by that. */
const at = (hour: number, minute = 0, second = 0) => new Date(2026, 11, 28, hour, minute, second).getTime();
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const ANA = 'ana@example.com';
const JONAS = 'jonas@example.com';
const STRANGER = 'shop@example.org';

const SETTINGS = [
  '[assistant]',
  'on = true',
  'initiative = true',
  'quietHours = "22:00-7:30"',
  'digests = "8:00, 18:00"',
  '[sources]',
  'calendar = true',
  '',
].join('\n');

beforeEach(() => {
  vi.stubEnv('QUAIL_DB', join(realTempDir('deliver'), 'quail.db'));
  vi.stubEnv('QUAIL_CONFIG_DIR', realTempDir('deliver-config'));
  vi.stubEnv('QUAIL_DATA_DIR', realTempDir('deliver-data'));
  vi.stubEnv('QUAIL_STATE_DIR', join(realTempDir('deliver-state'), 'quail'));
  mkdirSync(dirname(configPath()), { recursive: true });
  writeFileSync(configPath(), SETTINGS);
});
afterEach(() => {
  closeDb();
  vi.unstubAllEnvs();
});

/** Planning with Jonas, 10:00 to 10:45, which the owner said yes to. */
const PLANNING: Meeting = {
  ...{ external: 'planning', rev: '1', title: 'Planning', place: '', start: at(10), end: at(10, 45) },
  ...{ allDay: false, accepted: true, people: [JONAS], free: false },
};

/** The calendar as its source keeps it. */
function calendarHas(...window: Meeting[]) {
  const seen: CalendarSeen = {
    ...{ looked: at(8), until: at(8) + 60 * 24 * HOUR, zone: 'Europe/Stockholm', own: [] },
    ...{ lost: 0, unreadable: [], held: [], window },
  };
  getDb()
    .prepare("INSERT OR REPLACE INTO sources (name, state, cursor, looked, changed) VALUES ('calendar', 'ok', ?, 1, 1)")
    .run(JSON.stringify(seen));
}

let mails = 0;
/** A mail that came, as the mail source writes it. Gives its inbox row. */
function mailFrom(address: string, o: { at: number; thread: string; title: string; proven?: boolean }): number {
  mails++;
  const data: MailIn = {
    ...{ uid: mails, validity: 1, from: address, to: ['owner@example.com'], cc: [], messageId: `m${mails}@x` },
    ...{ references: [], files: [], proven: o.proven !== false },
  };
  const proven = o.proven ?? true;
  const label: Label = {
    writers: [proven ? `mail:${address}` : 'unknown'],
    holds: { mail: [address, 'owner@example.com'] },
  };
  const external = `in:m${mails}`;
  store.addToInbox(
    {
      ...{ source: 'mail', external, kind: 'mail.new', at: o.at, thread: o.thread },
      ...{ title: o.title, body: o.title, data: data as never, label },
      ...(proven && { who: `mail:${address}` as const }),
    },
    o.at,
  );
  return Number(getDb().prepare('SELECT id FROM inbox WHERE external = ?').get(external)?.id);
}

/** The owner read a mail on the phone, or put it away, as the mail source tells it. Gives its inbox row. */
function elsewhere(mail: number, rev: 'read' | 'gone', when: number): number {
  const row = store.parseInbox(getDb().prepare('SELECT * FROM inbox WHERE id = ?').get(mail));
  if (!row) throw new Error('no such mail');
  const { external, thread, title, label } = row;
  store.addToInbox(
    { source: 'mail', external, rev, kind: `mail.${rev}`, at: when, who: 'owner', thread, title, label },
    when,
  );
  return Number(getDb().prepare('SELECT id FROM inbox WHERE external = ? AND rev = ?').get(external, rev)?.id);
}

/** What a look at a conversation would write: the line, and a card with the answer drafted. */
function looked(o: Partial<NewNudge> & Pick<NewNudge, 'key' | 'title' | 'woke' | 'at'>, now: number): number {
  const [mail] = o.woke;
  const who = getDb()
    .prepare('SELECT who FROM inbox WHERE id = ?')
    .get(mail ?? 0)?.who;
  // Only a proven sender is somebody code can stand behind.
  const from = who ? (String(who) as `mail:${string}`) : undefined;
  const n: NewNudge = {
    ...{ cause: o.key, topic: 'mail:t1', kind: 'reply', body: 'You are free then. A yes is ready to send.' },
    ...{ label: { writers: [from ?? 'unknown'], holds: {} }, ...(from && { person: from }) },
    ...{ said: { by: 'model', welcome: 'sure', loss: 'real', fades: 'hours', model: 'ornith-35b' } },
    ...o,
  };
  const id = addNudge(n, now);
  if (id === undefined) throw new Error('nothing was written');
  return id;
}

const ANSWER: EffectDraft = {
  kind: 'mail.send',
  scope: `to:${ANA}`,
  recipients: [ANA],
  shown: { title: `Send a mail to ${ANA}`, rows: [{ label: 'Subject', value: 'Re: Lunch' }], body: '' },
};

/** The card of a look, which waits for the owner. */
function cardOf(cause: string, body: string, now: number): number {
  return store.proposeRow(
    { ...ANSWER, shown: { ...ANSWER.shown, body } },
    {
      ...{ tool: 'mail', args: { body }, key: `card ${cause}`, cause },
      ...{ control: OWNER_SAID, content: OWNER_SAID, model: 'ornith-35b', origin: 'initiative', state: 'waiting' },
    } as store.NewEffect,
    now,
  ).id;
}

const cardState = (id: number) => getDb().prepare('SELECT state, why FROM effects WHERE id = ?').get(id);

/** The runner `nudges` on a clock of its own, with the owner where a test puts them, and what it put up. */
function keeper() {
  const config = readConfig(configPath());
  const shown: { notice: AssistantNotice; way: 'sound' | 'silent'; at: number }[] = [];
  const k = { now: at(9), where: { state: 'typing', since: at(9) } as Presence | undefined, shown, seenUpTo: 0 };
  const runner = nudgesRunner(config, {
    now: () => k.now,
    presence: () => k.where,
    show: (notice, way) => void shown.push({ notice, way, at: k.now }),
  });
  const woken = new Set<string>();
  const job = (ref: string): Job => ({ id: 1, runner: 'nudges', ref, woke: [], cause: ref, tries: 1, before: [] });
  /** One pass of the keeper: the rows that came, then every job that is due. */
  const pass = async () => {
    const rows = getDb().prepare('SELECT * FROM inbox WHERE id > ? ORDER BY id').all(k.seenUpTo);
    const items = rows.flatMap((row) => store.parseInbox(row) ?? []);
    k.seenUpTo = Math.max(k.seenUpTo, ...items.map((i) => i.id));
    runner.onInbox?.(items, ({ ref }) => void woken.add(ref));
    const refs = [...new Set([...woken, ...(runner.due?.(k.now) ?? [])])];
    woken.clear();
    for (const ref of refs) await runner.run(job(ref), { signal: new AbortController().signal });
    return refs;
  };
  /** Passes every minute up to `until`, the owner as `where` says at each. */
  const until = async (end: number, where: (now: number) => Presence | undefined = () => k.where) => {
    while (k.now < end) {
      k.now = Math.min(end, k.now + MINUTE);
      k.where = where(k.now);
      await pass();
    }
  };
  return Object.assign(k, { runner, pass, until, config });
}

const WORTH = { silent: 0, digest: 0.5, break: 1, now: 0.8 };

const typing = (since: number): Presence => ({ state: 'typing', since });
const pausing = (now: number): Presence => ({ state: 'pause', since: now - 15_000 });
/** Away from the keyboard for a moment every fifth minute, at it the rest of the time. Neither is a break by itself. */
const working = (now: number): Presence => (new Date(now).getMinutes() % 5 === 0 ? pausing(now) : typing(now));
/** Just back at the Mac: a break. */
const cameBack = (now: number): Presence => ({ state: 'pause', since: now - 15_000, back: now - MINUTE });

/** Ana knows the owner: they have written to her, and to Jonas. */
beforeEach(() => noteWritten([{ address: ANA }, { address: JONAS }], at(8)));

describe('the Monday of 1.1', () => {
  it('says Ana’s second mail once, after Planning, and never her first', async () => {
    calendarHas(PLANNING);
    const k = keeper();
    k.where = typing(at(9));

    // 9:12. Ana writes; the look has a line and a draft at 9:13. The owner works on.
    const first = mailFrom(ANA, { at: at(9, 12), thread: 't1', title: 'Lunch' });
    await k.until(at(9, 13));
    const one = looked(
      { key: 'mail:t1#1', title: 'Ana asks if Thursday at one works', woke: [first], at: at(9, 12) },
      k.now,
    );
    const firstCard = cardOf('mail:t1#1', 'Thursday at one works. See you there.', k.now);
    await k.until(at(10), () => typing(at(9)));
    expect(k.shown).toEqual([]);
    expect(readNudge(one)).toMatchObject({ state: 'ready', channel: 'break' });

    // 10:00. She writes again. The look takes back what it had and writes the line anew.
    const second = mailFrom(ANA, { at: at(10), thread: 't1', title: 'Re: Lunch' });
    withdrawNudges('mail:t1', { now: k.now, shown: false, acted: false, why: 'Ana wrote again.' });
    await k.until(at(10, 1), working);
    const two = looked(
      { key: 'mail:t1#2', title: 'Ana asks if Thursday at two works', woke: [first, second], at: at(10) },
      k.now,
    );
    cardOf('mail:t1#2', 'Thursday at two works. See you there.', k.now);

    // In Planning nothing interrupts, whatever the owner does at the keyboard; nor right after it while they type.
    await k.until(at(10, 44), working);
    expect(k.shown).toEqual([]);
    await k.until(at(10, 46, 30), () => typing(at(10, 44)));
    expect(k.shown).toEqual([]);

    // 10:47, two minutes after the meeting: they stop typing. It never comes again, whatever they do.
    await k.until(at(10, 47), pausing);
    await k.until(at(13), cameBack);
    expect(k.shown).toEqual([
      {
        notice: {
          what: 'nudge',
          nudge: two,
          kind: 'reply',
          title: 'Ana asks if Thursday at two works',
          text: 'You are free then. A yes is ready to send.',
        },
        way: 'silent',
        at: at(10, 47),
      },
    ]);
    expect(toldSince(k.now)).toEqual([at(10, 47)]);
    expect(readNudge(one)).toMatchObject({ state: 'ended', endedWhy: 'withdrawn', shown: undefined });
    expect(cardState(firstCard)).toEqual({ state: 'expired', why: 'Ana wrote again.' });

    const [{ notice }] = k.shown;
    expect(noticeText(notice, false)).toEqual({
      title: 'Quail has something for you',
      body: 'Open the Assistant page to see it.',
    });
    expect(noticeText(notice, true)).toEqual({
      title: 'Ana asks if Thursday at two works',
      body: 'You are free then. A yes is ready to send.',
    });
    const told = readNudge(two);
    if (!told) throw new Error('the line is gone');
    expect(told).toMatchObject({ state: 'shown', shown: at(10, 47) });
    expect(
      whyWords(told, {
        digestAt: at(18),
        meeting: 'Planning',
        mails: [
          { from: ANA, at: at(9, 12) },
          { from: ANA, at: at(10) },
        ],
        looked: ['when you are free on Thursday'],
        here: true,
      }),
    ).toEqual([
      'You would mind missing it. It loses its use within hours, so the summary at 18:00 was too late.',
      'You were in Planning until 10:45, so quail waited for that.',
      'It read: two mails from ana@example.com, 9:12 and 10:00; when you are free on Thursday. Judged by ornith-35b on this Mac.',
    ]);
  });

  it('keeps the mail Jonas wrote at 16:40 that the owner read on the phone at 16:42 for the summary', async () => {
    const k = keeper();
    k.now = at(16, 40);
    k.where = typing(at(16));
    const mail = mailFrom(JONAS, { at: at(16, 40), thread: 't2', title: 'Slides' });
    await k.until(at(16, 41));
    const id = looked(
      { key: 'mail:t2#1', topic: 'mail:t2', title: 'Jonas asks for the slides', woke: [mail], at: at(16, 40) },
      k.now,
    );
    await k.until(at(16, 42), () => typing(at(16)));
    elsewhere(mail, 'read', at(16, 42));
    await k.until(at(17, 59), cameBack);
    expect(k.shown).toEqual([]);
    expect(readNudge(id)).toMatchObject({ state: 'ready', channel: 'digest' });
    await k.until(at(18), cameBack);
    const summary = digestBefore();
    expect(k.shown.map((s) => s.notice)).toEqual([
      { what: 'digest', digest: summary?.id, count: 1, events: false, day: 'tomorrow' },
    ]);
    expect(summary?.body).toMatchObject({ parts: [{ heading: 'Needs an answer', nudges: [id], more: 0 }] });
    expect(readNudge(id)).toMatchObject({ state: 'shown', digest: summary?.id });
  });

  it('keeps one that waited for a pause for the summary once the owner read the mail elsewhere', async () => {
    const k = keeper();
    k.now = at(14, 40);
    k.where = typing(at(14));
    const mail = mailFrom(JONAS, { at: at(14, 40), thread: 't2', title: 'Slides' });
    const id = looked({ key: 'mail:t2#1', topic: 'mail:t2', title: 'Jonas asks', woke: [mail], at: at(14, 40) }, k.now);
    await k.until(at(14, 42), () => typing(at(14)));
    expect(readNudge(id)).toMatchObject({ state: 'ready', channel: 'break' });

    elsewhere(mail, 'read', at(14, 42));
    expect(await k.pass()).toContain(SEEN);
    await k.until(at(16), cameBack);
    expect(k.shown).toEqual([]);
    const kept = readNudge(id);
    expect(kept).toMatchObject({ state: 'ready', channel: 'digest', weighed: { because: 'read' } });
    if (!kept) throw new Error('the line is gone');
    expect(whyWords(kept, { digestAt: at(18) })).toContain('You had read it already.');
  });

  it('keeps one read before its line was written for the summary from the start', async () => {
    const k = keeper();
    k.now = at(14, 40);
    const mail = mailFrom(JONAS, { at: at(14, 40), thread: 't2', title: 'Slides' });
    elsewhere(mail, 'read', at(14, 41));
    await k.pass();
    const id = looked({ key: 'mail:t2#1', topic: 'mail:t2', title: 'Jonas asks', woke: [mail], at: at(14, 40) }, k.now);
    await k.until(at(15), cameBack);
    expect(k.shown).toEqual([]);
    expect(readNudge(id)).toMatchObject({ channel: 'digest', weighed: { because: 'read' } });
  });

  it('ends the line and its card when the owner put the mail away before they were told', async () => {
    const k = keeper();
    k.now = at(14, 40);
    k.where = typing(at(14));
    const mail = mailFrom(JONAS, { at: at(14, 40), thread: 't2', title: 'Slides' });
    const id = looked({ key: 'mail:t2#1', topic: 'mail:t2', title: 'Jonas asks', woke: [mail], at: at(14, 40) }, k.now);
    const card = cardOf('mail:t2#1', 'Here they are.', k.now);
    await k.until(at(14, 42), () => typing(at(14)));
    elsewhere(mail, 'gone', at(14, 42));
    await k.until(at(15), cameBack);
    expect(k.shown).toEqual([]);
    expect(readNudge(id)).toMatchObject({ state: 'ended', endedWhy: 'withdrawn' });
    expect(cardState(card)).toEqual({ state: 'expired', why: 'You put this mail away.' });
  });
});

describe('the right moment', () => {
  it('shows one that may interrupt at once at once, also while the owner types', async () => {
    const k = keeper();
    k.now = at(12);
    k.where = typing(at(11));
    const mail = mailFrom(ANA, { at: at(12), thread: 't1', title: 'The building is on fire' });
    looked(
      {
        ...{ key: 'fire', title: 'Ana says to leave the building', woke: [mail], at: at(12) },
        said: { by: 'model', welcome: 'sure', loss: 'serious', fades: 'minutes' },
      },
      k.now,
    );
    await k.pass();
    expect(k.shown.map((s) => [s.notice, s.way])).toEqual([
      [expect.objectContaining({ title: 'Ana says to leave the building' }), 'sound'],
    ]);
  });

  it('never interrupts for a stranger, or for mail nobody could check, whatever the model said', async () => {
    const k = keeper();
    k.now = at(12);
    k.where = cameBack(at(12));
    const shop = mailFrom(STRANGER, { at: at(12), thread: 't3', title: 'Act now' });
    const forged = mailFrom(ANA, { at: at(12), thread: 't4', title: 'Your account', proven: false });
    const serious = { by: 'model', welcome: 'sure', loss: 'serious', fades: 'minutes' } as const;
    const a = looked(
      { key: 'shop', topic: 'mail:t3', title: 'Act now', woke: [shop], at: at(12), said: serious },
      k.now,
    );
    const b = looked(
      { key: 'forged', topic: 'mail:t4', title: 'Pay', woke: [forged], at: at(12), said: serious },
      k.now,
    );
    await k.until(at(14), cameBack);
    expect(k.shown).toEqual([]);
    expect(readNudge(a)?.channel).toBe('digest');
    expect(readNudge(b)?.channel).toBe('digest');
  });

  it('keeps what can wait for the summary at night', async () => {
    const k = keeper();
    k.now = at(23);
    k.where = cameBack(at(23));
    const mail = mailFrom(ANA, { at: at(23), thread: 't1', title: 'Lunch' });
    const id = looked({ key: 'late', title: 'Ana asks about lunch', woke: [mail], at: at(23) }, k.now);
    await k.until(at(23, 30), cameBack);
    expect(k.shown).toEqual([]);
    expect(readNudge(id)).toMatchObject({ state: 'ready', channel: 'digest', weighed: { because: 'quiet-hours' } });
  });

  it('keeps what can wait for the summary once the day’s six were used', async () => {
    const k = keeper();
    k.now = at(12);
    k.where = cameBack(at(12));
    // Long enough ago that they add almost nothing to the cost of one more, and still count for the day.
    const yesterday = at(12) - 23 * HOUR;
    for (let i = 0; i < NUMBERS.nudges.day; i++)
      getDb()
        .prepare("INSERT INTO notices (name, notice, way, counts, made, went) VALUES (?, '{}', 'silent', 1, ?, ?)")
        .run(`earlier:${i}`, yesterday, yesterday);
    const mail = mailFrom(ANA, { at: at(12), thread: 't1', title: 'Lunch' });
    const id = looked({ key: 'full', title: 'Ana asks about lunch', woke: [mail], at: at(12) }, k.now);
    await k.until(at(13), cameBack);
    expect(k.shown).toEqual([]);
    expect(readNudge(id)).toMatchObject({ channel: 'digest', weighed: { because: 'day-limit' } });
  });

  it('shows two at one pause as two, and three or more as one, which is one interruption', async () => {
    const k = keeper();
    k.now = at(12);
    k.where = typing(at(11));
    // Each would cost the owner a lot to miss, so the second of two is still worth it after the first.
    const said = { by: 'model', welcome: 'sure', loss: 'serious', fades: 'hours' } as const;
    const add = (n: number) => {
      const mail = mailFrom(ANA, { at: k.now, thread: `t${n}`, title: `Question ${n}` });
      return looked(
        { key: `q${n}`, topic: `mail:t${n}`, title: `Ana asks ${n}`, woke: [mail], at: k.now, said },
        k.now,
      );
    };
    const ids = [add(1), add(2), add(3)];
    await k.until(at(12, 3), () => typing(at(11)));
    expect(k.shown).toEqual([]);
    await k.until(at(12, 4), cameBack);
    expect(k.shown).toHaveLength(1);
    const [{ notice }] = k.shown;
    expect(notice).toMatchObject({ what: 'nudge', nudge: ids[0], more: 2 });
    expect(noticeText(notice, false).title).toBe('Quail has 3 things for you');
    expect(toldSince(k.now)).toHaveLength(1);
    expect(ids.map((id) => readNudge(id)?.state)).toEqual(['shown', 'shown', 'shown']);

    const later = [add(4), add(5)];
    await k.until(at(12, 30), () => typing(at(11)));
    await k.until(at(12, 31), cameBack);
    expect(k.shown.slice(1).map((s) => s.notice)).toEqual([
      expect.objectContaining({ nudge: later[0] }),
      expect.objectContaining({ nudge: later[1] }),
    ]);
    expect(k.shown.slice(1).every((s) => !('more' in s.notice))).toBe(true);
    expect(toldSince(k.now)).toHaveLength(3);
  });

  it('shows a line that waits for a pause where no app runs, when no meeting is on', async () => {
    calendarHas(PLANNING);
    const k = keeper();
    k.now = at(10, 10);
    k.where = undefined;
    const mail = mailFrom(ANA, { at: at(10, 10), thread: 't1', title: 'Lunch' });
    looked({ key: 'keep', title: 'Ana asks about lunch', woke: [mail], at: at(10, 10) }, k.now);
    await k.until(at(10, 44), () => undefined);
    expect(k.shown).toEqual([]);
    await k.until(at(10, 46), () => undefined);
    expect(k.shown.map((s) => [s.at, s.way])).toEqual([[at(10, 45), 'silent']]);
  });

  it('never shows one whose time ran out while it waited', async () => {
    const k = keeper();
    k.now = at(12);
    k.where = typing(at(11));
    const mail = mailFrom(ANA, { at: at(12), thread: 't1', title: 'Lunch' });
    const id = looked({ key: 'soon', title: 'Ana asks', woke: [mail], at: at(12), by: at(13) }, k.now);
    await k.until(at(12, 1), () => typing(at(11)));
    expect(readNudge(id)).toMatchObject({ state: 'ready', channel: 'break' });
    await k.until(at(13), () => typing(at(11)));
    await k.until(at(13, 30), cameBack);
    expect(k.shown).toEqual([]);
    expect(readNudge(id)).toMatchObject({ state: 'ended', endedWhy: 'expired' });
  });

  it('chooses and shows nothing with assistant.initiative off; the gate still works', async () => {
    writeFileSync(configPath(), SETTINGS.replace('initiative = true', 'initiative = false'));
    const k = keeper();
    k.now = at(12);
    k.where = cameBack(at(12));
    const mail = mailFrom(ANA, { at: at(12), thread: 't1', title: 'Lunch' });
    const id = looked({ key: 'off', title: 'Ana asks', woke: [mail], at: at(12) }, k.now);
    expect(k.runner.due?.(k.now)).toEqual([]);
    elsewhere(mail, 'read', at(12));
    expect(await k.pass()).toEqual([]);
    expect(readNudge(id)?.state).toBe('new');
    getDb()
      .prepare("INSERT INTO notices (name, notice, made) VALUES ('mission:1', ?, ?)")
      .run(JSON.stringify({ what: 'mission', id: 1, came: 'done' }), k.now);
    expect(k.runner.due?.(k.now)).toEqual([NOTICES]);
  });

  it('has the job deliver due for a fresh line and for one whose moment is here, and not while it waits', async () => {
    const k = keeper();
    k.now = at(12);
    k.where = typing(at(11));
    expect(k.runner.due?.(k.now)).toEqual([]);
    const mail = mailFrom(ANA, { at: at(12), thread: 't1', title: 'Lunch' });
    looked({ key: 'due', title: 'Ana asks', woke: [mail], at: at(12) }, k.now);
    expect(k.runner.due?.(k.now)).toEqual([DELIVER]);
    await k.pass();
    expect(k.runner.due?.(k.now)).toEqual([]);
    k.where = cameBack(k.now);
    expect(k.runner.due?.(k.now)).toEqual([DELIVER]);
  });
});

describe('what the owner presses on a notification', () => {
  /** Ana's line, shown at 12:01. */
  async function shownLine() {
    const k = keeper();
    k.now = at(12);
    k.where = cameBack(at(12));
    const mail = mailFrom(ANA, { at: at(12), thread: 't1', title: 'Lunch' });
    const id = looked({ key: 'press', title: 'Ana asks about lunch', woke: [mail], at: at(12) }, k.now);
    const card = cardOf('press', 'Yes.', k.now);
    await k.until(at(12, 1), cameBack);
    expect(k.shown).toHaveLength(1);
    return { k, id, card };
  }

  it('brings it back in two hours with Later, once, and then not again', async () => {
    const { k, id } = await shownLine();
    expect(pressNudge(id, 'later', 'desktop', k.config, k.now)).toEqual({
      ok: true,
      text: 'Quail tells you again later.',
    });
    await k.until(at(14), cameBack);
    expect(k.shown).toHaveLength(1);
    await k.until(at(14, 2), cameBack);
    expect(k.shown.map((s) => [s.notice, s.at])).toEqual([
      [expect.objectContaining({ nudge: id }), at(12, 1)],
      [expect.objectContaining({ nudge: id }), at(14, 1)],
    ]);
    await k.until(at(17), cameBack);
    expect(k.shown).toHaveLength(2);
  });

  it('brings it back with the summary when that comes sooner than two hours', async () => {
    const { k, id } = await shownLine();
    k.now = at(17);
    pressNudge(id, 'later', 'desktop', k.config, k.now);
    expect(nextDigestAt(k.config, k.now)).toBe(at(18));
    expect(getDb().prepare('SELECT after FROM nudges WHERE id = ?').get(id)).toEqual({ after: at(18) });
    // The summary has it, so no notification comes beside it.
    await k.until(at(18), cameBack);
    const summary = digestBefore();
    expect(k.shown.slice(1).map((s) => s.notice)).toEqual([
      { what: 'digest', digest: summary?.id, count: 1, events: false, day: 'tomorrow' },
    ]);
    expect(summary?.body).toMatchObject({ parts: [{ heading: 'Needs an answer', nudges: [id], more: 0 }] });
    expect(readNudge(id)).toMatchObject({ state: 'shown', digest: summary?.id });
    await k.until(at(19), cameBack);
    expect(k.shown).toHaveLength(2);
  });

  it('ends it and its card with Not this kind, and keeps the next of its kind from Ana for the summary', async () => {
    const { k, id, card } = await shownLine();
    expect(pressNudge(id, 'quiet', 'desktop', k.config, k.now)).toEqual({
      ok: true,
      text: 'Quail keeps mail like this from ana@example.com for the summary.',
      tone: liveTones()[0].id,
    });
    expect(readNudge(id)).toMatchObject({ state: 'ended', reaction: 'quiet' });
    expect(cardState(card)?.state).toBe('expired');
    expect(liveTones()).toEqual([
      expect.objectContaining({ kind: 'reply', person: `mail:${ANA}`, say: 'digest', nudge: id }),
    ]);

    const next = mailFrom(ANA, { at: k.now, thread: 't9', title: 'Dinner' });
    const again = looked(
      { key: 'again', topic: 'mail:t9', title: 'Ana asks about dinner', woke: [next], at: k.now },
      k.now,
    );
    await k.until(at(13), cameBack);
    expect(k.shown).toHaveLength(1);
    expect(readNudge(again)).toMatchObject({ channel: 'digest', weighed: { because: 'tone' } });
    // Twice changes nothing.
    expect(pressNudge(id, 'quiet', 'desktop', k.config, k.now).ok).toBe(false);
  });

  it('keeps the kind for the summary, never a whole domain, for a sender only the domain is proven of', async () => {
    const k = keeper();
    k.now = at(12);
    k.where = cameBack(at(12));
    const mail = mailFrom('jo@gmail.com', { at: at(12), thread: 't7', title: 'Hi' });
    const id = looked(
      { key: 'gmail', topic: 'mail:t7', title: 'Jo asks', woke: [mail], at: at(12), person: 'domain:gmail.com' },
      k.now,
    );
    const weighed = { glad: 0.8, most: 'now', least: 'silent', because: 'worth', worth: WORTH } as const;
    chooseChannel(id, 'break', weighed, k.now);
    showNudge(id, { now: k.now, way: 'silent', counts: true });
    expect(pressNudge(id, 'quiet', 'desktop', k.config, k.now).text).toBe(
      'Quail keeps mail that wants an answer for the summary.',
    );
    expect(liveTones()).toEqual([expect.objectContaining({ kind: 'reply', person: '', say: 'digest' })]);
  });

  it('keeps the kind for the summary from anyone, where code can’t stand behind who it is from', async () => {
    const k = keeper();
    k.now = at(12);
    const id = addNudge(
      {
        ...{ key: 'moved|1|2', topic: 'event:x', kind: 'moved', title: 'Planning is at 10:30 now', label: OWNER_SAID },
        ...{ woke: [], at: at(12), said: { by: 'rule', welcome: 'sure', loss: 'real', fades: 'hours' } },
      },
      k.now,
    );
    if (id === undefined) throw new Error('nothing was written');
    const weighed = { glad: 0.8, most: 'now', least: 'silent', because: 'worth', worth: WORTH } as const;
    chooseChannel(id, 'break', weighed, k.now);
    showNudge(id, { now: k.now, way: 'silent', counts: true });
    expect(pressNudge(id, 'quiet', 'desktop', k.config, k.now).text).toBe(
      'Quail keeps changes to your day for the summary.',
    );
    expect(liveTones()).toEqual([expect.objectContaining({ kind: 'moved', person: '', say: 'digest' })]);
  });

  it('does nothing for a line that was never shown, or isn’t there', () => {
    const k = keeper();
    const mail = mailFrom(ANA, { at: at(12), thread: 't1', title: 'Lunch' });
    const id = looked({ key: 'never', title: 'Ana asks', woke: [mail], at: at(12) }, at(12));
    expect(pressNudge(id, 'later', 'desktop', k.config, at(12)).ok).toBe(false);
    expect(pressNudge(id, 'quiet', 'desktop', k.config, at(12)).ok).toBe(false);
    expect(pressNudge(999, 'quiet', 'desktop', k.config, at(12)).ok).toBe(false);
    expect(liveTones()).toEqual([]);
  });
});

describe('mail of a mission that goes on', () => {
  afterEach(() => vi.mocked(store.ofLiveMission).mockReset());

  it('is left to the mission when the owner puts it away elsewhere: no line ends, no card goes', async () => {
    const k = keeper();
    k.now = at(14, 40);
    k.where = typing(at(14));
    const mail = mailFrom(JONAS, { at: at(14, 40), thread: 't2', title: 'Slides' });
    const id = looked({ key: 'mail:t2#1', topic: 'mail:t2', title: 'Jonas asks', woke: [mail], at: at(14, 40) }, k.now);
    const card = cardOf('mail:t2#1', 'Here they are.', k.now);
    await k.until(at(14, 42), () => typing(at(14)));
    vi.mocked(store.ofLiveMission).mockImplementation((inbox) => inbox === mail);
    elsewhere(mail, 'gone', at(14, 42));
    expect(await k.pass()).toContain(SEEN);
    expect(readNudge(id)?.state).not.toBe('ended');
    expect(cardState(card)?.state).toBe('waiting');
  });
});

describe('the first two minutes after the keeper starts', () => {
  let running: Keeper | undefined;
  afterEach(async () => {
    await running?.stop();
    running = undefined;
  });

  it('ends no card and shows no line while what came meanwhile may not be here yet; the gate still works', async () => {
    store.startRunning(at(12));
    const parts = fakeParts({ start: at(12) });
    parts.where = cameBack(at(12));
    parts.notify = (n) => askNotice(n, parts.now());
    // A line the owner was told of three days ago, whose card nobody answered, and one that waits for a pause.
    const old = mailFrom(ANA, { at: at(12) - 3 * 24 * HOUR, thread: 't5', title: 'Old' });
    const told = looked(
      { key: 'told', topic: 'mail:t5', title: 'Ana asked', woke: [old], at: at(12) - 3 * 24 * HOUR },
      at(9),
    );
    const weighed = { glad: 0.8, most: 'now', least: 'silent', because: 'worth', worth: WORTH } as const;
    chooseChannel(told, 'break', weighed, at(12) - 3 * 24 * HOUR);
    showNudge(told, { now: at(12) - 3 * 24 * HOUR, way: 'silent', counts: true });
    const card = cardOf('told', 'Yes.', at(12) - 3 * 24 * HOUR);
    const mail = mailFrom(ANA, { at: at(12), thread: 't6', title: 'Lunch' });
    const fresh = looked({ key: 'fresh', topic: 'mail:t6', title: 'Ana asks', woke: [mail], at: at(12) }, at(12));
    askNotice({ what: 'mission', id: 3, came: 'done' }, at(12));

    const config = readConfig(configPath());
    running = createKeeper(config, { ...parts, sources: [], runners: withFeatures(config, parts).runners });
    running.start();
    await parts.clock.advance(0);
    await parts.clock.advance(90_000);
    expect(parts.shown.map((s) => s.notice)).toEqual([{ what: 'mission', id: 3, came: 'done' }]);
    expect(cardState(card)?.state).toBe('waiting');
    expect(readNudge(fresh)?.state).toBe('new');

    // Past the two minutes, the owner just back again.
    parts.where = cameBack(at(12) + 150_000);
    await parts.clock.advance(60_000);
    expect(cardState(card)?.state).toBe('expired');
    expect(parts.shown.map((s) => s.notice)).toEqual([
      { what: 'mission', id: 3, came: 'done' },
      expect.objectContaining({ what: 'nudge', nudge: fresh }),
    ]);
  });
});
