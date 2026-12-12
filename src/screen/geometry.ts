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

/** How far (in points) an element's frame may drift and still count as the same element. Matches helper.swift. */
export const FRAME_TOLERANCE = 4;

/** What `tree` saved about an element: its role, texts and frame [x, y, w, h]. */
export interface SavedElement {
  role: string;
  texts: Record<string, string>;
  frame: number[];
}

/**
 * Whether an element found again by its path is still the one `tree` listed: same role, same texts, and a frame
 * within FRAME_TOLERANCE points on every edge. A mirror of `sameElement` in helper.swift, which decides for real;
 * test/screen.test.ts pins the cases.
 */
export function sameElement(
  saved: SavedElement,
  now: { role: string; texts: Record<string, string>; frame?: { x: number; y: number; w: number; h: number } },
): boolean {
  if (now.role !== saved.role || !now.frame || saved.frame.length !== 4) return false;
  const keys = (o: Record<string, string>) => Object.keys(o).sort();
  if (keys(now.texts).join('\n') !== keys(saved.texts).join('\n')) return false;
  if (Object.keys(saved.texts).some((k) => saved.texts[k] !== now.texts[k])) return false;
  const [x, y, w, h] = saved.frame;
  const moved = [now.frame.x - x, now.frame.y - y, now.frame.w - w, now.frame.h - h];
  return moved.every((d) => Math.abs(d) <= FRAME_TOLERANCE);
}
