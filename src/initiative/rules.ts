import type { Meeting } from '../keeper/agenda';
import type { NewNudge, NudgeSaid, SetOut } from '../store/nudges';
import { leaveAt } from './moment';
import type { Way } from './travel';
import { clockSaid, daySaid, isSameDay } from './why';

/**
 * What code says by itself (2.2 of docs/superpowers/specs/2026-12-27-assistant/spec-initiative.md): pure functions from
 * the rows of the inbox and the agenda to the nudges they make. No model, so they work on the first day and when no
 * model runs. Each key is the one of the table, so a state of a thing is said once however often a job runs. Whether it
 * may interrupt is not decided here: weigh() lets a row about events interrupt only when the owner said yes to them.
 */

/** A nudge before it has a label: the caller joins the labels of the rows behind it. */
export type Made = Omit<NewNudge, 'label'>;

/** A row of the calendar's in the inbox, as the rules read it. */
export interface EventChange {
  /** Its row of the inbox. */
  id: number;
  /** When the look saw it. */
  at: number;
  kind: 'event.new' | 'event.changed' | 'event.gone';
  external: string;
  /** The look that saw it so. */
  rev: string;
  now?: Meeting;
  was?: Meeting;
  /** The owner made this change, or quail did: nothing is said of it. */
  own: boolean;
}

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const MINUTE = 60_000;

const rule = (welcome: NudgeSaid['welcome'], loss: NudgeSaid['loss'], fades: NudgeSaid['fades']): NudgeSaid => ({
  by: 'rule',
  welcome,
  loss,
  fades,
});

/**
 * The uid an event's name begins with: a date of a series is `<uid>/<date>`, and moves with the others of its series.
 * Copies of one event in two calendars are `<uid>` and `<uid>#2`: they share a key and a topic, so they are said once.
 */
export const uidOf = (external: string): string => external.split('/')[0].replace(/#\d+$/, '');

/** "15:00", or "15:00 on 4 January" when that is another day than `today`. */
const whenSaid = (at: number, today: number): string =>
  isSameDay(at, today) ? clockSaid(at) : `${clockSaid(at)} on ${daySaid(at)}`;

const nameOf = (m: Meeting): string => m.title.trim() || 'An event';

/** What an event says that the owner plans by: when and where. A new title or guest moves nothing. */
const hasMoved = (was: Meeting, now: Meeting): boolean =>
  was.start !== now.start || was.place.trim() !== now.place.trim();

/**
 * Whether an event is the owner's alone: nobody else is invited, as far as the calendar could read, and it is in a
 * calendar they can change (acceptedOf says undefined for one they only subscribe to). A change to it is then theirs:
 * Calendar can't say who made it, and whether a calendar is shared with somebody it doesn't say either.
 */
const isOwnersAlone = (m: Meeting | undefined): boolean =>
  m === undefined || (m.accepted === true && !m.guestsUnread && m.people !== undefined && m.people.length === 0);

/** Pure: whether a change is the owner's own: the event is theirs alone before and after it. */
export const isOwnersChange = (was: Meeting | undefined, now: Meeting | undefined): boolean =>
  (was !== undefined || now !== undefined) && isOwnersAlone(was) && isOwnersAlone(now);

/** It takes the owner's time: not a day out, not shown as free, and not said no to. */
const takesTime = (m: Meeting): boolean => !m.allDay && !m.free && m.accepted !== false;

/** A copy with the same title and start is still there: two calendars had it, and one let go of it. */
const hasCopy = (was: Meeting, agenda: readonly Meeting[]): boolean =>
  agenda.some((m) => m.external !== was.external && m.title === was.title && m.start === was.start);

/**
 * Whether a change says that an event moved or went: one that still is as the row says, wasn't the owner's or quail's
 * doing, isn't over, and was neither a day out nor one the owner said no to.
 */
function isMove(c: EventChange, current: ReadonlyMap<string, Meeting>, agenda: readonly Meeting[], now: number) {
  const { was } = c;
  if (c.own || !was || c.kind === 'event.new') return false;
  if (was.allDay || c.now?.allDay || was.accepted === false || c.now?.accepted === false) return false;
  if (Math.max(was.end, c.now?.end ?? 0) <= now) return false;
  if (c.kind === 'event.gone') return !current.has(c.external) && !hasCopy(was, agenda);
  return c.now !== undefined && current.get(c.external)?.rev === c.rev && hasMoved(was, c.now);
}

/** The event a change is about: as it is, or as it was when it is gone. */
const eventOf = (c: EventChange): Meeting => (c.now ?? c.was) as Meeting;

/** The words of one `moved`: the first date, and how many more moved with it. */
function movedWords(first: EventChange, more: number, today: number): { title: string; body?: string } {
  const was = first.was as Meeting;
  const now = first.now;
  if (!now) return { title: `${nameOf(was)} is no longer in your calendar for ${whenSaid(was.start, today)}.` };
  const others = more ? ` and ${more} more day${more === 1 ? '' : 's'}` : '';
  if (now.start !== was.start) {
    const day = !isSameDay(now.start, today) || more ? `, on ${daySaid(now.start)}${others}` : '';
    const place = now.place.trim() !== was.place.trim() && now.place.trim() ? ` It is at ${now.place.trim()} now.` : '';
    return {
      title: `${nameOf(now)} is at ${clockSaid(now.start)} now${day}.`,
      body: `It was at ${clockSaid(was.start)}.${place}`,
    };
  }
  const place = now.place.trim();
  const before = was.place.trim() ? `It was at ${was.place.trim()}.` : undefined;
  const day = more ? `, on ${daySaid(now.start)}${others}` : '';
  if (!place) return { title: `${nameOf(now)} no longer says where it is${day}.`, ...(before && { body: before }) };
  return { title: `${nameOf(now)} is at ${place} now${day}.`, ...(before && { body: before }) };
}

/** One `moved` for the changes of one uid in one look: a series that moves as a whole is one. */
function movedOf(changes: readonly EventChange[], now: number): Made {
  const sorted = changes.toSorted((a, b) => eventOf(a).start - eventOf(b).start);
  const [first] = sorted;
  const starts = sorted.flatMap((c) => [c.was?.start, c.now?.start]).filter((at) => at !== undefined);
  const earlier = Math.min(...starts);
  const soon = earlier - now < DAY;
  return {
    ...{ key: `moved|${uidOf(first.external)}|${first.rev}`, topic: `event:${uidOf(first.external)}`, kind: 'moved' },
    ...movedWords(first, sorted.length - 1, now),
    about: { events: sorted.map((c) => ({ external: c.external, rev: c.kind === 'event.gone' ? null : c.rev })) },
    woke: sorted.map(({ id }) => id),
    said: soon ? rule('sure', 'real', 'hours') : rule('likely', 'small', 'days'),
    at: first.at,
    by: soon ? earlier : eventOf(first).start,
  };
}

/** "14:00 to 15:00", with the day when it isn't today's. */
function spanSaid(m: Meeting, today: number): string {
  const span = `${clockSaid(m.start)} to ${clockSaid(m.end)}`;
  return isSameDay(m.start, today) ? span : `${span} on ${daySaid(m.start)}`;
}

/** Whether a change made an event take up time it didn't before: it is new, or its times or its answer changed. */
function takesNewTime(c: EventChange, m: Meeting): boolean {
  if (c.kind === 'event.new' || !c.was) return true;
  return c.was.start !== m.start || c.was.end !== m.end || !takesTime(c.was);
}

/** One `clash` for each event a new or changed one overlaps, once for a pair, with both as they are now. */
function clashesOf(changes: readonly EventChange[], agenda: readonly Meeting[], now: number): Made[] {
  const current = new Map(agenda.map((m) => [m.external, m]));
  const pairs = new Set<string>();
  const made: Made[] = [];
  for (const c of changes) {
    const m = current.get(c.external);
    if (c.own || c.kind === 'event.gone' || !m || m.rev !== c.rev || !takesTime(m) || m.end <= now) continue;
    if (!takesNewTime(c, m)) continue;
    for (const other of agenda) {
      const pair = [m.external, other.external].sort().join('\n');
      if (other.external === m.external || pairs.has(pair) || !takesTime(other) || other.end <= now) continue;
      if (!(m.start < other.end && other.start < m.end)) continue;
      pairs.add(pair);
      const first = Math.min(m.start, other.start);
      made.push({
        ...{
          key: `clash|${m.external}|${other.external}|${c.rev}`,
          topic: `event:${uidOf(m.external)}`,
          kind: 'clash',
        },
        title: `${nameOf(m)} overlaps ${nameOf(other)}.`,
        body: `${nameOf(m)} is ${spanSaid(m, now)}, ${nameOf(other)} ${spanSaid(other, now)}.`,
        about: { events: [m, other].map(({ external, rev }) => ({ external, rev })) },
        woke: [c.id],
        said: rule('likely', 'real', first - now < 2 * DAY ? 'hours' : 'days'),
        ...{ at: c.at, by: first },
      });
    }
  }
  return made;
}

/**
 * The `moved` and `clash` of the rows of one or more looks, against the calendar as it is now. A row whose event has
 * changed again since makes nothing: the newer row says what is so.
 */
export function agendaRules(changes: readonly EventChange[], agenda: readonly Meeting[], now: number): Made[] {
  const current = new Map(agenda.map((m) => [m.external, m]));
  const moves = new Map<string, EventChange[]>();
  for (const c of changes.filter((one) => isMove(one, current, agenda, now))) {
    const group = `${uidOf(c.external)}\n${c.rev}`;
    moves.set(group, [...(moves.get(group) ?? []), c]);
  }
  return [...[...moves.values()].map((group) => movedOf(group, now)), ...clashesOf(changes, agenda, now)];
}

/** The key of the reminder to leave for one state of one event, from one start (wayKey). */
export const leaveKey = (m: Pick<Meeting, 'external' | 'rev'>, way: string): string =>
  `leave|${m.external}|${m.rev}|${way}`;

/**
 * What a reminder to leave is about: only the event it is for. The place of the one before it is in the way's key, so a
 * new place there gives a new reminder, and a new title, guest or end there changes nothing. That one, when it ends
 * and its place are kept, so that once it is over, and the calendar may no longer have it, a new reminder for this
 * event still sets out from there (originOf in jobs.ts).
 */
const leaveAbout = (m: Meeting, key: string, setOut: SetOut | undefined) => ({
  events: [{ external: m.external, rev: m.rev }],
  way: key,
  ...(setOut && { setOut }),
});

const howSaid = (by: Way['by']): string => (by === 'foot' ? 'on foot' : `by ${by}`);

/**
 * When to leave (3.3): written at once with the time to say it, so the summary can name it hours ahead and the time
 * holds without a network. It names the address the map found and how, so a wrong guess shows.
 */
export function leaveRule(m: Meeting, o: { way: Way; key: string; setOut?: SetOut }): Made {
  const { leave, tell } = leaveAt(m.start, o.way.seconds * 1000);
  const minutes = Math.max(1, Math.round(o.way.seconds / 60));
  const traffic = o.way.by === 'car' ? " Traffic isn't counted." : '';
  return {
    ...{ key: leaveKey(m, o.key), topic: `event:${uidOf(m.external)}`, kind: 'leave' },
    title: `Leave by ${clockSaid(leave)} for ${nameOf(m)}.`,
    body: `${minutes} minute${minutes === 1 ? '' : 's'} ${howSaid(o.way.by)} to ${o.way.to}.${traffic}`,
    about: { ...leaveAbout(m, o.key, o.setOut), travel: o.way },
    woke: [],
    said: rule('sure', 'serious', 'minutes'),
    ...{ at: tell, after: tell, by: leave + 10 * MINUTE },
  };
}

/** The same key when the map knows no way: kept to itself, so the place isn't asked about again. */
export function noWayRule(m: Meeting, o: { key: string; setOut?: SetOut; now: number }): Made {
  return {
    ...{ key: leaveKey(m, o.key), topic: `event:${uidOf(m.external)}`, kind: 'leave' },
    title: `Quail couldn't work out the way to ${m.place.trim()}.`,
    body: `The map doesn’t know the place, or it is too near or too far. ${nameOf(m)} starts at ${whenSaid(m.start, o.now)}.`,
    about: leaveAbout(m, o.key, o.setOut),
    woke: [],
    said: rule('unlikely', 'nothing', 'hours'),
    at: o.now,
  };
}

/** `days` working days after `at`, at the same time of day: Saturday and Sunday don't count. */
export function workingDaysAfter(at: number, days: number): number {
  const d = new Date(at);
  for (let left = days; left > 0; ) {
    d.setDate(d.getDate() + 1);
    if (d.getDay() !== 0 && d.getDay() !== 6) left--;
  }
  return d.getTime();
}

/** A mail the owner sent one person, that asked something. */
export interface SentMail {
  /** Its row of the inbox. */
  row: number;
  at: number;
  messageId: string;
  to: string;
  subject: string;
  thread?: string;
}

/** Nobody answered in three working days: for the summary, of the person it went to. */
export function followRule(sent: SentMail, now: number): Made {
  return {
    ...{ key: `follow|${sent.messageId}`, topic: `mail:${sent.thread ?? `out:${sent.messageId}`}`, kind: 'follow' },
    person: `mail:${sent.to}`,
    title: `Nobody answered your mail to ${sent.to}.`,
    body: `"${sent.subject.trim() || '(no subject)'}", ${daySaid(sent.at)}.`,
    woke: [sent.row],
    said: rule('likely', 'small', 'days'),
    at: now,
  };
}

/**
 * A mail of the owner's came back. Anyone can make up such a report, so the caller makes this only for an id of a mail
 * the owner or quail sent, and `to` is whom that mail went to, never what the report says.
 */
export function bounceRule(o: {
  row: number;
  at: number;
  messageId: string;
  to: readonly string[];
  thread?: string;
}): Made {
  return {
    ...{ key: `bounce|${o.messageId}`, topic: `mail:${o.thread ?? `out:${o.messageId}`}`, kind: 'follow' },
    title: `Your mail to ${o.to.join(', ')} came back.`,
    body: "The server couldn't deliver it.",
    woke: [o.row],
    said: rule('likely', 'real', 'hours'),
    at: o.at,
  };
}
