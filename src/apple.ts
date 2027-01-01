import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { promisify } from 'node:util';
import { z } from 'zod';
import { type Span, untilOf } from './autonomy/chance';
import { type EffectDraft, type EffectRow, NotDone } from './autonomy/effect';
import type { Kind } from './autonomy/kinds';
import { join, type Label, labelInChat, QUAIL_SAID, UNLABELLED } from './autonomy/label';
import { NUMBERS } from './autonomy/numbers';
import { hasHidden, minutesSaid, whenSaid } from './autonomy/said';
import { quoted } from './autonomy/words';
import {
  type Agenda,
  agendaOf,
  type CalendarEvent,
  dayName,
  eventLine,
  fromStamp,
  fullDay,
  type Guest,
  movedLine,
  type Occurrence,
  type Range,
  stampOf,
  timesText,
  titleText,
  withMargin,
} from './calendar';
import { parseEffect, type Seen, seen } from './store/assistant';
import { getDb } from './store/db';
import { keepReason } from './tools/kept';
import { type Reader, tellable } from './tools/leftout';
import { defineTool, type ToolContext, type ToolResult, traitsFor } from './tools/registry';
import { countOf, firstLines } from './util/count';
import { osascriptBin } from './util/osascript';
import { notOwnersHome } from './util/ownhome';
import { headText, holdsUnseen, isBlank, nameInOneLine, plainLine } from './util/text';

const run = promisify(execFile);

/** Whole calendars come back from a read of events; Node's own limit is 1 MB. */
const MAX_OUTPUT_BYTES = 64 * 1024 * 1024;

/**
 * Runs an AppleScript and gives what it returns. `args` reach its `on run argv`. The first must not start with a dash,
 * or osascript takes it for an option of its own.
 */
export async function osascript(
  script: string,
  { timeout = 15000, args = [], signal }: { timeout?: number; args?: string[]; signal?: AbortSignal } = {},
): Promise<string> {
  const bin = osascriptBin();
  if (!bin) throw new NotDone(`${notOwnersHome()}, so quail leaves this Mac's apps alone`);
  const { stdout } = await run(bin, ['-e', script, ...args], { timeout, signal, maxBuffer: MAX_OUTPUT_BYTES });
  return stdout.trim();
}

/**
 * Anchored at both ends: a trailing "pm" or zone ("3pm", "15:00Z", "+02:00") used to be dropped, so "3pm" became
 * 9:00 and a UTC time was read as local. Seconds are allowed and ignored.
 */
const WHEN_RE = /^(\d{4})-(\d{2})-(\d{2})(?:[ T](\d{1,2}):(\d{2})(?::\d{2})?)?$/;

/**
 * Parse "2026-11-20 09:30", "2026-11-20T09:30", or "2026-11-20" (→ 9:00), in local time. A date or time that doesn't
 * exist (Feb 30, 25:00) is refused: `Date` would quietly roll it into March or the next day.
 */
export function parseWhen(s: string): Date | undefined {
  const m = s.trim().match(WHEN_RE);
  if (!m) return;
  const [year, month, day, hour, minute] = [+m[1], +m[2] - 1, +m[3], m[4] ? +m[4] : 9, m[5] ? +m[5] : 0];
  const d = new Date(year, month, day, hour, minute);
  const roundTrips =
    d.getFullYear() === year &&
    d.getMonth() === month &&
    d.getDate() === day &&
    d.getHours() === hour &&
    d.getMinutes() === minute;
  return roundTrips ? d : undefined;
}

/** Why parseWhen refused `s`, worded for the model to correct its call. */
export function whenProblem(s: string): string {
  return WHEN_RE.test(s.trim())
    ? `"${s}" doesn't exist on the calendar or clock. Use a real date and time as YYYY-MM-DD HH:MM.`
    : `Couldn't parse "${s}". Use YYYY-MM-DD HH:MM, in 24-hour local time (3pm is 15:00).`;
}

/** "Thu, Nov 20, 2026, 9:00 AM", with the year, so a date a year off shows. */
const fullDate = (d: Date) =>
  d.toLocaleString(undefined, {
    weekday: 'short',
    month: 'short',
    day: 'numeric',
    year: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
  });

const MINUTE_MS = 60_000;

/** What has a time, and the app that keeps it. */
interface Timed {
  noun: string;
  app: string;
}
const REMINDER: Timed = { noun: 'reminder', app: 'Reminders' };
const EVENT: Timed = { noun: 'event', app: 'Calendar' };

/** What a call for a time that has passed did not do. */
const notAdded = ({ noun }: Timed): string => `no ${noun} was added`;
const NOT_MOVED = 'the event was not moved';

/** The same time on the clock an hour later, when the clocks go back in between, as 1:30 AM comes twice that night. */
function secondTime(d: Date): Date | undefined {
  const nextDay = new Date(d.getTime() + 24 * 60 * MINUTE_MS);
  const back = nextDay.getTimezoneOffset() - d.getTimezoneOffset();
  const later = new Date(d.getTime() + back * MINUTE_MS);
  return back > 0 && later.getHours() === d.getHours() && later.getMinutes() === d.getMinutes() ? later : undefined;
}

/**
 * Why a reminder or event for the second 1:30 AM is refused. An Apple event carries a date as the time on the clock,
 * and macOS reads one that comes twice as the first, which has passed: the reminder would never ring.
 */
function repeatedProblem(when: Date, app: string, nothing: string): string {
  const next = new Date(when);
  next.setHours(when.getHours() + 1);
  return [
    `${fullDate(when)} comes twice because the clocks go back, and the ${app} app only takes the first, which has passed. ${nothing[0].toUpperCase()}${nothing.slice(1)}.`,
    `Give a time after the hour that repeats, such as ${fullDate(next)}, or ask the user.`,
  ].join(' ');
}

/** Why a reminder or event for `when` is refused: its minute is over, so it would never ring. */
function passedProblem(when: Date, { app }: Timed, nothing: string): string | undefined {
  const now = Date.now();
  const isOver = (start: Date) => untilOf({ start, end: start, allDay: false }) <= now;
  if (!isOver(when)) return;
  const again = secondTime(when);
  if (again && !isOver(again)) return repeatedProblem(when, app, nothing);
  return hasPassed(fullDate(when), nothing);
}

const hasPassed = (when: string, nothing: string): string =>
  [
    `${when} has passed, so ${nothing}. It is now ${fullDate(new Date())}.`,
    'Give a later time, or ask the user which date they mean.',
  ].join(' ');

/** How many reminders the model is given at once. */
export const REMINDERS_SHOWN = 50;

/** How long an app gets: the first use of each waits while the user answers macOS's permission question. */
export const PERMISSION_TIMEOUT_MS = 60_000;

/** A note as plain text, the title on its first line, where Notes reads a note's name. A repeated title is dropped. */
export function noteText(text: string, title?: string): string {
  const body = text
    .replace(/\r\n?/g, '\n')
    .replace(/^(?:[ \t]*\n)+/, '')
    .trimEnd();
  const heading = title?.replace(/\s+/g, ' ').trim();
  if (!heading) return body.trimStart();
  return body.split('\n')[0].trim() === heading ? body.trimStart() : `${heading}\n${body}`;
}

/** The scope of a note where there is no Mac: quail's own list of notes. */
export const OWN_NOTES = 'notes';

/** How much of a note's first line stands for it in a title. The whole note is on the card below it. */
const NOTE_NAME_CHARS = 80;

/** What a note is called on a card and in a receipt: its first line, which Notes takes for its name. */
export function noteName(note: string): string {
  const line = plainLine(note.trimStart().split('\n')[0]);
  return line.length > NOTE_NAME_CHARS ? `${headText(line, NOTE_NAME_CHARS)}…` : line;
}

const HTML_ENTITIES: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' };

/** The HTML that Notes takes as a note's body, reading exactly as the plain text does. */
export function noteHtml(note: string): string {
  return note
    .split('\n')
    .map((line) => line.replace(/[&<>"]/g, (c) => HTML_ENTITIES[c]))
    .map((line) => line.replace(/^[ \t]+/, (indent) => '&nbsp;'.repeat(indent.replace(/\t/g, '    ').length)))
    .map((line) => `<div>${line || '<br>'}</div>`)
    .join('');
}

/**
 * Where macOS keeps the permission to use an app. Calendar asks for two: to be told what to do, and to show the owner's
 * calendars to whoever tells it. It answers -1743 for either.
 */
export const permissionPlace = (app: string): string =>
  `System Settings → Privacy & Security → Automation${app === EVENT.app ? ', and under Calendars there too' : ''}`;

/** What osascript's failure says. Its message is the command line, and so holds the user's text: this never does. */
export interface ScriptFailure {
  why: 'late' | 'not allowed' | 'other';
  /** What the app said, for `other`. */
  said: string;
}

/**
 * How a script failed, by osascript's own answer (stderr). Only macOS's own number behind it says `not allowed`: it
 * comes instead of the script's first word to the app, so nothing was done. An app that won't have something changed
 * says "Access not allowed. (-10003)", and the script may have changed something else before that.
 */
export function scriptFailure(e: unknown): ScriptFailure {
  const { stderr, killed, message } = e as Error & { stderr?: string; killed?: boolean };
  if (killed || stderr?.includes('-1712')) return { why: 'late', said: '' };
  if (stderr?.trimEnd().endsWith('(-1743)')) return { why: 'not allowed', said: '' };
  const answer = (stderr?.trim() || message).split('\n')[0];
  return { why: 'other', said: answer.replace(/^.*?execution error: /, '') };
}

/** Why reading from an Apple app failed, worded for the model to pass on. */
export function appleProblem(app: string, e: unknown): string {
  const { why, said } = scriptFailure(e);
  if (why === 'late') return `${app} didn't answer in time. Ask the user to check the ${app} app before trying again.`;
  if (why === 'not allowed')
    return `macOS blocked access to ${app}. The user needs to allow it in ${permissionPlace(app)}.`;
  return `${app} error: ${said}`;
}

/** Dates to and from a script as numbers, "2026,12,31,54000": the last is seconds since midnight. No locale is in it. */
export const MOMENT_HANDLERS = `on dateFrom(moment)
  set AppleScript's text item delimiters to ","
  set parts to text items of moment
  set d to current date
  set day of d to 1
  set year of d to (item 1 of parts) as integer
  set month of d to (item 2 of parts) as integer
  set day of d to (item 3 of parts) as integer
  set time of d to (item 4 of parts) as integer
  return d
end dateFrom

on momentOf(d)
  if d is missing value then return ""
  return ((year of d) as text) & "," & ((month of d) as integer) & "," & (day of d) & "," & (time of d)
end momentOf`;

export const momentArg = (d: Date): string =>
  [d.getFullYear(), d.getMonth() + 1, d.getDate(), d.getHours() * 3600 + d.getMinutes() * 60 + d.getSeconds()].join(
    ',',
  );

export function momentFrom(text: string): Date | undefined {
  const [, year, month, day, seconds] = /^(\d+),(\d+),(\d+),(\d+)$/.exec(text) ?? [];
  return year ? new Date(+year, +month - 1, +day, 0, 0, +seconds) : undefined;
}

/**
 * Between the fields of a line and between lines, and within a field between guests and between what is said of one:
 * characters nobody types, where a tab or a line break is text.
 */
export const FIELD_END = '\u001f';
export const LINE_END = '\u001e';
const GUEST_END = '\u001d';
const GUEST_FIELD_END = '\u001c';

/**
 * What an event or a reminder of quail's own has in it, with the first characters of its row's key behind. Anybody who
 * reads it there can copy it, so by itself it proves nothing (madeByQuail).
 */
export const MARK = 'quail://effect/';

const LINE_HANDLERS = `on textOf(value)
  if value is missing value then return ""
  return value as text
end textOf

on joined(parts, mark)
  set AppleScript's text item delimiters to mark
  return parts as text
end joined`;

/** Which events of calendar i READ_EVENTS_SCRIPT asks for. */
const EVENTS_WANTED =
  'every event of calendar i whose (start date < rangeEnd and end date >= rangeStart) or recurrence contains "FREQ="';

/**
 * Every event that repeats, and those that don't between two moments. `start date` is the first date of a repeating
 * event, so looking for those of the range alone finds a weekly meeting in its first week only.
 *
 * Calendar goes through all the events of a calendar for each question, so there is one question a calendar, and it
 * asks for the whole events (`properties of`). One question for each event would be as slow every time. The guests are
 * no property, and take three questions more a calendar: they are asked for only with a third argument, "guests". Those
 * that can't be told are "?".
 */
const READ_EVENTS_SCRIPT = `-- quail:events

${MOMENT_HANDLERS}

${LINE_HANDLERS}

on guestText(addresses, answers)
  if class of addresses is not list or class of answers is not list then return "?"
  if (count of addresses) is not (count of answers) then return "?"
  set out to {}
  repeat with j from 1 to count of addresses
    set end of out to joined({textOf(item j of addresses), textOf(item j of answers)}, character id 28)
  end repeat
  return joined(out, character id 29)
end guestText

-- The guests of each event of ids, in that order.
on guestsOf(i, rangeStart, rangeEnd, ids)
  set unknown to {}
  repeat (count of ids) times
    set end of unknown to "?"
  end repeat
  try
    tell application "Calendar"
      set wanted to a reference to (${EVENTS_WANTED})
      set addresses to email of attendees of wanted
      set answers to participation status of attendees of wanted
      set idsNow to uid of wanted
    end tell
    if idsNow is not ids or (count of addresses) is not (count of ids) or (count of answers) is not (count of ids) then return unknown
    set out to {}
    repeat with j from 1 to count of ids
      set end of out to guestText(item j of addresses, item j of answers)
    end repeat
    return out
  on error
    return unknown
  end try
end guestsOf

on run argv
  set rangeStart to dateFrom(item 1 of argv)
  set rangeEnd to dateFrom(item 2 of argv)
  set withGuests to (item 3 of argv is "guests")
  set fieldEnd to character id 31
  set lineEnd to character id 30
  set out to {}
  tell application "Calendar"
    repeat with i from 1 to count of calendars
      set calendarName to name of calendar i
      set canChange to "0"
      if writable of calendar i then set canChange to "1"
      set found to properties of (${EVENTS_WANTED})
      set guests to {}
      if withGuests and (count of found) > 0 then
        set ids to {}
        repeat with entry in found
          set end of ids to uid of (contents of entry)
        end repeat
        set guests to my guestsOf(i, rangeStart, rangeEnd, ids)
      end if
      repeat with j from 1 to count of found
        set e to item j of found
        set excluded to ""
        if excluded dates of e is not missing value then
          repeat with d in excluded dates of e
            set excluded to excluded & my momentOf(contents of d) & " "
          end repeat
        end if
        set isAllDay to "0"
        if allday event of e then set isAllDay to "1"
        set itsGuests to "?"
        if withGuests then set itsGuests to item j of guests
        set itsMark to my textOf(url of e)
        if itsMark does not start with "${MARK}" then set itsMark to ""
        set fields to {i as text, calendarName, canChange, my textOf(uid of e), isAllDay, my momentOf(start date of e), my momentOf(end date of e), my textOf(recurrence of e), excluded, itsGuests, itsMark, my textOf(summary of e), my textOf(location of e)}
        set end of out to my joined(fields, fieldEnd)
      end repeat
    end repeat
  end tell
  return joined(out, lineEnd)
end run`;

/** A guest's answer. AppleScript prints Calendar's own word for it, or the four letters that stand for the word. */
function answerFrom(printed: string): Guest['status'] {
  if (/accepted|E6ap/.test(printed)) return 'accepted';
  if (/declined|E6dp/.test(printed)) return 'declined';
  return /tentative|E6tp/.test(printed) ? 'tentative' : 'unknown';
}

function guestsFrom(printed: string): Guest[] | undefined {
  if (printed === '?') return;
  return printed.split(GUEST_END).flatMap((guest) => {
    const [email, answer = ''] = guest.split(GUEST_FIELD_END);
    return guest ? { email: email.trim().toLowerCase(), status: answerFrom(answer) } : [];
  });
}

/** One event as READ_EVENTS_SCRIPT prints it; undefined when it has other fields than those, or no start. */
function savedEvent(printed: string): CalendarEvent | undefined {
  const fields = printed.split(FIELD_END);
  const [calendarId, calendar, writable, uid, allDay, startsAt, endsAt, rule, excluded, invited, mark, title, place] =
    fields;
  const start = fields.length === 13 ? momentFrom(startsAt) : undefined;
  if (!start) return;
  const guests = guestsFrom(invited);
  return {
    calendarId,
    calendar,
    writable: writable === '1',
    ...(guests && { guests }),
    ...(mark && { mark }),
    uid,
    title: title.trim(),
    place,
    start,
    end: momentFrom(endsAt) ?? start,
    allDay: allDay === '1',
    rule: rule.trim(),
    excluded: excluded.split(' ').flatMap((date) => momentFrom(date) ?? []),
  };
}

/** Midnight at the start of a day, `later` days on. */
const midnight = (d: Date, later = 0): Date => new Date(d.getFullYear(), d.getMonth(), d.getDate() + later);

/** A reminder that isn't ticked off, in whichever list. */
export interface OpenReminder {
  id: string;
  title: string;
  /** The name of its list. Whoever shares it with the owner may have chosen it. */
  list: string;
  due?: Date;
  /** Where quail writes MARK, and anybody else can write around it. */
  notes: string;
}

/** Puts the open reminders of theList in out, with one question for each thing asked, however many there are. */
const READ_LIST = `set listName to name of theList
    set {ids, names, dues, notes} to {id, name, due date, body} of (reminders of theList whose completed is false)
    repeat with j from 1 to count of ids
      set fields to {item j of ids, item j of names, listName, my momentOf(item j of dues), my textOf(item j of notes)}
      set end of out to my joined(fields, fieldEnd)
    end repeat`;

/**
 * A script that gives the open reminders of the lists that `lists` goes through, with READ_LIST for each.
 * argv: what to put between two fields, and between two reminders
 */
const readRemindersScript = (name: string, lists: string): string => `-- quail:${name}

${MOMENT_HANDLERS}

${LINE_HANDLERS}

on run argv
  set {fieldEnd, lineEnd} to argv
  set out to {}
  tell application "Reminders"
    ${lists}
  end tell
  return joined(out, lineEnd)
end run`;

const EVERY_LIST = readRemindersScript(
  'reminders',
  `repeat with i from 1 to count of lists
    set theList to list i
    ${READ_LIST}
    end repeat`,
);
const USUAL_LIST = readRemindersScript('reminders.usual', `set theList to default list\n    ${READ_LIST}`);

/**
 * The open reminders a script of those gives, the next one first and those without a time last. What stands between them
 * is made up each time. Whoever shares a list can write any character in it, and one that ended a field would cut
 * quail's mark off: a hosted model would then be told of a reminder that a mail led to.
 */
async function readReminders(
  script: string,
  limit: { timeout?: number; signal?: AbortSignal } = {},
): Promise<OpenReminder[]> {
  const [fieldEnd, lineEnd] = [randomUUID(), randomUUID()];
  const printed = await osascript(script, { args: [fieldEnd, lineEnd], ...limit });
  const read = printed ? printed.split(lineEnd).map((line) => line.split(fieldEnd)) : [];
  const dueOf = ({ due }: OpenReminder) => due?.getTime() ?? Number.POSITIVE_INFINITY;
  return read
    .map(([id, title = '', list = '', due = '', notes = '']) => ({ id, title, list, due: momentFrom(due), notes }))
    .sort((a, b) => (dueOf(a) === dueOf(b) ? 0 : dueOf(a) - dueOf(b)));
}

/** The open reminders of every list. */
export const openReminders = (signal: AbortSignal): Promise<OpenReminder[]> =>
  readReminders(EVERY_LIST, { timeout: PERMISSION_TIMEOUT_MS, signal });

/** An open reminder for the model: "Renew the passport, Thursday 31 December 2026, 09:00". */
export function reminderLine({ title, due }: OpenReminder): string {
  const time = dueSaid(due ? stampOf(due) : null);
  return `${titleText(title)}${time ? `, ${time}` : ''}`;
}

/** What a look-up tells of one thing in the two apps, and whose words and data are in it. */
export interface AppLine {
  line: string;
  label: Label;
}

/** The open reminders of the default list. */
export const listReminders = async (): Promise<AppLine[]> =>
  (await readReminders(USUAL_LIST)).map((r) => ({ line: reminderLine(r), label: reminderLabel(r) }));

/** The agenda of some days, and how many events Calendar gave in a form quail can't read. */
export type ReadAgenda = Agenda & { lost: number };

/**
 * What the Calendar app has in `range`. It can take many seconds on a big calendar, so it has a time limit. Who is
 * invited takes longer still, and is there only with `guests`.
 */
export async function readAgenda(
  range: Range,
  { guests, ...limit }: { timeout: number; signal?: AbortSignal; guests?: true },
): Promise<ReadAgenda> {
  const { from, to } = withMargin(range);
  const args = [momentArg(from), momentArg(to), guests ? 'guests' : 'no guests'];
  const printed = await osascript(READ_EVENTS_SCRIPT, { args, ...limit });
  const saved = printed ? printed.split(LINE_END).map(savedEvent) : [];
  const events = saved.filter((event) => event !== undefined);
  return { ...agendaOf(events, range), lost: saved.length - events.length };
}

/** What the reader has to know besides the events: which may have been moved, and what couldn't be read. */
const agendaNotes = ({ moved, unreadable, lost }: ReadAgenda): AppLine[] => [
  ...moved.map((change) => ({
    line: movedLine(change),
    label: join(eventLabel(change.from), eventLabel(change.to)),
  })),
  ...unreadable.map((event) => ({
    line: `"${titleText(event.title)}" repeats by a rule quail can't read, so its dates couldn't be worked out. The Calendar app shows them.`,
    label: eventLabel(event),
  })),
  ...(lost
    ? [
        {
          line: `${countOf(lost, 'event')} couldn't be read and may be missing here. The Calendar app shows every event.`,
          label: QUAIL_SAID,
        },
      ]
    : []),
];

/** How long the briefing waits for Calendar. It goes on without it, and the owner is there for macOS's question. */
const BRIEFING_TIMEOUT_MS = 12_000;

/** Today's events from the Calendar app, for the briefing. */
export async function todaysEvents(): Promise<AppLine[]> {
  const now = new Date();
  const today = { from: midnight(now), to: midnight(now, 1) };
  const agenda = await readAgenda(today, { timeout: BRIEFING_TIMEOUT_MS });
  return [...agenda.events.map((e) => ({ line: eventLine(e), label: eventLabel(e) })), ...agendaNotes(agenda)];
}

/** How many events the model is given at once. */
export const EVENTS_SHOWN = 50;

/** The days an events call asks for, and how the answer names them. */
export interface DaysAsked {
  range: Range;
  /** "on Thu, Dec 31, 2026", or "from Wed, Dec 30, 2026 to Fri, Jan 1, 2027". */
  which: string;
}

/** `days` days from the day `when` names, today when it names none; or why it names no day. */
export function daysAsked(when: string | undefined, days = 1): DaysAsked | { problem: string } {
  const named = when === undefined || isBlank(when) ? new Date() : parseWhen(when);
  if (!named) return { problem: whenProblem(when ?? '') };
  const range = { from: midnight(named), to: midnight(named, days) };
  const first = fullDay(range.from);
  return { range, which: days === 1 ? `on ${first}` : `from ${first} to ${fullDay(midnight(named, days - 1))}` };
}

/** The labels of what a look-up tells, joined. That there is nothing is quail's own word. */
export function bringing(told: readonly { label: Label }[]): Label {
  const [first, ...others] = told.map(({ label }) => label);
  return first ? join(first, ...others) : QUAIL_SAID;
}

/**
 * The answer to an events call, without what the model may not have. `linesOf` gives a line for each event that it may,
 * of which EVENTS_SHOWN are told.
 */
export function eventsTold(
  agenda: ReadAgenda,
  which: string,
  reader: Reader,
  linesOf = (events: Occurrence[]): string[] => events.map(eventLine),
): ToolResult {
  const events = agenda.events.map((event) => ({ event, label: eventLabel(event) }));
  const { told, leftOut } = tellable(events, reader, 'event');
  const notes = tellable(agendaNotes(agenda), reader, 'event');
  const lines = linesOf(told.map(({ event }) => event));
  const shown = firstLines(lines, EVENTS_SHOWN, 'event');
  if (lines.length > EVENTS_SHOWN) shown[EVENTS_SHOWN] += '. Give a later when, or fewer days, to see them.';
  const heading = events.length ? `Events ${which}:` : `No events found ${which}.`;
  return {
    // The events of the notes are counted only where there are no others: most are among those.
    output: [
      heading,
      ...shown,
      ...notes.told.map(({ line }) => line),
      ...(leftOut.length ? leftOut : notes.leftOut),
    ].join('\n'),
    summary: countOf(lines.length, 'event'),
    brings: bringing([...told.slice(0, EVENTS_SHOWN), ...notes.told]),
  };
}

async function eventsAnswer({ when, days }: RemindersArgs, ctx: ToolContext): Promise<ToolResult> {
  const asked = daysAsked(when, days);
  if ('problem' in asked) return { output: asked.problem, isError: true };
  const agenda = await readAgenda(asked.range, { timeout: PERMISSION_TIMEOUT_MS, signal: ctx.signal });
  return eventsTold(agenda, asked.which, ctx);
}

async function remindersAnswer(ctx: ToolContext): Promise<ToolResult> {
  const { told, leftOut } = tellable(await listReminders(), ctx, 'reminder');
  const lines = told.map(({ line }) => line);
  return {
    output: [...firstLines(lines, REMINDERS_SHOWN, 'reminder'), ...leftOut].join('\n') || 'No open reminders.',
    summary: `${told.length} open`,
    brings: bringing(told.slice(0, REMINDERS_SHOWN)),
  };
}

/** The arguments of a `reminders` call: the wide tool's (src/tools/assistant/reminders.ts), of which this one has some. */
export interface RemindersArgs {
  action: 'add' | 'list' | 'done' | 'events' | 'add_event' | 'move_event';
  title?: string;
  when?: string;
  days?: number;
  minutes?: number;
  id?: number;
  notes?: string;
  place?: string;
  list?: string;
}

/**
 * Why a call can't be what it asks for, worded for the model. appleDraft() gives it as its `problem`. A performer that
 * meets one has not asked the app yet, so nothing was done.
 */
class Unfit extends NotDone {}

/** How long an event is when the call doesn't say. */
const EVENT_MINUTES = 60;
/** The most a row of a card shows (EffectShown.rows). It is never cut: a yes is to all of it. */
const ROW_CHARS = 200;
const NOTES_CHARS = 1000;

const DATE_ALONE = /^\d{4}-\d{2}-\d{2}$/;

/** A text of the call without the space around it; undefined for a blank one, which a small model gives for "none". */
function given(name: string, text: string | undefined, most: number): string | undefined {
  if (text === undefined || isBlank(text)) return;
  const said = text.replace(/\r\n?/g, '\n').trim();
  if (holdsUnseen(said)) throw new Unfit(`${name} holds characters that nobody can see. Write it without them.`);
  if (said.length > most) throw new Unfit(`${name} is over ${most.toLocaleString('en-US')} characters. Shorten it.`);
  return said;
}

/** On one line: a second one would read as quail's own words where the owner is asked. */
function titleAsked(title: string | undefined, { noun }: Timed): string {
  const said = given('title', title && plainLine(title), ROW_CHARS);
  if (said === undefined) throw new Unfit(`title is required: a blank ${noun} is not saved.`);
  return said;
}

/** The list or the calendar a call names. Without one it is quail's own in the background, and in a chat the usual one. */
function placeNamed({ list }: RemindersArgs, ctx: ToolContext): string | undefined {
  const name = given('list', list, ROW_CHARS);
  if (name && hasHidden(name)) throw new Unfit('list holds characters that nobody can see. Write it without them.');
  return name ?? (ctx.background ? NUMBERS.own : undefined);
}

/** The name of a list or a calendar as a card or a receipt shows it. */
export const placeShown = (name: string): string => quoted(nameInOneLine(name));

/** Whether a list or a calendar has the name that somebody asked for. */
export const isNamed = (name: string, asked: string): boolean =>
  name.trim().toLowerCase() === asked.trim().toLowerCase();

/**
 * What an act in the usual list, calendar or folder carries (EffectDraft.content). Its receipt says what that one is
 * called, and whoever shares it may have chosen the name. A name alone holds nothing of the owner's.
 */
export const inTheUsualOne = (ctx: ToolContext): Label =>
  join(ctx.hasRead ?? UNLABELLED, { writers: ['unknown'], holds: {} });

/** Why a chat asks before it writes in a list or a calendar that was named: macOS doesn't say who else can see one. */
const othersSee = (what: string, name: string | undefined, ctx: ToolContext): string | undefined =>
  name === undefined || name === NUMBERS.own || ctx.background
    ? undefined
    : `other people may see the ${what} ${placeShown(name)}`;

/** A time as a call has it, "2026-12-31 14:00". */
const asWhen = (d: Date): string => stampOf(d).slice(0, 'YYYY-MM-DD HH:MM'.length);

/** The object without the keys that have no value: a row keeps no argument that says nothing. */
function filled<T extends Record<string, string | number | undefined>>(args: T): Record<string, string | number> {
  return Object.fromEntries(
    Object.entries(args).filter((entry): entry is [string, string | number] => entry[1] !== undefined),
  );
}

/** When a reminder is due, if the call says. A date alone is 9:00. */
function dueAsked({ when }: RemindersArgs): Date | undefined {
  if (when === undefined || isBlank(when)) return;
  const due = parseWhen(when);
  if (!due) throw new Unfit(whenProblem(when));
  return due;
}

function addReminderDraft(a: RemindersArgs, ctx: ToolContext): EffectDraft {
  const [title, notes] = [titleAsked(a.title, REMINDER), given('notes', a.notes, NOTES_CHARS)];
  const [list, due] = [placeNamed(a, ctx), dueAsked(a)];
  const when = due && asWhen(due);
  return {
    kind: 'reminder.add',
    scope: `list:${list ?? 'default'}`,
    recipients: [],
    args: filled({ action: 'add', title, when, notes, list }),
    shown: {
      title: `Add a reminder: ${title}`,
      rows: [
        { label: 'List', value: list ? placeShown(list) : 'the default one in Reminders' },
        { label: 'When', value: (when && whenSaid(when)) ?? 'no time' },
      ],
      ...(notes && { body: notes }),
    },
    ...(due && { until: untilOf({ start: due, end: due, allDay: false }) }),
    content: list ? undefined : inTheUsualOne(ctx),
    asks: othersSee('list', list, ctx),
  };
}

/** When the event of an add_event call is. An all-day one ends at the midnight after it. */
export function spanAsked({ when, minutes = EVENT_MINUTES }: Pick<RemindersArgs, 'when' | 'minutes'>): Span {
  if (when === undefined || isBlank(when))
    throw new Unfit('when is required: YYYY-MM-DD HH:MM, or YYYY-MM-DD for an all-day event.');
  const start = startOf(when);
  if (!start) throw new Unfit(whenProblem(when));
  if (DATE_ALONE.test(when.trim())) return { allDay: true, start, end: midnight(start, 1) };
  return { allDay: false, start, end: new Date(start.getTime() + minutes * MINUTE_MS) };
}

const minutesOf = ({ start, end }: Span): number => Math.round((end.getTime() - start.getTime()) / MINUTE_MS);

/** When something starts as a call has it: a day alone when it lasts all day. */
const whenOf = ({ allDay, start }: Span): string => (allDay ? dayName(start) : asWhen(start));

/** The same for a card or a receipt: "Thursday 31 December 2026, 14:00". */
export const startSaid = (span: Span): string => whenSaid(whenOf(span)) ?? whenOf(span);

export const lengthSaid = (span: Span): string => (span.allDay ? 'all day' : minutesSaid(minutesOf(span)));

function addEventDraft(a: RemindersArgs, ctx: ToolContext): EffectDraft {
  const [title, notes] = [titleAsked(a.title, EVENT), given('notes', a.notes, NOTES_CHARS)];
  const place = given('place', a.place && plainLine(a.place), ROW_CHARS);
  const [list, span] = [placeNamed(a, ctx), spanAsked(a)];
  const minutes = span.allDay ? undefined : minutesOf(span);
  return {
    kind: 'event.add',
    scope: `calendar:${list ?? 'default'}`,
    recipients: [],
    args: filled({ action: 'add_event', title, when: whenOf(span), minutes, place, notes, list }),
    shown: {
      title: `Add an event: ${title}`,
      rows: [
        { label: 'Calendar', value: list ? placeShown(list) : 'the first one that can be changed' },
        { label: 'When', value: startSaid(span) },
        { label: 'How long', value: lengthSaid(span) },
        ...(place ? [{ label: 'Where', value: place }] : []),
      ],
      ...(notes && { body: notes }),
    },
    until: untilOf(span),
    content: list ? undefined : inTheUsualOne(ctx),
    asks: othersSee('calendar', list, ctx),
  };
}

type SeenEvent = Extract<Seen, { what: 'event' }>;
type SeenReminder = Extract<Seen, { what: 'reminder' }>;

/** What a look-up showed with the number of a call, or why there is nothing to change. */
export function seenEvent(id: number | undefined): SeenEvent {
  if (id === undefined) throw new Unfit('id is required: the number that action=events shows.');
  const found = seen(id, 'event');
  if (found?.what !== 'event')
    throw new Unfit(`There is no event #${id}. Use action=events, and give a number it shows.`);
  return found;
}
export function seenReminder(id: number | undefined): SeenReminder {
  if (id === undefined) throw new Unfit('id is required: the number that action=list shows.');
  const found = seen(id, 'reminder');
  if (found?.what !== 'reminder')
    throw new Unfit(`There is no reminder #${id}. Use action=list, and give a number it shows.`);
  return found;
}

/** What somebody called a thing that is there already, on one line. A card can't show one that is too long for it. */
function titleSeen({ data }: SeenEvent | SeenReminder, id: number | undefined): string {
  const title = plainLine(data.title) || '(no title)';
  if (title.length > ROW_CHARS)
    throw new Unfit(`The title of #${id} is too long to show the user on a card. They can change it themselves.`);
  return title;
}

/** When a reminder is due, for a card or a line. One without a time of day is due at midnight, and shown by its day. */
export const dueSaid = (due: string | null): string | undefined =>
  due === null ? undefined : (whenSaid(due.replace(/ 00:00(:00)?$/, '')) ?? due);

function tickOffDraft(a: RemindersArgs, ctx: ToolContext): EffectDraft {
  const found = seenReminder(a.id);
  const title = titleSeen(found, a.id);
  return {
    kind: 'reminder.done',
    scope: `list:${found.data.list}`,
    recipients: [],
    args: filled({ action: 'done', id: a.id }),
    shown: {
      title: `Tick off: ${title}`,
      rows: [
        { label: 'List', value: placeShown(found.data.list) },
        { label: 'Due', value: dueSaid(found.data.due) ?? 'no time' },
      ],
    },
    // Its words are on the card and in the receipt, though this session may never have read the list.
    content: join(ctx.hasRead ?? UNLABELLED, found.label),
    asks: `${CHANGES_WHAT_IS_THERE}, and if it repeats, quail can't take it back`,
  };
}

/**
 * Why a chat asks before it changes a thing. Ticking off asks in the background too, whatever the owner allowed: Reminders
 * doesn't tell a script which ones repeat, and with one that does, the next one is there by the time quail sees it.
 */
const CHANGES_WHAT_IS_THERE = 'it changes something that is there already';

/** Why an event can't be moved. Said of what a look-up showed, and again of what Calendar has when it is done. */
export const CANT_MOVE = {
  repeats: "That event repeats. Quail can't move one of a series.",
  guests: 'That event has guests, and moving it would write to them.',
  readOnly: (calendar: string) => `You can't change the calendar ${placeShown(calendar)}.`,
  there: 'That is when it is already.',
};

/** Where a move takes an event from, and where to. */
export interface Move {
  from: Span;
  to: Span;
}

/** The time of an event as a look-up kept it. */
function spanSeen({ allDay, start, end }: SeenEvent['data']): Span {
  const [from, to] = [fromStamp(start), fromStamp(end)];
  if (!from || !to) throw new Unfit("Quail can't read when that event is. Use action=events again.");
  return { allDay, start: from, end: allDay ? midnight(to, 1) : to };
}

/** The new time of an event. Without `minutes` it stays as long as it is: in days, or in real minutes. */
export function moveAsked({ data }: SeenEvent, { when, minutes }: Pick<RemindersArgs, 'when' | 'minutes'>): Move {
  const from = spanSeen(data);
  const asked = spanAsked({ when, minutes });
  if (from.allDay && !asked.allDay) throw new Unfit('An event that lasts all day stays that way: give a date alone.');
  if (!from.allDay && asked.allDay)
    throw new Unfit(`That event has a time. Give one, such as ${dayName(asked.start)} 10:00.`);
  const length = from.end.getTime() - from.start.getTime();
  const days = Math.round(length / (24 * 60 * MINUTE_MS));
  const end = from.allDay ? midnight(asked.start, days) : new Date(asked.start.getTime() + length);
  const to = { ...asked, end: from.allDay || minutes === undefined ? end : asked.end };
  if (to.start.getTime() === from.start.getTime() && to.end.getTime() === from.end.getTime())
    throw new Unfit(CANT_MOVE.there);
  return { from, to };
}

/** Whether a move makes the event longer or shorter. For days it never does. */
export const changesLength = ({ from, to }: Move): boolean => !to.allDay && minutesOf(from) !== minutesOf(to);

/** An invitation of quail's that went out, or that nobody can tell about (`isSure` is false). */
export interface Invited {
  /** Who got it, without those the mail server turned away. */
  people: readonly string[];
  when: string;
  start: Date;
  isSure: boolean;
}

const TURNED_AWAY = z.object({ refused: z.array(z.string()) });

/** The invitations to an event of this title, the oldest first. */
export function invitationsTo(title: string): Invited[] {
  const rows = getDb()
    .prepare("SELECT * FROM effects WHERE kind = 'event.invite' AND state IN ('done', 'unknown') ORDER BY id")
    .all();
  return rows.flatMap((found) => {
    const row = parseEffect(found);
    const when = row && whenOfIts(row.args, title);
    const start = when && startOf(when);
    if (!start) return [];
    const refused = TURNED_AWAY.safeParse(row.receipt?.ref).data?.refused ?? [];
    const people = row.recipients.filter((address) => !refused.includes(address));
    return [{ people, when, start, isSure: row.state === 'done' }];
  });
}

/** When the event of a row is, for one that has this title. */
const whenOfIts = ({ title, when }: EffectRow['args'], asked: string): string | undefined =>
  typeof title === 'string' && typeof when === 'string' && plainLine(title) === asked ? when : undefined;

/**
 * Whether quail added an event of this title and start, which wasn't taken back. undefined when that can't be read: who
 * asks has a mail out already, and is to say nothing rather than fail.
 */
export function hasAdded({ title, when }: EffectRow['args']): boolean | undefined {
  if (typeof title !== 'string' || typeof when !== 'string') return undefined;
  try {
    const start = startOf(when)?.getTime();
    const rows = getDb().prepare("SELECT * FROM effects WHERE kind = 'event.add' AND state = 'done'").all();
    return rows.some((found) => {
      const row = parseEffect(found);
      const its = row && whenOfIts(row.args, plainLine(title));
      return its !== undefined && startOf(its)?.getTime() === start;
    });
  } catch {
    return undefined;
  }
}

/** When an event for `when` starts: a date alone is the whole day. */
function startOf(when: string): Date | undefined {
  const start = parseWhen(when);
  return start && DATE_ALONE.test(when.trim()) ? midnight(start) : start;
}

function moveEventDraft(a: RemindersArgs, ctx: ToolContext): EffectDraft {
  const found = seenEvent(a.id);
  const { calendar, repeats, guests, canChange } = found.data;
  if (repeats) throw new Unfit(CANT_MOVE.repeats);
  if (guests > 0) throw new Unfit(CANT_MOVE.guests);
  if (!canChange) throw new Unfit(CANT_MOVE.readOnly(calendar));
  const title = titleSeen(found, a.id);
  const move = moveAsked(found, a);
  const isLonger = changesLength(move);
  return {
    kind: 'event.move',
    scope: `calendar:${calendar}`,
    recipients: [],
    args: filled({
      ...{ action: 'move_event', id: a.id, when: whenOf(move.to) },
      minutes: isLonger ? minutesOf(move.to) : undefined,
    }),
    shown: {
      title: `Move an event: ${title}`,
      rows: [
        { label: 'Calendar', value: placeShown(calendar) },
        { label: 'From', value: startSaid(move.from) },
        { label: 'To', value: startSaid(move.to) },
        ...(isLonger ? [{ label: 'How long', value: lengthSaid(move.to) }] : []),
      ],
    },
    until: untilOf(move.to, move.from),
    content: join(ctx.hasRead ?? UNLABELLED, found.label),
    asks: notToldOf(title, move.from.start) ?? (ctx.background ? undefined : CHANGES_WHAT_IS_THERE),
  };
}

/** Why a move of this event asks: the people quail's invitations went to were told of the time it has now. */
function notToldOf(title: string, start: Date): string | undefined {
  const invited = invitationsTo(title).filter((one) => one.start.getTime() === start.getTime());
  const peopleOf = (isSure: boolean) => invited.filter((one) => one.isSure === isSure).flatMap(({ people }) => people);
  const sure = [...new Set(peopleOf(true))];
  const perhaps = [...new Set(peopleOf(false))].filter((address) => !sure.includes(address));
  const said = [
    ...(sure.length ? [`${sure.join(', ')} ${sure.length === 1 ? 'was' : 'were'} invited to this`] : []),
    ...(perhaps.length ? [`${perhaps.join(', ')} may have been invited to this`] : []),
  ];
  return said.length ? `${said.join(' and ')}, and moving it here doesn't tell them` : undefined;
}

/** What the call does, or undefined for one that only looks. Throws Unfit. */
function draftFor(a: RemindersArgs, ctx: ToolContext): EffectDraft | undefined {
  if (a.action === 'add') return addReminderDraft(a, ctx);
  if (a.action === 'done') return tickOffDraft(a, ctx);
  if (a.action === 'add_event') return addEventDraft(a, ctx);
  if (a.action === 'move_event') return moveEventDraft(a, ctx);
  return undefined;
}

/**
 * What a call of either `reminders` tool would do (ToolDef.effect), from its arguments and what quail's look-ups showed:
 * no app is asked, and no clock. A row that one of the tools wrote reads the same through the other.
 */
export function appleDraft(a: RemindersArgs, ctx: ToolContext): EffectDraft | { problem: string } | undefined {
  try {
    return draftFor(a, ctx);
  } catch (e) {
    if (e instanceof Unfit) return { problem: e.message };
    throw e;
  }
}

/** Why it is too late for a call of either tool, by the clock (ToolDef.refusal). untilOf has the rule for each. */
function tooLate(a: RemindersArgs): string | undefined {
  if (a.action === 'add') {
    const due = dueAsked(a);
    return due && passedProblem(due, REMINDER, notAdded(REMINDER));
  }
  if (a.action !== 'add_event' && a.action !== 'move_event') return;
  const move = a.action === 'move_event' ? moveAsked(seenEvent(a.id), a) : undefined;
  const to = move?.to ?? spanAsked(a);
  if (untilOf(to, move?.from) > Date.now()) return;
  const nothing = move ? NOT_MOVED : notAdded(EVENT);
  if (to.allDay) return hasPassed(fullDay(to.start), nothing);
  const isSameStart = move?.from.start.getTime() === to.start.getTime();
  return isSameStart ? hasPassed(fullDate(to.end), nothing) : passedProblem(to.start, EVENT, nothing);
}

/** tooLate() as the answer to the call. What appleDraft() found wrong already has been said. */
export async function appleRefusal(a: RemindersArgs): Promise<ToolResult | undefined> {
  try {
    const output = tooLate(a);
    return output === undefined ? undefined : { output, isError: true };
  } catch (e) {
    if (e instanceof Unfit) return { output: e.message, isError: true };
    throw e;
  }
}

/** Whether a call only reads the Mac's Reminders or Calendar. */
export const looksUp = (a: { action?: unknown }) => a.action === 'list' || a.action === 'events';

/** What was written in Reminders or Calendar: anybody may have, and nobody but the owner is known to see it. */
export const FROM_THE_APPS: Label = { writers: ['unknown'], holds: { calendar: [] } };

/** An event with guests whose organiser AppleScript doesn't say. */
const INVITED: Label = { writers: ['event:unknown'], holds: { calendar: [] } };

/** Something in one of the two apps, as far as it tells whether quail made it. */
interface Marked {
  kind: Kind;
  /** Its notes, or its url: what quail's mark is in. */
  marked: string;
  /** The app's id of it: `id` or `uid` in the receipt. */
  id: string;
  /** What a look-up tells of it. */
  title: string;
  place?: string;
  /** The name of its list or its calendar, which a look-up tells as well. */
  within: string;
}

/** What the receipts of both kinds keep, by the names either has for it. */
const MADE = z.union([
  z.object({ id: z.string(), name: z.string() }).transform(({ id, name }) => ({ id, title: name })),
  z
    .object({ uid: z.string(), title: z.string(), place: z.string() })
    .transform(({ uid, ...rest }) => ({ id: uid, ...rest })),
]);

/**
 * Whose words are in something with a mark that goes on with `start`, or undefined when no row has such a key. They are
 * those of the act that made it, when its receipt names this very thing and nobody has written another title or place in
 * it since, and when its list or calendar has the name the act was made with: whoever shares one can call it anything. A
 * mark by itself can be copied by whoever sees it, so then they can be anybody's as well. So can those of a row that can't
 * be read. Its labels still count, and are read as for a chat, where one that is damaged holds everything.
 */
function labelOfMark(start: string, { kind, id, title, place, within }: Marked): Label | undefined {
  // 'g' comes after every digit a key can go on with.
  const row = getDb().prepare('SELECT * FROM effects WHERE key > ? AND key < ?').get(start, `${start}g`);
  if (!row) return;
  const [control, content] = [row.control, row.content].map((label) => labelInChat(String(label)));
  const from = join(control, content, { writers: control.writers, holds: { calendar: [] } });
  const made = parseEffect(row);
  const ref: Partial<Marked> | undefined = MADE.safeParse(made?.receipt?.ref).data;
  const isSame = ref?.id === id && ref.title === title && ref.place === place;
  const list = made?.args.list;
  const isNamedSo = typeof list === 'string' && isNamed(within, list);
  const isIt = made?.kind === kind && made.state === 'done' && isSame && isNamedSo;
  return isIt ? from : join(from, FROM_THE_APPS);
}

const MARKS = new RegExp(`${MARK}([0-9a-f]{16})`, 'g');

/**
 * Whose words are in something that quail made, or undefined when nothing says that it did. A mark counts wherever it
 * stands, since the owner can write below it or go on behind it, and every one counts, since anybody can add another.
 */
function madeByQuail(thing: Marked): Label | undefined {
  const labels = [...thing.marked.matchAll(MARKS)].flatMap(([, start]) => labelOfMark(start, thing) ?? []);
  const [first, ...others] = labels;
  return first && join(first, ...others);
}

export const reminderLabel = ({ id, title, notes, list }: OpenReminder): Label =>
  madeByQuail({ kind: 'reminder.add', marked: notes, id, title, within: list }) ?? FROM_THE_APPS;

/** The id Calendar keeps an event under. That of its series would find the series, with the times of that. */
export const idOf = ({ ownUid, uid }: Occurrence): string => ownUid ?? uid;

export function eventLabel(event: Occurrence): Label {
  const { mark: marked = '', title, place, calendar, guests } = event;
  const made = madeByQuail({ kind: 'event.add', marked, id: idOf(event), title, place, within: calendar });
  if (guests?.length) return made ? join(made, INVITED) : INVITED;
  return made ?? FROM_THE_APPS;
}

/** Whose words a call brings into the conversation (ToolDef.brings): why one isn't done can name what is there too. */
export const appleBrings = ({ action }: Pick<RemindersArgs, 'action'>): Label =>
  action === 'add' || action === 'add_event' ? QUAIL_SAID : FROM_THE_APPS;

/**
 * For the run() of a tool whose act goes through its row in every session: the row's performer does it, once and with
 * a receipt, so whoever comes here has gone round that.
 */
export function throughItsRow(): never {
  throw new Error('An effect runs through src/autonomy/run.ts.');
}

/** What went wrong with a call that looks something up, for the model. Esc goes on as an error, as for any tool. */
export function lookUpProblem(a: { action: string }, e: unknown, signal: AbortSignal): ToolResult {
  if (signal.aborted) throw e;
  return { output: appleProblem(a.action === 'events' ? EVENT.app : REMINDER.app, e), isError: true };
}

export const REMINDERS_DESCRIPTION = [
  "Apple Reminders and Calendar on the user's Mac.",
  'action=add creates a reminder, which rings on their phone (title, optional when). action=list shows open reminders.',
  'action=events shows Calendar events (when is the first day, default today; days is how many).',
  'action=add_event adds a Calendar event (title, when, optional minutes).',
];

export const REMINDERS_FIELDS = {
  title: z.string().optional(),
  when: z
    .string()
    .optional()
    .describe('YYYY-MM-DD HH:MM, local time. A date alone is 9:00 for add, and the whole day for events and add_event'),
  days: z.number().int().min(1).max(31).optional().describe('For events: how many days to show, default 1'),
  minutes: z.number().int().min(1).max(10080).optional().describe('For add_event: its length, default 60'),
};

/** The call in a few words, for its line in the transcript. */
export function remindersLabel(a: RemindersArgs): string {
  const when = a.when?.trim();
  const at = when ? ` @ ${when}` : '';
  const named = `${a.title ?? ''}${at}`;
  if (a.action === 'add') return named;
  if (a.action === 'add_event') return `event ${named}`;
  if (a.action === 'done') return `tick off #${a.id ?? '?'}`;
  if (a.action === 'move_event') return `move event #${a.id ?? '?'}${at}`;
  if (a.action === 'list') return 'list';
  return `events ${when || 'today'}${a.days && a.days > 1 ? `, ${a.days} days` : ''}`;
}

/** What models call the people of an event, without its case and its signs: `guest_list`, `attendeeEmails`, `cc`. */
const PEOPLE_FIELD =
  /^(?:(?:attendee|guest|invitee|invite|invited|invitation|participant|recipient)s?(?:list|emails?)?|people|persons?|to|b?cc|with)$/;

/** Those of them that are ordinary words of an event as well: "to 14:00", "to Home", "with Ana". */
const MAY_BE_ANOTHER = ['to', 'with', 'cc'];

/** What models write for no people, or for the owner, who is no guest at their own event. */
const NOBODY =
  /^(?:|none|null|undefined|n\/a|no ?body|no one|(?:just |only )?me|myself|i|you|(?:the )?(?:owner|user|organi[sz]er))$/;

/** Whether the value of such a field names anybody but the owner. A text can be a list too, also one written as JSON. */
function namesAnybody(value: unknown): boolean {
  if (typeof value === 'object' && value !== null) return Object.values(value).some(namesAnybody);
  if (typeof value !== 'string') return false;
  const names = value.split(/[,;\n]/).map((name) => name.replace(/["'[\]{}]/g, '').trim());
  return names.some((name) => !NOBODY.test(name.toLowerCase()) && (name.includes('@') || !/^\d/.test(name)));
}

const holdsAddress = (value: unknown): boolean => (JSON.stringify(value) ?? '').includes('@');

/** Whether an argument that the tool hasn't got has people to invite. */
function bringsPeople(name: string, value: unknown): boolean {
  const field = name.toLowerCase().replace(/[^a-z]/g, '');
  if (!PEOPLE_FIELD.test(field) || !namesAnybody(value)) return false;
  return !MAY_BE_ANOTHER.includes(field) || Array.isArray(value) || holdsAddress(value);
}

/**
 * The schema of a `reminders` tool. An argument it doesn't have is dropped, as with any tool, but for people named with
 * an event: dropped without a word, the event is added and the model says that they were invited. `said`: what it hears
 * in place of that. The model reads the same schema as without this.
 */
export function eventFields<S extends z.ZodRawShape>(shape: S, said: string): z.ZodObject<S> {
  const isOther = (name: string) => !Object.hasOwn(shape, name);
  const schema = z
    .looseObject(shape)
    .superRefine((args: Record<string, unknown>, problems) => {
      if (args.action !== 'add_event') return;
      for (const [name, value] of Object.entries(args))
        if (isOther(name) && bringsPeople(name, value))
          problems.addIssue({ code: 'custom', path: [name], message: said });
    })
    .overwrite((args) => Object.fromEntries(Object.entries(args).filter(([name]) => !isOther(name))) as typeof args);
  return schema as unknown as z.ZodObject<S>;
}

const CANT_INVITE = [
  "Nothing was added. Quail can't invite people while the assistant is off.",
  'To add the event alone, leave this out, and say that nobody was invited.',
].join(' ');

/** The Calendar's events are here too, and not in a tool of their own: chat has as many as a small model can choose from. */
export const remindersTool = defineTool({
  name: 'reminders',
  description: REMINDERS_DESCRIPTION.join(' '),
  schema: eventFields({ action: z.enum(['add', 'list', 'events', 'add_event']), ...REMINDERS_FIELDS }, CANT_INVITE),
  risk: (a) => (looksUp(a) ? 'safe' : 'write'),
  alwaysAsk: (a, ctx) => (looksUp(a) ? undefined : keepReason(ctx, a.title, a.when)),
  // No publicResult: reminders are the user's, and an event can be anyone's words, since invitations land there too.
  traits: traitsFor({ planMode: 'hidden', readsOnly: looksUp }),
  brings: appleBrings,
  label: remindersLabel,
  effect: appleDraft,
  refusal: appleRefusal,
  async preview(a, ctx) {
    const draft = a.action === 'add_event' ? appleDraft(a, ctx) : undefined;
    if (!draft || 'problem' in draft) return;
    return `${plainLine(a.title ?? '')}\n${timesText(spanAsked(a), true)}, in the Calendar app`;
  },
  async run(a, ctx) {
    if (!looksUp(a)) return throughItsRow();
    if (process.platform !== 'darwin')
      return { output: 'Reminders and Calendar are only available on macOS.', isError: true };
    try {
      return a.action === 'list' ? await remindersAnswer(ctx) : await eventsAnswer(a, ctx);
    } catch (e) {
      return lookUpProblem(a, e, ctx.signal);
    }
  },
});
