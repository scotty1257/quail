/**
 * The weather card's 14 by 14 icons, one per kind of weather (src/interaction/weather.ts WeatherKind), shared by the
 * page, which draws them as pixel art, and the terminal, which draws them as half blocks, so both show the same icon.
 * Ported from the approved mockup (docs/superpowers/specs/2026-12-20-weather-card-mockups/index.html, `icon()`).
 *
 * A frame is rows of palette characters, as the sprites are (src/art/sprite.ts); '.' is see-through. The keys: w the
 * cloud, v its shade (and the fog's bands), y the sun and the lightning, r a rain drop, s a snowflake, m the moon.
 */

import { COVEY, EGG_DARK, RISK } from './palette';
import { FEATHERS_DARK } from './sprite';

/** The kinds of weather an icon is drawn for; the same names as WeatherKind, which src/art may not import. */
export type WeatherIconKind = 'clear' | 'night' | 'partly' | 'cloudy' | 'fog' | 'rain' | 'snow' | 'storm';

/** An icon's width and height in pixels. */
export const WEATHER_ICON_SIZE = 14;

/**
 * The icon colours on a dark background: the clouds are Fjord's teal-grey, the sun Covey's amber, the rain its slate
 * blue, and the snow and moon the quail's white and the egg's cream.
 */
export const WEATHER_ICON_DARK: Record<string, string> = {
  w: '#b9c8c8',
  v: '#7f9595',
  y: RISK.dark.write,
  r: COVEY.dark.accent,
  s: FEATHERS_DARK.w,
  m: EGG_DARK.shell,
};

/** The same keys on a light background, a step deeper so each mark still stands off the page. */
export const WEATHER_ICON_LIGHT: Record<string, string> = {
  w: '#93a7a7',
  v: '#6d8383',
  y: '#c98a1e',
  r: COVEY.light.accent,
  s: '#7d90ad',
  m: '#8a7a4c',
};

/**
 * How many frames each icon has before it repeats. The page's frame clock counts frames of about 90 ms, as the mockup
 * did; a kind whose period is 1 holds still.
 */
export const WEATHER_ICON_PERIOD: Record<WeatherIconKind, number> = {
  clear: 8,
  night: 1,
  partly: 1,
  cloudy: 32,
  fog: 16,
  rain: 7,
  snow: 14,
  storm: 7,
};

const CLOUD = [
  '....wwww......',
  '...wwwwwwww...',
  '..wwwwwwwwww..',
  '.wwwwwwwwwwww.',
  '.vwwwwwwwwwwv.',
  '..vvvvvvvvvv..',
];

/** The bolt under a storm cloud, as [x, y] pixels. */
const BOLT: [number, number][] = [
  [7, 7],
  [6, 8],
  [5, 9],
  [6, 9],
  [7, 9],
  [6, 10],
  [5, 11],
];

/** A blank grid to draw on, and a pen that ignores pixels off its edge. */
function canvas() {
  const grid = Array.from({ length: WEATHER_ICON_SIZE }, () => Array<string>(WEATHER_ICON_SIZE).fill('.'));
  const px = (x: number, y: number, key: string) => {
    if (x >= 0 && x < WEATHER_ICON_SIZE && y >= 0 && y < WEATHER_ICON_SIZE) grid[y][x] = key;
  };
  return { grid, px };
}

type Pen = (x: number, y: number, key: string) => void;

function cloud(px: Pen, dy: number, dx = 0) {
  CLOUD.forEach((row, y) => {
    [...row].forEach((key, x) => {
      if (key !== '.') px(x + dx, y + dy, key);
    });
  });
}

/** A sun of radius `r` round (cx, cy), with eight rays whose four straight ones reach out a pixel every other beat. */
function sun(px: Pen, cx: number, cy: number, r: number, rays: boolean, f: number) {
  for (let y = 0; y < WEATHER_ICON_SIZE; y++)
    for (let x = 0; x < WEATHER_ICON_SIZE; x++) if ((x - cx) ** 2 + (y - cy) ** 2 <= r * r) px(x, y, 'y');
  if (!rays) return;
  const reach = (f >> 2) % 2 ? 6 : 5;
  const ends: [number, number][] = [
    [0, -reach],
    [reach, 0],
    [0, reach],
    [-reach, 0],
    [4, -4],
    [4, 4],
    [-4, 4],
    [-4, -4],
  ];
  for (const [a, b] of ends) px(Math.round(cx + a), Math.round(cy + b), 'y');
}

/** A crescent: a disc with a smaller one taken out of its upper right. */
function moon(px: Pen) {
  for (let y = 0; y < WEATHER_ICON_SIZE; y++)
    for (let x = 0; x < WEATHER_ICON_SIZE; x++)
      if ((x - 6) ** 2 + (y - 7) ** 2 <= 25 && (x - 9) ** 2 + (y - 5) ** 2 > 18) px(x, y, 'm');
}

/** Three bands under a cloud, each shifting a pixel sideways in turn. */
function fog(px: Pen, f: number) {
  cloud(px, 1);
  [8, 10, 12].forEach((y, i) => {
    for (let x = 1; x < 12; x++) px(x + (((f >> 3) + i) % 2), y, 'v');
  });
}

/** A cloud with four columns of falling drops or drifting flakes; a storm keeps two columns of drops and a bolt. */
function falling(px: Pen, kind: 'rain' | 'snow' | 'storm', f: number) {
  cloud(px, 1);
  for (let i = 0; i < 4; i++) {
    const x = 2 + i * 3;
    if (kind === 'snow') {
      const y = 7 + (((f >> 1) + i * 3) % 7);
      px(x + ((y >> 1) % 2), y, 's');
    } else if (kind === 'rain' || (i !== 1 && i !== 2)) {
      const y = 7 + ((f + i * 4) % 7);
      px(x, y, 'r');
      if (y < 13) px(x, y + 1, 'r');
    }
  }
  if (kind === 'storm') for (const [x, y] of BOLT) px(x, y, 'y');
}

/**
 * The icon for a kind of weather at a frame of the clock, as WEATHER_ICON_SIZE rows of palette characters. Any frame
 * number will do: it is taken as a whole number round the kind's period (WEATHER_ICON_PERIOD), so the same frame
 * always draws the same icon and a still card (Reduce Motion, the terminal) passes 0.
 */
export function weatherIcon(kind: WeatherIconKind, frame: number): string[] {
  const period = WEATHER_ICON_PERIOD[kind];
  const f = (((Math.floor(frame) % period) + period) % period) | 0;
  const { grid, px } = canvas();
  if (kind === 'clear') sun(px, 6.5, 6.5, 3.2, true, f);
  else if (kind === 'night') moon(px);
  else if (kind === 'partly') {
    sun(px, 9, 4.5, 3.3, false, f);
    cloud(px, 6);
  } else if (kind === 'cloudy') cloud(px, 4, (f >> 4) % 2);
  else if (kind === 'fog') fog(px, f);
  else falling(px, kind, f);
  return grid.map((row) => row.join(''));
}
