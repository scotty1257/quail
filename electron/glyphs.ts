/**
 * The menu-bar icon's glyphs, drawn in code rather than shipped as files: a ring, empty when idle, filled below the
 * middle while a turn runs, filled when something needs you, and with a dot in the middle when a reply is ready. While
 * something records it is a dot alone, with no ring, so it is like none of the others.
 * Black on clear, so the main process can make a template image of them and macOS tints them for the menu bar.
 */

/** Which glyph the menu-bar icon shows (trayState in electron/presence.ts chooses). */
export type TrayGlyph = 'idle' | 'busy' | 'needs' | 'done' | 'recording';

/** A menu-bar icon is 16 points square; the @2x image is 32 pixels. */
export const GLYPH_POINTS = 16;

/** The shape in points from the middle: the ring runs from INNER to OUTER, the done dot out to DOT. */
const CENTRE = GLYPH_POINTS / 2;
const OUTER = 6.5;
const INNER = 5;
const DOT = 2.5;
/** The dot that is all of the glyph while something records. */
const RECORDING_DOT = 4.5;

/** Samples per pixel along each side: 4 × 4 gives 17 levels of coverage, enough for a smooth 1x edge. */
const SAMPLES = 4;

/** Whether a point (in points, from the top left) is inside the glyph. */
function inside(glyph: TrayGlyph, x: number, y: number): boolean {
  const d = Math.hypot(x - CENTRE, y - CENTRE);
  if (glyph === 'recording') return d <= RECORDING_DOT;
  if (d > OUTER) return false;
  if (d >= INNER) return true;
  switch (glyph) {
    case 'idle':
      return false;
    case 'needs':
      return true;
    case 'busy':
      return y >= CENTRE;
    case 'done':
      return d <= DOT;
  }
}

/**
 * The glyph as `size` × `size` BGRA pixels (16 for 1x, 32 for 2x), ready for nativeImage.createFromBitmap. Each
 * pixel's alpha is the share of its samples inside the shape, so edges are anti-aliased; its colour is black, which
 * is also correct premultiplied.
 */
export function glyphPixels(glyph: TrayGlyph, size: number): Buffer {
  const pixels = Buffer.alloc(size * size * 4);
  const scale = GLYPH_POINTS / size;
  for (let py = 0; py < size; py++) {
    for (let px = 0; px < size; px++) {
      let hits = 0;
      for (let sy = 0; sy < SAMPLES; sy++)
        for (let sx = 0; sx < SAMPLES; sx++)
          if (inside(glyph, (px + (sx + 0.5) / SAMPLES) * scale, (py + (sy + 0.5) / SAMPLES) * scale)) hits++;
      pixels[(py * size + px) * 4 + 3] = Math.round((hits / (SAMPLES * SAMPLES)) * 255);
    }
  }
  return pixels;
}
