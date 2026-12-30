import { FROM_THE_APPS, type ReadAgenda, readAgenda } from '../../apple';
import type { Json } from '../../autonomy/digest';
import { type Guest, namesOf, type Occurrence } from '../../calendar';
import type { Config } from '../../config';
import { countOf } from '../../util/count';
import { acceptedOf, agendaDiff, type CalendarSeen, calendarSeen, type Meeting, nextSoon, soonRows } from '../agenda';
import type { KeeperParts, NewItem, Source, SourceHealth } from '../types';
import { answerOf, MINUTE_MS, sourceThatLooks } from './looks';

/**
 * The Calendar app, by AppleScript every 5 minutes (3.1 of
 * docs/superpowers/specs/2026-12-27-assistant/spec-initiative.md). It keeps the next 60 days whole, and a row of the
 * inbox says what changed in them. This reader can't tell who invited the owner, nor what is shown as free.
 */

const LOOK_MS = 5 * MINUTE_MS;
/** However many events are soon, Calendar isn't asked more often than this. */
const SHORTEST_WAIT_MS = MINUTE_MS;
/** Longer than a person is made to wait: nobody does here, and a calendar with many events takes its time. */
const TIMEOUT_MS = 2 * MINUTE_MS;
const WINDOW_MS = 60 * 24 * 60 * MINUTE_MS;

type Rows = ReturnType<typeof agendaDiff>['rows'];
type Seen = Omit<Meeting, 'rev'>;

/** The addresses the owner is invited by, as far as quail knows. */
const ownAddresses = ({ mail }: Config): string[] =>
  [mail.address, mail.user].filter(Boolean).map((address) => address.toLowerCase());

/** Who else comes, in an order that is always the same. Undefined when one of them has no address to be known by. */
function peopleOf(guests: readonly Guest[] | undefined, own: readonly string[]): string[] | undefined {
  const others = guests?.map(({ email }) => email.toLowerCase()).filter((email) => !own.includes(email));
  return others?.every(Boolean) ? others.sort() : undefined;
}

function meetingsOf(events: readonly Occurrence[], own: readonly string[]): Seen[] {
  const names = namesOf(events);
  return events.map(({ title, place, start, end, allDay, guests, writable, ownUid }, i) => {
    const people = peopleOf(guests, own);
    return {
      ...{ external: names[i], title, place, start: start.getTime(), end: end.getTime(), allDay },
      ...{ accepted: acceptedOf(guests, own, writable), ...(people && { people }), free: false },
      ...(!guests && { guestsUnread: true }),
      ...(ownUid && { ownUid }),
    };
  });
}

type Days = Pick<CalendarSeen, 'looked' | 'until'>;
const isIn = ({ looked, until }: Days, { start, end }: Pick<Meeting, 'start' | 'end'>): boolean =>
  end > looked && start < until;

/** The event a row is about, as it is or, when it is gone, was. */
function meetingOf(row: Rows[number]): Meeting {
  const { now, was } = row.data as unknown as { now: Meeting | null; was: Meeting | null };
  return (now ?? was) as Meeting;
}

/**
 * Whether a row says that something happened. An event that one of the two looks couldn't have seen only came into the
 * 60 days, or left them. In another time zone the same events have other midnights, and some another name.
 */
function isNews(row: Rows[number], last: CalendarSeen, now: Days & Pick<CalendarSeen, 'zone'>): boolean {
  if (now.zone !== last.zone) return false;
  if (row.kind === 'event.new') return isIn(last, meetingOf(row));
  return row.kind !== 'event.gone' || isIn(now, meetingOf(row));
}

/** What is kept of the events whose rule quail can't read. */
const titlesOf = ({ unreadable }: ReadAgenda): string[] => unreadable.map(({ title }) => title);

/**
 * Of the events that are missing, those that may still be there: since the last look that saw them, Calendar gives more
 * events that quail can't read, or one with this title whose rule it can't. To take them for gone would be to say that a
 * meeting was called off. What was as unreadable when they were seen isn't what took them away.
 */
function heldOf(gone: readonly Meeting[], last: CalendarSeen, read: ReadAgenda): CalendarSeen['held'] {
  const unreadable = titlesOf(read);
  return gone.flatMap(({ external, title }) => {
    const atLastSight = last.held.find((one) => one.external === external) ?? {
      external,
      lost: last.lost,
      isUnreadable: last.unreadable.includes(title),
    };
    const isUnsure = read.lost > atLastSight.lost || (unreadable.includes(title) && !atLastSight.isUnreadable);
    return isUnsure ? [atLastSight] : [];
  });
}

/**
 * The last window, to compare a look with. When the owner's addresses are others now, who comes and what they answered
 * is as if it hadn't been read then: that they set up their mail is no news of an event.
 */
const windowBefore = (last: CalendarSeen, own: readonly string[]): Meeting[] =>
  last.own.join() === own.join()
    ? last.window
    : last.window.map((m) => ({ ...m, accepted: undefined, people: undefined, guestsUnread: true }));

/** What a look says after the last one: what to keep, and what happened. After none it only takes its bearings. */
function compareLooks(
  last: CalendarSeen | undefined,
  read: ReadAgenda,
  now: Days & Pick<CalendarSeen, 'zone' | 'own'>,
): { seen: CalendarSeen; rows: Rows } {
  const { looked, own } = now;
  const { window, rows } = agendaDiff(
    last ? windowBefore(last, own) : [],
    meetingsOf(read.events, own),
    looked,
    looked,
  );
  const kept = { ...now, lost: read.lost, unreadable: titlesOf(read) };
  if (!last) return { seen: { ...kept, held: [], window }, rows: [] };
  const gone = rows.filter(({ kind }) => kind === 'event.gone').map(meetingOf);
  const held = heldOf(gone, last, read);
  const isHeld = ({ external }: Meeting) => held.some((one) => one.external === external);
  const seen = { ...kept, held, window: [...window, ...gone.filter(isHeld)] };
  const news = rows.filter((row) => isNews(row, last, now) && !isHeld(meetingOf(row)));
  return { seen, rows: [...news, ...soonRows(seen.window, last.looked, looked)] };
}

/** Says on the page when some events are left out, since quail then speaks of a calendar that isn't whole. */
function healthAfter({ lost, unreadable }: ReadAgenda): SourceHealth {
  const missing = lost + unreadable.length;
  if (!missing) return { state: 'ok' };
  const said = `Quail can't read ${countOf(missing, 'event')} in your calendar, so it may miss some. The Calendar app shows them all.`;
  return { state: 'limited', said };
}

/** When to look again: in 5 minutes, or when an event becomes soon, so that what is said of it is true then. */
function waitAfter({ window, looked }: CalendarSeen, now: number): number {
  const soon = nextSoon(window, looked) ?? Number.POSITIVE_INFINITY;
  return Math.max(SHORTEST_WAIT_MS, Math.min(LOOK_MS, soon - now));
}

const labelled = (rows: Rows): NewItem[] => rows.map((row) => ({ ...row, label: FROM_THE_APPS }));

export function calendarSource(config: Config, parts: KeeperParts): Source {
  return sourceThatLooks('calendar', ['calendar'], parts, ({ cursor, write, health, signal }) => {
    let last = calendarSeen(cursor);
    return async () => {
      const looked = parts.now();
      const until = looked + WINDOW_MS;
      const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
      const range = { from: new Date(looked), to: new Date(until) };
      const read = await answerOf('Calendar', readAgenda(range, { timeout: TIMEOUT_MS, signal, guests: true }), health);
      const found = compareLooks(last, read, { looked, until, zone, own: ownAddresses(config) });
      write(labelled(found.rows), found.seen as unknown as Json);
      health(healthAfter(read));
      last = found.seen;
      return waitAfter(last, parts.now());
    };
  });
}
