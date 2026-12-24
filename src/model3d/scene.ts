import { z } from 'zod';
import { type Camera, fitDistance, frameOf, halfHeight, PRESETS } from './camera';
import { ModelError } from './mesh';
import { type Edge, type Face, kindOf, type Part, pieceOf, type Vertex } from './part';
import { SNAPSHOT } from './pick';
import { add, cross, distance, dot, normalize, scale, sub, type Vec3 } from './vec';

/** A note pinned to a piece of the part. Its id is never reused in a scene, so "flag 3" always means one note. */
export interface Flag {
  id: number;
  /** A piece name: `f12`, `e40`, `v7`. */
  target: string;
  text: string;
}

/** One cutting plane across an axis of the part's bounds. */
export interface Clip {
  axis: 'x' | 'y' | 'z';
  /** 0–1 through the part's bounds along `axis`. */
  position: number;
  /** false keeps the part below the cut (coordinates up to it), true keeps the part above it. */
  flip: boolean;
}

/**
 * The viewer's whole state, as plain data: what the engine sends to clients, what the session saves, and what the
 * pure functions below change. The mesh is not in it; `file` says which file it was read from and how that file was
 * when it was read (size and modified time), so a resumed session can tell when it changed.
 */
export interface Scene {
  /**
   * `openedAt` is when the part was opened, in milliseconds since 1970: opening the same file again is otherwise the
   * same scene, and a page whose owner had put the viewer away could not tell to show it. A scene saved by an earlier
   * quail has none.
   */
  file: { path: string; size: number; mtimeMs: number; openedAt?: number };
  camera: Camera;
  clip?: Clip;
  /** '#rrggbb' for faces without a colour of their own. */
  partColor: string;
  /** Piece name → '#rrggbb'. */
  colors: Record<string, string>;
  selection: string[];
  flags: Flag[];
  nextFlagId: number;
  /** Which piece numbers a snapshot draws. */
  numbers: 'faces' | 'edges' | 'vertices' | 'none';
}

/** The longest flag text, in characters: a label that fits a picture beside the part, not a paragraph. */
export const MAX_FLAG_TEXT = 120;

/** A neutral light grey: colours put on faces stand out against it, and shading still reads on it. */
export const DEFAULT_PART_COLOR = '#b8bcc2';

const HEX = /^#[0-9a-f]{6}$/;
const PIECE = /^[fev][1-9]\d*$/;
const finite = z.number().refine(Number.isFinite, 'must be a finite number');
const vec3 = z.tuple([finite, finite, finite]);

/** A camera as it may arrive from outside the engine (a viewer's hand move, a saved scene): strict, every number finite. */
export const cameraSchema: z.ZodType<Camera> = z.strictObject({
  azimuth: finite,
  elevation: finite.refine((e) => e >= -90 && e <= 90, 'must be between -90 and 90'),
  distance: finite.refine((d) => d > 0, 'must be more than 0'),
  target: vec3,
  projection: z.enum(['perspective', 'orthographic']),
});

/** A clip as it may arrive from outside the engine (a viewer's clip control, a saved scene): strict and finite. */
export const clipSchema: z.ZodType<Clip> = z.strictObject({
  axis: z.enum(['x', 'y', 'z']),
  position: finite.refine((p) => p >= 0 && p <= 1, 'must be between 0 and 1'),
  flip: z.boolean(),
});

/**
 * The scene as it may arrive from outside the engine: a client's frame, or the saved session's column. Strict, so a
 * field quail doesn't know is refused rather than carried along, and every number finite.
 */
export const sceneSchema: z.ZodType<Scene> = z.strictObject({
  // Absolute: the engine resolves a path before it opens it, so a relative one came from somewhere else.
  file: z.strictObject({
    path: z.string().startsWith('/'),
    size: z.number().int().nonnegative(),
    mtimeMs: finite,
    openedAt: z.number().int().nonnegative().optional(),
  }),
  camera: cameraSchema,
  clip: clipSchema.optional(),
  partColor: z.string().regex(HEX),
  colors: z.record(z.string().regex(PIECE), z.string().regex(HEX)),
  selection: z.array(z.string().regex(PIECE)),
  flags: z.array(
    z.strictObject({
      id: z.number().int().positive(),
      target: z.string().regex(PIECE),
      text: z.string().min(1).max(MAX_FLAG_TEXT),
    }),
  ),
  nextFlagId: z.number().int().positive(),
  numbers: z.enum(['faces', 'edges', 'vertices', 'none']),
});

const SNAPSHOT_ASPECT = SNAPSHOT.width / SNAPSHOT.height;

/** The middle of a box. */
const centreOf = (b: { min: Vec3; max: Vec3 }): Vec3 => scale(add(b.min, b.max), 0.5);

/** A camera at these angles and projection that fits all of `bounds`, looking at its middle. */
function fittedCamera(
  view: { azimuth: number; elevation: number; projection?: Camera['projection'] },
  bounds: { min: Vec3; max: Vec3 },
): Camera {
  const camera: Camera = {
    azimuth: view.azimuth,
    elevation: view.elevation,
    distance: 1,
    target: centreOf(bounds),
    projection: view.projection ?? 'perspective',
  };
  return { ...camera, distance: fitDistance(camera, SNAPSHOT_ASPECT, bounds) };
}

/** A part as it first opens: the iso view, the whole part fitted, nothing coloured, selected or flagged. */
export function newScene(file: Scene['file'], part: Part): Scene {
  return {
    file: { ...file },
    camera: fittedCamera(PRESETS.iso, part.bounds),
    partColor: DEFAULT_PART_COLOR,
    colors: {},
    selection: [],
    flags: [],
    nextFlagId: 1,
    numbers: 'none',
  };
}

/** An angle in degrees as -180 (exclusive) to 180, so "270" and "-90" are said the same way. */
function wrapDegrees(a: number): number {
  const wrapped = ((((a + 180) % 360) + 360) % 360) - 180;
  return wrapped === -180 ? 180 : wrapped;
}

const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));

/** The face a name names, or a ModelError naming the valid range (parseTargets' wording). */
function faceNamed(part: Part, name: string): Face {
  const piece = pieceOf(part, name);
  if (!piece || kindOf(name) !== 'face') {
    const count = part.faces.length;
    throw new ModelError(
      `${name} isn't a face of this part. Look straight at a face: ${count === 1 ? 'only f1' : `f1 to f${count}`}.`,
    );
  }
  return piece as Face;
}

/**
 * Turns the camera: to a preset, to the angles given (each one left out is kept), or with `faceOn` straight at a
 * face, from the side its normal points to, centred on it with the whole part still fitted. Distance and target are
 * kept otherwise, so a zoom survives a change of view.
 */
export function setView(
  s: Scene,
  v: { preset?: keyof typeof PRESETS; azimuth?: number; elevation?: number },
  part: Part,
  faceOn?: string,
): Scene {
  if (faceOn !== undefined) {
    const face = faceNamed(part, faceOn);
    const n = face.normal;
    const angles = {
      azimuth: wrapDegrees((Math.atan2(n[0], -n[1]) * 180) / Math.PI),
      elevation: (Math.asin(clamp(n[2], -1, 1)) * 180) / Math.PI,
    };
    // At straight up or down the azimuth is free; 0 keeps +Y up on screen, as the top and bottom presets do.
    if (Math.abs(angles.elevation) > 89.999) angles.azimuth = 0;
    const camera: Camera = { ...s.camera, ...angles, target: face.centre };
    return { ...s, camera: { ...camera, distance: fitDistance(camera, SNAPSHOT_ASPECT, part.bounds) } };
  }
  const base = v.preset ? PRESETS[v.preset] : s.camera;
  const azimuth = wrapDegrees(v.azimuth ?? base.azimuth);
  const elevation = clamp(v.elevation ?? base.elevation, -90, 90);
  return { ...s, camera: { ...s.camera, azimuth, elevation } };
}

/**
 * The smallest a fitted piece may be, as a share of the part's size: a vertex has no size, and fitting the camera
 * to a point would put it inside the part.
 */
const MIN_FIT_SHARE = 0.05;

/** The box around a piece: a face's triangles, an edge's points, a vertex grown to MIN_FIT_SHARE of the part. */
function boundsOfPiece(part: Part, name: string): { min: Vec3; max: Vec3 } {
  const piece = pieceOf(part, name);
  if (!piece) throw new ModelError(`There is no ${name} in this part. Zoom to a piece it has.`);
  const points: Vec3[] = [];
  const kind = kindOf(name);
  if (kind === 'face') {
    const { positions, triangles } = part.mesh;
    for (const t of (piece as Face).triangles)
      for (let k = 0; k < 3; k++) {
        const v = triangles[3 * t + k];
        points.push([positions[3 * v], positions[3 * v + 1], positions[3 * v + 2]]);
      }
  } else if (kind === 'edge') points.push(...(piece as Edge).points);
  else points.push((piece as Vertex).position);
  const min = [0, 1, 2].map((i) => Math.min(...points.map((p) => p[i]))) as unknown as Vec3;
  const max = [0, 1, 2].map((i) => Math.max(...points.map((p) => p[i]))) as unknown as Vec3;
  const partSize = Math.hypot(...[0, 1, 2].map((i) => part.bounds.max[i] - part.bounds.min[i]));
  const half = (partSize * MIN_FIT_SHARE) / 2;
  return {
    min: [0, 1, 2].map((i) => Math.min(min[i], (min[i] + max[i]) / 2 - half)) as unknown as Vec3,
    max: [0, 1, 2].map((i) => Math.max(max[i], (min[i] + max[i]) / 2 + half)) as unknown as Vec3,
  };
}

/**
 * Zooms: by `factor` (2 is twice as close, 0.5 twice as far), or to fit a piece in the picture centred on it, or
 * with neither to fit the whole part. Angles are kept. A piece's centre is its face centre, edge midpoint or vertex.
 */
export function zoom(s: Scene, part: Part, by: { factor?: number; target?: string }): Scene {
  if (by.factor !== undefined) {
    if (!(by.factor > 0) || !Number.isFinite(by.factor))
      throw new ModelError(`Zoom factor ${by.factor} can't be used. Give a number above 0: 2 is closer, 0.5 farther.`);
    return { ...s, camera: { ...s.camera, distance: s.camera.distance / by.factor } };
  }
  if (by.target === undefined) {
    return { ...s, camera: fittedCamera(s.camera, part.bounds) };
  }
  const bounds = boundsOfPiece(part, by.target);
  const piece = pieceOf(part, by.target)!;
  const target = 'centre' in piece ? piece.centre : 'midpoint' in piece ? piece.midpoint : piece.position;
  const camera: Camera = { ...s.camera, target };
  return { ...s, camera: { ...camera, distance: fitDistance(camera, SNAPSHOT_ASPECT, bounds) } };
}

/**
 * Moves the camera sideways in the picture's plane by `amount` of the picture (0.5 is half of it): `left` shows
 * more of what was to the left, so the part slides right.
 */
export function pan(s: Scene, direction: 'left' | 'right' | 'up' | 'down', amount: number): Scene {
  const az = (s.camera.azimuth * Math.PI) / 180;
  const el = (s.camera.elevation * Math.PI) / 180;
  const back: Vec3 = [Math.sin(az) * Math.cos(el), -Math.cos(az) * Math.cos(el), Math.sin(el)];
  const up: Vec3 = [-Math.sin(az) * Math.sin(el), Math.cos(az) * Math.sin(el), Math.cos(el)];
  const right = normalize(cross(up, back));
  const height = 2 * halfHeight(s.camera);
  const width = height * SNAPSHOT_ASPECT;
  const step: Record<typeof direction, Vec3> = {
    left: scale(right, -amount * width),
    right: scale(right, amount * width),
    up: scale(up, amount * height),
    down: scale(up, -amount * height),
  };
  return { ...s, camera: { ...s.camera, target: add(s.camera.target, step[direction]) } };
}

/** The smallest share of the part a picture is worth taking of: 1 mm of a part 10 m long. */
const CLOSEST_SHARE = 1e-4;

/**
 * Whether a picture of the scene can still show something of the part: the part reaches into it, is bigger than a
 * pixel, and is not magnified past CLOSEST_SHARE. Zoom and pan have no end of their own, but past this one more step
 * leaves the picture as it was. The part is taken as the ball around its bounds, so one near the edge counts as shown.
 */
export function showsPart(s: Scene, part: Part): boolean {
  const { min, max } = part.bounds;
  const radius = distance(min, max) / 2;
  const height = halfHeight(s.camera);
  if (radius * SNAPSHOT.height < height || height < radius * CLOSEST_SHARE) return false;
  const { right, up } = frameOf(s.camera);
  const off = sub(centreOf(part.bounds), s.camera.target);
  return Math.abs(dot(off, right)) < height * SNAPSHOT_ASPECT + radius && Math.abs(dot(off, up)) < height + radius;
}

/** Sets or (undefined) removes the cutting plane; the position is kept between 0 and 1. */
export function setClip(s: Scene, clip: Clip | undefined): Scene {
  if (!clip) {
    const { clip: _clip, ...rest } = s;
    return rest;
  }
  return { ...s, clip: { axis: clip.axis, position: clamp(clip.position, 0, 1), flip: clip.flip } };
}

/** Colours pieces or the whole part (`'part'`); an undefined colour takes theirs off (the part's goes back to grey). */
export function setColor(s: Scene, targets: string[] | 'part', color: string | undefined): Scene {
  if (targets === 'part') return { ...s, partColor: color ?? DEFAULT_PART_COLOR };
  const colors = { ...s.colors };
  for (const name of targets) {
    if (color === undefined) delete colors[name];
    else colors[name] = color;
  }
  return { ...s, colors };
}

/**
 * The colours `parseColor` knows by name. Everyday names a model reaches for, and `steel` and `brass` because parts
 * are made of them; anything else is given as hex.
 */
export const COLOR_NAMES: Readonly<Record<string, string>> = {
  red: '#e53935',
  orange: '#fb8c00',
  yellow: '#fdd835',
  green: '#43a047',
  blue: '#1e88e5',
  purple: '#8e24aa',
  pink: '#ec407a',
  brown: '#8d6e63',
  black: '#212121',
  white: '#fafafa',
  grey: '#9e9e9e',
  gray: '#9e9e9e',
  steel: '#71797e',
  brass: '#b5a642',
};

/** '#rrggbb' for a colour name in COLOR_NAMES or hex (`#rgb`, `#rrggbb`, with or without `#`); else undefined. */
export function parseColor(text: string): string | undefined {
  const t = text.trim().toLowerCase();
  if (Object.hasOwn(COLOR_NAMES, t)) return COLOR_NAMES[t];
  const hex = /^#?([0-9a-f]{3}|[0-9a-f]{6})$/.exec(t)?.[1];
  if (!hex) return undefined;
  return `#${hex.length === 3 ? [...hex].map((c) => c + c).join('') : hex}`;
}

/** A colour in words: its name when COLOR_NAMES has it, else its hex. */
export function colorWords(hex: string): string {
  return Object.entries(COLOR_NAMES).find(([, value]) => value === hex)?.[0] ?? hex;
}

/** Makes these pieces the selection, in the order given, repeats dropped; an empty list clears it. */
export function select(s: Scene, targets: string[]): Scene {
  return { ...s, selection: [...new Set(targets)] };
}

/**
 * Flag text as one line of at most MAX_FLAG_TEXT characters: newlines and runs of space become one space, and a
 * longer text is cut with an ellipsis. A label is drawn on one line beside the part.
 */
function flagText(text: string): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  if (!flat) throw new ModelError('A flag needs some text. Give text, a short note to pin to the piece.');
  return flat.length > MAX_FLAG_TEXT ? `${flat.slice(0, MAX_FLAG_TEXT - 1).trimEnd()}…` : flat;
}

/** Pins a note to a piece; the id is the scene's next, never one used before. */
export function addFlag(s: Scene, target: string, text: string): { scene: Scene; id: number } {
  const id = s.nextFlagId;
  return {
    scene: { ...s, flags: [...s.flags, { id, target, text: flagText(text) }], nextFlagId: id + 1 },
    id,
  };
}

/** "1", "1 and 2", "1, 2 and 4". */
const listed = (items: string[]) =>
  items.length < 2 ? items.join('') : `${items.slice(0, -1).join(', ')} and ${items.at(-1)}`;

/** The ModelError for a flag id the scene has no flag for, naming the ones it has. */
function noFlag(s: Scene, id: number): ModelError {
  if (s.flags.length === 0) return new ModelError(`There is no flag ${id}: there are no flags yet.`);
  return new ModelError(`There is no flag ${id}. The flags are ${listed(s.flags.map((f) => String(f.id)))}.`);
}

/**
 * The id of the flag a remove means when it gives a piece and no id: the only flag on `target`. With none or several
 * there, or no piece given, it throws a ModelError listing the flags there are rather than guess.
 */
export function onlyFlagOn(s: Scene, target: string | undefined): number {
  const there = s.flags.filter((f) => f.target === target);
  if (there.length === 1) return there[0].id;
  if (s.flags.length === 0) throw new ModelError('There are no flags to remove.');
  const flags = listed(s.flags.map((f) => `${f.id} on ${f.target}`));
  throw new ModelError(`Give the id of the flag to remove. The flags are ${flags}.`);
}

/** Changes a flag's text. Throws a ModelError naming the flags there are for an unknown id. */
export function editFlag(s: Scene, id: number, text: string): Scene {
  if (!s.flags.some((f) => f.id === id)) throw noFlag(s, id);
  const flat = flagText(text);
  return { ...s, flags: s.flags.map((f) => (f.id === id ? { ...f, text: flat } : f)) };
}

/** Removes a flag. Throws a ModelError naming the flags there are for an unknown id. */
export function removeFlag(s: Scene, id: number): Scene {
  if (!s.flags.some((f) => f.id === id)) throw noFlag(s, id);
  return { ...s, flags: s.flags.filter((f) => f.id !== id) };
}

/** Back to the view the part opened with: view, clip, colours and selection go; flags and numbers stay. */
export function resetView(s: Scene, part: Part): Scene {
  const fresh = newScene(s.file, part);
  return { ...fresh, flags: s.flags, nextFlagId: s.nextFlagId, numbers: s.numbers };
}

/**
 * Drops colours, selection and flags whose pieces `part` lacks; returns what was dropped, in words. For a file that
 * changed since the scene was saved: its pieces may have new numbers, and a flag on a piece that is gone would point
 * at nothing. The view is kept.
 */
export function reconcile(s: Scene, part: Part): { scene: Scene; dropped: string[] } {
  const has = (name: string) => pieceOf(part, name) !== undefined;
  const dropped: string[] = [];
  for (const f of s.flags) if (!has(f.target)) dropped.push(`flag ${f.id} on ${f.target} ("${f.text}")`);
  const goneColors = Object.keys(s.colors).filter((name) => !has(name));
  if (goneColors.length) dropped.push(`the colour on ${goneColors.join(', ')}`);
  const goneSelected = s.selection.filter((name) => !has(name));
  if (goneSelected.length) dropped.push(`${goneSelected.join(', ')} from the selection`);
  if (dropped.length === 0) return { scene: s, dropped };
  const colors = Object.fromEntries(Object.entries(s.colors).filter(([name]) => has(name)));
  return {
    scene: { ...s, colors, selection: s.selection.filter(has), flags: s.flags.filter((f) => has(f.target)) },
    dropped,
  };
}
