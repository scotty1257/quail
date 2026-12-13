import type { FlagBox } from './flaglayout';
import {
  byPinHeight,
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

/**
 * Boxes in columns beside the outline, on the sides in `roomy` (both, when neither has room and nothing else did).
 * Each side's column keeps its pins' top-to-bottom order, and every box in it ends at the same inner edge, where the
 * leaders meet them: a leader then never runs through another box of its column. When a side's column is taller than
 * the frame, flags move to the other side (pins nearest it first); when both are full, boxes shrink to their `#id`
 * alone, highest ids first on each side; when even that does not fit, a side takes more columns, outwards, and the
 * inner columns leave room for the outer columns' leaders to pass.
 */
export function inColumns(items: Item[], roomy: readonly ('left' | 'right')[], area: Rect, frame: Size): FlagBox[] {
  const room = frame.height - 2 * MARGIN;
  const on = (side: Item['side']) => items.filter((it) => it.side === side);
  const stack = (side: Item['side']) => stackHeight(on(side).map(sizeOf));
  if (roomy.length === 1) for (const it of items) it.side = roomy[0];
  else balanceSides(items, room, stack);
  for (const side of ['left', 'right'] as const) shrinkUntil(on(side), () => stack(side) <= room);

  const lines: Line[] = [];
  for (const side of ['left', 'right'] as const) {
    const boxes = byPinHeight(on(side)).map(sizeOf);
    if (boxes.length === 0) continue;
    // All are short when a side still overflows: one row height, as many rows as the frame holds per column.
    const rows = stack(side) <= room ? boxes.length : Math.max(1, Math.floor((room + GAP) / (boxes[0].height + GAP)));
    const columns = chunks(boxes, rows);
    const edges = columnEdges(
      columns.map((c) => Math.max(...c.map((b) => b.width))),
      side,
      area,
      frame,
    );
    const sideLines = columns.map(
      (c, i): Line => ({
        boxes: c,
        along: 'y',
        range: { top: MARGIN, bottom: frame.height - MARGIN },
        across: (b: Sized) => (side === 'left' ? edges[i] - b.width : edges[i]),
        facing: side === 'left' ? 'right' : 'left',
      }),
    );
    // Outermost first, so the inner columns are spread around the outer columns' leaders.
    lines.push(...sideLines.reverse());
  }
  return placeLines(lines, frame).sort((a, b) => a.id - b.id);
}

/**
 * Moves flags off a side whose column is taller than `room` to the other side, pins nearest that side first, while
 * that leaves the two sides no more uneven than before.
 */
function balanceSides(items: Item[], room: number, stack: (side: Item['side']) => number): void {
  for (const [from, to] of [
    ['left', 'right'],
    ['right', 'left'],
  ] as const) {
    const nearest = items
      .filter((it) => it.side === from)
      .sort((a, b) => (to === 'right' ? b.pin.x - a.pin.x : a.pin.x - b.pin.x) || b.pin.id - a.pin.id);
    for (const it of nearest) {
      if (stack(from) <= room) break;
      const h = sizeOf(it).height + GAP;
      if (stack(to) + h > stack(from) - h) break;
      it.side = to;
    }
  }
}

/**
 * The x each column's boxes align to: the right edge of a left column, the left edge of a right one, innermost
 * first.
 */
function columnEdges(widths: number[], side: 'left' | 'right', area: Rect, frame: Size): number[] {
  const total = widths.reduce((sum, w) => sum + w + GAP, -GAP);
  if (side === 'left') {
    // The block of columns ends at the outline, or starts at the frame's margin when there is no room before it.
    let edge = Math.max(area.x - MARGIN, MARGIN + total);
    return widths.map((w) => {
      const at = edge;
      edge -= w + GAP;
      return at;
    });
  }
  let edge = Math.min(area.x + area.width + MARGIN, frame.width - MARGIN - total);
  return widths.map((w) => {
    const at = edge;
    edge += w + GAP;
    return at;
  });
}

function chunks<T>(list: T[], size: number): T[][] {
  return Array.from({ length: Math.ceil(list.length / size) }, (_, i) => list.slice(i * size, (i + 1) * size));
}
