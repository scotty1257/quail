import { homedir } from 'node:os';
import { z } from 'zod';
import type { Json } from '../autonomy/digest';
import type { EffectRow } from '../autonomy/effect';
import { NUMBERS } from '../autonomy/numbers';
import { whenSaid } from '../autonomy/said';
import { type Did, didLines } from '../autonomy/words';
import { dayName } from '../calendar';
import { type Config, digestTimes, quietAt } from '../config';
import { type WeatherHour, weatherKind } from '../interaction/weather';
import { agendaNow, type Meeting, openReminders } from '../keeper/agenda';
import type { AssistantNotice, InboxItem, KeeperParts, SourceName } from '../keeper/types';
import { mailIn, mailOut } from '../mail/data';
import {
  ofLiveMission,
  parseEffect,
  parseInbox,
  parseSource,
  putStateRow,
  stateRows,
  UNREADABLE,
  withdraw,
} from '../store/assistant';
import { ANY_JSON, jsonOf } from '../store/columns';
import { getDb, inTransaction } from '../store/db';
import {
  addDigest,
  addNudge,
  chooseChannel,
  demoteNudge,
  dropNudge,
  dropStale,
  endNotice,
  expireNudges,
  type Nudge,
  type NudgeWeighed,
  oldCards,
  openNotices,
  openNudges,
  parseNotice,
  parseNudge,
  settleNudges,
  showNudge,
  withdrawNudges,
} from '../store/nudges';
import { countOf } from '../util/count';
import { headText, plainLine } from '../util/text';
import { CARD_TOO_OLD, CARDS_WAITING, factsOf, momentFor, nextDigestAt } from './deliver';
import { ANSWERED_YOURSELF } from './jobs';
import type { NudgeKind } from './kinds';
import { LOOK, lineOf } from './look';
import { leaveAt } from './moment';
import { askNotice, type GateAt, tellNotices } from './notices';
import { uidOf } from './rules';
import { personOf } from './sender';
import type { Way } from './travel';
import { type Reason, reasonOf, type WeighedRow, weigh } from './weigh';
import { type Choice, channelFor, type Loss, quieter } from './when';
import { clockSaid, daySaid, isSameDay, whyWords } from './why';

/**
 * The summary, by assistant.digests (section 8 of
 * docs/superpowers/specs/2026-12-27-assistant/spec-initiative.md): what the day holds, what changed, what quail did by
 * itself and what it held back. Code makes it from rows, without a model. composeDigest and digestWords are pure; the
 * job `digest` of the runner `nudges`, below them, reads the rows, and writes the summary, what it told and its notice
 * in one transaction: a crash leaves all of it or none.
 */

export interface DigestBody {
  /** 'Monday 28 December' */
  heading: string;
  /** Today until 14:00, else tomorrow. */
  day: 'today' | 'tomorrow';
  /** `title` is whoever wrote the event's. `leave` and `note` are quail's own sentences. */
  events: { external: string; time: string; title: string; leave?: string; note?: string }[];
  weather?: string;
  /** What is due by the end of that day, or was before. */
  reminders: string[];
  moreReminders: number;
  /** Those with something in them. `more`: how many lines are in it beyond `nudges`; their rows name this summary too. */
  parts: { heading: string; nudges: number[]; more: number }[];
  /** News of missions, by title. */
  missions: string[];
  /** What a standing yes let through since the last summary, by effect, in the order of didLines(). */
  did: number[];
  /** Goes out by itself before that day is over, by effect. */
  held: number[];
  /** Cards that wait for the owner's yes. */
  waiting: number;
  /** Mails quail saw no reason to mention. */
  quiet: number;
  /** What quail couldn't read, in sentences. While there is one, nothing says that the day is empty. */
  unread: string[];
  /** What quail gave up since the last summary, in its own sentences. */
  failed: string[];
}

/** One thing to say, as composeDigest sorts it into a part. */
export interface DigestLine {
  readonly id: number;
  readonly kind: NudgeKind;
  readonly at: number;
  readonly loss: Loss;
  /** Why it wasn't said sooner. */
  readonly because?: Reason;
  /** Whom a mail from before setup is from. */
  readonly from?: string;
  /** `late`: it was never said, and now it is too late. `open`: told before, and the owner hasn't answered. */
  readonly is?: 'late' | 'unsorted' | 'old' | 'open';
}

/** How to get to an event: what the map found, or that it knew no way. */
export type DayWay = Pick<Way, 'seconds' | 'by'> | 'unknown';

export interface Forecast {
  readonly unit: string;
  readonly hours: readonly WeatherHour[];
}

export interface DigestParts {
  readonly now: number;
  /** Empty also when the calendar couldn't be read: `unread` says so. */
  readonly meetings: readonly Meeting[];
  /** By wayName(). */
  readonly ways: ReadonlyMap<string, DayWay>;
  readonly forecast?: Forecast;
  readonly reminders: readonly { title: string; due?: number }[];
  readonly lines: readonly DigestLine[];
  readonly missions: readonly string[];
  readonly did: readonly Did[];
  readonly home: string;
  readonly held: readonly number[];
  readonly waiting: number;
  readonly quiet: number;
  readonly unread: readonly string[];
  readonly failed: readonly string[];
}

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
/** From this hour on the next day is the one that matters. */
const TOMORROW_FROM = 14;
/** The most lines in a part. */
const MOST_LINES = 8;
/** As long as somebody else's title may be. */
const TITLE_MOST = 120;

const NEEDS = 'Needs an answer';
const NEW = 'Also new';
const HELD_BACK = 'Held back';
const UNSORTED = 'Not sorted yet';
const STILL_OPEN = 'Still open';
/** What the owner may answer. Nobody waits for an answer to the rest. */
const ANSWERED: readonly NudgeKind[] = ['reply', 'date', 'money'];

/** Somebody else's words: on one line, without what nobody can see, and not endless. */
const cleaned = (text: string, without: string, most = TITLE_MOST): string =>
  headText(plainLine(text), most) || without;

/** One state of an event, by which its way is found. */
export const wayName = (m: { external: string; rev: string | null }): string => `${m.external}|${m.rev}`;

/** The first and the last moment of the day a summary made at `now` is about. By date: a day can have 23 hours. */
export function dayOf(now: number): { day: DigestBody['day']; from: number; to: number } {
  const d = new Date(now);
  const isTomorrow = d.getHours() >= TOMORROW_FROM;
  const midnight = (days: number) => new Date(d.getFullYear(), d.getMonth(), d.getDate() + days).getTime();
  const first = isTomorrow ? 1 : 0;
  return { day: isTomorrow ? 'tomorrow' : 'today', from: midnight(first), to: midnight(first + 1) };
}

/** "10:00", "All day", or "Until 9:00" for one that began the day before. */
function timeSaid(m: Meeting, from: number, to: number): string {
  if (m.allDay || (m.start < from && m.end >= to)) return 'All day';
  return m.start < from ? `Until ${clockSaid(m.end)}` : clockSaid(m.start);
}

function leaveSaid(m: Meeting, way: Exclude<DayWay, 'unknown'>): string {
  const { leave } = leaveAt(m.start, way.seconds * 1000);
  const when = isSameDay(leave, m.start) ? clockSaid(leave) : `${clockSaid(leave)} on ${daySaid(leave)}`;
  return `Leave by ${when} ${way.by === 'foot' ? 'on foot' : `by ${way.by}`}.`;
}

function eventSaid(m: Meeting, o: DigestParts, from: number, to: number): DigestBody['events'][number] {
  const way = m.start > o.now ? o.ways.get(wayName(m)) : undefined;
  const notes = [
    // The reader can't tell one that waits for an answer from one it can't see the answer to. What lasts all day is
    // mostly a holiday of a calendar they subscribe to.
    m.accepted === undefined && !m.allDay ? "Quail can't see whether you said yes." : undefined,
    way === 'unknown' ? "Quail couldn't work out the way." : undefined,
  ].filter((note) => note !== undefined);
  const place = plainLine(m.place);
  return {
    external: m.external,
    time: timeSaid(m, from, to),
    title: cleaned(`${plainLine(m.title) || 'An event'}${place ? `, ${place}` : ''}`, 'An event'),
    ...(way && way !== 'unknown' && { leave: leaveSaid(m, way) }),
    ...(notes.length && { note: notes.join(' ') }),
  };
}

/** What the day holds: not what is over, nor what the owner said no to, and an event of two calendars once. */
function eventsOf(o: DigestParts, from: number, to: number): DigestBody['events'] {
  const isOn = (m: Meeting) =>
    m.accepted !== false && m.start < to && (m.end > from || m.start >= from) && Math.max(m.end, m.start + 1) > o.now;
  const first = new Map<string, Meeting>();
  for (const m of o.meetings.filter(isOn)) {
    const name = `${uidOf(m.external)}|${m.start}`;
    const other = first.get(name);
    if (!other || (other.accepted !== true && m.accepted === true)) first.set(name, m);
  }
  const isAllDay = (m: Meeting) => Number(timeSaid(m, from, to) === 'All day');
  return [...first.values()]
    .sort((a, b) => isAllDay(a) - isAllDay(b) || a.start - b.start)
    .map((m) => eventSaid(m, o, from, to));
}

const WET = { rain: 'rain', snow: 'snow', storm: 'thunderstorms' } as const;

/** "-2 to 1 °C, snow from 15:00.", of the hours from `hour` on. */
export function weatherSaid({ unit, hours }: Forecast, hour: number): string | undefined {
  const ahead = hours.filter((h) => h.hour >= hour);
  if (!ahead.length) return undefined;
  const temps = ahead.map(({ temp }) => temp);
  const [low, high] = [Math.min(...temps), Math.max(...temps)];
  const range = `${low === high ? low : `${low} to ${high}`} ${plainLine(unit)}`;
  for (const [i, h] of ahead.entries()) {
    const kind = weatherKind(h.code, h.day);
    if (!Object.hasOwn(WET, kind)) continue;
    const what = WET[kind as keyof typeof WET];
    return i ? `${range}, ${what} from ${h.hour}:00.` : `${range}, with ${what}.`;
  }
  return `${range}, dry.`;
}

/** The reminders due by the end of the day, the oldest first. What has another day says which, before its title. */
function remindersSaid(o: DigestParts, from: number, to: number): string[] {
  return o.reminders
    .flatMap(({ title, due }) => (due !== undefined && due < to ? [{ title, due }] : []))
    .sort((a, b) => a.due - b.due)
    .map(({ title, due }) => {
      const what = cleaned(title, 'A reminder without a name');
      if (!isSameDay(due, from)) return `Due ${daySaid(due)}: ${what}`;
      // Reminders gives one without a time the midnight its day begins with.
      return due === from ? what : `${clockSaid(due)}  ${what}`;
    });
}

function partOf(l: DigestLine): string {
  if (l.is === 'open') return STILL_OPEN;
  if (l.is === 'unsorted') return UNSORTED;
  if (l.is === 'late' || l.because === 'quiet-hours' || l.because === 'day-limit') return HELD_BACK;
  return ANSWERED.includes(l.kind) ? NEEDS : NEW;
}

const LOSSES: readonly Loss[] = ['serious', 'real', 'small', 'nothing'];
/** What the owner would mind most to miss comes first, so that it isn't what "and 5 more" leaves out. */
const byWeight = (a: DigestLine, b: DigestLine): number =>
  LOSSES.indexOf(a.loss) - LOSSES.indexOf(b.loss) || a.at - b.at || a.id - b.id;
const newestFirst = (a: DigestLine, b: DigestLine): number => b.at - a.at || b.id - a.id;

const peopleWait = (n: number): string =>
  n === 1 ? '1 person waits for an answer from you' : `${n} people wait for an answer from you`;

function partsOf(lines: readonly DigestLine[]): DigestBody['parts'] {
  const part = (heading: string, some: readonly DigestLine[]) =>
    some.length
      ? [
          {
            heading,
            nudges: some.slice(0, MOST_LINES).map(({ id }) => id),
            more: Math.max(0, some.length - MOST_LINES),
          },
        ]
      : [];
  const old = lines.filter(({ is }) => is === 'old').sort(newestFirst);
  const rest = lines.filter(({ is }) => is !== 'old');
  return [
    ...part(peopleWait(new Set(old.map(({ id, from }) => from ?? id)).size), old),
    ...[NEEDS, NEW, HELD_BACK, UNSORTED].flatMap((heading) =>
      part(heading, rest.filter((l) => partOf(l) === heading).sort(byWeight)),
    ),
    ...part(STILL_OPEN, rest.filter(({ is }) => is === 'open').sort(newestFirst)),
  ];
}

/** Pure: the summary of one moment. What it names of others is cleaned, and apart from quail's own sentences. */
export function composeDigest(o: DigestParts): DigestBody {
  const { day, from, to } = dayOf(o.now);
  const reminders = remindersSaid(o, from, to);
  const weather = o.forecast && weatherSaid(o.forecast, day === 'today' ? new Date(o.now).getHours() : 0);
  return {
    heading: (whenSaid(dayName(new Date(o.now))) ?? '').replace(/ \d+$/, ''),
    day,
    events: eventsOf(o, from, to),
    ...(weather && { weather }),
    reminders: reminders.slice(0, MOST_LINES),
    moreReminders: Math.max(0, reminders.length - MOST_LINES),
    parts: partsOf(o.lines),
    missions: [...o.missions],
    did: didLines(o.did, o.home).flatMap(({ effects }) => effects),
    held: [...o.held],
    ...{ waiting: o.waiting, quiet: o.quiet, unread: [...o.unread], failed: [...o.failed] },
  };
}

/**
 * Pure: how many things the notification speaks of: the lines that are new, the news of missions, and what quail gave
 * up. With none of those, what else there is, so that it never says "nothing new" over something. What is only still
 * open is nothing to interrupt for twice a day. `left`: the notices of sources that were left to this summary. 0: only
 * the day, if anything.
 */
export function digestCount(b: DigestBody, left: number): number {
  const lines = b.parts
    .filter(({ heading }) => heading !== STILL_OPEN)
    .reduce((n, { nudges, more }) => n + nudges.length + more, 0);
  return lines + b.missions.length + b.failed.length + left || b.did.length + b.held.length + b.waiting;
}

/** What digestWords() looks up by the ids of a body. What is gone by now is left out. */
export interface DigestLookup {
  nudge(id: number): Nudge | undefined;
  /** The title of an act. */
  held(id: number): string | undefined;
  did: readonly Did[];
  home: string;
  /** When the summary before it came. */
  since: number;
}

/** What whyWords() is given here: of its sentences only the one that says what held a line back is for a summary. */
const NO_JUDGEMENT = { by: 'rule', welcome: 'maybe', loss: 'nothing', fades: 'days' } as const;

/** Why a line wasn't said before, or nothing. */
function heldBackSaid(n: Nudge): string {
  if (n.endedWhy === 'expired' && n.shown === undefined) return 'It was too late to tell you.';
  const why = whyWords(
    { said: NO_JUDGEMENT, channel: 'digest', at: n.at, ...(n.weighed && { weighed: n.weighed }) },
    { times: NUMBERS.nudges.day },
  );
  // The last one is who judged it.
  return why.slice(0, -1).join(' ');
}

/**
 * Pure: the summary as text, for every surface that has only lines. A sentence of quail's is never on a line of others,
 * and what others wrote is never more than one line, whoever looked it up.
 */
export function digestWords(b: DigestBody, look: DigestLookup): string {
  const more = (n: number) => (n ? [`  and ${n} more`] : []);
  const listed = (heading: string, lines: readonly string[]) =>
    lines.length ? [[heading, ...lines.map((line) => `  ${line}`)]] : [];
  const part = ({ heading, nudges, more: left }: DigestBody['parts'][number]) => [
    heading,
    ...nudges.flatMap((id) => {
      const n = look.nudge(id);
      if (!n) return [];
      // The owner knows the rest of what is still open.
      const under = heading === STILL_OPEN ? [] : [plainLine(n.body ?? ''), heldBackSaid(n)].filter(Boolean);
      return [`  ${plainLine(n.title)}`, ...under.map((said) => `      ${said}`)];
    }),
    ...more(left),
  ];
  const day = [
    ...b.events.flatMap(({ time, title, leave, note }) => [
      `${time.padStart(5)}  ${title}`,
      ...[leave, note].filter(Boolean).map((said) => `       ${said}`),
    ]),
    ...(b.weather ? [b.weather] : []),
  ];
  const did = didLines(look.did, look.home).map(({ text }) => plainLine(text));
  const isNothingNew = digestCount(b, 0) === 0 && !b.unread.length;
  const blocks: string[][] = [
    [b.heading],
    ...listed(b.day === 'today' ? 'Today' : 'Tomorrow', day),
    ...(b.reminders.length ? [['Reminders', ...b.reminders.map((r) => `  ${r}`), ...more(b.moreReminders)]] : []),
    ...(b.unread.length ? [b.unread.map(plainLine)] : []),
    ...b.parts.map(part),
    ...listed('Missions', b.missions.map(plainLine)),
    ...listed('Quail gave up', b.failed.map(plainLine)),
    ...listed('Quail did by itself', did),
    ...listed(
      'Goes out by itself',
      b.held.flatMap((id) => {
        const title = look.held(id);
        return title === undefined ? [] : [cleaned(title, UNREADABLE)];
      }),
    ),
    ...(b.waiting ? [[`${countOf(b.waiting, 'card waits', 'cards wait')} for your yes.`]] : []),
    ...(isNothingNew ? [[`Nothing new since ${clockSaid(look.since)}.`]] : []),
    ...(b.quiet ? [[`${countOf(b.quiet, 'mail')} quail saw no reason to mention.`]] : []),
  ];
  return blocks.map((lines) => lines.join('\n')).join('\n\n');
}

// --- When one is due ---------------------------------------------------------------------------------------------

/** The ref of its job. */
export const DIGEST = 'digest';
/** The row of `assistant_state` with when quail began to give summaries: what came before it is no summary's. */
const FROM_ROW = 'digest:from';

/** The newest time of a summary that has passed, by this Mac's clock, or undefined when there are none. */
function lastTime(config: Config, now: number): number | undefined {
  const d = new Date(now);
  const passed = digestTimes(config)
    .flatMap((time) => {
      const [hour, minute] = time.split(':').map(Number);
      return [0, -1].map((days) => new Date(d.getFullYear(), d.getMonth(), d.getDate() + days, hour, minute).getTime());
    })
    .filter((at) => at <= now);
  return passed.length ? Math.max(...passed) : undefined;
}

const two = (n: number) => String(n).padStart(2, '0');
const slotOf = (at: number): string => {
  const d = new Date(at);
  return `${dayName(d)} ${two(d.getHours())}:${two(d.getMinutes())}`;
};

/** A summary with this name, or one that came after this time. One of a day a wrong clock said is none. */
const IS_COVERED = `SELECT 1 FROM digests WHERE slot = :slot OR (shown >= :time AND shown <= :now + ${DAY}) LIMIT 1`;

/** When quail began to give summaries. Undefined before it did; one that a wrong clock wrote is none. */
function beganAt(now: number): number | undefined {
  const began = Number(stateRows([FROM_ROW]).get(FROM_ROW)?.value ?? Number.NaN);
  return Number.isFinite(began) && began <= now + DAY ? began : undefined;
}

/**
 * The slot whose summary is to come now. A time that passed while nobody was here is made up for once, however many
 * were missed, unless the next one is sooner than this one is late: two within the hour would say the same.
 */
function slotDue({ config, now, presence, meetings }: GateAt): string | undefined {
  const time = lastTime(config, now);
  const isHere = !presence || presence.state === 'typing' || presence.state === 'pause';
  if (time === undefined || !isHere || meetings.until !== undefined || quietAt(config, now)) return undefined;
  const began = beganAt(now);
  if (began === undefined || began > time) return undefined;
  const wait = nextDigestAt(config, now) - now;
  if (wait < HOUR && wait < now - time) return undefined;
  const slot = slotOf(time);
  return getDb().prepare(IS_COVERED).get({ slot, time, now }) ? undefined : slot;
}

/** Whether the job `digest` has a summary to give. The first time, it only notes from when on summaries are given. */
export function digestDue(at: GateAt): boolean {
  if (digestTimes(at.config).length && beganAt(at.now) === undefined) putStateRow(FROM_ROW, String(at.now), at.now);
  return slotDue(at) !== undefined;
}

// --- What is in it -----------------------------------------------------------------------------------------------

/**
 * A nudge weighed at the moment of a summary: to tell it there is to tell it now, and not at the next one. Why it isn't
 * louder is what would have held it back without this summary: beside one, nothing is ever worth more than a line in it.
 */
export function judgedForDigest(n: Nudge, at: GateAt): { w: WeighedRow; choice: Choice; weighed: NudgeWeighed } {
  const w = weigh(n, factsOf(n, at.config, at.now));
  const moment = momentFor(at);
  const choice = channelFor(w, { ...moment, digestAt: at.now });
  const because = reasonOf(w, channelFor(w, moment));
  const { glad, most, least } = w;
  return { w, choice, weighed: { glad, most, least, because, worth: choice.worth } };
}

const nudgesIn = (sql: string, values: Record<string, number> = {}): Nudge[] =>
  getDb()
    .prepare(sql)
    .all(values)
    .flatMap((row) => parseNudge(row) ?? []);

/** The inbox rows a job or a nudge names in `woke`. A damaged list names none. */
const wokeOf = (table: string) => `json_each(CASE WHEN json_valid(${table}.woke) THEN ${table}.woke ELSE '[]' END)`;

/**
 * The newest mail of a line, and each mail the owner sent in its thread since. Not one that a standing yes sent: that is
 * no answer of theirs, and the line says that quail gave it. The plus keeps SQLite from going by the source, which would
 * read every mail there is.
 */
const ANSWERED_SINCE = `SELECT m.data AS theirs, s.data AS sent FROM inbox m
JOIN inbox s ON s.source = 'mail' AND s.thread = m.thread AND s.kind = 'mail.sent' AND s.who = 'owner'
  AND (s.at > m.at OR (s.at = m.at AND s.id > m.id))
WHERE m.id = (SELECT i.id FROM inbox i WHERE i.id IN (SELECT value FROM json_each(:woke)) AND +i.source = 'mail'
    AND i.kind IN ('mail.new', 'mail.old') ORDER BY i.at DESC, i.id DESC LIMIT 1)
  AND NOT EXISTS (SELECT 1 FROM effects e WHERE e.decided_by = 'grant' AND e.decided IS NOT NULL AND e.state = 'done'
    AND e.kind IN ('mail.send', 'mail.sendFiles') AND json_valid(e.receipt) AND json_valid(s.data)
    AND json_extract(e.receipt, '$.ref.messageId') = json_extract(s.data, '$.messageId'))`;

const DATA = jsonOf(ANY_JSON);

/** Whether a mail the owner sent went to who the other is from, proven or not. One that can't be read went to nobody. */
function wentTo({ theirs, sent }: Record<string, unknown>): boolean {
  const from = mailIn.safeParse(DATA.safeParse(theirs).data).data?.from.toLowerCase();
  const mail = mailOut.safeParse(DATA.safeParse(sent).data).data;
  return !!from && !!mail && [...mail.to, ...mail.cc].some((address) => address.toLowerCase() === from);
}

/**
 * Whether a line that somebody waits for an answer is no longer true: the owner has written to them in the thread since.
 * A mail to somebody else, such as a forward, is no answer.
 */
const isAnswered = ({ kind, topic, woke }: Nudge): boolean =>
  ANSWERED.includes(kind) &&
  topic.startsWith(LOOK) &&
  getDb()
    .prepare(ANSWERED_SINCE)
    .all({ woke: JSON.stringify(woke) })
    .some(wentTo);

const HAS_CARD = `SELECT 1 FROM effects WHERE cause = ? AND state IN ('waiting', 'held', 'sending', 'unknown') LIMIT 1`;
const hasCard = ({ cause }: Nudge): boolean =>
  cause !== undefined && getDb().prepare(HAS_CARD).get(cause) !== undefined;

const OPEN_LINES = `SELECT * FROM nudges WHERE state IN ('new', 'ready', 'shown') AND kind IN ('reply', 'date', 'money')`;

/**
 * Ends the lines the owner has answered. The job `sent` does that for an address that is proven and was written to; here
 * also for anybody else, since "needs an answer" would be untrue. One with a card stays, and only the summary leaves it
 * out: to take a card back is for that stricter rule to say.
 */
function endAnswered(now: number): void {
  for (const n of nudgesIn(OPEN_LINES)) {
    if (hasCard(n) || !isAnswered(n)) continue;
    const others = getDb().prepare('SELECT key FROM nudges WHERE topic = ? AND key <> ?').all(n.topic, n.key);
    const keep = others.map(({ key }) => String(key));
    withdrawNudges(n.topic, { now, keep, shown: true, acted: true, why: ANSWERED_YOURSELF });
  }
}

/** As `deliver` does before it says anything: what is over, no longer so, or answered isn't told of. */
function tidy(now: number, agenda: readonly Meeting[] | undefined): void {
  expireNudges(now);
  if (agenda) dropStale(now, new Map(agenda.map((m) => [m.external, m])));
  for (const id of oldCards(now, CARDS_WAITING)) withdraw(id, CARD_TOO_OLD, now);
  settleNudges(now);
  endAnswered(now);
}

/**
 * The mails that wait for a model longer than an hour: for sorting, or for a look that hasn't begun or ended. None that
 * has a line already, or that the owner has put away. A mail that came back has a rule of its own.
 */
const NOT_SORTED = `SELECT * FROM inbox i WHERE +i.source = 'mail' AND i.kind = 'mail.new' AND i.trimmed IS NULL
  AND i.got <= :now - ${HOUR} AND json_valid(i.data) AND json_extract(i.data, '$.sorted') IS NULL
  AND json_extract(i.data, '$.bounced') IS NULL
  AND i.id IN (SELECT w.value FROM jobs j, ${wokeOf('j')} w WHERE j.runner = 'initiative'
    AND (j.ref = 'sort' OR j.state IN ('waiting', 'running')))
  AND i.id NOT IN (SELECT w.value FROM nudges n, ${wokeOf('n')} w)
  AND NOT EXISTS (SELECT 1 FROM inbox g WHERE g.source = 'mail' AND g.external = i.external AND g.kind = 'mail.gone')
ORDER BY i.id`;

function lineForUnsorted(item: InboxItem, now: number): number | undefined {
  const data = mailIn.safeParse(item.data).data;
  if (!data) return undefined;
  const person = personOf(item, data);
  return addNudge(lineOf({ item, data, ...(person && { person }) }, { kind: 'news', worth: 'digest' }), now);
}

/** The lines code wrote for mails nothing has sorted, by id, and how many it couldn't write. */
interface Unsorted {
  lines: ReadonlySet<number>;
  failed: number;
}

/**
 * Writes them, each by itself and before the summary's own transaction: one that can't be written would take the whole
 * summary with it, each time anew.
 */
function linesForUnsorted(now: number): Unsorted {
  const mails = getDb()
    .prepare(NOT_SORTED)
    .all({ now })
    .flatMap((row) => parseInbox(row) ?? [])
    .filter(({ id }) => !ofLiveMission(id));
  const lines = new Set<number>();
  let failed = 0;
  for (const item of mails) {
    try {
      const id = lineForUnsorted(item, now);
      if (id !== undefined) lines.add(id);
    } catch {
      failed++;
    }
  }
  return { lines, failed };
}

const WAITS = `SELECT * FROM nudges WHERE state IN ('new', 'ready') AND (after IS NULL OR after <= :now)
  AND (by IS NULL OR by > :now) ORDER BY at, id`;

/** Put off by the owner until this summary, and not for two hours. */
const isForSummary = (n: Nudge, config: Config): boolean =>
  n.shown !== undefined && n.after !== undefined && nextDigestAt(config, n.after - 1) === n.after;

/** The line as the summary tells it, with its channel settled as `digest`; undefined when it isn't told here. */
function pickOne(n: Nudge, at: GateAt): Nudge | undefined {
  const { config, now } = at;
  const { w, choice, weighed } = judgedForDigest(n, at);
  if (n.state === 'new') {
    if (choice.channel === 'now') return undefined;
    const channel = choice.channel === 'silent' ? 'silent' : 'digest';
    return chooseChannel(n.id, channel, weighed, now) && channel === 'digest' ? { ...n, weighed } : undefined;
  }
  if (w.most === 'silent') {
    dropNudge(n.id, "You said you don't want to hear of this.", now);
    return undefined;
  }
  if (n.channel === 'digest') return n;
  if (quieter(choice.channel, n.channel ?? 'silent') === 'now' && !isForSummary(n, config)) return undefined;
  return demoteNudge(n.id, weighed, now) ? { ...n, weighed } : undefined;
}

/** When the last summary came. None did yet: undefined. */
function lastShown(now: number): number | undefined {
  const last = getDb().prepare('SELECT max(shown) AS shown FROM digests WHERE shown <= ?').get(now)?.shown;
  return typeof last === 'number' ? last : undefined;
}

/**
 * What the summary tells of what waits. What may interrupt at once is left to `deliver`, and so is what the owner
 * pressed for; what waits for a pause comes here, or its notification would follow the summary's. A line whose
 * conversation is about to be looked at waits for that, but not for ever: a model that is busy all day keeps no mail
 * from the owner. One of sorting waits an hour, any other until one summary went without it, and one that stands for a
 * mail nothing has sorted not at all.
 */
function pick(at: GateAt, unsorted: Unsorted): Nudge[] {
  const { now } = at;
  const free = new Set([...openNudges('new', now), ...openNudges('ready', now)].map(({ id }) => id));
  const last = lastShown(now);
  const wasPassedOver = (n: Nudge) => last !== undefined && Math.max(n.made, n.after ?? 0) <= last;
  const mayTell = (n: Nudge) =>
    free.has(n.id) || unsorted.lines.has(n.id) || (n.said.by === 'sort' && n.made <= now - HOUR) || wasPassedOver(n);
  return nudgesIn(WAITS, { now })
    .filter((n) => !n.said.asked && mayTell(n) && !isAnswered(n))
    .flatMap((n) => pickOne(n, at) ?? []);
}

/** Ended because its time was over, before the owner heard of it, and no summary has said so. */
const TOO_LATE = `SELECT * FROM nudges n WHERE state = 'ended' AND ended_why = 'expired' AND shown IS NULL
  AND digest IS NULL AND changed >= :since AND changed <= :now
  AND NOT EXISTS (SELECT 1 FROM nudges l WHERE l.topic = n.topic AND l.kind = n.kind AND l.id > n.id
    AND l.state <> 'silent') ORDER BY at, id`;

const WENT_BEFORE = `SELECT 1 FROM inbox WHERE source = 'calendar' AND external = :external AND kind = 'event.gone'
  AND at >= :made AND at < :by LIMIT 1`;

/**
 * What came too late to be told. Not what the owner never wants to hear of, what a newer line replaced, what they have
 * answered, or what is no longer so: an event that changed again, or that went before the line's time was over. One that
 * left the calendar's window later is just past.
 */
function tooLate(at: GateAt, since: number, agenda: readonly Meeting[]): Nudge[] {
  const now = new Map(agenda.map((m) => [m.external, m.rev]));
  const isOff = ({ about, made, by = 0 }: Nudge) =>
    about?.events.some(
      ({ external, rev }) =>
        (now.has(external) && now.get(external) !== rev) ||
        (rev !== null && getDb().prepare(WENT_BEFORE).get({ external, made, by }) !== undefined),
    );
  return nudgesIn(TOO_LATE, { since, now: at.now }).filter(
    (n) => !isOff(n) && !isAnswered(n) && judgedForDigest(n, at).w.most !== 'silent',
  );
}

/** The lines of before setup that are on the page and were in no summary yet (old.ts). */
const FROM_BEFORE = `SELECT * FROM nudges WHERE state = 'shown' AND digest IS NULL AND substr(key, 1, 4) = 'old|'`;

/** What the owner was told of and may still answer: a mail, or a card. */
const UNANSWERED = `SELECT * FROM nudges n WHERE state = 'shown' AND (kind IN ('reply', 'date', 'money', 'follow')
  OR EXISTS (SELECT 1 FROM effects e WHERE e.cause = n.cause AND e.state IN ('waiting', 'held', 'unknown')))`;

/** Whom the mail behind a line says it is from, to count people and not conversations. */
function fromOf(n: Nudge): string | undefined {
  const row = getDb()
    .prepare('SELECT * FROM inbox WHERE id = ?')
    .get(n.woke[0] ?? 0);
  return mailIn.safeParse(row && parseInbox(row)?.data).data?.from.toLowerCase();
}

const asLine = (n: Nudge, is?: DigestLine['is']): DigestLine => {
  const from = is === 'old' ? fromOf(n) : undefined;
  const because = n.weighed?.because;
  return {
    ...{ id: n.id, kind: n.kind, at: n.at, loss: n.said.loss },
    ...(because && { because }),
    ...(from && { from }),
    ...(is && { is }),
  };
};

/** The newest way of each state of an event that the map was asked for (jobs.ts writes them hours ahead). */
function waysKnown(now: number): Map<string, DayWay> {
  const rows = nudgesIn("SELECT * FROM nudges WHERE kind = 'leave' AND made > :since ORDER BY id", {
    since: now - 3 * DAY,
  });
  const ways = new Map<string, DayWay>();
  for (const { about, state, endedWhy } of rows) {
    const [event] = about?.events ?? [];
    if (!event || endedWhy === 'withdrawn') continue;
    if (about?.travel) ways.set(wayName(event), about.travel);
    else if (state === 'silent') ways.set(wayName(event), 'unknown');
  }
  return ways;
}

const FORECAST = z.object({
  unit: z.string(),
  hours: z.array(
    z.object({
      hour: z.int(),
      temp: z.number(),
      code: z.number(),
      rain: z.number().optional(),
      day: z.boolean(),
    }),
  ),
});

/** The switches of the sources. One that has none yet, such as the weather, is off. */
const isSourceOn = (config: Config, name: string): boolean =>
  (config.sources as Record<string, boolean | undefined>)[name] === true;

const FORECAST_FOR = `SELECT * FROM inbox WHERE source = 'weather' AND external = ? AND kind = 'weather.forecast'
ORDER BY id DESC LIMIT 1`;

/** The forecast for a day, while the weather is watched and a place is set. */
function forecastFor(config: Config, day: number): Forecast | undefined {
  if (!isSourceOn(config, 'weather') || !config.location?.trim()) return undefined;
  const row = getDb()
    .prepare(FORECAST_FOR)
    .get(dayName(new Date(day)));
  return FORECAST.safeParse(row && parseInbox(row)?.data).data;
}

const YOURS = { calendar: 'your calendar', reminders: 'your reminders', mail: 'your mail' } as const;
type Readable = keyof typeof YOURS;
const READABLE = Object.keys(YOURS) as Readable[];

/** What a source that is on can't say now, or said too long ago; undefined when all of it is here. */
function unreadSaid(name: Readable, now: number): string | undefined {
  const row = parseSource(getDb().prepare('SELECT * FROM sources WHERE name = ?').get(name));
  const isCut = !row || row.cursor === undefined || row.state === 'denied' || row.state === 'failed';
  // Mail that can't be reached keeps the time of its last mail, which may be long ago on a good day.
  if (isCut || (name === 'mail' && row.state === 'offline'))
    return `Quail can't read ${YOURS[name]} now, so this summary may lack some of it.`;
  if (name !== 'mail' && row.looked !== undefined && now - row.looked > HOUR) {
    const clock = clockSaid(row.looked);
    const when = isSameDay(row.looked, now) ? clock : `${clock} on ${daySaid(row.looked)}`;
    return `Quail last read ${YOURS[name]} at ${when}. What changed since isn't here.`;
  }
  return row.state === 'limited' && row.said ? plainLine(row.said) : undefined;
}

/** What each source that is on couldn't say, by its name. */
const unreadSources = (config: Config, now: number): Map<SourceName, string> =>
  new Map(
    READABLE.filter((name) => isSourceOn(config, name)).flatMap((name) => {
      const said = unreadSaid(name, now);
      return said ? [[name, said] as const] : [];
    }),
  );

/** The other sources, as the owner would call what they read. */
const OTHERS: Record<Exclude<SourceName, Readable>, string> = {
  messages: 'your messages',
  contacts: 'your contacts',
  apps: 'which app you use',
  screen: 'your screen',
  weather: 'the weather forecast',
  pages: 'the pages a mission waits for',
  schedules: 'your schedules',
  quail: 'its own records',
};

/** What the gate left to this summary, since the day had no interruption left. */
const LEFT = "SELECT * FROM notices WHERE way = 'summary' AND went > ? ORDER BY id";
const noticesLeft = (since: number): AssistantNotice[] =>
  getDb()
    .prepare(LEFT)
    .all(since)
    .flatMap((row) => parseNotice(row)?.notice ?? []);

/**
 * Adds the sources without a switch that the owner was to be told of and that still fail. Gives how many of all the
 * notices of sources were left to this summary and are still so: nothing else tells of those.
 */
function addFailedSources(unread: Map<SourceName, string>, since: number): number {
  const sources = (notices: readonly AssistantNotice[]) =>
    new Set(notices.flatMap((n) => (n.what === 'source' ? [n.source] : [])));
  const left = sources(noticesLeft(since));
  for (const name of new Set([...left, ...sources(openNotices().map(({ notice }) => notice))])) {
    if (!Object.hasOwn(OTHERS, name)) continue;
    const state = parseSource(getDb().prepare('SELECT * FROM sources WHERE name = ?').get(name))?.state;
    if (state !== 'denied' && state !== 'failed') continue;
    const what = OTHERS[name as keyof typeof OTHERS];
    unread.set(name, `Quail can't read ${what} now, so this summary may lack some of it.`);
  }
  return [...left].filter((name) => unread.has(name)).length;
}

/** What quail gave up since the last summary (src/keeper/work.ts). By when it was written: all of `quail` is many rows. */
const GIVEN_UP = `SELECT * FROM inbox i WHERE +i.source = 'quail' AND i.kind = 'job.failed' AND i.trimmed IS NULL
  AND i.got > :since AND i.got <= :now ORDER BY i.id`;

/**
 * Whether a line by code stands for each mail of a job that was given up: then the line says it, and better. :external is
 * the row's, 'job:<id>'.
 */
const HAS_LINES = `SELECT count(*) AS mails, count(n.id) AS lines FROM jobs j, ${wokeOf('j')} w
  JOIN inbox m ON m.id = w.value LEFT JOIN nudges n ON n.key = 'sort|' || m.external
WHERE j.id = CAST(substr(:external, 5) AS INTEGER) AND j.runner = 'initiative' AND +m.source = 'mail'`;

/** As long as the sentence of a job that was given up may be: it names what the job was about. */
const GAVE_UP_MOST = 240;

function givenUp(since: number, now: number): string[] {
  const said = getDb()
    .prepare(GIVEN_UP)
    .all({ since, now })
    .flatMap((row) => parseInbox(row) ?? [])
    .filter(({ id, external }) => {
      const found = getDb().prepare(HAS_LINES).get({ external });
      const hasLines = Number(found?.mails) > 0 && found?.mails === found?.lines;
      return !hasLines && !ofLiveMission(id);
    })
    .map(({ title }) => cleaned(title, UNREADABLE, GAVE_UP_MOST));
  return [...new Set(said)];
}

const DID_ITSELF = `SELECT * FROM effects WHERE decided_by = 'grant' AND state = 'done' AND changed >= :since
  AND changed <= :now ORDER BY changed, id`;
const DID = z.object({ did: z.array(z.int()) });

/** The acts the last summaries told of: one done in the very moment of a summary is in both stretches of time. */
function toldDids(): Set<number> {
  const bodies = getDb().prepare('SELECT body FROM digests ORDER BY id DESC LIMIT 4').all();
  const idsOf = (body: unknown): number[] => {
    try {
      return DID.safeParse(JSON.parse(String(body))).data?.did ?? [];
    } catch {
      return [];
    }
  };
  return new Set(bodies.flatMap(({ body }) => idsOf(body)));
}

/** How many mails one act put away, by its receipt; 1 for every other act. */
function countIn({ receipt }: EffectRow): number {
  const done = (receipt?.ref as { done?: unknown } | undefined)?.done;
  return Array.isArray(done) ? done.length : 1;
}

/** An act as didLines() reads it. One that can't be read was done all the same. */
export function didOf(row: unknown): Did {
  const effect = parseEffect(row);
  const { id, kind, scope } = row as Record<string, unknown>;
  const text = effect ? cleaned(effect.receipt?.text ?? effect.shown.title, UNREADABLE) : UNREADABLE;
  return { id: Number(id), kind: String(kind), scope: String(scope), text, count: effect ? countIn(effect) : 1 };
}

/** What a standing yes let through since the last summary. */
const didSince = (since: number, now: number): Did[] => {
  const told = toldDids();
  return getDb()
    .prepare(DID_ITSELF)
    .all({ since, now })
    .map(didOf)
    .filter(({ id }) => !told.has(id));
};

const heldUntil = (to: number): number[] =>
  getDb()
    .prepare("SELECT id FROM effects WHERE state = 'held' AND due < ? ORDER BY due, id")
    .all(to)
    .map(({ id }) => Number(id));

/**
 * The mails kept to quail itself since the last summary, each once, without one that another line is about. The plus is
 * there as in ANSWERED_SINCE: without it every mail is read for every silent line.
 */
const QUIET = `SELECT count(DISTINCT i.id) AS n FROM nudges q, ${wokeOf('q')} w JOIN inbox i ON i.id = w.value
WHERE q.state = 'silent' AND q.reaction IS NULL AND q.changed > :since AND q.changed <= :now AND +i.source = 'mail'
  AND i.id NOT IN (SELECT v.value FROM nudges o, ${wokeOf('o')} v WHERE o.state IN ('new', 'ready', 'shown'))`;

const quietSince = (since: number, now: number): number => Number(getDb().prepare(QUIET).get({ since, now })?.n ?? 0);

/** News of missions that waits for its notification, or that the gate left to this summary. */
function missionNews(since: number): string[] {
  return [...noticesLeft(since), ...openNotices().map(({ notice }) => notice)].flatMap((notice) => {
    if (notice.what !== 'mission') return [];
    const what = notice.came === 'done' ? 'Done' : 'Back with you';
    return [`${what}: ${cleaned(notice.title ?? '', 'a mission')}`];
  });
}

/** The notices the summary says itself. What it can't say, such as that something may have been sent, goes its own way. */
function endNoticesSaid(body: DigestBody, unread: ReadonlyMap<SourceName, string>, now: number): void {
  for (const { id, notice } of openNotices()) {
    const isSaid =
      notice.what === 'mission' ||
      (notice.what === 'waiting' && body.waiting > 0) ||
      (notice.what === 'source' && unread.has(notice.source));
    if (isSaid) endNotice(id, { way: 'summary', counts: false, now });
  }
}

/** From when on a summary covers what happened: the last one, or when quail began to give them. */
const sinceWhen = (now: number): number => lastShown(now) ?? Math.min(beganAt(now) ?? now, now);

/** How many cards wait for the owner. */
const cardsWaiting = (now: number): number =>
  Number(getDb().prepare("SELECT count(*) AS n FROM effects WHERE state = 'waiting' AND expires > ?").get(now)?.n ?? 0);

/** The statements that read mails, so that a test can hold on to how SQLite goes about each. */
export const DIGEST_SQL = {
  ANSWERED_SINCE,
  NOT_SORTED,
  WENT_BEFORE,
  GIVEN_UP,
  HAS_LINES,
  QUIET,
  FORECAST_FOR,
} as const;

/** The lines of a summary, each in one list. */
interface Picked {
  told: Nudge[];
  late: Nudge[];
  before: Nudge[];
  open: Nudge[];
}

function pickAll(at: GateAt, since: number, agenda: readonly Meeting[], unsorted: Unsorted): Picked {
  // Before `told` is shown, or it would be open at once.
  const before = nudgesIn(FROM_BEFORE);
  const open = nudgesIn(UNANSWERED).filter((n) => !before.some(({ id }) => id === n.id) && !isAnswered(n));
  return { before, open, told: pick(at, unsorted), late: tooLate(at, since, agenda) };
}

/** Notes on each line that this summary told it. */
function noteTold({ told, late, before }: Picked, digest: number, now: number): void {
  for (const { id } of told)
    if (!showNudge(id, { now, digest, way: 'summary', counts: false }))
      throw new Error(`The line ${id} is in the summary, and could not be noted as told.`);
  // `digest` alone: a line that ended can't be shown any more, and one from before is on the page already.
  const note = getDb().prepare('UPDATE nudges SET digest = ? WHERE id = ?');
  for (const { id } of [...late, ...before]) note.run(digest, id);
}

/**
 * Makes the summary that is due, in one transaction with all that it says: its lines are `shown` with its id, its notice
 * waits for the gate. So a crash leaves all of it, and the gate shows it at the next start, or none, and it is made
 * then. Of two keepers the second finds the slot taken. Undefined when none is due any more.
 */
function makeDigest(at: GateAt, unsorted: Unsorted): { lines: number; isTold: boolean } | undefined {
  const { config, now } = at;
  const slot = slotDue(at);
  if (slot === undefined) return undefined;
  const since = sinceWhen(now);
  const agenda = agendaNow({ from: Number.NEGATIVE_INFINITY, to: Number.POSITIVE_INFINITY })?.meetings;
  tidy(now, agenda);
  const picked = pickAll(at, since, agenda ?? [], unsorted);
  const { told, late, before, open } = picked;
  const unread = unreadSources(config, now);
  const left = addFailedSources(unread, since);
  const unwritten = unsorted.failed
    ? [`Quail couldn't write a line for ${countOf(unsorted.failed, 'mail')} it hasn't sorted yet.`]
    : [];
  const { from, to } = dayOf(now);
  const forecast = forecastFor(config, from);
  const body = composeDigest({
    ...{ now, meetings: agenda ?? [], ways: waysKnown(now), ...(forecast && { forecast }) },
    ...{ reminders: openReminders(), missions: missionNews(since), did: didSince(since, now), home: homedir() },
    ...{
      held: heldUntil(to),
      waiting: cardsWaiting(now),
      quiet: quietSince(since, now),
      unread: [...unread.values(), ...unwritten],
      failed: givenUp(since, now),
    },
    lines: [
      ...told.map((n) => asLine(n, unsorted.lines.has(n.id) ? 'unsorted' : undefined)),
      ...late.map((n) => asLine(n, 'late')),
      ...before.map((n) => asLine(n, 'old')),
      ...open.map((n) => asLine(n, 'open')),
    ],
  });
  const id = addDigest({ slot, since, body: body as unknown as Json }, now);
  if (id === undefined) return undefined;
  noteTold(picked, id, now);
  const count = digestCount(body, left);
  const events = body.events.length + body.reminders.length > 0;
  // Nothing in it: the page has it, and nobody is told that there is nothing.
  const isTold = count > 0 || events;
  if (isTold) {
    endNoticesSaid(body, unread, now);
    askNotice({ what: 'digest', digest: id, count, events, day: body.day }, now);
  }
  return { lines: told.length + late.length + before.length, isTold };
}

/**
 * The notice of a summary as it is true now: after a crash it can go up on a later day, when "tomorrow" is another one,
 * and then it names none. Undefined when the day was all it had to say.
 */
export function asOfNow(n: AssistantNotice, now: number): AssistantNotice | undefined {
  if (n.what !== 'digest') return n;
  const made = getDb().prepare('SELECT shown FROM digests WHERE id = ?').get(n.digest)?.shown;
  if (typeof made !== 'number' || isSameDay(made, now)) return n;
  return n.count ? { ...n, events: false } : undefined;
}

/** The job `digest`. Gives the line for the log, which names nothing. */
export function tellDigest(gate: Pick<KeeperParts, 'show'> & { at(): GateAt }): string {
  const at = gate.at();
  if (slotDue(at) === undefined) return 'Summary: none is due.';
  const unsorted = linesForUnsorted(at.now);
  const made = inTransaction(() => makeDigest(at, unsorted));
  if (!made) return 'Summary: none is due.';
  if (!made.isTold) return 'Summary: nothing new.';
  tellNotices(gate);
  return `Summary: ${countOf(made.lines, 'line')}.`;
}
