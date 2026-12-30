import type { Presence } from '../keeper/types';

const MINUTE = 60_000;
/** So long without a key or the mouse is a pause, and so long is away. */
export const PAUSE_AFTER = 15_000;
export const AWAY_AFTER = 5 * MINUTE;

/** The next presence from the idle time macOS gives and whether the screen is locked; the same object when nothing changed. */
export function presenceStep(was: Presence | undefined, idleMs: number, locked: boolean, now: number): Presence {
  const state = locked ? 'locked' : idleMs >= AWAY_AFTER ? 'away' : idleMs >= PAUSE_AFTER ? 'pause' : 'typing';
  if (was?.state === state) return was;
  const wasGone = was?.state === 'away' || was?.state === 'locked';
  const isHere = state === 'typing' || state === 'pause';
  return {
    state,
    since: now,
    ...(wasGone && isHere ? { back: now } : was?.back !== undefined ? { back: was.back } : {}),
  };
}

/** What code knows when it asks whether this is a moment for something that waits. */
export interface Between {
  now: number;
  presence?: Presence;
  inMeeting: boolean;
  /** When the last event with others ended. */
  meetingOver?: number;
  /** Since when it waits. */
  since: number;
}

/** Whether the owner is between two things, so that a word costs them least. */
export function atBreak(s: Between): boolean {
  if (s.inMeeting) return false;
  const p = s.presence;
  if (!p) return true; // nothing to go by: no app runs here
  if (p.state === 'away' || p.state === 'locked') return false;
  const lately = (at: number | undefined, ms: number) => at !== undefined && s.now - at <= ms;
  if (lately(p.back, 2 * MINUTE)) return true;
  if (s.now - s.since >= 90 * MINUTE) return true;
  if (p.state === 'typing') return false;
  return lately(s.meetingOver, 10 * MINUTE) || s.now - s.since >= 45 * MINUTE;
}

/** When to leave, and when to say so: the way at normal speed, a quarter on top, ten minutes for the rest. */
export function leaveAt(start: number, wayMs: number): { leave: number; tell: number } {
  const step = 5 * MINUTE;
  const leave = Math.floor((start - wayMs * 1.25 - 10 * MINUTE) / step) * step;
  return { leave, tell: leave - 10 * MINUTE };
}
