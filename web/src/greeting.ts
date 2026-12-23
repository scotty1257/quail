import { pickOther } from './pick';

/** The parts of a day a greeting can be written for. */
export type DayPart = 'morning' | 'afternoon' | 'evening' | 'late';

/** The part of the day an hour (0 to 23) falls in: morning from 5, afternoon from 12, evening from 17, late from 22. */
export function dayPart(hour: number): DayPart {
  if (hour >= 5 && hour < 12) return 'morning';
  if (hour >= 12 && hour < 17) return 'afternoon';
  if (hour >= 17 && hour < 22) return 'evening';
  return 'late';
}

/** A greeting home can open with. `when` keeps it to one part of the day. */
export interface Greeting {
  text: string;
  when?: DayPart;
}

/**
 * The greetings home opens with: a greeting and nothing after it, since the owner's name follows (greetingLine). Late
 * at night has none of its own, so the ones for any hour serve. The order is kept (a greeting's index is what this
 * browser remembers), so add new ones at the end.
 */
export const GREETINGS: readonly Greeting[] = [
  { text: 'Hello' },
  { text: 'Hi' },
  { text: 'Hello again' },
  { text: 'Welcome back' },
  { text: 'Good to see you' },
  { text: 'Good morning', when: 'morning' },
  { text: 'Morning', when: 'morning' },
  { text: 'Good afternoon', when: 'afternoon' },
  { text: 'Afternoon', when: 'afternoon' },
  { text: 'Good evening', when: 'evening' },
  { text: 'Evening', when: 'evening' },
];

/** Whether a greeting can be said at an hour (0 to 23): any for any hour, a keyed one only in its part of the day. */
export function fitsHour(line: Greeting, hour: number): boolean {
  return !line.when || line.when === dayPart(hour);
}

/** The large text on home: the greeting and the owner's name ("Good morning, Scotty"), or the greeting alone. */
export function greetingLine(text: string, name?: string): string {
  const called = name?.trim();
  return called ? `${text}, ${called}` : text;
}

/**
 * The line home opens with at `now`: one written for that hour or for any hour, and never the one at index `last`
 * (the line this browser showed last time). Pure: the moment is the seed, so the same moment gives the same line, and
 * a test can ask for any hour.
 */
export function greeting(now: Date, last?: number): { index: number; text: string } {
  const hour = now.getHours();
  const fits = GREETINGS.flatMap((g, i) => (fitsHour(g, hour) ? [i] : []));
  const index = pickOther(fits, now.getTime(), last);
  return { index, text: GREETINGS[index].text };
}

/**
 * The line home should show when it is looked at again at `now`, having shown `shown`. Home can stay open for days:
 * a line keyed to a part of the day ("Good evening", left open overnight) is picked again once it no longer fits the
 * hour. A line for any hour stays, and so does a keyed one that still fits, so nothing changes under the reader
 * without a reason; then `shown` itself is returned, and nothing redraws.
 */
export function refreshedGreeting(shown: { index: number; text: string }, now: Date): { index: number; text: string } {
  const line = GREETINGS[shown.index];
  if (!line?.when || fitsHour(line, now.getHours())) return shown;
  return greeting(now, shown.index);
}

/** The localStorage key for the index of the greeting this browser showed last. */
export const GREETING_KEY = 'quail.greeting.last';

/** The greeting shown last in this browser. Anything but a line's index (missing, junk, blocked storage) is none. */
export function readLastGreeting(storage?: Pick<Storage, 'getItem'>): number | undefined {
  try {
    const stored = storage?.getItem(GREETING_KEY);
    if (!stored || !/^\d+$/.test(stored)) return undefined;
    const index = Number(stored);
    return index < GREETINGS.length ? index : undefined;
  } catch {
    return undefined;
  }
}

/** Remembers the greeting just shown. A storage that refuses only means the next visit might repeat it. */
export function writeLastGreeting(index: number, storage?: Pick<Storage, 'setItem'>): void {
  try {
    storage?.setItem(GREETING_KEY, String(index));
  } catch {
    // Not remembered; the greeting is still shown.
  }
}

/** The localStorage key for the owner's name, so home can greet by it before the engine has answered. */
export const GREETING_NAME_KEY = 'quail.greeting.name';

/** The name home greeted last in this browser, or none when there is none or the storage is blocked. */
export function readGreetingName(storage?: Pick<Storage, 'getItem'>): string | undefined {
  try {
    return storage?.getItem(GREETING_NAME_KEY) || undefined;
  } catch {
    return undefined;
  }
}

/** Remembers the name the engine gave; none clears it. A storage that refuses only means the name appears later. */
export function writeGreetingName(name: string | undefined, storage?: Pick<Storage, 'setItem'>): void {
  try {
    storage?.setItem(GREETING_NAME_KEY, name ?? '');
  } catch {
    // Not remembered; the name shows once the engine answers.
  }
}
