import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FROM_THE_APPS } from '../src/apple';
import type { EffectDraft } from '../src/autonomy/effect';
import { type Label, OWNER_SAID } from '../src/autonomy/label';
import { stampOf } from '../src/calendar';
import { readConfig } from '../src/config';
import { AGENDA, nudgesRunner } from '../src/initiative/nudges';
import {
  agendaRules,
  bounceRule,
  type EventChange,
  followRule,
  isOwnersChange,
  leaveKey,
  leaveRule,
  noWayRule,
  workingDaysAfter,
} from '../src/initiative/rules';
import { MAP_PACE, wayKey } from '../src/initiative/travel';
import type { CalendarSeen, Meeting } from '../src/keeper/agenda';
import type { AssistantNotice, InboxItem, Job, Presence } from '../src/keeper/types';
import type { MailIn, MailOut } from '../src/mail/data';
import { configPath } from '../src/paths';
import * as store from '../src/store/assistant';
import { closeDb, getDb } from '../src/store/db';
import { addNudge, nudgesAbout, readNudge, toldSince } from '../src/store/nudges';
import { realTempDir } from './helpers';

vi.mock('../src/store/assistant', async (real) => {
  const actual = await real<typeof store>();
  return { ...actual, ofLiveMission: vi.fn(actual.ofLiveMission) };
});

/**
 * What code says by itself (2.2 and 3.3 of docs/superpowers/specs/2026-12-27-assistant/spec-initiative.md): that a
 * meeting moved, that two overlap, when to leave, and the mail nobody answered or that came back. No model is asked
 * for any of it. The rules first, from rows made by hand; then the runner `nudges` that reads them from the inbox.
 */

/** A time of Monday 28 December 2026 on this Mac's clock, or of a day after it. */
const at = (hour: number, minute = 0, day = 28) => new Date(2026, 11, day, hour, minute).getTime();
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const NOW = at(9);

const meeting = (external: string, o: Partial<Meeting> = {}): Meeting => ({
  ...{ external, rev: '1', title: 'Dentist', place: 'Kungsgatan 12', start: at(14), end: at(15) },
  ...{ allDay: false, accepted: true, free: false },
  ...o,
});

let rows = 0;
/** A change as the calendar's row of the inbox says it. */
function change(
  kind: EventChange['kind'],
  was: Meeting | undefined,
  now: Meeting | undefined,
  own = false,
): EventChange {
  rows++;
  const m = (now ?? was) as Meeting;
  return {
    id: rows,
    at: NOW,
    kind,
    external: m.external,
    rev: now?.rev ?? '2',
    ...(now && { now }),
    ...(was && { was }),
    own,
  };
}

const DENTIST = meeting('D');
const LATER = meeting('D', { rev: '2', start: at(15), end: at(16) });

describe('moved', () => {
  it('says that an event within 24 hours moved, sure and real, of use until the earlier start', () => {
    const [made, ...more] = agendaRules([change('event.changed', DENTIST, LATER)], [LATER], NOW);
    expect(more).toEqual([]);
    expect(made).toMatchObject({
      ...{ key: 'moved|D|2', topic: 'event:D', kind: 'moved', title: 'Dentist is at 15:00 now.' },
      ...{ body: 'It was at 14:00.', about: { events: [{ external: 'D', rev: '2' }] }, woke: [rows] },
      ...{ said: { by: 'rule', welcome: 'sure', loss: 'real', fades: 'hours' }, at: NOW, by: at(14) },
    });
  });

  it('says one later than 24 hours as likely and small, of use until its start, and names its day', () => {
    const was = meeting('D', { start: at(14, 0, 30), end: at(15, 0, 30) });
    const now = { ...was, rev: '2', start: at(16, 0, 30), end: at(17, 0, 30) };
    const [made] = agendaRules([change('event.changed', was, now)], [now], NOW);
    expect(made).toMatchObject({
      ...{ key: 'moved|D|2', title: 'Dentist is at 16:00 now, on 30 December.', body: 'It was at 14:00.' },
      ...{ said: { by: 'rule', welcome: 'likely', loss: 'small', fades: 'days' }, by: at(16, 0, 30) },
    });
  });

  it('says that the place changed', () => {
    const now = { ...DENTIST, rev: '2', place: 'Kungsgatan 14' };
    const [made] = agendaRules([change('event.changed', DENTIST, now)], [now], NOW);
    expect(made).toMatchObject({ title: 'Dentist is at Kungsgatan 14 now.', body: 'It was at Kungsgatan 12.' });
  });

  it('says that one is gone without saying it was cancelled, unless a copy with its title and start is there', () => {
    const [made] = agendaRules([change('event.gone', DENTIST, undefined)], [], NOW);
    expect(made).toMatchObject({
      ...{ key: 'moved|D|2', title: 'Dentist is no longer in your calendar for 14:00.' },
      ...{ about: { events: [{ external: 'D', rev: null }] }, by: at(14) },
    });
    expect(JSON.stringify(made)).not.toMatch(/cancel/i);
    const copy = meeting('D#2', { rev: '1' });
    expect(agendaRules([change('event.gone', DENTIST, undefined)], [copy], NOW)).toEqual([]);
  });

  it('says a series that moves as a whole once', () => {
    const dates = [4, 7, 11, 14, 18, 21, 25, 28].map((day) => {
      const start = new Date(2027, 0, day, 14).getTime();
      return meeting(`S/2027-01-${String(day).padStart(2, '0')}`, { title: 'Therapy', start, end: start + HOUR });
    });
    const moved = dates.map((m) => ({ ...m, rev: '2', start: m.start + HOUR, end: m.end + HOUR }));
    const made = agendaRules(
      dates.map((was, i) => change('event.changed', was, moved[i])),
      moved,
      NOW,
    );
    expect(made).toHaveLength(1);
    expect(made[0]).toMatchObject({
      ...{ key: 'moved|S|2', topic: 'event:S', title: 'Therapy is at 15:00 now, on 4 January and 7 more days.' },
      ...{ body: 'It was at 14:00.' },
    });
    expect(made[0].about?.events).toHaveLength(8);
  });

  it('says nothing of a change the owner or quail made, a new event, a title alone, a day out, or a no', () => {
    const none = [
      change('event.changed', DENTIST, LATER, true),
      change('event.new', undefined, LATER),
      change('event.changed', DENTIST, { ...DENTIST, rev: '2', title: 'Dentist, bring the card' }),
      change('event.changed', { ...DENTIST, allDay: true }, { ...LATER, allDay: true }),
      change('event.changed', DENTIST, { ...LATER, accepted: false }),
      change('event.gone', { ...DENTIST, accepted: false }, undefined),
    ];
    for (const one of none) expect(agendaRules([one], [one.now ?? DENTIST], NOW), JSON.stringify(one)).toEqual([]);
  });

  it('says copies of one event in two calendars under one key and topic', () => {
    const copy = { ...LATER, external: 'D#2' };
    const [made] = agendaRules([change('event.changed', { ...DENTIST, external: 'D#2' }, copy)], [copy], NOW);
    expect(made).toMatchObject({ key: 'moved|D|2', topic: 'event:D' });
  });

  it('takes a change to an event nobody else is invited to, in a calendar the owner can change, for theirs', () => {
    const alone = { ...DENTIST, people: [] };
    expect(isOwnersChange(alone, { ...alone, start: at(15) })).toBe(true);
    expect(isOwnersChange(alone, undefined)).toBe(true);
    expect(isOwnersChange(undefined, alone)).toBe(true);
    // Somebody else is invited, before or after; who is couldn't be read; a calendar the owner only subscribes to.
    expect(isOwnersChange(alone, { ...alone, people: ['jonas@example.com'] })).toBe(false);
    expect(isOwnersChange({ ...alone, people: ['jonas@example.com'] }, alone)).toBe(false);
    expect(isOwnersChange(DENTIST, DENTIST)).toBe(false);
    expect(isOwnersChange(alone, { ...alone, guestsUnread: true })).toBe(false);
    expect(isOwnersChange({ ...alone, accepted: undefined }, { ...alone, accepted: undefined })).toBe(false);
    expect(isOwnersChange(undefined, undefined)).toBe(false);
  });

  it('says nothing of a state the calendar no longer has, nor of what is over', () => {
    const corrected = { ...LATER, rev: '3', start: at(16), end: at(17) };
    expect(agendaRules([change('event.changed', DENTIST, LATER)], [corrected], NOW)).toEqual([]);
    const early = meeting('E', { start: at(7), end: at(8) });
    const earlier = { ...early, rev: '2', start: at(6), end: at(7) };
    expect(agendaRules([change('event.changed', early, earlier)], [earlier], NOW)).toEqual([]);
  });
});

describe('clash', () => {
  const PLANNING = meeting('P', { title: 'Planning', place: '', start: at(14, 30), end: at(15, 30) });

  it('says that a new event overlaps another, likely and real, hours within 48 hours', () => {
    const [made, ...more] = agendaRules(
      [change('event.new', undefined, { ...DENTIST, rev: '2' })],
      [{ ...DENTIST, rev: '2' }, PLANNING],
      NOW,
    );
    expect(more).toEqual([]);
    expect(made).toMatchObject({
      ...{ key: 'clash|D|P|2', topic: 'event:D', kind: 'clash', title: 'Dentist overlaps Planning.' },
      ...{ body: 'Dentist is 14:00 to 15:00, Planning 14:30 to 15:30.' },
      ...{
        about: {
          events: [
            { external: 'D', rev: '2' },
            { external: 'P', rev: '1' },
          ],
        },
      },
      ...{ said: { by: 'rule', welcome: 'likely', loss: 'real', fades: 'hours' }, by: at(14) },
    });
  });

  it('says one further off with days, and names the day', () => {
    const start = at(14, 0, 31);
    const now = { ...DENTIST, rev: '2', start, end: start + HOUR };
    const other = { ...PLANNING, start: start + 30 * MINUTE, end: start + 90 * MINUTE };
    const made = agendaRules([change('event.changed', DENTIST, now)], [now, other], NOW).find(
      (m) => m.kind === 'clash',
    );
    expect(made).toMatchObject({
      said: { fades: 'days' },
      body: 'Dentist is 14:00 to 15:00 on 31 December, Planning 14:30 to 15:30 on 31 December.',
    });
  });

  it('says a pair that both changed in one look once', () => {
    const d = { ...DENTIST, rev: '2' };
    const p = { ...PLANNING, rev: '2' };
    const made = agendaRules([change('event.new', undefined, d), change('event.new', undefined, p)], [d, p], NOW);
    expect(made.map(({ key }) => key)).toEqual(['clash|D|P|2']);
  });

  it('says nothing of a day out, free time, a no, a change that left the times, or one the owner made', () => {
    const d = { ...DENTIST, rev: '2' };
    const cases: [EventChange, Meeting[]][] = [
      [change('event.new', undefined, { ...d, allDay: true }), [{ ...d, allDay: true }, PLANNING]],
      [change('event.new', undefined, d), [d, { ...PLANNING, allDay: true }]],
      [change('event.new', undefined, { ...d, free: true }), [{ ...d, free: true }, PLANNING]],
      [change('event.new', undefined, d), [d, { ...PLANNING, accepted: false }]],
      [change('event.new', undefined, { ...d, accepted: false }), [{ ...d, accepted: false }, PLANNING]],
      [change('event.changed', DENTIST, { ...d, title: 'Dentist!' }), [{ ...d, title: 'Dentist!' }, PLANNING]],
      [change('event.new', undefined, d, true), [d, PLANNING]],
      [change('event.new', undefined, d), [d, { ...PLANNING, start: at(15), end: at(16) }]],
    ];
    for (const [one, agenda] of cases) expect(agendaRules([one], agenda, NOW), JSON.stringify(one)).toEqual([]);
  });
});

describe('leave', () => {
  const way = { from: 'Storgatan 1, Stockholm', to: 'Kungsgatan 12, Stockholm', seconds: 24 * 60, by: 'car' as const };

  it('says when to leave ten minutes before, with the address the map found, pressing until ten minutes after', () => {
    const key = wayKey('Storgatan 1', 'car');
    const made = leaveRule(DENTIST, { way, key });
    expect(made).toMatchObject({
      ...{ key: `leave|D|1|${key}`, topic: 'event:D', kind: 'leave', title: 'Leave by 13:20 for Dentist.' },
      ...{ body: "24 minutes by car to Kungsgatan 12, Stockholm. Traffic isn't counted." },
      ...{ about: { events: [{ external: 'D', rev: '1' }], way: key, travel: way }, woke: [] },
      ...{ said: { by: 'rule', welcome: 'sure', loss: 'serious', fades: 'minutes' } },
      ...{ at: at(13, 10), after: at(13, 10), by: at(13, 30) },
    });
    expect(leaveKey(DENTIST, key)).toBe(made.key);
  });

  it('names how, and keeps the event it sets out from beside it, not among what it is about', () => {
    const setOut = { external: 'L', end: at(13), from: 'Odenplan 1' };
    const made = leaveRule(DENTIST, { way: { ...way, by: 'foot', seconds: 60 }, key: 'k', setOut });
    expect(made.body).toBe('1 minute on foot to Kungsgatan 12, Stockholm.');
    expect(made.about).toMatchObject({
      events: [{ external: 'D', rev: '1' }],
      setOut: { external: 'L', end: at(13), from: 'Odenplan 1' },
    });
  });

  it('keeps it to itself when the map knows no way', () => {
    expect(noWayRule(DENTIST, { key: 'k', now: NOW })).toMatchObject({
      ...{ key: 'leave|D|1|k', kind: 'leave', title: "Quail couldn't work out the way to Kungsgatan 12." },
      ...{ body: 'The map doesn’t know the place, or it is too near or too far. Dentist starts at 14:00.' },
    });
  });
});

describe('follow', () => {
  it('waits three working days, over a weekend', () => {
    const friday = new Date(2027, 0, 1, 16).getTime();
    expect(workingDaysAfter(friday, 3)).toBe(new Date(2027, 0, 6, 16).getTime());
    expect(workingDaysAfter(at(9), 3)).toBe(at(9, 0, 31));
  });

  it('says that nobody answered, of the person, for the summary', () => {
    const sent = { row: 7, at: at(9), messageId: 'q1@home.example', to: 'ana@example.com', subject: 'The keys?' };
    expect(followRule({ ...sent, thread: 't1' }, at(9, 0, 31))).toMatchObject({
      ...{ key: 'follow|q1@home.example', topic: 'mail:t1', kind: 'follow', person: 'mail:ana@example.com' },
      ...{ title: 'Nobody answered your mail to ana@example.com.', body: '"The keys?", 28 December.' },
      ...{ said: { by: 'rule', welcome: 'likely', loss: 'small', fades: 'days' }, woke: [7] },
    });
  });

  it('says that a mail came back, naming whom it was to', () => {
    const made = bounceRule({
      row: 9,
      at: at(10),
      messageId: 'q1@home.example',
      to: ['gone@example.com'],
      thread: 't1',
    });
    expect(made).toMatchObject({
      ...{ key: 'bounce|q1@home.example', topic: 'mail:t1', kind: 'follow' },
      ...{ title: 'Your mail to gone@example.com came back.', body: "The server couldn't deliver it." },
      ...{ said: { by: 'rule', welcome: 'likely', loss: 'real', fades: 'hours' }, woke: [9], at: at(10) },
    });
  });
});

// ---------------------------------------------------------------------------------------------------------------
// The runner `nudges`, with the inbox, the calendar's cursor and the map of the test.

const ANA = 'ana@example.com';
const JONAS = 'jonas@example.com';
const OWN = 'owner@home.example';

function settings(lines: string[] = []) {
  writeFileSync(
    configPath(),
    [
      '[assistant]',
      'on = true',
      'initiative = true',
      'quietHours = "22:00-7:30"',
      'digests = "8:00, 18:00"',
      ...lines,
      '[sources]',
      'calendar = true',
      '',
    ].join('\n'),
  );
}

beforeEach(() => {
  vi.stubEnv('QUAIL_DB', join(realTempDir('rules'), 'quail.db'));
  vi.stubEnv('QUAIL_CONFIG_DIR', realTempDir('rules-config'));
  vi.stubEnv('QUAIL_DATA_DIR', realTempDir('rules-data'));
  vi.stubEnv('QUAIL_STATE_DIR', join(realTempDir('rules-state'), 'quail'));
  mkdirSync(dirname(configPath()), { recursive: true });
  settings();
  vi.mocked(store.ofLiveMission).mockImplementation(() => false);
  MAP_PACE.gapMs = 0;
});
afterEach(() => {
  MAP_PACE.gapMs = 1000;
  closeDb();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

/** What the calendar's source labels every row it writes with: Calendar says nobody's name. */
const FROM_CALENDAR: Label = FROM_THE_APPS;

/** The calendar as its source keeps it after a look at `looked`. */
function calendarHas(looked: number, ...window: Meeting[]) {
  const seen: CalendarSeen = {
    ...{ looked, until: looked + 60 * 24 * HOUR, zone: 'Europe/Stockholm', own: [] },
    ...{ lost: 0, unreadable: [], held: [], window },
  };
  getDb()
    .prepare("INSERT OR REPLACE INTO sources (name, state, cursor, looked, changed) VALUES ('calendar', 'ok', ?, 1, 1)")
    .run(JSON.stringify(seen));
}

/** An act of quail's, as far as `state`: held, or done with a receipt that names `ref`. Gives its id. */
function quailActed(
  draft: EffectDraft,
  o: { cause: string; when: number; state: 'held' | 'done'; ref?: unknown; key?: string },
): number {
  const { id } = store.proposeRow(
    draft,
    {
      ...{ tool: 'test', args: {}, key: o.key ?? `act-${o.when}-${draft.kind}`, cause: o.cause, model: 'ornith-35b' },
      ...{ origin: 'chat', control: OWNER_SAID, content: OWNER_SAID, state: 'waiting' },
    } as store.NewEffect,
    o.when,
  );
  for (const state of o.state === 'held' ? ['held'] : ['held', 'sending'])
    getDb()
      .prepare("UPDATE effects SET state = ?, decided_by = 'owner', decided = ? WHERE id = ?")
      .run(state, o.when, id);
  if (o.state === 'done')
    getDb()
      .prepare("UPDATE effects SET state = 'done', receipt = ?, changed = ? WHERE id = ?")
      .run(JSON.stringify({ text: 'Done.', ref: o.ref }), o.when + MINUTE, id);
  return id;
}

/** An act of quail's that moved an event, done, with its receipt. */
function quailMoved(uid: string, from: number, to: number, when: number): number {
  const span = (at: number) => ({ start: stampOf(new Date(at)), end: stampOf(new Date(at + HOUR)) });
  const ref = { uid, calendar: 'Home', allDay: false, from: span(from), to: span(to) };
  const draft: EffectDraft = {
    kind: 'event.move',
    scope: 'calendar:Home',
    recipients: [],
    shown: { title: uid, rows: [] },
  };
  return quailActed(draft, { cause: 'chat:1', when, state: 'done', ref, key: `move-${uid}-${to}` });
}

/** The owner pressed Undo on an act of quail's. */
const undo = (id: number, when: number) =>
  getDb().prepare("UPDATE effects SET state = 'undone', changed = ? WHERE id = ?").run(when, id);

/** An act of quail's that added an event, done, with its receipt. */
function quailAdded(m: Meeting, when: number): number {
  const ref = {
    ...{ uid: m.external, calendar: 'Home', title: m.title, place: m.place, notes: '', allDay: false },
    ...{ start: stampOf(new Date(m.start)), end: stampOf(new Date(m.end)) },
  };
  const draft: EffectDraft = {
    kind: 'event.add',
    scope: 'calendar:Home',
    recipients: [],
    shown: { title: m.title, rows: [] },
  };
  return quailActed(draft, { cause: 'chat:1', when, state: 'done', ref, key: `add-${m.external}` });
}

/** A mail quail sent for the owner, done, with the Message-ID its receipt names. */
function quailSent(to: string, messageId: string, when: number): number {
  const draft: EffectDraft = { kind: 'mail.send', scope: `to:${to}`, recipients: [to], shown: { title: to, rows: [] } };
  return quailActed(draft, { cause: 'chat:1', when, state: 'done', ref: { messageId }, key: `send-${messageId}` });
}

/** A row of the calendar's, as agendaDiff writes it. Gives its id. */
function eventRow(kind: EventChange['kind'], was: Meeting | null, now: Meeting | null, label = FROM_CALENDAR): number {
  const m = (now ?? was) as Meeting;
  const rev = now?.rev ?? String(Date.now() + rows++);
  const data = { now, was, ...(now && { start: stampOf(new Date(now.start)) }) };
  store.addToInbox(
    { source: 'calendar', external: m.external, rev, kind, at: NOW, title: m.title, data: data as never, label },
    NOW,
  );
  return Number(getDb().prepare('SELECT max(id) AS id FROM inbox').get()?.id);
}

/** A mail the owner sent, as the mail source writes it. Gives its row. */
function sent(o: { to: string[]; thread: string; text: string; messageId: string; at?: number }): number {
  const data: MailOut = { to: o.to, cc: [], messageId: o.messageId, references: [] };
  store.addToInbox(
    {
      ...{ source: 'mail', external: `out:${o.messageId}`, kind: 'mail.sent', at: o.at ?? NOW, who: 'owner' },
      ...{ thread: o.thread, title: 'Keys', body: o.text, data: data as never },
      label: { writers: ['owner'], holds: { mail: [...o.to, OWN] } },
    },
    o.at ?? NOW,
  );
  return Number(getDb().prepare('SELECT max(id) AS id FROM inbox').get()?.id);
}

let mails = 0;
/** A mail that came; with `bounced`, a report that another came back. */
function came(o: { from: string; thread: string; at: number; bounced?: string; inReplyTo?: string }): number {
  mails++;
  const data: MailIn = {
    ...{ uid: mails, validity: 1, from: o.from, to: [OWN], cc: [], messageId: `in${mails}@x`, references: [] },
    ...{
      files: [],
      proven: true,
      ...(o.bounced && { bounced: o.bounced }),
      ...(o.inReplyTo && { inReplyTo: o.inReplyTo }),
    },
  };
  store.addToInbox(
    {
      ...{
        source: 'mail',
        external: `in:${mails}`,
        kind: 'mail.new',
        at: o.at,
        thread: o.thread,
        who: `mail:${o.from}`,
      },
      ...{ title: 'Re: Keys', body: 'x', data: data as never, label: { writers: [`mail:${o.from}`], holds: {} } },
    },
    o.at,
  );
  return Number(getDb().prepare('SELECT max(id) AS id FROM inbox').get()?.id);
}

/** The runner on a clock of the test's, with what it put up, and the jobs the keeper would give it. */
function keeper(start = NOW) {
  const config = readConfig(configPath());
  const shown: { notice: AssistantNotice; way: 'sound' | 'silent' }[] = [];
  const k = {
    now: start,
    where: { state: 'pause', since: start - 60_000, back: start } as Presence | undefined,
    upTo: 0,
  };
  const runner = nudgesRunner(config, {
    now: () => k.now,
    presence: () => k.where,
    show: (notice, way) => void shown.push({ notice, way }),
  });
  const run = (ref: string, woke: readonly InboxItem[] = []) => {
    const job: Job = { id: 1, runner: 'nudges', ref, woke, cause: ref, tries: 1, before: [] };
    return runner.run(job, { signal: new AbortController().signal });
  };
  /** One pass: the rows that came, woken by ref, then what is due, then every job. */
  const pass = async (o: { catchingUp?: boolean } = {}) => {
    // The owner is just back at the Mac: a break, so what may interrupt does at once.
    k.where = { state: 'pause', since: k.now - 15_000, back: k.now - 60_000 };
    const items = getDb()
      .prepare('SELECT * FROM inbox WHERE id > ? ORDER BY id')
      .all(k.upTo)
      .flatMap((row) => store.parseInbox(row) ?? []);
    k.upTo = Math.max(k.upTo, ...items.map(({ id }) => id));
    const woken = new Map<string, InboxItem[]>();
    runner.onInbox?.(items, ({ ref, inbox }) => {
      const item = items.find(({ id }) => id === inbox);
      woken.set(ref, [...(woken.get(ref) ?? []), ...(item ? [item] : [])]);
    });
    for (const ref of runner.due?.(k.now, { catchingUp: o.catchingUp ?? false }) ?? [])
      woken.set(ref, woken.get(ref) ?? []);
    const refs = [...woken.keys()];
    for (const [ref, woke] of woken) await run(ref, woke);
    return refs;
  };
  return Object.assign(k, { runner, run, pass, shown, config });
}

/** The map of the test: every place it knows is 24 minutes by car from anywhere else. */
let asked: URL[] = [];
function fakeMap(o: { down?: boolean } = {}) {
  asked = [];
  const known: Record<string, [number, number]> = {
    'Storgatan 1': [59.33, 18.06],
    'Kungsgatan 12': [59.336, 18.07],
    'Kungsgatan 14': [59.3362, 18.0705],
    'Odenplan 1': [59.343, 18.049],
  };
  vi.stubGlobal('fetch', async (input: string | URL) => {
    const url = new URL(String(input));
    asked.push(url);
    if (o.down) throw new TypeError('fetch failed');
    if (url.host === 'nominatim.openstreetmap.org') {
      const q = url.searchParams.get('q') ?? '';
      const hit = known[q];
      const [road, number] = q.split(' ');
      return Response.json(
        hit
          ? [
              {
                lat: String(hit[0]),
                lon: String(hit[1]),
                display_name: q,
                address: { road, house_number: number, city: 'Stockholm' },
              },
            ]
          : [],
      );
    }
    if (url.host === 'routing.openstreetmap.de')
      return Response.json({ code: 'Ok', routes: [{ distance: 9000, duration: 1440, legs: [] }] });
    throw new Error(`The test's map doesn't know ${url.host}`);
  });
}

const titleOf = (notice: AssistantNotice): string => ('title' in notice ? (notice.title ?? '') : '');

const openOf = (kind: string) =>
  getDb()
    .prepare(
      "SELECT key, state, channel, title, body FROM nudges WHERE kind = ? AND state IN ('new', 'ready', 'shown') ORDER BY id",
    )
    .all(kind);

describe('the runner, from the calendar', () => {
  it('says once that the dentist moved, and when to leave for it at the new time', async () => {
    settings(['travelBy = "car"', 'travelFrom = "Storgatan 1"']);
    fakeMap();
    calendarHas(NOW, DENTIST);
    const k = keeper();
    await k.pass();
    expect(openOf('leave')).toMatchObject([{ title: 'Leave by 13:20 for Dentist.' }]);

    // 9:30: it is at 15:00 now.
    k.now = at(9, 30);
    calendarHas(k.now, LATER);
    eventRow('event.changed', DENTIST, LATER);
    expect(await k.pass()).toEqual(expect.arrayContaining([AGENDA, `way:D|2|${wayKey('Storgatan 1', 'car')}`]));
    await k.pass();
    expect(openOf('moved')).toMatchObject([{ key: 'moved|D|2', title: 'Dentist is at 15:00 now.' }]);
    expect(openOf('leave')).toMatchObject([{ title: 'Leave by 14:20 for Dentist.' }]);
    expect(k.shown.map(({ notice }) => titleOf(notice))).toEqual(['Dentist is at 15:00 now.']);

    // 14:10 it is time.
    k.now = at(14, 10);
    await k.pass();
    expect(k.shown.map(({ notice, way }) => [titleOf(notice), way])).toEqual([
      ['Dentist is at 15:00 now.', 'silent'],
      ['Leave by 14:20 for Dentist.', 'sound'],
    ]);
    // The map was asked twice, and never about anything but two places.
    const routes = asked.filter(({ host }) => host === 'routing.openstreetmap.de');
    expect(routes).toHaveLength(2);
    for (const url of asked) expect(url.search).not.toMatch(/Dentist/);
  });

  it('says a moved one that was shown in the last day again without counting', async () => {
    calendarHas(NOW, LATER);
    eventRow('event.changed', DENTIST, LATER);
    const k = keeper();
    await k.pass();
    await k.pass();
    k.now = at(9, 30);
    const third = { ...LATER, rev: '3', start: at(16), end: at(17) };
    calendarHas(k.now, third);
    eventRow('event.changed', LATER, third);
    await k.pass();
    await k.pass();
    expect(k.shown.map(({ notice, way }) => [titleOf(notice), way])).toEqual([
      ['Dentist is at 15:00 now.', 'silent'],
      ['Dentist is at 16:00 now.', 'silent'],
    ]);
    expect(toldSince(k.now)).toHaveLength(1);
    const [first, second] = nudgesAbout('event:D');
    expect([first.state, second.state]).toEqual(['ended', 'shown']);
    // It goes up in the place of the first: the same name, so the same notification.
    expect(k.shown[1].notice).toMatchObject({ nudge: second.id, replaces: first.id });
    const names = getDb().prepare("SELECT name, counts FROM notices WHERE name LIKE 'nudge:%' ORDER BY id").all();
    expect(names).toEqual([
      { name: `nudge:${first.id}`, counts: 1 },
      { name: `nudge:${first.id}`, counts: 0 },
    ]);
  });

  it('interrupts for a move after one that was only in the summary', async () => {
    // The morning's summary said that the dentist had moved to 13:30: no notification that counted went up.
    const earlier = addNudge(
      {
        ...{
          key: 'moved|D|1',
          topic: 'event:D',
          kind: 'moved',
          title: 'Dentist is at 13:30 now.',
          label: FROM_CALENDAR,
        },
        ...{ woke: [], said: { by: 'rule', welcome: 'sure', loss: 'real', fades: 'hours' }, at: NOW - HOUR },
      },
      NOW - HOUR,
    );
    if (earlier === undefined) throw new Error('nothing was written');
    getDb().prepare("UPDATE nudges SET state = 'ready', channel = 'digest' WHERE id = ?").run(earlier);
    getDb()
      .prepare("UPDATE nudges SET state = 'shown', shown = ? WHERE id = ?")
      .run(NOW - HOUR, earlier);
    // Nor did one that went up without counting, such as one in the bar.
    getDb()
      .prepare("INSERT INTO notices (name, notice, way, counts, made, went) VALUES (?, '{}', 'silent', 0, ?, ?)")
      .run(`nudge:${earlier}`, NOW - HOUR, NOW - HOUR);
    calendarHas(NOW, LATER);
    eventRow('event.changed', DENTIST, LATER);
    const k = keeper();
    await k.pass();
    await k.pass();
    expect(k.shown.map(({ notice }) => titleOf(notice))).toEqual(['Dentist is at 15:00 now.']);
    expect(k.shown[0].notice).not.toHaveProperty('replaces');
    expect(toldSince(k.now)).toHaveLength(1);
  });

  it('may interrupt for an accepted event that is gone, never for an invitation the owner hasn’t answered', async () => {
    calendarHas(NOW);
    eventRow('event.gone', DENTIST, null);
    const invite = meeting('I', { title: 'Review', accepted: undefined });
    eventRow('event.gone', invite, null);
    const k = keeper();
    await k.pass();
    await k.pass();
    expect(k.shown.map(({ notice }) => titleOf(notice))).toEqual(['Dentist is no longer in your calendar for 14:00.']);
    expect(openOf('moved')).toMatchObject([
      { title: 'Dentist is no longer in your calendar for 14:00.', state: 'shown' },
      { title: 'Review is no longer in your calendar for 14:00.', channel: 'digest' },
    ]);
  });

  it('says nothing of the owner’s change to an event that is theirs alone, as the calendar labels its rows', async () => {
    const alone = { ...DENTIST, people: [] };
    const moved = { ...alone, rev: '2', start: at(15), end: at(16) };
    const withJonas = meeting('J', { title: 'Coffee', people: [JONAS] });
    const movedJonas = { ...withJonas, rev: '2', start: at(16), end: at(16, 30) };
    calendarHas(NOW, moved, movedJonas);
    eventRow('event.changed', alone, moved, FROM_THE_APPS);
    eventRow('event.changed', withJonas, movedJonas, FROM_THE_APPS);
    await keeper().pass();
    expect(openOf('moved').map(({ key }) => key)).toEqual(['moved|J|2']);
  });

  it('says nothing of a move quail made, but of what somebody did to the event after it', async () => {
    const coffee = meeting('C', { title: 'Coffee', people: [JONAS] });
    calendarHas(NOW, coffee);
    quailMoved('C', at(14), at(15), NOW - 5 * MINUTE);
    const there = { ...coffee, rev: '2', start: at(15), end: at(16) };
    calendarHas(NOW, there);
    eventRow('event.changed', coffee, there, FROM_THE_APPS);
    const k = keeper();
    await k.pass();
    expect(openOf('moved')).toEqual([]);

    // Jonas gives it another place at the same time: that is his.
    const elsewhere = { ...there, rev: '3', place: 'Odenplan 1' };
    calendarHas(NOW, elsewhere);
    eventRow('event.changed', there, elsewhere, FROM_THE_APPS);
    await k.pass();
    expect(openOf('moved').map(({ key }) => key)).toEqual(['moved|C|3']);

    // He moves it away, and back to where quail had put it: both are his.
    const away = { ...elsewhere, rev: '4', start: at(17), end: at(18) };
    const back = { ...elsewhere, rev: '5', start: at(15), end: at(16) };
    calendarHas(NOW, away);
    eventRow('event.changed', elsewhere, away, FROM_THE_APPS);
    await k.pass();
    calendarHas(NOW, back);
    eventRow('event.changed', away, back, FROM_THE_APPS);
    await k.pass();
    const keys = getDb().prepare("SELECT key FROM nudges WHERE kind = 'moved' ORDER BY id").all();
    expect(keys.map(({ key }) => key)).toEqual(['moved|C|3', 'moved|C|4', 'moved|C|5']);
  });

  it('says nothing of the owner’s Undo of quail’s move, but of the organiser moving it back while it stands', async () => {
    const coffee = meeting('C', { title: 'Coffee', people: [JONAS] });
    const there = { ...coffee, rev: '2', start: at(15), end: at(16) };
    const k = keeper();
    const act = quailMoved('C', at(14), at(15), NOW - 10 * MINUTE);
    calendarHas(NOW, there);
    eventRow('event.changed', coffee, there);
    await k.pass();
    // The owner presses Undo: it is back at 14:00, and that was quail too.
    undo(act, NOW - 5 * MINUTE);
    const undone = { ...coffee, rev: '3' };
    calendarHas(NOW, undone);
    eventRow('event.changed', there, undone);
    await k.pass();
    expect(getDb().prepare("SELECT count(*) AS n FROM nudges WHERE kind = 'moved'").get()?.n).toBe(0);

    // Tea is moved by quail too, and Jonas moves it back to 14:00 while the move stands: that is his.
    const tea = meeting('T', { title: 'Tea', people: [JONAS] });
    const moved = { ...tea, rev: '2', start: at(15), end: at(16) };
    quailMoved('T', at(14), at(15), NOW - 10 * MINUTE);
    calendarHas(NOW, moved);
    eventRow('event.changed', tea, moved);
    await k.pass();
    const back = { ...tea, rev: '3' };
    calendarHas(NOW, back);
    eventRow('event.changed', moved, back);
    await k.pass();
    expect(openOf('moved').map(({ key }) => key)).toEqual(['moved|T|3']);
  });

  it('says nothing of an event quail added that is gone by the owner’s Undo, but of one gone while it stands', async () => {
    const lunch = meeting('A', { title: 'Lunch', people: [JONAS] });
    const act = quailAdded(lunch, NOW - 10 * MINUTE);
    calendarHas(NOW, lunch);
    eventRow('event.new', null, lunch);
    const k = keeper();
    await k.pass();
    undo(act, NOW - 5 * MINUTE);
    calendarHas(NOW);
    eventRow('event.gone', lunch, null);
    await k.pass();
    expect(getDb().prepare("SELECT count(*) AS n FROM nudges WHERE kind = 'moved'").get()?.n).toBe(0);

    const walk = meeting('W', { title: 'Walk', people: [JONAS] });
    quailAdded(walk, NOW - 10 * MINUTE);
    calendarHas(NOW, walk);
    eventRow('event.new', null, walk);
    await k.pass();
    calendarHas(NOW);
    eventRow('event.gone', walk, null);
    await k.pass();
    expect(openOf('moved').map(({ title }) => title)).toEqual(['Walk is no longer in your calendar for 14:00.']);
  });

  it('knows quail’s move of one date of a series by the uid Calendar keeps that date under', async () => {
    const date = meeting('S/2026-12-28', { title: 'Therapy', people: [JONAS], ownUid: 'S-28' });
    const there = { ...date, rev: '2', start: at(15), end: at(16) };
    calendarHas(NOW, there);
    quailMoved('S-28', at(14), at(15), NOW - 5 * MINUTE);
    eventRow('event.changed', date, there, FROM_THE_APPS);
    await keeper().pass();
    expect(openOf('moved')).toEqual([]);
  });

  it('says that two overlap once, and nothing of rows a live mission has', async () => {
    const planning = meeting('P', { title: 'Planning', place: '', start: at(14, 30), end: at(15, 30) });
    calendarHas(NOW, DENTIST, planning);
    const row = eventRow('event.new', null, planning);
    vi.mocked(store.ofLiveMission).mockImplementation((id) => id === row);
    const k = keeper();
    expect(await k.pass()).not.toContain(AGENDA);
    vi.mocked(store.ofLiveMission).mockImplementation(() => false);
    eventRow('event.new', null, { ...planning, rev: '2' });
    calendarHas(NOW, DENTIST, { ...planning, rev: '2' });
    await k.pass();
    await k.pass();
    expect(openOf('clash')).toMatchObject([{ key: 'clash|P|D|2', title: 'Planning overlaps Dentist.' }]);
    expect(k.shown.map(({ notice }) => titleOf(notice))).toEqual(['Planning overlaps Dentist.']);
  });

  it('gives one right reminder for a place corrected twice', async () => {
    settings(['travelBy = "car"', 'travelFrom = "Storgatan 1"']);
    fakeMap();
    const wrong = { ...DENTIST, place: 'Kungsgatn 12' };
    calendarHas(NOW, wrong);
    const k = keeper();
    await k.pass();
    // The map doesn't know the first: quail keeps that to itself.
    expect(openOf('leave')).toEqual([]);
    expect(getDb().prepare("SELECT key, state, title FROM nudges WHERE kind = 'leave'").all()).toEqual([
      {
        key: `leave|D|1|${wayKey('Storgatan 1', 'car')}`,
        state: 'silent',
        title: "Quail couldn't work out the way to Kungsgatn 12.",
      },
    ]);

    k.now = at(9, 5);
    const right = { ...DENTIST, rev: '2', place: 'Kungsgatan 12' };
    calendarHas(k.now, right);
    eventRow('event.changed', wrong, right);
    const refs = await k.runner.due?.(k.now, { catchingUp: false });
    // Corrected again before the way to the second was asked.
    k.now = at(9, 6);
    const righter = { ...DENTIST, rev: '3', place: 'Kungsgatan 14' };
    calendarHas(k.now, righter);
    eventRow('event.changed', right, righter);
    for (const ref of refs ?? []) await k.run(ref);
    await k.pass();
    await k.pass();
    expect(openOf('leave')).toMatchObject([
      {
        key: `leave|D|3|${wayKey('Storgatan 1', 'car')}`,
        body: "24 minutes by car to Kungsgatan 14, Stockholm. Traffic isn't counted.",
      },
    ]);
    expect(openOf('moved')).toMatchObject([{ key: 'moved|D|3', title: 'Dentist is at Kungsgatan 14 now.' }]);
  });
});

describe('the runner, on the way', () => {
  it('asks the map only of accepted events in the next 18 hours with an address, once each, and not while catching up', async () => {
    settings(['travelBy = "bike"', 'travelFrom = "Storgatan 1"']);
    fakeMap();
    const key = wayKey('Storgatan 1', 'bike');
    calendarHas(
      NOW,
      DENTIST,
      meeting('invited', { accepted: undefined }),
      meeting('no', { accepted: false }),
      meeting('day', { allDay: true }),
      meeting('call', { place: 'https://zoom.us/j/1' }),
      meeting('far', { start: at(9, 0, 29) + 4 * HOUR, end: at(9, 0, 29) + 5 * HOUR }),
      meeting('over', { start: at(8), end: at(8, 30) }),
    );
    const k = keeper();
    expect(k.runner.due?.(NOW, { catchingUp: true })).toEqual([]);
    expect(k.runner.due?.(NOW, { catchingUp: false })).toEqual([`way:D|1|${key}`]);
    await k.pass();
    expect(k.runner.due?.(NOW, { catchingUp: false })).toEqual([]);
    expect(asked.filter(({ host }) => host === 'routing.openstreetmap.de')).toHaveLength(1);
  });

  it('says when a thing starts and not when to leave with travelBy off or nowhere to leave from', async () => {
    calendarHas(NOW, DENTIST);
    settings(['travelFrom = "Storgatan 1"']);
    expect(keeper().runner.due?.(NOW, { catchingUp: false })).toEqual([]);
    settings(['travelBy = "car"']);
    expect(keeper().runner.due?.(NOW, { catchingUp: false })).toEqual([]);
  });

  it('keeps the way from the event before once that one is over, and when only its title, guests or end change', async () => {
    settings(['travelBy = "car"', 'travelFrom = "Storgatan 1"']);
    fakeMap();
    const lunch = meeting('L', { title: 'Lunch', place: 'Odenplan 1', start: at(12), end: at(13) });
    calendarHas(NOW, lunch, DENTIST);
    const k = keeper();
    // Lunch has a way of its own, from home; the dentist's sets out from lunch.
    expect(k.runner.due?.(NOW, { catchingUp: false })).toContain(`way:D|1|${wayKey('Odenplan 1', 'car')}`);
    await k.pass();
    const dentist = () => openOf('leave').filter(({ key }) => String(key).startsWith('leave|D|'));
    const [first] = dentist();

    // Lunch gets another name, Ana, and a later end: the reminder stays.
    k.now = at(9, 5);
    const longer = { ...lunch, rev: '2', title: 'Lunch with Ana', people: [ANA], end: at(13, 15) };
    calendarHas(k.now, longer, DENTIST);
    eventRow('event.changed', lunch, longer);
    await k.pass();
    expect(dentist()).toEqual([first]);

    // Lunch is over, and the calendar no longer has it: the reminder still leaves from there.
    k.now = at(13, 20);
    calendarHas(k.now, DENTIST);
    expect(k.runner.due?.(k.now, { catchingUp: false }).filter((ref) => ref.startsWith('way:'))).toEqual([]);
    await k.pass();
    expect(dentist()).toMatchObject([
      { key: first.key, state: 'shown', body: "24 minutes by car to Kungsgatan 12, Stockholm. Traffic isn't counted." },
    ]);

    // Then the dentist gets another title: the new reminder still sets out from where lunch was, not from home.
    k.now = at(13, 22);
    const renamed = { ...DENTIST, rev: '2', title: 'Dentist, Dr Berg' };
    calendarHas(k.now, renamed);
    eventRow('event.changed', DENTIST, renamed);
    expect(k.runner.due?.(k.now, { catchingUp: false }).filter((ref) => ref.startsWith('way:'))).toEqual([
      `way:D|2|${wayKey('Odenplan 1', 'car')}`,
    ]);
    await k.pass();
    expect(dentist()).toMatchObject([{ key: `leave|D|2|${wayKey('Odenplan 1', 'car')}` }]);
    expect(
      readNudge(Number(getDb().prepare("SELECT max(id) AS id FROM nudges WHERE kind = 'leave'").get()?.id)),
    ).toMatchObject({ about: { setOut: { external: 'L', end: at(13), from: 'Odenplan 1' } } });
  });

  it('says a reminder with the words of one shown in the last hour again in its place, without counting', async () => {
    settings(['travelBy = "car"', 'travelFrom = "Storgatan 1"']);
    fakeMap();
    calendarHas(NOW, DENTIST);
    const k = keeper();
    await k.pass();
    k.now = at(13, 11);
    await k.pass();
    // The dentist's notes change: a new rev, the same time and place.
    k.now = at(13, 13);
    const noted = { ...DENTIST, rev: '2' };
    calendarHas(k.now, noted);
    eventRow('event.changed', DENTIST, noted);
    await k.pass();
    await k.pass();
    const leaves = k.shown.filter(({ notice }) => 'kind' in notice && notice.kind === 'leave');
    expect(leaves.map(({ notice }) => titleOf(notice))).toEqual([
      'Leave by 13:20 for Dentist.',
      'Leave by 13:20 for Dentist.',
    ]);
    expect(leaves[1].way).toBe('silent');
    const [one, two] = getDb().prepare("SELECT id FROM nudges WHERE kind = 'leave' ORDER BY id").all();
    expect(leaves[1].notice).toMatchObject({ nudge: Number(two.id), replaces: Number(one.id) });
    expect(toldSince(k.now)).toHaveLength(1);
  });

  it('counts a way the map failed to give among the 20 a day', () => {
    settings(['travelBy = "car"', 'travelFrom = "Storgatan 1"']);
    calendarHas(NOW, DENTIST);
    const failed = getDb().prepare(
      "INSERT INTO jobs (runner, ref, due, state, tries, made, changed) VALUES ('nudges', ?, ?, 'failed', 3, ?, ?)",
    );
    for (let i = 0; i < 19; i++) failed.run(`way:x${i}|1|k`, NOW - HOUR, NOW - HOUR, NOW - HOUR);
    // One failed more than a day ago doesn't count.
    failed.run('way:old|1|k', NOW - 30 * HOUR, NOW - 30 * HOUR, NOW - 30 * HOUR);
    const k = keeper();
    expect(k.runner.due?.(NOW, { catchingUp: false })).toHaveLength(1);
    failed.run('way:x19|1|k', NOW - HOUR, NOW - HOUR, NOW - HOUR);
    expect(k.runner.due?.(NOW, { catchingUp: false })).toEqual([]);
  });

  it('throws when the map doesn’t answer, so the job is tried again, and asks at most 20 a day', async () => {
    settings(['travelBy = "car"', 'travelFrom = "Storgatan 1"']);
    fakeMap({ down: true });
    calendarHas(NOW, DENTIST);
    const k = keeper();
    const [ref] = k.runner.due?.(NOW, { catchingUp: false }) ?? [];
    await expect(k.run(ref)).rejects.toThrow('fetch failed');
    expect(openOf('leave')).toEqual([]);
    for (let i = 0; i < 20; i++)
      addNudge(
        {
          ...{
            key: `leave|x${i}|1|k`,
            topic: `event:x${i}`,
            kind: 'leave',
            title: 'x',
            label: FROM_CALENDAR,
            woke: [],
          },
          ...{ said: { by: 'rule', welcome: 'sure', loss: 'serious', fades: 'minutes' }, at: NOW },
        },
        NOW - HOUR,
      );
    expect(k.runner.due?.(NOW, { catchingUp: false }).filter((ref) => ref.startsWith('way:'))).toEqual([]);
  });
});

describe('the runner, from mail', () => {
  /** What a look at Ana's mail wrote: a line about her, with a card that waits. */
  function lookedAtAna(): { nudge: number; card: number } {
    const mail = came({ from: ANA, thread: 't1', at: NOW - HOUR });
    const nudge = addNudge(
      {
        ...{ key: 'mail:t1#1', cause: 'mail:t1#1', topic: 'mail:t1', kind: 'reply', person: `mail:${ANA}` },
        ...{ title: 'Ana asks for the keys', label: { writers: [`mail:${ANA}`], holds: {} }, woke: [mail] },
        ...{ said: { by: 'model', welcome: 'sure', loss: 'real', fades: 'hours' }, at: NOW - HOUR },
      },
      NOW - HOUR,
    );
    const draft: EffectDraft = {
      kind: 'mail.send',
      scope: `to:${ANA}`,
      recipients: [ANA],
      shown: { title: `Send a mail to ${ANA}`, rows: [], body: 'Here.' },
    };
    const card = store.proposeRow(
      draft,
      {
        ...{ tool: 'mail', args: {}, key: 'card', cause: 'mail:t1#1', control: OWNER_SAID, content: OWNER_SAID },
        model: 'ornith-35b',
        ...{ origin: 'initiative', state: 'waiting' },
      } as store.NewEffect,
      NOW - HOUR,
    ).id;
    if (nudge === undefined) throw new Error('nothing was written');
    return { nudge, card };
  }

  it('ends a line about a mail the owner answered themselves, and its card', async () => {
    const { nudge, card } = lookedAtAna();
    sent({ to: [ANA], thread: 't1', text: 'Under the mat.', messageId: 'a1@home.example' });
    const k = keeper();
    expect(await k.pass()).toContain('sent:t1');
    expect(readNudge(nudge)).toMatchObject({ state: 'ended', endedWhy: 'withdrawn' });
    expect(getDb().prepare('SELECT state, why FROM effects WHERE id = ?').get(card)).toEqual({
      state: 'expired',
      why: 'You answered it yourself.',
    });
    // No question in it: nobody waits for an answer.
    expect(getDb().prepare('SELECT count(*) AS n FROM waits').get()?.n).toBe(0);
  });

  it('takes a mail quail sent for no answer of the owner’s, nor a question they wait on, and ends no other held act', async () => {
    const { nudge, card } = lookedAtAna();
    const filing: EffectDraft = {
      kind: 'mail.file',
      scope: 'mail:t1',
      recipients: [],
      shown: { title: 'x', rows: [] },
    };
    const file = quailActed(filing, { cause: 'mail:t1#1', when: NOW - HOUR, state: 'held' });
    quailSent(ANA, 'qs1@home.example', NOW - 30 * MINUTE);
    sent({ to: [ANA], thread: 't1', text: 'Where are the keys?', messageId: 'qs1@home.example' });
    const k = keeper();
    await k.pass();
    expect(readNudge(nudge)?.state).not.toBe('ended');
    expect(getDb().prepare('SELECT state FROM effects WHERE id = ?').get(card)?.state).toBe('waiting');
    expect(getDb().prepare('SELECT count(*) AS n FROM waits').get()?.n).toBe(0);

    // The owner's own answer ends the line and its card, and leaves the filing that is held.
    sent({ to: [ANA], thread: 't1', text: 'Under the mat.', messageId: 'a1@home.example' });
    await k.pass();
    expect(readNudge(nudge)).toMatchObject({ state: 'ended' });
    expect(getDb().prepare('SELECT state FROM effects WHERE id = ?').get(file)?.state).toBe('held');
  });

  it('waits three working days for an answer to a question to one person, and says when none came', async () => {
    const row = sent({ to: [ANA], thread: 't2', text: 'Where are the keys?', messageId: 'q1@home.example' });
    sent({ to: [ANA, 'bo@example.com'], thread: 't3', text: 'Who has the keys?', messageId: 'q2@home.example' });
    const k = keeper();
    await k.pass();
    expect(getDb().prepare('SELECT runner, ref, match, since, until FROM waits').all()).toEqual([
      {
        ...{ runner: 'nudges', ref: 'follow:q1@home.example', since: row, until: at(9, 0, 31) },
        match: JSON.stringify({ is: 'reply', messageIds: ['q1@home.example'] }),
      },
    ]);
    // The wait passed: nothing met it.
    await k.run('follow:q1@home.example');
    expect(openOf('follow')).toMatchObject([
      { key: 'follow|q1@home.example', title: `Nobody answered your mail to ${ANA}.` },
    ]);
    // One that was met says nothing.
    const answer = came({ from: ANA, thread: 't3', at: NOW + HOUR, inReplyTo: 'q2@home.example' });
    const item = store.parseInbox(getDb().prepare('SELECT * FROM inbox WHERE id = ?').get(answer));
    await k.run('follow:q2@home.example', item ? [item] : []);
    expect(openOf('follow')).toHaveLength(1);
  });

  it('says that a mail of the owner’s came back, and nothing of a report about a mail that isn’t theirs', async () => {
    sent({ to: ['gone@example.com'], thread: 't4', text: 'Hello.', messageId: 'g1@home.example' });
    came({ from: 'mailer-daemon@home.example', thread: 't5', at: NOW + MINUTE, bounced: 'g1@home.example' });
    came({ from: 'mailer-daemon@home.example', thread: 't6', at: NOW + MINUTE, bounced: 'made-up@else.example' });
    const k = keeper(NOW + 2 * MINUTE);
    const refs = await k.pass();
    expect(refs).toEqual(expect.arrayContaining(['bounce:g1@home.example', 'bounce:made-up@else.example']));
    await k.pass();
    expect(openOf('follow')).toMatchObject([
      { key: 'bounce|g1@home.example', title: 'Your mail to gone@example.com came back.' },
    ]);
    expect(k.shown.map(({ notice }) => titleOf(notice))).toEqual(['Your mail to gone@example.com came back.']);
  });

  it('names only whom a mail couldn’t reach, when the report says so', async () => {
    sent({ to: [ANA, 'gone@example.com'], thread: 't4', text: 'Hello.', messageId: 'g2@home.example' });
    const report = came({
      from: 'mailer-daemon@home.example',
      thread: 't5',
      at: NOW + MINUTE,
      bounced: 'g2@home.example',
    });
    const data = { ...JSON.parse(String(getDb().prepare('SELECT data FROM inbox WHERE id = ?').get(report)?.data)) };
    getDb()
      .prepare('UPDATE inbox SET data = ? WHERE id = ?')
      .run(JSON.stringify({ ...data, bouncedTo: ['gone@example.com', 'else@example.com'] }), report);
    sent({ to: [ANA, 'bo@example.com'], thread: 't6', text: 'Hello.', messageId: 'g3@home.example' });
    came({ from: 'mailer-daemon@home.example', thread: 't7', at: NOW + MINUTE, bounced: 'g3@home.example' });
    const k = keeper(NOW + 2 * MINUTE);
    await k.pass();
    expect(openOf('follow').map(({ title }) => title)).toEqual([
      'Your mail to gone@example.com came back.',
      `Your mail to ${ANA}, bo@example.com came back.`,
    ]);
  });

  it('wakes nothing with initiative off', async () => {
    writeFileSync(configPath(), '[assistant]\non = true\n');
    sent({ to: [ANA], thread: 't2', text: 'Where?', messageId: 'q1@home.example' });
    expect(await keeper().pass()).not.toContain('sent:t2');
  });
});
