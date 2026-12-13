import { type Camera, eyeOf, halfHeight, lookDirection, project, viewProjection } from '../../../src/model3d/camera';
import { SNAPSHOT } from '../../../src/model3d/pick';
import { add, cross, scale, type Vec3 } from '../../../src/model3d/vec';

/**
 * The camera maths of the pane that are not the engine's: three's matrices for the engine's camera, and the owner's
 * hand moves (orbit, pan, zoom) as changes to the engine's Camera, so what the pane sends back is plain numbers.
 */

const SNAPSHOT_ASPECT = SNAPSHOT.width / SNAPSHOT.height;

/**
 * How much taller than the camera's own view a picture `aspect` wide shows. The engine fits a part to the snapshot's
 * 4:3 frame; a pane narrower than that would cut the part's sides off, so it shows the snapshot's full width and more
 * above and below instead. 1 for a picture as wide as a snapshot or wider, which shows more at the sides.
 */
export function paneStretch(aspect: number): number {
  return aspect < SNAPSHOT_ASPECT ? SNAPSHOT_ASPECT / aspect : 1;
}

/**
 * Where a point lands in a picture `aspect` wide (x and y 0–1, y down, and its depth): the engine's `project`, with
 * the pane's stretch. At the snapshot's aspect it is `project` itself.
 */
export function projectInPane(c: Camera, aspect: number, p: Vec3): { x: number; y: number; depth: number } {
  const stretch = paneStretch(aspect);
  const at = project(c, aspect * stretch, p);
  return { ...at, y: 0.5 + (at.y - 0.5) / stretch };
}

/**
 * three's camera matrices for an engine camera: `world` places the camera (column-major), `worldInverse` is the view
 * matrix, and `projection` is chosen so projection · worldInverse is exactly the engine's viewProjection (with the
 * pane's stretch, see paneStretch; none at the snapshot's aspect). Picture and picking then cannot drift apart,
 * whatever three would have worked out for itself. `world`'s frame (right, up, back at the eye) gives three's lights
 * and normals a true view space.
 */
export function cameraMatrices(
  c: Camera,
  aspect: number,
): { world: Float64Array; worldInverse: Float64Array; projection: Float64Array } {
  const eye = eyeOf(c);
  const back = scale(lookDirection(c), -1);
  const az = (c.azimuth * Math.PI) / 180;
  const el = (c.elevation * Math.PI) / 180;
  // The direction elevation grows in, as the engine's frame has it: never along the view, even looking straight down.
  const up = [-Math.sin(az) * Math.sin(el), Math.cos(az) * Math.sin(el), Math.cos(el)] as const;
  const right = cross(up, back);
  const world = new Float64Array([...right, 0, ...up, 0, ...back, 0, ...eye, 1]);
  const dotEye = (v: readonly number[]) => v[0] * eye[0] + v[1] * eye[1] + v[2] * eye[2];
  // The inverse of a rotation and a move: the rotation's transpose, then the eye moved back.
  const worldInverse = new Float64Array([
    right[0],
    up[0],
    back[0],
    0,
    right[1],
    up[1],
    back[1],
    0,
    right[2],
    up[2],
    back[2],
    0,
    -dotEye(right),
    -dotEye(up),
    -dotEye(back),
    1,
  ]);
  const stretch = paneStretch(aspect);
  const squeeze = new Float64Array([1, 0, 0, 0, 0, 1 / stretch, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);
  return { world, worldInverse, projection: multiply(squeeze, multiply(viewProjection(c, aspect * stretch), world)) };
}

/** Column-major a·b. */
function multiply(a: ArrayLike<number>, b: ArrayLike<number>): Float64Array {
  const out = new Float64Array(16);
  for (let col = 0; col < 4; col++)
    for (let row = 0; row < 4; row++) {
      let sum = 0;
      for (let k = 0; k < 4; k++) sum += a[4 * k + row] * b[4 * col + k];
      out[4 * col + row] = sum;
    }
  return out;
}

/** Degrees the view turns per pixel dragged: a drag across a 900 px pane turns it most of the way round. */
const DEGREES_PER_PIXEL = 0.4;

/** An angle as -180 (exclusive) to 180. */
function wrap(a: number): number {
  const w = ((((a + 180) % 360) + 360) % 360) - 180;
  return w === -180 ? 180 : w;
}

/** The camera turned by a drag of (dx, dy) pixels: right spins the part right, up tips it towards the viewer. */
export function orbit(c: Camera, dx: number, dy: number): Camera {
  return {
    ...c,
    azimuth: wrap(c.azimuth - dx * DEGREES_PER_PIXEL),
    elevation: Math.min(90, Math.max(-90, c.elevation + dy * DEGREES_PER_PIXEL)),
  };
}

/**
 * The camera moved sideways so the point under the pointer follows it, by (dx, dy) pixels in a pane `height` pixels
 * tall and `aspect` wide: the target slides the other way by the same share of the view at the target's distance.
 */
export function panBy(c: Camera, dx: number, dy: number, height: number, aspect: number): Camera {
  const back = scale(lookDirection(c), -1);
  const az = (c.azimuth * Math.PI) / 180;
  const el = (c.elevation * Math.PI) / 180;
  const up = [-Math.sin(az) * Math.sin(el), Math.cos(az) * Math.sin(el), Math.cos(el)] as const;
  const right = cross(up, back);
  const perPixel = (2 * halfHeight(c) * paneStretch(aspect)) / height;
  const move = add(scale(right, -dx * perPixel), scale(up, dy * perPixel));
  return { ...c, target: add(c.target, move) };
}

/** How fast the wheel zooms: a notch of 100 changes the distance by about a tenth. */
const ZOOM_PER_DELTA = 0.001;

/** The camera after the wheel turned by `deltaY` (negative is forward, closer). */
export function zoomBy(c: Camera, deltaY: number): Camera {
  const factor = Math.exp(Math.max(-5, Math.min(5, deltaY * ZOOM_PER_DELTA)));
  return { ...c, distance: Math.max(c.distance * factor, Number.MIN_VALUE) };
}

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

/**
 * Decides when the pane takes the engine's value of something the owner also sets by hand (the camera, the clip).
 * Every value the pane sends comes back as a viewer.scene, and while the owner drags, or a value is waiting to be sent
 * or answered, those echoes are older than what the pane shows: taking one would make it jump back. So the local
 * value wins until the pane is idle; then the engine's latest is taken if it differs from the last one the pane sent
 * (the model changed it meanwhile). Values are compared as JSON.
 */
export class EchoSync<T> {
  private dragging = false;
  private waiting = false;
  private inFlight = 0;
  private lastSent?: T;
  /** The engine's newest value that was not taken. */
  private held?: T;

  private get idle(): boolean {
    return !this.dragging && !this.waiting && this.inFlight === 0;
  }

  /** The engine's value arrived: what to show now, or undefined to keep the local one. */
  fromEngine(c: T): T | undefined {
    if (this.idle) {
      this.held = undefined;
      return c;
    }
    this.held = c;
    return undefined;
  }

  dragStart(): void {
    this.dragging = true;
  }

  /** The pointer came up: the engine's value to take now, if one came in and the owner changed nothing. */
  dragEnd(): T | undefined {
    this.dragging = false;
    return this.settle();
  }

  /** The owner changed the value: anything the engine said before is older than this, and a send is now due. */
  moved(): void {
    this.held = undefined;
    this.waiting = true;
  }

  /** The debounced value goes out. */
  sending(c: T): void {
    this.waiting = false;
    this.inFlight += 1;
    this.lastSent = c;
  }

  /** The engine answered a sent value (or the send failed). */
  sent(_c: T): T | undefined {
    this.inFlight = Math.max(0, this.inFlight - 1);
    return this.settle();
  }

  private settle(): T | undefined {
    if (!this.idle || !this.held) return undefined;
    const take = same(this.held, this.lastSent) ? undefined : this.held;
    this.held = undefined;
    return take;
  }
}

/** EchoSync for the camera: the owner's orbit, pan and zoom against the engine's view. */
export class CameraSync extends EchoSync<Camera> {}

/**
 * The selection after a click on `piece` (undefined: the background): a plain click makes it the selection, or clears
 * it on the background; a shift-click adds it, or takes it out if it was in.
 */
export function nextSelection(now: string[], piece: string | undefined, add: boolean): string[] {
  if (!add) return piece ? [piece] : [];
  if (!piece) return now;
  return now.includes(piece) ? now.filter((n) => n !== piece) : [...now, piece];
}
