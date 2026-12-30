import { z } from 'zod';
import { FROM_THE_APPS } from '../apple';
import { fromSite, join, type Label, savable } from '../autonomy/label';
import { stampOf } from '../calendar';
import type { Config } from '../config';
import { agendaNow, type Meeting, parseMeeting } from '../keeper/agenda';
import type { InboxItem, Job, Match } from '../keeper/types';
import { mailIn, mailOut } from '../mail/data';
import { ofLiveMission, parseEffect, parseInbox, withdraw } from '../store/assistant';
import { getDb, inTransaction } from '../store/db';
import {
  addNudge,
  chooseChannel,
  liveTones,
  type NewNudge,
  type Nudge,
  type NudgeWeighed,
  parseNudge,
  type SetOut,
  withdrawNudges,
} from '../store/nudges';
import { plainLine } from '../util/text';
import {
  agendaRules,
  bounceRule,
  type EventChange,
  followRule,
  isOwnersChange,
  leaveKey,
  leaveRule,
  noWayRule,
  type Made as Said,
  workingDaysAfter,
} from './rules';
import { fromFor, isAddress, wayKey, wayTo } from './travel';

/**
 * The jobs of the runner `nudges` that make what code says by itself (10 of
 * docs/superpowers/specs/2026-12-27-assistant/spec-initiative.md): `agenda`, `way:<key>`, `sent:<thread>`,
 * `follow:<messageId>` and `bounce:<messageId>`. Each reads its rows and the agenda, asks the rules in rules.ts, and
 * writes what they made under its key, so a job that runs twice says nothing twice. None asks a model.
 */

/** The ref of the job that reads the calendar's rows. The others are a name, a colon and what they are about. */
export const AGENDA = 'agenda';
const WAY = 'way:';
const SENT = 'sent:';
const FOLLOW = 'follow:';
const BOUNCE = 'bounce:';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
/** How far ahead quail works out when to leave. */
const AHEAD_MS = 18 * HOUR;
/** The most ways asked of the map in 24 hours, counted from the rows. */
const WAYS_A_DAY = 20;
/** How long the owner has for an answer before quail says nobody gave one. */
const FOLLOW_DAYS = 3;

/** Why a card goes that waited to answer a mail the owner answered themselves. */
export const ANSWERED_YOURSELF = 'You answered it yourself.';
/** Why a reminder to leave goes that another start replaced. */
const OTHER_WAY = 'Quail worked the way out again.';

/** A row the map knew no way for: kept to itself, and weighed by nobody. */
const NO_WAY: NudgeWeighed = {
  ...{ glad: 0, most: 'silent', least: 'silent', because: 'worth' },
  worth: { silent: 0, digest: 0, break: 0, now: 0 },
};

/** The label of a nudge: what the rows behind it hold, as it can be read back. */
const labelOf = (...labels: readonly Label[]): Label =>
  savable(labels.length ? join(labels[0], ...labels.slice(1)) : FROM_THE_APPS);

/** Writes what a rule made; whether it is new. */
const write = (made: Said, label: Label, now: number): boolean =>
  addNudge({ ...made, label } as NewNudge, now) !== undefined;

// --- The calendar ------------------------------------------------------------------------------------------------

const EVENT_KINDS = ['event.new', 'event.changed', 'event.gone'] as const;
type EventKind = (typeof EVENT_KINDS)[number];

/** A row of the calendar's that says that an event came, changed or went, as against one that is only soon. */
export const isEventChange = ({ source, kind }: Pick<InboxItem, 'source' | 'kind'>): boolean =>
  source === 'calendar' && (EVENT_KINDS as readonly string[]).includes(kind);

/** An event's titles and places come from whoever invited the owner: on one line, without what nobody can see. */
const cleaned = (m: Meeting | undefined): Meeting | undefined =>
  m && { ...m, title: plainLine(m.title), place: plainLine(m.place) };

/**
 * The uids a receipt of quail's may name an event by: the one Calendar keeps a changed date of a series under
 * (Occurrence.ownUid, which `idOf` gives an act), the series' own, or the event's name without a copy's number.
 */
const uidsOf = (m: Meeting): string[] => [
  ...(m.ownUid ? [m.ownUid] : []),
  m.external.split('/')[0],
  m.external.replace(/#\d+$/, ''),
];

/** What quail's own acts did in the calendar, by their receipts: the uid, where it went to, and where from. */
const MADE = z.union([
  z
    .object({ uid: z.string(), start: z.string(), place: z.string().optional() })
    .transform(({ uid, start, place }) => ({ uid, to: start, back: undefined as string | undefined, place })),
  z
    .object({ uid: z.string(), from: z.object({ start: z.string() }), to: z.object({ start: z.string() }) })
    .transform(({ uid, from, to }) => ({
      uid,
      to: to.start,
      back: from.start as string | undefined,
      place: undefined,
    })),
]);
type Made = z.infer<typeof MADE>;

const stamp = (at: number): string => stampOf(new Date(at));

/**
 * Whether a change is exactly one of quail's acts, or its undo: the same event, from the start the receipt names to
 * the one it names, its place as it was. Anything else, such as the organiser moving it on later, or back to where quail
 * put it, or a new place at the same time, is somebody else's.
 */
function isTheAct(kind: EventKind, was: Meeting | undefined, now: Meeting | undefined, made: Made, undone: boolean) {
  if (!was)
    return kind === 'event.new' && !!now && stamp(now.start) === made.to && (made.place ?? now.place) === now.place;
  if (!now) return kind === 'event.gone' && undone && made.back === undefined && stamp(was.start) === made.to;
  if (made.back === undefined || was.place !== now.place) return false;
  const forth = stamp(was.start) === made.back && stamp(now.start) === made.to;
  const back = stamp(was.start) === made.to && stamp(now.start) === made.back;
  return forth || (undone && back);
}

/** Whether quail did this change, for the owner, in the day before the look: an act of its own, or its undo. */
function quailDid(row: InboxItem, kind: EventKind, was: Meeting | undefined, now: Meeting | undefined): boolean {
  const m = now ?? was;
  if (!m) return false;
  const uids = uidsOf(m);
  const effects = getDb()
    .prepare(
      `SELECT * FROM effects WHERE kind IN ('event.add', 'event.move') AND state IN ('done', 'undone')
       AND made <= :at AND changed > :since`,
    )
    // Proposed before the look, and done or undone in the day before it, or since: an undo comes later.
    .all({ at: row.at, since: row.at - DAY });
  return effects.some((one) => {
    const effect = parseEffect(one);
    const made = MADE.safeParse(effect?.receipt?.ref).data;
    return !!effect && !!made && uids.includes(made.uid) && isTheAct(kind, was, now, made, effect.state === 'undone');
  });
}

/**
 * Whose change it is. Every row of the calendar's has the same label (FROM_THE_APPS: Calendar says nobody's name), so
 * the owner's own is told by the event: theirs alone before and after (isOwnersChange). Quail's is told by its receipt.
 */
const isOwn = (row: InboxItem, kind: EventKind, was: Meeting | undefined, now: Meeting | undefined): boolean =>
  isOwnersChange(was, now) || quailDid(row, kind, was, now);

/** A row of the calendar's as the rules read it; undefined for one that isn't, or can't be read. */
function changeOf(row: InboxItem): EventChange | undefined {
  if (!isEventChange(row) || ofLiveMission(row.id)) return undefined;
  const data = row.data as { now?: unknown; was?: unknown } | undefined;
  const [rawNow, rawWas] = [parseMeeting(data?.now), parseMeeting(data?.was)];
  const [now, was] = [cleaned(rawNow), cleaned(rawWas)];
  if (!now && !was) return undefined;
  const kind = row.kind as EventKind;
  return {
    ...{ id: row.id, at: row.at, kind, external: row.external, rev: row.rev ?? '' },
    ...(now && { now }),
    ...(was && { was }),
    own: isOwn(row, kind, rawWas, rawNow),
  };
}

/** The whole window the calendar was read for, its titles and places cleaned. */
const wholeAgenda = (): Meeting[] | undefined =>
  agendaNow({ from: Number.NEGATIVE_INFINITY, to: Number.POSITIVE_INFINITY })?.meetings.flatMap(
    (m) => cleaned(m) ?? [],
  );

/** The job `agenda`: `moved` and `clash` from the rows that woke it. It takes nothing back: dropStale does. */
export function agendaJob(job: Job, now: number): string {
  const agenda = wholeAgenda();
  if (!agenda) return "Calendar: quail can't read it now, so it said nothing of it.";
  const changes = job.woke.flatMap((row) => changeOf(row) ?? []);
  const labels = new Map(job.woke.map((row) => [row.id, row.label]));
  const made = agendaRules(changes, agenda, now);
  const added = made.filter((m) => write(m, labelOf(...m.woke.flatMap((id) => labels.get(id) ?? [])), now)).length;
  return `Calendar: ${added} of ${made.length} things to say from ${changes.length} changes.`;
}

// --- When to leave -----------------------------------------------------------------------------------------------

/** The owner said yes to it, or pressed "Tell me when to leave" for it. Only these go to the map. */
function isYes(m: Meeting, sooner: ReadonlySet<string>): boolean {
  return m.accepted === true || sooner.has(m.external.split('/')[0]);
}

const soonerEvents = (): Set<string> =>
  new Set(
    liveTones()
      .filter((t) => t.say === 'sooner' && t.person.startsWith('event:'))
      .map((t) => t.person.slice('event:'.length)),
  );

/** The events quail may work out a way to: said yes to, not a day out, starting in the next 18 hours, at an address. */
function waysAhead(meetings: readonly Meeting[], now: number): Meeting[] {
  const sooner = soonerEvents();
  return meetings.filter(
    (m) => isYes(m, sooner) && !m.allDay && m.start > now && m.start <= now + AHEAD_MS && isAddress(m.place),
  );
}

const hasNudge = (key: string): boolean => getDb().prepare('SELECT 1 FROM nudges WHERE key = ?').get(key) !== undefined;

/**
 * How often the map was asked in the 24 hours before: a row for each way it answered, and a failed job for each it
 * didn't, which would otherwise be asked again every hour and never be counted.
 */
const WAYS_ASKED = `SELECT (SELECT count(*) FROM nudges WHERE key LIKE 'leave|%' AND made > :since)
  + (SELECT count(*) FROM jobs WHERE runner = 'nudges' AND ref LIKE 'way:%' AND state = 'failed' AND changed > :since)
  AS n`;

const waysToday = (now: number): number =>
  Number(
    getDb()
      .prepare(WAYS_ASKED)
      .get({ since: now - DAY })?.n ?? 0,
  );

/** What the newest reminder to leave for an event, of any state of it, set out from: undefined for one from home. */
function setOutOf(external: string): SetOut | undefined {
  const prefix = `leave|${external}|`;
  const row = getDb()
    .prepare('SELECT * FROM nudges WHERE substr(key, 1, length(?)) = ? ORDER BY id DESC LIMIT 1')
    .get(prefix, prefix);
  return row ? parseNudge(row)?.about?.setOut : undefined;
}

/**
 * Where the owner sets out for `m`. Once the event before it is over the calendar may no longer have it, and fromFor
 * would say home: then the place the last reminder for `m` set out from still holds, through a new title or guest.
 */
function originOf(
  config: Config,
  meetings: readonly Meeting[],
  m: Meeting,
  now: number,
): { from: string; setOut?: SetOut } | undefined {
  const kept = setOutOf(m.external);
  if (kept && kept.end <= now) return { from: kept.from, setOut: kept };
  const found = fromFor(config, meetings, m);
  if (!found?.prior) return found && { from: found.from };
  return { from: found.from, setOut: { external: found.prior.external, end: found.prior.end, from: found.from } };
}

/** The meetings around the next 18 hours, the one before an event included. */
const meetingsNear = (now: number): Meeting[] | undefined =>
  agendaNow({ from: now - 4 * HOUR, to: now + AHEAD_MS + HOUR })?.meetings.flatMap((m) => cleaned(m) ?? []);

/**
 * The refs `way:<external>|<rev>|<wayKey>` that are due: one for each state of each event, and each start, that no
 * nudge has a key for in any state, so one is asked about once, also when the map didn't know it. At most 20 a day.
 */
export function waysDue(config: Config, now: number): string[] {
  const by = config.assistant.travelBy;
  if (by === 'off') return [];
  const meetings = meetingsNear(now);
  if (!meetings) return [];
  const room = WAYS_A_DAY - waysToday(now);
  const refs = waysAhead(meetings, now).flatMap((m) => {
    const from = originOf(config, meetings, m, now);
    if (!from) return [];
    const key = wayKey(from.from, by);
    return hasNudge(leaveKey(m, key)) ? [] : [`${WAY}${m.external}|${m.rev}|${key}`];
  });
  return refs.slice(0, Math.max(0, room));
}

/** The event, its rev and the way's key of a ref; the event's name may hold the sign itself. */
function wayRef(ref: string): { external: string; rev: string; key: string } | undefined {
  const parts = ref.slice(WAY.length).split('|');
  const [key, rev] = [parts.pop(), parts.pop()];
  return key && rev && parts.length ? { external: parts.join('|'), rev, key } : undefined;
}

/**
 * The job `way:<key>`: asks the map, and writes the reminder to leave with its time, or, when the map knows no way, a
 * row it keeps to itself. When the event or the start changed meanwhile it does nothing: another ref is due for that.
 */
export async function wayJob(config: Config, ref: string, now: number, signal: AbortSignal): Promise<string> {
  const asked = wayRef(ref);
  const meetings = meetingsNear(now);
  const m = meetings?.find((one) => one.external === asked?.external && one.rev === asked?.rev);
  const by = config.assistant.travelBy;
  if (!asked || !meetings || !m || by === 'off' || !waysAhead(meetings, now).includes(m))
    return 'Way: the event changed meanwhile.';
  const from = originOf(config, meetings, m, now);
  if (!from || wayKey(from.from, by) !== asked.key) return 'Way: where you leave from changed meanwhile.';
  const key = leaveKey(m, asked.key);
  if (hasNudge(key)) return 'Way: asked already.';
  const way = await wayTo(config, m.place, from.from, signal);
  const calendar = labelOf(FROM_THE_APPS);
  if (!way) {
    const id = addNudge({ ...noWayRule(m, { key: asked.key, setOut: from.setOut, now }), label: calendar }, now);
    if (id !== undefined) chooseChannel(id, 'silent', NO_WAY, now);
    return 'Way: the map knows none.';
  }
  const made = leaveRule(m, { way, key: asked.key, setOut: from.setOut });
  inTransaction(() => {
    write(made, labelOf(calendar, fromSite('openstreetmap.org')), now);
    const topic = made.topic;
    withdrawNudges(topic, { now, kinds: ['leave'], keep: [key], shown: true, acted: false, why: OTHER_WAY });
  });
  return 'Way: worked out.';
}

// --- Mail ----------------------------------------------------------------------------------------------------------

/** A mail the owner sent just now, as the mail source wrote it; undefined for one from before setup, or not theirs. */
function sentOf(row: InboxItem) {
  if (row.source !== 'mail' || row.kind !== 'mail.sent' || row.who !== 'owner') return undefined;
  const data = mailOut.safeParse(row.data).data;
  return data && !data.old ? data : undefined;
}

/** The ref for a row the runner wakes a job of this file for, or undefined. */
export function refFor(row: InboxItem): string | undefined {
  if (isEventChange(row)) return AGENDA;
  if (sentOf(row)) return `${SENT}${row.thread ?? row.external}`;
  const bounced =
    row.source === 'mail' && row.kind === 'mail.new' ? mailIn.safeParse(row.data).data?.bounced : undefined;
  return bounced ? `${BOUNCE}${bounced}` : undefined;
}

const OPEN_IN = `SELECT * FROM nudges WHERE topic = ? AND state IN ('new', 'ready', 'shown')`;

/** What quail still wants to say about a thread, by the person it is about. */
const openAbout = (topic: string): Nudge[] =>
  getDb()
    .prepare(OPEN_IN)
    .all(topic)
    .flatMap((row) => parseNudge(row) ?? []);

/** A held mail that would answer them too: the owner did, so it doesn't go. */
const heldMails = (cause: string): number[] =>
  getDb()
    .prepare("SELECT id FROM effects WHERE cause = ? AND state = 'held' AND kind IN ('mail.send', 'mail.sendFiles')")
    .all(cause)
    .map(({ id }) => Number(id));

/** Ends what quail had to say about the people a mail of the owner's went to, and the cards that would answer them. */
function answeredYourself(thread: string | undefined, people: readonly string[], now: number): number {
  if (!thread) return 0;
  const topic = `mail:${thread}`;
  const open = openAbout(topic);
  const answered = open.filter((n) => n.person?.startsWith('mail:') && people.includes(n.person.slice(5)));
  if (!answered.length) return 0;
  const keep = open.filter((n) => !answered.includes(n)).map(({ key }) => key);
  return inTransaction(() => {
    const ended = withdrawNudges(topic, { now, keep, shown: true, acted: true, why: ANSWERED_YOURSELF });
    for (const cause of answered.flatMap((n) => n.cause ?? []))
      for (const id of heldMails(cause)) withdraw(id, ANSWERED_YOURSELF, now);
    return ended;
  });
}

const WAIT = `INSERT INTO waits (runner, ref, match, since, until, made, changed)
SELECT 'nudges', :ref, :match, :since, :until, :now, :now
WHERE NOT EXISTS (SELECT 1 FROM waits WHERE runner = 'nudges' AND ref = :ref)`;

/** A question to one person: then nobody else can be the one who doesn't answer. */
const asksOne = (to: readonly string[], text: string | undefined): boolean => to.length === 1 && /\?/.test(text ?? '');

/**
 * The job `sent:<thread>`: the owner answered somebody. What quail had to say about them in the thread ends, with the
 * cards that would have answered. A question to one person waits three working days for an answer (follow).
 */
export function sentJob(job: Job, now: number): string {
  let ended = 0;
  let waits = 0;
  for (const row of job.woke) {
    const mail = sentOf(row);
    // A mail quail sent is no answer the owner wrote themselves, and no question of theirs.
    if (!mail || ofLiveMission(row.id) || (mail.messageId && sentByQuail(mail.messageId))) continue;
    const people = [...new Set([...mail.to, ...mail.cc].map((a) => a.toLowerCase()))];
    ended += answeredYourself(row.thread, people, now);
    if (!mail.messageId || !asksOne(people, row.body)) continue;
    const match: Match = { is: 'reply', messageIds: [mail.messageId] };
    const until = workingDaysAfter(row.at, FOLLOW_DAYS);
    const ref = `${FOLLOW}${mail.messageId}`;
    waits += Number(
      getDb()
        .prepare(WAIT)
        .run({ ref, match: JSON.stringify(match), since: row.id, until, now }).changes,
    );
  }
  return `Sent: ${ended} ended, ${waits} waiting for an answer.`;
}

/** The owner's own row of a mail they sent, by its Message-ID. */
function sentRow(messageId: string): InboxItem | undefined {
  return getDb()
    .prepare("SELECT * FROM inbox WHERE source = 'mail' AND external = ? AND kind = 'mail.sent' AND who = 'owner'")
    .all(`out:${messageId}`)
    .flatMap((row) => parseInbox(row) ?? [])[0];
}

/** The job `follow:<messageId>`: the wait passed, and nobody answered. A wait that was met woke it with the answer. */
export function followJob(job: Job, now: number): string {
  if (job.woke.length) return 'Follow: they answered.';
  const messageId = job.ref.slice(FOLLOW.length);
  const row = sentRow(messageId);
  const mail = row && sentOf(row);
  const [to] = mail ? [...mail.to, ...mail.cc] : [];
  if (!row || !to) return 'Follow: quail has no such mail of yours.';
  const made = followRule(
    { row: row.id, at: row.at, messageId, to: to.toLowerCase(), subject: plainLine(row.title), thread: row.thread },
    now,
  );
  return write(made, labelOf(row.label), now) ? 'Follow: nobody answered.' : 'Follow: said already.';
}

/** Whom a mail of quail's went to, by its receipt: a mail it sent for the owner may not be in Sent yet. */
function sentByQuail(messageId: string): { to: string[]; label: Label } | undefined {
  const effects = getDb()
    .prepare("SELECT * FROM effects WHERE kind IN ('mail.send', 'mail.sendFiles') AND state = 'done'")
    .all();
  for (const row of effects) {
    const effect = parseEffect(row);
    const ref = effect?.receipt?.ref as { messageId?: unknown } | undefined;
    if (effect && ref?.messageId === messageId) return { to: [...effect.recipients], label: effect.content };
  }
  return undefined;
}

/**
 * The job `bounce:<messageId>`: a report that a mail came back. Anyone can write one, so it speaks only of a mail the
 * owner or quail sent, and names whom that mail went to.
 */
export function bounceJob(job: Job, now: number): string {
  const messageId = job.ref.slice(BOUNCE.length);
  const report = job.woke.find((row) => !ofLiveMission(row.id));
  if (!report) return 'Bounce: nothing to say.';
  const row = sentRow(messageId);
  const mail = row && sentOf(row);
  const theirs = mail ? { to: [...mail.to, ...mail.cc], label: (row as InboxItem).label } : sentByQuail(messageId);
  if (!theirs?.to.length) return 'Bounce: no mail of yours has that id.';
  // The report may say whom it couldn't reach; only those of whom the mail really went to count.
  const unreached = mailIn.safeParse(report.data).data?.bouncedTo ?? [];
  const named = theirs.to.filter((address) => unreached.includes(address.toLowerCase()));
  const to = named.length ? named : theirs.to;
  const made = bounceRule({ row: report.id, at: report.at, messageId, to, thread: row?.thread });
  return write(made, labelOf(theirs.label), now) ? 'Bounce: said.' : 'Bounce: said already.';
}
