import type { Part } from './part';
import type { Vec3 } from './vec';

/**
 * A part as the viewer receives it: the mesh to draw and the facts it places numbers and flags with. Piece names are
 * not sent: a piece's name is its kind's letter and its position from 1 (`pieceOf` relies on the same), so they are
 * rebuilt from the order.
 */
export interface WirePart {
  /** The file fingerprint the engine sent it under (see `viewer.scene`'s meshId). */
  meshId: string;
  /** xyz per mesh vertex. */
  positions: Float32Array;
  /** Three vertex indices per triangle. */
  triangles: Uint32Array;
  /** Per triangle: its face's index (f1 is 0). */
  faceOfTriangle: Uint32Array;
  edges: { name: string; points: Float32Array }[];
  vertices: { name: string; position: Vec3 }[];
  faces: { name: string; centre: Vec3 }[];
  bounds: { min: Vec3; max: Vec3 };
}

/**
 * The message's layout, all little-endian and every field 4-byte aligned:
 *
 *   'Q3DP', u32 version, u32 meshId length, meshId (UTF-8, zero-padded to 4),
 *   u32 × 6: mesh vertices, triangles, faces, edges, edge points (all edges), vertex pieces,
 *   f32 × 6: bounds min xyz, max xyz,
 *   f32 positions (3 per mesh vertex), u32 triangles (3 each), u32 faceOfTriangle (1 each),
 *   f32 face centres (3 each), u32 points per edge (1 each), f32 edge points (3 each), f32 vertex pieces (3 each).
 *
 * One binary message and no JSON: a part of a million triangles is tens of megabytes as numbers, several times that
 * as JSON text, and the arrays go straight into WebGL buffers.
 */
const MAGIC = [0x51, 0x33, 0x44, 0x50]; // 'Q3DP'
const VERSION = 1;
const COUNTS = 6;

/** A meshId longer than this is not one the engine made (a hash); it guards decodePart against a silly length. */
const MAX_MESH_ID_BYTES = 256;

const pad4 = (n: number) => (n + 3) & ~3;

/** Typed arrays use the machine's byte order and the layout is little-endian, so a big-endian machine is refused. */
function checkLittleEndian(): void {
  if (new Uint8Array(new Uint16Array([1]).buffer)[0] !== 1)
    throw new Error('The 3D part message needs a little-endian machine.');
}

/** The byte length encodePart will produce, without building it: a host refuses a part too big to send first. */
export function encodedPartBytes(part: Part, meshId: string): number {
  const edgePoints = part.edges.reduce((n, e) => n + e.points.length, 0);
  const header = 12 + pad4(new TextEncoder().encode(meshId).byteLength) + 4 * COUNTS + 4 * 6;
  return (
    header +
    4 * part.mesh.positions.length +
    4 * part.mesh.triangles.length +
    4 * part.faceOfTriangle.length +
    12 * part.faces.length +
    4 * part.edges.length +
    12 * edgePoints +
    12 * part.vertices.length
  );
}

/** The part as one binary message (layout above), for a viewer that asked for it with viewer.mesh. */
export function encodePart(part: Part, meshId: string): Uint8Array {
  checkLittleEndian();
  const id = new TextEncoder().encode(meshId);
  const out = new Uint8Array(encodedPartBytes(part, meshId));
  const view = new DataView(out.buffer);
  let at = 0;
  const u32 = (n: number) => {
    view.setUint32(at, n, true);
    at += 4;
  };
  const f32s = (values: ArrayLike<number>) => {
    new Float32Array(out.buffer, at, values.length).set(values);
    at += 4 * values.length;
  };
  const u32s = (values: ArrayLike<number>) => {
    new Uint32Array(out.buffer, at, values.length).set(values);
    at += 4 * values.length;
  };
  out.set(MAGIC, 0);
  at = 4;
  u32(VERSION);
  u32(id.byteLength);
  out.set(id, at);
  at += pad4(id.byteLength);
  const edgePoints = part.edges.reduce((n, e) => n + e.points.length, 0);
  for (const n of [
    part.mesh.positions.length / 3,
    part.mesh.triangles.length / 3,
    part.faces.length,
    part.edges.length,
    edgePoints,
    part.vertices.length,
  ])
    u32(n);
  f32s([...part.bounds.min, ...part.bounds.max]);
  f32s(part.mesh.positions);
  u32s(part.mesh.triangles);
  u32s(part.faceOfTriangle);
  f32s(part.faces.flatMap((f) => [...f.centre]));
  u32s(part.edges.map((e) => e.points.length));
  f32s(part.edges.flatMap((e) => e.points.flatMap((p) => [...p])));
  f32s(part.vertices.flatMap((v) => [...v.position]));
  return out;
}

/**
 * Reads a message encodePart made. Throws on anything else: a wrong magic number or version, a length that doesn't
 * match the counts it states, or an index past the end of what it indexes. A viewer must not draw a half-read part.
 */
export function decodePart(bytes: Uint8Array): WirePart {
  checkLittleEndian();
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const need = (end: number) => {
    if (end > bytes.byteLength)
      throw new Error(`The 3D part message is cut short: its length is ${bytes.byteLength} bytes.`);
  };
  need(12);
  if (MAGIC.some((b, i) => bytes[i] !== b)) throw new Error('This is not a quail part message.');
  if (view.getUint32(4, true) !== VERSION) throw new Error('This quail part message is from another version.');
  const idBytes = view.getUint32(8, true);
  if (idBytes > MAX_MESH_ID_BYTES) throw new Error('The 3D part message has a meshId too long to be real.');
  let at = 12;
  need(at + pad4(idBytes));
  const meshId = new TextDecoder().decode(bytes.subarray(at, at + idBytes));
  at += pad4(idBytes);
  need(at + 4 * COUNTS + 4 * 6);
  const [vertexCount, triangleCount, faceCount, edgeCount, edgePointCount, vertexPieces] = Array.from(
    { length: COUNTS },
    (_, i) => view.getUint32(at + 4 * i, true),
  );
  at += 4 * COUNTS;
  // Sizes in 4-byte words, summed as numbers (no overflow at these sizes) before anything is read.
  const words = 6 + 3 * vertexCount + 4 * triangleCount + 3 * faceCount + edgeCount + 3 * edgePointCount;
  const expected = at + 4 * (words + 3 * vertexPieces);
  if (expected !== bytes.byteLength)
    throw new Error(`The 3D part message's length is ${bytes.byteLength} bytes, not the ${expected} it states.`);
  // Copied out so each array starts aligned, whatever the offset of the view it came in.
  const take = <T>(make: (buffer: ArrayBuffer) => T, count: number): T => {
    const copy = bytes.slice(at, at + 4 * count);
    at += 4 * count;
    return make(copy.buffer);
  };
  const floats = (count: number) => take((b) => new Float32Array(b), count);
  const ints = (count: number) => take((b) => new Uint32Array(b), count);
  const vec = (a: Float32Array, i: number): Vec3 => [a[3 * i], a[3 * i + 1], a[3 * i + 2]];

  const bounds = floats(6);
  const positions = floats(3 * vertexCount);
  const triangles = ints(3 * triangleCount);
  const faceOfTriangle = ints(triangleCount);
  const centres = floats(3 * faceCount);
  const pointsPerEdge = ints(edgeCount);
  const edgePoints = floats(3 * edgePointCount);
  const vertexPositions = floats(3 * vertexPieces);

  if (triangles.some((v) => v >= vertexCount)) throw new Error('The 3D part message names a vertex it does not have.');
  if (faceOfTriangle.some((f) => f >= faceCount)) throw new Error('The 3D part message names a face it does not have.');
  let pointSum = 0;
  for (const n of pointsPerEdge) pointSum += n;
  if (pointSum !== edgePointCount) throw new Error("The 3D part message's edges don't add up to its edge points.");

  let from = 0;
  const edges = Array.from(pointsPerEdge, (n, i) => {
    const points = edgePoints.slice(3 * from, 3 * (from + n));
    from += n;
    return { name: `e${i + 1}`, points };
  });
  return {
    meshId,
    positions,
    triangles,
    faceOfTriangle,
    edges,
    vertices: Array.from({ length: vertexPieces }, (_, i) => ({
      name: `v${i + 1}`,
      position: vec(vertexPositions, i),
    })),
    faces: Array.from({ length: faceCount }, (_, i) => ({ name: `f${i + 1}`, centre: vec(centres, i) })),
    bounds: { min: vec(bounds, 0), max: vec(bounds, 1) },
  };
}
