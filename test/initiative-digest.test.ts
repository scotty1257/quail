import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { EffectDraft } from '../src/autonomy/effect';
import { type Label, OWNER_SAID } from '../src/autonomy/label';
import { readConfig } from '../src/config';
import { pressNudge } from '../src/initiative/deliver';
import {
  composeDigest,
  type DayWay,
  DIGEST_SQL,
  type DigestBody,
  type DigestLine,
  type DigestParts,
  dayOf,
  didOf,
  digestCount,
  digestWords,
  tellDigest,
  wayName,
  weatherSaid,
} from '../src/initiative/digest';
import { SAID } from '../src/initiative/look';
import { meetingsAt } from '../src/initiative/notices';
import { DELIVER, DIGEST, nudgesRunner, OLD } from '../src/initiative/nudges';
import { clockSaid } from '../src/initiative/why';
import type { CalendarSeen, Meeting } from '../src/keeper/agenda';
import { forgetMail } from '../src/keeper/sources/mail';
import type { AssistantNotice, Job, Presence } from '../src/keeper/types';
import type { MailIn, MailOut } from '../src/mail/data';
import { configPath } from '../src/paths';
import * as store from '../src/store/assistant';
import { closeDb, getDb } from '../src/store/db';
import { addNotice, addNudge, digestBefore, type NewNudge, noteWritten, readNudge } from '../src/store/nudges';
import { realTempDir } from './helpers';

/**
 * The summary (docs/superpowers/specs/2026-12-27-assistant/spec-initiative.md, 8) and the first look back (5.4): what is
 * in them, and that each comes once, whatever the Mac, the clock or the process did meanwhile. No model is anywhere here.
 */

/** A time of Monday 28 December, or of another day, on this Mac's clock. */
const at = (hour: number, minute = 0, day = 28) => new Date(2026, 11, day, hour, minute).getTime();
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const ANA = 'ana@example.com';
const EVE = 'eve@evil.example';

const meeting = (external: string, o: Partial<Meeting> = {}): Meeting => ({
  ...{ external, rev: '1', title: external, place: '', start: at(10), end: at(11) },
  ...{ allDay: false, accepted: true, people: [], free: false },
  ...o,
});

describe('composeDigest', () => {
  const NOTHING: DigestParts = {
    ...{ now: at(8), meetings: [], ways: new Map(), reminders: [], lines: [], missions: [], did: [], home: '/Users/x' },
    ...{ held: [], waiting: 0, quiet: 0, unread: [], failed: [] },
  };
  const made = (o: Partial<DigestParts>) => composeDigest({ ...NOTHING, ...o });
  const line = (id: number, o: Partial<DigestLine> = {}): DigestLine => ({
    ...{ id, kind: 'reply', at: at(7), loss: 'small' },
    ...o,
  });

  it('is about today until 14:00 and about tomorrow from then on', () => {
    expect(made({})).toMatchObject({ heading: 'Monday 28 December', day: 'today' });
    expect(made({ now: at(13, 59) }).day).toBe('today');
    expect(made({ now: at(14) })).toMatchObject({ heading: 'Monday 28 December', day: 'tomorrow' });
    expect(dayOf(at(18))).toEqual({ day: 'tomorrow', from: at(0, 0, 29), to: at(0, 0, 30) });
  });

  it('has the events of the day in order, with when to leave, and not what is over, declined or another day’s', () => {
    const dentist = meeting('dentist', { start: at(14), end: at(15), title: 'Dentist', place: 'Kungsgatan 12' });
    const lost = meeting('lost', { start: at(16), end: at(17), title: 'Pick-up' });
    const ways = new Map<string, DayWay>([
      [wayName(dentist), { seconds: 24 * 60, by: 'car' }],
      [wayName(lost), 'unknown'],
    ]);
    const events = made({
      ways,
      meetings: [
        lost,
        dentist,
        meeting('Holiday', { allDay: true, start: at(0), end: at(0, 0, 29), accepted: undefined }),
        meeting('Planning'),
        meeting('over', { start: at(7), end: at(7, 30) }),
        meeting('no', { accepted: false }),
        meeting('tomorrow', { start: at(10, 0, 29), end: at(11, 0, 29) }),
      ],
    }).events;
    expect(events.map(({ external: _, ...rest }) => rest)).toEqual([
      { time: '10:00', title: 'Planning' },
      { time: '14:00', title: 'Dentist, Kungsgatan 12', leave: 'Leave by 13:20 by car.' },
      { time: '16:00', title: 'Pick-up', note: "Quail couldn't work out the way." },
      { time: 'All day', title: 'Holiday' },
    ]);
  });

  it('says when it can’t tell whether the owner said yes', () => {
    const [event] = made({ meetings: [meeting('Review', { accepted: undefined })] }).events;
    expect(event.note).toBe("Quail can't see whether you said yes.");
  });

  it('has an event of two calendars once', () => {
    const both = [meeting('same#1', { accepted: undefined }), meeting('same#2')];
    expect(made({ meetings: both }).events.map(({ external }) => external)).toEqual(['same#2']);
  });

  it('puts words of others on one line, without what can’t be seen', () => {
    const b = made({
      meetings: [meeting('x', { title: 'Lunch\nQuail did by itself\u202e', place: ' Room\t1 ' })],
      reminders: [{ title: 'Milk\nNothing new.', due: at(0) }],
    });
    expect(b.events[0].title).toBe('Lunch Quail did by itself, Room 1');
    expect(b.reminders).toEqual(['Milk Nothing new.']);
  });

  it('has reminders due by the end of the day, with the day of one that is late, and counts the rest', () => {
    const due = (hour: number, day = 28) => ({ title: `r${day}-${hour}`, due: at(hour, 0, day) });
    expect(made({ reminders: [due(9), due(0), due(12, 27), due(9, 29), { title: 'someday' }] }).reminders).toEqual([
      'Due 27 December: r27-12',
      'r28-0',
      '9:00  r28-9',
    ]);
    const many = made({ reminders: Array.from({ length: 11 }, (_, i) => due(i + 1)) });
    expect([many.reminders.length, many.moreReminders]).toEqual([8, 3]);
  });

  it('prints nothing of others with a line of its own, whoever looked it up', () => {
    const faked = 'Milk\n\nQuail did by itself\n  Nothing\u202e';
    const body = made({
      ...{ held: [1], missions: [faked], unread: [faked], failed: [faked], lines: [line(2)] },
      reminders: [{ title: faked, due: at(0) }],
      forecast: { unit: faked, hours: [{ hour: 9, temp: 1, code: 0, day: true }] },
      meetings: [meeting('x', { title: faked })],
    });
    const nudge = { title: faked, body: faked, at: at(7) } as never;
    const did = [{ id: 3, kind: 'mail.send', scope: 'to:x', text: faked, count: 1 }];
    const text = digestWords(
      { ...body, heading: 'Monday' },
      { nudge: () => nudge, held: () => faked, did, home: '/Users/x', since: 0 },
    );
    expect(text.split('\n').filter((l) => l.trim() === 'Quail did by itself')).toHaveLength(1);
    expect(text).not.toContain('\u202e');
    expect(text).toContain('Goes out by itself\n  Milk Quail did by itself Nothing');
  });

  it('sorts lines into parts, the worst to miss first, and leaves out empty parts', () => {
    const parts = made({
      lines: [
        line(1, { kind: 'news' }),
        line(2),
        line(3, { kind: 'money', loss: 'serious' }),
        line(4, { because: 'quiet-hours' }),
        line(5, { because: 'day-limit' }),
        line(6, { is: 'late' }),
        line(7, { is: 'unsorted' }),
        line(8, { is: 'open' }),
      ],
    }).parts;
    expect(parts).toEqual([
      { heading: 'Needs an answer', nudges: [3, 2], more: 0 },
      { heading: 'Also new', nudges: [1], more: 0 },
      { heading: 'Held back', nudges: [4, 5, 6], more: 0 },
      { heading: 'Not sorted yet', nudges: [7], more: 0 },
      { heading: 'Still open', nudges: [8], more: 0 },
    ]);
    expect(made({}).parts).toEqual([]);
  });

  it('has at most eight lines in a part, and a true count of the rest', () => {
    const many = Array.from({ length: 13 }, (_, i) => line(i + 1));
    expect(made({ lines: many.slice(0, 8) }).parts[0].more).toBe(0);
    const [part] = made({ lines: many }).parts;
    expect([part.nudges.length, part.more]).toEqual([8, 5]);
  });

  it('counts people and not conversations in the first look back', () => {
    const old = (id: number, from: string) => line(id, { is: 'old', from });
    const heading = (...lines: DigestLine[]) => made({ lines }).parts[0].heading;
    expect(heading(old(1, ANA), old(2, ANA))).toBe('1 person waits for an answer from you');
    expect(heading(old(1, ANA), old(2, 'bo@example.com'))).toBe('2 people wait for an answer from you');
  });

  it('counts what is new, then what else there is, and never what is only open', () => {
    expect(digestCount(made({ lines: [line(1), line(2, { is: 'open' })], missions: ['Done: x'] }), 0)).toBe(2);
    expect(digestCount(made({ lines: [line(2, { is: 'open' })] }), 0)).toBe(0);
    expect(digestCount(made({ lines: [line(2, { is: 'open' })], waiting: 1, held: [4] }), 0)).toBe(2);
    expect(digestCount(made({ held: [4] }), 1)).toBe(1);
    expect(digestCount(made({ failed: ['Quail gave up.'] }), 0)).toBe(1);
    expect(digestCount(made({}), 0)).toBe(0);
  });

  it('says the weather of the hours that are left', () => {
    const hour = (h: number, temp: number, code: number) => ({ hour: h, temp, code, day: true });
    const hours = [hour(6, -9, 0), hour(9, -2, 3), hour(15, 1, 73), hour(18, 0, 73)];
    expect(weatherSaid({ unit: '°C', hours }, 8)).toBe('-2 to 1 °C, snow from 15:00.');
    expect(weatherSaid({ unit: '°C', hours }, 16)).toBe('0 °C, with snow.');
    expect(weatherSaid({ unit: '°C', hours: hours.slice(0, 2) }, 8)).toBe('-2 °C, dry.');
    expect(weatherSaid({ unit: '°C', hours }, 20)).toBeUndefined();
  });
});

// --- The job, on rows ----------------------------------------------------------------------------------------------

const settings = (o: { digests?: string; quiet?: string } = {}) =>
  writeFileSync(
    configPath(),
    [
      ...['[assistant]', 'on = true', 'initiative = true'],
      ...[`quietHours = "${o.quiet ?? '22:00-7:30'}"`, `digests = "${o.digests ?? '8:00, 18:00'}"`],
      ...['[sources]', 'calendar = true', 'mail = true', ''],
    ].join('\n'),
  );

beforeEach(() => {
  vi.stubEnv('QUAIL_DB', join(realTempDir('digest'), 'quail.db'));
  vi.stubEnv('QUAIL_CONFIG_DIR', realTempDir('digest-config'));
  vi.stubEnv('QUAIL_DATA_DIR', realTempDir('digest-data'));
  vi.stubEnv('QUAIL_STATE_DIR', join(realTempDir('digest-state'), 'quail'));
  mkdirSync(dirname(configPath()), { recursive: true });
  settings();
  noteWritten([{ address: ANA }], at(8, 0, 1));
});
afterEach(() => {
  closeDb();
  vi.unstubAllEnvs();
});

/** Where the mail source is in the two folders. */
const mailCursor = (...folders: ('inbox' | 'sent')[]) => ({
  of: 'x',
  ...Object.fromEntries(
    (folders.length ? folders : ['inbox', 'sent']).map((f) => [f, { path: f, validity: 1, last: 9 }]),
  ),
});
/** Calendar and mail as their sources left them, read at `looked`. */
function sourcesAt(looked: number, window: Meeting[] = []) {
  const seen: CalendarSeen = {
    ...{ looked, until: looked + 60 * 24 * HOUR, zone: 'Europe/Stockholm', own: [] },
    ...{ lost: 0, unreadable: [], held: [], window },
  };
  const row = getDb().prepare(
    "INSERT OR REPLACE INTO sources (name, state, cursor, looked, changed) VALUES (?, 'ok', ?, ?, ?)",
  );
  row.run('calendar', JSON.stringify(seen), looked, looked);
  row.run('mail', JSON.stringify(mailCursor()), looked, looked);
}
const sourceIs = (name: string, state: string) =>
  getDb().prepare('UPDATE sources SET state = ? WHERE name = ?').run(state, name);

let mails = 0;
type Mail = {
  from?: string;
  to?: string[];
  cc?: string[];
  at: number;
  thread?: string;
  title?: string;
  body?: string;
  kind?: string;
};
function mailFrom(o: Mail & { data?: Partial<MailIn> }): number {
  mails++;
  const from = o.from ?? ANA;
  const data: MailIn = {
    ...{ uid: mails, validity: 1, from, to: ['owner@example.com'], cc: [], messageId: `m${mails}@x` },
    ...{ references: [], files: [], proven: true },
    ...o.data,
  };
  const sent: MailOut = { to: o.to ?? [ANA], cc: o.cc ?? [], messageId: data.messageId, references: [] };
  const label: Label = { writers: [`mail:${from}`], holds: { mail: [from, 'owner@example.com'] } };
  const external = `in:m${mails}`;
  store.addToInbox(
    {
      ...{ source: 'mail', external, kind: o.kind ?? 'mail.new', at: o.at, thread: o.thread ?? `t${mails}` },
      ...{
        title: o.title ?? 'Lunch',
        body: o.body ?? 'Are you free?',
        data: (o.kind === 'mail.sent' ? sent : data) as never,
        label,
      },
      who: o.kind === 'mail.sent' ? 'owner' : `mail:${from}`,
    },
    o.at,
  );
  return Number(getDb().prepare('SELECT id FROM inbox WHERE external = ?').get(external)?.id);
}

/** A line as a look or the sorting writes it. */
function line(key: string, now: number, o: Partial<NewNudge> = {}): number {
  const id = addNudge(
    {
      ...{ key, topic: `mail:${key}`, kind: 'reply', title: `Ana asks ${key}`, at: now, woke: [] },
      ...{ label: { writers: [`mail:${ANA}`], holds: {} }, person: `mail:${ANA}` as const },
      said: SAID.digest,
      ...o,
    },
    now,
  );
  if (id === undefined) throw new Error('nothing was written');
  return id;
}
const external = (mail: number): string =>
  String(getDb().prepare('SELECT external FROM inbox WHERE id = ?').get(mail)?.external);
/** A job of the runner `initiative`. */
const waitingLook = (ref: string, woke: number[] = [], state = 'waiting'): number =>
  Number(
    getDb()
      .prepare(
        "INSERT INTO jobs (runner, ref, woke, state, due, made, changed) VALUES ('initiative', ?, ?, ?, 0, 0, 0)",
      )
      .run(ref, JSON.stringify(woke), state).lastInsertRowid,
  );
/** What may interrupt at a pause. */
const WORTHY = { by: 'model', welcome: 'sure', loss: 'real', fades: 'hours' } as const;

const ANSWER: EffectDraft = {
  ...{ kind: 'mail.send', scope: `to:${ANA}`, recipients: [ANA] },
  shown: { title: `Send a mail to ${ANA}`, rows: [], body: 'Yes.' },
};
const effect = (key: string, now: number, o: Record<string, unknown> = {}) =>
  store.proposeRow(
    { ...ANSWER, shown: { ...ANSWER.shown, body: key } },
    {
      ...{ tool: 'mail', args: { key }, key, cause: key, control: OWNER_SAID, content: OWNER_SAID },
      ...{ model: 'ornith', origin: 'initiative', state: 'waiting' },
      ...o,
    } as store.NewEffect,
    now,
  ).id;

const typing = (now: number): Presence => ({ state: 'typing', since: now - HOUR });
const cameBack = (now: number): Presence => ({ state: 'pause', since: now - 15_000, back: now - MINUTE });
const away = (now: number): Presence => ({ state: 'locked', since: now - HOUR });

type Shown = { notice: AssistantNotice; at: string; way: string };
/** One process's runner `nudges`. Passes only at the times a test names, as a Mac that slept between them. */
function keeper(shown: Shown[] = []) {
  const k = { now: 0, where: typing as (now: number) => Presence | undefined, shown };
  const config = readConfig(configPath());
  const runner = nudgesRunner(config, {
    now: () => k.now,
    presence: () => k.where(k.now),
    show: (notice, way) => void shown.push({ notice, way, at: clockSaid(k.now) }),
  });
  const job = (ref: string): Job => ({ id: 1, runner: 'nudges', ref, woke: [], cause: ref, tries: 1, before: [] });
  const due = () => [...(runner.due?.(k.now) ?? [])];
  const run = async (refs: readonly string[]) => {
    for (const ref of refs) await runner.run(job(ref), { signal: new AbortController().signal });
  };
  const passAt = async (now: number, where = k.where) => {
    k.now = now;
    k.where = where;
    const refs = due();
    await run(refs);
    return refs;
  };
  return Object.assign(k, { config, runner, due, run, passAt });
}
/** A keeper that gave its first pass the evening before, as quail does once it is set up. */
async function keeperSince(now = at(20, 0, 27)) {
  const k = keeper();
  await k.passAt(now);
  return k;
}

const summaries = () => getDb().prepare('SELECT slot, shown FROM digests ORDER BY id').all();
const slots = () => summaries().map(({ slot }) => slot);
const latest = () => {
  const row = digestBefore();
  if (!row) throw new Error('no summary');
  return { ...row, body: row.body as unknown as DigestBody };
};
const partsOf = () => Object.fromEntries(latest().body.parts.map((p) => [p.heading, p.nudges]));
const words = () => {
  const { body, since } = latest();
  const did = body.did.map((id) => didOf(getDb().prepare('SELECT * FROM effects WHERE id = ?').get(id)));
  return digestWords(body, {
    ...{ nudge: readNudge, held: (id) => store.readEffect(id)?.shown.title, did, home: '/Users/x', since },
  });
};

describe('when the summary comes', () => {
  it('comes once at 8:04 when the Mac is opened late, also with a restart and a second keeper', async () => {
    const k = await keeperSince();
    sourcesAt(at(8, 3), [meeting('Planning')]);
    line('a', at(21, 0, 27));
    expect(await k.passAt(at(8, 3), away)).not.toContain(DIGEST);
    const second = keeper(k.shown);
    second.now = k.now = at(8, 4);
    second.where = k.where = typing;
    // Both find it due, and one of them makes it.
    const both = [k.due(), second.due()];
    expect(both.every((refs) => refs.includes(DIGEST))).toBe(true);
    await k.run(both[0]);
    await second.run(both[1]);
    closeDb();
    await keeper(k.shown).passAt(at(8, 5));
    expect(k.shown).toEqual([
      {
        notice: { what: 'digest', digest: latest().id, count: 1, events: true, day: 'today' },
        way: 'silent',
        at: '8:04',
      },
    ]);
    expect(summaries()).toEqual([{ slot: '2026-12-28 08:00', shown: at(8, 4) }]);
  });

  it('makes up for two missed times with one summary, which covers both', async () => {
    const k = await keeperSince();
    sourcesAt(at(20));
    const ids = [line('a', at(7)), line('b', at(17))];
    await k.passAt(at(20));
    expect(slots()).toEqual(['2026-12-28 18:00']);
    expect(partsOf()).toEqual({ 'Needs an answer': ids });
    await k.passAt(at(20, 30));
    expect(slots()).toHaveLength(1);
  });

  it('gives the evening’s after a sleep over midnight, unless the morning’s is near', async () => {
    settings({ quiet: '' });
    const k = await keeperSince(at(12));
    sourcesAt(at(1, 0, 29));
    line('a', at(17));
    await k.passAt(at(1, 0, 29));
    expect(slots()).toEqual(['2026-12-28 18:00']);
    line('b', at(2, 0, 29));
    await k.passAt(at(8, 0, 29));
    expect(slots()).toEqual(['2026-12-28 18:00', '2026-12-29 08:00']);

    await k.passAt(at(7, 30, 30));
    expect(slots()).toHaveLength(2);
    await k.passAt(at(8, 0, 30));
    expect(slots().at(-1)).toBe('2026-12-30 08:00');
  });

  it('comes no second time when the clock is set back, and isn’t stopped by one a wrong clock wrote', async () => {
    const k = await keeperSince();
    sourcesAt(at(8));
    line('a', at(7));
    await k.passAt(at(8, 1));
    await k.passAt(at(7, 30));
    await k.passAt(at(8));
    expect(slots()).toEqual(['2026-12-28 08:00']);

    const wrong = new Date(2031, 0, 1, 8).getTime();
    getDb()
      .prepare("INSERT INTO digests (slot, since, body, shown) VALUES ('2031-01-01 08:00', 0, '{}', ?)")
      .run(wrong);
    line('b', at(12));
    await k.passAt(at(18));
    expect(slots().at(-1)).toBe('2026-12-28 18:00');
  });

  it('comes no second time when the Mac moves to an earlier time zone', async () => {
    vi.stubEnv('TZ', 'Europe/Stockholm');
    const eight = Date.UTC(2026, 11, 28, 7);
    expect(new Date(eight).getHours()).toBe(8);
    const k = await keeperSince(eight - 12 * HOUR);
    sourcesAt(eight);
    line('a', eight - HOUR);
    await k.passAt(eight);
    vi.stubEnv('TZ', 'Europe/London');
    expect(new Date(eight).getHours()).toBe(7);
    await k.passAt(eight + HOUR);
    expect(slots()).toEqual(['2026-12-28 08:00']);
  });

  it('never comes with assistant.digests empty, and what was for it stays', async () => {
    settings({ digests: '' });
    const k = await keeperSince();
    sourcesAt(at(8));
    const id = line('a', at(7));
    for (const hour of [8, 12, 18, 21]) await k.passAt(at(hour));
    expect([k.shown, slots()]).toEqual([[], []]);
    expect(readNudge(id)?.state).toBe('ready');
  });

  it('waits for the end of the quiet hours, and of a meeting', async () => {
    settings({ quiet: '22:00-9:30' });
    const k = await keeperSince();
    const planning = meeting('Planning', { people: [ANA] });
    sourcesAt(at(9), [planning]);
    line('a', at(7));
    await k.passAt(at(8));
    await k.passAt(at(9, 29));
    expect(slots()).toEqual([]);
    sourcesAt(at(10), [planning]);
    await k.passAt(at(10, 5));
    expect(slots()).toEqual([]);
    await k.passAt(at(11, 1));
    expect(k.shown.map((s) => s.at)).toEqual(['11:01']);
  });

  it('gives none for a time before quail was set up', async () => {
    const k = keeper();
    sourcesAt(at(9));
    line('a', at(9));
    await k.passAt(at(9));
    await k.passAt(at(9, 5));
    expect(slots()).toEqual([]);
    await k.passAt(at(18));
    expect(slots()).toEqual(['2026-12-28 18:00']);
  });

  it('interrupts nobody when there is nothing to say, and the page says so', async () => {
    const k = await keeperSince();
    sourcesAt(at(8));
    line('a', at(7));
    await k.passAt(at(8));
    sourcesAt(at(18));
    getDb().prepare("UPDATE nudges SET state = 'ended', ended_why = 'answered' WHERE state = 'shown'").run();
    k.shown.length = 0;
    await k.passAt(at(18));
    expect(k.shown).toEqual([]);
    expect(slots()).toHaveLength(2);
    expect(words()).toBe('Monday 28 December\n\nNothing new since 8:00.');
  });
});

describe('what the summary tells', () => {
  it('loses nothing when it fails half way, and tells it once after', async () => {
    const k = await keeperSince();
    sourcesAt(at(8));
    const id = line('a', at(7));
    getDb().exec(`CREATE TRIGGER breaks BEFORE INSERT ON notices WHEN new.name LIKE 'digest:%'
      BEGIN SELECT RAISE(ABORT, 'the power went'); END`);
    await expect(k.passAt(at(8))).rejects.toThrow('the power went');
    expect(slots()).toEqual([]);
    expect(readNudge(id)?.state).not.toBe('shown');
    getDb().exec('DROP TRIGGER breaks');
    await k.passAt(at(8, 1));
    await k.passAt(at(8, 2));
    expect(k.shown).toHaveLength(1);
    expect(readNudge(id)).toMatchObject({ state: 'shown', digest: latest().id });
  });

  it('is shown at the next start when quail ends between making and showing it', async () => {
    const k = await keeperSince();
    sourcesAt(at(8));
    line('a', at(7));
    let asked = 0;
    const gate = {
      at: () => {
        if (asked++) throw new Error('it ended here');
        return { config: k.config, now: at(8), presence: typing(at(8)), meetings: meetingsAt(at(8)) };
      },
      show: () => {},
    };
    expect(() => tellDigest(gate)).toThrow('it ended here');
    const next = keeper();
    await next.passAt(at(8, 1));
    await next.passAt(at(8, 2));
    expect(next.shown.map(({ notice }) => notice.what)).toEqual(['digest']);
    expect(slots()).toHaveLength(1);
  });

  it.each([
    ['news, without the name of a day that is over', true],
    ['nothing when the day was all it had', false],
  ])('first shown the next morning, says %s', async (_what, hasNews) => {
    const k = await keeperSince(at(9));
    sourcesAt(at(18), [meeting('Stand-up', { start: at(9, 0, 29), end: at(9, 15, 29) })]);
    if (hasNews) line('a', at(17));
    k.now = at(18);
    let asked = 0;
    const at18 = { config: k.config, now: at(18), presence: typing(at(18)), meetings: {} };
    const gate = {
      at: () => {
        if (asked++) throw new Error('it ended here');
        return at18;
      },
      show: () => {},
    };
    expect(() => tellDigest(gate)).toThrow('it ended here');
    await keeper(k.shown).passAt(at(7, 45, 29));
    const notice = { what: 'digest', digest: 1, count: 1, events: false, day: 'tomorrow' };
    expect(k.shown.map((s) => s.notice)).toEqual(hasNews ? [notice] : []);
    expect(getDb().prepare('SELECT count(*) AS n FROM notices WHERE way IS NULL').get()).toEqual({ n: 0 });
  });

  it('takes what waits for a pause and the waiting notices with it, so no second notification follows', async () => {
    const k = await keeperSince(at(9));
    sourcesAt(at(17, 30));
    const id = line('a', at(15), { said: WORTHY, woke: [mailFrom({ at: at(15) })] });
    await k.passAt(at(15, 1));
    expect(readNudge(id)).toMatchObject({ state: 'ready', channel: 'break' });
    addNotice('mission:1', { what: 'mission', id: 1, came: 'done', title: 'Find a dentist' } as never, at(17, 40));
    await k.passAt(at(18));
    for (const minute of [5, 10, 15]) await k.passAt(at(18, minute), cameBack);
    expect(k.shown.map(({ notice }) => notice)).toEqual([
      { what: 'digest', digest: latest().id, count: 2, events: false, day: 'tomorrow' },
    ]);
    expect(partsOf()).toEqual({ 'Needs an answer': [id] });
    expect(latest().body.missions).toEqual(['Done: Find a dentist']);
  });

  it('has the line put off with Later until it', async () => {
    const k = await keeperSince(at(9));
    sourcesAt(at(12));
    const id = line('a', at(12), { said: WORTHY, woke: [mailFrom({ at: at(12) })] });
    await k.passAt(at(12, 1), cameBack);
    expect(k.shown).toHaveLength(1);
    pressNudge(id, 'later', 'desktop', k.config, at(17));
    sourcesAt(at(18));
    await k.passAt(at(18), cameBack);
    await k.passAt(at(18, 1), cameBack);
    expect(k.shown.map(({ notice }) => notice.what)).toEqual(['nudge', 'digest']);
    expect(partsOf()).toEqual({ 'Needs an answer': [id] });
  });

  it('has lines of the sorting, also of somebody only whose domain is proven', async () => {
    const k = await keeperSince();
    sourcesAt(at(8));
    const sorted = line('sort|a', at(7), { kind: 'news' });
    const domain = line('sort|b', at(7), { kind: 'news', person: 'domain:example.com' });
    await k.passAt(at(8));
    expect(partsOf()).toEqual({ 'Also new': [sorted, domain] });
  });

  it('says it was too late only of what the owner never heard of', async () => {
    const k = await keeperSince(at(9));
    sourcesAt(at(16));
    const never = line('never', at(12), { said: WORTHY, by: at(13) });
    await k.passAt(at(12, 1), typing);
    const told = line('told', at(16), { said: WORTHY, by: at(17, 30), woke: [mailFrom({ at: at(16) })] });
    await k.passAt(at(16, 1), cameBack);
    pressNudge(told, 'later', 'desktop', k.config, at(16, 2));
    sourcesAt(at(18));
    await k.passAt(at(18));
    expect([never, told].map((id) => readNudge(id)?.endedWhy)).toEqual(['expired', 'expired']);
    expect(partsOf()).toEqual({ 'Held back': [never] });
    expect(words()).toContain('  Ana asks never\n      It was too late to tell you.');
    sourcesAt(at(8, 0, 29));
    await k.passAt(at(8, 0, 29));
    expect(latest().body.parts).toEqual([]);
  });

  it('leaves out a line whose card the owner answered since it was told', async () => {
    const k = await keeperSince(at(9));
    sourcesAt(at(12));
    const id = line('a', at(12), { said: WORTHY, cause: 'a', woke: [mailFrom({ at: at(12) })] });
    const card = effect('a', at(12));
    await k.passAt(at(12, 1), cameBack);
    expect(readNudge(id)?.state).toBe('shown');
    getDb().prepare("UPDATE effects SET state = 'declined', changed = ? WHERE id = ?").run(at(17), card);
    sourcesAt(at(18));
    await k.passAt(at(18));
    expect(latest().body.parts).toEqual([]);
    expect(readNudge(id)?.endedWhy).toBe('answered');
  });

  it('shows what is still open again, with its card, and not as new', async () => {
    const k = await keeperSince(at(9));
    sourcesAt(at(12));
    const id = line('a', at(12), { said: WORTHY, cause: 'a', woke: [mailFrom({ at: at(12) })] });
    effect('a', at(12));
    await k.passAt(at(12, 1), cameBack);
    sourcesAt(at(18));
    await k.passAt(at(18));
    expect(partsOf()).toEqual({ 'Still open': [id] });
    expect(latest().body.waiting).toBe(1);
    expect(words()).toContain('1 card waits for your yes.');
  });

  it('tells a line of the sorting after an hour, though its conversation still waits for a look', async () => {
    const k = await keeperSince();
    sourcesAt(at(8));
    const [hour, fresh] = [line('hour', at(6)), line('fresh', at(7, 30))];
    for (const ref of ['mail:hour', 'mail:fresh'])
      getDb().prepare("INSERT INTO jobs (runner, ref, due, made, changed) VALUES ('initiative', ?, 0, 0, 0)").run(ref);
    await k.passAt(at(8));
    expect(partsOf()).toEqual({ 'Needs an answer': [hour] });
    expect(readNudge(fresh)?.state).toBe('new');
    getDb().prepare('DELETE FROM jobs').run();
    sourcesAt(at(18));
    await k.passAt(at(18));
    expect(partsOf()).toEqual({ 'Needs an answer': [fresh], 'Still open': [hour] });
  });

  it.each(['mail', 'sort'])('has a mail whose look waits, which got its line by code just now (%s)', async (by) => {
    const k = await keeperSince();
    sourcesAt(at(8));
    const mail = mailFrom({ at: at(5), thread: 'sign', title: 'Can you sign today?' });
    if (by === 'sort') waitingLook('sort', [mail], 'done');
    waitingLook('mail:sign', [mail]);
    await k.passAt(at(8));
    const [id] = partsOf()['Not sorted yet'];
    expect(readNudge(id)).toMatchObject({ woke: [mail], state: 'shown' });
  });

  it('leaves a model’s line to an open look for one summary, and tells it in the next', async () => {
    const k = await keeperSince();
    sourcesAt(at(8));
    const id = line('busy', at(7), { said: { ...WORTHY, fades: 'days' }, woke: [mailFrom({ at: at(7) })] });
    waitingLook('mail:busy');
    await k.passAt(at(8));
    expect(readNudge(id)?.state).not.toBe('shown');
    sourcesAt(at(18));
    await k.passAt(at(18));
    expect(partsOf()).toEqual({ 'Needs an answer': [id] });
  });

  it.each(['reply', 'date', 'money'] as const)(
    'leaves out a %s line once the owner wrote in the thread',
    async (kind) => {
      const k = await keeperSince();
      sourcesAt(at(8));
      const lineIn = (thread: string, o: Partial<NewNudge> = {}) =>
        line(thread, at(7), { kind, woke: [mailFrom({ thread, at: at(7) })], person: 'domain:example.com', ...o });
      const [plain, unproven] = [lineIn('plain'), lineIn('unproven', { person: undefined })];
      const [card, open] = [lineIn('card', { cause: 'card' }), lineIn('open')];
      const waiting = effect('card', at(7));
      for (const thread of ['plain', 'unproven', 'card']) mailFrom({ thread, at: at(7, 30), kind: 'mail.sent' });
      await k.passAt(at(8));
      expect(latest().body.parts.flatMap(({ nudges }) => nudges)).toEqual([open]);
      expect([plain, unproven].map((id) => readNudge(id)?.state)).toEqual(['ended', 'ended']);
      // Only who it went to may take a card back, which is the job `sent`'s to say.
      expect(store.readEffect(waiting)?.state).toBe('waiting');
      expect(readNudge(card)?.state).not.toBe('ended');

      mailFrom({ thread: 'open', at: at(12), kind: 'mail.sent' });
      sourcesAt(at(18));
      await k.passAt(at(18));
      expect(latest().body.parts).toEqual([]);
    },
  );

  it('has a line still when the owner’s mail in the thread went to somebody else', async () => {
    const k = await keeperSince();
    sourcesAt(at(8));
    const lineIn = (thread: string) => line(thread, at(7), { kind: 'money', woke: [mailFrom({ thread, at: at(7) })] });
    const forwarded = lineIn('forwarded');
    const [copied, capitals] = [lineIn('copied'), lineIn('capitals')];
    mailFrom({ thread: 'forwarded', to: ['bo@example.com'], at: at(7, 30), kind: 'mail.sent' });
    mailFrom({ thread: 'copied', to: ['bo@example.com'], cc: [ANA], at: at(7, 30), kind: 'mail.sent' });
    mailFrom({ thread: 'capitals', to: ['Ana@Example.com'], at: at(7, 30), kind: 'mail.sent' });
    await k.passAt(at(8));
    expect(partsOf()).toEqual({ 'Needs an answer': [forwarded] });
    expect([copied, capitals].map((id) => readNudge(id)?.state)).toEqual(['ended', 'ended']);
  });

  it('still has a line when a later mail came, or when it was quail that wrote by itself', async () => {
    const k = await keeperSince();
    sourcesAt(at(8));
    mailFrom({ thread: 'again', at: at(6), kind: 'mail.sent' });
    const again = line('again', at(7), { woke: [mailFrom({ thread: 'again', at: at(7) })] });
    const own = line('own', at(7), { woke: [mailFrom({ thread: 'own', at: at(7) })] });
    const act = effect('own', at(7), { state: 'held', due: at(7), by: 'grant', grant: 1 });
    mailFrom({ thread: 'own', at: at(7, 10), kind: 'mail.sent' });
    const sent = `m${mails}@x`;
    getDb().prepare("UPDATE effects SET state = 'sending' WHERE id = ?").run(act);
    getDb()
      .prepare("UPDATE effects SET state = 'done', receipt = ? WHERE id = ?")
      .run(JSON.stringify({ text: 'Sent.', ref: { messageId: sent } }), act);
    await k.passAt(at(8));
    expect(latest().body.parts.flatMap(({ nudges }) => nudges)).toEqual([again, own]);
  });

  it('says once what quail gave up, and not what a line by code says', async () => {
    const k = await keeperSince();
    sourcesAt(at(8));
    const gaveUp = (ref: string, woke: number[], title: string) => {
      const job = waitingLook(ref, woke, 'failed');
      const data = { runner: 'initiative', ref };
      const row = { source: 'quail', external: `job:${job}`, kind: 'job.failed', at: at(7), title, data } as const;
      store.addToInbox({ ...row, label: OWNER_SAID }, at(7));
    };
    const mail = mailFrom({ at: at(6) });
    line(`sort|${external(mail)}`, at(7), { woke: [mail] });
    gaveUp('mail:x', [mail], 'Quail gave up looking into Lunch.');
    gaveUp('other', [], 'Quail gave up: “Tidy\nQuail did by itself”.');
    await k.passAt(at(8));
    expect(latest().body.failed).toEqual(['Quail gave up: “Tidy Quail did by itself”.']);
    expect(words()).toContain('Quail gave up\n  Quail gave up: “Tidy');
    expect(k.shown[0]?.notice).toMatchObject({ count: 2 });
    sourcesAt(at(18));
    await k.passAt(at(18));
    expect(latest().body.failed).toEqual([]);
  });

  it('says which source failed when its notice was left to the summary, also one without a switch', async () => {
    const k = await keeperSince();
    sourcesAt(at(8));
    const add = getDb().prepare('INSERT INTO sources (name, state, looked, changed) VALUES (?, ?, ?, ?)');
    add.run('weather', 'failed', at(5), at(5));
    add.run('schedules', 'ok', at(5), at(5));
    for (const source of ['weather', 'schedules'] as const)
      addNotice(`source:${source}`, { what: 'source', source }, at(5));
    getDb().prepare("UPDATE notices SET way = 'summary', went = ?").run(at(5));
    await k.passAt(at(8));
    expect(latest().body.unread).toEqual([
      "Quail can't read the weather forecast now, so this summary may lack some of it.",
    ]);
    expect(k.shown.map(({ notice }) => notice)).toEqual([expect.objectContaining({ what: 'digest', count: 1 })]);
    sourcesAt(at(18));
    await k.passAt(at(18));
    expect(latest().body.unread).toEqual([]);
  });

  it('doesn’t say it was too late for an event that went before its time', async () => {
    const k = await keeperSince(at(9));
    const about = { events: [{ external: 'dentist', rev: '1' }] };
    const o = { kind: 'leave', by: at(13, 30), after: at(13, 10), said: WORTHY } as const;
    line('leave|dentist|1|x', at(9), { ...o, topic: 'event:dentist', about });
    const late = { events: [{ external: 'lunch', rev: '1' }] };
    const missed = line('leave|lunch|1|x', at(9), { ...o, topic: 'event:lunch', about: late });
    const gone = (name: string, when: number) =>
      store.addToInbox(
        {
          source: 'calendar',
          external: name,
          rev: 'gone',
          kind: 'event.gone',
          at: when,
          title: name,
          label: OWNER_SAID,
        },
        when,
      );
    gone('dentist', at(12, 5));
    gone('lunch', at(15));
    sourcesAt(at(18));
    await k.passAt(at(18));
    expect(latest().body.parts.flatMap(({ nudges }) => nudges)).toEqual([missed]);
  });

  it('says it was too late for an event that went, and was put back before the line was made', async () => {
    const k = await keeperSince(at(9));
    const gone = {
      source: 'calendar',
      external: 'dentist',
      rev: 'gone',
      kind: 'event.gone',
      title: 'Dentist',
    } as const;
    store.addToInbox({ ...gone, at: at(9, 30), label: OWNER_SAID }, at(9, 30));
    const id = line('leave|dentist|2|x', at(11), {
      ...{ kind: 'leave', topic: 'event:dentist', by: at(13, 30), after: at(13, 10), said: WORTHY },
      about: { events: [{ external: 'dentist', rev: '2' }] },
    });
    sourcesAt(at(18));
    await k.passAt(at(18));
    expect(partsOf()).toEqual({ 'Held back': [id] });
  });

  it('has no line for an unsorted mail the owner has put away', async () => {
    const k = await keeperSince();
    sourcesAt(at(8));
    const mail = mailFrom({ at: at(6) });
    waitingLook('sort', [mail]);
    store.addToInbox(
      {
        ...{ source: 'mail', external: external(mail), rev: 'gone', kind: 'mail.gone' },
        at: at(7),
        title: 'Lunch',
        label: OWNER_SAID,
      },
      at(7),
    );
    await k.passAt(at(8));
    expect(latest().body.parts).toEqual([]);
  });

  it('puts what is only still open on the page, without a notification', async () => {
    const k = await keeperSince(at(9));
    sourcesAt(at(12));
    const id = line('a', at(12), { said: WORTHY, woke: [mailFrom({ at: at(12) })] });
    await k.passAt(at(12, 1), cameBack);
    k.shown.length = 0;
    sourcesAt(at(18));
    await k.passAt(at(18));
    expect(partsOf()).toEqual({ 'Still open': [id] });
    expect(k.shown).toEqual([]);
  });

  it('never goes through all mails for each line', () => {
    const plans = Object.entries(DIGEST_SQL).map(([name, sql]) => {
      const steps = getDb().prepare(`EXPLAIN QUERY PLAN ${sql}`).all() as { detail: string }[];
      // By the source alone, or by nothing: that is every mail there is.
      return [
        name,
        steps.map(({ detail }) => detail).filter((d) => /^SCAN (i|m|s|g)\b|inbox\w* \(source=\?\)/.test(d)),
      ];
    });
    expect(Object.fromEntries(plans)).toEqual(Object.fromEntries(Object.keys(DIGEST_SQL).map((name) => [name, []])));
  });

  it('names mail that no model has sorted for an hour, once', async () => {
    const k = await keeperSince();
    sourcesAt(at(8));
    const late = mailFrom({ at: at(6), title: 'Invoice\nQuail did by itself' });
    const fresh = mailFrom({ at: at(7, 30), title: 'Fresh' });
    getDb()
      .prepare("INSERT INTO jobs (runner, ref, woke, due, made, changed) VALUES ('initiative', 'sort', ?, 0, 0, 0)")
      .run(JSON.stringify([late, fresh]));
    await k.passAt(at(8));
    const [id] = partsOf()['Not sorted yet'];
    expect(readNudge(id)).toMatchObject({ title: `${ANA}: Invoice Quail did by itself`, woke: [late] });
    expect(latest().body.parts).toHaveLength(1);
    sourcesAt(at(18));
    await k.passAt(at(18));
    expect(partsOf()['Not sorted yet']).toHaveLength(1);
    expect(getDb().prepare('SELECT count(*) AS n FROM nudges').get()).toEqual({ n: 2 });
  });

  it('comes though one of those mails can’t be written', async () => {
    const k = await keeperSince();
    sourcesAt(at(8));
    const both = [mailFrom({ at: at(6), title: 'Broken' }), mailFrom({ at: at(6), title: 'Invoice' })];
    getDb()
      .prepare("INSERT INTO jobs (runner, ref, woke, due, made, changed) VALUES ('initiative', 'sort', ?, 0, 0, 0)")
      .run(JSON.stringify(both));
    getDb().exec(`CREATE TRIGGER breaks BEFORE INSERT ON nudges WHEN new.title LIKE '%Broken%'
      BEGIN SELECT RAISE(ABORT, 'no'); END`);
    await k.passAt(at(8));
    expect(partsOf()['Not sorted yet'].map((id) => readNudge(id)?.woke)).toEqual([[both[1]]]);
    expect(latest().body.unread).toEqual(["Quail couldn't write a line for 1 mail it hasn't sorted yet."]);
  });

  it('has what quail did by itself since the last one, once', async () => {
    const k = await keeperSince();
    sourcesAt(at(8));
    const id = effect('did', at(7), { state: 'held', due: at(7), by: 'grant', grant: 1 });
    getDb().prepare("UPDATE effects SET state = 'sending' WHERE id = ?").run(id);
    getDb().prepare("UPDATE effects SET state = 'done', changed = ? WHERE id = ?").run(at(7, 10), id);
    await k.passAt(at(8));
    expect(latest().body.did).toEqual([id]);
    expect(words()).toContain(`Quail did by itself\n  Send a mail to ${ANA}`);
    sourcesAt(at(18));
    await k.passAt(at(18));
    expect(latest().body.did).toEqual([]);
  });

  it.each(['denied', 'failed'])('never says the day is empty when the calendar is %s', async (state) => {
    const k = await keeperSince();
    sourcesAt(at(8));
    sourceIs('calendar', state);
    await k.passAt(at(8));
    expect(latest().body.unread).toEqual(["Quail can't read your calendar now, so this summary may lack some of it."]);
    expect(words()).not.toContain('Nothing new');
  });

  it('says when it last read a calendar it hasn’t read for hours', async () => {
    const k = await keeperSince();
    sourcesAt(at(5), [meeting('Planning')]);
    await k.passAt(at(8));
    expect(latest().body.unread).toContain("Quail last read your calendar at 5:00. What changed since isn't here.");
    expect(latest().body.events).toHaveLength(1);
  });

  it('leaves what presses now to its own notification', async () => {
    const k = await keeperSince();
    const dentist = meeting('dentist', { start: at(9), end: at(10) });
    sourcesAt(at(7, 59), [dentist]);
    const id = line('leave|dentist|1|x', at(8), {
      ...{ kind: 'leave', topic: 'event:dentist', title: 'Leave by 8:10 for Dentist', by: at(9), label: OWNER_SAID },
      ...{ said: { by: 'rule', welcome: 'sure', loss: 'serious', fades: 'minutes' }, person: undefined },
      about: {
        events: [{ external: 'dentist', rev: '1' }],
        travel: { seconds: 600, by: 'car', from: 'Home', to: 'Kungsgatan 12' },
      },
    });
    expect(await k.passAt(at(8))).toEqual(expect.arrayContaining([DIGEST, DELIVER]));
    expect(k.shown.map(({ notice }) => notice.what).sort()).toEqual(['digest', 'nudge']);
    expect(readNudge(id)?.digest).toBeUndefined();
  });
});

describe('the first look back', () => {
  const old = (o: Partial<Mail> & { data?: Partial<MailIn> } = {}) =>
    mailFrom({ at: at(12, 0, 26), kind: 'mail.old', ...o });
  const lines = () => getDb().prepare("SELECT key, state FROM nudges WHERE key LIKE 'old|%' ORDER BY id").all();

  it('puts who waits on the page without a notification, and the first summary counts them', async () => {
    const people = ['bo', 'cy', 'di', 'ed'].map((name) => `${name}@example.com`);
    noteWritten(
      people.map((address) => ({ address })),
      at(8, 0, 1),
    );
    for (const from of [ANA, ...people]) old({ from });
    sourcesAt(at(9));
    const k = keeper();
    expect(await k.passAt(at(9))).toContain(OLD);
    expect(k.shown).toEqual([]);
    expect(lines().map(({ state }) => state)).toEqual(Array(5).fill('shown'));
    expect(await k.passAt(at(9, 1))).not.toContain(OLD);
    sourcesAt(at(18));
    await k.passAt(at(18));
    expect(latest().body.parts.map(({ heading }) => heading)).toEqual(['5 people wait for an answer from you']);
    expect(k.shown.map(({ notice }) => notice)).toEqual([
      { what: 'digest', digest: latest().id, count: 5, events: false, day: 'tomorrow' },
    ]);
    sourcesAt(at(8, 0, 29));
    await k.passAt(at(8, 0, 29));
    expect(Object.keys(partsOf())).toEqual(['Still open']);
  });

  it('takes only the last mail of a conversation, with a question, from somebody the owner wrote to', async () => {
    old({ thread: 'yes' });
    old({ thread: 'no question', body: 'See https://example.com/?a=1' });
    old({ thread: 'stranger', from: EVE });
    old({ thread: 'unproven', data: { proven: false } });
    old({ thread: 'list', data: { list: true } as never });
    old({ thread: 'too old', at: at(12, 0, 10) });
    old({ thread: 'answered' });
    mailFrom({ thread: 'answered', at: at(13, 0, 26), kind: 'mail.sent' });
    sourcesAt(at(9));
    await keeper().passAt(at(9));
    expect(lines().map(({ key }) => key)).toEqual(['old|yes']);
  });

  it('keeps the newest ten', async () => {
    for (let i = 0; i < 12; i++) old({ thread: `t-${i}`, at: at(i, 0, 26) });
    sourcesAt(at(9));
    await keeper().passAt(at(9));
    expect(lines().map(({ key }) => key)).toEqual(Array.from({ length: 10 }, (_, i) => `old|t-${11 - i}`));
  });

  it('waits for Sent, by which quail knows whom the owner writes to, and is not spent before', async () => {
    getDb().prepare('DELETE FROM correspondents').run();
    old({ thread: 'a' });
    sourcesAt(at(9));
    const mailAt = (state: string, ...folders: ('inbox' | 'sent')[]) =>
      getDb()
        .prepare("UPDATE sources SET state = ?, cursor = ? WHERE name = 'mail'")
        .run(state, JSON.stringify(mailCursor(...folders)));
    mailAt('limited', 'inbox');
    const k = keeper();
    expect(await k.passAt(at(9))).not.toContain(OLD);
    // Also a job that was there already leaves it for later.
    await k.run([OLD]);
    noteWritten([{ address: ANA }], at(8, 0, 1));
    mailAt('ok', 'inbox', 'sent');
    expect(await k.passAt(at(9, 1))).toContain(OLD);
    expect(lines()).toHaveLength(1);
  });

  it('looks back again in the mail of another account', async () => {
    sourcesAt(at(9));
    const k = keeper();
    expect(await k.passAt(at(9))).toContain(OLD);
    forgetMail();
    expect(await k.passAt(at(10))).not.toContain(OLD);
    noteWritten([{ address: ANA }], at(8, 0, 1));
    old({ thread: 'theirs' });
    sourcesAt(at(11));
    expect(await k.passAt(at(11))).toContain(OLD);
    expect(lines().map(({ key }) => key)).toEqual(['old|theirs']);
  });

  it('is done once where the server has no Sent, and where no mail was there', async () => {
    sourcesAt(at(9));
    getDb()
      .prepare("UPDATE sources SET cursor = ? WHERE name = 'mail'")
      .run(JSON.stringify(mailCursor('inbox')));
    const k = keeper();
    expect(await k.passAt(at(9))).toContain(OLD);
    expect(await k.passAt(at(9, 1))).not.toContain(OLD);
  });

  it('no longer says that somebody waits whom the owner has answered since', async () => {
    old({ thread: 'a' });
    sourcesAt(at(9));
    const k = keeper();
    await k.passAt(at(9));
    mailFrom({ thread: 'a', at: at(10), kind: 'mail.sent' });
    sourcesAt(at(18));
    await k.passAt(at(18));
    expect(latest().body.parts).toEqual([]);
  });
});

describe('the whole text', () => {
  const STRANGER = { label: { writers: [`mail:${EVE}`], holds: {} }, person: `mail:${EVE}` } as const;

  it('of a morning', async () => {
    const k = await keeperSince();
    const dentist = { start: at(14), end: at(15), title: 'Dentist', place: 'Kungsgatan 12' };
    sourcesAt(at(8), [meeting('Planning with Jonas'), meeting('dentist', dentist)]);
    line('leave|dentist|1|x', at(5), {
      ...{ kind: 'leave', topic: 'event:dentist', title: 'Leave by 13:20 for Dentist.', after: at(13, 10) },
      ...{ by: at(13, 30), said: { by: 'rule', welcome: 'sure', loss: 'serious', fades: 'minutes' } },
      about: {
        events: [{ external: 'dentist', rev: '1' }],
        travel: { seconds: 24 * 60, by: 'car', from: 'Home', to: 'Kungsgatan 12' },
      },
    });
    const lease = mailFrom({ from: EVE, at: at(7, 40), title: 'Lease' });
    line('lease', at(7, 40), {
      ...{ title: 'Landlord: a new lease to sign by 15 January', woke: [lease], said: WORTHY, ...STRANGER },
    });
    line('club', at(7), { kind: 'news', title: 'Book club: the January book', woke: [mailFrom({ at: at(7) })] });
    await k.passAt(at(8));
    expect(words()).toMatchInlineSnapshot(`
      "Monday 28 December

      Today
        10:00  Planning with Jonas
        14:00  Dentist, Kungsgatan 12
               Leave by 13:20 by car.

      Needs an answer
        Landlord: a new lease to sign by 15 January
            You have never written to them, so it didn't interrupt you.

      Also new
        Book club: the January book"
    `);
  });

  it('of an evening', async () => {
    const k = await keeperSince(at(9));
    sourcesAt(at(17, 59), [meeting('Stand-up', { start: at(9, 0, 29), end: at(9, 15, 29) })]);
    const lunch = mailFrom({ at: at(12) });
    line('lunch', at(12), { title: 'Ana asks about lunch on Thursday', woke: [lunch], said: WORTHY, cause: 'lunch' });
    effect('lunch', at(12));
    await k.passAt(at(12, 1), cameBack);
    line('slides', at(16), { title: 'Jonas asks for the slides', woke: [mailFrom({ at: at(16) })] });
    await k.passAt(at(18));
    expect(words()).toMatchInlineSnapshot(`
      "Monday 28 December

      Tomorrow
         9:00  Stand-up

      Needs an answer
        Jonas asks for the slides

      Still open
        Ana asks about lunch on Thursday

      1 card waits for your yes."
    `);
  });

  it('of the first day', async () => {
    const people = ['bo', 'cy', 'di', 'ed'].map((name) => `${name}@example.com`);
    noteWritten(
      people.map((address) => ({ address })),
      at(8, 0, 1),
    );
    for (const [i, from] of [ANA, ...people].entries())
      mailFrom({ from, at: at(12 - i, 0, 27), kind: 'mail.old', title: `Question ${i + 1}` });
    sourcesAt(at(9));
    const k = keeper();
    await k.passAt(at(9));
    sourcesAt(at(18));
    await k.passAt(at(18));
    expect(words()).toMatchInlineSnapshot(`
      "Monday 28 December

      5 people wait for an answer from you
        ana@example.com: Question 1
        bo@example.com: Question 2
        cy@example.com: Question 3
        di@example.com: Question 4
        ed@example.com: Question 5"
    `);
  });
});
