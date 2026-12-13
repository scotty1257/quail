import { project, rayAt } from './camera';
import type { Part, PieceKind } from './part';
import type { Scene } from './scene';
import { cross, distance, dot, lerp, sub, type Vec3 } from './vec';

/**
 * The size of every snapshot, in pixels. Fixed, so a picture and the pixel points a model names in it never depend
 * on the size of anyone's window; 4:3 suits most parts seen from the iso view.
 */
export const SNAPSHOT = { width: 1024, height: 768 } as const;

/** How near the point an edge or vertex must be, in snapshot pixels: about a fingertip's slack at that size. */
const PICK_RADIUS = 12;

const ASPECT = SNAPSHOT.width / SNAPSHOT.height;

type Ray = { origin: Vec3; direction: Vec3 };

/**
 * The piece of `kind` at snapshot pixel (x, y): the first face the ray hits past the clip plane; an edge or vertex
 * is the nearest one within 12 px that the ray's hit does not hide.
 */
export function pickAt(part: Part, scene: Scene, x: number, y: number, kind: PieceKind): string | undefined {
  if (kind === 'face') {
    const hit = firstHit(part, scene, rayAt(scene.camera, ASPECT, x / SNAPSHOT.width, y / SNAPSHOT.height));
    return hit && part.faces[part.faceOfTriangle[hit.triangle]].name;
  }
  const candidates =
    kind === 'vertex'
      ? part.vertices.map((v) => ({ name: v.name, ...nearestOnScreen([v.position], scene, x, y) }))
      : part.edges.map((e) => ({ name: e.name, ...nearestOnScreen(e.points, scene, x, y) }));
  const within = candidates.filter((c) => c.pixels <= PICK_RADIUS).sort((a, b) => a.pixels - b.pixels);
  return within.find((c) => isVisible(part, scene, c.point))?.name;
}

/**
 * The point of a polyline (or a single point) nearest to pixel (x, y) once projected, and how many pixels away it
 * is. Points behind the eye are left out. The 3D point is found along the segment by the same share as on screen,
 * which is close enough under perspective for deciding whether it is hidden.
 */
function nearestOnScreen(points: Vec3[], scene: Scene, x: number, y: number): { point: Vec3; pixels: number } {
  const screen = points.map((p) => {
    const at = project(scene.camera, ASPECT, p);
    return { x: at.x * SNAPSHOT.width, y: at.y * SNAPSHOT.height, ahead: at.depth > 0 };
  });
  let best = { point: points[0], pixels: Number.POSITIVE_INFINITY };
  const consider = (point: Vec3, px: number, py: number) => {
    const pixels = Math.hypot(px - x, py - y);
    if (pixels < best.pixels) best = { point, pixels };
  };
  if (points.length === 1) {
    if (screen[0].ahead) consider(points[0], screen[0].x, screen[0].y);
    return best;
  }
  for (let i = 0; i + 1 < points.length; i++) {
    const a = screen[i];
    const b = screen[i + 1];
    if (!a.ahead || !b.ahead) continue;
    const dx = b.x - a.x;
    const dy = b.y - a.y;
    const lengthSquared = dx * dx + dy * dy;
    const t = lengthSquared > 0 ? Math.min(1, Math.max(0, ((x - a.x) * dx + (y - a.y) * dy) / lengthSquared)) : 0;
    consider(lerp(points[i], points[i + 1], t), a.x + t * dx, a.y + t * dy);
  }
  return best;
}

/**
 * Whether a point of the part can be seen: it is on the kept side of the clip, and the first face the ray towards
 * it hits is no nearer than the point itself (an edge or vertex lies on the faces it bounds, so the hit there is the
 * point, up to rounding).
 */
function isVisible(part: Part, scene: Scene, point: Vec3): boolean {
  if (!keptByClip(part, scene, point)) return false;
  const at = project(scene.camera, ASPECT, point);
  const ray = rayAt(scene.camera, ASPECT, at.x, at.y);
  const reach = dot(sub(point, ray.origin), ray.direction);
  const hit = firstHit(part, scene, ray);
  const size = distance(part.bounds.min, part.bounds.max);
  return !hit || hit.t >= reach - size * 1e-6;
}

/** Whether the clip plane keeps a point: below the cut, or above it when flipped. With no clip, every point. */
function keptByClip(part: Part, scene: Scene, p: Vec3): boolean {
  const clip = scene.clip;
  if (!clip) return true;
  const i = { x: 0, y: 1, z: 2 }[clip.axis];
  const cut = part.bounds.min[i] + clip.position * (part.bounds.max[i] - part.bounds.min[i]);
  return clip.flip ? p[i] >= cut : p[i] <= cut;
}

/**
 * The nearest triangle the ray hits in front of its origin at a point the clip keeps, by Möller–Trumbore. Both sides
 * of a triangle count: with a clip, the inside of the far wall is what shows through the cut.
 */
function firstHit(part: Part, scene: Scene, ray: Ray): { triangle: number; t: number } | undefined {
  const { positions, triangles } = part.mesh;
  const corner = (v: number): Vec3 => [positions[3 * v], positions[3 * v + 1], positions[3 * v + 2]];
  let best: { triangle: number; t: number } | undefined;
  for (let tri = 0; tri < triangles.length / 3; tri++) {
    const a = corner(triangles[3 * tri]);
    const ab = sub(corner(triangles[3 * tri + 1]), a);
    const ac = sub(corner(triangles[3 * tri + 2]), a);
    const p = cross(ray.direction, ac);
    const det = dot(ab, p);
    if (Math.abs(det) < 1e-12) continue;
    const s = sub(ray.origin, a);
    const u = dot(s, p) / det;
    if (u < 0 || u > 1) continue;
    const q = cross(s, ab);
    const v = dot(ray.direction, q) / det;
    if (v < 0 || u + v > 1) continue;
    const t = dot(ac, q) / det;
    if (t <= 0 || (best && t >= best.t)) continue;
    const at: Vec3 = [
      ray.origin[0] + t * ray.direction[0],
      ray.origin[1] + t * ray.direction[1],
      ray.origin[2] + t * ray.direction[2],
    ];
    if (!keptByClip(part, scene, at)) continue;
    best = { triangle: tri, t };
  }
  return best;
}
