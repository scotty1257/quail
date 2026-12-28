/** When a thing is, as the owner's clock has it. */
export interface Span {
  readonly start: Date;
  readonly end: Date;
  readonly allDay: boolean;
}

const MINUTE = 60_000;

/** The midnight that ends the day of `d`. */
const dayAfter = (d: Date): number => new Date(d.getFullYear(), d.getMonth(), d.getDate() + 1).getTime();

/**
 * From when on it is too late to add an event, or to move one there (`old`: where it is now). EffectDraft.until and the
 * tool's refusal both come from here, so a yes that was still offered can still be carried out.
 * - A time has passed when its minute is over, as in passedProblem (src/apple.ts). A day has passed when it is over.
 * - The old start doesn't count: a missed appointment is moved because it has passed.
 * - An event that only gets longer or shorter may be running: it counts until its new end.
 */
export function untilOf(to: Span, old?: Span): number {
  if (old && !to.allDay && old.start.getTime() === to.start.getTime()) return to.end.getTime();
  return to.allDay ? dayAfter(to.start) : to.start.getTime() + MINUTE;
}
