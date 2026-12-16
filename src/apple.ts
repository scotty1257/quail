import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { z } from 'zod';
import { defineTool, traitsFor } from './tools/registry';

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
  return when
    ? `${title} — ${when.toLocaleString(undefined, { weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })}`
    : title;
}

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
  return out.split('\n').filter(Boolean).slice(0, 50);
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
        if (!title) return { output: 'title is required', isError: true };
        const d = when ? parseWhen(when) : undefined;
        if (when && !d) return { output: whenProblem(when), isError: true };
        const s = await addReminder(title, d);
        return { output: `Added reminder: ${s}`, summary: s };
      }
      const items = await listReminders();
      return { output: items.join('\n') || 'No open reminders.', summary: `${items.length} open` };
    } catch (e) {
      const msg = (e as Error).message;
      return {
        output: /not allowed|-1743|not authori/i.test(msg)
          ? 'macOS blocked access to Reminders. The user needs to allow it in System Settings → Privacy & Security → Automation.'
          : `Reminders error: ${msg.split('\n')[0]}`,
        isError: true,
      };
    }
  },
});
