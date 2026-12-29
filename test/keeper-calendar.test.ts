import { chmodSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as apple from '../src/apple';
import { createDesk } from '../src/autonomy/desk';
import type { Json } from '../src/autonomy/digest';
import { fromSite } from '../src/autonomy/label';
import type { Occurrence } from '../src/calendar';
import { readConfig } from '../src/config';
import { agendaNow, isStill, openReminders } from '../src/keeper/agenda';
import { createKeeper, withFeatures } from '../src/keeper/keeper';
import { meets } from '../src/keeper/news';
import { weatherSource } from '../src/keeper/sources/weather';
import type { InboxItem, Keeper, NewItem } from '../src/keeper/types';
import { configPath } from '../src/paths';
import { parseInbox, startRunning } from '../src/store/assistant';
import { closeDb, getDb } from '../src/store/db';
import { imperial } from '../src/tools/location/units';
import { type FakeParts, fakeParts } from './fakes/keeper-parts';
import { realTempDir } from './helpers';

vi.mock('../src/apple', async (real) => {
  const all = await real<typeof apple>();
  return { ...all, readAgenda: vi.fn(all.readAgenda), openReminders: vi.fn(all.openReminders) };
});

/** The calendar, the reminders and the weather as the keeper looks at them, with stand-ins for the apps and the web. */

vi.stubEnv('TZ', 'Europe/Stockholm');
const SECOND = 1000;
const MINUTE = 60 * SECOND;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
/** A time of a day in December 2026, on this Mac's clock. */
const on = (day: number, hour = 0, minute = 0) => new Date(2026, 11, day, hour, minute);
const NOW = on(28, 12).getTime();

const visit = (over: Partial<Occurrence> = {}): Occurrence => {
  const start = over.start ?? on(29, 14);
  return {
    ...{ uid: 'D', calendar: 'Home', writable: true, title: 'Dentist', place: 'Kungsgatan 12', allDay: false },
    ...{ start, end: new Date(start.getTime() + HOUR), guests: [] },
    ...over,
  };
};

/** What the Calendar app has now. */
let calendar: Partial<apple.ReadAgenda> = {};
const has = (...events: Occurrence[]) => void (calendar = { events });
/** What the Reminders app has now. */
let reminders: apple.OpenReminder[] = [];
let keeper: Keeper | undefined;

beforeEach(() => {
  vi.stubEnv('TZ', 'Europe/Stockholm');
  vi.stubEnv('LANG', 'sv_SE.UTF-8');
  for (const [name, variable] of [
    ['data', 'QUAIL_DATA_DIR'],
    ['config', 'QUAIL_CONFIG_DIR'],
    ['state', 'QUAIL_STATE_DIR'],
  ])
    vi.stubEnv(variable, realTempDir(`sources-${name}`));
  vi.stubEnv('QUAIL_DB', join(realTempDir('sources'), 'quail.db'));
  calendar = {};
  reminders = [];
  vi.mocked(apple.readAgenda).mockImplementation(async () => ({
    ...{ events: [], moved: [], unreadable: [], lost: 0 },
    ...calendar,
  }));
  vi.mocked(apple.openReminders).mockImplementation(async () => reminders);
});
afterEach(async () => {
  await keeper?.stop();
  keeper = undefined;
  closeDb();
  vi.mocked(apple.readAgenda).mockReset();
  vi.mocked(apple.openReminders).mockReset();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

function settings(more = '[sources]\ncalendar = true') {
  mkdirSync(dirname(configPath()), { recursive: true });
  // What is above every table comes first.
  const [top, tables] = more.startsWith('[') ? ['', more] : [more, ''];
  writeFileSync(configPath(), `${top}\n[assistant]\non = true\n${tables}\n`);
}

/** A keeper with quail's own sources, which has made its first look. */
async function keep(more?: string, parts: FakeParts = fakeParts({ start: NOW })): Promise<FakeParts> {
  settings(more);
  startRunning(parts.now());
  await keepOn(parts);
  return parts;
}
async function keepOn(parts: FakeParts): Promise<void> {
  const config = readConfig(configPath());
  Object.assign(parts, { sources: withFeatures(config, parts).sources });
  keeper = createKeeper(config, parts);
  keeper.start();
  await parts.clock.advance(SECOND);
}

const rows = (source = 'calendar'): InboxItem[] =>
  getDb()
    .prepare('SELECT * FROM inbox WHERE source = ? ORDER BY id')
    .all(source)
    .map((row) => parseInbox(row) as InboxItem);
const kinds = (source?: string) => rows(source).map(({ kind, external }) => `${kind} ${external}`);
const sourceRow = (name = 'calendar') =>
  getDb().prepare('SELECT state, said, looked FROM sources WHERE name = ?').get(name);
const window = () => agendaNow({ from: 0, to: Number.MAX_SAFE_INTEGER });
const looksAt = (look: typeof apple.readAgenda | typeof apple.openReminders) => vi.mocked(look).mock.calls.length;

describe('the calendar', () => {
  it('is left alone while its switch is off', async () => {
    const parts = await keep('');
    await parts.clock.advance(11 * MINUTE);
    expect(looksAt(apple.readAgenda) + looksAt(apple.openReminders)).toBe(0);
    expect(sourceRow()).toBeUndefined();
  });

  it('fills the window at the first look, and reports nothing', async () => {
    has(visit(), visit({ uid: 'S', date: '2027-01-04', start: new Date(2027, 0, 4, 9) }));
    await keep();
    expect(rows()).toEqual([]);
    expect(window()).toMatchObject({
      looked: NOW,
      meetings: [
        { external: 'D', title: 'Dentist', start: on(29, 14).getTime(), accepted: true, people: [], free: false },
        { external: 'S/2027-01-04' },
      ],
    });
    const [range, limit] = vi.mocked(apple.readAgenda).mock.calls[0];
    expect(range).toEqual({ from: new Date(NOW), to: new Date(NOW + 60 * DAY) });
    expect(limit).toMatchObject({ guests: true });
  });

  it('says on the page when quail last looked', async () => {
    has(visit());
    const parts = await keep();
    vi.useFakeTimers({ toFake: ['Date'], now: parts.now() + 2 * MINUTE });
    const view = createDesk(
      readConfig(configPath()),
      () => {},
      () => 'working',
    ).view();
    vi.useRealTimers();
    expect(view.status).toBe('Working. Quail last looked at your calendar 2 minutes ago.');
  });

  it('is looked at every 5 minutes, and a change is a row that anybody may have written', async () => {
    has(visit());
    const parts = await keep();
    has(visit({ start: on(29, 15) }));
    await parts.clock.advance(5 * MINUTE - 2 * SECOND);
    expect(looksAt(apple.readAgenda)).toBe(1);
    await parts.clock.advance(2 * SECOND);
    expect(looksAt(apple.readAgenda)).toBe(2);
    expect(rows()).toMatchObject([
      {
        ...{ kind: 'event.changed', external: 'D', title: 'Dentist', at: NOW + 5 * MINUTE },
        data: { start: '2026-12-29 15:00:00', was: { start: on(29, 14).getTime() } },
        label: { writers: ['unknown'], holds: { calendar: [] } },
      },
    ]);
    expect(rows()[0].who).toBeUndefined();
  });

  it('knows after a pause and in another quail what it saw before', async () => {
    has(visit(), visit({ uid: 'E', start: on(30, 9) }));
    const parts = await keep();
    const [before] = window()?.meetings ?? [];
    await keeper?.stop();
    parts.shifted += DAY / 2;
    has(visit());
    await keepOn(parts);
    expect(kinds()).toEqual(['event.gone E', 'event.soon D']);
    expect(window()?.meetings).toEqual([before]);
    const about = { events: [{ external: 'E', rev: null }] };
    expect(isStill(about, new Map(window()?.meetings.map((m) => [m.external, m])))).toBe(true);
  });

  it('is looked at when an event becomes soon, and says so of one that is still there', async () => {
    has(visit({ start: on(28, 13, 12) }), visit({ uid: 'E', start: on(28, 13, 13) }));
    const parts = await keep();
    await parts.clock.advance(5 * MINUTE);
    has(visit({ start: on(28, 13, 12) }));
    await parts.clock.advance(7 * MINUTE);
    expect(rows().map(({ kind, external, at }) => [kind, external, at])).toEqual([
      ['event.gone', 'E', NOW + 10 * MINUTE],
      ['event.soon', 'D', on(28, 12, 12).getTime()],
    ]);
    expect(looksAt(apple.readAgenda)).toBe(4);
  });

  it('is never looked at more than once a minute by itself', async () => {
    has(
      ...Array.from({ length: 60 }, (_, i) =>
        visit({ uid: `${i}`, start: new Date(NOW + HOUR + (i + 1) * 5 * SECOND) }),
      ),
    );
    const parts = await keep();
    await parts.clock.advance(5 * MINUTE);
    expect(looksAt(apple.readAgenda)).toBe(6);
    expect(new Set(kinds()).size).toBe(60);
  });

  it('is looked at at once after a sleep, and once more when that comes during a look', async () => {
    has(visit());
    const parts = await keep();
    keeper?.poke('woke');
    await parts.clock.advance(0);
    expect(looksAt(apple.readAgenda)).toBe(2);

    let answer = () => {};
    vi.mocked(apple.readAgenda).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          answer = () => resolve({ events: [visit()], moved: [], unreadable: [], lost: 0 });
        }),
    );
    keeper?.poke('woke');
    await parts.clock.advance(0);
    keeper?.poke('woke');
    keeper?.poke('woke');
    await parts.clock.advance(11 * MINUTE);
    expect(looksAt(apple.readAgenda)).toBe(3);
    answer();
    await parts.clock.advance(SECOND);
    expect(looksAt(apple.readAgenda)).toBe(4);
  });

  it.each([
    ['breaks off', () => new Error('off')],
    ['answers all the same', () => undefined],
  ])('is left alone from the moment it is switched off in the middle of a look that %s', async (_, failure) => {
    has(visit());
    const parts = await keep();
    let signal: AbortSignal | undefined;
    vi.mocked(apple.readAgenda).mockImplementationOnce((_range, limit) => {
      signal = limit.signal;
      return new Promise((resolve, reject) =>
        signal?.addEventListener('abort', () => {
          const e = failure();
          if (e) reject(e);
          else resolve({ events: [], moved: [], unreadable: [], lost: 0 });
        }),
      );
    });
    await parts.clock.advance(5 * MINUTE);
    settings('');
    await parts.clock.advance(11 * MINUTE);
    expect(signal?.aborted).toBe(true);
    expect(looksAt(apple.readAgenda)).toBe(2);
    expect(parts.logged).toEqual([]);
    expect(rows()).toEqual([]);
    expect(window()).toBeUndefined();
  });
});

describe('what is no news', () => {
  it('is an event that only came into the 60 days', async () => {
    const [last, next] = [visit(), visit({ uid: 'S', date: '2027-02-26', start: new Date(NOW + 60 * DAY + MINUTE) })];
    has(last);
    const parts = await keep();
    has(last, next);
    await parts.clock.advance(5 * MINUTE);
    expect(kinds()).toEqual([]);
    expect(window()?.meetings).toHaveLength(2);
    has(last, next, visit({ uid: 'N', start: new Date(NOW + 60 * DAY - MINUTE) }));
    await parts.clock.advance(5 * MINUTE);
    expect(kinds()).toEqual(['event.new N']);
  });

  it('is one that a clock set back brings, or takes out', async () => {
    const over = visit({ uid: 'O', start: on(28, 10), end: on(28, 11) });
    const far = visit({ uid: 'F', start: new Date(NOW + 60 * DAY - HOUR) });
    has(visit(), far);
    const parts = await keep();
    parts.shifted -= 2 * HOUR;
    has(visit(), over);
    keeper?.poke('woke');
    await parts.clock.advance(MINUTE);
    expect(kinds()).toEqual([]);
  });

  it('is what other names and midnights make of the same events in another time zone', async () => {
    const day = visit({ uid: 'A', allDay: true, start: on(30), end: on(31) });
    has(day, visit({ uid: 'S', date: '2026-12-31', start: on(31, 1) }));
    const parts = await keep();
    vi.stubEnv('TZ', 'America/New_York');
    has(
      { ...day, start: new Date(2026, 11, 30), end: new Date(2026, 11, 31) },
      visit({ uid: 'S', date: '2026-12-30', start: new Date(2026, 11, 30, 19) }),
    );
    await parts.clock.advance(5 * MINUTE);
    expect(kinds()).toEqual([]);
    has(day);
    await parts.clock.advance(5 * MINUTE);
    expect(kinds()).toContain('event.gone S/2026-12-30');
  });

  it('is one missing while another couldn’t be read for the first time, and the page says what is left out', async () => {
    const standup = visit({ uid: 'S', date: '2026-12-30', title: 'Standup', start: on(30, 9) });
    has(visit(), standup);
    const parts = await keep();
    calendar = { events: [standup], lost: 1 };
    await parts.clock.advance(5 * MINUTE);
    expect(kinds()).toEqual([]);
    expect(sourceRow()).toMatchObject({
      state: 'limited',
      said: "Quail can't read 1 event in your calendar, so it may miss some. The Calendar app shows them all.",
    });
    expect(parts.notices).toEqual([]);

    // It stays unreadable, so what goes from here on is another.
    calendar = { events: [], lost: 1 };
    await parts.clock.advance(5 * MINUTE);
    expect(kinds()).toEqual(['event.gone S/2026-12-30']);

    // Now quail can read them all, and the first isn't among them.
    has();
    await parts.clock.advance(5 * MINUTE);
    expect(kinds()).toEqual(['event.gone S/2026-12-30', 'event.gone D']);
  });

  it('is a series whose rule quail can’t read any more', async () => {
    has(visit({ uid: 'S', date: '2026-12-30', title: 'Standup' }), visit());
    const parts = await keep();
    calendar = { events: [], unreadable: [visit({ title: 'Standup' })] };
    await parts.clock.advance(5 * MINUTE);
    expect(kinds()).toEqual(['event.gone D']);
    expect(sourceRow()).toMatchObject({ state: 'limited' });
    // The rule stays unreadable, and its date is still held.
    await parts.clock.advance(5 * MINUTE);
    expect(kinds()).toEqual(['event.gone D']);
    expect(window()?.meetings).toMatchObject([{ external: 'S/2026-12-30' }]);
    has();
    await parts.clock.advance(5 * MINUTE);
    expect(kinds()).toEqual(['event.gone D', 'event.gone S/2026-12-30']);
    expect(sourceRow()).toMatchObject({ state: 'ok', said: null });
  });

  it('is held no longer than what it was held for, while something else can’t be read all along', async () => {
    const standup = visit({ uid: 'S', date: '2026-12-30', title: 'Standup' });
    calendar = { events: [visit(), standup], lost: 1 };
    const parts = await keep();
    // The rule of Standup, and then one event more than ever.
    calendar = { events: [visit()], lost: 1, unreadable: [visit({ title: 'Standup' })] };
    await parts.clock.advance(10 * MINUTE);
    expect(kinds()).toEqual([]);
    calendar = { events: [visit()], lost: 1 };
    await parts.clock.advance(5 * MINUTE);
    expect(kinds()).toEqual(['event.gone S/2026-12-30']);
    calendar = { events: [], lost: 2 };
    await parts.clock.advance(10 * MINUTE);
    expect(kinds()).toHaveLength(1);
    expect(window()?.meetings).toMatchObject([{ external: 'D' }]);
    calendar = { events: [], lost: 1 };
    await parts.clock.advance(5 * MINUTE);
    expect(kinds()).toEqual(['event.gone S/2026-12-30', 'event.gone D']);
    expect(window()?.meetings).toEqual([]);
  });

  it('is held for an event more, and not for a series with its title that never could be read', async () => {
    calendar = { events: [visit()], unreadable: [visit({ title: 'Dentist' })] };
    const parts = await keep();
    calendar = { events: [], unreadable: [visit({ title: 'Dentist' })], lost: 1 };
    await parts.clock.advance(5 * MINUTE);
    expect(kinds()).toEqual([]);
    calendar = { events: [], unreadable: [visit({ title: 'Dentist' })] };
    await parts.clock.advance(5 * MINUTE);
    expect(kinds()).toEqual(['event.gone D']);
  });

  it('isn’t an event that goes while a series with its title is as unreadable as it always was', async () => {
    const standup = visit({ uid: 'X', title: 'Standup' });
    calendar = { events: [visit(), standup], unreadable: [visit({ title: 'Standup' })] };
    const parts = await keep();
    calendar = { events: [visit()], unreadable: [visit({ title: 'Standup' })] };
    await parts.clock.advance(5 * MINUTE);
    expect(kinds()).toEqual(['event.gone X']);
    expect(window()?.meetings).toMatchObject([{ external: 'D' }]);
  });
});

describe('who comes to an event', () => {
  const guests: Occurrence['guests'] = [
    { email: 'zoe@example.com', status: 'unknown' },
    { email: 'me@example.com', status: 'accepted' },
    { email: 'ana@example.com', status: 'declined' },
  ];
  const found = () => window()?.meetings.map(({ accepted, people }) => ({ accepted, people }));
  const withMail = '[sources]\ncalendar = true\n[mail]\naddress = "Me@Example.com"\nuser = "me@work.example"';

  it('is told by the addresses of the owner’s mail, and in one order whatever Calendar’s is', async () => {
    has(visit({ guests }), visit({ uid: 'E', guests: [{ email: 'me@work.example', status: 'declined' }] }));
    const parts = await keep(withMail);
    expect(found()).toEqual([
      { accepted: true, people: ['ana@example.com', 'zoe@example.com'] },
      { accepted: false, people: [] },
    ]);
    has(visit({ guests: guests?.toReversed() }), visit({ uid: 'E', guests: [guests![0]] }));
    await parts.clock.advance(5 * MINUTE);
    expect(kinds()).toEqual(['event.changed E']);
  });

  it('is no news when Calendar couldn’t say it at the first look', async () => {
    has(visit({ guests: undefined }));
    const parts = await keep(withMail);
    expect(found()).toEqual([{}]);
    await keeper?.stop();
    has(visit({ guests }));
    await keepOn(parts);
    expect(kinds()).toEqual([]);
    expect(found()).toEqual([{ accepted: true, people: ['ana@example.com', 'zoe@example.com'] }]);
  });

  it('is no news when the owner sets up their mail later, but an event that moved then is', async () => {
    has(visit({ guests }), visit({ uid: 'E', guests }));
    const parts = await keep();
    const [before] = window()?.meetings ?? [];
    settings(withMail);
    has(visit({ guests }), visit({ uid: 'E', guests, start: on(30, 9) }));
    await parts.clock.advance(5 * MINUTE);
    expect(kinds()).toEqual(['event.changed E']);
    const known = { accepted: true, people: ['ana@example.com', 'zoe@example.com'] };
    expect(found()).toEqual([known, known]);
    expect(window()?.meetings[0].rev).toBe(before.rev);
    await parts.clock.advance(5 * MINUTE);
    expect(kinds()).toEqual(['event.changed E']);
  });

  it('is news when the owner declines beside a guest without an address, and ends what was said before', async () => {
    const invited = (status: 'unknown' | 'declined') =>
      visit({ guests: [{ email: 'me@example.com', status }, { email: '', status: 'unknown' }, guests![2]] });
    has(invited('unknown'));
    const parts = await keep(withMail);
    const [{ rev }] = window()?.meetings ?? [];
    has(invited('declined'));
    await parts.clock.advance(5 * MINUTE);
    expect(kinds()).toEqual(['event.changed D']);
    expect(found()).toEqual([{ accepted: false }]);
    const now = new Map(window()?.meetings.map((m) => [m.external, m]));
    expect(isStill({ events: [{ external: 'D', rev }] }, now)).toBe(false);
  });

  it('isn’t known without them, in a calendar of somebody else’s, or for a guest without an address', async () => {
    has(visit({ guests }), visit({ uid: 'E', writable: false }));
    await keep();
    expect(found()).toEqual([{ people: ['ana@example.com', 'me@example.com', 'zoe@example.com'] }, { people: [] }]);
    await keeper?.stop();
    has(visit({ uid: 'N', guests: [guests![1], { email: '', status: 'unknown' }] }));
    await keep(withMail, fakeParts({ start: NOW + MINUTE }));
    expect(found()).toEqual([{ accepted: true }]);
  });
});

describe('a calendar that can’t be read', () => {
  const failing = (stderr: string) =>
    Object.assign(new Error('Command failed: osascript -e the whole script'), { stderr });

  it('says which permission is missing, tells the owner once, and goes on when it is there', async () => {
    has(visit());
    const refusal = failing('execution error: Not authorized to send Apple events to Calendar. (-1743)');
    vi.mocked(apple.readAgenda).mockRejectedValueOnce(refusal).mockRejectedValueOnce(refusal);
    const parts = await keep();
    expect(sourceRow()).toMatchObject({
      state: 'denied',
      said: "macOS doesn't let quail read Calendar. Allow it in System Settings → Privacy & Security → Automation, and under Calendars there too.",
    });
    expect(window()).toBeUndefined();
    await parts.clock.advance(MINUTE);
    expect(parts.notices).toEqual([{ what: 'source', source: 'calendar' }]);
    expect(sourceRow()).toMatchObject({ state: 'ok', said: null });
    expect(window()?.meetings).toHaveLength(1);
  });

  it('keeps the last window when it was slow once, and says so when it goes on', async () => {
    has(visit());
    const parts = await keep();
    const late = Object.assign(new Error('Command failed: osascript -e the whole script'), { killed: true });
    vi.mocked(apple.readAgenda).mockRejectedValue(late);
    await parts.clock.advance(5 * MINUTE + 2 * SECOND);
    expect(window()?.meetings).toHaveLength(1);
    expect(parts.logged).toEqual(["The source calendar broke off: Calendar didn't answer in time."]);
    await parts.clock.advance(MINUTE);
    expect(sourceRow()).toMatchObject({
      state: 'failed',
      said: "Quail tries again every 5 minutes. The last time it said: Calendar didn't answer in time.",
    });
    expect(window()).toBeUndefined();
    expect(rows()).toEqual([]);
  });

  it('never shows the script, which is what osascript’s own error begins with', async () => {
    const real = await vi.importActual<typeof apple>('../src/apple');
    const folder = realTempDir('sources-osascript');
    const osascript = join(folder, 'osascript');
    writeFileSync(
      osascript,
      '#!/bin/sh\necho "12:34: execution error: Calendar got an error: odd. (-10000)" >&2\nexit 1',
    );
    chmodSync(osascript, 0o755);
    vi.stubEnv('QUAIL_OSASCRIPT_BIN', osascript);
    vi.mocked(apple.readAgenda).mockImplementation(real.readAgenda);
    const parts = await keep();
    await vi.waitFor(() => expect(parts.logged).toHaveLength(1), 10_000);
    expect(parts.logged).toEqual([
      'The source calendar broke off: Calendar error: Calendar got an error: odd. (-10000)',
    ]);
  });
});

describe('a wait for a change', () => {
  it('is met by an event that changed or is gone, and not by one that is only soon', () => {
    const item = { source: 'calendar', external: 'D', kind: 'event.changed' } as InboxItem;
    const match = { is: 'changed', source: 'calendar', external: 'D' } as const;
    expect(meets(match, item)).toBe(true);
    expect(meets(match, { ...item, kind: 'event.gone' })).toBe(true);
    expect(meets(match, { ...item, kind: 'event.soon' })).toBe(false);
  });
});

describe('the reminders', () => {
  const ON = '[sources]\nreminders = true';
  const milk: apple.OpenReminder = { id: 'r1', title: 'Milk', list: 'Groceries', notes: '' };
  const rent: apple.OpenReminder = { id: 'r2', title: 'Rent', list: 'Home', due: on(31, 9), notes: 'quail://effect/1' };

  it('are kept whole, and what changed is a row', async () => {
    reminders = [rent, milk];
    const parts = await keep(ON);
    expect(rows('reminders')).toEqual([]);
    expect(openReminders()).toEqual([
      { external: 'r2', title: 'Rent', due: on(31, 9).getTime() },
      { external: 'r1', title: 'Milk' },
    ]);
    reminders = [
      { ...rent, due: on(31, 10) },
      { ...milk, id: 'r3', title: 'Bread' },
    ];
    await parts.clock.advance(5 * MINUTE);
    expect(kinds('reminders')).toEqual(['reminder.changed r2', 'reminder.new r3', 'reminder.gone r1']);
    expect(rows('reminders')[0]).toMatchObject({
      data: { due: '2026-12-31 10:00:00' },
      label: { writers: ['unknown'], holds: { calendar: [] } },
    });
    expect(looksAt(apple.readAgenda)).toBe(0);
  });

  it('say which permission is missing', async () => {
    const refusal = Object.assign(new Error('no'), { stderr: 'execution error: Not authorized. (-1743)' });
    vi.mocked(apple.openReminders).mockRejectedValue(refusal);
    await keep(ON);
    expect(sourceRow('reminders')).toMatchObject({
      state: 'denied',
      said: "macOS doesn't let quail read Reminders. Allow it in System Settings → Privacy & Security → Automation.",
    });
    expect(openReminders()).toEqual([]);
  });
});

describe('the weather', () => {
  const HERE = 'location = "Stockholm"';
  const days = ['2026-12-28', '2026-12-29'];
  /** The forecast that is fetched next: a WMO code for each day, or why there is none. */
  let codes: number[] = [];
  let asked: string[] = [];
  /** The towns the map was asked for. */
  let towns: (string | null)[] = [];
  let broken: (() => Response) | undefined;

  const forecast = () => {
    const hours = days.flatMap((date, i) =>
      Array.from({ length: 24 }, (_, hour) => ({ at: `${date}T${String(hour).padStart(2, '0')}:00`, code: codes[i] })),
    );
    return {
      timezone: 'Europe/Stockholm',
      utc_offset_seconds: 3600,
      hourly: {
        time: hours.map(({ at }) => at),
        temperature_2m: hours.map(() => -1.4),
        weather_code: hours.map(({ code }) => code),
        precipitation_probability: hours.map(() => 80),
        is_day: hours.map(() => 1),
      },
    };
  };

  beforeEach(() => {
    [codes, asked, towns, broken] = [[71, 3], [], [], undefined];
    vi.stubGlobal('fetch', async (url: string) => {
      asked.push(new URL(url).host);
      if (broken) return broken();
      if (!url.includes('nominatim')) return Response.json(forecast());
      towns.push(new URL(url).searchParams.get('q'));
      return Response.json([{ lat: '59.33', lon: '18.07', display_name: 'Stockholm, Sverige' }]);
    });
  });

  it('asks nobody where the owner is while no location is set, and begins once one is', async () => {
    const parts = await keep('');
    await parts.clock.advance(11 * MINUTE);
    expect(asked).toEqual([]);
    expect(rows('weather')).toEqual([]);
    expect(sourceRow('weather')).toMatchObject({
      state: 'limited',
      said: 'Set location to your town for the weather.',
      looked: null,
    });
    expect(parts.notices).toEqual([]);
    settings(HERE);
    await parts.clock.advance(5 * MINUTE + SECOND);
    expect(kinds('weather')).toEqual(['weather.forecast 2026-12-28', 'weather.forecast 2026-12-29']);
    expect(sourceRow('weather')).toMatchObject({ state: 'ok', said: null });
  });

  it('follows the owner to another town, and says so when they take it out', async () => {
    const parts = await keep('location = "Oslo"');
    await parts.clock.advance(11 * MINUTE);
    expect(towns).toEqual(['Oslo']);
    codes = [95, 95];
    settings('location = "Tokyo"');
    await parts.clock.advance(5 * MINUTE + SECOND);
    expect(towns).toEqual(['Oslo', 'Tokyo']);
    expect(rows('weather')).toHaveLength(4);
    settings('');
    await parts.clock.advance(5 * MINUTE + SECOND);
    expect(sourceRow('weather')).toMatchObject({ state: 'limited' });
    settings('location = "Tokyo"');
    await parts.clock.advance(5 * MINUTE + SECOND);
    expect(sourceRow('weather')).toMatchObject({ state: 'ok', said: null });
    expect(asked).toHaveLength(4);
  });

  it('is asked for again once 3 hours have passed in a sleep, or the clock was set back', async () => {
    const parts = await keep(HERE);
    const forecasts = () => asked.filter((host) => host === 'api.open-meteo.com').length;
    const sleep = async (ms: number) => {
      parts.shifted += ms;
      keeper?.poke('woke');
      await parts.clock.advance(SECOND);
    };
    await sleep(2 * HOUR);
    expect(forecasts()).toBe(1);
    await sleep(HOUR);
    expect(forecasts()).toBe(2);
    await sleep(-DAY);
    expect(forecasts()).toBe(3);
  });

  /** The source without a keeper, whose clock would tick through all those hours. */
  function alone(cursor?: Json) {
    settings(HERE);
    const { clock, ...parts } = fakeParts({ start: NOW });
    const looks: { items: readonly NewItem[]; cursor?: Json }[] = [];
    const stop = new AbortController();
    const ended = weatherSource(readConfig(configPath()), parts).open({
      ...{ cursor, signal: stop.signal, health: () => {} },
      write: (items, now) => void looks.push({ items, cursor: now }),
    });
    const look = async (nth: number) => {
      await vi.waitFor(() => expect(looks).toHaveLength(nth));
      return looks[nth - 1];
    };
    return { clock, looks, look, stop, ended };
  }

  it('has a row for each day whose hours are others than before, every 3 hours', async () => {
    const { clock, looks, look, stop, ended } = alone();
    const [first, second, ...more] = (await look(1)).items;
    expect(more).toEqual([]);
    expect(first).toMatchObject({
      ...{ external: '2026-12-28', rev: String(NOW), at: NOW, title: 'The weather on Monday 28 December 2026' },
      label: fromSite('open-meteo.com'),
    });
    expect(second.external).toBe('2026-12-29');
    const { hours, unit } = first.data as { hours: unknown[]; unit: string };
    expect(unit).toBe(imperial() ? '°F' : '°C');
    expect(hours).toHaveLength(24);
    expect(hours[15]).toEqual({ hour: 15, temp: -1, code: 71, rain: 80, day: true });
    // It says where the owner is, and the row is labelled as anybody's to see.
    expect(JSON.stringify(first)).not.toMatch(/Stockholm|59\.33/);

    await clock.advance(3 * HOUR - 1);
    expect(looks).toHaveLength(1);
    await clock.advance(1);
    expect((await look(2)).items).toEqual([]);
    codes = [71, 95];
    await clock.advance(3 * HOUR);
    const { items, cursor } = await look(3);
    expect(items).toMatchObject([{ external: '2026-12-29', rev: String(NOW + 6 * HOUR) }]);

    stop.abort();
    await ended;
    await clock.advance(DAY);
    expect(asked.filter((host) => host === 'api.open-meteo.com')).toHaveLength(3);

    const again = alone(cursor);
    expect((await again.look(1)).items).toEqual([]);
    again.stop.abort();
  });

  it.each<[string, () => Response, string]>([
    ['the service is down', () => new Response('', { status: 503 }), 'nominatim.openstreetmap.org: HTTP 503.'],
    ['the forecast has no hours', () => Response.json([{ lat: '1', lon: '2' }]), 'open-meteo.com sent no hours.'],
  ])('is offline and no notification when %s', async (_, reply, why) => {
    broken = reply;
    // Another town each time: a place that was found is kept for a while.
    const parts = await keep(`location = "${why}"`);
    await parts.clock.advance(11 * MINUTE);
    expect(sourceRow('weather')).toMatchObject({ state: 'offline', said: `Quail couldn't get the weather: ${why}` });
    expect(parts.notices).toEqual([]);
    expect(rows('weather')).toEqual([]);
    broken = undefined;
    await parts.clock.advance(5 * MINUTE);
    expect(rows('weather')).toHaveLength(2);
    expect(sourceRow('weather')).toMatchObject({ state: 'ok', said: null });
  });
});
