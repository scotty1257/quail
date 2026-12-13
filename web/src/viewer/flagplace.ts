import type { FlagBox, FlagPin } from './flaglayout';
import { inflate, segmentHitsRect } from './geometry';

/**
 * What the two flag layouts (columns beside the part, flagcolumns.ts; rows above and below it, flagrows.ts) share:
 * sizes measured once, lines of boxes placed so that leaders already drawn pass between them, and the choice of where a
 * leader meets its box. Internal to flaglayout.ts, which is the one entry point.
 */

/** Space between two boxes. */
export const GAP = 4;
/** Space between the boxes and the part's outline, and between the boxes and the frame's edge. */
export const MARGIN = 8;
/**
 * How far a leader keeps from another flag's box: half a gap, as spanAlong pads a leader's passage. A leader running
 * a pixel under a box's edge reads as touching it, so it counts as crossing it.
 */
export const CLEARANCE = GAP / 2;

export type Rect = FlagBox['box'];
export type Size = { width: number; height: number };
export type Edge = 'top' | 'bottom' | 'left' | 'right';

/** A box's lines and size. */
export interface Measured {
  lines: string[];
  width: number;
  height: number;
}

/** One flag while it is being laid out, with both its sizes measured once (measuring text is the costly part). */
export interface Item {
  pin: FlagPin;
  full: Measured;
  idOnly: Measured;
  /** Shown as its id alone: there was no room for its text. */
  short: boolean;
  side: 'left' | 'right';
}

/** An item with the size it is shown at. */
export interface Sized extends Measured {
  it: Item;
}

/** A stretch of the frame, down or across, that boxes may be put in. */
export interface Band {
  top: number;
  bottom: number;
}

export function sizeOf(it: Item): Sized {
  return { it, ...(it.short ? it.idOnly : it.full) };
}

/** The height of boxes stacked with gaps between them; 0 for none. */
export function stackHeight(boxes: readonly { height: number }[]): number {
  return boxes.length === 0 ? 0 : boxes.reduce((sum, b) => sum + b.height + GAP, -GAP);
}

/** Shrinks items to their ids, highest id first, until `fits` says they fit or all are shrunk. */
export function shrinkUntil(items: readonly Item[], fits: () => boolean): void {
  for (const it of [...items].sort((a, b) => b.pin.id - a.pin.id)) {
    if (fits()) return;
    it.short = true;
  }
}

/** Items top to bottom by pin, ids breaking ties so the same input always lays out the same. */
export function byPinHeight(items: readonly Item[]): Item[] {
  return [...items].sort((a, b) => a.pin.y - b.pin.y || a.pin.id - b.pin.id);
}

/**
 * One line of boxes: a row (spread along x) or a column (spread along y). `across` gives a box's start across the line
 * (its y in a row, its x in a column); `facing` is the edge its leader would rather meet, the one towards the part.
 */
export interface Line {
  boxes: Sized[];
  along: 'x' | 'y';
  range: Band;
  across: (b: Sized) => number;
  facing: Edge;
}

/**
 * Places lines of boxes, outermost first. Each line's boxes are spread as near their pins as they can go while leaving
 * clear the places where the leaders of the lines already placed (all farther from the part) cross it; then each box's
 * leader end is chosen. A leader to a far box thus passes between nearer boxes instead of through them, whenever the
 * line has the room.
 */
export function placeLines(lines: readonly Line[], frame: Size): FlagBox[] {
  const done: FlagBox[] = [];
  for (const line of lines) {
    const x = line.along === 'x';
    const strip = {
      top: Math.min(...line.boxes.map((b) => line.across(b))),
      bottom: Math.max(...line.boxes.map((b) => line.across(b) + (x ? b.height : b.width))),
    };
    const blocked = done.flatMap((f) => {
      const span = spanAlong(f, line.along, strip);
      return span ? [span] : [];
    });
    const starts = spreadAround(
      line.boxes.map((b) => ({ at: x ? b.it.pin.x : b.it.pin.y, size: x ? b.width : b.height })),
      line.range,
      blocked,
    );
    const made = line.boxes.map((b, i) =>
      boxAt(b, x ? starts[i] : line.across(b), x ? line.across(b) : starts[i], frame),
    );
    for (const f of made) f.leader = bestLeader(f, line.facing, [...done, ...made]);
    done.push(...made);
  }
  return done;
}

/** A box at (x, y), moved inside the frame across, its leader for now straight to its nearest point. */
function boxAt(b: Sized, x: number, y: number, frame: Size): FlagBox {
  const box = { x: Math.max(0, Math.min(frame.width - b.width, x)), y, width: b.width, height: b.height };
  const pin = { x: b.it.pin.x, y: b.it.pin.y };
  return { id: b.it.pin.id, pin, box, hidden: b.it.pin.hidden, lines: b.lines, leader: pin };
}

/**
 * Where along a line (from `along`'s side) a placed flag's leader passes through the line's strip, padded by a gap so
 * boxes keep clear of it; undefined when it does not pass through.
 */
function spanAlong(f: FlagBox, along: 'x' | 'y', strip: Band): Band | undefined {
  const [a0, a1, c0, c1] =
    along === 'x' ? [f.pin.x, f.leader.x, f.pin.y, f.leader.y] : [f.pin.y, f.leader.y, f.pin.x, f.leader.x];
  const lo = Math.min(c0, c1);
  const hi = Math.max(c0, c1);
  if (hi <= strip.top || lo >= strip.bottom) return undefined;
  const at = (c: number) => (c1 === c0 ? a0 : a0 + ((a1 - a0) * (c - c0)) / (c1 - c0));
  const ends = c1 === c0 ? [a0, a1] : [at(Math.max(lo, strip.top)), at(Math.min(hi, strip.bottom))];
  return { top: Math.min(...ends) - GAP / 2, bottom: Math.max(...ends) + GAP / 2 };
}

/**
 * Where each of a line of boxes starts (given in order along the line, each with the point it would be centred on and
 * its size), each as near centred on its point as its neighbours allow, all within `range`.
 */
export function spread(boxes: readonly { at: number; size: number }[], range: Band): number[] {
  const starts = boxes.map((b) => b.at - b.size / 2);
  for (let i = 0; i < starts.length; i++)
    starts[i] = Math.max(starts[i], range.top, i > 0 ? starts[i - 1] + boxes[i - 1].size + GAP : range.top);
  for (let i = starts.length - 1; i >= 0; i--)
    starts[i] = Math.min(
      starts[i],
      range.bottom - boxes[i].size,
      i < starts.length - 1 ? starts[i + 1] - GAP - boxes[i].size : Number.POSITIVE_INFINITY,
    );
  return starts.map((v) => Math.max(0, v));
}

/**
 * spread, keeping clear of `blocked` (where farther leaders pass): each box in turn takes the free start nearest its
 * point after the box before it, or, when that leaves the later ones no room, the free start nearest the box before.
 * When the line cannot keep clear of them at all, the plain spread: a leader then crosses a box, drawn under it.
 */
function spreadAround(boxes: readonly { at: number; size: number }[], range: Band, blocked: readonly Band[]): number[] {
  if (blocked.length === 0) return spread(boxes, range);
  const forward = (wantsItsPoint: boolean): number[] | undefined => {
    const starts: number[] = [];
    let cursor = range.top;
    for (const { at, size } of boxes) {
      const free = (s: number) =>
        s >= cursor && s + size <= range.bottom && !blocked.some((o) => s < o.bottom && s + size > o.top);
      const want = wantsItsPoint ? Math.max(at - size / 2, cursor) : cursor;
      const start = [want, cursor, ...blocked.flatMap((o) => [o.bottom, o.top - size])]
        .filter(free)
        .sort((a, b) => Math.abs(a - want) - Math.abs(b - want) || a - b)[0];
      if (start === undefined) return undefined;
      starts.push(start);
      cursor = start + size + GAP;
    }
    return starts;
  };
  return forward(true) ?? forward(false) ?? spread(boxes, range);
}

/**
 * Where a flag's leader meets its box: a point on an edge that faces the pin, inset from the corners, the one that
 * crosses the fewest other boxes; then on `facing` (the edge towards the part), then the shortest.
 */
function bestLeader(f: FlagBox, facing: Edge, all: readonly FlagBox[]): { x: number; y: number } {
  const { x, y, width, height } = f.box;
  const inset = (lo: number, size: number, v: number) => {
    const pad = Math.min(4, size / 2);
    return Math.max(lo + pad, Math.min(lo + size - pad, v));
  };
  const edges: [Edge, boolean, () => { x: number; y: number }[]][] = [
    [
      'left',
      f.pin.x <= x,
      () => [
        { x, y: inset(y, height, f.pin.y) },
        { x, y: y + height / 2 },
      ],
    ],
    [
      'right',
      f.pin.x >= x + width,
      () => [
        { x: x + width, y: inset(y, height, f.pin.y) },
        { x: x + width, y: y + height / 2 },
      ],
    ],
    [
      'top',
      f.pin.y <= y,
      () => [
        { x: inset(x, width, f.pin.x), y },
        { x: x + width / 2, y },
      ],
    ],
    [
      'bottom',
      f.pin.y >= y + height,
      () => [
        { x: inset(x, width, f.pin.x), y: y + height },
        { x: x + width / 2, y: y + height },
      ],
    ],
  ];
  const towards = edges.filter(([, faces]) => faces);
  // A pin inside its own box (a box laid over the part) has no edge facing it: its leader is only a dot.
  if (towards.length === 0) return f.pin;
  const scored = towards.flatMap(([edge, , points]) =>
    points().map((p) => ({
      p,
      crossings: crossingsOf({ ...f, leader: p }, all),
      off: edge === facing ? 0 : 1,
      length: Math.hypot(p.x - f.pin.x, p.y - f.pin.y),
    })),
  );
  scored.sort((a, b) => a.crossings - b.crossings || a.off - b.off || a.length - b.length);
  return scored[0].p;
}

/**
 * Whether `f`'s leader runs through, or within CLEARANCE of, another flag `o`'s box: the one crossing test the layout
 * and leaderCrossings share.
 */
export function leaderHits(f: FlagBox, o: FlagBox, clearance = CLEARANCE): boolean {
  if (o.id === f.id) return false;
  const { x, y, width, height } = o.box;
  // Most boxes are nowhere near a leader: a bounding-box test turns them away before the clipping.
  if (Math.max(f.pin.x, f.leader.x) <= x - clearance || Math.min(f.pin.x, f.leader.x) >= x + width + clearance)
    return false;
  if (Math.max(f.pin.y, f.leader.y) <= y - clearance || Math.min(f.pin.y, f.leader.y) >= y + height + clearance)
    return false;
  return segmentHitsRect({ x1: f.pin.x, y1: f.pin.y, x2: f.leader.x, y2: f.leader.y }, inflate(o.box, clearance));
}

/** How many other flags' boxes `f`'s leader runs through or grazes. */
export function crossingsOf(f: FlagBox, all: readonly FlagBox[]): number {
  let n = 0;
  for (const o of all) if (leaderHits(f, o)) n++;
  return n;
}

/** How many (leader, other box) pairs cross in a layout. */
export function crossingCount(flags: readonly FlagBox[]): number {
  return flags.reduce((n, f) => n + crossingsOf(f, flags), 0);
}
