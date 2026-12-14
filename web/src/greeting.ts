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

/** A line home can open with. `when` keeps it to one part of the day, and `before` to the hours before that one. */
export interface Greeting {
  text: string;
  when?: DayPart;
  before?: number;
}

/**
 * The lines home greets the owner with, in quail's voice: plain, warm, sentence case, no exclamation marks, and a
 * few that remember it is a bird. Each is short enough for one line of the display serif on a wide window, each is a
 * different thought, and no closing question ends more than two of them. The apostrophes are typographic: the serif
 * has them. The order is kept (a line's index is what this browser remembers), so add new lines at the end.
 */
export const GREETINGS: readonly Greeting[] = [
  { text: 'What are we working on?' },
  { text: 'Where shall we start?' },
  { text: 'What’s on your mind?' },
  { text: 'Ready when you are.' },
  { text: 'What needs doing?' },
  { text: 'Pick a thread and we’ll pull it.' },
  { text: 'Hello again. What’s first?' },
  { text: 'One thing at a time. Where to begin?' },
  { text: 'What are you curious about?' },
  { text: 'A clean page. What’s next?' },
  { text: 'Bring me the hard part.' },
  { text: 'Start anywhere. We’ll tidy up after.' },
  { text: 'Good morning. What are we working on?', when: 'morning' },
  { text: 'Morning. What’s first today?', when: 'morning' },
  { text: 'Up with the birds. Where shall we start?', when: 'morning', before: 9 },
  { text: 'New day. What’s the plan?', when: 'morning' },
  { text: 'Good afternoon. What’s next?', when: 'afternoon' },
  { text: 'Afternoon. What needs finishing?', when: 'afternoon' },
  { text: 'Afternoon already. What’s left?', when: 'afternoon' },
  { text: 'The afternoon is yours. What shall we do?', when: 'afternoon' },
  { text: 'Good evening. What’s on the list?', when: 'evening' },
  { text: 'Evening. What are we picking up?', when: 'evening' },
  { text: 'The day is winding down. What’s left?', when: 'evening' },
  { text: 'Home to roost. What needs wrapping up?', when: 'evening' },
  { text: 'Working late? Let’s get into it.', when: 'late' },
  { text: 'Still up. What can’t wait?', when: 'late' },
  { text: 'A quiet hour. What shall we think through?', when: 'late' },
  { text: 'Owl hours. What do you need?', when: 'late' },
];

/** Whether a line can be said at an hour (0 to 23): any line for any hour, a keyed one only in its part of the day. */
export function fitsHour(line: Greeting, hour: number): boolean {
  if (line.when && line.when !== dayPart(hour)) return false;
  return line.before === undefined || hour < line.before;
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
 * a line keyed to a part of the day ("Owl hours", left open overnight) is picked again once it no longer fits the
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
