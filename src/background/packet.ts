import type { LeftOut, Piece } from '../autonomy/background';
import { yours } from '../autonomy/decide';
import { type DataKind, join, kindsIn, type Label, QUAIL_SAID } from '../autonomy/label';
import { keptBack } from '../llm/share';
import { plainLine } from '../util/text';

/**
 * The first message of a background session (docs/superpowers/specs/2026-12-27-assistant/01-core.md, 9.4): what its
 * runner gathered, as far as the model may have it. Security-sensitive: it is the first of the three gates before a
 * hosted model, and it is what tells the model where a stranger's words begin and end.
 */

/** Characters that draw nothing. One of them inside a mark would hide it from code and leave it whole to a model. */
const UNDRAWN = String.raw`[\p{Default_Ignorable_Code_Point}\p{Cc}\s]*`;
/** A mark, and what follows it up to its end when it has one: to a model an unfinished one may do as well. */
const ITEM_MARK = new RegExp(
  `<(${UNDRAWN}(?:/${UNDRAWN})?${[...'item'].join(UNDRAWN)}(?![\\w-]))(?:([^<>]*)>)?`,
  'giu',
);
const EVERY_UNDRAWN = /\p{Default_Ignorable_Code_Point}/gu;

/** A text that can't end its own item, or begin another: `<item>` in it is written `[item]`. */
const insideItem = (text: string): string =>
  text.replace(ITEM_MARK, (_, mark: string, rest?: string) => {
    const written = rest === undefined ? `[${mark}` : `[${mark}${rest}]`;
    return written.replace(EVERY_UNDRAWN, '');
  });

const headingOf = ({ heading }: Piece): string => `## ${insideItem(plainLine(heading))}`;

/** A heading alone when there is no text: that is how code tells the model what to do, which an item never does. */
const asSent = (piece: Piece): string =>
  piece.text.trim() ? `${headingOf(piece)}\n<item>\n${insideItem(piece.text)}\n</item>` : headingOf(piece);

/** The kinds whose name is a plural, for the verb after them. */
const MANY: readonly DataKind[] = ['messages', 'screenImages', 'files'];

/** "your mail stays", "your mail and your files stay". */
function stays(kinds: readonly DataKind[]): string {
  const names = kinds.map(yours);
  const last = names.pop() ?? '';
  if (names.length) return `${names.join(', ')} and ${last} stay`;
  return `${last} ${MANY.includes(kinds[0]) ? 'stay' : 'stays'}`;
}

const asLeftOut = (piece: Piece, kinds: readonly DataKind[]): string =>
  `${headingOf(piece)} (left out: ${stays(kinds)} on this Mac)`;

/** How many pieces were held back for each kind. */
function counted(kept: readonly (readonly DataKind[])[]): LeftOut[] {
  const counts = new Map<DataKind, number>();
  for (const kind of kept.flat()) counts.set(kind, (counts.get(kind) ?? 0) + 1);
  return [...counts].map(([kind, count]) => ({ kind, count }));
}

/**
 * Joins the pieces a model may have. A piece it may not have keeps its heading, and is counted. `here`: the model runs
 * on this Mac, which may have all. `shared`: the `[share]` switches that are on.
 */
export function packetFor(
  pieces: readonly Piece[],
  here: boolean,
  shared: readonly DataKind[],
): { text: string; label: Label; leftOut: LeftOut[] } {
  const judged = pieces.map((piece) => ({
    piece,
    kept: keptBack(here, { holds: kindsIn(piece.label), background: true, shared }),
  }));
  const sent = judged.filter(({ kept }) => !kept.length).map(({ piece }) => piece.label);
  return {
    text: judged.map(({ piece, kept }) => (kept.length ? asLeftOut(piece, kept) : asSent(piece))).join('\n\n'),
    label: sent.length ? join(sent[0], ...sent.slice(1)) : QUAIL_SAID,
    leftOut: counted(judged.map(({ kept }) => kept)),
  };
}
