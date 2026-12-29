import { mix } from './colour';
import { type EggLook, lookColours, type PatternId, SEEDS } from './egglook';
import { SPECKLE_STEPS } from './motion';
import { EGG_DARK, EGG_LIGHT, type EggColours, PROJECT_SHELLS } from './palette';

export { EGG_DARK, EGG_LIGHT };

/**
 * A speckled quail egg drawn in 3D for the header card, spinning about its long axis.
 *
 * The egg is a surface of revolution, so its outline and its plain-shell shading don't change as it spins: they are
 * ray-cast once per look and cached. Only the speckles, fixed points on the shell, are rotated each frame; watching
 * them travel across the face and slip round the back is what makes the turn read as 3D at this size.
 */

/** The egg's pixel grid: 14 × 16 pixels, eight character rows of half blocks. Column 0 is always left empty. */
export const EGG_W = 14;
export const EGG_H = 16;

/** Frames per full turn. At the banner's 110 ms tick that is one turn every seven seconds: calm, not busy. */
export const EGG_FRAMES = 64;

/** Frame 0's angle: a three-quarter view with a cluster of speckles on the lit side. */
const START = 0.9;

/** The spin angle (radians) for an animation frame. */
export const eggAngle = (frame: number) => START + (frame * 2 * Math.PI) / EGG_FRAMES;

// ── geometry ──
// Units are pixels. The egg's axis is y (up); x is right and z points at the viewer.

/**
 * Half the egg's length and its radius at the equator; with the tilt they fill the 16-pixel-tall grid. The radius
 * makes the egg about three-quarters as wide as tall, like a real quail egg (a radius of 4.25 read as a capsule).
 */
const HALF = 7.9;
const RADIUS = 6;
/**
 * Narrows the top and fattens the bottom: r(y) = RADIUS·√(1−u²)·(1−SKEW·u), u = y/HALF. Real eggs are about 0.2.
 */
const SKEW = 0.2;
/** The top leans this far towards the viewer, so the spin is seen slightly from above and the speckles arc. */
const TILT = (18 * Math.PI) / 180;
const CX = 7.1;
const CY = 8;

/** The shell's radius squared at height y (zero beyond the tips). Squared because it stays smooth at the tips. */
function radius2(y: number): number {
  const u = y / HALF;
  if (u <= -1 || u >= 1) return 0;
  return RADIUS * RADIUS * (1 - u * u) * (1 - SKEW * u) ** 2;
}

/** d(radius²)/dy, for the surface normal. */
function radius2Slope(y: number): number {
  const u = y / HALF;
  if (u <= -1 || u >= 1) return 0;
  const k = 1 - SKEW * u;
  return ((RADIUS * RADIUS) / HALF) * (-2 * u * k * k - 2 * SKEW * (1 - u * u) * k);
}

type Vec = [number, number, number];
const norm = (v: Vec): Vec => {
  const l = Math.hypot(v[0], v[1], v[2]) || 1;
  return [v[0] / l, v[1] / l, v[2] / l];
};
const dot = (a: Vec, b: Vec) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];

/** A view-space point in the egg's own (untilted, unspun) frame. */
const untilt = ([x, y, z]: Vec): Vec => [
  x,
  y * Math.cos(TILT) + z * Math.sin(TILT),
  -y * Math.sin(TILT) + z * Math.cos(TILT),
];
/** A direction in the egg's frame back in view space. */
const tilt = ([x, y, z]: Vec): Vec => [
  x,
  y * Math.cos(TILT) - z * Math.sin(TILT),
  y * Math.sin(TILT) + z * Math.cos(TILT),
];
const inside = (p: Vec) => p[0] * p[0] + p[2] * p[2] < radius2(p[1]);

/** Light from the upper left and in front, as the card's wordmark side would light it. */
const LIGHT = norm([-0.55, 0.65, 0.55]);
/** Half-way between the light and the viewer, for a soft Blinn highlight. */
const HALFWAY = norm([LIGHT[0], LIGHT[1], LIGHT[2] + 1]);
const AMBIENT = 0.28;

/** One pixel of the egg's front surface: where it is (egg frame) and how brightly it is lit. */
interface Hit {
  at: Vec;
  light: number;
  shine: number;
}

/**
 * The egg's front surface, ray-cast once: an orthographic ray per pixel centre, marched from the viewer until it
 * enters the shell, then bisected onto the surface. Undefined where the ray misses.
 */
function castShell(): (Hit | undefined)[][] {
  return Array.from({ length: EGG_H }, (_, py) =>
    Array.from({ length: EGG_W }, (_, px) => {
      // Half-block pixels are close enough to square that no aspect correction is needed.
      const x = px + 0.5 - CX;
      const y = CY - (py + 0.5);
      let front = 12;
      let z = front;
      while (z > -12 && !inside(untilt([x, y, z]))) {
        front = z;
        z -= 0.05;
      }
      if (z <= -12) return undefined;
      for (let i = 0; i < 24; i++) {
        const mid = (front + z) / 2;
        if (inside(untilt([x, y, mid]))) z = mid;
        else front = mid;
      }
      const at = untilt([x, y, z]);
      const n = tilt(norm([2 * at[0], -radius2Slope(at[1]), 2 * at[2]]));
      const diffuse = Math.max(0, dot(n, LIGHT));
      return { at, light: AMBIENT + (1 - AMBIENT) * diffuse, shine: Math.max(0, dot(n, HALFWAY)) ** 24 };
    }),
  );
}

let shell: (Hit | undefined)[][] | undefined;
const shellHits = () => (shell ??= castShell());

// ── speckles ──

/** How many speckles the egg carries. */
export const SPOT_COUNT = 22;

/**
 * How many speckles the busy egg shows at a frame (one frame per SPECKLE_TICK_MS): none, then one more a step, then
 * none again, a cycle of SPECKLE_STEPS steps (the spec's 2.8 s).
 */
export const speckleCount = (frame: number): number => frame % SPECKLE_STEPS;

/**
 * The spots the busy egg speckles in, in order: one for each step of its cycle after the bare first. They are on the
 * side the egg shows the viewer at its one angle (eggAngle(0)), scattered over its face so each step adds a mark of
 * its own; most of the rest sit on the back, or under these. Any other count draws these first, then the rest.
 */
export const BUSY_SPOTS: readonly number[] = [13, 1, 10, 21, 15, 0, 18];

/** A spot on the shell: its height (u, −1 bottom to 1 top), its angle round the axis, its radius, how dark. */
interface Spot {
  u: number;
  phi: number;
  r: number;
  dark: number;
}

/**
 * A scatter of blotches from a seeded generator, so a seed draws the same egg on every run. Quail eggs carry big
 * irregular blotches; at ten pixels across, spots of one to two pixels are what survive as visible marks.
 */
function scatter(from: number, count: number): Spot[] {
  let seed = from;
  const rand = () => {
    seed = (seed * 1103515245 + 12345) % 2147483648;
    return seed / 2147483648;
  };
  return Array.from({ length: count }, () => ({
    u: rand() * 1.7 - 0.85,
    phi: rand() * 2 * Math.PI,
    r: 0.75 + rand() * 0.85,
    dark: rand(),
  }));
}

/** The one egg quail draws of its own. */
const SPOTS = scatter(7, SPOT_COUNT);

/** The order spots are drawn in when only some are: the busy egg's first. */
const SPOT_ORDER: readonly number[] = [
  ...BUSY_SPOTS,
  ...Array.from({ length: SPOT_COUNT }, (_, i) => i).filter((i) => !BUSY_SPOTS.includes(i)),
];

/** A spot's centre on the shell, in the egg's frame before spinning. */
function spotPoint({ u, phi }: Spot): Vec {
  const r = Math.sqrt(radius2(u * HALF));
  return [r * Math.cos(phi), u * HALF, r * Math.sin(phi)];
}

const SPOT_POINTS: Vec[] = SPOTS.map(spotPoint);

/** How the spot centred on `q` marks the shell point `p`: 0 outside it, up to 1 at the core of a dark one. */
function markOf(p: Vec, q: Vec, r: number, dark: number): number {
  const d = Math.hypot(p[0] - q[0], p[1] - q[1], p[2] - q[2]);
  if (d >= r) return 0;
  return d < r * 0.55 ? 0.6 + 0.4 * dark : 0.45;
}

/** How a shell point is marked: 0 plain shell, up to 1 the core of a dark blotch. */
function speckle(at: Vec, angle: number, spots: number): number {
  // Undo the spin so the point is in the shell's own coordinates, where the spots are fixed.
  const c = Math.cos(angle);
  const s = Math.sin(angle);
  const p: Vec = [at[0] * c - at[2] * s, at[1], at[0] * s + at[2] * c];
  let mark = 0;
  for (const i of SPOT_ORDER.slice(0, spots))
    mark = Math.max(mark, markOf(p, SPOT_POINTS[i], SPOTS[i].r, SPOTS[i].dark));
  return mark;
}

// ── colours ──

/**
 * The egg at a spin angle (radians) as an EGG_H × EGG_W grid of '#rrggbb', undefined where the card shows through.
 * The outline is the same at every angle; only the speckles move. Only `spots` speckles are drawn, the busy egg's
 * (BUSY_SPOTS) first, which is how the busy egg speckles in; all of them is the still egg.
 */
export function eggPixels(angle: number, light = false, spots = SPOT_COUNT): (string | undefined)[][] {
  return paint(light ? EGG_LIGHT : EGG_DARK, (at) => speckle(at, angle, spots));
}

/** The egg in these colours, each point of its shell marked as `mark` says (0 plain, 1 the darkest). */
function paint(colours: EggColours, mark: (at: Vec) => number): (string | undefined)[][] {
  return shellHits().map((row) =>
    row.map((hit) => {
      if (!hit) return undefined;
      const base = mix(colours.shell, colours.spot, mark(hit.at));
      const lit = mix(colours.shade, base, hit.light);
      return mix(lit, colours.shine, hit.shine * 0.6);
    }),
  );
}

// ── a project's own egg ──

/** The seed of a project's egg: FNV-1a over its folder's path or its name, so the same project has the same egg. */
export function eggSeed(key: string): number {
  let hash = 0x811c9dc5;
  for (const byte of new TextEncoder().encode(key)) hash = Math.imul(hash ^ byte, 0x01000193);
  return hash >>> 0;
}

/**
 * The still egg of the project with this seed (eggSeed), as eggPixels draws one: a shell from PROJECT_SHELLS under a
 * scatter of its own, as real quail eggs differ, and one drawing for both themes. How many spots it has and how large
 * they are vary too, each from its own bits of the seed, so a shell's colour says nothing of its spots.
 */
export function projectEgg(seed: number): (string | undefined)[][] {
  return paint(PROJECT_SHELLS[seed % PROJECT_SHELLS.length], speckles(seed));
}

// ── an egg its owner chose ──

/** How a point of the shell is marked, as `paint` asks: 0 plain, 1 the darkest. */
type Mark = (at: Vec) => number;

/** The egg its owner chose (EggLook), as projectEgg draws an automatic one: still, and one drawing for both themes. */
export function lookEgg(look: EggLook): (string | undefined)[][] {
  return paint(lookColours(look), PATTERN_MARKS[look.pattern](look.seed));
}

const PATTERN_MARKS: Record<PatternId, (seed: number) => Mark> = {
  speckles,
  blotches,
  bands,
  zigzag,
  plain: () => () => 0,
};

/** Many small spots all round, as real quail eggs have them. */
function speckles(seed: number): Mark {
  const size = 0.75 + ((seed >>> 8) % 5) * 0.14;
  return spotted(scatter(seed, 14 + ((seed >>> 16) % 12)).map((s) => ({ ...s, r: s.r * size })));
}

const BLOTCHES = 5;

/**
 * A few large spots. So few would often miss the side the egg shows, so all are put there (its angles are 0 to π), one
 * in each fifth of its height.
 */
function blotches(seed: number): Mark {
  return spotted(
    scatter(seed, BLOTCHES).map((s, i) => ({
      u: -0.85 + ((i + (s.u + 0.85) / 1.7) * 1.7) / BLOTCHES,
      phi: 0.35 + (s.phi / (2 * Math.PI)) * (Math.PI - 0.7),
      r: 1.3 + (s.r - 0.75) * 1.3,
      dark: 0.6 + s.dark * 0.4,
    })),
  );
}

function spotted(spots: readonly Spot[]): Mark {
  const placed = spots.map((s) => ({ at: spotPoint(s), r: s.r, dark: s.dark }));
  return (at) => Math.max(...placed.map((s) => markOf(at, s.at, s.r, s.dark)));
}

/** How dark a painted line is: a little shell shows through, as it does through a speckle. */
const LINE = 0.85;

/** Rings round the shell, from two broad ones to four narrow ones. */
function bands(seed: number): Mark {
  return rings({ gap: [4.2, 5.2, 6.2][(seed >>> 8) % 3], from: seed / SEEDS, width: 0.42, wave: () => 0 });
}

/** Rings that go up and down as they go round. */
function zigzag(seed: number): Mark {
  const turn = ((seed >>> 8) % 16) / 16;
  // Six points round the shell leave three in view, each wide enough for its two slopes at this size.
  const wave = (phi: number) => 2.6 * Math.abs((((phi / (2 * Math.PI)) * 6 + turn + 6) % 1) * 2 - 1);
  return rings({ gap: 5.4, from: seed / SEEDS, width: 0.32, wave });
}

/** Rings `gap` pixels apart that take up `width` of it, the first `from` (0 to 1) of a gap up, each moved by `wave`. */
function rings(o: { gap: number; from: number; width: number; wave: (phi: number) => number }): Mark {
  return ([x, y, z]) => {
    const at = (y + HALF + o.wave(Math.atan2(z, x))) / o.gap + o.from;
    return at % 1 < o.width ? LINE : 0;
  };
}
