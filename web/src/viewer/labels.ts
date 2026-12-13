import type { PieceKind } from '../../../src/model3d/part';
import { pieceOfColor } from './idcolor';

/**
 * Where piece numbers (and, next, flags' pins) go in a picture, worked out from the colour-id picture rather than from
 * the part's geometry: a face's area-weighted centre need not lie on the face (a plate's top face has its centre in
 * the hole), and a piece seen through a one-pixel depth tie is no piece the owner or the model can see. Every function
 * takes an RGBA id picture with its top row first and answers in its pixels.
 */

/**
 * The fewest pixels a piece of each kind must cover to count as seen. At 1024×768 a number's tag is about 24×18
 * pixels: a face under 64 pixels (8×8) is smaller than the tag that would name it, so neither the model nor the owner
 * could pick it out. Vertices are drawn as 7-pixel squares, so 9 pixels is a vertex at least partly in view. Edges are
 * one-pixel lines, so they are measured by length: 12 pixels is a stretch the eye can follow.
 */
const MIN_PIXELS: Record<PieceKind, number> = { face: 64, vertex: 9, edge: 12 };

const KIND_OF_LETTER: Record<string, PieceKind> = { f: 'face', e: 'edge', v: 'vertex' };

/** A seen piece: its share of the picture and the pixel its number is pinned to. */
export interface Anchor {
  name: string;
  share: number;
  x: number;
  y: number;
}

/**
 * The pieces an id picture shows, largest share first, each with an anchor pixel that belongs to it. A face's or a
 * vertex's anchor is its pixel farthest from the edge of its region (ties go to the one nearest `hints`' point for
 * it, else nearest the middle of the tied pixels), so a ring's number sits on the ring and not in its hole. A piece
 * that is gone after a one-pixel erosion, a sliver, is left out, and so is one under MIN_PIXELS. An edge is a line, so
 * it only needs MIN_PIXELS, and its anchor is its pixel nearest its hint (its middle, projected), else nearest the mean
 * of its pixels. The pins of flags use the same anchors.
 */
export function pieceAnchors(
  pixels: Uint8Array,
  width: number,
  height: number,
  hints?: ReadonlyMap<string, { x: number; y: number }>,
): Anchor[] {
  const total = width * height;
  const ids = new Int32Array(total);
  for (let i = 0; i < total; i++) ids[i] = (pixels[4 * i] << 16) | (pixels[4 * i + 1] << 8) | pixels[4 * i + 2];
  const depth = chessboardDepth(ids, width, height);

  // Each pixel's region as a small index, so the passes below work on typed arrays and not on maps: the pane runs
  // this on every frame while numbers are shown.
  const regionOf = new Int32Array(total).fill(-1);
  const index = new Map<number, number>();
  const idOf: number[] = [];
  for (let i = 0; i < total; i++) {
    if (ids[i] === 0) continue;
    let r = index.get(ids[i]);
    if (r === undefined) {
      r = idOf.length;
      index.set(ids[i], r);
      idOf.push(ids[i]);
    }
    regionOf[i] = r;
  }
  const n = idOf.length;
  const count = new Float64Array(n);
  const deepest = new Int32Array(n);
  for (let i = 0; i < total; i++) {
    const r = regionOf[i];
    if (r < 0) continue;
    count[r] += 1;
    if (depth[i] > deepest[r]) deepest[r] = depth[i];
  }

  const kinds = idOf.map((id) => {
    const name = pieceOfColor(id >> 16, (id >> 8) & 0xff, id & 0xff);
    const kind = name ? KIND_OF_LETTER[name[0]] : undefined;
    return name && kind ? { name, kind } : undefined;
  });
  // The pixels an anchor is chosen from: for an edge all of them, for a face or vertex those deepest inside it.
  const isCandidate = (i: number, r: number) => kinds[r]?.kind === 'edge' || depth[i] === deepest[r];

  // Where to aim within the candidates: the hint, or else their mean.
  const sumX = new Float64Array(n);
  const sumY = new Float64Array(n);
  const candidates = new Float64Array(n);
  for (let i = 0; i < total; i++) {
    const r = regionOf[i];
    if (r < 0 || !isCandidate(i, r)) continue;
    sumX[r] += i % width;
    sumY[r] += Math.floor(i / width);
    candidates[r] += 1;
  }
  const aim = kinds.map(
    (k, r) => hints?.get(k?.name ?? '') ?? { x: sumX[r] / candidates[r], y: sumY[r] / candidates[r] },
  );

  const best = new Int32Array(n).fill(-1);
  const bestD = new Float64Array(n).fill(Number.POSITIVE_INFINITY);
  for (let i = 0; i < total; i++) {
    const r = regionOf[i];
    if (r < 0 || !isCandidate(i, r)) continue;
    const d = ((i % width) - aim[r].x) ** 2 + (Math.floor(i / width) - aim[r].y) ** 2;
    if (d < bestD[r]) {
      bestD[r] = d;
      best[r] = i;
    }
  }

  const out: Anchor[] = [];
  for (let r = 0; r < n; r++) {
    const k = kinds[r];
    if (!k || count[r] < MIN_PIXELS[k.kind]) continue;
    // A one-pixel erosion keeps only pixels of depth 2 or more: a face or vertex without one is a sliver.
    if (k.kind !== 'edge' && deepest[r] < 2) continue;
    out.push({ name: k.name, share: count[r] / total, x: best[r] % width, y: Math.floor(best[r] / width) });
  }
  return out.sort((a, b) => b.share - a.share || a.name.localeCompare(b.name));
}

/**
 * Each pixel's chessboard distance to the edge of its region: 1 for a pixel touching another region, the background
 * or the picture's border, one more for each step inwards. Two passes of the classic distance transform, each pixel
 * taking only from neighbours of its own region.
 */
function chessboardDepth(ids: Int32Array, width: number, height: number): Int32Array {
  const depth = new Int32Array(ids.length);
  const far = width + height;
  for (let y = 0; y < height; y++)
    for (let x = 0; x < width; x++) {
      const i = y * width + x;
      if (ids[i] === 0) continue;
      depth[i] = onBoundary(ids, width, height, x, y) ? 1 : far;
    }
  const relax = (i: number, j: number) => {
    if (ids[j] === ids[i] && depth[j] + 1 < depth[i]) depth[i] = depth[j] + 1;
  };
  for (let y = 0; y < height; y++)
    for (let x = 0; x < width; x++) {
      const i = y * width + x;
      if (depth[i] <= 1) continue;
      relax(i, i - 1);
      relax(i, i - width - 1);
      relax(i, i - width);
      relax(i, i - width + 1);
    }
  for (let y = height - 1; y >= 0; y--)
    for (let x = width - 1; x >= 0; x--) {
      const i = y * width + x;
      if (depth[i] <= 1) continue;
      relax(i, i + 1);
      relax(i, i + width + 1);
      relax(i, i + width);
      relax(i, i + width - 1);
    }
  return depth;
}

function onBoundary(ids: Int32Array, width: number, height: number, x: number, y: number): boolean {
  if (x === 0 || y === 0 || x === width - 1 || y === height - 1) return true;
  const id = ids[y * width + x];
  for (let dy = -1; dy <= 1; dy++)
    for (let dx = -1; dx <= 1; dx++) if (ids[(y + dy) * width + x + dx] !== id) return true;
  return false;
}

/** A number's tag: its box around its centre (x, y), in picture pixels. */
export interface TagBox {
  name: string;
  x: number;
  y: number;
  w: number;
  h: number;
}

/** The font size of a tag's text at scale 1, in pixels. */
export const TAG_FONT = 12;

/** The size of a piece number's tag at `scale` (the display's pixel ratio; 1 in a snapshot): monospace text, padded. */
export function tagSize(name: string, scale: number): { w: number; h: number } {
  return { w: (name.length * 0.62 * TAG_FONT + 8) * scale, h: (TAG_FONT + 6) * scale };
}

/** Tags may not come closer than this, in pixels at scale 1, so each stays readable on its own. */
const TAG_GAP = 2;

/**
 * Places number tags so none overlaps another. Anchors come largest piece first, and that order is the priority: each
 * tag goes centred on its anchor if it fits there, else at the nearest of a few nudged spots, kept inside the picture,
 * whose centre pixel still belongs to its piece (`owns`), so a tag never names a piece it isn't on. A tag with no such
 * spot is dropped: a missing number is better than one that reads as another piece's. Tags also keep clear of
 * `avoid` (flags' boxes and pins, given as centred boxes like tags) and of `lines` (flags' leaders), which are placed
 * first: a flag is a note someone wrote and must stay readable, and a leader struck through a number hides it.
 */
export function placeTags(
  anchors: readonly Anchor[],
  owns: (name: string, x: number, y: number) => boolean,
  width: number,
  height: number,
  scale: number,
  avoid: readonly TagBox[] = [],
  lines: readonly Segment[] = [],
): TagBox[] {
  const placed: TagBox[] = [];
  const gap = TAG_GAP * scale;
  const apart = (p: TagBox, b: TagBox) =>
    Math.abs(p.x - b.x) * 2 >= p.w + b.w + 2 * gap || Math.abs(p.y - b.y) * 2 >= p.h + b.h + 2 * gap;
  const crossed = (b: TagBox) =>
    lines.some((l) => segmentHitsRect(l, { x: b.x - b.w / 2, y: b.y - b.h / 2, width: b.w, height: b.h }));
  const clear = (b: TagBox) => placed.every((p) => apart(p, b)) && avoid.every((p) => apart(p, b)) && !crossed(b);
  for (const a of anchors) {
    const { w, h } = tagSize(a.name, scale);
    if (w > width || h > height) continue;
    const spot = candidates(a.x, a.y, w, h)
      .map(([x, y]) => ({ name: a.name, w, h, x: clamp(x, w / 2, width - w / 2), y: clamp(y, h / 2, height - h / 2) }))
      .find((b) => owns(a.name, Math.round(b.x), Math.round(b.y)) && clear(b));
    if (spot) placed.push(spot);
  }
  return placed;
}

const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));

/** The anchor, then spots a tag's height or width away in each direction, then twice as far. */
function candidates(x: number, y: number, w: number, h: number): [number, number][] {
  const out: [number, number][] = [[x, y]];
  for (const k of [1, 2])
    for (const [dx, dy] of [
      [0, -1],
      [0, 1],
      [-1, 0],
      [1, 0],
      [-1, -1],
      [1, -1],
      [-1, 1],
      [1, 1],
    ])
      out.push([x + dx * k * (w + TAG_GAP), y + dy * k * (h + TAG_GAP)]);
  return out;
}

/** A straight line from (x1, y1) to (x2, y2): a flag's leader. */
export interface Segment {
  x1: number;
  y1: number;
  x2: number;
  y2: number;
}

/**
 * Whether a segment runs through a rectangle's inside for more than half a unit (Liang–Barsky clipping). A segment
 * that only touches an edge, as a leader touches its own box, does not count.
 */
export function segmentHitsRect(s: Segment, r: { x: number; y: number; width: number; height: number }): boolean {
  const dx = s.x2 - s.x1;
  const dy = s.y2 - s.y1;
  let t0 = 0;
  let t1 = 1;
  for (const [p, q] of [
    [-dx, s.x1 - r.x],
    [dx, r.x + r.width - s.x1],
    [-dy, s.y1 - r.y],
    [dy, r.y + r.height - s.y1],
  ]) {
    if (p === 0) {
      if (q <= 0) return false;
    } else {
      const t = q / p;
      if (p < 0) t0 = Math.max(t0, t);
      else t1 = Math.min(t1, t);
    }
  }
  return (t1 - t0) * Math.hypot(dx, dy) > 0.5;
}
