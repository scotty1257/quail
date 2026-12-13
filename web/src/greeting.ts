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

/** A line home can open with; `when` keeps it to one part of the day. */
export interface Greeting {
  text: string;
  when?: DayPart;
}

/**
 * The lines home greets the owner with, in quail's voice: plain, warm, sentence case, no exclamation marks, and a
 * few that remember it is a bird. Each is short enough for one line of the display serif on a wide window. The order
 * is kept (a line's index is what this browser remembers), so add new lines at the end.
 */
export const GREETINGS: readonly Greeting[] = [
  { text: 'What are we working on?' },
  { text: 'Where shall we start?' },
  { text: "What's on your mind?" },
  { text: 'Ready when you are.' },
  { text: 'What needs doing?' },
  { text: "Pick a thread and we'll pull it." },
  { text: "Back again. What's first?" },
  { text: "One thing at a time. What's first?" },
  { text: 'What are you curious about?' },
  { text: "The nest is tidy. What's next?" },
  { text: 'Quiet in the covey. What shall we start?' },
  { text: 'Small steps cover ground. Where to?' },
  { text: 'Good morning. What are we working on?', when: 'morning' },
  { text: "Morning. What's first today?", when: 'morning' },
  { text: 'Up with the birds. Where shall we start?', when: 'morning' },
  { text: "A fresh morning. What's the plan?", when: 'morning' },
  { text: "Good afternoon. What's next?", when: 'afternoon' },
  { text: 'Afternoon. What needs finishing?', when: 'afternoon' },
  { text: "Halfway through the day. What's left?", when: 'afternoon' },
  { text: 'The afternoon is yours. What shall we do?', when: 'afternoon' },
  { text: 'Good evening. What are we working on?', when: 'evening' },
  { text: 'Evening. One more thing before you stop?', when: 'evening' },
  { text: "The day is winding down. What's left?", when: 'evening' },
  { text: 'Home to roost. Anything to wrap up?', when: 'evening' },
  { text: "Working late? Let's get into it.", when: 'late' },
  { text: "Still up. What can't wait?", when: 'late' },
  { text: 'A quiet hour. What are we working on?', when: 'late' },
  { text: 'Owl hours. What do you need?', when: 'late' },
];

/**
 * The line home opens with at `now`: one written for that part of the day or for any hour, and never the one at
 * index `last` (the line this browser showed last time). Pure: the moment is the seed, so the same moment gives the
 * same line, and a test can ask for any hour.
 */
export function greeting(now: Date, last?: number): { index: number; text: string } {
  const part = dayPart(now.getHours());
  const fits = GREETINGS.flatMap((g, i) => (!g.when || g.when === part ? [i] : []));
  const index = pickOther(fits, now.getTime(), last);
  return { index, text: GREETINGS[index].text };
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
