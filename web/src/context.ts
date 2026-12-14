import { compactionCell, litCells } from './pixel/meter';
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
  /** The model's context window; without one there is no bar, only the count. */
  limit?: number;
  /** Cells of the bar to light. */
  lit?: number;
  /** The cell compaction starts in, when the engine named the point: the bar's frame is notched there. */
  notch?: number;
  /** Beside the bar: "12.4k / 131k", or "12.4k tokens" without a window. */
  text: string;
  /**
   * The tooltip, and what a screen reader reads: the count in whole numbers ("12,400 of 131,072 tokens of context
   * used"), then what quail does about it when the engine named its compaction point.
   */
  tip: string;
}

const whole = (n: number): string => n.toLocaleString('en');

/**
 * The meter for a conversation's status, or nothing until the engine has a count (the first reply measured). The
 * page never works out a share of its own: the notch and every sentence about compaction come from the count the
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
  const notch = compactionCell(status.contextCompactAt, limit);
  const count = `${whole(used)} of ${whole(limit)} tokens of context used`;
  const note = notch === undefined ? '' : compactionNote(used, limit, status.contextCompactAt ?? 0);
  return {
    used,
    limit,
    lit: litCells(used, limit),
    ...(notch === undefined ? {} : { notch }),
    text: `${formatTokens(used)} / ${formatTokens(limit)}`,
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
