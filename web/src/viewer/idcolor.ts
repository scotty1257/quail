import type { PieceKind } from '../../../src/model3d/part';

/**
 * The colour-id pass: every piece is drawn in a flat colour of its own, and reading the pixels back says which piece
 * covers each one. That is how the viewer finds the piece under a click and what a snapshot shows.
 *
 * A colour is 24 bits: the kind in the top two (face 1, edge 2, vertex 3) and the piece's index below them, so
 * (0,0,0), the background, is never a piece, and four million pieces of each kind fit.
 */
const INDEX_BITS = 22;
const MAX_INDEX = (1 << INDEX_BITS) - 1;
const CODE: Record<PieceKind, number> = { face: 1, edge: 2, vertex: 3 };
const LETTER = ['', 'f', 'e', 'v'];

/** The id colour (0–255 each, never black) of the piece of `kind` at `index` (f1 is 0). */
export function idColor(kind: PieceKind, index: number): [number, number, number] {
  if (!Number.isInteger(index) || index < 0 || index > MAX_INDEX) throw new Error(`No id colour for index ${index}.`);
  const value = CODE[kind] * 2 ** INDEX_BITS + index;
  return [(value >> 16) & 0xff, (value >> 8) & 0xff, value & 0xff];
}

/** The piece name an id colour stands for (`f3`), or undefined for the background. */
export function pieceOfColor(r: number, g: number, b: number): string | undefined {
  const value = (r << 16) | (g << 8) | b;
  const code = value >>> INDEX_BITS;
  if (code === 0) return undefined;
  return `${LETTER[code]}${(value & MAX_INDEX) + 1}`;
}

/**
 * Which pieces an RGBA id picture shows and the share of its pixels each covers, largest first. Background pixels
 * count towards the whole but belong to no piece.
 */
export function visibleFrom(pixels: Uint8Array, width: number, height: number): { name: string; share: number }[] {
  const counts = new Map<number, number>();
  const total = width * height;
  for (let i = 0; i < total; i++) {
    const value = (pixels[4 * i] << 16) | (pixels[4 * i + 1] << 8) | pixels[4 * i + 2];
    if (value !== 0) counts.set(value, (counts.get(value) ?? 0) + 1);
  }
  return [...counts]
    .map(([value, count]) => ({
      name: pieceOfColor(value >> 16, (value >> 8) & 0xff, value & 0xff)!,
      share: count / total,
    }))
    .sort((a, b) => b.share - a.share || a.name.localeCompare(b.name));
}

/**
 * The piece of `kind` nearest to pixel (x, y) of an RGBA id picture, within `radius` pixels; x and y count the
 * buffer's own columns and rows. A face is taken only under the point itself; an edge or a vertex is a line or dot a
 * few pixels wide, so it is looked for around it, as a fingertip would.
 */
export function nearestOfKind(
  pixels: Uint8Array,
  width: number,
  height: number,
  x: number,
  y: number,
  kind: PieceKind,
  radius: number,
): string | undefined {
  const letter = LETTER[CODE[kind]];
  const at = (px: number, py: number) => {
    const i = 4 * (py * width + px);
    const name = pieceOfColor(pixels[i], pixels[i + 1], pixels[i + 2]);
    return name?.startsWith(letter) ? name : undefined;
  };
  const cx = Math.round(x);
  const cy = Math.round(y);
  if (kind === 'face') return cx >= 0 && cy >= 0 && cx < width && cy < height ? at(cx, cy) : undefined;
  let best: { name: string; d: number } | undefined;
  for (let py = Math.max(0, cy - radius); py <= Math.min(height - 1, cy + radius); py++)
    for (let px = Math.max(0, cx - radius); px <= Math.min(width - 1, cx + radius); px++) {
      const d = Math.hypot(px - cx, py - cy);
      if (d > radius || (best && d >= best.d)) continue;
      const name = at(px, py);
      if (name) best = { name, d };
    }
  return best?.name;
}
