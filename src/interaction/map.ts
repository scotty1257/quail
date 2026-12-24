/**
 * The map a tool result can carry beside its text: the places it found, and the line of a route. It is for the people
 * reading the transcript (the terminal's Maps link, the page's map), never for the model: the text is all the model
 * sees, so the request and the cached prefix are the same bytes with or without it (src/agent/request.ts).
 *
 * Front-end-neutral and dependency-free, because the page imports it: the hub frame's zod schema
 * (src/engine/protocol/events.ts) restates these rules and test/map-display.test.ts holds the two to the same cases.
 *
 * The street map under the page's map is OpenStreetMap's tiles, which the engine fetches and serves at /tiles/
 * (src/web/tiles.ts); nothing here names a tile server, and no client asks one directly.
 */

import { buildPlaceDetails, type PlaceDetails, readPlaceDetails } from './placedetails';
import { isPlainLine, plainLabel } from './plainline';

/** The most numbered places one map shows. `places` returns 20 at most; past 50 the legend is no longer a glance. */
export const MAP_MAX_POINTS = 50;
/** The most vertices a route keeps. A cross-country drive has tens of thousands; 500 still follows every bend drawn. */
export const MAP_MAX_ROUTE = 500;
/**
 * The longest label, in UTF-16 units (a string's `length`), which is how every reader of a map measures it: this
 * file, the frame's zod schema and the Swift decoder. OpenStreetMap display names run to a whole address.
 */
export const MAP_MAX_LABEL = 80;
/** The longest route, in metres, and the longest time, in seconds, a map says: past any road there is. */
export const MAP_MAX_MEASURE = 1e8;
/** The most directions a route lists. */
export const MAP_MAX_STEPS = 25;
/** The longest direction, in UTF-16 units. */
export const MAP_MAX_STEP_TEXT = 120;
/** The most elevations a profile samples: what one Open-Meteo elevation request takes. */
export const MAP_MAX_PROFILE = 100;
/** The highest or lowest elevation, in metres: past anywhere on Earth, so a garbled reply draws no profile. */
export const MAP_MAX_ELEVATION = 20_000;

/** A place on the map. `label` is plain text of one line: no control characters, at most MAP_MAX_LABEL long. */
export interface MapPoint {
  lat: number;
  lon: number;
  label: string;
  /** What a search knows about a numbered place, for the list under the map; never on an origin. */
  details?: PlaceDetails;
}

/** Where the tool measured from. `you` says it is where the owner is, not a place the model named. */
export interface MapOrigin extends Omit<MapPoint, 'details'> {
  you: boolean;
}

/** How a route is travelled, as the `route` tool names it. */
export type MapTravel = 'car' | 'bike' | 'foot';
const TRAVEL: readonly string[] = ['car', 'bike', 'foot'];

/** The ways a direction can turn, as the route tool names them. */
export const MAP_TURNS = ['depart', 'left', 'right', 'straight', 'uturn', 'roundabout', 'merge', 'arrive'] as const;
/** Which way one direction of a route goes, for its arrow. */
export type MapTurn = (typeof MAP_TURNS)[number];

/** One direction of a route: a plain line of what to do, and how far in metres it then goes. */
export interface MapStep {
  text: string;
  distance: number;
  turn: MapTurn;
}

/**
 * What a place or route result shows on a map. `points` are numbered in order, as the tool's text numbers them.
 * `origin` is drawn as a dot of its own and is what the legend's distances are from; without one they are from the
 * first point. `route` is the line travelled, as [lat, lon] pairs, from the first point to the last; `distance` (in
 * metres) and `duration` (in seconds) are the route's own, along the road, as the routing server gave them.
 * `steps` are its directions; `profile` is elevations in metres, evenly spaced along `route`, with the metres gained
 * (`climb`) and lost (`descent`).
 */
export interface MapDisplay {
  kind: 'map';
  points: MapPoint[];
  origin?: MapOrigin;
  route?: [number, number][];
  travel?: MapTravel;
  distance?: number;
  duration?: number;
  steps?: MapStep[];
  profile?: number[];
  climb?: number;
  descent?: number;
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const onlyKeys = (v: Record<string, unknown>, allowed: readonly string[]) =>
  Object.keys(v).every((k) => allowed.includes(k));
const inRange = (v: unknown, limit: number): v is number =>
  typeof v === 'number' && Number.isFinite(v) && Math.abs(v) <= limit;
const isLat = (v: unknown): v is number => inRange(v, 90);
const isLon = (v: unknown): v is number => inRange(v, 180);

const isLabel = (v: unknown): v is string => isPlainLine(v, MAP_MAX_LABEL);
const isMeasure = (v: unknown): v is number =>
  typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= MAP_MAX_MEASURE;

function readPoint(v: unknown, keys: readonly string[]): MapPoint | undefined {
  if (!isRecord(v) || !onlyKeys(v, keys)) return undefined;
  return isLat(v.lat) && isLon(v.lon) && isLabel(v.label) ? { lat: v.lat, lon: v.lon, label: v.label } : undefined;
}

/** A numbered point: a place, and what is known about it when the tool said. */
function readNumbered(v: unknown): MapPoint | undefined {
  const point = readPoint(v, ['lat', 'lon', 'label', 'details']);
  if (!point || !isRecord(v) || v.details === undefined) return point;
  const details = readPlaceDetails(v.details);
  return details && { ...point, details };
}

function readOrigin(v: unknown): MapOrigin | undefined {
  const point = readPoint(v, ['lat', 'lon', 'label', 'you']);
  const you = isRecord(v) ? v.you : undefined;
  return point && typeof you === 'boolean' ? { ...point, you } : undefined;
}

function readVertex(v: unknown): [number, number] | undefined {
  return Array.isArray(v) && v.length === 2 && isLat(v[0]) && isLon(v[1]) ? [v[0], v[1]] : undefined;
}

const isTurn = (v: unknown): v is MapTurn => (MAP_TURNS as readonly unknown[]).includes(v);
const isElevation = (v: unknown): v is number => inRange(v, MAP_MAX_ELEVATION);
const readElevation = (v: unknown) => (isElevation(v) ? v : undefined);

function readStep(v: unknown): MapStep | undefined {
  if (!isRecord(v) || !onlyKeys(v, ['text', 'distance', 'turn'])) return undefined;
  const { text, distance, turn } = v;
  if (!isPlainLine(text, MAP_MAX_STEP_TEXT) || !text) return undefined;
  return isMeasure(distance) && isTurn(turn) ? { text, distance, turn } : undefined;
}

/** Every item read, or undefined when the list is too long or any one item cannot be read. */
function readList<T>(v: unknown, max: number, read: (item: unknown) => T | undefined): T[] | undefined {
  if (!Array.isArray(v) || v.length > max) return undefined;
  const out: T[] = [];
  for (const item of v) {
    const one = read(item);
    if (one === undefined) return undefined;
    out.push(one);
  }
  return out;
}

/**
 * The map a frame, a saved message or a tool result carries, as a fresh copy, or undefined when any part of it is not
 * exactly a MapDisplay. It fails closed: an unknown key, a coordinate out of range, a label with a control character
 * or a mark that turns its direction round, or a list over its cap means no map at all, never a repaired one, because
 * the page draws what this returns.
 */
export function readMapDisplay(value: unknown): MapDisplay | undefined {
  if (!isRecord(value) || value.kind !== 'map') return undefined;
  const keys = ['kind', 'points', 'origin', 'route', 'travel', 'distance', 'duration'];
  if (!onlyKeys(value, [...keys, 'steps', 'profile', 'climb', 'descent'])) return undefined;
  const points = readList(value.points, MAP_MAX_POINTS, readNumbered);
  if (!points) return undefined;
  const map: MapDisplay = { kind: 'map', points };
  if (value.origin !== undefined) {
    const origin = readOrigin(value.origin);
    if (!origin) return undefined;
    map.origin = origin;
  }
  if (value.route !== undefined) {
    const route = readList(value.route, MAP_MAX_ROUTE, readVertex);
    if (!route || route.length < 2) return undefined;
    map.route = route;
  }
  if (value.travel !== undefined) {
    if (typeof value.travel !== 'string' || !TRAVEL.includes(value.travel)) return undefined;
    map.travel = value.travel as MapTravel;
  }
  if (value.steps !== undefined) {
    const steps = readList(value.steps, MAP_MAX_STEPS, readStep);
    if (!steps) return undefined;
    map.steps = steps;
  }
  if (value.profile !== undefined) {
    const profile = readList(value.profile, MAP_MAX_PROFILE, readElevation);
    if (!map.route || !profile || profile.length < 2) return undefined;
    map.profile = profile;
  }
  for (const key of ['distance', 'duration', 'climb', 'descent'] as const) {
    const measure = value[key];
    if (measure === undefined) continue;
    if (!isMeasure(measure)) return undefined;
    map[key] = measure;
  }
  return points.length > 0 || map.origin ? map : undefined;
}

/**
 * Six decimal places of a degree is about a tenth of a metre: fine enough that a distance the page measures between
 * two rounded points reads the same as the one the tool wrote from the unrounded ones.
 */
const round = (degrees: number) => Math.round(degrees * 1e6) / 1e6;

type Vertex = [number, number];

/** A vertex on a flat sheet scaled so both axes are about the same length on the ground at `lat0`. */
const flat = ([lat, lon]: Vertex, cos: number): Vertex => [lon * cos, lat];

/** How far `p` lies from the segment a–b, on the flat sheet. */
function offSegment(p: Vertex, a: Vertex, b: Vertex): number {
  const [dx, dy] = [b[0] - a[0], b[1] - a[1]];
  const length = dx * dx + dy * dy;
  const t = length === 0 ? 0 : Math.max(0, Math.min(1, ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / length));
  return Math.hypot(p[0] - (a[0] + t * dx), p[1] - (a[1] + t * dy));
}

/**
 * The most vertices the simplifier weighs. A routing server can send hundreds of thousands, and a line of nothing
 * but corners costs Douglas–Peucker the square of its length, so a longer route is first thinned to this many
 * by `thinned`. Four times what is kept, so the thinning leaves the bends to choose from; at this size the worst line
 * there is (two million distances) takes a few milliseconds.
 */
const SIMPLIFY_INPUT = 2000;

/** A metre in degrees: a vertex that bends the line by less is left out even when there is room for it. */
const BEND_FLOOR = 1e-5;

/**
 * At most `max` of a route's vertices, with both ends, in one pass (Largest-Triangle-Three-Buckets): the vertices
 * between the ends are cut into `max - 2` buckets along the list, and each bucket keeps the vertex furthest from the
 * segment between the vertex kept before it and the middle of the next bucket. So the far end of a spur or a hairpin
 * drawn in a handful of vertices among thousands is kept, and so is every other corner of a zigzag, where picking
 * every k-th vertex left out the one and drew the other straight. The distance is from the segment, not the triangle's
 * area (its distance from the whole line): a hairpin's tip lies on the line through the bend and the road it returns
 * to, so the area passed it over for a vertex beside it.
 */
function thinned(route: Vertex[], max: number, cos: number): Vertex[] {
  if (route.length <= max) return route;
  const sheet = (i: number) => flat(route[i], cos);
  const inner = max - 2;
  const size = (route.length - 2) / inner;
  const start = (bucket: number) => Math.min(route.length - 1, 1 + Math.floor(bucket * size));
  const kept: Vertex[] = [route[0]];
  let last = sheet(0);
  for (let bucket = 0; bucket < inner; bucket++) {
    const [from, to] = [start(bucket), start(bucket + 1)];
    // The next bucket's middle, or the last vertex after the last bucket.
    const [nextFrom, nextTo] = bucket === inner - 1 ? [route.length - 1, route.length] : [to, start(bucket + 2)];
    const ahead: Vertex = [0, 0];
    for (let i = nextFrom; i < nextTo; i++) {
      const [x, y] = sheet(i);
      ahead[0] += x / (nextTo - nextFrom);
      ahead[1] += y / (nextTo - nextFrom);
    }
    let best = from;
    let most = -1;
    for (let i = from; i < to; i++) {
      const off = offSegment(sheet(i), last, ahead);
      if (off > most) {
        most = off;
        best = i;
      }
    }
    kept.push(route[best]);
    last = sheet(best);
  }
  kept.push(route[route.length - 1]);
  return kept;
}

/**
 * How much each vertex bends the line: one Douglas–Peucker pass that splits every span at the vertex furthest from
 * its chord and writes down that distance, never more than the split above it. Keeping every vertex whose number is
 * over a tolerance is then exactly Douglas–Peucker at that tolerance, for any tolerance, without running it again.
 * The two ends are infinitely important.
 */
function bends(sheet: Vertex[]): Float64Array {
  const bend = new Float64Array(sheet.length);
  bend[0] = Number.POSITIVE_INFINITY;
  bend[sheet.length - 1] = Number.POSITIVE_INFINITY;
  const spans: [number, number, number][] = [[0, sheet.length - 1, Number.POSITIVE_INFINITY]];
  while (spans.length > 0) {
    const [from, to, above] = spans.pop() as [number, number, number];
    if (to - from < 2) continue;
    // A span of vertices all on the chord splits in the middle, so the stack stays shallow.
    let far = (from + to) >> 1;
    let most = 0;
    for (let i = from + 1; i < to; i++) {
      const d = offSegment(sheet[i], sheet[from], sheet[to]);
      if (d > most) {
        most = d;
        far = i;
      }
    }
    bend[far] = Math.min(most, above);
    spans.push([from, far, bend[far]], [far, to, bend[far]]);
  }
  return bend;
}

/**
 * A route with at most `max` vertices: the same line with the vertices that bend it least left out
 * (Douglas–Peucker), so a winding road keeps `max` of them and a straight one only its corners. The two ends always
 * stay, and a route already short enough is returned as it is. The work is bounded whatever the route: a long one is
 * thinned first (SIMPLIFY_INPUT), and the vertices are weighed in a single pass.
 */
export function simplifyRoute(route: Vertex[], max: number): Vertex[] {
  if (route.length <= max) return route;
  const cos = Math.max(0.01, Math.cos((route[0][0] * Math.PI) / 180));
  const few = thinned(route, SIMPLIFY_INPUT, cos);
  const bend = bends(few.map((v) => flat(v, cos)));
  const byBend = few.map((_, i) => i).sort((a, b) => bend[b] - bend[a] || a - b);
  const kept = byBend.slice(0, Math.max(2, max)).filter((i) => bend[i] > BEND_FLOOR);
  return kept.sort((a, b) => a - b).map((i) => few[i]);
}

/** What a tool hands over: whatever it found, not yet checked. */
export interface MapInput {
  points: MapPoint[];
  origin?: MapOrigin;
  route?: Vertex[];
  travel?: MapTravel;
  /** The route's length along the road in metres, and how long it takes in seconds. */
  distance?: number;
  duration?: number;
  steps?: MapStep[];
  /** Elevations in metres, evenly spaced along the route. */
  profile?: number[];
  climb?: number;
  descent?: number;
}

const placed = (p: { lat: number; lon: number }) => isLat(p.lat) && isLon(p.lon);
const tidy = (p: MapPoint): MapPoint => ({
  lat: round(p.lat),
  lon: round(p.lon),
  label: plainLabel(p.label, MAP_MAX_LABEL),
});
/** A numbered point made tidy, with whatever of its details can be shown. */
const tidyNumbered = (p: MapPoint): MapPoint => {
  const details = p.details && buildPlaceDetails(p.details);
  return { ...tidy(p), ...(details ? { details } : {}) };
};

/**
 * The first MAP_MAX_STEPS directions made plain, or undefined when any of them cannot be shown: a list with a hole in
 * it would send someone the wrong way, where no list at all does not.
 */
function tidySteps(steps: MapStep[]): MapStep[] | undefined {
  const tidied = steps.slice(0, MAP_MAX_STEPS).map((step) => ({
    text: plainLabel(step.text, MAP_MAX_STEP_TEXT),
    distance: Math.round(step.distance),
    turn: step.turn,
  }));
  return tidied.every(readStep) ? tidied : undefined;
}

/**
 * At most MAP_MAX_PROFILE elevations, taken at even intervals with both ends so they stay evenly spaced along the
 * route, or undefined when there is no profile to draw.
 */
function tidyProfile(profile: number[]): number[] | undefined {
  if (profile.length < 2 || !profile.every(isElevation)) return undefined;
  if (profile.length <= MAP_MAX_PROFILE) return [...profile];
  const stride = (profile.length - 1) / (MAP_MAX_PROFILE - 1);
  return Array.from({ length: MAP_MAX_PROFILE }, (_, i) => profile[Math.round(i * stride)]);
}

/** Puts a route's directions and climb on its map, each left off when it cannot be shown. */
function addRouteExtras(map: MapDisplay, input: MapInput): void {
  const steps = input.steps && tidySteps(input.steps);
  if (steps?.length) map.steps = steps;
  const profile = input.profile && tidyProfile(input.profile);
  if (profile) map.profile = profile;
  if (isMeasure(input.climb)) map.climb = Math.round(input.climb);
  if (isMeasure(input.descent)) map.descent = Math.round(input.descent);
}

/**
 * The map for a tool result, from what the tool found: points it cannot place are dropped, coordinates are rounded
 * to six decimal places, labels are made plain, and the lists are held to their caps (the first MAP_MAX_POINTS
 * points; a route simplified to MAP_MAX_ROUTE vertices, with its distance and time when the tool has them). Undefined
 * when there is nothing to show, so a tool can attach the result as it is.
 */
export function buildMapDisplay(input: MapInput): MapDisplay | undefined {
  const map: MapDisplay = {
    kind: 'map',
    points: input.points.filter(placed).slice(0, MAP_MAX_POINTS).map(tidyNumbered),
  };
  if (input.origin && placed(input.origin)) map.origin = { ...tidy(input.origin), you: input.origin.you };
  const route = (input.route ?? []).filter((v) => isLat(v[0]) && isLon(v[1]));
  if (route.length >= 2 && route.length === (input.route ?? []).length) {
    map.route = simplifyRoute(route, MAP_MAX_ROUTE).map(([lat, lon]): Vertex => [round(lat), round(lon)]);
  }
  if (input.travel && map.route) map.travel = input.travel;
  // A route's length and time describe its line, so they go with it or not at all, in whole metres and seconds.
  if (map.route && isMeasure(input.distance)) map.distance = Math.round(input.distance);
  if (map.route && isMeasure(input.duration)) map.duration = Math.round(input.duration);
  if (map.route) addRouteExtras(map, input);
  // The reader is the one definition of a valid map, so what a tool attaches is what a client will accept.
  return readMapDisplay(map);
}

/** A coordinate pair as Apple Maps reads it: five decimals, a comma, no spaces. Digits only, so it needs no escaping. */
const pair = (p: { lat: number; lon: number }) =>
  `${encodeURIComponent(p.lat.toFixed(5))},${encodeURIComponent(p.lon.toFixed(5))}`;

/** A place's name up to its first comma: "Powell's Books" from the whole address OpenStreetMap gives. */
export function shortLabel(label: string): string {
  return label.split(',')[0].trim() || label;
}

/**
 * The address that opens one place in Apple Maps: a pin at its coordinates, named by its label (Apple reads `q` as
 * the pin's name when `ll` is given). A place with no name is pinned by its coordinates.
 */
export function placeLink(point: MapPoint): string {
  const name = point.label ? encodeURIComponent(point.label) : pair(point);
  return `https://maps.apple.com/?ll=${pair(point)}&q=${name}`;
}

/** Apple's `dirflg` for a way of travelling; it documents none for cycling, so Maps chooses then. */
const DIRFLG: Partial<Record<MapTravel, string>> = { car: 'd', foot: 'w' };

/**
 * What "Open in Maps" opens for a whole map, and what to call it: a route as directions from its first stop to its
 * last, otherwise the first place (the tools list the closest first), or the origin when it is all there is. The
 * name is the short one, up to the first comma, so it fits a line. The
 * terminal, the page and the desktop app all build the link here, from validated numbers and an encoded name, so no
 * address ever comes from a tool or a frame.
 */
export function mapsTarget(map: MapDisplay): { url: string; name: string } {
  const stops = [...(map.origin && map.points.length < 2 ? [map.origin] : []), ...map.points];
  const [first, last] = [stops[0], stops[stops.length - 1]];
  if (map.route && stops.length >= 2) {
    const flag = map.travel && DIRFLG[map.travel];
    return {
      url: `https://maps.apple.com/?saddr=${pair(first)}&daddr=${pair(last)}${flag ? `&dirflg=${flag}` : ''}`,
      name: `the route to ${shortLabel(last.label) || 'the last stop'}`,
    };
  }
  const place = map.points[0] ?? map.origin ?? first;
  return { url: placeLink(place), name: shortLabel(place.label) || 'this place' };
}

/**
 * The words of the terminal's Maps link: what it opens, and that it is the first of several when the result has
 * more places than one link can open.
 */
export function mapsLinkText(map: MapDisplay): string {
  const several = !map.route && map.points.length > 1 ? ` (first of ${map.points.length})` : '';
  return `Open in Maps: ${mapsTarget(map).name}${several}`;
}

/** A height in whole feet or metres, as the terminal and the page write it: "1,240 m". */
export function heightText(metres: number, feet: boolean): string {
  // Adding 0 turns a height a little under sea level from "-0" into "0".
  const whole = Math.round(feet ? metres * 3.281 : metres) + 0;
  return `${whole.toLocaleString('en')} ${feet ? 'ft' : 'm'}`;
}

/**
 * How far apart, in metres, a profile's samples may be before the hills between them go missing. A profile has 100 at
 * most, so this is a ride of about 20 km.
 */
const CLOSE_SAMPLES = 200;

/**
 * Whether a route's climb and descent are only the least they can be: its samples are too far apart to see every hill,
 * so what is shown says "at least". False for a map that does not give its length or its profile.
 */
export function climbIsLeast({ distance, profile }: MapDisplay): boolean {
  return distance !== undefined && profile !== undefined && distance / (profile.length - 1) > CLOSE_SAMPLES;
}

/**
 * The terminal's line for a route's climb ("↑ 240 m ↓ 180 m", after "At least" on a long ride), or undefined for a map
 * that does not state both.
 */
export function climbText(map: MapDisplay, feet: boolean): string | undefined {
  if (map.climb === undefined || map.descent === undefined) return undefined;
  const least = climbIsLeast(map) ? 'At least ' : '';
  return `${least}↑ ${heightText(map.climb, feet)} ↓ ${heightText(map.descent, feet)}`;
}
