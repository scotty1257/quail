import { pixelRuns } from '../../../src/art/sprite';
import type { WeatherKind } from '../../../src/interaction/weather';
import type { Theme } from '../theme';
import { QUAIL, QUAIL_DARK, QUAIL_LIGHT } from './quail';

/**
 * The weather card's scene: Home's quail standing out in today's weather, as a list of rectangles in art pixels for
 * the card to paint on a canvas (views/WeatherView.tsx). Pure, so a test can ask what a frame draws without a canvas.
 * Ported from the approved mockup (docs/superpowers/specs/2026-12-20-weather-card-mockups/index.html, `scene()`).
 *
 * Everything moves in whole art pixels and is a function of the frame alone, so a frame always draws the same
 * picture and a still card (Reduce Motion, a server render) is frame 0. A storm's bolt is a mark in the sky, never a
 * flash of the whole card, for photosensitivity.
 */

/** The scene's height in art pixels. */
export const SCENE_H = 46;

/** What a rectangle is part of, so a test can find the umbrella or the drops. */
export type ScenePart =
  | 'sky'
  | 'sun'
  | 'moon'
  | 'star'
  | 'cloud'
  | 'ground'
  | 'pole'
  | 'quail'
  | 'cap'
  | 'umbrella'
  | 'drop'
  | 'flake'
  | 'splash'
  | 'bolt'
  | 'fog';

/** One rectangle of colour, in whole art pixels, inside the scene. */
export interface SceneRect {
  x: number;
  y: number;
  w: number;
  h: number;
  color: string;
  part: ScenePart;
}

/**
 * The sky for each kind in each theme, top then the lower band behind the ground: one flat colour each, so the words
 * over it have a known contrast (test/web-weather.test.ts holds them to 4.5:1). A night sky is dark in both themes.
 * A partly cloudy day has a clear day's sky, with clouds over it.
 */
export const SKY: Record<Theme, Record<WeatherKind, [string, string]>> = {
  dark: {
    clear: ['#1f4a5c', '#2a5d70'],
    partly: ['#1f4a5c', '#2a5d70'],
    cloudy: ['#2b3b41', '#34474d'],
    rain: ['#22333d', '#2a3e49'],
    storm: ['#1c2530', '#25303d'],
    snow: ['#2f4049', '#3a4e58'],
    fog: ['#38474a', '#435457'],
    night: ['#101b30', '#16243d'],
  },
  light: {
    clear: ['#a9d6e6', '#c3e4ee'],
    partly: ['#a9d6e6', '#c3e4ee'],
    cloudy: ['#c2cfd1', '#d0dbdc'],
    rain: ['#aabfc9', '#bccfd7'],
    storm: ['#a3aebb', '#b4bfca'],
    snow: ['#cbdce3', '#dbe8ed'],
    fog: ['#ccd6d6', '#d9e1e1'],
    night: ['#101b30', '#16243d'],
  },
};

/** The icons' cloud (src/art/weather.ts), w lit and v shaded, drawn here at 2 or 3 art pixels a cell. */
const CLOUD = [
  '....wwww......',
  '...wwwwwwww...',
  '..wwwwwwwwww..',
  '.wwwwwwwwwwww.',
  '.vwwwwwwwwwwv.',
  '..vvvvvvvvvv..',
];

/** The umbrella's canopy: a the plum, b its ribs. 26 by 8. */
const DOME = [
  '............aa............',
  '........aaaaaaaaaa........',
  '.....aaabbaaaaaabbaaa.....',
  '...aaaabbaaaaaaaabbaaaa...',
  '..aaaabbaaaaaaaaaabbaaaa..',
  '.aaaaabbaaaaaaaaaabbaaaaa.',
  'aaaaaabbaaaaaaaaaabbaaaaaa',
  'a..aa..bb..aaaa..bb..aa..a',
];
const DOME_W = DOME[0].length;

/** A fixed noise in [0, 1) for a seed, so the stars, drops and grass are in the same places every frame. */
const rnd = (n: number) => {
  const x = Math.sin(n * 127.1 + 11.7) * 43758.5453;
  return x - Math.floor(x);
};

/**
 * The art pixels at the scene's right edge that the quail, its umbrella and its snow cap stand in. The words over the
 * sky stop this far from the card's right edge (app.css, .weather-headline), so a long place never runs over the bird.
 */
export const QUAIL_ROOM = 52;

/**
 * The sun's and the moon's centres, in art pixels in from the right edge and down from the top: in the quail's room,
 * right of its head and above its bill, where neither touches the bird in any frame (its bob included) and the sun's
 * rays on the right are cut by the card's edge. Mockup: the middle of the sky, where a long place ran under them.
 */
const SUN_AT = { x: 8, y: 7 };
const MOON_AT = { x: 8, y: 8 };

/** Where the ground starts, from the top. */
const groundY = SCENE_H - 6;
/** The quail's top left: it stands on the ground, QUAIL_ROOM art pixels in from the right. */
const birdAt = (width: number) => ({ x: width - QUAIL_ROOM, y: groundY - 31 });

/**
 * The part of the scene the umbrella shelters, in art pixels: the canopy's columns, from its top down. No drop or
 * splash is drawn in it.
 */
export function sceneShelter(width: number): { left: number; right: number; top: number } {
  const bird = birdAt(width);
  return { left: bird.x + 15, right: bird.x + 15 + DOME_W, top: bird.y - 5 };
}

/** The quail's runs of colour, worked out once: the bird is the same 40 by 32 in every frame. */
const QUAIL_RUNS = pixelRuns(QUAIL);
/** The same with the eye shut (its glint and pupil in the crown's colour), for a blink. */
const BLINK_RUNS = pixelRuns(QUAIL.map((row) => row.replace(/[ei]/g, 'h')));
/** The canopy's runs. */
const DOME_RUNS = pixelRuns(DOME);
/** The cloud's runs. */
const CLOUD_RUNS = pixelRuns(CLOUD);

/** The scene for a card `width` art pixels wide, of a kind of weather, in a theme, at a frame of the clock. */
export function weatherScene(width: number, kind: WeatherKind, theme: Theme, frame: number): SceneRect[] {
  const W = Math.max(1, Math.floor(width));
  const H = SCENE_H;
  const f = Math.max(0, Math.floor(frame));
  const out: SceneRect[] = [];
  /** A rectangle, rounded to whole art pixels and clipped to the scene; nothing when none of it is inside. */
  const R = (x: number, y: number, w: number, h: number, color: string, part: ScenePart) => {
    const x0 = Math.max(0, Math.round(x));
    const y0 = Math.max(0, Math.round(y));
    const x1 = Math.min(W, Math.round(x) + w);
    const y1 = Math.min(H, Math.round(y) + h);
    if (x1 > x0 && y1 > y0) out.push({ x: x0, y: y0, w: x1 - x0, h: y1 - y0, color, part });
  };

  const night = kind === 'night';
  const dark = theme === 'dark' || night;
  const sky = SKY[theme][kind];
  const wet = kind === 'rain' || kind === 'storm';
  const bird = birdAt(W);
  const shelter = sceneShelter(W);
  const sheltered = (x: number, y: number) => wet && x >= shelter.left && x < shelter.right && y > shelter.top - 2;

  R(0, 0, W, H, sky[0], 'sky');
  R(0, H - 22, W, 22, sky[1], 'sky');

  // The sun and the moon sit in the quail's corner, right of its head, so nothing bright is ever under the words.
  if (kind === 'clear' || kind === 'partly') sun(R, W - SUN_AT.x, SUN_AT.y, dark, f);
  if (night) stars(R, W, H, f);

  // Clouds drift a pixel every 16 frames, behind the bird. A clear day has one small one; a storm's are darker.
  if (!night && kind !== 'fog') {
    const n = kind === 'clear' ? 1 : kind === 'partly' ? Math.ceil(W / 84) : Math.ceil(W / 42);
    const storm = kind === 'storm';
    const lit = storm ? (dark ? '#3a4656' : '#8895a3') : dark ? '#4b6067' : '#eef4f5';
    const shade = storm ? (dark ? '#303b49' : '#7c8997') : dark ? '#3e5259' : '#dbe6e8';
    for (let i = 0; i < n; i++) {
      const x = Math.round((i * 46 + rnd(i + 3) * 18 + (f >> 4)) % (W + 60)) - 40;
      const y = kind === 'clear' ? 20 : (i % 2) * 4 - 3;
      const s = i % 3 ? 2 : 3;
      for (const r of CLOUD_RUNS) R(x + r.x * s, y + r.y * s, r.w * s, s, r.ch === 'w' ? lit : shade, 'cloud');
    }
  }

  const ground =
    kind === 'snow'
      ? dark
        ? ['#c9d6dc', '#aebfc7']
        : ['#fbfdfd', '#e2ecf0']
      : dark
        ? ['#2f4a3e', '#263d33']
        : ['#8fae8a', '#7b9b78'];
  R(0, groundY, W, 6, ground[0], 'ground');
  for (let i = 0; i < W / 6; i++)
    R(rnd(i + 40) * W, groundY + 1 + Math.floor(rnd(i + 70) * 4), 2, 1, ground[1], 'ground');

  // The bird: it blinks once every 40 frames (never on frame 0, which a still card holds) and, on a clear day, bobs now and then. In the wet it holds an umbrella.
  const feathers = dark ? QUAIL_DARK : QUAIL_LIGHT;
  const bob = kind === 'clear' && f % 48 > 43 ? 1 : 0;
  if (wet) R(bird.x + 27, bird.y + 1, 1, 30, dark ? '#d5dde8' : '#3a302a', 'pole');
  for (const r of f % 40 === 39 ? BLINK_RUNS : QUAIL_RUNS)
    R(bird.x + r.x, bird.y + r.y - (bob && r.y < 29 ? 1 : 0), r.w, 1, feathers[r.ch], 'quail');
  if (kind === 'snow') {
    R(bird.x + 29, bird.y, 4, 1, '#ffffff', 'cap');
    R(bird.x + 27, bird.y + 1, 8, 1, '#ffffff', 'cap');
    R(bird.x + 8, bird.y + 14, 10, 1, '#ffffff', 'cap');
  }
  if (wet) {
    const plum = dark ? ['#d3a6da', '#b487bb'] : ['#6b3a72', '#83508a'];
    for (const r of DOME_RUNS) R(shelter.left + r.x, shelter.top + r.y, r.w, 1, plum[r.ch === 'a' ? 0 : 1], 'umbrella');
  }

  if (wet || kind === 'snow') falling(R, W, kind === 'snow', dark, f, sheltered);
  if (kind === 'storm' && f % 44 > 36) {
    let x = W - 74;
    for (let i = 0; i < 16; i++) {
      R(x, 10 + i, 2, 1, dark ? '#e3b46a' : '#fff3c4', 'bolt');
      x += i === 7 ? 4 : -(i % 2);
    }
  }
  if (kind === 'fog') {
    const band = dark ? '#526467' : '#eaf0f0';
    for (let i = 0; i < 5; i++) {
      const drift = ((f >> (2 + (i % 2))) * (i % 2 ? 1 : -1)) % 70;
      for (let k = -1; k < 3; k++) R(k * 70 + drift + i * 13, 12 + i * 7, 44 + i * 3, 2, band, 'fog');
    }
  }
  return out;
}

type Pen = (x: number, y: number, w: number, h: number, color: string, part: ScenePart) => void;

/** A sun round (cx, cy) with eight rays, every other one reaching two pixels further, swapping every 8 frames. */
function sun(R: Pen, cx: number, cy: number, dark: boolean, f: number) {
  const c = dark ? '#e3b46a' : '#f2c14e';
  for (let y = -9; y <= 9; y++)
    for (let x = -9; x <= 9; x++) if (x * x + y * y <= 58) R(cx + x, cy + y, 1, 1, c, 'sun');
  const o = (f >> 3) % 2;
  for (let i = 0; i < 8; i++) {
    const a = (i * Math.PI) / 4;
    for (let r = 10; r < 12 + (i % 2 === o ? 2 : 0); r++) R(cx + Math.cos(a) * r, cy + Math.sin(a) * r, 1, 1, c, 'sun');
  }
}

/** Stars over the sky, one in nine bright at a time, the bright ones moving on every 8 frames, and a crescent moon. */
function stars(R: Pen, W: number, H: number, f: number) {
  for (let i = 0; i < Math.round(W / 7); i++) {
    const x = Math.floor(rnd(i) * W);
    const y = Math.floor(rnd(i + 90) * (H - 20));
    R(x, y, 1, 1, ((f >> 3) + i) % 9 ? '#8ea3c2' : '#f4efe6', 'star');
  }
  const cx = W - MOON_AT.x;
  for (let y = -8; y <= 8; y++)
    for (let x = -8; x <= 8; x++)
      if (x * x + y * y <= 60 && (x - 4) ** 2 + (y + 3) ** 2 > 46) R(cx + x, MOON_AT.y + y, 1, 1, '#e9dcc4', 'moon');
}

/**
 * Rain falling three pixels a frame, with splashes on the ground, or snow drifting down and sideways; nothing falls
 * where the umbrella shelters.
 */
function falling(
  R: Pen,
  W: number,
  snow: boolean,
  dark: boolean,
  f: number,
  sheltered: (x: number, y: number) => boolean,
) {
  const n = Math.round(W * (snow ? 0.28 : 0.34));
  const c = snow ? (dark ? '#e0ecec' : '#ffffff') : dark ? '#5f7f98' : '#7f9db0';
  const fall = groundY + 2;
  for (let i = 0; i < n; i++) {
    let x = Math.floor(rnd(i + 200) * W);
    let y: number;
    if (snow) {
      y = Math.floor((rnd(i + 300) * fall + f * 0.5 * (0.7 + rnd(i) * 0.5)) % fall);
      x = (x + [0, 1, 1, 0][(y >> 2) % 4]) % W;
    } else y = Math.floor((rnd(i + 300) * fall + f * 3) % fall);
    if (sheltered(x, y)) continue;
    R(x, y, 1, snow ? 1 : 3, c, snow ? 'flake' : 'drop');
  }
  if (snow) return;
  for (let i = 0; i < W / 14; i++) {
    const p = (f + i * 3) % 8;
    const x = Math.floor(rnd(i + 500) * W);
    if (p >= 3) continue;
    for (const at of [x - p, x + p]) if (!sheltered(at, groundY + 2)) R(at, groundY + 2, 1, 1, c, 'splash');
  }
}
