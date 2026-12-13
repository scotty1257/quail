import { join } from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import { project } from '../src/model3d/camera';
import { buildPart, type Part } from '../src/model3d/part';
import { pickAt, SNAPSHOT } from '../src/model3d/pick';
import { readModel } from '../src/model3d/read';
import { newScene, type Scene, setClip, setView } from '../src/model3d/scene';
import type { Vec3 } from '../src/model3d/vec';

const fixture = (name: string) => join(__dirname, 'fixtures', 'model3d', name);
const FILE = { path: '/parts/cube.stl', size: 1, mtimeMs: 1 };
const ASPECT = SNAPSHOT.width / SNAPSHOT.height;

let cube: Part;
let front: Scene;
beforeAll(async () => {
  cube = buildPart(await readModel(fixture('cube.stl')));
  front = setView(newScene(FILE, cube), { preset: 'front' }, cube);
});

/** The snapshot pixel a point lands on. */
const pixelOf = (s: Scene, p: Vec3) => {
  const at = project(s.camera, ASPECT, p);
  return { x: at.x * SNAPSHOT.width, y: at.y * SNAPSHOT.height };
};

/** The face whose normal is `n`. */
const faceFacing = (n: Vec3) => cube.faces.find((f) => f.normal.every((c, i) => Math.abs(c - n[i]) < 1e-9))!.name;

describe('pickAt', () => {
  it('pickAt the centre of a front view of the cube is the −Y face', () => {
    expect(pickAt(cube, front, SNAPSHOT.width / 2, SNAPSHOT.height / 2, 'face')).toBe(faceFacing([0, -1, 0]));
  });

  it('pickAt off the part is nothing', () => {
    expect(pickAt(cube, front, 2, 2, 'face')).toBeUndefined();
  });

  it('pickAt with a clip at 0.5 on y returns a face behind the cut', () => {
    // flip keeps the far side (y above the cut), so the front face is cut away and the ray reaches the back wall.
    const clipped = setClip(front, { axis: 'y', position: 0.5, flip: true });
    expect(pickAt(cube, clipped, SNAPSHOT.width / 2, SNAPSHOT.height / 2, 'face')).toBe(faceFacing([0, 1, 0]));
    // The other side kept: the front face is still in front.
    const kept = setClip(front, { axis: 'y', position: 0.5, flip: false });
    expect(pickAt(cube, kept, SNAPSHOT.width / 2, SNAPSHOT.height / 2, 'face')).toBe(faceFacing([0, -1, 0]));
  });

  it('pickAt edge within 12 px of a visible edge names it; a hidden edge is not picked', () => {
    const bottomFront = cube.edges.find((e) => e.midpoint.every((c, i) => c === [0.5, 0, 0][i]))!;
    const at = pixelOf(front, bottomFront.midpoint);
    expect(pickAt(cube, front, at.x, at.y - 8, 'edge')).toBe(bottomFront.name);
    expect(pickAt(cube, front, at.x, at.y - 40, 'edge')).toBeUndefined();
    // The bottom edge at the back lies behind the front face: right on it, nothing visible is within reach.
    const bottomBack = cube.edges.find((e) => e.midpoint.every((c, i) => c === [0.5, 1, 0][i]))!;
    const behind = pixelOf(front, bottomBack.midpoint);
    expect(pickAt(cube, front, behind.x, behind.y, 'edge')).not.toBe(bottomBack.name);
  });

  it('pickAt vertex names the visible corner near the point', () => {
    const corner = cube.vertices.find((v) => v.position.every((c, i) => c === [0, 0, 1][i]))!;
    const at = pixelOf(front, corner.position);
    expect(pickAt(cube, front, at.x + 5, at.y + 5, 'vertex')).toBe(corner.name);
    const hidden = cube.vertices.find((v) => v.position.every((c, i) => c === [0, 1, 1][i]))!;
    const back = pixelOf(front, hidden.position);
    expect(pickAt(cube, front, back.x, back.y, 'vertex')).not.toBe(hidden.name);
  });
});
