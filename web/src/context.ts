import { litCells } from './pixel/meter';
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
  /** Beside the bar: "12.4k / 131k", or "12.4k tokens" without a window. */
  text: string;
  /** The same in whole numbers, for a screen reader: "12,400 of 131,072 tokens of context used". */
  label: string;
  /** The label, and that quail is about to compact when the engine's own rule says so. */
  tip: string;
}

const whole = (n: number): string => n.toLocaleString('en');

/**
 * The meter for a conversation's status, or nothing before its first request (no tokens sent yet). The compaction
 * note is said only past the count the engine named (`contextCompactAt`, from its compaction trigger): the page
 * never works out a share of its own, so the sentence is true whatever `[compaction]` is set to.
 */
export function contextMeter(
  status: Pick<StatusLine, 'contextUsed' | 'contextLimit' | 'contextCompactAt'>,
): ContextMeterView | undefined {
  const used = status.contextUsed;
  if (used === undefined || !(used > 0)) return undefined;
  const limit = status.contextLimit;
  if (limit === undefined) {
    const label = `${whole(used)} tokens of context used`;
    return { used, text: `${formatTokens(used)} tokens`, label, tip: label };
  }
  const label = `${whole(used)} of ${whole(limit)} tokens of context used`;
  const compactAt = status.contextCompactAt;
  const due = compactAt !== undefined && used > compactAt;
  return {
    used,
    limit,
    lit: litCells(used, limit),
    text: `${formatTokens(used)} / ${formatTokens(limit)}`,
    label,
    tip: due ? `${label}. quail will compact the conversation soon.` : label,
  };
}
