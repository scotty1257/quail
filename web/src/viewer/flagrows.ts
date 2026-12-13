import type { FlagBox } from './flaglayout';
import {
  type Band,
  byPinHeight,
  crossingsOf,
  GAP,
  type Item,
  type Line,
  MARGIN,
  placeLines,
  type Rect,
  type Size,
  type Sized,
  shrinkUntil,
  sizeOf,
  stackHeight,
} from './flagplace';

/** How many ways of sharing the boxes between the two bands are laid out to look for one whose leaders cross nothing. */
const CUTS_TRIED = 6;

/**
 * Boxes in the bands above and below the outline, for a frame with no room beside the part (the pane is often taller
 * than 4:3, and the part fills its width). In a band, boxes sit in rows ordered by their pins' x, the first row nearest
 * the part, each box as near over its pin as the leaders to the rows beyond it allow. Which pins go above and which
 * below is the cut, in pin-height order, whose leaders run through the fewest boxes, then the one nearest an even
 * split by the outline's middle. Undefined when even boxes shrunk to their ids do not fit.
 */
export function inRows(items: Item[], area: Rect, frame: Size): FlagBox[] | undefined {
  const bands = [
    { top: MARGIN, bottom: area.y - MARGIN },
    { top: area.y + area.height + MARGIN, bottom: frame.height - MARGIN },
  ].filter((b) => b.bottom > b.top);
  if (bands.length === 0) return undefined;
  const ordered = byPinHeight(items);
  const preferred = bands.length === 1 ? 0 : ordered.filter((it) => it.pin.y < area.y + area.height / 2).length;
  const across = { top: MARGIN, bottom: frame.width - MARGIN };
  const fits = (run: Sized[], band: Band) => stackHeight(rowsOf(run, across)) <= band.bottom - band.top;
  /** The cuts (how many boxes go in the first band) that fit both bands. */
  const cuts = (): number[] => {
    const sized = ordered.map(sizeOf);
    if (bands.length === 1) return fits(sized, bands[0]) ? [sized.length] : [];
    return Array.from({ length: sized.length + 1 }, (_, k) => k).filter(
      (k) => fits(sized.slice(0, k), bands[0]) && fits(sized.slice(k), bands[1]),
    );
  };
  shrinkUntil(ordered, () => cuts().length > 0);
  /**
   * The layout of the cut with the fewest crossings, then nearest `preferred`. Only the CUTS_TRIED cuts nearest it are
   * laid out (the pane does this on every frame of a drag), and the first with no crossing ends the search.
   */
  const best = () => {
    const near = cuts()
      .sort((a, b) => Math.abs(a - preferred) - Math.abs(b - preferred) || a - b)
      .slice(0, CUTS_TRIED);
    let chosen: { boxes: FlagBox[]; crossings: number } | undefined;
    for (const k of near) {
      const boxes = layOut(ordered.map(sizeOf), k, bands, area, across, frame);
      const crossings = boxes.reduce((n, f) => n + crossingsOf(f, boxes), 0);
      if (!chosen || crossings < chosen.crossings) chosen = { boxes, crossings };
      if (crossings === 0) break;
    }
    return chosen;
  };
  const first = best();
  if (!first || first.crossings === 0) return first?.boxes.sort((a, b) => a.id - b.id);
  return shrinkForClearLeaders(ordered, best)?.boxes.sort((a, b) => a.id - b.id);
}

/**
 * A crowded band has more rows, and leaders to its far rows cannot all pass between the boxes of its near rows. Fewer
 * boxes keep their text, then, highest ids first: a note shown as its `#id` (its text is a click, or the tool's
 * answer, away) is better than notes struck through by other flags' leaders. The fewest shrunk boxes that clear every
 * leader, found by bisection (more shrinking never makes the rows deeper); with none, the layout with the fewest
 * crossings of those tried.
 */
function shrinkForClearLeaders<T extends { crossings: number }>(
  ordered: Item[],
  best: () => T | undefined,
): T | undefined {
  const growing = ordered.filter((it) => !it.short).sort((a, b) => b.pin.id - a.pin.id);
  const tryShrinking = (n: number) => {
    growing.forEach((it, i) => {
      it.short = i < n;
    });
    return best();
  };
  let lo = 1;
  let hi = growing.length;
  let found = tryShrinking(hi);
  let fewest = found;
  while (lo < hi) {
    const mid = Math.floor((lo + hi) / 2);
    const at = tryShrinking(mid);
    if (at && (!fewest || at.crossings < fewest.crossings)) fewest = at;
    if (at && at.crossings === 0) {
      found = at;
      hi = mid;
    } else lo = mid + 1;
  }
  return found && found.crossings === 0 ? found : fewest;
}

/** The boxes with the first `cut` (in pin-height order) in the first band and the rest in the second. */
function layOut(sized: Sized[], cut: number, bands: Band[], area: Rect, across: Band, frame: Size): FlagBox[] {
  const groups = bands.length === 1 ? [sized] : [sized.slice(0, cut), sized.slice(cut)];
  const lines: Line[] = [];
  groups.forEach((group, i) => {
    const band = bands[i];
    // The band below the part fills downwards from it; a band above it, upwards.
    const downwards = band.top > area.y;
    let edge = downwards ? band.top : band.bottom;
    const bandLines = rowsOf(group, across).map((row): Line => {
      const height = Math.max(...row.map((b) => b.height));
      const at = edge;
      edge += downwards ? height + GAP : -(height + GAP);
      return {
        boxes: row,
        along: 'x',
        range: across,
        across: (b: Sized) => (downwards ? at : at - b.height),
        facing: downwards ? 'top' : 'bottom',
      };
    });
    // Outermost first, so the rows nearer the part are spread around the farther rows' leaders.
    lines.push(...bandLines.reverse());
  });
  return placeLines(lines, frame);
}

/** Boxes in rows across `across`, in their pins' x order, as many side by side in a row as fit. */
function rowsOf(boxes: readonly Sized[], across: Band): (Sized[] & { height: number })[] {
  const sorted = [...boxes].sort((a, b) => a.it.pin.x - b.it.pin.x || a.it.pin.id - b.it.pin.id);
  const rows: Sized[][] = [];
  let used = 0;
  for (const b of sorted) {
    const row = rows.at(-1);
    if (row && used + GAP + b.width <= across.bottom - across.top) {
      row.push(b);
      used += GAP + b.width;
    } else {
      rows.push([b]);
      used = b.width;
    }
  }
  return rows.map((row) => Object.assign(row, { height: Math.max(...row.map((b) => b.height)) }));
}
