import { mix } from '../../../src/art/colour';
import { pagePalette, type ThemeName } from '../../../src/art/pagethemes';
import { pixelRuns } from '../../../src/art/sprite';
import type { Theme } from '../themecolor';
import { CHICK } from './chick';
import { QUAIL, QUAIL_DARK, QUAIL_LIGHT, QUAIL_W } from './quail';

/**
 * The meadow behind home: grass in the wind, home's quail crossing with five chicks, small birds overhead, and a sun
 * with drifting seeds or a moon with stars and fireflies. It draws through a callback, so views/HomeMeadow.tsx paints
 * it on a canvas and a test collects it without one. Ported from the approved mockup
 * (docs/superpowers/specs/2026-12-23-home-background-mockups/index.html, `meadow`).
 *
 * A frame is a function of its input alone. Time 0 is the picture Reduce Motion holds, so everything is in it.
 */

/** One art pixel in CSS pixels; app.css sizes the canvas by the same (.home-meadow). */
export const MEADOW_PX = 3;

/** What a rectangle is part of, so a test can find the moon or the birds. */
export type MeadowPart = 'star' | 'sun' | 'moon' | 'bird' | 'grass' | 'flower' | 'quail' | 'chick' | 'seed' | 'firefly';

/** Where the page's words are, in art pixels: the sky's parts and the drifting lights stay out of it. */
export interface Box {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

export interface MeadowFrame {
  width: number;
  height: number;
  theme: Theme;
  /** The theme the page is drawn in, whose page colour the meadow fades into; Fjord when left out. */
  name?: ThemeName;
  /** Seconds. */
  time: number;
  words?: Box;
  /** In art pixels, `strength` 0 to 1, so it can ease in and out. */
  pointer?: { x: number; y: number; strength: number };
  /** Seconds since a message was sent; left out when none was. */
  sinceSend?: number;
}

/** Takes one rectangle of colour, in whole art pixels, inside the page. */
export type Put = (x: number, y: number, w: number, h: number, color: string, part: MeadowPart, alpha: number) => void;

/** The rows the birds need over the words. */
const BIRD_ROWS = 24;
/** The lowest row the flock reaches when it has the room; in a lower sky its heights shrink to fit. */
const FLOCK_REACH = 73;
/** The rows under the words the quail needs to walk clear of them, and the chicks. */
const QUAIL_ROWS = 54;
const CHICK_ROWS = 26;
/**
 * The rows under the words the grass needs for its full height; with fewer it is shorter in proportion. The tallest
 * blade is 45 and a flower stands 3 over it: any fewer here cuts the tallest off in a line.
 */
const GRASS_ROWS = 48;
/** The air kept round the words, in art pixels. */
const WORDS_AIR = 2;

const FLOCK = 15;
const CHICKS = 5;
const STARS = 70;
const LIGHTS = 34;

const SUN = { disc: '#f0bf57', ray: '#e9b44c', shine: '#f9dc95', halo: '#f6d68a' };
const MOON = { disc: '#d9e0d6', crater: '#b4c0ba', halo: '#cfdcd8' };
const SEED = '#ffffff';
const FIREFLY = '#e3c98a';
/** The moon's craters: x and y from its centre, width, height. */
const CRATERS = [
  [-5, -4, 4, 3],
  [-4, -5, 2, 1],
  [3, -6, 3, 2],
  [1, 2, 5, 4],
  [2, 1, 3, 1],
  [-6, 4, 3, 2],
  [-1, -1, 1, 1],
  [7, -1, 2, 2],
];

/** The grass's green and how much of it is mixed into the page, for the far, middle and near layers. */
const GRASS: Record<Theme, [string, number][]> = {
  light: [
    ['#5f8a72', 0.3],
    ['#4a7a63', 0.5],
    ['#2f5f4c', 0.66],
  ],
  dark: [
    ['#3f6b5c', 0.32],
    ['#3f6b5c', 0.52],
    ['#4d8370', 0.68],
  ],
};

/** What the meadow draws in the page's own colours. */
interface MeadowColours {
  /** The far, middle and near layers. */
  grass: string[];
  flower: string;
  /** Near black by day. By night a grey that shows on the page, and the page's own dark over the moon. */
  bird: string;
  birdOverMoon: string;
  star: string;
  brightStar: string;
}

const colours = new Map<string, MeadowColours>();

/** The meadow's colours in a theme, mixed once: a frame is drawn many times a second. */
function coloursOf({ theme, name = 'fjord' }: Pick<MeadowFrame, 'theme' | 'name'>): MeadowColours {
  const key = `${theme} ${name}`;
  const kept = colours.get(key);
  if (kept) return kept;
  const { page, accent, ink, muted } = pagePalette(theme, name).roles;
  const made = {
    grass: GRASS[theme].map(([green, t]) => mix(page, green, t)),
    flower: mix(accent, page, 0.25),
    bird: theme === 'light' ? ink : mix(muted, page, 0.28),
    birdOverMoon: page,
    star: muted,
    brightStar: accent,
  };
  colours.set(key, made);
  return made;
}

/**
 * A bird's wing pixels from its body, up, in a glide and down. Never a flat line, which reads as a dash. A big bird's
 * body is two pixels wide, a small one's is one.
 */
const BIG_WINGS = [
  [
    [-1, -1],
    [2, -1],
    [-2, -2],
    [3, -2],
  ],
  [
    [-1, -1],
    [2, -1],
    [-2, -1],
    [3, -1],
  ],
  [
    [-1, 0],
    [2, 0],
    [-2, 1],
    [3, 1],
  ],
];
const SMALL_UP = [
  [-1, -1],
  [1, -1],
];
const SMALL_WINGS = [
  SMALL_UP,
  SMALL_UP,
  [
    [-1, 1],
    [1, 1],
  ],
];

/** The quail with both legs down, and with one lifted, in runs of colour. */
const STAND_RUNS = pixelRuns(QUAIL);
const STEP_RUNS = pixelRuns(QUAIL.map((row, y) => (y === 29 || y === 30 ? row.replace('l', '.') : row)));
const CHICK_RUNS = pixelRuns(CHICK);
/** Which of the quail's colours paints each letter of the chick, as when one hatches (chick.ts). */
const CHICK_COLOR: Record<string, string> = { w: 'h', b: 'b', e: 'e' };

/** A fixed noise in [0, 1) for a seed, so everything is in the same place every frame. */
const rnd = (n: number) => {
  const x = Math.sin(n * 127.1 + 11.7) * 43758.5453;
  return x - Math.floor(x);
};
const clamp = (v: number) => Math.max(0, Math.min(1, v));
const smooth = (t: number) => t * t * (3 - 2 * t);
const lerp = (a: number, b: number, t: number) => a + (b - a) * t;

/** Smooth noise in [0, 1) over three dimensions: the wind, from place to place and moment to moment. */
function noise(x: number, y: number, z: number): number {
  const [x0, y0, z0] = [Math.floor(x), Math.floor(y), Math.floor(z)];
  const [u, v] = [smooth(x - x0), smooth(y - y0)];
  const at = (i: number, j: number, k: number) => rnd(i * 1.7 + j * 57.3 + k * 113.9);
  const plane = (k: number) =>
    lerp(lerp(at(x0, y0, k), at(x0 + 1, y0, k), u), lerp(at(x0, y0 + 1, k), at(x0 + 1, y0 + 1, k), u), v);
  return lerp(plane(z0), plane(z0 + 1), smooth(z - z0));
}

interface Blade {
  layer: number;
  x: number;
  height: number;
  /** Its own phase in the sway. */
  phase: number;
  flowers: boolean;
}

/** The last field grown: a blade's place and height hang on the page's width alone, and there are over a thousand. */
let field: { width: number; layers: Blade[][] } | undefined;

/** The blades of each layer, far to near, for a page this wide. */
function blades(width: number): Blade[][] {
  if (field?.width !== width) field = { width, layers: [0, 1, 2].map((layer) => growLayer(layer, width)) };
  return field.layers;
}

function growLayer(layer: number, width: number): Blade[] {
  const out: Blade[] = [];
  const tallest = [30, 17, 11][layer];
  for (let x = -4; x < width + 4; x += layer === 2 ? 2 : 1.5) {
    out.push({
      layer,
      x: x + rnd(x + layer * 77) * 2,
      height: tallest * (0.55 + 0.6 * noise(x * 0.05, layer * 9, 1) + 0.35 * rnd(x * 3 + layer)),
      phase: rnd(x * 5 + layer) * 6,
      flowers: rnd(x * 9 + layer) > 0.93,
    });
  }
  return out;
}

/** The sun's or moon's centre, its disc's radius, and how far its glow and rays reach. */
interface Orb {
  x: number;
  y: number;
  radius: number;
  reach: number;
}

/** The sun or moon, top right; undefined where it does not fit whole above the words or beside them. */
function orbOf({ width, theme, words }: MeadowFrame): Orb | undefined {
  const radius = theme === 'light' ? 10 : 11;
  const reach = radius + 10;
  const orb = { x: Math.round(width - Math.min(46, width * 0.2)), y: 30, radius, reach };
  const isClear = !words || words.top > orb.y + reach || words.right < orb.x - reach || words.left > orb.x + reach;
  return isClear ? orb : undefined;
}

/** Half the width of a disc's row `dy` from its centre: whole pixels, so its edge steps. */
const halfRow = (radius: number, dy: number) => Math.floor(Math.sqrt((radius + 0.4) ** 2 - dy * dy));

/** How far a pixel is outside the words, in art pixels: 0 in them, 1 against their edge. */
function gapTo(words: Box | undefined, x: number, y: number): number {
  if (!words) return Number.POSITIVE_INFINITY;
  return Math.max(0, words.left - x, x - words.right + 1, words.top - y, y - words.bottom + 1);
}

/** The rows of ground under the words, where the grass and the walkers may be. */
const groundRows = ({ height, words }: MeadowFrame) => Math.min(height, height - (words?.bottom ?? 0));

/** Draws the meadow at a frame, back to front. Nothing for a page with no size. */
export function drawMeadow(frame: MeadowFrame, put: Put): void {
  const { width, height } = frame;
  if (!(width > 0 && height > 0)) return;
  /** Rounds to whole art pixels and clips to the page. */
  const pen: Put = (x, y, w, h, color, part, alpha) => {
    const x0 = Math.max(0, Math.round(x));
    const y0 = Math.max(0, Math.round(y));
    const x1 = Math.min(width, Math.round(x) + w);
    const y1 = Math.min(height, Math.round(y) + h);
    if (x1 > x0 && y1 > y0) put(x0, y0, x1 - x0, y1 - y0, color, part, alpha);
  };
  const orb = orbOf(frame);
  const [far, middle, near] = blades(width);
  if (frame.theme === 'dark') stars(frame, pen);
  if (orb && frame.theme === 'light') sun(orb, frame.time, pen);
  if (orb && frame.theme === 'dark') moon(orb, pen);
  birds(frame, orb, pen);
  grass(far, frame, pen);
  walkers(frame, pen);
  grass(middle, frame, pen);
  grass(near, frame, pen);
  if (frame.theme === 'light') seeds(frame, pen);
  else fireflies(frame, pen);
}

function stars(frame: MeadowFrame, put: Put): void {
  const { width, height, time, words } = frame;
  const { star, brightStar } = coloursOf(frame);
  for (let i = 0; i < STARS; i++) {
    const x = Math.floor(rnd(i + 300) * width);
    const y = Math.floor(rnd(i + 600) * height * 0.6);
    if (gapTo(words, x, y) === 0) continue;
    const alpha = 0.22 + 0.3 * Math.abs(Math.sin(time * 0.5 + i * 2.1));
    put(x, y, 1, 1, i % 9 ? star : brightStar, 'star', alpha);
  }
}

function disc({ x, y }: Orb, radius: number, color: string, part: MeadowPart, alpha: number, put: Put): void {
  for (let dy = -radius; dy <= radius; dy++) {
    const half = halfRow(radius, dy);
    put(x - half, y + dy, half * 2 + 1, 1, color, part, alpha);
  }
}

/** The sun, with twelve rays that turn a step at a time. */
function sun(orb: Orb, time: number, put: Put): void {
  const { x, y, radius } = orb;
  disc(orb, radius + 9, SUN.halo, 'sun', 0.16, put);
  disc(orb, radius + 5, SUN.halo, 'sun', 0.22, put);
  const turn = (Math.floor(time * 1.5) * Math.PI) / 48;
  for (let i = 0; i < 12; i++) {
    const angle = (i * Math.PI) / 6 + turn;
    for (let k = 0; k < (i % 2 ? 3 : 5); k++) {
      const out = radius + 4 + k;
      put(x + Math.cos(angle) * out, y + Math.sin(angle) * out, 1, 1, SUN.ray, 'sun', 1);
    }
  }
  disc(orb, radius, SUN.disc, 'sun', 1, put);
  put(x - 6, y - 5, 4, 1, SUN.shine, 'sun', 1);
  put(x - 7, y - 4, 2, 3, SUN.shine, 'sun', 1);
}

function moon(orb: Orb, put: Put): void {
  disc(orb, orb.radius + 10, MOON.halo, 'moon', 0.045, put);
  disc(orb, orb.radius + 5, MOON.halo, 'moon', 0.07, put);
  disc(orb, orb.radius, MOON.disc, 'moon', 1, put);
  for (const [dx, dy, w, h] of CRATERS) put(orb.x + dx, orb.y + dy, w, h, MOON.crater, 'moon', 1);
}

/** How far the birds have gone after a send, 0 to 1: up over 1.4 seconds, and back by the fifth. */
const flownOff = (sinceSend = Number.POSITIVE_INFINITY) =>
  sinceSend < 5 ? smooth(clamp(sinceSend / 1.4)) * (1 - smooth(clamp((sinceSend - 3.2) / 1.8))) : 0;

/** A loose flock crossing the sky over the words, veering from the pointer and taking off when a message is sent. */
function birds(frame: MeadowFrame, orb: Orb | undefined, put: Put): void {
  const { width, height, time, words, pointer } = frame;
  const sky = words?.top ?? height;
  if (sky < BIRD_ROWS) return;
  const fit = Math.min(1, (sky - 2) / FLOCK_REACH);
  const gone = flownOff(frame.sinceSend);
  // The flock laps the page and 75 pixels past each side. Mockup: it began half a page further back, but time 0 is
  // the still picture, so there it is over the middle.
  const flockX = ((time * 11 + width / 2 + 75) % (width + 150)) - 75;
  const flockY = 34 + Math.sin(time * 0.35) * 13;
  const { bird, birdOverMoon } = coloursOf(frame);
  const colorAt = (x: number, y: number) => {
    if (frame.theme === 'light') return bird;
    const isOverMoon = orb && (x - orb.x) ** 2 + (y - orb.y) ** 2 <= (orb.radius + 0.4) ** 2;
    return isOverMoon ? birdOverMoon : bird;
  };
  for (let i = 0; i < FLOCK; i++) {
    const dx = (i / (FLOCK - 1) - 0.5) * 112 + (rnd(i + 11) - 0.5) * 10;
    const dy = (rnd(i + 31) - 0.5) * 38;
    const own = rnd(i + 51);
    const drift = time * (0.5 + own * 0.4) + i * 2.4;
    let x = flockX + dx + Math.sin(drift) * 8 + gone * (dx * 2.5 + 60);
    let y = (flockY + dy + Math.cos(drift * 0.8) * 5) * fit - gone * (60 + own * 50);
    if (pointer) {
      const away = Math.hypot(x - pointer.x, y - pointer.y) + 0.1;
      const push = (Math.max(0, 30 - away) / away) * pointer.strength;
      x += (x - pointer.x) * push;
      y += (y - pointer.y) * push;
    }
    const X = Math.round(x);
    // A wing hangs a pixel under the body, so the body stays two rows over the words.
    const Y = Math.min(sky - 2, Math.round(y));
    const isGliding = Math.sin(time * 0.7 + i * 1.9) > 0.45;
    const pose = isGliding ? 1 : [0, 1, 2, 1][Math.floor(time * (7 + own * 3) + i) % 4];
    const isBig = own > 0.45;
    const body = isBig
      ? [
          [0, 0],
          [1, 0],
        ]
      : [[0, 0]];
    for (const [px, py] of [...body, ...(isBig ? BIG_WINGS : SMALL_WINGS)[pose]])
      put(X + px, Y + py, 1, 1, colorAt(X + px, Y + py), 'bird', 1);
  }
}

/** How far a blade's tip leans, in art pixels: the wind, the pointer parting it, and the gust of a send rolling by. */
function lean(b: Blade, { width, height, time, pointer, sinceSend }: MeadowFrame): number {
  const wind = (noise(b.x * 0.018 - time * 0.55, b.layer * 3, time * 0.12) - 0.42) * 13;
  let out = wind + Math.sin(time * 2.2 + b.x * 0.2 + b.phase) * 0.8;
  if (pointer && height - pointer.y < 55) {
    const dx = b.x - pointer.x;
    out += Math.sign(dx) * Math.max(0, 22 - Math.abs(dx)) * 0.45 * pointer.strength;
  }
  if (sinceSend !== undefined && sinceSend < 2.5) out += 14 * Math.exp(-(((b.x - sinceSend * width * 0.6) / 26) ** 2));
  return out;
}

/** One layer of grass. A blade curves as it leans, and its pixels that share a column go down as one rectangle. */
function grass(layer: Blade[], frame: MeadowFrame, put: Put): void {
  const room = groundRows(frame);
  const scale = Math.min(1, room / GRASS_ROWS);
  for (const b of layer) {
    // A flower stands three rows over its blade.
    const rows = Math.min(Math.round(b.height * scale), room - (b.flowers ? 3 : 0));
    if (rows < 1) continue;
    const tip = lean(b, frame);
    const columnAt = (row: number) => Math.round(b.x + tip * (row / rows) ** 2);
    const color = coloursOf(frame).grass[b.layer];
    for (let from = 0; from < rows; ) {
      let to = from + 1;
      while (to < rows && columnAt(to) === columnAt(from)) to++;
      put(columnAt(from), frame.height - to, 1, to - from, color, 'grass', 1);
      from = to;
    }
    if (!b.flowers) continue;
    put(columnAt(rows), frame.height - rows - 3, 1, 3, coloursOf(frame).flower, 'flower', 1);
    put(columnAt(rows) - 1, frame.height - rows - 2, 3, 1, coloursOf(frame).flower, 'flower', 1);
  }
}

/** The quail walking across with her chicks behind her, each where there are rows enough to clear the words. */
function walkers(frame: MeadowFrame, put: Put): void {
  const { width, height, time } = frame;
  const room = groundRows(frame);
  const feathers = frame.theme === 'light' ? QUAIL_LIGHT : QUAIL_DARK;
  // They start where the still picture has them: right of the middle, and whole on a narrow page.
  const start = Math.min(width * 0.72, width - QUAIL_W - 4);
  const x = ((time * 9 + start + 60) % (width + 190)) - 60;
  if (room >= QUAIL_ROWS) {
    const isUp = Math.floor(time * 5) % 2 === 1;
    for (const r of isUp ? STAND_RUNS : STEP_RUNS)
      put(Math.round(x) + r.x, height - 50 - (isUp ? 1 : 0) + r.y, r.w, 1, feathers[r.ch], 'quail', 1);
  }
  if (room < CHICK_ROWS) return;
  for (let i = 0; i < CHICKS; i++) {
    const left = Math.round(x - 13 - i * 12 - Math.sin(time * 0.9 + i * 2) * 2);
    const hop = Math.floor(time * 8 + i * 1.7) % 2;
    for (const r of CHICK_RUNS)
      put(left + r.x, height - 25 - hop + r.y, r.w, 1, feathers[CHICK_COLOR[r.ch]], 'chick', 1);
  }
}

/** Where drifting light `i` hangs, before it moves. */
const lightAt = (i: number, { width, height }: MeadowFrame) => ({
  x: rnd(i) * width,
  y: height - 8 - rnd(i + 40) * height * 0.42,
  own: rnd(i + 80),
});

/** How much of a drifting light shows: it fades out over six pixels as it nears the words, rather than blink out. */
const shownBy = (words: Box | undefined, x: number, y: number) => clamp((gapTo(words, x, y) - 1) / 6);

function seeds(frame: MeadowFrame, put: Put): void {
  const { width, time, words } = frame;
  for (let i = 0; i < LIGHTS; i++) {
    const { x: x0, y: y0, own } = lightAt(i, frame);
    const x = Math.floor(((x0 + time * (5 + own * 7)) % (width + 10)) - 5);
    const y = Math.floor(y0 + Math.cos(time * 0.5 * (own + 0.4) + own * 9) * 9 - Math.sin(time * 0.3 + own * 8) * 6);
    const alpha = 0.75 * shownBy(words, x, y);
    if (alpha === 0) continue;
    put(x, y, 1, 1, SEED, 'seed', alpha);
    put(x - 1, y - 1, 3, 1, SEED, 'seed', alpha);
  }
}

function fireflies(frame: MeadowFrame, put: Put): void {
  const { time, words } = frame;
  for (let i = 0; i < LIGHTS; i++) {
    const { x: x0, y: y0, own } = lightAt(i, frame);
    const x = Math.floor(x0 + Math.sin(time * 0.4 * (own + 0.4) + own * 20) * 14);
    const y = Math.floor(y0 + Math.cos(time * 0.5 * (own + 0.4) + own * 9) * 9);
    const glow = Math.max(0, Math.sin(time * (0.8 + own) + own * 30)) ** 2;
    const alpha = glow * shownBy(words, x, y);
    if (glow < 0.05 || alpha === 0) continue;
    put(x, y, 1, 1, FIREFLY, 'firefly', alpha);
    put(x - 1, y, 3, 1, FIREFLY, 'firefly', alpha * 0.22);
    put(x, y - 1, 1, 3, FIREFLY, 'firefly', alpha * 0.22);
    put(x - 1, y - 1, 3, 3, FIREFLY, 'firefly', alpha * 0.22);
  }
}

/**
 * The page and its words in art pixels, from their edges in CSS pixels: the size covers the whole page, and the words'
 * box holds every part that has a size, with a little air round it.
 */
export function artLayout(page: Box, parts: Box[]): Pick<MeadowFrame, 'width' | 'height' | 'words'> {
  const shown = parts.filter((p) => p.right > p.left && p.bottom > p.top);
  const words = shown.length
    ? {
        left: Math.floor((Math.min(...shown.map((p) => p.left)) - page.left) / MEADOW_PX) - WORDS_AIR,
        top: Math.floor((Math.min(...shown.map((p) => p.top)) - page.top) / MEADOW_PX) - WORDS_AIR,
        right: Math.ceil((Math.max(...shown.map((p) => p.right)) - page.left) / MEADOW_PX) + WORDS_AIR,
        bottom: Math.ceil((Math.max(...shown.map((p) => p.bottom)) - page.top) / MEADOW_PX) + WORDS_AIR,
      }
    : undefined;
  return {
    width: Math.max(0, Math.ceil((page.right - page.left) / MEADOW_PX)),
    height: Math.max(0, Math.ceil((page.bottom - page.top) / MEADOW_PX)),
    words,
  };
}
