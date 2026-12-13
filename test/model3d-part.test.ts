import { join } from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import { EXPORT_AGAIN, type Mesh, ModelError } from '../src/model3d/mesh';
import {
  buildPart,
  describePart,
  describePiece,
  type Edge,
  isLoop,
  kindOf,
  type Part,
  parseTargets,
  pieceOf,
} from '../src/model3d/part';
import { readModel } from '../src/model3d/read';
import type { Vec3 } from '../src/model3d/vec';

const fixture = (name: string) => join(__dirname, 'fixtures', 'model3d', name);

/** Whether two points have the same coordinates. */
const samePoint = (a: Vec3, b: Vec3) => a.every((x, i) => x === b[i]);

/** Whether an edge is a closed loop: its first and last points are the same point (equal by value). */
const isClosed = (e: Edge) => e.points.length > 2 && samePoint(e.points[0], e.points.at(-1)!);

let cube: Mesh;
let plate: Mesh;
let p: Part;
beforeAll(async () => {
  cube = await readModel(fixture('cube.stl'));
  plate = await readModel(fixture('plate-hole.stl'));
  p = buildPart(cube);
});

describe('buildPart', () => {
  it('a cube has 6 plane faces, 12 edges and 8 vertices', () => {
    expect([p.faces.length, p.edges.length, p.vertices.length]).toEqual([6, 12, 8]);
    expect(p.faces.every((f) => f.kind === 'plane' && Math.abs(f.area - 1) < 1e-6)).toBe(true);
    expect(p.edges.every((e) => e.faces.length === 2 && Math.abs(e.length - 1) < 1e-6)).toBe(true);
    expect(p.faces.map((f) => f.name)).toEqual(['f1', 'f2', 'f3', 'f4', 'f5', 'f6']);
    expect(p.bounds).toEqual({ min: [0, 0, 0], max: [1, 1, 1] });
  });

  it('gives each cube face its centre and outward normal, and each edge its midpoint and the faces it parts', () => {
    // The fixture's first two triangles are the bottom (z = 0), the next two the top.
    expect(p.faces[0].centre).toEqual([0.5, 0.5, 0]);
    expect(p.faces[0].normal).toEqual([0, 0, -1]);
    expect(p.faces[1].normal).toEqual([0, 0, 1]);
    const bottomFront = p.edges.find((e) => e.faces.join() === 'f1,f3');
    expect(bottomFront?.midpoint).toEqual([0.5, 0, 0]);
    expect(p.vertices[0].position).toEqual([0, 0, 0]);
  });

  it('numbers edges by their lower face, then their higher face', () => {
    const order = p.edges.map((e) => e.faces.map((f) => Number(f.slice(1))));
    const sorted = [...order].sort((a, b) => a[0] - b[0] || a[1] - b[1]);
    expect(order).toEqual(sorted);
    expect(p.edges.map((e) => e.name)).toEqual(Array.from({ length: 12 }, (_, i) => `e${i + 1}`));
  });

  it('a holed plate has 7 faces, and the hole is one curved face with two closed rim edges', () => {
    const part = buildPart(plate);
    expect(part.faces.length).toBe(7);
    const curved = part.faces.filter((f) => f.kind !== 'plane');
    expect(curved.length).toBe(1);
    expect(curved[0].area).toBeCloseTo(2 * Math.PI * 5 * 5, -1);
    const rims = part.edges.filter(isClosed);
    expect(rims.length).toBe(2);
    expect(rims.every((e) => e.faces.includes(curved[0].name) && e.points.length === 33)).toBe(true);
    expect([part.edges.length, part.vertices.length]).toEqual([14, 8]);
    expect(part.bounds).toEqual({ min: [-20, -10, 0], max: [20, 10, 5] });
  });

  it('isLoop tells a closed edge, whose last point is the very same array as its first', () => {
    const part = buildPart(plate);
    const loops = part.edges.filter(isLoop);
    expect(loops.length).toBe(2);
    expect(loops.every((e) => e.points[0] === e.points.at(-1))).toBe(true);
    expect(part.edges.filter((e) => !isLoop(e)).every((e) => !isClosed(e))).toBe(true);
    expect(p.edges.some(isLoop)).toBe(false);
  });

  it("puts a closed rim's midpoint on the rim, half way round, not at the hole's centre", () => {
    const rim = buildPart(plate).edges.find(isClosed)!;
    expect(Math.hypot(rim.midpoint[0], rim.midpoint[1])).toBeCloseTo(5, 0);
    expect(rim.length).toBeCloseTo(2 * Math.PI * 5, 0);
  });

  it('numbers the same file the same way twice', async () => {
    const first = buildPart(await readModel(fixture('plate-hole.stl')));
    const second = buildPart(await readModel(fixture('plate-hole.stl')));
    const summary = (part: Part) => ({
      faces: part.faces.map((f) => [f.name, f.centre, f.kind]),
      edges: part.edges.map((e) => [e.name, e.faces, e.midpoint]),
      vertices: part.vertices.map((v) => [v.name, v.position]),
    });
    expect(summary(second)).toEqual(summary(first));
  });

  it('uses cadFace when the mesh has one', () => {
    const square = {
      positions: new Float32Array([0, 0, 0, 1, 0, 0, 1, 1, 0, 0, 1, 0]),
      triangles: new Uint32Array([0, 1, 2, 0, 2, 3]),
    };
    expect(buildPart(square).faces.length).toBe(1);
    const part = buildPart({ ...square, cadFace: new Uint32Array([4, 9]) });
    expect(part.faces.length).toBe(2);
    expect(Array.from(part.faceOfTriangle)).toEqual([0, 1]);
    // The diagonal parts the two faces; the outer sides each bound one.
    expect(part.edges.find((e) => e.faces.length === 2)?.points).toEqual([
      [0, 0, 0],
      [1, 1, 0],
    ]);
  });

  it('survives zero-area triangles, an edge shared by three triangles and NaN vertices', () => {
    const positions = new Float32Array([
      0,
      0,
      0,
      1,
      0,
      0,
      0,
      1,
      0,
      0,
      -1,
      0,
      0,
      0,
      1, // a fan of three triangles on the edge 0–1
      2,
      0,
      0, // collinear with 0 and 1
      Number.NaN,
      0,
      0,
      0,
      0,
      0, // a duplicate of vertex 0
    ]);
    const triangles = new Uint32Array([0, 1, 2, 1, 0, 3, 7, 1, 4, 0, 1, 5, 6, 1, 2, 0, 0, 2]);
    const started = performance.now();
    const part = buildPart({ positions, triangles });
    expect(performance.now() - started).toBeLessThan(1000);
    expect(part.mesh.triangles.length / 3).toBe(3);
    expect(part.faces.length).toBeGreaterThan(0);
    const shared = part.edges.filter((e) => e.faces.length === 3);
    expect(shared.length).toBe(1);
  });

  it('refuses a mesh with nothing left to draw once dirty triangles are dropped', () => {
    const mesh = { positions: new Float32Array([0, 0, 0, 1, 0, 0, 2, 0, 0]), triangles: new Uint32Array([0, 1, 2]) };
    expect(() => buildPart(mesh)).toThrow(ModelError);
    expect(() => buildPart(mesh)).toThrow(EXPORT_AGAIN);
  });

  it('keeps units the file stated', () => {
    expect(buildPart({ ...cube, units: 'mm' }).units).toBe('mm');
    expect(p.units).toBeUndefined();
  });
});

describe('piece names', () => {
  it('pieceOf finds pieces by name, and nothing for a name that is not there', () => {
    expect(pieceOf(p, 'f6')).toBe(p.faces[5]);
    expect(pieceOf(p, 'e1')).toBe(p.edges[0]);
    expect(pieceOf(p, 'v8')).toBe(p.vertices[7]);
    expect([pieceOf(p, 'f7'), pieceOf(p, 'f0'), pieceOf(p, 'x1'), pieceOf(p, 'f01'), pieceOf(p, '')]).toEqual([
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
    ]);
  });

  it('kindOf reads the letter', () => {
    expect([kindOf('f3'), kindOf('e12'), kindOf('v1'), kindOf('q1'), kindOf('f'), kindOf('face')]).toEqual([
      'face',
      'edge',
      'vertex',
      undefined,
      undefined,
      undefined,
    ]);
  });

  it('parseTargets reads "f1, F2 face 3"', () => expect(parseTargets(p, 'f1, F2 face 3')).toEqual(['f1', 'f2', 'f3']));

  it('parseTargets reads words, "and", and drops repeats', () => {
    expect(parseTargets(p, 'edge 4 and vertex 2, f1 f1')).toEqual(['e4', 'v2', 'f1']);
  });

  it('parseTargets names the range for f9999', () => expect(() => parseTargets(p, 'f9999')).toThrow(/f1 to f6/));

  it('parseTargets refuses words that are not pieces, and an empty target, naming the ranges', () => {
    expect(() => parseTargets(p, 'face twelve')).toThrow(ModelError);
    expect(() => parseTargets(p, 'face twelve')).toThrow(/f1 to f6.*e1 to e12.*v1 to v8/);
    expect(() => parseTargets(p, '  ')).toThrow(/f1 to f6/);
  });

  it('says what to do next for a piece that is not there, whether or not the part has that kind', () => {
    expect(() => parseTargets(p, 'f9999')).toThrow(/f1 to f6\. Name one of those\.$/);
    expect(() => describePiece(p, 'e40')).toThrow(/e1 to e12\. Name one of those\.$/);
    const triangle = buildPart({
      positions: new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]),
      triangles: new Uint32Array([0, 1, 2]),
    });
    expect(() => parseTargets(triangle, 'v1')).toThrow(/no vertices\. Name a face or an edge instead\.$/);
  });

  it('parseTargets says when a part has none of a kind', () => {
    const triangle = buildPart({
      positions: new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]),
      triangles: new Uint32Array([0, 1, 2]),
    });
    expect(triangle.vertices.length).toBe(0);
    expect(() => parseTargets(triangle, 'v1')).toThrow(/no vertices/);
  });
});

describe('describing', () => {
  it('describePart gives size and counts', () => {
    const text = describePart(p);
    for (const part of ['1 × 1 × 1', '6 faces', '12 edges', '8 vertices', 'f1']) expect(text).toContain(part);
  });

  it('describePart names the units only when the file stated them, and lists the five largest faces', () => {
    const plain = describePart(buildPart(plate));
    expect(plain).toContain('40 × 20 × 5');
    expect(plain).not.toContain('mm');
    expect(plain.match(/\bf\d+\b/g)?.length).toBe(5);
    expect(describePart(buildPart({ ...plate, units: 'mm' }))).toContain('40 × 20 × 5 mm');
  });

  it('describePiece gives a face, an edge and a vertex their facts', () => {
    expect(describePiece(p, 'f2')).toMatch(/f2.*plane.*area 1\b.*\+z/);
    expect(describePiece(p, 'e1')).toMatch(/e1.*f1 and f\d.*length 1\b/);
    expect(describePiece(p, 'v1')).toMatch(/v1.*\(0, 0, 0\).*e\d+, e\d+ and e\d+/);
  });

  it('describePiece names a closed rim as a loop', () => {
    const part = buildPart(plate);
    const rim = part.edges.find(isClosed)!;
    expect(describePiece(part, rim.name)).toMatch(/closed loop/);
  });

  it('describePiece refuses a piece that is not there, naming the range', () => {
    expect(() => describePiece(p, 'e40')).toThrow(/e1 to e12/);
  });
});
