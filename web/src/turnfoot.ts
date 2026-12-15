import type { Block } from '../../src/interaction/blocks';
import type { ModelChoice } from '../../src/interaction/models';
import {
  cacheTone,
  formatRequestRows,
  type LinePart,
  summarizeTurn,
  type TurnStats,
  turnLineParts,
} from '../../src/interaction/turnstats';
import { modelName } from './modelname';

/**
 * A finished turn's stats as the transcript draws them in the row under its answer: a glance (the model, the speed and
 * the cache share) that opens to the details (the whole turn line and a row per model request). Pure, so a test can
 * ask what each turn shows and where.
 */

/** One piece of the glance or the whole line, with the cache share's tone when it has one. */
export interface StatsPart {
  kind: LinePart['kind'] | 'model';
  text: string;
  tone?: ReturnType<typeof cacheTone>;
}

/** What a finished turn's stats show: the glance in the row, and what it opens to. */
export interface StatsView {
  glance: StatsPart[];
  /** The whole turn line, as the terminal prints it under a turn. */
  line: StatsPart[];
  /** One row per model request, as the terminal's ctrl+o breakdown has them. */
  requests: string[];
}

/** The parts of the turn line the glance keeps: how fast the model wrote and how much of the prompt it reused. */
const GLANCE: readonly StatsPart['kind'][] = ['speed', 'cache'];

/**
 * What a turn's stats show, led in the glance by the model's short name when the page knows it, named as the model
 * buttons name it: the catalogue's own name from `models` when it has one, else one read from the id (Ornith 1.5
 * 35B-A3B, not the id smoke/Ornith-1.5-35B-A3B it is routed on). The whole line keeps the full id, first. Undefined
 * for a turn with no output tokens: it said nothing, so there is nothing to measure.
 *
 * The cache share is coloured by how good it is, except on the conversation's first turn (`first`): there was nothing
 * before it to reuse, so a red "0% cached" would blame the cache for the conversation being new. There it is muted.
 */
export function statsView(
  stats: TurnStats,
  model?: string,
  o: { first?: boolean; models?: readonly Pick<ModelChoice, 'id' | 'name'>[] } = {},
): StatsView | undefined {
  const summary = summarizeTurn(stats);
  const tone = summary.cacheShare === undefined || o.first ? undefined : cacheTone(summary.cacheShare);
  // Spaced units, as the tool rows and the Done line write a time ("2.3 s"); the terminal packs them on.
  const line: StatsPart[] = turnLineParts(summary, 'spaced').map((p) =>
    p.kind === 'cache' && tone ? { ...p, tone } : { kind: p.kind, text: p.text },
  );
  if (!line.length) return undefined;
  const glance = [
    ...(model ? [{ kind: 'model' as const, text: modelName(model, o.models) }] : []),
    ...line.filter((p) => GLANCE.includes(p.kind)),
  ];
  const whole = model ? [{ kind: 'model' as const, text: model }, ...line] : line;
  return { glance, line: whole, requests: formatRequestRows(stats, 'spaced') };
}

/** The approval answers that decline: the card says "Declined" for both (a plain no, and a no with a note). */
const DECLINES: ReadonlySet<string> = new Set(['no', 'feedback']);

/**
 * The turns that ended on a decline with no answer after it. They get no stats line of their own: the approval card's
 * "Declined" closes the turn, and a stats line under it would read as a result. A turn with an answer, before the
 * decline or after it, keeps its stats in that answer's row.
 */
export function declinedTurns(blocks: readonly Block[]): Set<string> {
  const out = new Set<string>();
  for (const b of blocks) {
    if (b.kind === 'approval' && b.answer !== undefined && DECLINES.has(b.answer)) out.add(b.turnId);
    else if (b.kind === 'approval' || (b.kind === 'assistant' && b.text.trim() !== '')) out.delete(b.turnId);
  }
  return out;
}

/**
 * Whether an answer has the row under it yet: only once it has finished and has words, so a half-written one is never
 * copied or shared.
 */
export function hasActions(block: { streaming: boolean; text: string }): boolean {
  return !block.streaming && block.text.trim() !== '';
}

/** A finished reply that has its row (see hasActions). */
const hasRow = (b: Block): boolean => b.kind === 'assistant' && hasActions(b);

/**
 * Which answer of each turn carries the turn's stats in its row: the turn's last reply that has the full row, so not
 * an aside before a tool call (`asides`, see asideIds), which has Copy alone. A turn with no such reply is not in the
 * map; its stats get a line of their own after it.
 */
export function statsAnswers(blocks: readonly Block[], asides: ReadonlySet<string>): Map<string, string> {
  const out = new Map<string, string>();
  for (const b of blocks) if (hasRow(b) && !asides.has(b.id)) out.set(b.turnId, b.id);
  return out;
}
