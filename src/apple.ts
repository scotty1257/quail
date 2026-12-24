import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { z } from 'zod';
import { defineTool, traitsFor } from './tools/registry';
import { firstLines } from './util/count';
import { isBlank } from './util/text';

const run = promisify(execFile);

async function osascript(script: string, timeout = 15000): Promise<string> {
  const { stdout } = await run('osascript', ['-e', script], { timeout });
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

/** The same time on the clock an hour later, when the clocks go back in between, as 1:30 AM comes twice that night. */
function secondTime(d: Date): Date | undefined {
  const nextDay = new Date(d.getTime() + 24 * 60 * MINUTE_MS);
  const back = nextDay.getTimezoneOffset() - d.getTimezoneOffset();
  const later = new Date(d.getTime() + back * MINUTE_MS);
  return back > 0 && later.getHours() === d.getHours() && later.getMinutes() === d.getMinutes() ? later : undefined;
}

/**
 * Why a reminder for the second 1:30 AM is refused. An Apple event carries a date as the time on the clock, and macOS
 * reads one that comes twice as the first, which has passed: the reminder would never ring.
 */
function repeatedProblem(when: Date): string {
  const next = new Date(when);
  next.setHours(when.getHours() + 1);
  return [
    `${fullDate(when)} comes twice because the clocks go back, and the Reminders app only takes the first, which has passed. No reminder was added.`,
    `Give a time after the hour that repeats, such as ${fullDate(next)}, or ask the user.`,
  ].join(' ');
}

/** Why a reminder for `when` is refused: its minute is over, so it would never ring. */
function passedProblem(when: Date): string | undefined {
  const now = new Date();
  const isOver = (d: Date) => d.getTime() <= now.getTime() - MINUTE_MS;
  if (!isOver(when)) return;
  const again = secondTime(when);
  if (again && !isOver(again)) return repeatedProblem(when);
  return [
    `${fullDate(when)} has passed, so no reminder was added. It is now ${fullDate(now)}.`,
    'Give a later time, or ask the user which date they mean.',
  ].join(' ');
}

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

/** How long Notes gets: the first note waits while the user answers macOS's permission question. */
const NOTES_TIMEOUT_MS = 60_000;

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
  await run('osascript', ['-e', ADD_NOTE_SCRIPT, noteHtml(note)], { timeout: NOTES_TIMEOUT_MS });
}

/**
 * Why a call to an Apple app failed, worded for the model to pass on. Reads osascript's own answer (stderr) and not
 * the error's message, which is the command line and so holds the user's text.
 */
export function appleProblem(app: string, e: unknown): string {
  const { stderr, killed, message } = e as Error & { stderr?: string; killed?: boolean };
  if (killed || stderr?.includes('-1712'))
    return `${app} didn't answer in time. Ask the user to check the ${app} app before trying again.`;
  const answer = stderr?.trim() || message.split('\n')[0];
  if (/not allowed|-1743|not authori/i.test(answer)) {
    return `macOS blocked access to ${app}. The user needs to allow it in System Settings → Privacy & Security → Automation.`;
  }
  return `${app} error: ${answer.split('\n')[0].replace(/^.*?execution error: /, '')}`;
}

/** Today's events from Calendar.app (may be slow on big calendars; time-boxed). */
export async function todaysEvents(): Promise<string[]> {
  const out = await osascript(
    `set out to ""
set startD to current date
set time of startD to 0
set endD to startD + (1 * days)
tell application "Calendar"
  repeat with c in calendars
    repeat with e in (every event of c whose start date ≥ startD and start date < endD)
      set out to out & (time of (start date of e)) & tab & (time string of (start date of e)) & " — " & (summary of e) & linefeed
    end repeat
  end repeat
end tell
return out`,
    12000,
  );
  return sortEvents(out);
}

/**
 * Turn the Calendar script's "<seconds since midnight>\t<time> — <title>" lines into display lines in start order.
 * The display time is a locale string ("10:00:00 AM"), which sorts wrongly as text, so the seconds are the sort key.
 */
export function sortEvents(out: string): string[] {
  return out
    .split('\n')
    .filter(Boolean)
    .map((line) => {
      const tab = line.indexOf('\t');
      const secs = Number(line.slice(0, tab));
      return tab > 0 && Number.isFinite(secs)
        ? { secs, text: line.slice(tab + 1) }
        : { secs: Number.MAX_SAFE_INTEGER, text: line };
    })
    .sort((a, b) => a.secs - b.secs)
    .map((e) => e.text);
}

export const remindersTool = defineTool({
  name: 'reminders',
  description:
    'Apple Reminders (syncs to the user\'s phone and sends notifications). action=add creates a reminder (title, optional when "YYYY-MM-DD HH:MM" in local time). action=list shows open reminders.',
  schema: z.object({
    action: z.enum(['add', 'list']),
    title: z.string().optional(),
    when: z.string().optional().describe('YYYY-MM-DD HH:MM, local time'),
  }),
  risk: (a) => (a.action === 'list' ? 'safe' : 'write'),
  traits: traitsFor({ planMode: 'hidden' }),
  label: (a) => (a.action === 'add' ? `${a.title ?? ''}${a.when ? ` @ ${a.when}` : ''}` : 'list'),
  async run({ action, title, when }) {
    if (process.platform !== 'darwin') return { output: 'Reminders are only available on macOS.', isError: true };
    try {
      if (action === 'add') {
        if (title === undefined || isBlank(title))
          return { output: 'title is required: a blank reminder is not saved.', isError: true };
        const d = when ? parseWhen(when) : undefined;
        if (when && !d) return { output: whenProblem(when), isError: true };
        const passed = d && passedProblem(d);
        if (passed) return { output: passed, isError: true };
        const s = await addReminder(title, d);
        return { output: `Added reminder: ${s}`, summary: s };
      }
      const items = await listReminders();
      return {
        output: firstLines(items, REMINDERS_SHOWN, 'reminder').join('\n') || 'No open reminders.',
        summary: `${items.length} open`,
      };
    } catch (e) {
      return { output: appleProblem('Reminders', e), isError: true };
    }
  },
});
