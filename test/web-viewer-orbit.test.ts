import { describe, expect, it } from 'vitest';
import { type Camera, eyeOf, project, viewProjection } from '../src/model3d/camera';
import {
  CameraSync,
  cameraMatrices,
  EchoSync,
  nextSelection,
  orbit,
  panBy,
  paneStretch,
  projectInPane,
  zoomBy,
} from '../web/src/viewer/orbit';

const CAMERA: Camera = { azimuth: 30, elevation: 20, distance: 10, target: [1, 2, 3], projection: 'perspective' };

/** Column-major 4×4 times a point, divided through: where it lands in clip space. */
function apply(m: ArrayLike<number>, p: readonly number[]): number[] {
  const out = [0, 1, 2, 3].map((r) => m[r] * p[0] + m[4 + r] * p[1] + m[8 + r] * p[2] + m[12 + r]);
  return out.slice(0, 3).map((v) => v / out[3]);
}

/** Column-major product a·b. */
function times(a: ArrayLike<number>, b: ArrayLike<number>): number[] {
  const out = new Array(16).fill(0);
  for (let c = 0; c < 4; c++)
    for (let r = 0; r < 4; r++) for (let k = 0; k < 4; k++) out[4 * c + r] += a[4 * k + r] * b[4 * c + k];
  return out;
}

describe('camera matrices for three', () => {
  for (const projection of ['perspective', 'orthographic'] as const)
    it(`give back the engine's view-projection exactly (${projection})`, () => {
      const c = { ...CAMERA, projection };
      const { world, projection: p, worldInverse } = cameraMatrices(c, 4 / 3);
      const vp = viewProjection(c, 4 / 3);
      const product = times(p, worldInverse);
      for (const [i, v] of product.entries()) expect(v).toBeCloseTo(vp[i], 5);
      // The camera sits at the engine's eye.
      expect([world[12], world[13], world[14]].map((v) => Number(v.toFixed(6)))).toEqual(
        eyeOf(c).map((v) => Number(v.toFixed(6))),
      );
      // A point lands where project() says.
      const point = [2, 1, 4];
      const at = project(c, 4 / 3, point as [number, number, number]);
      const ndc = apply(product, point);
      expect((ndc[0] + 1) / 2).toBeCloseTo(at.x, 5);
      expect((1 - ndc[1]) / 2).toBeCloseTo(at.y, 5);
    });
});

describe('a pane narrower than a snapshot', () => {
  it("shows the snapshot's full width, stretched above and below, and is the engine's projection at 4:3", () => {
    expect(paneStretch(4 / 3)).toBe(1);
    expect(paneStretch(2)).toBe(1);
    expect(paneStretch(2 / 3)).toBeCloseTo(2, 10);
    const p = [3, 1, 2] as const;
    const wide = project(CAMERA, 4 / 3, p);
    const narrow = projectInPane(CAMERA, 2 / 3, p);
    // Across: where it is in the snapshot. Down: half as far from the middle, the pane being twice as tall.
    expect(narrow.x).toBeCloseTo(wide.x, 10);
    expect(narrow.y - 0.5).toBeCloseTo((wide.y - 0.5) / 2, 10);
    expect(projectInPane(CAMERA, 4 / 3, p)).toEqual(wide);
  });

  it("three's matrices put a point where projectInPane says", () => {
    const aspect = 0.5;
    const { projection, worldInverse } = cameraMatrices(CAMERA, aspect);
    const p = [3, 1, 2] as const;
    const ndc = apply(times(projection, worldInverse), p);
    const at = projectInPane(CAMERA, aspect, p);
    expect((ndc[0] + 1) / 2).toBeCloseTo(at.x, 5);
    expect((1 - ndc[1]) / 2).toBeCloseTo(at.y, 5);
  });
});

describe('hand moves', () => {
  it('orbit turns azimuth with a sideways drag and elevation with an upward one, kept within ±90', () => {
    const turned = orbit(CAMERA, 100, 0);
    expect(turned.azimuth).not.toBe(CAMERA.azimuth);
    expect(turned.elevation).toBe(CAMERA.elevation);
    expect(orbit(CAMERA, 0, 10_000).elevation).toBe(90);
    expect(orbit(CAMERA, 0, -10_000).elevation).toBe(-90);
    expect(orbit(CAMERA, 2000, 0).azimuth).toBeGreaterThan(-180);
    expect(orbit(CAMERA, 2000, 0).azimuth).toBeLessThanOrEqual(180);
  });

  it('panBy moves the target so the part follows the pointer', () => {
    const aspect = 4 / 3;
    const moved = panBy(CAMERA, 50, 0, 400, aspect);
    const before = project(CAMERA, aspect, CAMERA.target);
    const after = project(moved, aspect, CAMERA.target);
    // The old target slid right by 50 px of a 400 px tall (533 px wide) pane.
    expect((after.x - before.x) * 400 * aspect).toBeCloseTo(50, 3);
    expect(after.y).toBeCloseTo(before.y, 6);
  });

  it('zoomBy brings the camera closer for a wheel turned forward, and never to zero', () => {
    expect(zoomBy(CAMERA, -100).distance).toBeLessThan(CAMERA.distance);
    expect(zoomBy(CAMERA, 100).distance).toBeGreaterThan(CAMERA.distance);
    expect(zoomBy(CAMERA, -1e9).distance).toBeGreaterThan(0);
  });
});

describe('following the engine camera', () => {
  const other: Camera = { ...CAMERA, azimuth: 90 };

  it('takes the engine camera when the owner is not moving it', () => {
    const sync = new CameraSync();
    expect(sync.fromEngine(other)).toEqual(other);
  });

  it('keeps the local camera while a drag is in progress, then takes a change made meanwhile', () => {
    const sync = new CameraSync();
    sync.dragStart();
    expect(sync.fromEngine(other)).toBeUndefined();
    expect(sync.dragEnd()).toEqual(other);
  });

  it('does not jump back to an older echo of its own while its newest camera is on the way', () => {
    const sync = new CameraSync();
    const first = { ...CAMERA, azimuth: 10 };
    const second = { ...CAMERA, azimuth: 20 };
    sync.sending(first);
    sync.sending(second);
    expect(sync.fromEngine(first)).toBeUndefined();
    expect(sync.sent(first)).toBeUndefined();
    expect(sync.fromEngine(second)).toBeUndefined();
    // Every send answered and the engine holds what was sent last: nothing to apply.
    expect(sync.sent(second)).toBeUndefined();
    // A later change (the model turned the view) is taken.
    expect(sync.fromEngine(other)).toEqual(other);
  });

  it('takes a camera the model set while its own was on the way, once that is answered', () => {
    const sync = new CameraSync();
    const mine = { ...CAMERA, azimuth: 10 };
    sync.sending(mine);
    expect(sync.fromEngine(mine)).toBeUndefined();
    expect(sync.fromEngine(other)).toBeUndefined();
    expect(sync.sent(mine)).toEqual(other);
  });
});

describe('click selection', () => {
  it('a click selects the piece, or clears on the background; a shift-click adds or takes out', () => {
    expect(nextSelection(['f1'], 'f2', false)).toEqual(['f2']);
    expect(nextSelection(['f1'], undefined, false)).toEqual([]);
    expect(nextSelection(['f1'], 'e2', true)).toEqual(['f1', 'e2']);
    expect(nextSelection(['f1', 'e2'], 'f1', true)).toEqual(['e2']);
    expect(nextSelection(['f1'], undefined, true)).toEqual(['f1']);
  });
});

describe('following the engine clip', () => {
  type Held = { clip: { axis: 'x' | 'y' | 'z'; position: number; flip: boolean } | null };
  const at = (position: number): Held => ({ clip: { axis: 'z', position, flip: false } });

  it('keeps the slider’s value while its sends are on the way, then takes the engine’s if the model changed it', () => {
    const sync = new EchoSync<Held>();
    sync.moved();
    sync.sending(at(0.3));
    sync.sending(at(0.6));
    expect(sync.fromEngine(at(0.3))).toBeUndefined();
    expect(sync.sent(at(0.3))).toBeUndefined();
    expect(sync.fromEngine({ clip: null })).toBeUndefined();
    expect(sync.sent(at(0.6))).toEqual({ clip: null });
  });

  it('takes the engine clip when nothing of its own is on the way', () => {
    expect(new EchoSync<Held>().fromEngine({ clip: null })).toEqual({ clip: null });
  });
});
