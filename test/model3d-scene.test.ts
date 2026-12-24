import { join } from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import { type Camera, eyeOf, fitDistance, lookDirection, PRESETS, project, rayAt } from '../src/model3d/camera';
import { ModelError } from '../src/model3d/mesh';
import { buildPart, type Part } from '../src/model3d/part';
import { SNAPSHOT } from '../src/model3d/pick';
import { readModel } from '../src/model3d/read';
import {
  addFlag,
  COLOR_NAMES,
  editFlag,
  MAX_FLAG_TEXT,
  newScene,
  pan,
  parseColor,
  reconcile,
  removeFlag,
  resetView,
  type Scene,
  sceneSchema,
  select,
  setClip,
  setColor,
  setView,
  showsPart,
  zoom,
} from '../src/model3d/scene';
import { add, dot, scale, type Vec3 } from '../src/model3d/vec';

const fixture = (name: string) => join(__dirname, 'fixtures', 'model3d', name);
const ASPECT = SNAPSHOT.width / SNAPSHOT.height;
const FILE = { path: '/parts/cube.stl', size: 1234, mtimeMs: 1_700_000_000_000 };

const cam: Camera = { azimuth: 45, elevation: 35, distance: 5, target: [0.5, 0.5, 0.5], projection: 'perspective' };

let cube: Part;
beforeAll(async () => {
  cube = buildPart(await readModel(fixture('cube.stl')));
});

const near = (a: Vec3, b: Vec3, tolerance = 1e-9) => a.every((x, i) => Math.abs(x - b[i]) <= tolerance);

/** Freezes an object and everything in it, so a function that writes to its input throws in strict mode. */
function deepFreeze<T>(value: T): T {
  if (value && typeof value === 'object') {
    for (const v of Object.values(value)) deepFreeze(v);
    Object.freeze(value);
  }
  return value;
}

const CORNERS: Vec3[] = [0, 1].flatMap((x) => [0, 1].flatMap((y) => [0, 1].map((z) => [x, y, z] as Vec3)));

describe('camera', () => {
  it('front looks along +Y from −Y', () =>
    expect(eyeOf({ ...cam, azimuth: 0, elevation: 0, distance: 10, target: [0, 0, 0] })).toEqual([0, -10, 0]));

  it('names the presets by their angles', () => {
    expect(PRESETS.top).toEqual({ azimuth: 0, elevation: 90 });
    expect(PRESETS.iso).toEqual({ azimuth: 45, elevation: 35 });
    expect(near(lookDirection({ ...cam, ...PRESETS.right }), [-1, 0, 0])).toBe(true);
    expect(near(lookDirection({ ...cam, ...PRESETS.top }), [0, 0, -1])).toBe(true);
  });

  it('project then rayAt round-trips a point', () => {
    for (const projection of ['perspective', 'orthographic'] as const) {
      const c = { ...cam, projection };
      const p: Vec3 = [0.2, 0.9, 0.3];
      const at = project(c, ASPECT, p);
      const ray = rayAt(c, ASPECT, at.x, at.y);
      // The point lies on the ray: origin + t · direction for the t that reaches it.
      const t = dot([p[0] - ray.origin[0], p[1] - ray.origin[1], p[2] - ray.origin[2]], ray.direction);
      expect(near(add(ray.origin, scale(ray.direction, t)), p, 1e-9)).toBe(true);
    }
  });

  it('puts the target in the middle of the picture, y counting down', () => {
    const middle = project(cam, ASPECT, cam.target);
    expect(middle.x).toBeCloseTo(0.5, 12);
    expect(middle.y).toBeCloseTo(0.5, 12);
    expect(middle.depth).toBeCloseTo(cam.distance, 12);
    const above = project({ ...cam, ...PRESETS.front }, ASPECT, add(cam.target, [0, 0, 0.1]));
    expect(above.y).toBeLessThan(0.5);
  });

  it('fitDistance grows with the part and is the same for any view of a centred cube', () => {
    const bounds = { min: [0, 0, 0] as Vec3, max: [1, 1, 1] as Vec3 };
    const front = fitDistance({ ...cam, ...PRESETS.front }, ASPECT, bounds);
    expect(fitDistance(cam, ASPECT, bounds)).toBeCloseTo(front, 12);
    expect(fitDistance(cam, ASPECT, { min: [0, 0, 0], max: [2, 2, 2] })).toBeGreaterThan(front);
  });
});

describe('scene', () => {
  it('newScene fits the part: all 8 cube corners project inside 0–1', () => {
    const s = newScene(FILE, cube);
    expect(s.camera).toMatchObject({ ...PRESETS.iso, target: [0.5, 0.5, 0.5], projection: 'perspective' });
    for (const corner of CORNERS) {
      const p = project(s.camera, ASPECT, corner);
      expect(p.x).toBeGreaterThan(0);
      expect(p.x).toBeLessThan(1);
      expect(p.y).toBeGreaterThan(0);
      expect(p.y).toBeLessThan(1);
    }
    expect(s).toMatchObject({ file: FILE, selection: [], flags: [], nextFlagId: 1, colors: {}, numbers: 'none' });
    expect(sceneSchema.safeParse(s).success).toBe(true);
  });

  it('setView with a face looks straight at it', () => {
    const s = newScene(FILE, cube);
    for (const face of cube.faces) {
      const v = setView(s, {}, cube, face.name);
      expect(near(lookDirection(v.camera), scale(face.normal, -1), 1e-9)).toBe(true);
      expect(v.camera.target).toEqual(face.centre);
    }
  });

  it('setView takes a preset, or angles that it keeps in range', () => {
    const s = newScene(FILE, cube);
    expect(setView(s, { preset: 'top' }, cube).camera).toMatchObject({ azimuth: 0, elevation: 90 });
    expect(setView(s, { azimuth: 270, elevation: 120 }, cube).camera).toMatchObject({ azimuth: -90, elevation: 90 });
    // Angles left out are kept.
    expect(setView(s, { azimuth: 10 }, cube).camera).toMatchObject({ azimuth: 10, elevation: 35 });
  });

  it('zoom by a factor moves closer, fits a piece, or fits the part', () => {
    const s = newScene(FILE, cube);
    expect(zoom(s, cube, { factor: 2 }).camera.distance).toBeCloseTo(s.camera.distance / 2, 12);
    const onEdge = zoom(s, cube, { target: 'e1' });
    expect(onEdge.camera.target).toEqual(cube.edges[0].midpoint);
    expect(onEdge.camera.distance).toBeLessThan(s.camera.distance);
    expect(zoom(zoom(s, cube, { factor: 3 }), cube, {}).camera).toEqual(s.camera);
  });

  it('pan moves the target across the picture', () => {
    const s = setView(newScene(FILE, cube), { preset: 'front' }, cube);
    const right = pan(s, 'right', 0.5);
    expect(right.camera.target[0]).toBeGreaterThan(s.camera.target[0]);
    expect(right.camera.target[2]).toBeCloseTo(s.camera.target[2], 12);
    expect(pan(s, 'up', 0.5).camera.target[2]).toBeGreaterThan(s.camera.target[2]);
  });

  it('showsPart until the part is out of the picture, smaller than a pixel or magnified past use', () => {
    const s = setView(newScene(FILE, cube), { preset: 'front' }, cube);
    expect(showsPart(s, cube)).toBe(true);
    for (const direction of ['left', 'right', 'up', 'down'] as const) {
      expect(showsPart(pan(s, direction, 0.5), cube), direction).toBe(true);
      expect(showsPart(pan(s, direction, 2), cube), direction).toBe(false);
      // Close up, the same share of the picture is a small step across the part.
      expect(showsPart(pan(zoom(s, cube, { factor: 20 }), direction, 2), cube), direction).toBe(true);
    }
    expect(showsPart(zoom(s, cube, { factor: 0.01 }), cube)).toBe(true);
    expect(showsPart(zoom(s, cube, { factor: 0.0001 }), cube)).toBe(false);
    expect(showsPart(zoom(s, cube, { factor: 1000 }), cube)).toBe(true);
    expect(showsPart(zoom(s, cube, { factor: 100_000 }), cube)).toBe(false);
  });

  it('scene functions do not mutate their input', () => {
    const base = addFlag(select(setColor(newScene(FILE, cube), ['f1'], '#ff0000'), ['f2']), 'f1', 'hole').scene;
    const s = deepFreeze(structuredClone(base));
    const copy = structuredClone(s);
    setView(s, { preset: 'top' }, cube, 'f3');
    zoom(s, cube, { factor: 2 });
    zoom(s, cube, { target: 'f2' });
    pan(s, 'left', 0.2);
    setClip(s, { axis: 'z', position: 0.5, flip: false });
    setClip(s, undefined);
    setColor(s, ['f2'], '#00ff00');
    setColor(s, 'part', '#00ff00');
    setColor(s, ['f1'], undefined);
    select(s, ['f3']);
    addFlag(s, 'f2', 'x');
    editFlag(s, 1, 'y');
    removeFlag(s, 1);
    resetView(s, cube);
    reconcile(s, cube);
    expect(s).toEqual(copy);
  });

  it('addFlag numbers flags 1, 2, 3 and never reuses an id after removeFlag', () => {
    let s = newScene(FILE, cube);
    const ids: number[] = [];
    for (const target of ['f1', 'e2', 'v3']) {
      const r = addFlag(s, target, `on ${target}`);
      s = r.scene;
      ids.push(r.id);
    }
    expect(ids).toEqual([1, 2, 3]);
    s = removeFlag(s, 3);
    const again = addFlag(s, 'f1', 'again');
    expect(again.id).toBe(4);
    expect(again.scene.flags.map((f) => f.id)).toEqual([1, 2, 4]);
    expect(editFlag(again.scene, 2, 'changed').flags[1]).toEqual({ id: 2, target: 'e2', text: 'changed' });
    expect(() => editFlag(again.scene, 3, 'x')).toThrow(ModelError);
    expect(() => editFlag(again.scene, 3, 'x')).toThrow(/1, 2 and 4/);
    expect(() => removeFlag(again.scene, 9)).toThrow(ModelError);
  });

  it('addFlag cuts text to MAX_FLAG_TEXT and flattens newlines', () => {
    const s = newScene(FILE, cube);
    expect(addFlag(s, 'f1', 'first line\n  second\r\nthird').scene.flags[0].text).toBe('first line second third');
    const long = addFlag(s, 'f1', 'x'.repeat(500)).scene.flags[0].text;
    expect(long.length).toBe(MAX_FLAG_TEXT);
    expect(long.endsWith('…')).toBe(true);
    expect(() => addFlag(s, 'f1', '  \n ')).toThrow(ModelError);
  });

  it('setClip keeps the position between 0 and 1', () => {
    const s = newScene(FILE, cube);
    expect(setClip(s, { axis: 'x', position: 1.7, flip: true }).clip).toEqual({ axis: 'x', position: 1, flip: true });
    expect(setClip(setClip(s, { axis: 'x', position: 0.2, flip: false }), undefined).clip).toBeUndefined();
  });

  it('setColor colours pieces or the part, and undefined resets', () => {
    const s = newScene(FILE, cube);
    const red = setColor(s, ['f1', 'f2'], '#ff0000');
    expect(red.colors).toEqual({ f1: '#ff0000', f2: '#ff0000' });
    expect(setColor(red, ['f1'], undefined).colors).toEqual({ f2: '#ff0000' });
    expect(setColor(s, 'part', '#123456').partColor).toBe('#123456');
    expect(setColor(setColor(s, 'part', '#123456'), 'part', undefined).partColor).toBe(s.partColor);
  });

  it('parseColor reads names and hex, and nothing else', () => {
    expect(parseColor('red')).toBe(COLOR_NAMES.red);
    expect(parseColor('Grey')).toBe(parseColor('gray'));
    expect(parseColor(' Steel ')).toMatch(/^#[0-9a-f]{6}$/);
    expect(parseColor('#ABC')).toBe('#aabbcc');
    expect(parseColor('#12ab9F')).toBe('#12ab9f');
    expect(parseColor('12ab9f')).toBe('#12ab9f');
    expect(parseColor('chartreuse-ish')).toBeUndefined();
    expect(parseColor('#12345')).toBeUndefined();
  });

  it('resetView clears view, clip, colours and selection but keeps flags', () => {
    let s = newScene(FILE, cube);
    s = setView(s, { preset: 'top' }, cube);
    s = setClip(s, { axis: 'z', position: 0.3, flip: false });
    s = setColor(setColor(s, ['f1'], '#ff0000'), 'part', '#00ff00');
    s = select(s, ['f2']);
    s = addFlag(s, 'f1', 'keep me').scene;
    const r = resetView(s, cube);
    const fresh = newScene(FILE, cube);
    expect(r.camera).toEqual(fresh.camera);
    expect(r).toMatchObject({ colors: {}, partColor: fresh.partColor, selection: [], flags: s.flags, nextFlagId: 2 });
    expect(r.clip).toBeUndefined();
  });

  it('reconcile drops a flag on f7 when the part has 6 faces and says so', () => {
    let s = newScene(FILE, cube);
    s = { ...s, colors: { f2: '#ff0000', f9: '#00ff00' }, selection: ['f1', 'e40'] };
    s = {
      ...s,
      flags: [
        { id: 1, target: 'f7', text: 'gone' },
        { id: 2, target: 'f1', text: 'here' },
      ],
      nextFlagId: 3,
    };
    const r = reconcile(s, cube);
    expect(r.scene.flags).toEqual([{ id: 2, target: 'f1', text: 'here' }]);
    expect(r.scene.colors).toEqual({ f2: '#ff0000' });
    expect(r.scene.selection).toEqual(['f1']);
    expect(r.scene.nextFlagId).toBe(3);
    expect(r.dropped[0]).toContain('f7');
    expect(r.dropped.join(' ')).toMatch(/f9/);
    expect(r.dropped.join(' ')).toMatch(/e40/);
    expect(reconcile(r.scene, cube).dropped).toEqual([]);
  });

  it('sceneSchema refuses an unknown field', () => {
    const s = newScene(FILE, cube);
    expect(sceneSchema.safeParse({ ...s, extra: 1 }).success).toBe(false);
    expect(sceneSchema.safeParse({ ...s, camera: { ...s.camera, roll: 3 } }).success).toBe(false);
    expect(sceneSchema.safeParse({ ...s, colors: { f1: 'red' } }).success).toBe(false);
    expect(sceneSchema.safeParse({ ...s, file: { ...s.file, path: 'parts/cube.stl' } }).success).toBe(false);
    expect(sceneSchema.safeParse({ ...s, camera: { ...s.camera, distance: Number.NaN } }).success).toBe(false);
    expect(sceneSchema.safeParse(JSON.parse(JSON.stringify(s))).data).toEqual(s);
  });

  it('round-trips a scene with a clip, colours and flags through JSON', () => {
    let s: Scene = setClip(newScene(FILE, cube), { axis: 'y', position: 0.4, flip: true });
    s = addFlag(setColor(s, ['f3'], '#0000ff'), 'e1', 'edge').scene;
    expect(sceneSchema.parse(JSON.parse(JSON.stringify(s)))).toEqual(s);
  });
});
