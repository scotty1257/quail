/**
 * What the Scheduled questions section of the app's settings page says, and when it reads its list again. Kept out of
 * React so tests can call it.
 */
import type { ScheduleRow } from '../../src/engine/protocol/results';
import { SCHEDULE_LIMITS } from '../../src/engine/protocol/version';
import { tooLong } from '../../src/interaction/text';

const capital = (text: string): string => text.charAt(0).toUpperCase() + text.slice(1);

/** "Mon, Tue and Thu" for "mon,tue,thu". */
function daysText(days: string): string {
  const names = days.split(',').map(capital);
  const last = names.pop() ?? '';
  return names.length ? `${names.join(', ')} and ${last}` : last;
}

/** When a question runs, in words: "Weekdays at 8:00" for "weekdays 8:00". A form it doesn't know stays as it is. */
export function timingText(timing: string): string {
  if (timing === 'hourly') return 'Every hour';
  const [, days, time] = /^([a-z,]+) (\d{1,2}:\d{2})$/.exec(timing) ?? [];
  return days === undefined ? timing : `${daysText(days)} at ${time}`;
}

/** How often the list is read again while a run goes on: nothing tells the page that one has ended. */
export const LOOK_AGAIN_MS = 3000;

/** How long a run may take to show up after Run now: macOS starts a new program, which first loads quail. */
export const STARTS_WITHIN_MS = 60_000;

/** A press of Run now that worked. */
export interface Pressed {
  at: number;
  /** When the run before it began, as the engine said then: the page's own row may be older than that. */
  started?: number;
}

/** What goes on with a question: `starting` until the engine says it runs, and `notStarted` when it never did. */
export type Run = 'starting' | 'running' | 'notStarted';

/** What goes on with a question now; undefined when nothing does. */
export function runOf(row: ScheduleRow, pressed: Pressed | undefined, now: number): Run | undefined {
  if (row.running) return 'running';
  if (!pressed || (row.started ?? 0) > (pressed.started ?? 0)) return undefined;
  return now - pressed.at < STARTS_WITHIN_MS ? 'starting' : 'notStarted';
}

/** The line under a question: when it runs, its next run and how the last one went. */
export const statusText = (row: ScheduleRow, run?: Run): string =>
  [timingText(row.timing), row.next, run === 'starting' ? 'starting…' : row.last].join(' · ');

/** What a new question's form holds. */
export interface QuestionForm {
  when: string;
  question: string;
}

/** What is wrong with each field of the form. */
export type FormProblems = Partial<Record<keyof QuestionForm, string>>;

/**
 * What is too long to send, or undefined. The engine refuses such a request whole, as one no page should send, so the
 * page says it first, beside the field.
 */
export function tooLongFor({ when, question }: QuestionForm): FormProblems | undefined {
  const { whenChars, questionChars } = SCHEDULE_LIMITS;
  const problems: FormProblems = {
    ...(when.length > whenChars ? { when: tooLong('A time', whenChars) } : {}),
    ...(question.length > questionChars ? { question: tooLong('A question', questionChars) } : {}),
  };
  return Object.keys(problems).length ? problems : undefined;
}
