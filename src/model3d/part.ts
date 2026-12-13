import { EXPORT_AGAIN, type Mesh, ModelError, weld } from './mesh';
import { at, cross, distance, dot, lerp, normalize, sub, type Vec3 } from './vec';

/**
 * Neighbouring triangles whose normals differ by less than this many degrees belong to the same face of an STL, OBJ
 * or PLY part. 30° keeps a cylinder tessellated with as few as 12 segments one face (30° between facets is the
 * coarsest common export) while the 90° corners of a machined part, and any chamfer steeper than 30°, still part
 * faces.
 */
export const CREASE_DEGREES = 30;

/** A face is a plane when every triangle normal is within this of the face's average normal. */
const PLANE_DEGREES = 0.5;

export type PieceKind = 'face' | 'edge' | 'vertex';

/** A group of triangles the agent and the owner can name, colour and flag: a CAD face, or a smooth region of a mesh. */
export interface Face {
  name: string;
  /** Indices into the welded mesh's triangles, ascending. */
  triangles: Uint32Array;
  area: number;
  /** The area-weighted centroid. */
  centre: Vec3;
  /** The area-weighted average normal, unit length. */
  normal: Vec3;
  /** 'cylinder' is reserved: quail doesn't recognise cylinders yet, so they are 'curved'. */
  kind: 'plane' | 'cylinder' | 'curved';
}

/**
 * A chain of triangle edges between two faces, or bounding one (an open boundary), or shared by three or more (a
 * non-manifold seam). A closed loop, such as a hole's rim, has the same point first and last (the same array), and
 * `isLoop` tells it.
 */
export interface Edge {
  name: string;
  points: Vec3[];
  length: number;
  /** The point half way along the chain (on the rim for a loop, not the loop's centre), where a flag pins. */
  midpoint: Vec3;
  /** The faces it bounds, by name, lowest first: one for an open boundary. */
  faces: string[];
}

/** A point where edges end or meet. A closed loop with nothing joining it has none. */
export interface Vertex {
  name: string;
  position: Vec3;
}

/** A mesh with its pieces numbered: what the viewer, the scene and the tool work on. */
export interface Part {
  /** Welded. */
  mesh: Mesh;
  /** Per triangle: index into faces. */
  faceOfTriangle: Uint32Array;
  faces: Face[];
  edges: Edge[];
  vertices: Vertex[];
  bounds: { min: Vec3; max: Vec3 };
  units?: string;
}

const LETTER_OF_KIND = { face: 'f', edge: 'e', vertex: 'v' } as const;
const KIND_OF_LETTER: Record<string, PieceKind> = { f: 'face', e: 'edge', v: 'vertex' };
const PIECE_NAME = /^([fev])([1-9]\d*)$/;

/**
 * Welds the mesh and numbers its faces, edges and vertices, the same way every time for the same file so a saved
 * session's flags still point at the same pieces:
 * faces in order of their lowest triangle, edges by (lower face, higher face, lowest vertex), vertices by mesh vertex.
 * `cadFace`, when present, defines the faces; otherwise faces grow across triangle edges creased under
 * CREASE_DEGREES. Throws a ModelError when no triangle with any area is left.
 */
export function buildPart(input: Mesh): Part {
  const mesh = weld(input);
  const triangleCount = mesh.triangles.length / 3;
  if (triangleCount === 0) {
    throw new ModelError(
      'The part has no triangles left once those with no area or a coordinate that is not a number are dropped, ' +
        `so there is nothing to show. ${EXPORT_AGAIN}`,
    );
  }
  const geometry = triangleGeometry(mesh);
  const edges = triangleEdges(mesh);
  const faceOfTriangle = mesh.cadFace ? facesFromCad(mesh.cadFace) : growFaces(edges, geometry.normals, triangleCount);
  const faces = buildFaces(mesh, faceOfTriangle, geometry);
  const traced = traceEdges(mesh, edges, faceOfTriangle);
  const part: Part = {
    mesh,
    faceOfTriangle,
    faces,
    edges: traced.edges,
    vertices: traced.vertices,
    bounds: boundsOf(mesh),
  };
  if (mesh.units) part.units = mesh.units;
  return part;
}

/** Per triangle: its unit normal and its area. */
interface Geometry {
  normals: Float64Array;
  areas: Float64Array;
}

function triangleGeometry(mesh: Mesh): Geometry {
  const count = mesh.triangles.length / 3;
  const normals = new Float64Array(count * 3);
  const areas = new Float64Array(count);
  for (let t = 0; t < count; t++) {
    const [a, b, c] = cornersOf(mesh, t);
    const n = cross(sub(b, a), sub(c, a));
    const doubleArea = Math.hypot(n[0], n[1], n[2]);
    areas[t] = doubleArea / 2;
    normals.set(normalize(n), 3 * t);
  }
  return { normals, areas };
}

function cornersOf(mesh: Mesh, t: number): [Vec3, Vec3, Vec3] {
  const { positions, triangles } = mesh;
  return [at(positions, triangles[3 * t]), at(positions, triangles[3 * t + 1]), at(positions, triangles[3 * t + 2])];
}

/**
 * The mesh's distinct triangle edges, ordered by (lower vertex, higher vertex), each with the triangles that use it.
 * Built by bucketing on the lower vertex rather than a Map keyed by vertex pair: it is linear, and a Map stops at
 * about 16.7 million entries, which a five-million-triangle soup can pass.
 */
interface TriangleEdges {
  lo: Uint32Array;
  hi: Uint32Array;
  /** Edge e's triangles are users[start[e]] up to users[start[e + 1]]. */
  start: Uint32Array;
  users: Uint32Array;
  /** Per triangle corner k (3t + k): the edge from corner k to corner k + 1. */
  edgeOfCorner: Uint32Array;
}

function triangleEdges(mesh: Mesh): TriangleEdges {
  const { triangles } = mesh;
  const halfCount = triangles.length;
  const vertexCount = mesh.positions.length / 3;
  const lower = (h: number) => Math.min(triangles[h], triangles[h - (h % 3) + ((h + 1) % 3)]);
  const higher = (h: number) => Math.max(triangles[h], triangles[h - (h % 3) + ((h + 1) % 3)]);

  const bucketStart = new Uint32Array(vertexCount + 1);
  for (let h = 0; h < halfCount; h++) bucketStart[lower(h) + 1]++;
  for (let v = 0; v < vertexCount; v++) bucketStart[v + 1] += bucketStart[v];
  const sorted = new Uint32Array(halfCount);
  const fill = bucketStart.slice(0, vertexCount);
  for (let h = 0; h < halfCount; h++) sorted[fill[lower(h)]++] = h;
  for (let v = 0; v < vertexCount; v++) {
    const bucket = sorted.subarray(bucketStart[v], bucketStart[v + 1]);
    if (bucket.length > 1) bucket.sort((a, b) => higher(a) - higher(b) || a - b);
  }

  const lo: number[] = [];
  const hi: number[] = [];
  const start: number[] = [];
  const users = new Uint32Array(halfCount);
  const edgeOfCorner = new Uint32Array(halfCount);
  for (let i = 0; i < halfCount; i++) {
    const h = sorted[i];
    if (i === 0 || lower(h) !== lo.at(-1) || higher(h) !== hi.at(-1)) {
      lo.push(lower(h));
      hi.push(higher(h));
      start.push(i);
    }
    users[i] = Math.floor(h / 3);
    edgeOfCorner[h] = lo.length - 1;
  }
  start.push(halfCount);
  return {
    lo: Uint32Array.from(lo),
    hi: Uint32Array.from(hi),
    start: Uint32Array.from(start),
    users,
    edgeOfCorner,
  };
}

/** Faces from the CAD kernel's face per triangle, renumbered in order of each face's first triangle. */
function facesFromCad(cadFace: Uint32Array): Uint32Array {
  const index = new Map<number, number>();
  return cadFace.map((id) => {
    let face = index.get(id);
    if (face === undefined) index.set(id, (face = index.size));
    return face;
  });
}

/**
 * Faces as the connected regions of triangles joined across edges that exactly two triangles share and whose crease
 * is under CREASE_DEGREES. An edge used by three or more triangles never joins: which pair to join would be a guess.
 */
function growFaces(edges: TriangleEdges, normals: Float64Array, triangleCount: number): Uint32Array {
  const limit = Math.cos((CREASE_DEGREES * Math.PI) / 180);
  const faceOf = new Int32Array(triangleCount).fill(-1);
  let faceCount = 0;
  const stack: number[] = [];
  for (let seed = 0; seed < triangleCount; seed++) {
    if (faceOf[seed] >= 0) continue;
    faceOf[seed] = faceCount;
    stack.push(seed);
    while (stack.length > 0) {
      const t = stack.pop()!;
      for (let k = 0; k < 3; k++) {
        const e = edges.edgeOfCorner[3 * t + k];
        if (edges.start[e + 1] - edges.start[e] !== 2) continue;
        const first = edges.users[edges.start[e]];
        const other = first === t ? edges.users[edges.start[e] + 1] : first;
        if (faceOf[other] >= 0) continue;
        const cosine =
          normals[3 * t] * normals[3 * other] +
          normals[3 * t + 1] * normals[3 * other + 1] +
          normals[3 * t + 2] * normals[3 * other + 2];
        if (cosine <= limit) continue;
        faceOf[other] = faceCount;
        stack.push(other);
      }
    }
    faceCount++;
  }
  return Uint32Array.from(faceOf);
}

function buildFaces(mesh: Mesh, faceOfTriangle: Uint32Array, geometry: Geometry): Face[] {
  const faceCount = faceOfTriangle.reduce((max, f) => Math.max(max, f + 1), 0);
  const members: number[][] = Array.from({ length: faceCount }, () => []);
  faceOfTriangle.forEach((f, t) => {
    members[f].push(t);
  });
  const planeLimit = Math.cos((PLANE_DEGREES * Math.PI) / 180);
  return members.map((triangles, f) => {
    let area = 0;
    let centre: Vec3 = [0, 0, 0];
    let normalSum: Vec3 = [0, 0, 0];
    let largest = triangles[0];
    for (const t of triangles) {
      const a = geometry.areas[t];
      const [p, q, r] = cornersOf(mesh, t);
      area += a;
      centre = [
        centre[0] + (a * (p[0] + q[0] + r[0])) / 3,
        centre[1] + (a * (p[1] + q[1] + r[1])) / 3,
        centre[2] + (a * (p[2] + q[2] + r[2])) / 3,
      ];
      const n = triangleNormal(geometry, t);
      normalSum = [normalSum[0] + a * n[0], normalSum[1] + a * n[1], normalSum[2] + a * n[2]];
      if (a > geometry.areas[largest]) largest = t;
    }
    const average = normalize(normalSum);
    const plane = triangles.every((t) => dot(triangleNormal(geometry, t), average) >= planeLimit);
    // A closed curved face (a whole sphere) has normals that cancel out; its largest triangle's normal stands in.
    const normal =
      average[0] === 0 && average[1] === 0 && average[2] === 0 ? triangleNormal(geometry, largest) : average;
    return {
      name: `f${f + 1}`,
      triangles: Uint32Array.from(triangles),
      area,
      centre: [centre[0] / area, centre[1] / area, centre[2] / area],
      normal,
      kind: plane ? 'plane' : 'curved',
    };
  });
}

function triangleNormal(geometry: Geometry, t: number): Vec3 {
  return at(geometry.normals, t);
}

/**
 * The part's edges and vertices. A triangle edge is a feature when its triangles lie on different faces, or when
 * one triangle or three or more use it; its faces are the distinct faces of those triangles. A mesh vertex is a
 * part vertex when feature edges end there, more than two meet, or two with different faces meet. Edges are the
 * chains of feature edges between part vertices, and the loops left over with no vertex on them.
 */
function traceEdges(
  mesh: Mesh,
  edges: TriangleEdges,
  faceOfTriangle: Uint32Array,
): { edges: Edge[]; vertices: Vertex[] } {
  const vertexCount = mesh.positions.length / 3;
  const facesOf = (e: number): number[] => {
    const faces = new Set<number>();
    for (let i = edges.start[e]; i < edges.start[e + 1]; i++) faces.add(faceOfTriangle[edges.users[i]]);
    return [...faces].sort((a, b) => a - b);
  };

  // The feature edges, their faces, and per mesh vertex the feature edges that touch it.
  const featureFaces = new Map<number, number[]>();
  for (let e = 0; e < edges.lo.length; e++) {
    const faces = facesOf(e);
    if (edges.start[e + 1] - edges.start[e] !== 2 || faces.length > 1) featureFaces.set(e, faces);
  }
  const touching: number[][] = Array.from({ length: vertexCount }, () => []);
  for (const e of featureFaces.keys()) {
    touching[edges.lo[e]].push(e);
    touching[edges.hi[e]].push(e);
  }
  const key = (e: number) => featureFaces.get(e)!.join(',');
  const isCorner = (v: number) =>
    touching[v].length > 0 && (touching[v].length !== 2 || key(touching[v][0]) !== key(touching[v][1]));

  const visited = new Set<number>();
  const chains: { faces: number[]; path: number[]; firstEdge: number }[] = [];
  const walk = (from: number, edge: number) => {
    const path = [from];
    let here = from;
    let e = edge;
    for (;;) {
      visited.add(e);
      here = edges.lo[e] === here ? edges.hi[e] : edges.lo[e];
      path.push(here);
      if (here === from || isCorner(here)) break;
      const next = touching[here].find((n) => n !== e);
      if (next === undefined || visited.has(next)) break;
      e = next;
    }
    chains.push({ faces: featureFaces.get(edge)!, path, firstEdge: edge });
  };
  for (let v = 0; v < vertexCount; v++) {
    if (isCorner(v)) for (const e of touching[v]) if (!visited.has(e)) walk(v, e);
  }
  // What is left are loops with no corner on them; each starts at its lowest vertex.
  for (let v = 0; v < vertexCount; v++) {
    for (const e of touching[v]) if (!visited.has(e)) walk(v, e);
  }

  const lowest = (path: number[]) => path.reduce((min, v) => Math.min(min, v), Number.POSITIVE_INFINITY);
  chains.sort((a, b) => compareFaces(a.faces, b.faces) || lowest(a.path) - lowest(b.path) || a.firstEdge - b.firstEdge);
  const named = chains.map((chain, i) => toEdge(`e${i + 1}`, chain.path, chain.faces, mesh));
  const vertices: Vertex[] = [];
  for (let v = 0; v < vertexCount; v++) {
    if (isCorner(v)) vertices.push({ name: `v${vertices.length + 1}`, position: at(mesh.positions, v) });
  }
  return { edges: named, vertices };
}

/** Orders face lists by lower face, then higher face; an open boundary (one face) comes before its face's pairs. */
function compareFaces(a: number[], b: number[]): number {
  for (let i = 0; i < Math.min(a.length, b.length); i++) if (a[i] !== b[i]) return a[i] - b[i];
  return a.length - b.length;
}

function toEdge(name: string, path: number[], faces: number[], mesh: Mesh): Edge {
  const points = path.map((v) => at(mesh.positions, v));
  // A closed loop ends where it began: the last point is the first's own array, so `isLoop` and later code can tell.
  if (path.length > 2 && path[0] === path.at(-1)) points[points.length - 1] = points[0];
  const steps = points.slice(1).map((p, i) => distance(points[i], p));
  const length = steps.reduce((sum, s) => sum + s, 0);
  return {
    name,
    points,
    length,
    midpoint: pointAlong(points, steps, length / 2),
    faces: faces.map((f) => `f${f + 1}`),
  };
}

/** The point `distanceAlong` from the first point, following the chain. */
function pointAlong(points: Vec3[], steps: number[], distanceAlong: number): Vec3 {
  let left = distanceAlong;
  for (let i = 0; i < steps.length; i++) {
    if (left <= steps[i]) return lerp(points[i], points[i + 1], steps[i] > 0 ? left / steps[i] : 0);
    left -= steps[i];
  }
  return points.at(-1)!;
}

function boundsOf(mesh: Mesh): { min: Vec3; max: Vec3 } {
  const min = [Number.POSITIVE_INFINITY, Number.POSITIVE_INFINITY, Number.POSITIVE_INFINITY];
  const max = [Number.NEGATIVE_INFINITY, Number.NEGATIVE_INFINITY, Number.NEGATIVE_INFINITY];
  for (let i = 0; i < mesh.positions.length; i++) {
    min[i % 3] = Math.min(min[i % 3], mesh.positions[i]);
    max[i % 3] = Math.max(max[i % 3], mesh.positions[i]);
  }
  return { min: [min[0], min[1], min[2]], max: [max[0], max[1], max[2]] };
}

/** The piece with this name (`f3`, `e12`, `v1`), or undefined. */
export function pieceOf(part: Part, name: string): Face | Edge | Vertex | undefined {
  const match = PIECE_NAME.exec(name);
  if (!match) return undefined;
  const index = Number(match[2]) - 1;
  return piecesOf(part, KIND_OF_LETTER[match[1]])[index];
}

/** The kind a piece name names by its letter, or undefined when it isn't a piece name. */
export function kindOf(name: string): PieceKind | undefined {
  const match = PIECE_NAME.exec(name);
  return match ? KIND_OF_LETTER[match[1]] : undefined;
}

function piecesOf(part: Part, kind: PieceKind): readonly (Face | Edge | Vertex)[] {
  if (kind === 'face') return part.faces;
  if (kind === 'edge') return part.edges;
  return part.vertices;
}

/** The words for a piece kind in a list: `faces`, `edges`, `vertices`. */
const PLURAL = { face: 'faces', edge: 'edges', vertex: 'vertices' } as const;

/** `f1 to f6`, `only f1`, or `no faces`: the names a part has of one kind. */
function rangeOf(part: Part, kind: PieceKind): string {
  const count = piecesOf(part, kind).length;
  const letter = LETTER_OF_KIND[kind];
  if (count === 0) return `no ${PLURAL[kind]}`;
  if (count === 1) return `only ${letter}1`;
  return `${letter}1 to ${letter}${count}`;
}

function allRanges(part: Part): string {
  return `this part has ${listInWords([rangeOf(part, 'face'), rangeOf(part, 'edge'), rangeOf(part, 'vertex')])}`;
}

function missingPiece(part: Part, name: string): ModelError {
  const kind = kindOf(name);
  if (!kind) {
    return new ModelError(`"${name}" isn't a piece name. Name pieces like f3, e12 or v7: ${allRanges(part)}.`);
  }
  const range = rangeOf(part, kind);
  if (!range.startsWith('no ')) {
    return new ModelError(`There is no ${name}: this part's ${PLURAL[kind]} are ${range}. Name one of those.`);
  }
  // Every part has a face, so there is always another kind to point to.
  const others = (['face', 'edge', 'vertex'] as const)
    .filter((k) => k !== kind && piecesOf(part, k).length > 0)
    .map((k) => (k === 'edge' ? 'an edge' : `a ${k}`));
  return new ModelError(`There is no ${name}: this part has ${range}. Name ${others.join(' or ')} instead.`);
}

/** Words that may stand before a number in place of a piece's letter. */
const KIND_WORDS: Record<string, string> = {
  f: 'f',
  face: 'f',
  faces: 'f',
  e: 'e',
  edge: 'e',
  edges: 'e',
  v: 'v',
  vertex: 'v',
  vertices: 'v',
};

/**
 * 'f12, F13 face 14' → ['f12','f13','f14']: piece names in any case, or a kind word and a number, separated by
 * spaces, commas or "and", repeats dropped. Throws a ModelError naming the valid range for an unknown piece, a word
 * that isn't one, or an empty target, so a model that guessed a name learns which ones exist.
 */
export function parseTargets(part: Part, text: string): string[] {
  const words = text
    .toLowerCase()
    .split(/[\s,;]+/)
    .filter(Boolean);
  const names: string[] = [];
  for (let i = 0; i < words.length; i++) {
    const word = words[i];
    if (word === 'and') continue;
    let name: string;
    const joined = /^([fev])(\d+)$/.exec(word);
    if (joined) name = `${joined[1]}${Number(joined[2])}`;
    else if (Object.hasOwn(KIND_WORDS, word) && /^\d+$/.test(words[i + 1] ?? '')) {
      name = `${KIND_WORDS[word]}${Number(words[++i])}`;
    } else throw missingPiece(part, word);
    if (!pieceOf(part, name)) throw missingPiece(part, name);
    if (!names.includes(name)) names.push(name);
  }
  if (names.length === 0)
    throw new ModelError(`No piece was named. Name pieces like f3, e12 or v7: ${allRanges(part)}.`);
  return names;
}

/** The part in a few lines: its size, its counts, and its five largest faces by name. */
export function describePart(part: Part): string {
  const say = numbersFor(part);
  const size = sub(part.bounds.max, part.bounds.min);
  const unit = part.units ? ` ${part.units}` : '';
  const largest = [...part.faces].sort((a, b) => b.area - a.area || a.triangles[0] - b.triangles[0]).slice(0, 5);
  return [
    `Size ${say.number(size[0])} × ${say.number(size[1])} × ${say.number(size[2])}${unit} (x × y × z).`,
    `${count(part.faces.length, 'face', 'faces')}, ${count(part.edges.length, 'edge', 'edges')}, ` +
      `${count(part.vertices.length, 'vertex', 'vertices')}.`,
    `Largest faces: ${largest.map((f) => `${f.name} (${f.kind}, ${faceFacts(f, say)})`).join('; ')}.`,
  ].join('\n');
}

/** One piece's facts in a sentence. Throws a ModelError naming the valid range when the part has no such piece. */
export function describePiece(part: Part, name: string): string {
  const say = numbersFor(part);
  const kind = kindOf(name);
  const piece = pieceOf(part, name);
  if (!kind || !piece) throw missingPiece(part, name);
  if (kind === 'face') {
    const face = piece as Face;
    return `${name}: ${face.kind === 'plane' ? 'a plane' : 'a curved'} face, ${faceFacts(face, say)}, centre ${say.point(face.centre)}, ${count(face.triangles.length, 'triangle', 'triangles')}.`;
  }
  if (kind === 'edge') {
    const edge = piece as Edge;
    const what =
      edge.faces.length === 1
        ? `an open boundary of ${edge.faces[0]}`
        : edge.faces.length === 2
          ? `the edge between ${edge.faces[0]} and ${edge.faces[1]}`
          : `an edge shared by ${listInWords(edge.faces)}`;
    const first = edge.points[0];
    const last = edge.points.at(-1)!;
    const route = isLoop(edge)
      ? `a closed loop through ${say.point(first)}`
      : `from ${say.point(first)} to ${say.point(last)}`;
    return `${name}: ${what}, length ${say.length(edge.length)}, ${route}, midpoint ${say.point(edge.midpoint)}.`;
  }
  const vertex = piece as Vertex;
  const meeting = part.edges
    .filter((e) => samePoint(e.points[0], vertex.position) || samePoint(e.points.at(-1)!, vertex.position))
    .map((e) => e.name);
  const where = meeting.length === 1 ? `at the end of ${meeting[0]}` : `where ${listInWords(meeting)} meet`;
  return `${name} at ${say.point(vertex.position)}, ${where}.`;
}

/** A face's area, and for a plane which way it faces. */
function faceFacts(face: Face, say: Numbers): string {
  const facts = [`area ${say.area(face.area)}`];
  if (face.kind === 'plane') facts.push(`facing ${say.direction(face.normal)}`);
  return facts.join(', ');
}

/**
 * Whether an edge is a closed loop, such as a hole's rim. A loop built here has its first point as its last, the same
 * array; this compares by value, so an edge rebuilt from elsewhere (a saved scene, the wire) is told the same way.
 */
export function isLoop(edge: Edge): boolean {
  return edge.points.length > 2 && samePoint(edge.points[0], edge.points.at(-1)!);
}

function samePoint(a: Vec3, b: Vec3): boolean {
  return a[0] === b[0] && a[1] === b[1] && a[2] === b[2];
}

/** How a part's numbers are said: four significant figures, noise next to the part's size shown as 0, units named. */
interface Numbers {
  number(n: number): string;
  length(n: number): string;
  area(n: number): string;
  point(p: Vec3): string;
  direction(n: Vec3): string;
}

function numbersFor(part: Part): Numbers {
  const tiny = distance(part.bounds.max, part.bounds.min) * 1e-9;
  const number = (n: number) => (Math.abs(n) <= tiny ? '0' : String(Number(n.toPrecision(4))));
  const unit = part.units ? ` ${part.units}` : '';
  const axisLimit = Math.cos((PLANE_DEGREES * Math.PI) / 180);
  return {
    number,
    length: (n) => `${number(n)}${unit}`,
    area: (n) => `${String(Number(n.toPrecision(4)))}${part.units ? ` ${part.units}²` : ''}`,
    point: (p) => `(${p.map(number).join(', ')})`,
    direction: (n) => {
      const axis = [0, 1, 2].find((i) => Math.abs(n[i]) >= axisLimit);
      if (axis === undefined) return `(${n.map((c) => String(Number(c.toFixed(3)) || 0)).join(', ')})`;
      return `${n[axis] > 0 ? '+' : '-'}${'xyz'[axis]}`;
    },
  };
}

function count(n: number, one: string, many: string): string {
  return `${n} ${n === 1 ? one : many}`;
}

/** `a`, `a and b`, `a, b and c`. */
function listInWords(items: string[]): string {
  if (items.length <= 1) return items.join('');
  return `${items.slice(0, -1).join(', ')} and ${items.at(-1)}`;
}
