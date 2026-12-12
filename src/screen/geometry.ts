/**
 * Screenshot scale maths. The helper (helper.swift, `pixelsPerPoint`) sizes captures the same way; these copies let
 * quail check what it got back and map a point the model picks in an image back to the screen.
 */

/**
 * Image pixels per screen point for a capture of `width` x `height` points: the display's own density (`backing`,
 * 2 on Retina), lowered so the long edge is at most `maxPixels`.
 */
export function pixelsPerPoint(width: number, height: number, backing: number, maxPixels: number): number {
  const longEdge = Math.max(width, height);
  if (longEdge <= 0) return 1;
  return Math.min(backing, maxPixels / longEdge);
}

/** The screen point under pixel (px, py) of a screenshot, given its origin and scale (points per pixel). */
export function toScreenPoint(
  shot: { origin: { x: number; y: number }; scale: number },
  px: number,
  py: number,
): { x: number; y: number } {
  return { x: shot.origin.x + px * shot.scale, y: shot.origin.y + py * shot.scale };
}
