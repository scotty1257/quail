/** The numbers of the track record. Judgement, not measured: `quail assistant record` prints what they did. */
export const RECORD = {
  /** Done this often under a grant, on this many days, with today's model and nothing gone wrong: trusted. */
  trusted: { times: 5, days: 3 },
  /** The owner said yes this often in a row, on this many days: the page offers a standing yes. */
  offer: { times: 3, days: 2 },
  /** How long quail asks again after the owner stopped one. */
  stoppedMs: 24 * 3_600_000,
  /** So many of the last `of` taken back: quail asks once whether to go on by itself. */
  back: 3,
  of: 10,
} as const;

export interface Tally {
  readonly times: number;
  readonly days: number;
}

export const enough = (t: Tally, needed: Tally): boolean => t.times >= needed.times && t.days >= needed.days;

/**
 * Why what happened ends the standing yes for this kind and place, or undefined when it only starts its record again. An
 * Undo never does: it is asked about instead (asksAbout).
 */
export function endsGrant(o: { wrong: boolean; unknownInARow: number }): string | undefined {
  if (o.wrong) return 'You said one was wrong.';
  if (o.unknownInARow >= 2) return 'Quail could not tell twice in a row whether it was done.';
  return undefined;
}

/**
 * Whether to ask the owner if they still want this done by itself: they took back at least 3 of the last 10. `back` counts
 * runs in which they took something back, so "Undo all 4" is one judgement.
 */
export const asksAbout = (o: { runs: number; back: number }): boolean => o.back >= RECORD.back && o.runs <= RECORD.of;
