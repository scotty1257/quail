import { z } from 'zod';
import type { Json } from '../autonomy/digest';
import { type Guest, stampOf } from '../calendar';
import { readConfig } from '../config';
import { configPath } from '../paths';
import { parseSource } from '../store/assistant';
import { getDb } from '../store/db';
import type { NewItem } from './types';

/**
 * The owner's events and open reminders as quail last saw them, and what differs between two looks (3.1 of
 * docs/superpowers/specs/2026-12-27-assistant/spec-initiative.md). The rows of the inbox say what changed. What is, a
 * source keeps whole in its cursor, and whoever needs it reads it here. Nothing in this file asks an app.
 */

export type { Guest } from '../calendar';
export { type About, isStill } from '../store/nudges';

export interface Meeting {
  /** The event's uid; for a date of a series `<uid>/<YYYY-MM-DD>`, its own date also when it was moved. */
  external: string;
  /** The look that saw it as it is now. Another look that sees a change gives another one, also back to what it was. */
  rev: string;
  title: string;
  place: string;
  start: number;
  end: number;
  allDay: boolean;
  /**
   * The owner made it or said yes to it. False: they said no. undefined: they haven't answered, or this reader can't
   * tell. Only `true` may interrupt, wake the owner or be sent to the map.
   */
  accepted: boolean | undefined;
  /** The organiser's address, when the calendar gives one. */
  organiser?: string;
  /** The guests' addresses but the owner's. undefined: this reader can't tell. */
  people?: readonly string[];
  /**
   * The look couldn't read who is invited, so it knows neither `people` nor `accepted`. Without this they are undefined
   * for another reason: the owner hasn't answered, or a guest has no address.
   */
  guestsUnread?: boolean;
  /** Shown as free: it takes no time. */
  free: boolean;
  /**
   * The uid Calendar keeps a changed date of a series under, when it isn't the series' own (Occurrence.ownUid): what a
   * receipt of quail's names it by. No change in itself: what the event says is the same.
   */
  ownUid?: string;
}

/** A row of the inbox that has no label yet: the source knows whose words it holds. */
type Row = Omit<NewItem, 'label'>;

/** What a source keeps has a name that stays, and the look that saw it as it is. */
interface Kept {
  external: string;
  rev: string;
}

/** One thing that differs between two looks. Without `now` it is gone, without `was` it is new. */
interface Change<T> {
  what: 'new' | 'changed' | 'gone';
  now?: T;
  was?: T;
}

/** Compares two looks by the names. `asBefore` gives what to keep of a thing that didn't change, or undefined. */
function compare<T extends Kept>(
  was: readonly T[],
  seen: readonly T[],
  asBefore: (old: T, now: T) => T | undefined,
): { all: T[]; changes: Change<T>[] } {
  const before = new Map(was.map((one) => [one.external, one]));
  const changes: Change<T>[] = [];
  const all = seen.map((now) => {
    const old = before.get(now.external);
    before.delete(now.external);
    const same = old && asBefore(old, now);
    if (!same) changes.push({ what: old ? 'changed' : 'new', now, was: old });
    return same ?? now;
  });
  for (const old of before.values()) changes.push({ what: 'gone', was: old });
  return { all, changes };
}

const said = ({ title, place, start, end, allDay, accepted, free, people, guestsUnread }: Meeting): string =>
  JSON.stringify([title, place, start, end, allDay, accepted ?? null, free, people ?? null, guestsUnread ?? false]);

/**
 * The meeting when it says what it said before, with the look that first saw it so. Guests that only one of the two
 * looks could read are no change, and are kept: an app that is slow for once would otherwise have quail say again what
 * it has said.
 */
function sameMeeting(old: Meeting, now: Meeting): Meeting | undefined {
  const { accepted, people, guestsUnread } = now.guestsUnread ? old : now;
  const guests = { accepted, people, guestsUnread };
  const known = { ...now, ...guests };
  const before = old.guestsUnread ? { ...old, ...guests } : old;
  return said(before) === said(known) ? { ...known, rev: old.rev } : undefined;
}

/** Behind the second and later names of events that share one (namesOf). "#1" belongs to the name itself. */
const NUMBER = /#(?!1$)\d+$/;
const sharedName = (external: string): string => external.replace(NUMBER, '');

/** The first of a name and its numbered ones that isn't taken. */
function freeName(shared: string, taken: readonly string[]): string {
  let name = shared;
  for (let nth = 2; taken.includes(name); nth++) name = `${shared}#${nth}`;
  return name;
}

/**
 * How little an event looks like what another has become: the smallest is the best guess. One that is over is the last
 * to have moved, and a title tells more than a time. Copies of one event in two calendars may differ in the owner's
 * answer alone. One whose guests can't be read is rather taken for a copy they didn't say yes to.
 */
const unlike = (old: Meeting, now: Meeting, from: number): number[] => [
  Number(old.end <= from),
  Number(old.title !== now.title),
  Math.abs(old.start - now.start),
  Number(now.guestsUnread ? old.accepted === true : old.accepted !== now.accepted),
];

function byParts(a: readonly number[], b: readonly number[]): number {
  const at = a.findIndex((part, i) => part !== b[i]);
  return at < 0 ? 0 : a[at] - b[at];
}

/** The lasting name of each event of `seen`, all of which share one: first of those that didn't change, then by guess. */
function lastingNames(shared: string, was: readonly Meeting[], seen: readonly Meeting[], from: number) {
  const left = [...was];
  const names = new Map<Meeting, string>();
  const nameEach = (find: (now: Meeting) => Meeting | undefined) => {
    for (const now of seen) {
      const old = names.has(now) ? undefined : find(now);
      if (!old) continue;
      names.set(now, old.external);
      left.splice(left.indexOf(old), 1);
    }
  };
  const likest = (now: Meeting, among: readonly Meeting[]): Meeting | undefined =>
    among.toSorted((a, b) => byParts(unlike(a, now, from), unlike(b, now, from)))[0];
  // What is the same in all goes first: one with unread guests is also the same as any that differs only in those.
  nameEach((now) => left.find((old) => said(old) === said(now)));
  nameEach((now) =>
    likest(
      now,
      left.filter((old) => sameMeeting(old, now)),
    ),
  );
  nameEach((now) => likest(now, left));
  for (const now of seen) if (!names.has(now)) names.set(now, freeName(shared, [...names.values()]));
  return names;
}

/**
 * `seen` with the names the same events had in the last look. A name with a number goes by the order of the list, so it
 * can pass to another event when one of them is over or moves. Where a name has a number in either look, its events are
 * therefore told apart by what they say, and one keeps the name it had.
 */
function withLastingNames(was: readonly Meeting[], seen: readonly Meeting[], from: number): Meeting[] {
  const numbered = [...was, ...seen].filter(({ external }) => NUMBER.test(external));
  const names = new Map<Meeting, string>();
  for (const shared of new Set(numbered.map(({ external }) => sharedName(external)))) {
    const isOne = ({ external }: Meeting) => sharedName(external) === shared;
    for (const [now, name] of lastingNames(shared, was.filter(isOne), seen.filter(isOne), from)) names.set(now, name);
  }
  return seen.map((now) => ({ ...now, external: names.get(now) ?? now.external }));
}

/** A time in the form of quail's own records, by which a change is compared with what a receipt says. */
const stamp = (at: number): string => stampOf(new Date(at));

/**
 * What this look gives: the rows that say how the window differs from the last one, and the window to keep. `seen` has
 * no rev yet. `looked` is the time of the look, and the rev of all it saw change. `from`: events that only fell out of
 * the window behind it are not gone. The source adds each row's label.
 */
export function agendaDiff(
  was: readonly Meeting[],
  seen: readonly Omit<Meeting, 'rev'>[],
  looked: number,
  from: number,
): { window: Meeting[]; rows: Row[] } {
  const rev = String(looked);
  const named = withLastingNames(
    was,
    seen.map((m) => ({ ...m, rev })),
    from,
  );
  const { all, changes } = compare(was, named, sameMeeting);
  const rows = changes
    .filter(({ now, was: old }) => now || (old && old.end > from))
    .map(({ what, now, was: old }): Row => {
      const { external, title } = (now ?? old) as Meeting;
      const data = { now: now ?? null, was: old ?? null, ...(now && { start: stamp(now.start) }) };
      return {
        ...{ source: 'calendar', external, rev, kind: `event.${what}`, at: looked, title },
        data: data as unknown as Json,
      };
    });
  return { window: all, rows };
}

/**
 * Whether the owner made an event or said yes to it, for the reader that has no organiser. `guests` undefined: they
 * couldn't be read. `writable`: false for a calendar they only subscribe to. What isn't sure is undefined.
 */
export function acceptedOf(
  guests: readonly Guest[] | undefined,
  own: readonly string[],
  writable: boolean,
): boolean | undefined {
  if (!guests || !writable) return undefined;
  if (!guests.length) return true;
  const status = guests.find((g) => own.includes(g.email.toLowerCase()))?.status;
  return status === 'accepted' ? true : status === 'declined' ? false : undefined;
}

const HOUR_MS = 3_600_000;
/** What lasts longer is a day out or a conference, where nobody waits to speak until it is over. */
const LONGEST_MEETING_MS = 4 * HOUR_MS;

/** Whether the owner is in a meeting: with others, or as far as this reader can tell. */
export const isBusyAt = (meetings: readonly Meeting[], now: number): boolean =>
  meetings.some(
    ({ accepted, allDay, free, people, start, end }) =>
      accepted === true &&
      !(allDay || free || people?.length === 0) &&
      end - start <= LONGEST_MEETING_MS &&
      start <= now &&
      now < end,
  );

/** When on the evening before an event is told: the hour. */
const EVENING = 18;

/** When an event is soon. One that lasts all day begins at midnight, so an hour before that is of no use. */
function soonTimes({ start, allDay }: Meeting): { soon: string; at: number }[] {
  const day = new Date(start);
  const evening = new Date(day.getFullYear(), day.getMonth(), day.getDate() - 1, EVENING).getTime();
  if (allDay) return [{ soon: 'evening', at: evening }];
  return [
    { soon: 'evening', at: evening },
    { soon: 'hour', at: start - HOUR_MS },
    { soon: 'quarter', at: start - HOUR_MS / 4 },
  ];
}

/**
 * The rows for the events that became soon after one moment and up to another, each with the time it was meant for: after
 * a sleep that can be long ago, and whether it still helps is for the reader. An event that has another start is soon
 * again. Its rev isn't that of the change, or the inbox would take the two for one.
 */
export function soonRows(window: readonly Meeting[], after: number, upTo: number): Row[] {
  return window
    .filter(({ end }) => end > upTo)
    .flatMap((m) => soonTimes(m).map((time) => ({ m, ...time })))
    .filter(({ at }) => at > after && at <= upTo)
    .map(({ m, soon, at }): Row => {
      const data = { now: m, was: null, start: stamp(m.start), soon };
      return {
        ...{ source: 'calendar', external: m.external, rev: `${m.rev}|${soon}`, kind: 'event.soon', at },
        ...{ title: m.title, data: data as unknown as Json },
      };
    });
}

/** When the next event becomes soon. */
export function nextSoon(window: readonly Meeting[], after: number): number | undefined {
  const times = window.flatMap((m) => soonTimes(m).map(({ at }) => at)).filter((at) => at > after);
  return times.length ? Math.min(...times) : undefined;
}

/** An open reminder as the source keeps it. */
export interface Reminder extends Kept {
  title: string;
  list: string;
  due?: number;
}

const sameReminder = (old: Reminder, now: Reminder): Reminder | undefined =>
  old.title === now.title && old.list === now.list && old.due === now.due ? old : undefined;

/** The same for the open reminders. One that is gone was ticked off or deleted: only the open ones are asked for. */
export function remindersDiff(
  was: readonly Reminder[],
  seen: readonly Omit<Reminder, 'rev'>[],
  looked: number,
): { open: Reminder[]; rows: Row[] } {
  const rev = String(looked);
  const { all, changes } = compare(
    was,
    seen.map((r) => ({ ...r, rev })),
    sameReminder,
  );
  const rows = changes.map(({ what, now, was: old }): Row => {
    const { external, title } = (now ?? old) as Reminder;
    const data = { now: now ?? null, was: old ?? null, ...(now?.due !== undefined && { due: stamp(now.due) }) };
    return {
      ...{ source: 'reminders', external, rev, kind: `reminder.${what}`, at: looked, title },
      data: data as unknown as Json,
    };
  });
  return { open: all, rows };
}

const MEETING = z
  .object({
    external: z.string(),
    rev: z.string(),
    title: z.string(),
    place: z.string(),
    start: z.int(),
    end: z.int(),
    allDay: z.boolean(),
    accepted: z.boolean().optional(),
    organiser: z.string().optional(),
    people: z.array(z.string()).optional(),
    guestsUnread: z.boolean().optional(),
    free: z.boolean(),
    ownUid: z.string().optional(),
  })
  .transform((m): Meeting => ({ ...m, accepted: m.accepted }));

/** An event as a row of the inbox or a cursor keeps it; undefined when it can't be read, and then nothing is said of it. */
export const parseMeeting = (value: unknown): Meeting | undefined => MEETING.safeParse(value).data;

const CALENDAR_SEEN = z.object({
  /** When quail looked. */
  looked: z.int(),
  /** The end of the days it asked for. */
  until: z.int(),
  /** The time zone of this Mac then. All-day events, and the names of some, go by it. */
  zone: z.string(),
  /** The owner's own addresses then. Who else comes, and what the owner answered, go by them. */
  own: z.array(z.string()),
  /** How many events couldn't be read, and the titles of those whose rule couldn't. */
  lost: z.int(),
  unreadable: z.array(z.string()),
  /**
   * The events that are missing and may be one of these. Each with what couldn't be read when it was last seen: how many
   * events, and whether a rule with its title was among them.
   */
  held: z.array(z.object({ external: z.string(), lost: z.int(), isUnreadable: z.boolean() })),
  window: z.array(MEETING),
});
/** What the calendar source keeps of its last look, as its cursor. */
export type CalendarSeen = z.infer<typeof CALENDAR_SEEN>;

const REMINDERS_SEEN = z.object({
  looked: z.int(),
  open: z.array(
    z.object({
      external: z.string(),
      rev: z.string(),
      title: z.string(),
      list: z.string(),
      due: z.int().optional(),
    }),
  ),
});
/** The same of the reminders source. */
export type RemindersSeen = z.infer<typeof REMINDERS_SEEN>;

/**
 * A saved cursor. One of which a part can't be read is none: an event that was left out would count as gone. The source
 * then takes its bearings anew.
 */
export const calendarSeen = (cursor: unknown): CalendarSeen | undefined => CALENDAR_SEEN.safeParse(cursor).data;
export const remindersSeen = (cursor: unknown): RemindersSeen | undefined => REMINDERS_SEEN.safeParse(cursor).data;

/** Whether quail looks there, as the file has it now, since another quail may have changed it. */
function isLookedAt(name: 'calendar' | 'reminders'): boolean {
  try {
    const { assistant, sources } = readConfig(configPath());
    return assistant.on && sources[name];
  } catch {
    return false;
  }
}

/** The cursor of a source that is on and can read its app, as far as it knows. */
function cursorOf(name: 'calendar' | 'reminders'): Json | undefined {
  if (!isLookedAt(name)) return undefined;
  const row = parseSource(getDb().prepare('SELECT * FROM sources WHERE name = ?').get(name));
  return row && row.state !== 'denied' && row.state !== 'failed' ? row.cursor : undefined;
}

/**
 * The events of the next 60 days that take place in the range, as the source last saw them, and when that was: hours
 * ago, when quail was paused meanwhile. Undefined when the calendar is off, can't be read or never was. That is no empty
 * calendar: whoever takes it for one ends all that quail has to say about its events (dropStale).
 */
export function agendaNow(range: { from: number; to: number }): { looked: number; meetings: Meeting[] } | undefined {
  const seen = calendarSeen(cursorOf('calendar'));
  if (!seen) return undefined;
  const isIn = ({ start, end }: Meeting) => start < range.to && (end > range.from || start >= range.from);
  return { looked: seen.looked, meetings: seen.window.filter(isIn) };
}

/** The reminders that aren't ticked off, as the source last saw them, the next one first. None while it is off. */
export function openReminders(): { title: string; due?: number; external: string }[] {
  const seen = remindersSeen(cursorOf('reminders'));
  return (seen?.open ?? []).map(({ external, title, due }) => ({ external, title, ...(due !== undefined && { due }) }));
}
