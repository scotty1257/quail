import { join } from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import { project } from '../src/model3d/camera';
import { buildPart } from '../src/model3d/part';
import { SNAPSHOT } from '../src/model3d/pick';
import { readModel } from '../src/model3d/read';
import { newScene, type Scene } from '../src/model3d/scene';
import { dot } from '../src/model3d/vec';
import { decodePart, encodePart, type WirePart } from '../src/model3d/wire';
import {
  capturePointScale,
  drawList,
  faceOutline,
  idKinds,
  labelsOnScreen,
  meshBuffers,
} from '../web/src/viewer/drawlist';

const fixture = (name: string) => join(__dirname, 'fixtures', 'model3d', name);
const FILE = { path: '/parts/plate-hole.stl', size: 1, mtimeMs: 1 };

let part: WirePart;
let scene: Scene;
let cube: WirePart;
beforeAll(async () => {
  const built = buildPart(await readModel(fixture('plate-hole.stl')));
  part = decodePart(encodePart(built, 'plate'));
  scene = newScene(FILE, built);
  cube = decodePart(encodePart(buildPart(await readModel(fixture('cube.stl'))), 'cube'));
});

const rgbOf = (colors: Float32Array, face: number) => [...colors.subarray(3 * face, 3 * face + 3)];

describe('the draw list', () => {
  it('drawList colours f2 red over the part colour and highlights the selection', () => {
    const list = drawList({ ...scene, partColor: '#000080', colors: { f2: '#ff0000' }, selection: ['f1', 'e3'] }, part);
    expect(list.faceColors.length).toBe(3 * part.faces.length);
    expect(rgbOf(list.faceColors, 1)).toEqual([1, 0, 0]);
    expect(rgbOf(list.faceColors, 0)).toEqual([0, 0, 128 / 255].map(Math.fround));
    expect(rgbOf(list.faceColors, 2)).toEqual([0, 0, 128 / 255].map(Math.fround));
    expect(list.highlighted).toEqual(['f1', 'e3']);
  });

  it('drawList ignores a colour on a piece the part does not have', () => {
    const list = drawList({ ...scene, colors: { f9999: '#ff0000' } }, part);
    expect(list.faceColors.length).toBe(3 * part.faces.length);
  });

  it('drawList turns clip y at 0.5 into a plane through the middle of the bounds', () => {
    const { min, max } = part.bounds;
    const middle = (min[1] + max[1]) / 2;
    const below = drawList({ ...scene, clip: { axis: 'y', position: 0.5, flip: false } }, part).clip;
    expect(below).toBeDefined();
    const side = (p: [number, number, number]) => dot(below!.normal, p) + below!.constant;
    expect(side([0, middle, 0])).toBeCloseTo(0, 5);
    // Kept (positive, as three's clipping planes keep) below the cut; cut away above it.
    expect(side([0, min[1], 0])).toBeGreaterThan(0);
    expect(side([0, max[1], 0])).toBeLessThan(0);
    const above = drawList({ ...scene, clip: { axis: 'y', position: 0.5, flip: true } }, part).clip!;
    expect(dot(above.normal, [0, max[1], 0]) + above.constant).toBeGreaterThan(0);
    expect(drawList(scene, part).clip).toBeUndefined();
  });

  it('drawList labels only the kind scene.numbers asks for', () => {
    expect(drawList({ ...scene, numbers: 'none' }, part).labels).toEqual([]);
    const faces = drawList({ ...scene, numbers: 'faces' }, part).labels;
    expect(faces.map((l) => l.name)).toEqual(part.faces.map((f) => f.name));
    expect(faces[0].at).toEqual(part.faces[0].centre);
    const vertices = drawList({ ...scene, numbers: 'vertices' }, part).labels;
    expect(vertices.map((l) => l.name)).toEqual(part.vertices.map((v) => v.name));
    const edges = drawList({ ...scene, numbers: 'edges' }, part).labels;
    expect(edges.map((l) => l.name)).toEqual(part.edges.map((e) => e.name));
  });

  it("puts an edge's label at the middle of its length", () => {
    // A cube's edges are straight: the middle by length is halfway between the ends.
    const edges = drawList({ ...scene, numbers: 'edges' }, cube).labels;
    const first = cube.edges[0].points;
    const n = first.length / 3;
    const ends = [0, 1, 2].map((k) => (first[k] + first[3 * (n - 1) + k]) / 2);
    for (const [k, v] of edges[0].at.entries()) expect(v).toBeCloseTo(ends[k], 5);
  });
});

describe('labels on screen', () => {
  it('keeps only visible pieces and places them where the engine projects them', () => {
    const labels = drawList({ ...scene, numbers: 'faces' }, part).labels;
    const aspect = SNAPSHOT.width / SNAPSHOT.height;
    const shown = labelsOnScreen(labels, new Set(['f1']), scene.camera, aspect);
    expect(shown.map((l) => l.name)).toEqual(['f1']);
    const at = project(scene.camera, aspect, labels[0].at);
    expect(shown[0]).toEqual({ name: 'f1', x: at.x, y: at.y });
  });

  it('leaves out a piece behind the eye', () => {
    const behind = { ...scene.camera, distance: 0.001, target: [0, 0, -1e6] as const };
    const labels = [{ name: 'f1', at: [0, 0, 0] as const }];
    expect(labelsOnScreen(labels, new Set(['f1']), behind, 1)).toEqual([]);
  });
});

describe('mesh buffers', () => {
  it('splits vertices per face so each face shades on its own, and keeps every triangle', () => {
    const b = meshBuffers(cube);
    expect(b.index.length).toBe(cube.triangles.length);
    // A cube's 8 corners each sit on 3 faces: 24 vertices once split.
    expect(b.positions.length / 3).toBe(24);
    expect(b.faceOf.length).toBe(24);
    // Every vertex of a flat face has that face's normal, of length 1.
    for (let v = 0; v < 24; v++) {
      const n = [b.normals[3 * v], b.normals[3 * v + 1], b.normals[3 * v + 2]];
      expect(Math.hypot(...n)).toBeCloseTo(1, 5);
      expect(n.filter((c) => Math.abs(c) > 0.999)).toHaveLength(1);
    }
  });

  it("each triangle's corners carry its own face", () => {
    const b = meshBuffers(part);
    for (let t = 0; t < part.faceOfTriangle.length; t++)
      for (let k = 0; k < 3; k++) expect(b.faceOf[b.index[3 * t + k]]).toBe(part.faceOfTriangle[t]);
  });
});

describe('face outline', () => {
  it("is a cube face's four sides", () => {
    const segments = faceOutline(cube, 0);
    // Two points of three numbers per side.
    expect(segments.length).toBe(4 * 6);
  });
});

describe('what the id pass draws', () => {
  it('always faces, and the numbered kind when that is edges or vertices', () => {
    expect(idKinds('none')).toEqual(['face']);
    expect(idKinds('faces')).toEqual(['face']);
    expect(idKinds('edges')).toEqual(['face', 'edge']);
    expect(idKinds('vertices')).toEqual(['face', 'vertex']);
  });

  it('adds the kinds of flagged pieces, so a flag on an edge or vertex can be seen or found hidden', () => {
    expect(idKinds('none', ['f2'])).toEqual(['face']);
    expect(idKinds('faces', ['e3'])).toEqual(['face', 'edge']);
    expect(idKinds('none', ['v1', 'e3'])).toEqual(['face', 'edge', 'vertex']);
    expect(idKinds('edges', ['e3'])).toEqual(['face', 'edge']);
  });
});

describe('flags in the draw list', () => {
  it("gives each flag its piece's own point and leaves out flags on pieces the part lacks", () => {
    const flags = [
      { id: 1, target: 'f1', text: 'top' },
      { id: 2, target: 'e2', text: 'edge' },
      { id: 3, target: 'v3', text: 'corner' },
      { id: 4, target: 'f9999', text: 'gone' },
    ];
    const list = drawList({ ...scene, flags }, part);
    expect(list.flags.map((f) => f.id)).toEqual([1, 2, 3]);
    expect(list.flags[0]).toEqual({ id: 1, target: 'f1', text: 'top', at: part.faces[0].centre });
    expect(list.flags[2].at).toEqual(part.vertices[2].position);
    const edgeLabels = drawList({ ...scene, numbers: 'edges' }, part).labels;
    expect(list.flags[1].at).toEqual(edgeLabels[1].at);
  });
});

describe('points in a capture', () => {
  it('undo the display pixel ratio three applies, so a vertex is the same size in every snapshot', () => {
    for (const ratio of [1, 2, 3]) expect(7 * capturePointScale(ratio) * ratio).toBeCloseTo(7, 9);
    expect(capturePointScale(0)).toBe(1);
  });
});
