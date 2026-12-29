import { checkTriangleCount, EXPORT_AGAIN, MAX_TRIANGLES, type Mesh, ModelError } from '../mesh';

/**
 * An affine map p ↦ L·p + t as twelve numbers, row by row: [L00 L01 L02 t0, L10 L11 L12 t1, L20 L21 L22 t2]. Both
 * glTF (column-major 4×4) and 3MF (row-major 3×4 for row vectors) convert into this one layout.
 */
export type Affine = readonly number[];

export const IDENTITY: Affine = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0];

/** `outer` after `inner`: the map that applies `inner` first, as a child's placement inside its parent's. */
export function compose(outer: Affine, inner: Affine): Affine {
  const out: number[] = [];
  for (let r = 0; r < 3; r++) {
    for (let c = 0; c < 4; c++) {
      let sum = c === 3 ? outer[4 * r + 3] : 0;
      for (let k = 0; k < 3; k++) sum += outer[4 * r + k] * inner[4 * k + c];
      out.push(sum);
    }
  }
  return out;
}

/**
 * The most placements of a mesh (a glTF primitive under a node, a 3MF object under a component or build item) one
 * file may make. Each placement with triangles is bounded by MAX_TRIANGLES already; this bounds the empty ones, so
 * a file that nests empty groups a million wide can't keep the reader busy without growing the part.
 */
export const MAX_PLACEMENTS = 1_000_000;

/**
 * The most vertices a part may gather: three per triangle at MAX_TRIANGLES. An indexed mesh can list vertices no
 * triangle uses; without this a small index list placed many times over a huge vertex list would allocate without
 * bound.
 */
export const MAX_VERTICES = 3 * MAX_TRIANGLES;

/** Throws a ModelError when `count` vertices is more than MAX_VERTICES; readers call it as they count. */
export function checkVertexCount(count: number, name: string): void {
  if (count <= MAX_VERTICES) return;
  throw new ModelError(
    `${name} has more than ${MAX_VERTICES.toLocaleString('en-US')} vertices, and quail opens parts of up ` +
      'to that many. Simplify the mesh and open it again.',
  );
}

/** What a reader will place, counted from the file before anything is copied. */
export interface Totals {
  vertices: number;
  triangles: number;
  placements: number;
}

/**
 * Refuses totals past MAX_VERTICES, MAX_TRIANGLES or MAX_PLACEMENTS. Readers count the whole part first, multiplying
 * a mesh's counts by the times it is placed, so a file that places one large mesh thousands of times is refused at
 * once instead of after copying it up to the limit. Those products can be astronomically large, so they are said
 * rounded (see `amount`).
 */
export function checkTotals(totals: Totals, name: string): void {
  const limits: [number, number, string][] = [
    [totals.triangles, MAX_TRIANGLES, 'triangles'],
    [totals.vertices, MAX_VERTICES, 'vertices'],
    [totals.placements, MAX_PLACEMENTS, 'placed meshes'],
  ];
  for (const [count, limit, what] of limits) {
    if (count <= limit) continue;
    throw new ModelError(
      `${name} has ${amount(count)} ${what}, and quail opens parts of up to ${limit.toLocaleString('en-US')}. ` +
        'Simplify the model and open it again.',
    );
  }
}

/** A count as a message says it: in full up to a billion, past that rounded, as "about 2.6 × 10^10". */
export function amount(count: number): string {
  if (count < 1e9) return count.toLocaleString('en-US');
  if (!Number.isFinite(count)) return 'more than 10^308';
  const [mantissa, exponent] = count.toExponential(1).split('e+');
  return `about ${mantissa} × 10^${exponent}`;
}

/**
 * Control characters (C0, DEL, C1) and the Unicode bidirectional controls and line and paragraph separators: in a
 * message shown in the terminal they could move the cursor, clear the screen or reorder the text around them.
 */
const UNPRINTABLE = /[\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u2028\u2029\u202a-\u202e\u2066-\u2069]/g;

/**
 * `value` as a refusal quotes it: each control character replaced by U+FFFD so the file can't send escape sequences
 * to the terminal, then cut to 40 characters and an ellipsis so a huge attribute can't make a huge message.
 */
export function excerpt(value: string): string {
  const shown = value.slice(0, 41).replace(UNPRINTABLE, '\uFFFD');
  return value.length <= 40 ? shown : `${shown.slice(0, 40)}…`;
}

/**
 * Gathers meshes, each placed by an affine map, into one Mesh: the 3MF and glTF readers' shared output. It refuses a
 * coordinate that is not finite after placing (NaN in the file, or a transform that overflows float32) and an index
 * past its mesh's vertices, and reverses the winding under a mirroring map so triangles still face outward. The
 * limits are checked again as it grows, behind the readers' own counting.
 */
export class MeshAssembly {
  private readonly positions: Float32Array[] = [];
  private readonly triangles: Uint32Array[] = [];
  private vertexCount = 0;
  private triangleCount = 0;

  private readonly name: string;

  constructor(name: string) {
    this.name = name;
  }

  /** Adds `points` (xyz) placed by `map`, and `corners` (three local vertex numbers a triangle). */
  add(points: ArrayLike<number>, corners: ArrayLike<number>, map: Affine): void {
    const vertexCount = Math.floor(points.length / 3);
    const triangleCount = Math.floor(corners.length / 3);
    checkTriangleCount(this.triangleCount + triangleCount, this.name);
    checkVertexCount(this.vertexCount + vertexCount, this.name);
    const placed = new Float32Array(vertexCount * 3);
    for (let i = 0; i < vertexCount; i++) {
      const [x, y, z] = [points[3 * i], points[3 * i + 1], points[3 * i + 2]];
      for (let r = 0; r < 3; r++) {
        const value = map[4 * r] * x + map[4 * r + 1] * y + map[4 * r + 2] * z + map[4 * r + 3];
        placed[3 * i + r] = value;
        if (!Number.isFinite(placed[3 * i + r])) {
          throw new ModelError(`${this.name} has a vertex whose coordinates aren't finite numbers. ${EXPORT_AGAIN}`);
        }
      }
    }
    // Under a mirroring map each triangle's second and third corners swap, so it still faces outward.
    const swap = determinant(map) < 0 ? [0, 1, -1] : [0, 0, 0];
    const offset = this.vertexCount;
    const indices = new Uint32Array(triangleCount * 3);
    for (let i = 0; i < indices.length; i++) {
      const corner = corners[i + swap[i % 3]];
      if (!(corner >= 0 && corner < vertexCount)) {
        throw new ModelError(
          `${this.name} has a triangle that refers to vertex index ${corner}, but its mesh has only ${vertexCount} ` +
            `vertices, numbered from 0. ${EXPORT_AGAIN}`,
        );
      }
      indices[i] = offset + corner;
    }
    this.positions.push(placed);
    this.triangles.push(indices);
    this.vertexCount += vertexCount;
    this.triangleCount += triangleCount;
  }

  /** The gathered mesh, in `units`. */
  mesh(units: string): Mesh {
    const positions = new Float32Array(this.vertexCount * 3);
    const triangles = new Uint32Array(this.triangleCount * 3);
    let p = 0;
    for (const part of this.positions) {
      positions.set(part, p);
      p += part.length;
    }
    let t = 0;
    for (const part of this.triangles) {
      triangles.set(part, t);
      t += part.length;
    }
    return { positions, triangles, units };
  }
}

function determinant(m: Affine): number {
  return m[0] * (m[5] * m[10] - m[6] * m[9]) - m[1] * (m[4] * m[10] - m[6] * m[8]) + m[2] * (m[4] * m[9] - m[5] * m[8]);
}
