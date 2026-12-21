import { ringFill, ringTick } from './contextring';
import type { StatusLine } from './store';

/**
 * A token count in a few characters: as it is below a thousand, then thousands with one decimal up to a hundred
 * thousand and whole above it, then millions the same way (999, 12.4k, 131k, 1.0M). The decimal stays even when it
 * is zero, so a count that ticks from 11.9k to 12.0k keeps its width.
 */
export function formatTokens(tokens: number): string {
  const n = Number.isFinite(tokens) && tokens > 0 ? Math.round(tokens) : 0;
  if (n < 1000) return String(n);
  if (n < 999_500) return `${scaled(n / 1000)}k`;
  return `${scaled(n / 1_000_000)}M`;
}

/** One decimal below a hundred (the rounding included: 99.95 is already 100), none from there. */
const scaled = (value: number): string => (value < 99.95 ? value.toFixed(1) : String(Math.round(value)));

/** What the context meter shows for a conversation. */
export interface ContextMeterView {
  used: number;
  /** The model's context window; without one there is no ring, only the count. */
  limit?: number;
  /** How much of the ring is filled, from 0 to 1 (ringFill). */
  fill?: number;
  /** Where compaction starts, as a share of the way round, when the engine named the point: the ring's tick. */
  tick?: number;
  /** In place of the ring when there is no window: "12.4k tokens". */
  text?: string;
  /**
   * The tooltip, and what a screen reader reads: the count in whole numbers ("12,400 of 131,072 tokens of context
   * used"), then what quail does about it when the engine named its compaction point.
   */
  tip: string;
}

/**
 * The meter before the engine has a count, for a conversation whose owner asked for its context (/context): an empty
 * ring, so the breakdown has a button to open at.
 */
export const UNMEASURED_METER: ContextMeterView = {
  used: 0,
  limit: 0,
  fill: 0,
  tip: 'No tokens of context counted yet',
};

const whole = (n: number): string => n.toLocaleString('en');

/**
 * The meter for a conversation's status, or nothing until the engine has a count (the first reply measured). The
 * page never works out a share of its own: the tick and every sentence about compaction come from the count the
 * engine named (`contextCompactAt`, from its compaction trigger), so they are true whatever `[compaction]` is set
 * to, and are left out when it named none.
 */
export function contextMeter(
  status: Pick<StatusLine, 'contextUsed' | 'contextLimit' | 'contextCompactAt'>,
): ContextMeterView | undefined {
  const used = status.contextUsed;
  if (used === undefined || !(used > 0)) return undefined;
  const limit = status.contextLimit;
  if (limit === undefined) {
    return { used, text: `${formatTokens(used)} tokens`, tip: `${whole(used)} tokens of context used` };
  }
  const tick = ringTick(status.contextCompactAt, limit);
  const count = `${whole(used)} of ${whole(limit)} tokens of context used`;
  const note = tick === undefined ? '' : compactionNote(used, limit, status.contextCompactAt ?? 0);
  return {
    used,
    limit,
    fill: ringFill(used, limit),
    ...(tick === undefined ? {} : { tick }),
    tip: note ? `${count}. ${note}` : count,
  };
}

/**
 * What quail does about a count, given the point it summarises at. The rule is a plain fact, said always. Past the
 * point a summary is due at one of the next requests. Once the window itself is full the engine no longer
 * summarises (a summary request would not fit): it drops old tool output, or whole old turns, so that is what is
 * said there (Session.shouldCompact).
 */
function compactionNote(used: number, limit: number, compactAt: number): string {
  const rule = `Quail summarises the conversation at ${formatTokens(compactAt)}.`;
  if (used >= limit) return `${rule} The window is full, so it drops old tool output or whole old turns instead.`;
  return used > compactAt ? `${rule} Quail will compact the conversation soon.` : rule;
}
