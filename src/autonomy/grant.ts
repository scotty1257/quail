import type { DataKind, Writer } from './label';

/** A standing yes: this kind, at this place, led to by these people's words, may happen without asking. */
export interface Grant {
  readonly id: number;
  readonly kind: string;
  /** Matched whole. There is no wildcard. */
  readonly scope: string;
  /** Whose words may lead to it, beside the owner's and quail's. 'anyone' works for tier `undo` only. */
  readonly from: 'anyone' | readonly Writer[];
  /** The kinds that may reach a recipient who has not seen them. At most TELLABLE. */
  readonly mayTell: readonly DataKind[];
  /** Set: it counts in that mission alone, and ends with it. */
  readonly mission: string | null;
  readonly perDay: number;
  readonly expires: number;
}

/** What a mission's plan asks for, compiled by code from its steps and shown as the card's list. */
export type Need = Pick<Grant, 'kind' | 'scope' | 'from' | 'mayTell' | 'perDay'>;

/**
 * The only kinds a standing yes may pass on to someone who has not seen them, and the only ones a session may have read
 * and still search the web. Not mail or messages: they hold sign-in codes and other people's words.
 */
export const TELLABLE: readonly DataKind[] = ['calendar'];
