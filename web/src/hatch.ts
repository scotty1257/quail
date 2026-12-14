import type { Block } from '../../src/interaction/blocks';

/** A turn must run longer than this for the egg to hatch: a quick answer ends as it always did. */
export const HATCH_AFTER_MS = 20_000;

/** How long the hatched line stays before it fades out. */
export const HATCH_SHOW_MS = 4000;

/**
 * Whether a finished turn hatches the egg: it ended `done` after more than HATCH_AFTER_MS, ran at least one tool
 * (a long turn that only thought isn't a task), and ends on an answer that has stopped streaming. A turn that failed,
 * was stopped or ended on an approval nobody answered has no answer to end on.
 */
export function hatchDue(o: {
  startedAt: number;
  endedAt: number;
  ended: { turnId: string; outcome: string };
  blocks: readonly Block[];
}): boolean {
  if (o.ended.outcome !== 'done') return false;
  if (o.endedAt - o.startedAt <= HATCH_AFTER_MS) return false;
  if (!o.blocks.some((b) => b.kind === 'tool' && b.turnId === o.ended.turnId)) return false;
  const last = o.blocks.at(-1);
  return last?.kind === 'assistant' && last.text.trim() !== '' && !last.streaming;
}

/** What the page has seen of the conversation it shows, kept between renders. See watchTurn. */
export interface Watch {
  session: string;
  /** How many times the conversation was rebuilt from a replay (Conversations.resets). */
  resets: number;
  busy: boolean;
  /** The id of the last turn.ended the conversation holds. */
  endedId?: string;
  /** The page has caught up with the conversation's replay (Conversations.caughtUp), so what it sees now is live. */
  caughtUp: boolean;
  /** When this page saw a turn start, by its own clock. Set only by a busy turning true in front of it. */
  startedAt?: number;
  /** `endedId` as it was when that turn started, so a turn.ended that came after it can be told from an old one. */
  startEndedId?: string;
  /** When this page saw that turn end, by its own clock. Set only for a turn it watched start. */
  endedAt?: number;
}

/**
 * The next Watch, given the last one and what the page shows now. The hatch follows only a turn this page watched run
 * live, so a start is recorded only when `busy` turns true between two looks at the same conversation. Opening or
 * switching to a conversation, or a reconnect that rebuilt it from a replay (`resets` changed), begins a new Watch with
 * no start: the replay ends with the last turn's turn.ended, which must never hatch anything. A reconnect that is not
 * a reset replays too, and its attach reply's busy:false can reach the same render as the replayed turn.ended, so
 * until the page has caught up it takes neither a start nor an end, and forgets a turn it saw start: a turn the
 * reconnect cut into never hatches. A fall of `busy` counts as the turn's end only if a turn.ended arrived since the
 * start, so a command that holds the conversation (/compact) is not a turn.
 */
export function watchTurn(
  prev: Watch | undefined,
  now: { session: string; resets: number; busy: boolean; endedId?: string; caughtUp: boolean },
  at: number,
): Watch {
  if (!prev || prev.session !== now.session || prev.resets !== now.resets) return { ...now };
  if (!now.caughtUp) return { ...prev, ...now, startedAt: undefined, startEndedId: undefined, endedAt: undefined };
  if (now.busy && !prev.busy) return { ...prev, ...now, startedAt: at, startEndedId: now.endedId, endedAt: undefined };
  const turnEnded = !now.busy && prev.busy && prev.startedAt !== undefined && now.endedId !== prev.startEndedId;
  return { ...prev, ...now, ...(turnEnded ? { endedAt: at } : {}) };
}

/**
 * Names one conversation's turn. Turn ids count up from t1 in every conversation, so a bare id from one would be taken
 * for the same turn in another: what the page has already hatched, and a hatch's React key, use this.
 */
export const hatchKey = (session: string, turnId: string): string => `${session}:${turnId}`;
