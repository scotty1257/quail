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
 * How far the ground must turn back, in metres, before it counts as a new climb or descent. Adding up every rise would
 * give a flat riverside path a hill's climb, since the elevations are whole metres and include trees and roofs. Five
 * is a judgement from one recorded line across Portland (test/route-steps.test.ts), which wobbles by about 1 m on the
 * flat and 3 m on its slopes, and it is under any hill a rider would mention. It is no bound on the data's error:
 * where that swings by five metres or more from one sample to the next, some of it is still counted.
 */
const REVERSAL = 5;

/**
 * The data measures the top of what stands on the ground, so among towers it gives roofs: Times Square is at 135 m in
 * it and at 16 m on foot. Roofs show as a rise and a fall of at least STEEP (a grade: 0.2 is 20%) within NEAR samples of
 * each other, which paths and roads hardly do. Both numbers are from 19 recorded walks (2026-12-24): they catch
 * Midtown, Wall Street and the Chicago Loop, and let real hills through, Positano's 398 m climb too. Three hill walks
 * whose data swings as much were caught with them. Lower buildings pass: their error stays in the climb.
 */
const STEEP = 0.2;
const NEAR = 5;

type Vertex = [lat: number, lon: number];

const metresBetween = (a: Vertex, b: Vertex) => haversine({ lat: a[0], lon: a[1] }, { lat: b[0], lon: b[1] });

/**
 * The same longitude, or difference of two, between -180 and 180. A line over the 180th meridian goes from 179.9 to
 * -179.9, which read as plain numbers is the long way round the world.
 */
const wrapped = (degrees: number) => (degrees > 180 ? degrees - 360 : degrees < -180 ? degrees + 360 : degrees);

/** The metres from each vertex of a line to the next. */
const legsOf = (line: Vertex[]) => line.slice(1).map((vertex, i) => metresBetween(line[i], vertex));
const lengthOf = (line: Vertex[]) => legsOf(line).reduce((sum, length) => sum + length, 0);

/**
 * Points at equal distances along the line, both ends included: one for each square of the elevation data the route
 * crosses, and at most what one request takes. A routing server sets its vertices close together in bends and far
 * apart on straight roads, so taking every k-th vertex would stretch the bends. None for a line with no length.
 */
function evenlySpaced(route: Vertex[]): Vertex[] {
  const lengths = legsOf(route);
  const total = lengthOf(route);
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
    return [a[0] + (b[0] - a[0]) * part, wrapped(a[1] + wrapped(b[1] - a[1]) * part)];
  });
}

/**
 * The elevations where the ground turns from up to down or back, from the first climb or descent's foot or top to the
 * last one's; none when it never leaves level. Those two are not always the route's ends: a dip or a rise smaller than
 * REVERSAL before the first or after the last is left out, as it is anywhere else.
 */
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

/** Whether a profile with a sample every `spacing` metres runs over roofs rather than along the ground (STEEP). */
export function countsRoofs(profile: number[], spacing: number): boolean {
  const grades = profile.slice(1).map((height, i) => (height - profile[i]) / spacing);
  return grades.some((grade, i) => {
    if (Math.abs(grade) < STEEP) return false;
    return grades.slice(i + 1, i + NEAR).some((next) => Math.abs(next) >= STEEP && next > 0 !== grade > 0);
  });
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
 * square of the data. Undefined on any failure, since a route without its profile is still the answer, and where the
 * heights are those of roofs, since a wrong climb is worse than none.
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
    if (!profile || countsRoofs(profile, lengthOf(points) / (points.length - 1))) return undefined;
    return { profile, ...climbOf(profile) };
  } catch {
    return undefined;
  }
}
