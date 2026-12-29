import type { Label } from '../autonomy/label';
import { leftOutFor } from '../llm/share';
import { countOf } from '../util/count';
import { keptOf, type ToolContext } from './registry';

/** Whoever reads a list: the model, and what it may have. */
export type Reader = Pick<ToolContext, 'mayRead' | 'model'>;

/** Says of the things in a list that the model may not have that they are there. One doesn't keep the others from it. */
export function notListed(labels: readonly Label[], reader: Reader, one: string): string[] {
  const kept = labels.map((label) => keptOf(label, reader)).filter((kinds) => kinds.length);
  if (!kept.length) return [];
  const what = `${countOf(kept.length, one)} ${kept.length === 1 ? 'holds' : 'hold'}`;
  return [leftOutFor([...new Set(kept.flat())], reader.model ?? 'this model', what)];
}

/** The things in a list that the model may have, and what is said of the others (notListed). */
export const tellable = <T extends { label: Label }>(items: readonly T[], reader: Reader, one: string) => ({
  told: items.filter(({ label }) => !keptOf(label, reader).length),
  leftOut: notListed(
    items.map(({ label }) => label),
    reader,
    one,
  ),
});
