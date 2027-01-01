import type { Moment } from './when';

/** What wants the owner's attention, whichever feature it comes from. */
export type Asks =
  /** Something goes out unless they stop it. `trusted`: it has done this well for a while. */
  | { what: 'held'; stage: 'trial' | 'trusted'; screen?: true }
  /** A nudge whose channel is chosen. `asked`: the owner pressed for it and waits. */
  | { what: 'nudge'; channel: 'now' | 'break'; pressing?: true; asked?: true }
  | { what: 'unknown' | 'failed' | 'waiting' | 'source' | 'mission' | 'digest' };

/**
 * How it goes out. `bar`: the menu bar and the page alone. `summary`: not by itself any more, the next summary has it.
 * `wait`: ask again at the next pass.
 */
export type Way = 'sound' | 'silent' | 'bar' | 'summary' | 'wait';

/** The one place that says whether quail may interrupt now. `between`: atBreak() for this one. */
export function wayOf(a: Asks, m: Moment, between: boolean): Way {
  const quiet = m.quietUntil !== undefined;
  const full = m.told.length >= m.perDay;
  const hushed = quiet || m.meetingUntil !== undefined;
  if (a.what === 'held') return a.stage === 'trusted' && !a.screen ? 'bar' : hushed ? 'silent' : 'sound';
  if (a.what === 'digest') return quiet ? 'wait' : 'silent';
  if (a.what === 'nudge' && a.asked) return 'silent';
  if (a.what === 'nudge' && a.pressing) return 'sound';
  if (a.what === 'nudge' && (quiet || full)) return 'summary';
  if (a.what === 'nudge' && a.channel === 'now') return 'sound';
  if (quiet) return 'wait';
  if (full && a.what !== 'unknown' && a.what !== 'failed') return 'summary';
  return between ? 'silent' : 'wait';
}

/** Whether it uses up one of the day's interruptions. Everything that puts a notification up does, but for these. */
export const counts = (a: Asks, way: Way): boolean =>
  (way === 'sound' || way === 'silent') && a.what !== 'digest' && !(a.what === 'nudge' && a.asked);
