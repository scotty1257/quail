import { MAP_MAX_ELEVATION, MAP_MAX_PROFILE } from '../../interaction/map';
import { getJson } from './http';
import { haversine } from './units';

/**
 * How long the elevations may take. They only draw a profile beside a route that is already found, and the service
 * answers in a few tenths of a second, so a slow one is not worth keeping the answer waiting for.
 */
export const ELEVATION_TIMEOUT = 3000;

/**
 * The side of one square of Open-Meteo's elevation data (Copernicus GLO-90), in metres. Samples closer together than
 * this read the same square twice, which draws a staircase and sends more points than the answer needs.
 */
const SQUARE = 90;

/**
 * How far the ground must turn back, in metres, before it counts as a new climb or descent. The elevations are whole
 * metres, off by up to about four, and include trees and roofs, so adding up every rise would give a flat riverside
 * path a hill's climb. Five metres is just past that error, and under any hill a rider would mention.
 */
const REVERSAL = 5;

type Vertex = [lat: number, lon: number];

const metresBetween = (a: Vertex, b: Vertex) => haversine({ lat: a[0], lon: a[1] }, { lat: b[0], lon: b[1] });

/**
 * Points at equal distances along the line, both ends included: one for each square of the elevation data the route
 * crosses, and at most what one request takes. A routing server sets its vertices close together in bends and far
 * apart on straight roads, so taking every k-th vertex would stretch the bends. None for a line with no length.
 */
function evenlySpaced(route: Vertex[]): Vertex[] {
  const lengths = route.slice(1).map((vertex, i) => metresBetween(route[i], vertex));
  const total = lengths.reduce((sum, length) => sum + length, 0);
  if (total === 0) return [];
  const count = Math.min(MAP_MAX_PROFILE, Math.max(2, Math.ceil(total / SQUARE) + 1));
  let leg = 0;
  let before = 0;
  return Array.from({ length: count }, (_, i): Vertex => {
    if (i === count - 1) return route[route.length - 1];
    const at = (total * i) / (count - 1);
    while (leg < lengths.length - 1 && before + lengths[leg] < at) before += lengths[leg++];
    const [a, b] = [route[leg], route[leg + 1]];
    const part = lengths[leg] === 0 ? 0 : (at - before) / lengths[leg];
    return [a[0] + (b[0] - a[0]) * part, a[1] + (b[1] - a[1]) * part];
  });
}

/** The elevations where the ground turns from up to down or back, with both ends; none when it never leaves level. */
function turningPoints(profile: number[]): number[] {
  const turns: number[] = [];
  let low = profile[0];
  let high = profile[0];
  let rising: boolean | undefined;
  for (const height of profile) {
    low = Math.min(low, height);
    high = Math.max(high, height);
    if (rising !== true && height - low >= REVERSAL) {
      turns.push(low);
      rising = true;
      high = height;
    } else if (rising !== false && high - height >= REVERSAL) {
      turns.push(high);
      rising = false;
      low = height;
    }
  }
  if (rising !== undefined) turns.push(rising ? high : low);
  return turns;
}

/** The metres gained and lost along a profile, leaving out reversals too small to be more than error (REVERSAL). */
export function climbOf(profile: number[]): { climb: number; descent: number } {
  const turns = turningPoints(profile);
  let climb = 0;
  let descent = 0;
  for (let i = 1; i < turns.length; i++) {
    const change = turns[i] - turns[i - 1];
    if (change > 0) climb += change;
    else descent -= change;
  }
  return { climb, descent };
}

const isElevation = (v: unknown): v is number =>
  typeof v === 'number' && Number.isFinite(v) && Math.abs(v) <= MAP_MAX_ELEVATION;

/** The elevations of a reply, or undefined unless there is a sound one for every point: a gap would shift the rest. */
function readElevations(reply: { elevation?: unknown } | null, count: number): number[] | undefined {
  const heights = reply?.elevation;
  return Array.isArray(heights) && heights.length === count && heights.every(isElevation) ? heights : undefined;
}

/**
 * The climb of a route from Open-Meteo, the keyless service the weather comes from: elevations in metres evenly
 * spaced along it, with the metres gained and lost. It is one request of at most 100 points, the service's limit
 * (checked 2026-12-24), and it sends the points and nothing else, to four decimal places: about 11 m, well inside one
 * square of the data. Undefined on any failure, since a route without its profile is still the answer.
 */
export async function routeProfile(
  route: Vertex[],
  signal: AbortSignal,
): Promise<{ profile: number[]; climb: number; descent: number } | undefined> {
  const points = evenlySpaced(route);
  if (points.length < 2) return undefined;
  const degrees = (axis: 0 | 1) => points.map((point) => point[axis].toFixed(4)).join(',');
  const url = `https://api.open-meteo.com/v1/elevation?latitude=${degrees(0)}&longitude=${degrees(1)}`;
  try {
    const limit = AbortSignal.any([signal, AbortSignal.timeout(ELEVATION_TIMEOUT)]);
    const profile = readElevations(await getJson<{ elevation?: unknown } | null>(url, limit), points.length);
    return profile && { profile, ...climbOf(profile) };
  } catch {
    return undefined;
  }
}
