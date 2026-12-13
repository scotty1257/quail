import type { FlagBox } from './flaglayout';
import {
  type Band,
  byPinHeight,
  crossingCount,
  GAP,
  type Item,
  type Line,
  leaderHits,
  MARGIN,
  placeLines,
  type Rect,
  type Size,
  type Sized,
  sizeOf,
  stackHeight,
} from './flagplace';

/**
 * The flags with the lowest ids, this many of them, never give up their text to clear a leader (only to fit): leaders
 * are drawn under boxes, so a crossing only hides a stretch of line, and a note read whole is worth more than a
 * perfectly clear leader. With this many flags or fewer, every flag keeps its text whenever it fits.
 */
export const KEEP_TEXT_UP_TO = 8;

/**
 * Laying out a cut costs about n² leader tests, and the pane lays flags out on every frame of a drag. One call spends
 * at most this many (box, box) pairs on layouts, about 10 ms on the development Mac: every cut and one shrink at a
 * time for a few dozen flags; past that, fewer cuts, and the crossed boxes shrink all at once. At least one cut is
 * always laid out.
 */
const WORK = 100_000;

/** Rows of boxes, each with its height. */
type Rows = (Sized[] & { height: number })[];

/**
 * Boxes in the bands above and below the outline, for a frame with no room beside the part (the pane is often taller
 * than 4:3, and the part fills its width). In a band, boxes sit in rows ordered by their pins' x, the first row
 * nearest the part, each box as near over its pin as the leaders to the rows beyond it allow. Which pins go above and
 * which below is the cut, in pin-height order, whose leaders run through the fewest boxes, then the one nearest an
 * even split by the outline's middle. Undefined when even boxes shrunk to their ids do not fit.
 *
 * Text is given up in this order, cheapest first. Boxes that do not fit shrink to their `#id`, highest ids first.
 * Then, if no cut and no spreading clears every leader, a box a leader still runs through (not one it only grazes)
 * shrinks, one at a time, the one most leaders cross first: a narrower box leaves the leader room to pass. The layout
 * is tried again until it is clear or every crossed box is short or among the KEEP_TEXT_UP_TO lowest ids; a crossing
 * left then stays, drawn under the box.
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
  const fitting = () => cutsThatFit(ordered, bands, across);
  shrinkToFit(ordered, () => fitting().size > 0);
  const cost = Math.max(1, ordered.length) ** 2;
  let budget = WORK;
  /** The layout of the cut with the fewest crossings, nearest `preferred` first; the first clear one ends it. */
  const best = () => {
    const cuts = fitting();
    const near = [...cuts.keys()].sort((a, b) => Math.abs(a - preferred) - Math.abs(b - preferred) || a - b);
    let chosen: { boxes: FlagBox[]; crossings: number } | undefined;
    for (const k of near) {
      if (chosen && budget < cost) break;
      budget -= cost;
      const boxes = layOut(cuts.get(k) ?? [], bands, area, across, frame);
      const crossings = crossingCount(boxes);
      if (!chosen || crossings < chosen.crossings) chosen = { boxes, crossings };
      if (crossings === 0) break;
    }
    return chosen;
  };
  let chosen = best();
  const keeps = new Set(
    [...ordered]
      .sort((a, b) => a.pin.id - b.pin.id)
      .slice(0, KEEP_TEXT_UP_TO)
      .map((it) => it.pin.id),
  );
  while (chosen && chosen.crossings > 0) {
    const laid = chosen.boxes;
    const hits = new Map<number, number>();
    for (const f of laid) for (const o of laid) if (leaderHits(f, o, 0)) hits.set(o.id, (hits.get(o.id) ?? 0) + 1);
    // The box most leaders run through first, the highest id breaking ties; all of them once the budget is spent.
    const shrink = ordered
      .filter((it) => !it.short && hits.has(it.pin.id) && !keeps.has(it.pin.id))
      .sort((a, b) => (hits.get(b.pin.id) ?? 0) - (hits.get(a.pin.id) ?? 0) || b.pin.id - a.pin.id);
    if (shrink.length === 0) break;
    for (const it of budget >= cost ? shrink.slice(0, 1) : shrink) it.short = true;
    chosen = best();
  }
  return chosen?.boxes.sort((a, b) => a.id - b.id);
}

/**
 * Shrinks the fewest items, highest ids first, for `fits` to hold, by bisection (a shorter box never makes rows
 * deeper). Leaves all shrunk when even that does not fit.
 */
function shrinkToFit(ordered: readonly Item[], fits: () => boolean): void {
  const byId = [...ordered].sort((a, b) => b.pin.id - a.pin.id);
  const shrinkFirst = (n: number) =>
    byId.forEach((it, i) => {
      it.short = i < n;
    });
  shrinkFirst(0);
  if (fits()) return;
  let lo = 1;
  let hi = byId.length;
  while (lo < hi) {
    const mid = Math.floor((lo + hi) / 2);
    shrinkFirst(mid);
    if (fits()) hi = mid;
    else lo = mid + 1;
  }
  shrinkFirst(hi);
}

/**
 * Every cut (how many boxes, in pin-height order, go in the first band) whose rows fit both bands, with those rows:
 * worked out once per set of sizes and shared by every cut tried. Rows are filled from one sort by pin x, so each
 * cut costs a pass over the boxes rather than a sort.
 */
function cutsThatFit(ordered: readonly Item[], bands: readonly Band[], across: Band): Map<number, Rows[]> {
  const sized = ordered.map(sizeOf);
  const rank = new Map(sized.map((b, i) => [b, i]));
  const byX = [...sized].sort((a, b) => a.it.pin.x - b.it.pin.x || a.it.pin.id - b.it.pin.id);
  const rowsWhere = (keep: (i: number) => boolean) => rowsOf(byX, across, (b) => keep(rank.get(b) ?? 0));
  const fits = (rows: Rows, band: Band) => stackHeight(rows) <= band.bottom - band.top;
  const cuts = new Map<number, Rows[]>();
  if (bands.length === 1) {
    const rows = rowsWhere(() => true);
    if (fits(rows, bands[0])) cuts.set(sized.length, [rows]);
    return cuts;
  }
  for (let k = 0; k <= sized.length; k++) {
    const above = rowsWhere((i) => i < k);
    if (!fits(above, bands[0])) continue;
    const below = rowsWhere((i) => i >= k);
    if (fits(below, bands[1])) cuts.set(k, [above, below]);
  }
  return cuts;
}

/** The boxes of one cut, given as each band's rows, nearest the part first. */
function layOut(groups: readonly Rows[], bands: readonly Band[], area: Rect, across: Band, frame: Size): FlagBox[] {
  const lines: Line[] = [];
  groups.forEach((rows, i) => {
    const band = bands[i];
    // The band below the part fills downwards from it; a band above it, upwards.
    const downwards = band.top > area.y;
    let edge = downwards ? band.top : band.bottom;
    const bandLines = rows.map((row): Line => {
      const at = edge;
      edge += downwards ? row.height + GAP : -(row.height + GAP);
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

/** Boxes (those `keep` takes, given in pins' x order) in rows across `across`, as many side by side as fit. */
function rowsOf(byX: readonly Sized[], across: Band, keep: (b: Sized) => boolean): Rows {
  const rows: Sized[][] = [];
  let used = 0;
  for (const b of byX) {
    if (!keep(b)) continue;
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
