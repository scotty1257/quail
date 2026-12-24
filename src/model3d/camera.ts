import { add, cross, dot, normalize, scale, sub, type Vec3 } from './vec';

/**
 * Where the viewer looks from, as plain numbers a model can set and a saved session can hold: angles in degrees
 * around a target point, rather than a matrix. Z is up; azimuth 0, elevation 0 is the front view, looking along +Y.
 */
export interface Camera {
  /** Degrees around Z: 0 looks from −Y (front), 90 from +X (right), 180 from +Y (back), −90 from −X (left). */
  azimuth: number;
  /** Degrees above the XY plane: 90 looks straight down (top), −90 straight up (bottom). */
  elevation: number;
  /** From the eye to the target, in the part's units. */
  distance: number;
  target: Vec3;
  projection: 'perspective' | 'orthographic';
}

/** The named views, as the angles they stand for. */
export const PRESETS: Record<
  'front' | 'back' | 'left' | 'right' | 'top' | 'bottom' | 'iso',
  { azimuth: number; elevation: number }
> = {
  front: { azimuth: 0, elevation: 0 },
  back: { azimuth: 180, elevation: 0 },
  right: { azimuth: 90, elevation: 0 },
  left: { azimuth: -90, elevation: 0 },
  top: { azimuth: 0, elevation: 90 },
  bottom: { azimuth: 0, elevation: -90 },
  iso: { azimuth: 45, elevation: 35 },
};

/**
 * The vertical field of view in degrees. 35° is a normal lens: narrow enough that a part's straight edges don't
 * splay as they do at 60°, wide enough that perspective still says which end is near.
 */
export const FOV_DEGREES = 35;

const RADIANS = Math.PI / 180;

/** The camera's frame: `back` points from the target to the eye, `up` and `right` span the picture. */
interface Frame {
  eye: Vec3;
  back: Vec3;
  up: Vec3;
  right: Vec3;
}

/**
 * The camera's frame. `up` is the direction in which elevation grows, so it never lines up with the view, even
 * looking straight down: the top view then has +Y up on screen, as a drawing does.
 */
export function frameOf(c: Camera): Frame {
  const az = c.azimuth * RADIANS;
  const el = c.elevation * RADIANS;
  const back: Vec3 = [Math.sin(az) * Math.cos(el), -Math.cos(az) * Math.cos(el), Math.sin(el)];
  const up: Vec3 = [-Math.sin(az) * Math.sin(el), Math.cos(az) * Math.sin(el), Math.cos(el)];
  return { eye: add(c.target, scale(back, c.distance)), back, up, right: cross(up, back) };
}

/** target + distance · (sin az · cos el, −cos az · cos el, sin el), angles in degrees. */
export function eyeOf(c: Camera): Vec3 {
  return frameOf(c).eye;
}

/** The unit direction the camera looks in, from the eye towards the target. */
export function lookDirection(c: Camera): Vec3 {
  return scale(frameOf(c).back, -1);
}

/** Half the view's height at the target's distance, which also sets the orthographic view's size. */
export function halfHeight(c: Camera): number {
  return c.distance * Math.tan((FOV_DEGREES / 2) * RADIANS);
}

/**
 * The near and far planes. Near is a hundredth of the distance so a zoomed-in face isn't cut, far a hundred times it
 * so the whole part stays in front of it whatever the zoom.
 */
const NEAR_SHARE = 0.01;
const FAR_SHARE = 100;

/** The view-projection matrix for WebGL, column-major 4×4, for a picture `aspect` wide per unit of height. */
export function viewProjection(c: Camera, aspect: number): Float32Array {
  const { eye, back, up, right } = frameOf(c);
  const near = c.distance * NEAR_SHARE;
  const far = c.distance * FAR_SHARE;
  // The view matrix as rows: camera x, y, z from a world point.
  const view = [
    [right[0], right[1], right[2], -dot(right, eye)],
    [up[0], up[1], up[2], -dot(up, eye)],
    [back[0], back[1], back[2], -dot(back, eye)],
    [0, 0, 0, 1],
  ];
  const projection =
    c.projection === 'perspective' ? perspective(aspect, near, far) : orthographic(c, aspect, near, far);
  const out = new Float32Array(16);
  for (let row = 0; row < 4; row++)
    for (let col = 0; col < 4; col++) {
      let sum = 0;
      for (let k = 0; k < 4; k++) sum += projection[row][k] * view[k][col];
      out[col * 4 + row] = sum;
    }
  return out;
}

function perspective(aspect: number, near: number, far: number): number[][] {
  const f = 1 / Math.tan((FOV_DEGREES / 2) * RADIANS);
  return [
    [f / aspect, 0, 0, 0],
    [0, f, 0, 0],
    [0, 0, (far + near) / (near - far), (2 * far * near) / (near - far)],
    [0, 0, -1, 0],
  ];
}

function orthographic(c: Camera, aspect: number, near: number, far: number): number[][] {
  const h = halfHeight(c);
  return [
    [1 / (h * aspect), 0, 0, 0],
    [0, 1 / h, 0, 0],
    [0, 0, -2 / (far - near), -(far + near) / (far - near)],
    [0, 0, 0, 1],
  ];
}

/**
 * Where a point lands in the picture: x and y from 0 to 1 across and down it (y down, as pixels count), and its
 * depth in front of the eye along the view (negative behind the eye). Worked out in doubles, not through the
 * Float32Array matrix, so picking and the words the tool says are exact.
 */
export function project(c: Camera, aspect: number, p: Vec3): { x: number; y: number; depth: number } {
  const { eye, back, up, right } = frameOf(c);
  const v = sub(p, eye);
  const depth = -dot(v, back);
  const scaleAt = (c.projection === 'perspective' ? depth / c.distance : 1) * halfHeight(c);
  const ndcX = dot(v, right) / (scaleAt * aspect);
  const ndcY = dot(v, up) / scaleAt;
  return { x: (ndcX + 1) / 2, y: (1 - ndcY) / 2, depth };
}

/**
 * The ray through picture point (x, y), both 0–1 with y down: from the eye for a perspective view, from the eye's
 * plane for an orthographic one. `direction` is unit length.
 */
export function rayAt(c: Camera, aspect: number, x: number, y: number): { origin: Vec3; direction: Vec3 } {
  const { eye, back, up, right } = frameOf(c);
  const h = halfHeight(c);
  const across = (2 * x - 1) * h * aspect;
  const down = (1 - 2 * y) * h;
  const sideways = add(scale(right, across), scale(up, down));
  if (c.projection === 'orthographic') return { origin: add(eye, sideways), direction: scale(back, -1) };
  return { origin: eye, direction: normalize(add(scale(back, -c.distance), sideways)) };
}

/**
 * How far from its target the camera must be for the whole of `bounds` to fit the picture, with a small margin:
 * the bounding sphere about the target (its farthest corner) inside the narrower of the two fields of view.
 */
export function fitDistance(c: Camera, aspect: number, bounds: { min: Vec3; max: Vec3 }): number {
  const radius = Math.max(MIN_RADIUS, ...cornersOf(bounds).map((p) => Math.hypot(...sub(p, c.target))));
  const halfV = (FOV_DEGREES / 2) * RADIANS;
  const halfH = Math.atan(Math.tan(halfV) * aspect);
  const half = Math.min(halfV, halfH);
  const fit = c.projection === 'perspective' ? radius / Math.sin(half) : radius / Math.tan(half);
  return fit * FIT_MARGIN;
}

/** Room left around a fitted part, so its outline (and a flag's pin on it) doesn't touch the picture's edge. */
const FIT_MARGIN = 1.05;
/** A fit around a single point (a vertex) still needs a size; this stands in for none. */
const MIN_RADIUS = 1e-9;

function cornersOf(b: { min: Vec3; max: Vec3 }): Vec3[] {
  const out: Vec3[] = [];
  for (const x of [b.min[0], b.max[0]])
    for (const y of [b.min[1], b.max[1]]) for (const z of [b.min[2], b.max[2]]) out.push([x, y, z]);
  return out;
}
