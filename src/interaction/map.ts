/**
 * The map a tool result can carry beside its text: the places it found, and the line of a route. It is for the people
 * reading the transcript (the terminal's Maps link, the page's map), never for the model: the text is all the model
 * sees, so the request and the cached prefix are the same bytes with or without it (src/agent/request.ts).
 *
 * Front-end-neutral and dependency-free, because the page imports it: the hub frame's zod schema
 * (src/desktop/protocol/events.ts) restates these rules and test/map-display.test.ts holds the two to the same cases.
 *
 * Where map tiles come from is not decided, so nothing here names a tile server and no client fetches one.
 */

/** The most numbered places one map shows. `places` returns 20 at most; past 50 the legend is no longer a glance. */
export const MAP_MAX_POINTS = 50;
/** The most vertices a route keeps. A cross-country drive has tens of thousands; 500 still follows every bend drawn. */
export const MAP_MAX_ROUTE = 500;
/** The longest label, in UTF-16 units. OpenStreetMap display names run to a whole address. */
export const MAP_MAX_LABEL = 80;

/** A place on the map. `label` is plain text of one line: no control characters, at most MAP_MAX_LABEL long. */
export interface MapPoint {
  lat: number;
  lon: number;
  label: string;
}

/** Where the tool measured from. `you` says it is where the owner is, not a place the model named. */
export interface MapOrigin extends MapPoint {
  you: boolean;
}

/** A box to fit the view to, when the tool knows better than "everything shown". */
export interface MapBounds {
  south: number;
  west: number;
  north: number;
  east: number;
}

/** How a route is travelled, as the `route` tool names it. */
export type MapTravel = 'car' | 'bike' | 'foot';
const TRAVEL: readonly string[] = ['car', 'bike', 'foot'];

/**
 * What a place or route result shows on a map. `points` are numbered in order, as the tool's text numbers them.
 * `origin` is drawn as a dot of its own and is what the legend's distances are from; without one they are from the
 * first point. `route` is the line travelled, as [lat, lon] pairs, from the first point to the last.
 */
export interface MapDisplay {
  kind: 'map';
  points: MapPoint[];
  origin?: MapOrigin;
  route?: [number, number][];
  travel?: MapTravel;
  bounds?: MapBounds;
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const onlyKeys = (v: Record<string, unknown>, allowed: readonly string[]) =>
  Object.keys(v).every((k) => allowed.includes(k));
const inRange = (v: unknown, limit: number): v is number =>
  typeof v === 'number' && Number.isFinite(v) && Math.abs(v) <= limit;
const isLat = (v: unknown): v is number => inRange(v, 90);
const isLon = (v: unknown): v is number => inRange(v, 180);

/** A control character, a line break included: none may sit in a label. */
const CONTROL = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/;
const isLabel = (v: unknown): v is string => typeof v === 'string' && v.length <= MAP_MAX_LABEL && !CONTROL.test(v);

function readPoint(v: unknown, keys: readonly string[]): MapPoint | undefined {
  if (!isRecord(v) || !onlyKeys(v, keys)) return undefined;
  return isLat(v.lat) && isLon(v.lon) && isLabel(v.label) ? { lat: v.lat, lon: v.lon, label: v.label } : undefined;
}

function readOrigin(v: unknown): MapOrigin | undefined {
  const point = readPoint(v, ['lat', 'lon', 'label', 'you']);
  const you = isRecord(v) ? v.you : undefined;
  return point && typeof you === 'boolean' ? { ...point, you } : undefined;
}

function readVertex(v: unknown): [number, number] | undefined {
  return Array.isArray(v) && v.length === 2 && isLat(v[0]) && isLon(v[1]) ? [v[0], v[1]] : undefined;
}

function readBounds(v: unknown): MapBounds | undefined {
  if (!isRecord(v) || !onlyKeys(v, ['south', 'west', 'north', 'east'])) return undefined;
  const { south, west, north, east } = v;
  if (!isLat(south) || !isLat(north) || !isLon(west) || !isLon(east)) return undefined;
  return south <= north && west <= east ? { south, west, north, east } : undefined;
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
 * or a list over its cap means no map at all, never a repaired one, because the page draws what this returns.
 */
export function readMapDisplay(value: unknown): MapDisplay | undefined {
  if (!isRecord(value) || value.kind !== 'map') return undefined;
  if (!onlyKeys(value, ['kind', 'points', 'origin', 'route', 'travel', 'bounds'])) return undefined;
  const points = readList(value.points, MAP_MAX_POINTS, (p) => readPoint(p, ['lat', 'lon', 'label']));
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
  if (value.bounds !== undefined) {
    const bounds = readBounds(value.bounds);
    if (!bounds) return undefined;
    map.bounds = bounds;
  }
  return points.length > 0 || map.origin ? map : undefined;
}

/**
 * A name as a label: control characters and line breaks become spaces, runs of space collapse, and anything past
 * MAP_MAX_LABEL is cut with an ellipsis. Cut by code point, so an emoji is never left as half a surrogate pair.
 */
export function plainLabel(text: string): string {
  const flat = text.replace(new RegExp(CONTROL.source, 'g'), ' ').replace(/\s+/g, ' ').trim();
  if (flat.length <= MAP_MAX_LABEL) return flat;
  let cut = '';
  for (const char of flat) {
    if (cut.length + char.length > MAP_MAX_LABEL - 1) break;
    cut += char;
  }
  return `${cut.trimEnd()}…`;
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

/** Douglas–Peucker with an explicit stack: which vertices lie further than `tolerance` from the line without them. */
function keptAt(sheet: Vertex[], tolerance: number): boolean[] {
  const keep = sheet.map(() => false);
  keep[0] = true;
  keep[sheet.length - 1] = true;
  const spans: [number, number][] = [[0, sheet.length - 1]];
  while (spans.length > 0) {
    const [from, to] = spans.pop() as [number, number];
    let far = -1;
    let most = tolerance;
    for (let i = from + 1; i < to; i++) {
      const d = offSegment(sheet[i], sheet[from], sheet[to]);
      if (d > most) {
        most = d;
        far = i;
      }
    }
    if (far < 0) continue;
    keep[far] = true;
    spans.push([from, far], [far, to]);
  }
  return keep;
}

/**
 * A route with at most `max` vertices: the same line with the vertices that bend it least left out
 * (Douglas–Peucker). The tolerance doubles from a metre until the line fits, then is halved back towards the smallest
 * one that still does, so a winding road keeps nearly `max` vertices and not a handful. The two ends always stay. A
 * route already short enough is returned as it is.
 */
export function simplifyRoute(route: Vertex[], max: number): Vertex[] {
  if (route.length <= max) return route;
  const cos = Math.max(0.01, Math.cos((route[0][0] * Math.PI) / 180));
  const sheet = route.map((v) => flat(v, cos));
  const at = (tolerance: number) => {
    const keep = keptAt(sheet, tolerance);
    return route.filter((_, k) => keep[k]);
  };
  // A metre in degrees. Forty doublings pass the size of the planet, where only the two ends are left.
  let loose = 1e-5;
  let fits = at(loose);
  for (let i = 0; i < 40 && fits.length > max; i++) {
    loose *= 2;
    fits = at(loose);
  }
  if (fits.length > max) return [route[0], route[route.length - 1]];
  let tight = loose / 2;
  for (let i = 0; i < 8; i++) {
    const middle = (tight + loose) / 2;
    const tried = at(middle);
    if (tried.length > max) tight = middle;
    else {
      loose = middle;
      fits = tried;
    }
  }
  return fits;
}

/** What a tool hands over: whatever it found, not yet checked. */
export interface MapInput {
  points: MapPoint[];
  origin?: MapOrigin;
  route?: Vertex[];
  travel?: MapTravel;
}

const placed = (p: { lat: number; lon: number }) => isLat(p.lat) && isLon(p.lon);
const tidy = (p: MapPoint): MapPoint => ({ lat: round(p.lat), lon: round(p.lon), label: plainLabel(p.label) });

/**
 * The map for a tool result, from what the tool found: points it cannot place are dropped, coordinates are rounded
 * to six decimal places, labels are made plain, and the lists are held to their caps (the first MAP_MAX_POINTS points; a
 * route simplified to MAP_MAX_ROUTE vertices). Undefined when there is nothing to show, so a tool can attach the
 * result as it is.
 */
export function buildMapDisplay(input: MapInput): MapDisplay | undefined {
  const map: MapDisplay = { kind: 'map', points: input.points.filter(placed).slice(0, MAP_MAX_POINTS).map(tidy) };
  if (input.origin && placed(input.origin)) map.origin = { ...tidy(input.origin), you: input.origin.you };
  const route = (input.route ?? []).filter((v) => isLat(v[0]) && isLon(v[1]));
  if (route.length >= 2 && route.length === (input.route ?? []).length) {
    map.route = simplifyRoute(route, MAP_MAX_ROUTE).map(([lat, lon]): Vertex => [round(lat), round(lon)]);
  }
  if (input.travel && map.route) map.travel = input.travel;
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
