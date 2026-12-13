import type { Camera } from '../../../src/model3d/camera';
import type { PieceKind } from '../../../src/model3d/part';
import type { Scene } from '../../../src/model3d/scene';
import { add, cross, normalize, sub, type Vec3 } from '../../../src/model3d/vec';
import type { WirePart } from '../../../src/model3d/wire';
import { projectInPane } from './orbit';

/**
 * What the renderer draws for a scene, worked out without WebGL so a test can check it: each face's colour, the pieces
 * to highlight, the cutting plane, and where piece numbers go.
 */
export interface DrawList {
  /** rgb (0–1) per face, f1 first: the face's own colour, or the part colour. */
  faceColors: Float32Array;
  /** The selection, as piece names, outlined in the accent colour. */
  highlighted: string[];
  /** The cutting plane as three takes it: a point p is kept where normal·p + constant ≥ 0. */
  clip?: { normal: Vec3; constant: number };
  /** Where each number of the kind `scene.numbers` names sits: a face's centre, an edge's middle, a vertex. */
  labels: { name: string; at: Vec3 }[];
  /** The scene's flags on pieces the part has, each with its piece's own point (as `labels` places a number). */
  flags: { id: number; target: string; text: string; at: Vec3 }[];
}

/** '#rrggbb' as rgb 0–1. The scene's schema holds every colour to that form. */
export function rgbOf(hex: string): [number, number, number] {
  const n = Number.parseInt(hex.slice(1), 16);
  return [((n >> 16) & 0xff) / 255, ((n >> 8) & 0xff) / 255, (n & 0xff) / 255];
}

const AXIS = { x: 0, y: 1, z: 2 } as const;

/** The draw list for a scene over its part. A colour on a piece the part lacks is ignored. */
export function drawList(scene: Scene, part: WirePart): DrawList {
  const faceColors = new Float32Array(3 * part.faces.length);
  const base = rgbOf(scene.partColor);
  for (let i = 0; i < part.faces.length; i++) faceColors.set(base, 3 * i);
  for (const [name, hex] of Object.entries(scene.colors)) {
    const index = faceIndex(name, part);
    if (index !== undefined) faceColors.set(rgbOf(hex), 3 * index);
  }
  return {
    faceColors,
    highlighted: [...scene.selection],
    ...(scene.clip ? { clip: clipPlane(scene.clip, part.bounds) } : {}),
    labels: labelsFor(scene.numbers, part),
    flags: scene.flags.flatMap((f) => {
      const at = pointOf(f.target, part);
      return at ? [{ ...f, at }] : [];
    }),
  };
}

/** A piece's own point: a face's centre, an edge's middle, a vertex; undefined for a piece the part lacks. */
function pointOf(name: string, part: WirePart): Vec3 | undefined {
  const match = /^([fev])([1-9]\d*)$/.exec(name);
  if (!match) return undefined;
  const i = Number(match[2]) - 1;
  if (match[1] === 'f') return part.faces[i]?.centre;
  if (match[1] === 'v') return part.vertices[i]?.position;
  const edge = part.edges[i];
  return edge && middleOf(edge.points);
}

/** The face index (f1 is 0) a name stands for, or undefined for another kind or a face past the end. */
export function faceIndex(name: string, part: WirePart): number | undefined {
  const match = /^f([1-9]\d*)$/.exec(name);
  const index = match ? Number(match[1]) - 1 : -1;
  return index >= 0 && index < part.faces.length ? index : undefined;
}

/**
 * The scene's clip as a plane: the cut sits `position` of the way through the bounds along the axis, and keeps the
 * part below it (or above it, flipped), as the engine's picking does.
 */
function clipPlane(clip: NonNullable<Scene['clip']>, bounds: WirePart['bounds']): DrawList['clip'] {
  const i = AXIS[clip.axis];
  const cut = bounds.min[i] + clip.position * (bounds.max[i] - bounds.min[i]);
  const normal: [number, number, number] = [0, 0, 0];
  normal[i] = clip.flip ? 1 : -1;
  return { normal, constant: clip.flip ? -cut : cut };
}

function labelsFor(numbers: Scene['numbers'], part: WirePart): DrawList['labels'] {
  switch (numbers) {
    case 'faces':
      return part.faces.map((f) => ({ name: f.name, at: f.centre }));
    case 'edges':
      return part.edges.map((e) => ({ name: e.name, at: middleOf(e.points) }));
    case 'vertices':
      return part.vertices.map((v) => ({ name: v.name, at: v.position }));
    default:
      return [];
  }
}

/** The point halfway along a polyline's length (xyz flat), where the engine puts an edge's midpoint. */
function middleOf(points: Float32Array): Vec3 {
  const n = points.length / 3;
  const p = (i: number): Vec3 => [points[3 * i], points[3 * i + 1], points[3 * i + 2]];
  if (n === 1) return p(0);
  const steps = Array.from({ length: n - 1 }, (_, i) => Math.hypot(...sub(p(i + 1), p(i))));
  let left = steps.reduce((a, b) => a + b, 0) / 2;
  for (let i = 0; i < steps.length; i++) {
    if (left <= steps[i]) {
      const t = steps[i] > 0 ? left / steps[i] : 0;
      const [a, b] = [p(i), p(i + 1)];
      return [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t];
    }
    left -= steps[i];
  }
  return p(n - 1);
}

/**
 * The labels of visible pieces, where they land in a picture of `aspect` (x and y 0–1, y down), by the engine's own
 * `project` (with the pane's stretch), so a number sits where a snapshot's pixel points say it does. A piece behind the
 * eye is left out.
 */
export function labelsOnScreen(
  labels: DrawList['labels'],
  visible: ReadonlySet<string>,
  camera: Camera,
  aspect: number,
): { name: string; x: number; y: number }[] {
  return labels.flatMap((l) => {
    if (!visible.has(l.name)) return [];
    const at = projectInPane(camera, aspect, l.at);
    return at.depth > 0 ? [{ name: l.name, x: at.x, y: at.y }] : [];
  });
}

/**
 * The part's triangles as buffers to draw: each mesh vertex is split once per face it touches, so a face shades
 * smoothly within itself (its triangles' normals averaged, weighted by area) and a crease between faces stays sharp.
 * `faceOf` says which face each new vertex belongs to, for its colour and its id.
 */
export function meshBuffers(part: WirePart): {
  positions: Float32Array;
  normals: Float32Array;
  faceOf: Uint32Array;
  index: Uint32Array;
} {
  // At most one new vertex per triangle corner; trimmed to the count used at the end.
  const corners = part.triangles.length;
  const positions = new Float32Array(3 * corners);
  const normals = new Float32Array(3 * corners);
  const faceOf = new Uint32Array(corners);
  const index = new Uint32Array(corners);
  const split = new Map<number, number>();
  const vertexCount = part.positions.length / 3;
  const corner = (v: number): Vec3 => [part.positions[3 * v], part.positions[3 * v + 1], part.positions[3 * v + 2]];
  let used = 0;
  for (let t = 0; t < part.faceOfTriangle.length; t++) {
    const face = part.faceOfTriangle[t];
    const [a, b, c] = [0, 1, 2].map((k) => corner(part.triangles[3 * t + k]));
    // Not normalised: the cross product's length is twice the area, which weights the average.
    const weighted = cross(sub(b, a), sub(c, a));
    for (let k = 0; k < 3; k++) {
      const v = part.triangles[3 * t + k];
      const key = face * vertexCount + v;
      let at = split.get(key);
      if (at === undefined) {
        at = used++;
        split.set(key, at);
        positions.set(corner(v), 3 * at);
        faceOf[at] = face;
      }
      normals.set(add([normals[3 * at], normals[3 * at + 1], normals[3 * at + 2]], weighted), 3 * at);
      index[3 * t + k] = at;
    }
  }
  for (let v = 0; v < used; v++)
    normals.set(normalize([normals[3 * v], normals[3 * v + 1], normals[3 * v + 2]]), 3 * v);
  return {
    positions: positions.slice(0, 3 * used),
    normals: normals.slice(0, 3 * used),
    faceOf: faceOf.slice(0, used),
    index,
  };
}

/**
 * A face's outline as line segments (xyz of both ends, flat): the sides of its triangles that no other triangle of
 * the same face shares. Drawn in the accent colour, it marks a selected face.
 */
export function faceOutline(part: WirePart, face: number): Float32Array {
  const sides = new Map<string, [number, number] | null>();
  for (let t = 0; t < part.faceOfTriangle.length; t++) {
    if (part.faceOfTriangle[t] !== face) continue;
    for (let k = 0; k < 3; k++) {
      const a = part.triangles[3 * t + k];
      const b = part.triangles[3 * t + ((k + 1) % 3)];
      const key = a < b ? `${a},${b}` : `${b},${a}`;
      sides.set(key, sides.has(key) ? null : [a, b]);
    }
  }
  const out: number[] = [];
  for (const side of sides.values())
    if (side)
      for (const v of side) out.push(part.positions[3 * v], part.positions[3 * v + 1], part.positions[3 * v + 2]);
  return new Float32Array(out);
}

/**
 * The kinds the id pass draws for a picture numbering `numbers` with flags on `flagged` pieces: faces always (they are
 * what the part is), and edges or vertices when those are numbered, or flagged, since whether a flag's piece is seen
 * is read from the id pass (and an edge or vertex not drawn in it would never be).
 */
export function idKinds(numbers: Scene['numbers'], flagged: readonly string[] = []): PieceKind[] {
  const kinds: PieceKind[] = ['face'];
  if (numbers === 'edges' || flagged.some((n) => n.startsWith('e'))) kinds.push('edge');
  if (numbers === 'vertices' || flagged.some((n) => n.startsWith('v'))) kinds.push('vertex');
  return kinds;
}

/**
 * The factor for points' sizes in a capture. three multiplies a points material's size by the renderer's pixel ratio
 * (right for the pane, whose canvas has ratio × its CSS pixels), but a capture's target is exactly SNAPSHOT pixels:
 * without this, a 7-pixel vertex is 14 pixels on a Retina display and the snapshot differs from machine to machine.
 */
export function capturePointScale(pixelRatio: number): number {
  return pixelRatio > 0 ? 1 / pixelRatio : 1;
}
