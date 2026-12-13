import { checkTriangleCount, EXPORT_AGAIN, type Mesh, ModelError } from '../mesh';
import { parseNumber } from './numbers';

/**
 * Reads a Wavefront OBJ: `v` and `f` lines only (normals, texture coordinates, groups and materials don't change the
 * shape). Polygons are fanned into triangles, which is right for the convex faces exporters write. A face index may
 * be negative, counting back from the last vertex so far.
 */
export function readObj(bytes: Uint8Array, name: string): Mesh {
  // A line ending in a backslash continues on the next one.
  const lines = new TextDecoder()
    .decode(bytes)
    .replace(/\\\r?\n/g, ' ')
    .split(/\r?\n/);
  const positions: number[] = [];
  const triangles: number[] = [];
  /** Positive indices past the vertices read so far: legal if a later `v` line supplies them, checked at the end. */
  const forward: { index: number; line: number }[] = [];

  lines.forEach((text, i) => {
    const line = i + 1;
    const words = text.trim().split(/\s+/);
    if (words[0] === 'v') {
      for (let k = 1; k <= 3; k++) {
        const value = parseNumber(words[k]);
        if (value === undefined) {
          throw new ModelError(
            `${name} line ${line}: a vertex needs three numbers, and "${text.trim()}" doesn't have them. ${EXPORT_AGAIN}`,
          );
        }
        positions.push(value);
      }
      return;
    }
    if (words[0] !== 'f') return;
    const vertexCount = positions.length / 3;
    const corners = words.slice(1).map((word) => {
      const raw = Number.parseInt(word.split('/')[0], 10);
      if (!Number.isInteger(raw) || raw === 0) {
        throw new ModelError(`${name} line ${line}: "${word}" isn't a vertex number. ${EXPORT_AGAIN}`);
      }
      const index = raw < 0 ? vertexCount + raw : raw - 1;
      if (index < 0) {
        throw new ModelError(
          `${name} line ${line}: the face refers to vertex ${raw}, counting back from the last, but only ` +
            `${vertexCount} vertices come before it. ${EXPORT_AGAIN}`,
        );
      }
      if (index >= vertexCount) forward.push({ index, line });
      return index;
    });
    for (let k = 1; k + 1 < corners.length; k++) triangles.push(corners[0], corners[k], corners[k + 1]);
    checkTriangleCount(triangles.length / 3, name);
  });

  const vertexCount = positions.length / 3;
  const missing = forward.find((f) => f.index >= vertexCount);
  if (missing) {
    throw new ModelError(
      `${name} line ${missing.line}: the face refers to vertex ${missing.index + 1}, but the file has only ` +
        `${vertexCount} vertices. ${EXPORT_AGAIN}`,
    );
  }
  return { positions: Float32Array.from(positions), triangles: Uint32Array.from(triangles) };
}
