import { join } from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import { buildPart, type Part } from '../src/model3d/part';
import { readModel } from '../src/model3d/read';
import { decodePart, encodedPartBytes, encodePart } from '../src/model3d/wire';

const fixture = (name: string) => join(__dirname, 'fixtures', 'model3d', name);

let cube: Part;
let plate: Part;
beforeAll(async () => {
  cube = buildPart(await readModel(fixture('cube.stl')));
  plate = buildPart(await readModel(fixture('plate-hole.stl')));
});

describe('the binary part message', () => {
  it('decodePart(encodePart(cube)) keeps positions, triangles, faces, edges and vertices', () => {
    for (const part of [cube, plate]) {
      const bytes = encodePart(part, 'mesh-1');
      expect(bytes.byteLength).toBe(encodedPartBytes(part, 'mesh-1'));
      const wire = decodePart(bytes);
      expect(wire.meshId).toBe('mesh-1');
      expect([...wire.positions]).toEqual([...part.mesh.positions]);
      expect([...wire.triangles]).toEqual([...part.mesh.triangles]);
      expect([...wire.faceOfTriangle]).toEqual([...part.faceOfTriangle]);
      expect(wire.faces).toEqual(part.faces.map((f) => ({ name: f.name, centre: f32(f.centre) })));
      expect(wire.edges.map((e) => e.name)).toEqual(part.edges.map((e) => e.name));
      expect(wire.edges.map((e) => [...e.points])).toEqual(part.edges.map((e) => e.points.flatMap(f32)));
      expect(wire.vertices).toEqual(part.vertices.map((v) => ({ name: v.name, position: f32(v.position) })));
      expect(wire.bounds).toEqual({ min: f32(part.bounds.min), max: f32(part.bounds.max) });
    }
  });

  it('decodes from a view that does not start at the beginning of its buffer', () => {
    const bytes = encodePart(cube, 'm');
    const padded = new Uint8Array(bytes.byteLength + 3);
    padded.set(bytes, 3);
    expect(decodePart(padded.subarray(3)).triangles.length).toBe(cube.mesh.triangles.length);
  });

  it('decodePart throws on a truncated message', () => {
    const bytes = encodePart(cube, 'm');
    expect(() => decodePart(bytes.subarray(0, bytes.byteLength - 4))).toThrow(/length/);
    expect(() => decodePart(bytes.subarray(0, 10))).toThrow();
    expect(() => decodePart(new Uint8Array(0))).toThrow();
  });

  it('decodePart throws on a bad magic number, extra bytes or an index past the end', () => {
    const bytes = encodePart(cube, 'm');
    const wrongMagic = bytes.slice();
    wrongMagic[0] = 0;
    expect(() => decodePart(wrongMagic)).toThrow(/not a quail part/);
    const longer = new Uint8Array(bytes.byteLength + 4);
    longer.set(bytes);
    expect(() => decodePart(longer)).toThrow(/length/);
    // The first triangle index sits right after the positions; point it past the last vertex.
    const wire = decodePart(bytes);
    const at = bytes.byteLength - trailingBytes(cube) - wire.triangles.byteLength - wire.faceOfTriangle.byteLength;
    const badIndex = bytes.slice();
    new DataView(badIndex.buffer).setUint32(at, 1_000_000, true);
    expect(() => decodePart(badIndex)).toThrow(/vertex/);
  });
});

/** A coordinate as it survives a Float32Array. */
const f32 = (v: readonly number[]) => [...Float32Array.from(v)];

/** The bytes after faceOfTriangle: face centres, edge point counts and points, vertex positions. */
function trailingBytes(part: Part): number {
  const edgePoints = part.edges.reduce((n, e) => n + e.points.length, 0);
  return 12 * part.faces.length + 4 * part.edges.length + 12 * edgePoints + 12 * part.vertices.length;
}
