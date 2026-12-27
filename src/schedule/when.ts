import { isBlank } from '../util/text';

/**
 * When a schedule runs, as its owner writes it: `hourly`, or days and a time on a 24-hour clock. Few forms on purpose.
 * One that quail guessed at would run at another time than was meant, and nobody would be there to notice.
 */

/** Every form there is, as a refusal and the help show them. */
export const WHEN_EXAMPLES = ['hourly', 'daily 8:00', 'weekdays 8:00', 'weekends 9:30', 'mon,thu 18:00'];

/** The days by name, at the number launchd and Date both give them. */
const DAY_NAMES = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];
const EVERY_DAY = [0, 1, 2, 3, 4, 5, 6];
const DAY_SETS = new Map([
  ['daily', EVERY_DAY],
  ['weekdays', [1, 2, 3, 4, 5]],
  ['weekends', [6, 0]],
]);

/** When a schedule runs. */
export interface Timing {
  /** The form it is stored and shown in: lower case, each day once, no zero in front of the hour. */
  text: string;
  /** The days and the time on them; undefined for every hour, on the hour. */
  at?: { days: readonly number[]; hour: number; minute: number };
}

/** One entry of launchd's StartCalendarInterval. What is left out stands for every one. */
export interface CalendarInterval {
  Weekday?: number;
  Hour?: number;
  Minute: number;
}

/** What `text` says about when, or undefined when it is none of WHEN_EXAMPLES' forms. */
export function parseTiming(text: string): Timing | undefined {
  const typed = text.trim().toLowerCase();
  if (typed === 'hourly') return { text: 'hourly' };
  const [, dayText, hourText, minuteText] = /^(\S+)\s+(\d{1,2}):(\d{2})$/.exec(typed) ?? [];
  if (dayText === undefined) return undefined;
  const [hour, minute] = [Number(hourText), Number(minuteText)];
  if (hour > 23 || minute > 59) return undefined;
  const time = `${hour}:${minuteText}`;
  const set = DAY_SETS.get(dayText);
  if (set) return { text: `${dayText} ${time}`, at: { days: set, hour, minute } };
  const named = dayText.split(',').map((name) => DAY_NAMES.indexOf(name));
  if (named.includes(-1)) return undefined;
  const days = EVERY_DAY.filter((day) => named.includes(day));
  return { text: `${days.map((day) => DAY_NAMES[day]).join(',')} ${time}`, at: { days, hour, minute } };
}

/** The times launchd starts it at. */
export function calendarIntervals({ at }: Timing): CalendarInterval[] {
  if (!at) return [{ Minute: 0 }];
  const time = { Hour: at.hour, Minute: at.minute };
  return at.days.length === EVERY_DAY.length ? [time] : at.days.map((Weekday) => ({ Weekday, ...time }));
}

const MINUTE_MS = 60_000;

/**
 * The first run after `from`, on this Mac's clock. Each day's time is made from its date, not by adding 24 hours, so a
 * day on which the clocks change has it at the same time. A time that such a day skips is the hour after it.
 */
export function nextRun({ at }: Timing, from: Date): Date {
  if (!at) return nextHour(from);
  // A week from now is the same weekday, for the one whose time today has passed.
  for (let ahead = 0; ahead <= 7; ahead++) {
    const next = new Date(from.getFullYear(), from.getMonth(), from.getDate() + ahead, at.hour, at.minute);
    if (next > from && at.days.includes(next.getDay())) return next;
  }
  throw new Error('a schedule has at least one day');
}

/** The next minute 0 on the clock. */
function nextHour(from: Date): Date {
  let next = Math.floor(from.getTime() / MINUTE_MS) * MINUTE_MS;
  do next += (60 - new Date(next).getMinutes()) * MINUTE_MS;
  while (new Date(next).getMinutes() !== 0);
  return new Date(next);
}

/** A new schedule as it was typed, or the sentence that says what to type. */
export type Added = { timing: Timing; prompt: string } | { refused: string };

const EXAMPLE_LIST = WHEN_EXAMPLES.join(', ');

/** When and the prompt, in quotes or not: a slash command's line comes as it was typed. */
const WHEN_FIRST = /^(?:"([^"]*)"|“([^”]*)”|'([^']*)'|(hourly(?!\s+\d{1,2}:\d{2})|\S+\s+\S+))(?:\s+([\s\S]*))?$/i;

/**
 * What follows `schedule add`: when, then the prompt. A shell gives each in a word of its own when both were quoted,
 * and the prompt is then taken as it is. Anything else is read as one line, and loses the quotes round the prompt.
 */
export function readAdd(words: readonly string[]): Added {
  const [first = '', ...rest] = words;
  const alone = parseTiming(first);
  // `weekdays 8:00` and `brief me` as two words, or `hourly` before the words of a prompt.
  if (alone && rest.length && !(alone.at === undefined && /^\d{1,2}:\d{2}$/.test(rest[0])))
    return withPrompt(alone, rest.join(' ').trim());
  const line = words.join(' ').trim();
  const [, double, curly, single, bare, prompt = ''] = WHEN_FIRST.exec(line) ?? [];
  const when = double ?? curly ?? single ?? bare ?? line;
  const timing = parseTiming(when);
  return timing ? withPrompt(timing, unquoted(prompt.trim())) : { refused: notATime(when) };
}

const notATime = (when: string) =>
  `${when ? `"${when}" is not a time quail knows` : 'Say when'}. Use one of: ${EXAMPLE_LIST}.`;

function withPrompt(timing: Timing, prompt: string): Added {
  if (prompt) return { timing, prompt };
  return { refused: `Say what to ask after the time (${EXAMPLE_LIST}): add "${timing.text}" "What is due today?"` };
}

/** `"brief me"` without its quotes; text with more quotes in it keeps them all. */
function unquoted(text: string): string {
  const [, double, curly, single] = /^(?:"([^"]*)"|“([^“”]*)”|'([^']*)')$/.exec(text) ?? [];
  return (double ?? curly ?? single ?? text).trim();
}

/** A new schedule as a form has it, each part in a field of its own. */
export interface AddForm {
  when: string;
  question: string;
}

/** What to say beside each field of the form that quail can't read. */
export type FieldRefusals = Partial<Record<keyof AddForm, string>>;

/**
 * What the form holds, or what is wrong with every field at once. A field that is all in quotes loses them, as on the
 * line of a command: README shows both parts in quotes, and `"today"` is meant as the briefing.
 */
export function readForm(form: AddForm): Extract<Added, { timing: Timing }> | { refused: FieldRefusals } {
  const when = unquoted(form.when.trim());
  const prompt = unquoted(form.question.trim());
  const timing = parseTiming(when);
  if (timing && !isBlank(prompt)) return { timing, prompt };
  return {
    refused: {
      ...(timing ? {} : { when: notATime(when) }),
      ...(isBlank(prompt) ? { question: 'Say what to ask.' } : {}),
    },
  };
}
