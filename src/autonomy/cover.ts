import { type Call, decide, type World } from './decide';
import type { GrantDraft } from './offer';

/** A call the owner answered, as its row has it. */
export interface AnsweredCall extends Call {
  readonly yes: boolean;
}

export interface Cover {
  /** How many the owner answered. */
  readonly answered: number;
  /** How many of them this standing yes would have let through. */
  readonly through: number;
  /** How many of those the owner had said no to. */
  readonly refused: number;
}

/**
 * What a standing yes would have done with the calls the owner answered. Asks decide(), so it can't promise more. Left
 * out is only what has nothing to do with the calls themselves: a pause, a stop and the limits of a day.
 */
export function coverOf(draft: GrantDraft, calls: readonly AnsweredCall[], now: number): Cover {
  const world: World = {
    now,
    running: true,
    grants: [{ ...draft, id: 0 }],
    used: () => 0,
    usedAll: 0,
    perDay: 1,
    stopped: () => false,
    trusted: () => false,
    holdMs: { trial: 0, trusted: 0 },
  };
  const through = calls.filter((c) => decide(c, world).do !== 'ask');
  return { answered: calls.length, through: through.length, refused: through.filter((c) => !c.yes).length };
}
