import { cellColour, litCells } from './pixel/meter';
import type { Theme } from './theme';

/**
 * The context ring's drawing, in its own units: a box RING_BOX square, the ring's centre line RING_RADIUS from the
 * middle and its fill RING_WIDTH wide, so the ring fills the box less a unit at each side for the tick to reach past
 * it. The track under the fill is a third as wide (RING_TRACK_WIDTH): the steps and the grey track can be as light as
 * each other, so the filled share is told by where the line thickens, not by its colour alone.
 */
export const RING_BOX = 20;
export const RING_RADIUS = 7;
export const RING_WIDTH = 3;
export const RING_TRACK_WIDTH = 1;

/**
 * The least share of the ring drawn once anything is used: a short conversation's share of a large window (a few
 * hundred tokens of 131,072) would be a hairline no one sees, and an empty-looking ring reads as no count at all.
 */
export const RING_LEAST = 0.04;

/** Whether `n` is a count the ring can draw: a finite number above zero. */
const counts = (n: number | undefined): n is number => n !== undefined && Number.isFinite(n) && n > 0;

/**
 * How much of the ring to fill for `used` tokens of a `limit`, from 0 to 1: their share, at least RING_LEAST once
 * anything is used, and all of it only at the limit or past it, so a full ring means a full window. A count or a
 * limit that is not a number above zero fills nothing.
 */
export function ringFill(used: number, limit: number): number {
  if (!counts(used) || !counts(limit)) return 0;
  if (used >= limit) return 1;
  return Math.max(RING_LEAST, used / limit);
}

/**
 * Where the compaction point stands on the ring, as a share of the way round: the count at which the engine
 * summarises the conversation, out of the window. Undefined when there is no such point inside the window, and then
 * the ring has no tick.
 */
export function ringTick(compactAt: number | undefined, limit: number): number | undefined {
  if (!counts(compactAt) || !counts(limit) || compactAt >= limit) return undefined;
  return compactAt / limit;
}

/** A line in the ring's units. */
export interface RingLine {
  x1: number;
  y1: number;
  x2: number;
  y2: number;
}

/**
 * The tick across the ring `share` of the way round, clockwise from twelve as the fill runs: a short line from inside
 * the ring to just inside the box's edge, so it shows past the ring on both sides whatever colour the fill under it
 * is. Rounded to hundredths, as an SVG attribute needs no more.
 */
export function tickLine(share: number): RingLine {
  const angle = share * 2 * Math.PI;
  const at = (r: number) => ({
    x: round(RING_BOX / 2 + r * Math.sin(angle)),
    y: round(RING_BOX / 2 - r * Math.cos(angle)),
  });
  const inner = at(RING_RADIUS - RING_WIDTH / 2 - 1);
  const outer = at(RING_BOX / 2 - 0.25);
  return { x1: inner.x, y1: inner.y, x2: outer.x, y2: outer.y };
}

/** Hundredths, with no "-0" for a point on an axis. */
const round = (n: number): number => Math.round(n * 100) / 100 + 0;

/**
 * The fill's colour, in steps from green through amber to red: the colour of the cell of a ten-cell bar the fill
 * reaches (cellColour), so the colour, as well as the length, says how near the limit the count is.
 */
export function ringColour(used: number, limit: number, theme: Theme): string {
  return cellColour(Math.max(0, litCells(used, limit) - 1), theme);
}
