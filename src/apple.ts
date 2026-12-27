import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { z } from 'zod';
import {
  type Agenda,
  agendaOf,
  type CalendarEvent,
  eventLine,
  fullDay,
  movedLine,
  type Occurrence,
  type Range,
  timesText,
  titleText,
  withMargin,
} from './calendar';
import { defineTool, type ToolResult, traitsFor } from './tools/registry';
import { countOf, firstLines } from './util/count';
import { osascriptBin } from './util/osascript';
import { notOwnersHome } from './util/ownhome';
import { isBlank, plainLine } from './util/text';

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
  if (!bin) throw new Error(`${notOwnersHome()}, so quail leaves this Mac's apps alone`);
  const { stdout } = await run(bin, ['-e', script, ...args], { timeout, signal, maxBuffer: MAX_OUTPUT_BYTES });
  return stdout.trim();
}

const esc = (s: string) => s.replace(/\\/g, '\\\\').replace(/"/g, '\\"');

/** Build an AppleScript date without locale-dependent string parsing. */
export function appleDate(d: Date, varName = 'd'): string {
  return [
    `set ${varName} to current date`,
    `set day of ${varName} to 1`,
    `set year of ${varName} to ${d.getFullYear()}`,
    `set month of ${varName} to ${d.getMonth() + 1}`,
    `set day of ${varName} to ${d.getDate()}`,
    `set time of ${varName} to ${d.getHours() * 3600 + d.getMinutes() * 60}`,
  ].join('\n');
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

/** What is added at a time, and the app that keeps it. */
interface Timed {
  noun: string;
  app: string;
}
const REMINDER: Timed = { noun: 'reminder', app: 'Reminders' };
const EVENT: Timed = { noun: 'event', app: 'Calendar' };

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
function repeatedProblem(when: Date, { noun, app }: Timed): string {
  const next = new Date(when);
  next.setHours(when.getHours() + 1);
  return [
    `${fullDate(when)} comes twice because the clocks go back, and the ${app} app only takes the first, which has passed. No ${noun} was added.`,
    `Give a time after the hour that repeats, such as ${fullDate(next)}, or ask the user.`,
  ].join(' ');
}

/** Why a reminder or event for `when` is refused: its minute is over, so it would never ring. */
function passedProblem(when: Date, kind: Timed): string | undefined {
  const now = new Date();
  const isOver = (d: Date) => d.getTime() <= now.getTime() - MINUTE_MS;
  if (!isOver(when)) return;
  const again = secondTime(when);
  if (again && !isOver(again)) return repeatedProblem(when, kind);
  return hasPassed(fullDate(when), kind);
}

const hasPassed = (when: string, { noun }: Timed): string =>
  [
    `${when} has passed, so no ${noun} was added. It is now ${fullDate(new Date())}.`,
    'Give a later time, or ask the user which date they mean.',
  ].join(' ');

async function addReminder(title: string, when?: Date, list?: string): Promise<string> {
  const props = [`name:"${esc(title)}"`];
  const lines: string[] = [];
  if (when) {
    lines.push(appleDate(when));
    props.push('due date:d', 'remind me date:d');
  }
  const target = list ? `list "${esc(list)}"` : 'default list';
  lines.push(
    `tell application "Reminders" to make new reminder at end of ${target} with properties {${props.join(', ')}}`,
  );
  await osascript(lines.join('\n'));
  return when ? `${title} — ${fullDate(when)}` : title;
}

/** The open reminders of the default list, as "title | due date". */
export async function listReminders(): Promise<string[]> {
  const out = await osascript(
    `set out to ""
tell application "Reminders"
  repeat with r in (reminders of default list whose completed is false)
    set dd to ""
    try
      set dd to (due date of r) as string
    end try
    set out to out & (name of r) & " | " & dd & linefeed
  end repeat
end tell
return out`,
  );
  return out.split('\n').filter(Boolean);
}

/** How many reminders the model is given at once. */
export const REMINDERS_SHOWN = 50;

/** How long Notes and Calendar get: the first use of each waits while the user answers macOS's permission question. */
const PERMISSION_TIMEOUT_MS = 60_000;

/** The note is an argument, never part of the script, so nothing in it can run. */
const ADD_NOTE_SCRIPT = `on run argv
  tell application "Notes" to make new note at default folder of default account with properties {body:item 1 of argv}
end run`;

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

/** Makes a note in the default folder of the Notes app. Throws when Notes refuses; appleProblem words the reason. */
export async function addAppleNote(note: string): Promise<void> {
  await osascript(ADD_NOTE_SCRIPT, { args: [noteHtml(note)], timeout: PERMISSION_TIMEOUT_MS });
}

/**
 * Where macOS keeps the permission to use an app. Calendar asks for two: to be told what to do, and to show the owner's
 * calendars to whoever tells it. It answers -1743 for either.
 */
const permissionPlace = (app: string): string =>
  `System Settings → Privacy & Security → Automation${app === EVENT.app ? ', and under Calendars there too' : ''}`;

/**
 * Why a call to an Apple app failed, worded for the model to pass on. Reads osascript's own answer (stderr) and not
 * the error's message, which is the command line and so holds the user's text. `added` is what the call was to add, if
 * it was to add something: an app that didn't answer in time may have added it, and a second try would make two.
 */
export function appleProblem(app: string, e: unknown, added?: string): string {
  const { stderr, killed, message } = e as Error & { stderr?: string; killed?: boolean };
  if (killed || stderr?.includes('-1712')) {
    const late = `${app} didn't answer in time`;
    return added
      ? `${late}, so the ${added} may have been added all the same. Ask the user to look in the ${app} app before adding it again.`
      : `${late}. Ask the user to check the ${app} app before trying again.`;
  }
  const answer = stderr?.trim() || message.split('\n')[0];
  if (/not allowed|-1743|not authori/i.test(answer)) {
    return `macOS blocked access to ${app}. The user needs to allow it in ${permissionPlace(app)}.`;
  }
  return `${app} error: ${answer.split('\n')[0].replace(/^.*?execution error: /, '')}`;
}

/** Dates to and from a script as numbers, "2026,12,31,54000": the last is seconds since midnight. No locale is in it. */
const MOMENT_HANDLERS = `on dateFrom(moment)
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

const momentArg = (d: Date): string =>
  [d.getFullYear(), d.getMonth() + 1, d.getDate(), d.getHours() * 3600 + d.getMinutes() * 60 + d.getSeconds()].join(
    ',',
  );

function momentFrom(text: string): Date | undefined {
  const [, year, month, day, seconds] = /^(\d+),(\d+),(\d+),(\d+)$/.exec(text) ?? [];
  return year ? new Date(+year, +month - 1, +day, 0, 0, +seconds) : undefined;
}

/** Between the fields of an event and between events: characters nobody types, where a tab or a line break is text. */
const FIELD_END = '\u001f';
const EVENT_END = '\u001e';

/**
 * Every event that repeats, and those that don't between two moments. `start date` is the first date of a repeating
 * event, so looking for those of the range alone finds a weekly meeting in its first week only.
 *
 * Calendar goes through all the events of a calendar for each question, so there is one question a calendar, and it
 * asks for the whole events (`properties of`). One question for each event would be as slow every time.
 */
const READ_EVENTS_SCRIPT = `${MOMENT_HANDLERS}

on textOf(value)
  if value is missing value then return ""
  return value as text
end textOf

on joined(parts, mark)
  set AppleScript's text item delimiters to mark
  return parts as text
end joined

on run argv
  set rangeStart to dateFrom(item 1 of argv)
  set rangeEnd to dateFrom(item 2 of argv)
  set fieldEnd to character id 31
  set eventEnd to character id 30
  set out to {}
  tell application "Calendar"
    repeat with i from 1 to count of calendars
      set found to properties of (every event of calendar i whose (start date < rangeEnd and end date >= rangeStart) or recurrence contains "FREQ=")
      repeat with entry in found
        set e to contents of entry
        set excluded to ""
        if excluded dates of e is not missing value then
          repeat with d in excluded dates of e
            set excluded to excluded & my momentOf(contents of d) & " "
          end repeat
        end if
        set isAllDay to "0"
        if allday event of e then set isAllDay to "1"
        set fields to {i as text, my textOf(uid of e), isAllDay, my momentOf(start date of e), my momentOf(end date of e), my textOf(recurrence of e), excluded, my textOf(summary of e), my textOf(location of e)}
        set end of out to my joined(fields, fieldEnd)
      end repeat
    end repeat
  end tell
  return joined(out, eventEnd)
end run`;

/** One event as READ_EVENTS_SCRIPT prints it; undefined when it has other fields than those, or no start. */
function savedEvent(printed: string): CalendarEvent | undefined {
  const fields = printed.split(FIELD_END);
  const [calendar, uid, allDay, startsAt, endsAt, rule, excluded, title, place] = fields;
  const start = fields.length === 9 ? momentFrom(startsAt) : undefined;
  if (!start) return;
  return {
    calendar,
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

/** The agenda of some days, and how many events Calendar gave in a form quail can't read. */
export type ReadAgenda = Agenda & { lost: number };

/** What the Calendar app has in `range`. It can take many seconds on a big calendar, so it has a time limit. */
export async function readAgenda(range: Range, limit: { timeout: number; signal?: AbortSignal }): Promise<ReadAgenda> {
  const { from, to } = withMargin(range);
  const printed = await osascript(READ_EVENTS_SCRIPT, { args: [momentArg(from), momentArg(to)], ...limit });
  const saved = printed ? printed.split(EVENT_END).map(savedEvent) : [];
  const events = saved.filter((event) => event !== undefined);
  return { ...agendaOf(events, range), lost: saved.length - events.length };
}

/** What the reader has to know besides the events: which may have been moved, and what couldn't be read. */
const agendaNotes = ({ moved, unreadable, lost }: ReadAgenda): string[] => [
  ...moved.map(movedLine),
  ...unreadable.map(
    (title) =>
      `"${titleText(title)}" repeats by a rule quail can't read, so its dates couldn't be worked out. The Calendar app shows them.`,
  ),
  ...(lost
    ? [`${countOf(lost, 'event')} couldn't be read and may be missing here. The Calendar app shows every event.`]
    : []),
];

/** How long the briefing waits for Calendar. It goes on without it, and the owner is there for macOS's question. */
const BRIEFING_TIMEOUT_MS = 12_000;

/** Today's events from the Calendar app, a line each, for the briefing. */
export async function todaysEvents(): Promise<string[]> {
  const now = new Date();
  const today = { from: midnight(now), to: midnight(now, 1) };
  const agenda = await readAgenda(today, { timeout: BRIEFING_TIMEOUT_MS });
  return [...agenda.events.map(eventLine), ...agendaNotes(agenda)];
}

/** How many events the model is given at once. */
export const EVENTS_SHOWN = 50;

/** The events of `days` days from the day `when` names, today when it names none. */
async function eventsAnswer(when: string | undefined, days: number, signal: AbortSignal): Promise<ToolResult> {
  const named = when === undefined || isBlank(when) ? new Date() : parseWhen(when);
  if (!named) return { output: whenProblem(when ?? ''), isError: true };
  const from = midnight(named);
  const range = { from, to: midnight(named, days) };
  const agenda = await readAgenda(range, { timeout: PERMISSION_TIMEOUT_MS, signal });
  const lines = firstLines(agenda.events.map(eventLine), EVENTS_SHOWN, 'event');
  if (agenda.events.length > EVENTS_SHOWN) lines[EVENTS_SHOWN] += '. Give a later when, or fewer days, to see them.';
  const which = days === 1 ? `on ${fullDay(from)}` : `from ${fullDay(from)} to ${fullDay(midnight(named, days - 1))}`;
  const heading = lines.length ? `Events ${which}:` : `No events found ${which}.`;
  return {
    output: [heading, ...lines, ...agendaNotes(agenda)].join('\n'),
    summary: countOf(agenda.events.length, 'event'),
  };
}

/** Adds the event to the first calendar that can be changed, and gives that calendar's name. */
const ADD_EVENT_SCRIPT = `${MOMENT_HANDLERS}

on run argv
  set startsAt to dateFrom(item 1 of argv)
  set endsAt to dateFrom(item 2 of argv)
  set isAllDay to (item 3 of argv is "all day")
  set eventTitle to item 4 of argv
  tell application "Calendar"
    set found to every calendar whose writable is true
    if found is {} then error "The Calendar app has no calendar that can be changed."
    set target to item 1 of found
    make new event at end of events of target with properties {summary:eventTitle, start date:startsAt, end date:endsAt, allday event:isAllDay}
    return name of target
  end tell
end run`;

/** How long an event is when the call doesn't say. */
const EVENT_MINUTES = 60;

/** The arguments of the reminders tool. */
interface RemindersArgs {
  action: 'add' | 'list' | 'events' | 'add_event';
  title?: string;
  when?: string;
  days?: number;
  minutes?: number;
}

/** An event Calendar doesn't have yet: it gives the uid when it adds one. */
type NewEvent = Omit<Occurrence, 'uid' | 'date' | 'ownUid'>;

/** The event an add_event call asks for, or why it can't be added. */
function eventAsked({ title, when, minutes = EVENT_MINUTES }: RemindersArgs): NewEvent | { problem: string } {
  if (title === undefined || isBlank(title)) return { problem: 'title is required: a blank event is not saved.' };
  if (when === undefined || isBlank(when))
    return { problem: 'when is required: YYYY-MM-DD HH:MM, or YYYY-MM-DD for an all-day event.' };
  const start = parseWhen(when);
  if (!start) return { problem: whenProblem(when) };
  // One line: a second one in the title would read as quail's own words where the owner is asked.
  const event = { title: plainLine(title), place: '' };
  if (/^\d{4}-\d{2}-\d{2}$/.test(when.trim())) {
    if (start < midnight(new Date())) return { problem: hasPassed(fullDay(start), EVENT) };
    return { ...event, allDay: true, start: midnight(start), end: midnight(start, 1) };
  }
  const problem = passedProblem(start, EVENT);
  if (problem) return { problem };
  return { ...event, allDay: false, start, end: new Date(start.getTime() + minutes * MINUTE_MS) };
}

async function addEventAnswer(args: RemindersArgs): Promise<ToolResult> {
  const event = eventAsked(args);
  if ('problem' in event) return { output: event.problem, isError: true };
  // Calendar counts an all-day event up to the last second of its last day: the next midnight can make it two days.
  const end = event.allDay ? new Date(event.end.getTime() - 1000) : event.end;
  const calendar = await osascript(ADD_EVENT_SCRIPT, {
    args: [momentArg(event.start), momentArg(end), event.allDay ? 'all day' : 'timed', event.title],
    timeout: PERMISSION_TIMEOUT_MS,
  });
  return {
    output: `Added to the calendar "${calendar}": ${event.title}, ${timesText(event, true)}.`,
    summary: `added to ${calendar}`,
  };
}

async function addReminderAnswer({ title, when }: RemindersArgs): Promise<ToolResult> {
  if (title === undefined || isBlank(title))
    return { output: 'title is required: a blank reminder is not saved.', isError: true };
  const d = when ? parseWhen(when) : undefined;
  if (when && !d) return { output: whenProblem(when), isError: true };
  const passed = d && passedProblem(d, REMINDER);
  if (passed) return { output: passed, isError: true };
  const s = await addReminder(title, d);
  return { output: `Added reminder: ${s}`, summary: s };
}

async function remindersAnswer(): Promise<ToolResult> {
  const items = await listReminders();
  return {
    output: firstLines(items, REMINDERS_SHOWN, 'reminder').join('\n') || 'No open reminders.',
    summary: `${items.length} open`,
  };
}

/** Whether a call only reads the Mac's Reminders or Calendar. */
const looksUp = (a: { action?: unknown }) => a.action === 'list' || a.action === 'events';

/** The Calendar's events are here too, and not in a tool of their own: chat has as many as a small model can choose from. */
export const remindersTool = defineTool({
  name: 'reminders',
  description: [
    "Apple Reminders and Calendar on the user's Mac.",
    'action=add creates a reminder, which rings on their phone (title, optional when). action=list shows open reminders.',
    'action=events shows Calendar events (when is the first day, default today; days is how many).',
    'action=add_event adds a Calendar event (title, when, optional minutes).',
  ].join(' '),
  schema: z.object({
    action: z.enum(['add', 'list', 'events', 'add_event']),
    title: z.string().optional(),
    when: z
      .string()
      .optional()
      .describe(
        'YYYY-MM-DD HH:MM, local time. A date alone is 9:00 for add, and the whole day for events and add_event',
      ),
    days: z.number().int().min(1).max(31).optional().describe('For events: how many days to show, default 1'),
    minutes: z.number().int().min(1).max(10080).optional().describe('For add_event: its length, default 60'),
  }),
  risk: (a) => (looksUp(a) ? 'safe' : 'write'),
  // No publicResult: reminders are the user's, and an event can be anyone's words, since invitations land there too.
  traits: traitsFor({ planMode: 'hidden', readsOnly: looksUp }),
  label(a) {
    const when = a.when?.trim();
    const named = `${a.title ?? ''}${when ? ` @ ${when}` : ''}`;
    if (a.action === 'add') return named;
    if (a.action === 'add_event') return `event ${named}`;
    if (a.action === 'list') return 'list';
    return `events ${when || 'today'}${a.days && a.days > 1 ? `, ${a.days} days` : ''}`;
  },
  async preview(a) {
    if (a.action !== 'add_event') return;
    const event = eventAsked(a);
    return 'problem' in event ? undefined : `${event.title}\n${timesText(event, true)}, in the Calendar app`;
  },
  async refusal(a) {
    if (a.action !== 'add_event') return;
    const event = eventAsked(a);
    return 'problem' in event ? { output: event.problem, isError: true } : undefined;
  },
  async run(a, ctx) {
    if (process.platform !== 'darwin')
      return { output: 'Reminders and Calendar are only available on macOS.', isError: true };
    try {
      if (a.action === 'add') return await addReminderAnswer(a);
      if (a.action === 'list') return await remindersAnswer();
      if (a.action === 'add_event') return await addEventAnswer(a);
      return await eventsAnswer(a.when, a.days ?? 1, ctx.signal);
    } catch (e) {
      // Esc while the events are read. An add is never stopped: whether it was added has to be known.
      if (a.action === 'events' && ctx.signal.aborted) throw e;
      const { app, noun } = a.action === 'events' || a.action === 'add_event' ? EVENT : REMINDER;
      const isAdding = a.action === 'add' || a.action === 'add_event';
      return { output: appleProblem(app, e, isAdding ? noun : undefined), isError: true };
    }
  },
});
