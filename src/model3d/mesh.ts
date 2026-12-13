/**
 * A triangle mesh as the readers produce it: flat typed arrays, so a part of millions of triangles costs a few
 * hundred megabytes instead of millions of small objects, and the arrays can go to the viewer as they are.
 */
export interface Mesh {
  /** xyz per vertex. */
  positions: Float32Array;
  /** Three vertex indices per triangle. */
  triangles: Uint32Array;
  /** Per triangle: the CAD kernel's face index (STEP, IGES, BREP only). When present it defines the faces. */
  cadFace?: Uint32Array;
  /**
   * The unit the coordinates are in ('mm', 'in'…), for STEP, IGES, 3MF and glTF. For STEP and IGES it is the file's
   * own unit when the file states one OpenCascade can give lengths in (mm, cm, m, in, ft), and then lengths are as the
   * file has them; when the file states none, or another one (microns, say), OpenCascade converts lengths to
   * millimetres and this says 'mm'. 3MF states its unit (millimetres unless it says otherwise, 'µm' to 'ft'); glTF is
   * always 'm'. Unset for STL, OBJ, PLY and BREP, whose lengths are as the file has them in no stated unit.
   */
  units?: string;
}

/**
 * A file that can't be shown as a part. The message is shown to the user as written, so it names the file and says
 * what was wrong in plain words.
 */
export class ModelError extends Error {
  override name = 'ModelError';
}

/**
 * The next step every refusal of a damaged or truncated file ends with, so they all read alike: a file cut short or
 * mangled can only be fixed where it was made.
 */
export const EXPORT_AGAIN = 'Export it again from the program that made it.';

/**
 * A file system error reading `name` as a ModelError in words: the common codes plainly, anything else with the
 * system's own message. It reads only the error's `code`, so this module still imports nothing from Node.
 */
export function unreadable(error: unknown, name: string): ModelError {
  const code = (error as { code?: unknown }).code;
  if (code === 'ENOENT') return new ModelError(`${name}: there is no such file. Check the path.`);
  if (code === 'EACCES' || code === 'EPERM')
    return new ModelError(`quail isn't allowed to read ${name}. Check the file's permissions.`);
  return new ModelError(`quail can't read ${name}: ${(error as Error).message}. Check the path and try again.`);
}

/**
 * The largest file quail reads: 500 MB. It is just under V8's longest string (about 512 MiB), so a text STL, OBJ or
 * PLY of that size can still be decoded in one piece, and it holds a binary STL of 10 million triangles, double
 * MAX_TRIANGLES. Reading it into memory costs little against the 48 GB Mac quail runs on.
 */
export const MAX_FILE_BYTES = 500 * 1024 * 1024;

/**
 * The most triangles a part may have: 5 million. Topology keeps several arrays and a map per triangle edge (a few
 * hundred bytes a triangle, so about 2 GB at the limit, comfortable on a 48 GB Mac), and the browser viewer draws
 * every triangle each frame; past this the parts are scans, not CAD, and want decimating before they are useful.
 */
export const MAX_TRIANGLES = 5_000_000;

/** Throws a ModelError when `count` triangles is more than MAX_TRIANGLES; readers call it before allocating. */
export function checkTriangleCount(count: number, name: string): void {
  if (count <= MAX_TRIANGLES) return;
  throw new ModelError(
    `${name} has ${count.toLocaleString('en-US')} triangles, and quail opens parts of up to ` +
      `${MAX_TRIANGLES.toLocaleString('en-US')} triangles. Simplify the mesh and open it again.`,
  );
}

/**
 * Checks a mesh a reader produced: it has triangles, not too many, and every index names a vertex it has. Throws a
 * ModelError naming `name` (the file) otherwise.
 */
export function checkMesh(mesh: Mesh, name: string): void {
  const count = Math.floor(mesh.triangles.length / 3);
  if (count === 0) {
    throw new ModelError(
      `${name} has no triangles, so there is nothing to show. Check that it is the part you meant, or export it again.`,
    );
  }
  checkTriangleCount(count, name);
  const vertices = Math.floor(mesh.positions.length / 3);
  for (const index of mesh.triangles) {
    if (index >= vertices) {
      throw new ModelError(
        `${name} has a triangle that refers to vertex ${index + 1}, but the file has only ${vertices} vertices. ` +
          EXPORT_AGAIN,
      );
    }
  }
}

/**
 * Merges vertices with exactly the same coordinates (STL repeats every corner per triangle, so without this no two
 * triangles would share an edge), then drops triangles that can't be drawn or measured: any with a NaN or infinite
 * coordinate or an index past the end, and any with no area. Vertices come out in order of first use by a kept
 * triangle, unused ones dropped; triangles keep their order, and `cadFace` stays matched to them.
 *
 * Coordinates match exactly, as float32 bits (with -0 taken as 0), not within a tolerance: exporters write a shared
 * corner the same way each time, and a tolerance would merge real features on a small part.
 */
export function weld(mesh: Mesh): Mesh {
  const { positions, triangles, cadFace } = mesh;
  const vertexCount = Math.floor(positions.length / 3);
  const canonical = canonicalVertices(positions);
  const triangleCount = Math.floor(triangles.length / 3);
  const kept: number[] = [];
  for (let t = 0; t < triangleCount; t++) {
    const a = triangles[3 * t];
    const b = triangles[3 * t + 1];
    const c = triangles[3 * t + 2];
    if (a >= vertexCount || b >= vertexCount || c >= vertexCount) continue;
    const ca = canonical[a];
    const cb = canonical[b];
    const cc = canonical[c];
    if (ca < 0 || cb < 0 || cc < 0 || ca === cb || cb === cc || ca === cc) continue;
    if (hasNoArea(positions, ca, cb, cc)) continue;
    kept.push(t);
  }

  const out = new Int32Array(vertexCount).fill(-1);
  const outTriangles = new Uint32Array(kept.length * 3);
  const order: number[] = [];
  kept.forEach((t, k) => {
    for (let corner = 0; corner < 3; corner++) {
      const v = canonical[triangles[3 * t + corner]];
      if (out[v] < 0) out[v] = order.push(v) - 1;
      outTriangles[3 * k + corner] = out[v];
    }
  });
  const outPositions = new Float32Array(order.length * 3);
  order.forEach((v, i) => {
    outPositions[3 * i] = positions[3 * v];
    outPositions[3 * i + 1] = positions[3 * v + 1];
    outPositions[3 * i + 2] = positions[3 * v + 2];
  });

  const welded: Mesh = { positions: outPositions, triangles: outTriangles };
  if (cadFace) welded.cadFace = Uint32Array.from(kept, (t) => cadFace[t]);
  if (mesh.units) welded.units = mesh.units;
  return welded;
}

/**
 * Per vertex: the lowest index with the same coordinates, or -1 when a coordinate is NaN or infinite. An
 * open-addressing hash table over the float32 bits, because a string key per vertex is several times slower on a
 * million-triangle STL.
 */
function canonicalVertices(positions: Float32Array): Int32Array {
  const count = Math.floor(positions.length / 3);
  const values = new Float32Array(count * 3);
  for (let i = 0; i < count * 3; i++) values[i] = positions[i] === 0 ? 0 : positions[i];
  const bits = new Uint32Array(values.buffer);
  let size = 1;
  while (size < count * 2) size *= 2;
  const mask = size - 1;
  const table = new Int32Array(size).fill(-1);
  const canonical = new Int32Array(count).fill(-1);
  for (let i = 0; i < count; i++) {
    if (!Number.isFinite(values[3 * i]) || !Number.isFinite(values[3 * i + 1]) || !Number.isFinite(values[3 * i + 2]))
      continue;
    const x = bits[3 * i];
    const y = bits[3 * i + 1];
    const z = bits[3 * i + 2];
    let slot = (Math.imul(x, 73856093) ^ Math.imul(y, 19349663) ^ Math.imul(z, 83492791)) & mask;
    for (;;) {
      const j = table[slot];
      if (j < 0) {
        table[slot] = i;
        canonical[i] = i;
        break;
      }
      if (bits[3 * j] === x && bits[3 * j + 1] === y && bits[3 * j + 2] === z) {
        canonical[i] = j;
        break;
      }
      slot = (slot + 1) & mask;
    }
  }
  return canonical;
}

/**
 * Whether triangle a, b, c has no area: its cross product is zero up to float64 rounding, measured against its
 * longest side so the test means the same for a part in metres or in microns.
 */
function hasNoArea(p: Float32Array, a: number, b: number, c: number): boolean {
  const ux = p[3 * b] - p[3 * a];
  const uy = p[3 * b + 1] - p[3 * a + 1];
  const uz = p[3 * b + 2] - p[3 * a + 2];
  const vx = p[3 * c] - p[3 * a];
  const vy = p[3 * c + 1] - p[3 * a + 1];
  const vz = p[3 * c + 2] - p[3 * a + 2];
  const cx = uy * vz - uz * vy;
  const cy = uz * vx - ux * vz;
  const cz = ux * vy - uy * vx;
  const wx = vx - ux;
  const wy = vy - uy;
  const wz = vz - uz;
  const longest = Math.max(ux * ux + uy * uy + uz * uz, vx * vx + vy * vy + vz * vz, wx * wx + wy * wy + wz * wz);
  return Math.hypot(cx, cy, cz) <= 1e-12 * longest;
}
