import { type MapDisplay, type MapPoint, placeLink, shortLabel } from '../../src/interaction/map';

/**
 * The geometry of the page's map, apart from the drawing so a test can call it: the Web Mercator projection every
 * web map uses, fitting a view to what is shown, panning and zooming, and the furniture that makes a drawing without
 * tiles still read as a map (a grid of meridians and parallels, a scale bar, labels that keep clear of each other).
 *
 * Map tiles are off: where they come from is not decided, and nothing here fetches anything. `tileAt` and `tilesIn`
 * are what a tile layer would need, in the standard z/x/y numbering, so that layer can be added behind the route and
 * the markers without changing the rest.
 */

/** A tile is 256 pixels square, and the world is one tile at zoom 0: the standard web map numbering. */
export const TILE_SIZE = 256;
export const MIN_ZOOM = 1;
/** Street level: the deepest zoom public tile servers render. */
export const MAX_ZOOM = 19;
/** The latitude where Web Mercator's square world ends. */
export const MAX_LATITUDE = 85.0511287798;
/** The zoom for one place alone: the streets round it, a kilometre or so across. */
export const PLACE_ZOOM = 15;
/** The closest a fitted view goes, so two places a few metres apart do not fill the drawing with nothing. */
export const FIT_MAX_ZOOM = 17;

const EARTH_RADIUS = 6371000;
/** The equator's length in metres on the sphere Web Mercator assumes. */
const EQUATOR = 2 * Math.PI * 6378137;

export interface LatLon {
  lat: number;
  lon: number;
}
export interface Size {
  width: number;
  height: number;
}
/** A point in pixels: on the whole world at some zoom, or on the drawing. */
export interface Pixel {
  x: number;
  y: number;
}
/** What the drawing shows: the place at its centre and the zoom, which may be between two whole levels. */
export interface View {
  lat: number;
  lon: number;
  zoom: number;
}

const rad = (degrees: number) => (degrees * Math.PI) / 180;
const deg = (radians: number) => (radians * 180) / Math.PI;
const clamp = (v: number, low: number, high: number) => Math.min(high, Math.max(low, v));

/** The width of the whole world in pixels at a zoom. */
export const worldSize = (zoom: number) => TILE_SIZE * 2 ** zoom;

/** A place as a pixel on the whole world at `zoom`: x grows east, y grows south, (0, 0) is the north-west corner. */
export function project(place: LatLon, zoom: number): Pixel {
  const world = worldSize(zoom);
  const lat = rad(clamp(place.lat, -MAX_LATITUDE, MAX_LATITUDE));
  return {
    x: ((place.lon + 180) / 360) * world,
    y: ((1 - Math.asinh(Math.tan(lat)) / Math.PI) / 2) * world,
  };
}

/** The place at a pixel of the whole world at `zoom`. */
export function unproject(pixel: Pixel, zoom: number): LatLon {
  const world = worldSize(zoom);
  return {
    lat: deg(Math.atan(Math.sinh(Math.PI * (1 - (2 * pixel.y) / world)))),
    lon: (pixel.x / world) * 360 - 180,
  };
}

/** Where a place falls on a drawing of `size` showing `view`. */
export function toScreen(place: LatLon, view: View, size: Size): Pixel {
  const at = project(place, view.zoom);
  const centre = project(view, view.zoom);
  return { x: at.x - centre.x + size.width / 2, y: at.y - centre.y + size.height / 2 };
}

/** The place under a point of the drawing. */
export function fromScreen(point: Pixel, view: View, size: Size): LatLon {
  const centre = project(view, view.zoom);
  return unproject({ x: centre.x + point.x - size.width / 2, y: centre.y + point.y - size.height / 2 }, view.zoom);
}

/** A box on the ground to fit the view to. */
export interface Bounds {
  south: number;
  west: number;
  north: number;
  east: number;
}

/** The box to fit: the one round every point, the origin and the route. */
export function extent(map: MapDisplay): Bounds {
  const places: LatLon[] = [
    ...map.points,
    ...(map.origin ? [map.origin] : []),
    ...(map.route ?? []).map(([lat, lon]) => ({ lat, lon })),
  ];
  const lats = places.map((p) => p.lat);
  const lons = places.map((p) => p.lon);
  return { south: Math.min(...lats), west: Math.min(...lons), north: Math.max(...lats), east: Math.max(...lons) };
}

/**
 * The view that shows a box as large as it will go with `padding` pixels clear on every side, so a marker at the
 * edge of the box is whole and its label has room. One place alone is centred at PLACE_ZOOM. A drawing smaller than
 * twice the padding keeps half its size for the box.
 */
export function fitView(bounds: Bounds, size: Size, padding: number): View {
  const topLeft = project({ lat: bounds.north, lon: bounds.west }, 0);
  const bottomRight = project({ lat: bounds.south, lon: bounds.east }, 0);
  const across = bottomRight.x - topLeft.x;
  const down = bottomRight.y - topLeft.y;
  if (across <= 0 && down <= 0) return { lat: bounds.south, lon: bounds.west, zoom: PLACE_ZOOM };
  const room = (length: number) => Math.max(length - 2 * padding, length / 2, 1);
  const zoom = Math.min(
    across > 0 ? Math.log2(room(size.width) / across) : Number.POSITIVE_INFINITY,
    down > 0 ? Math.log2(room(size.height) / down) : Number.POSITIVE_INFINITY,
  );
  const centre = unproject({ x: (topLeft.x + bottomRight.x) / 2, y: (topLeft.y + bottomRight.y) / 2 }, 0);
  return { ...centre, zoom: clamp(zoom, MIN_ZOOM, FIT_MAX_ZOOM) };
}

/** A view the drawing can show: the zoom within its limits, the centre on the projected world, longitude wrapped. */
export function clampView(view: View): View {
  const finite = (v: number, fallback: number) => (Number.isFinite(v) ? v : fallback);
  const lon = finite(view.lon, 0);
  return {
    lat: clamp(finite(view.lat, 0), -MAX_LATITUDE, MAX_LATITUDE),
    lon: ((((lon + 180) % 360) + 360) % 360) - 180,
    zoom: clamp(finite(view.zoom, MIN_ZOOM), MIN_ZOOM, MAX_ZOOM),
  };
}

/** The view after the drawing is dragged `dx` right and `dy` down: what was under the pointer stays under it. */
export function panBy(view: View, dx: number, dy: number): View {
  const centre = project(view, view.zoom);
  return clampView({ ...unproject({ x: centre.x - dx, y: centre.y - dy }, view.zoom), zoom: view.zoom });
}

/** The view at a new zoom with the place under `anchor` (a point of the drawing) still under it. */
export function zoomAbout(view: View, zoom: number, anchor: Pixel, size: Size): View {
  const next = clamp(Number.isFinite(zoom) ? zoom : view.zoom, MIN_ZOOM, MAX_ZOOM);
  const held = project(fromScreen(anchor, view, size), next);
  const centre = { x: held.x - (anchor.x - size.width / 2), y: held.y - (anchor.y - size.height / 2) };
  return clampView({ ...unproject(centre, next), zoom: next });
}

/** Two fingers on the drawing: the point midway between them and how far apart they are. */
export interface Pinch {
  centre: Pixel;
  distance: number;
}

/**
 * The view after two fingers that started as `from` have moved to `to`, starting from `view`: the zoom changes by the
 * ratio of their spread (twice as far apart is one level in), and the place that was midway between them stays
 * midway between them, so spreading zooms and moving both pans.
 */
export function pinchView(view: View, from: Pinch, to: Pinch, size: Size): View {
  const ratio = from.distance > 0 && to.distance > 0 ? to.distance / from.distance : 1;
  const zoomed = zoomAbout(view, view.zoom + Math.log2(ratio), from.centre, size);
  return panBy(zoomed, to.centre.x - from.centre.x, to.centre.y - from.centre.y);
}

/** A tile by the numbering every tile server uses: zoom, column from the west, row from the north. */
export interface Tile {
  z: number;
  x: number;
  y: number;
}

/** The tile a place is in at a whole zoom. */
export function tileAt(place: LatLon, z: number): Tile {
  const count = 2 ** z;
  const at = project(place, z);
  const index = (v: number) => clamp(Math.floor(v / TILE_SIZE), 0, count - 1);
  return { z, x: index(at.x), y: index(at.y) };
}

/** A tile and where its top-left corner and side fall on the drawing. */
export interface PlacedTile extends Tile {
  left: number;
  top: number;
  size: number;
}

/**
 * The tiles that cover a drawing, for a tile layer to draw behind the route. They are those of the nearest whole
 * zoom, scaled to the view's own; columns wrap round the date line and rows past the poles are left out. Nothing
 * calls this to fetch anything: tiles are off until the owner chooses where they come from.
 */
export function tilesIn(view: View, size: Size): PlacedTile[] {
  const z = clamp(Math.round(view.zoom), 0, MAX_ZOOM);
  const scale = 2 ** (view.zoom - z);
  const count = 2 ** z;
  const centre = project(view, z);
  const side = TILE_SIZE * scale;
  const first = (c: number, length: number) => Math.floor((c - length / 2 / scale) / TILE_SIZE);
  const last = (c: number, length: number) => Math.floor((c + length / 2 / scale - 1e-9) / TILE_SIZE);
  const tiles: PlacedTile[] = [];
  for (let row = first(centre.y, size.height); row <= last(centre.y, size.height); row++) {
    if (row < 0 || row >= count) continue;
    for (let column = first(centre.x, size.width); column <= last(centre.x, size.width); column++) {
      tiles.push({
        z,
        x: ((column % count) + count) % count,
        y: row,
        left: (column * TILE_SIZE - centre.x) * scale + size.width / 2,
        top: (row * TILE_SIZE - centre.y) * scale + size.height / 2,
        size: side,
      });
    }
  }
  return tiles;
}

/** Great-circle distance in metres. */
export function distance(a: LatLon, b: LatLon): number {
  const dLat = rad(b.lat - a.lat);
  const dLon = rad(b.lon - a.lon);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(dLon / 2) ** 2;
  return 2 * EARTH_RADIUS * Math.asin(Math.sqrt(h));
}

/** The direction to set out in from `a` to reach `b`: degrees clockwise from north, 0 up to 360. */
export function bearing(a: LatLon, b: LatLon): number {
  const dLon = rad(b.lon - a.lon);
  const y = Math.sin(dLon) * Math.cos(rad(b.lat));
  const x = Math.cos(rad(a.lat)) * Math.sin(rad(b.lat)) - Math.sin(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.cos(dLon);
  return (deg(Math.atan2(y, x)) + 360) % 360;
}

const COMPASS = ['N', 'NE', 'E', 'SE', 'S', 'SW', 'W', 'NW'] as const;

/** A bearing as the nearest of the eight compass points. */
export function compass(degrees: number): (typeof COMPASS)[number] {
  return COMPASS[Math.round((((degrees % 360) + 360) % 360) / 45) % 8];
}

/** Whether a reader of this locale measures in feet and miles, by the rule the engine's tools use for their text. */
export function usesMiles(locale: string): boolean {
  return /-(US|LR|MM)\b/i.test(locale);
}

/** A distance in words, as the tools write it: feet or miles, metres or kilometres. */
export function formatDistance(metres: number, miles: boolean): string {
  if (miles) {
    const mi = metres / 1609.344;
    return mi < 0.1 ? `${Math.round(metres * 3.281)} ft` : `${mi < 10 ? mi.toFixed(1) : Math.round(mi)} mi`;
  }
  return metres < 1000 ? `${Math.round(metres)} m` : `${(metres / 1000).toFixed(metres < 10000 ? 1 : 0)} km`;
}

/** The largest of 1, 2 or 5 times a power of ten that is no more than `value`. */
function roundLength(value: number): number {
  const power = 10 ** Math.floor(Math.log10(value));
  const lead = value / power;
  return (lead >= 5 ? 5 : lead >= 2 ? 2 : 1) * power;
}

/** The ground a pixel covers at the view's centre, in metres. Mercator stretches with latitude, hence the cosine. */
export function metresPerPixel(view: View): number {
  return (EQUATOR * Math.cos(rad(view.lat))) / worldSize(view.zoom);
}

/**
 * The scale bar: a round length (1, 2 or 5 times a power of ten) no longer than `maxPx` on the drawing, and how many
 * pixels it is. In feet up to a mile and miles past it for a reader who uses them, else metres and kilometres.
 */
export function scaleBar(view: View, maxPx: number, miles: boolean): { px: number; label: string } {
  const perPixel = metresPerPixel(view);
  const room = maxPx * perPixel;
  if (!miles) {
    const metres = roundLength(room);
    return { px: metres / perPixel, label: metres >= 1000 ? `${metres / 1000} km` : `${metres} m` };
  }
  const feet = room / 0.3048;
  if (feet < 5280) {
    const length = roundLength(feet);
    return { px: (length * 0.3048) / perPixel, label: `${length} ft` };
  }
  const length = roundLength(room / 1609.344);
  return { px: (length * 1609.344) / perPixel, label: `${length} mi` };
}

/** The steps a grid may be ruled at, in degrees, widest first. */
const GRID_STEPS = [
  90, 45, 30, 20, 10, 5, 2, 1, 0.5, 0.2, 0.1, 0.05, 0.02, 0.01, 0.005, 0.002, 0.001, 0.0005, 0.0002, 0.0001,
];
/** Grid lines are at least this many pixels apart, so the drawing is ruled and not hatched. */
const GRID_MIN_GAP = 90;

/** A coordinate as a grid label: as many decimals as the step needs, and the hemisphere's letter. */
function degreesLabel(value: number, step: number, positive: string, negative: string): string {
  const decimals = step >= 1 ? 0 : Math.ceil(-Math.log10(step) - 1e-9);
  const text = Math.abs(value).toFixed(decimals);
  if (Number(text) === 0) return `${text}°`;
  return `${text}°${value > 0 ? positive : negative}`;
}

/** One ruled line of the grid: where it crosses the drawing, and its coordinate. */
export interface GridLine {
  label: string;
}

/**
 * The grid that stands in for map tiles: meridians and parallels at the finest round step that keeps them
 * GRID_MIN_GAP apart, each with its coordinate. It moves and rescales with the view as tiles would, which is what
 * makes a drawing of dots read as a map. Parallels stop where the projection does.
 */
export function graticule(
  view: View,
  size: Size,
): { step: number; meridians: (GridLine & { x: number })[]; parallels: (GridLine & { y: number })[] } {
  const perDegree = worldSize(view.zoom) / 360;
  const step = GRID_STEPS.findLast((s) => s * perDegree >= GRID_MIN_GAP) ?? GRID_STEPS[0];
  const northWest = fromScreen({ x: 0, y: 0 }, view, size);
  const southEast = fromScreen({ x: size.width, y: size.height }, view, size);
  const meridians: (GridLine & { x: number })[] = [];
  for (let i = Math.ceil(northWest.lon / step); i <= Math.floor(southEast.lon / step); i++) {
    const lon = i * step;
    // Past the date line the same meridian has its usual name.
    const named = ((((lon + 180) % 360) + 360) % 360) - 180;
    meridians.push({ x: toScreen({ lat: view.lat, lon }, view, size).x, label: degreesLabel(named, step, 'E', 'W') });
  }
  const parallels: (GridLine & { y: number })[] = [];
  const top = Math.min(northWest.lat, 85);
  const bottom = Math.max(southEast.lat, -85);
  for (let i = Math.floor(top / step); i >= Math.ceil(bottom / step); i--) {
    const lat = i * step;
    parallels.push({ y: toScreen({ lat, lon: view.lon }, view, size).y, label: degreesLabel(lat, step, 'N', 'S') });
  }
  return { step, meridians, parallels };
}

/** A coordinate of the drawing to a tenth of a pixel: as fine as the eye can tell, and short in the markup. */
export const tenth = (v: number) => Math.round(v * 10) / 10;

/** A route as an SVG path on the drawing: a move to its first vertex and a line to each of the rest. */
export function routePath(route: [number, number][], view: View, size: Size): string {
  return route
    .map(([lat, lon], i) => {
      const at = toScreen({ lat, lon }, view, size);
      return `${i === 0 ? 'M' : 'L'}${tenth(at.x)},${tenth(at.y)}`;
    })
    .join(' ');
}

/** A marker on the drawing and the name to write beside it. */
export interface Mark {
  x: number;
  y: number;
  /** The marker's radius, which the label keeps clear of. */
  r: number;
  text: string;
}

/** A label's box on the drawing (`x`, `y` is its top-left corner) and which end of the text sits at the marker. */
export interface PlacedLabel {
  x: number;
  y: number;
  width: number;
  height: number;
  anchor: 'start' | 'end' | 'middle';
  text: string;
}

/** The longest name written on the drawing; the legend has every name whole. */
const LABEL_CHARS = 26;
/**
 * A label's size is estimated, since nothing is measured before it is drawn. Measured in the page, the drawing's
 * small text runs from 5.5px a letter ("Barista") to 6.5px ("Stumptown Coffee Roast…"); this allows the widest.
 */
const LABEL_GLYPH = 6.6;
const LABEL_HEIGHT = 14;
/** The room between a marker and its name, and how far past a marker's disc its ring is drawn. */
const LABEL_GAP = 4;

type Box = { left: number; right: number; top: number; bottom: number };
const crosses = (a: Box, b: Box) => a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom;

/**
 * A place for each marker's name, in the markers' order: to its right, else its left, below or above, wherever the
 * name crosses no marker, no name already placed and no edge of the drawing. A marker with no free side, or off the
 * drawing, gets `undefined`: its name is left out here and read in the legend, never drawn over another.
 */
export function layoutLabels(marks: Mark[], size: Size): (PlacedLabel | undefined)[] {
  const reach = (m: Mark) => m.r + LABEL_GAP;
  const discs: Box[] = marks.map((m) => ({
    left: m.x - reach(m),
    right: m.x + reach(m),
    top: m.y - reach(m),
    bottom: m.y + reach(m),
  }));
  const taken: Box[] = [];
  return marks.map((m) => {
    if (m.x < 0 || m.x > size.width || m.y < 0 || m.y > size.height || m.text === '') return undefined;
    const text = m.text.length > LABEL_CHARS ? `${m.text.slice(0, LABEL_CHARS).trimEnd()}…` : m.text;
    const width = text.length * LABEL_GLYPH + 2;
    const beside = m.y - LABEL_HEIGHT / 2;
    const sides: PlacedLabel[] = [
      { x: m.x + m.r + LABEL_GAP, y: beside, width, height: LABEL_HEIGHT, anchor: 'start', text },
      { x: m.x - m.r - LABEL_GAP - width, y: beside, width, height: LABEL_HEIGHT, anchor: 'end', text },
      { x: m.x - width / 2, y: m.y + m.r + LABEL_GAP, width, height: LABEL_HEIGHT, anchor: 'middle', text },
      {
        x: m.x - width / 2,
        y: m.y - m.r - LABEL_GAP - LABEL_HEIGHT,
        width,
        height: LABEL_HEIGHT,
        anchor: 'middle',
        text,
      },
    ];
    const free = sides.find((s) => {
      const box: Box = { left: s.x, right: s.x + s.width, top: s.y, bottom: s.y + s.height };
      if (box.left < 0 || box.right > size.width || box.top < 0 || box.bottom > size.height) return false;
      return !discs.some((d) => crosses(box, d)) && !taken.some((t) => crosses(box, t));
    });
    if (free) taken.push({ left: free.x, right: free.x + free.width, top: free.y, bottom: free.y + free.height });
    return free;
  });
}

/** Where a label's text is anchored: the end of its box that sits at the marker, or its middle. */
export function labelAnchor(label: PlacedLabel): number {
  if (label.anchor === 'start') return label.x;
  return label.anchor === 'end' ? label.x + label.width : label.x + label.width / 2;
}

/**
 * The plate drawn behind the name of the marker that is lit, so it reads over its neighbours' names. `measured` is
 * the width the browser gave the text once it was drawn; before that (and in a test) the estimate stands in, which
 * allows for the widest letters and so is a little loose.
 */
export function labelPlate(
  label: PlacedLabel,
  measured?: number,
): { x: number; y: number; width: number; height: number } {
  const width = measured ?? label.width;
  const anchor = labelAnchor(label);
  const left = label.anchor === 'start' ? anchor : label.anchor === 'end' ? anchor - width : anchor - width / 2;
  return { x: tenth(left - 3), y: tenth(label.y - 1), width: tenth(width + 6), height: label.height + 2 };
}

/** One row of the legend: its mark (a number, or the origin's), the whole name, and where "Open in Maps" goes. */
export interface LegendRow {
  key: string;
  /** The marker's number, `you` for where the owner is, or `from` for a named place the tool measured from. */
  mark: string;
  name: string;
  /** How far and which way from the legend's reference: "240 m NE". */
  detail?: string;
  href: string;
}

/** A place's name as the legend writes it: its label, or its coordinates when it has none. */
export const nameOf = (p: MapPoint) => p.label || `${p.lat.toFixed(5)}, ${p.lon.toFixed(5)}`;

/** What a map shows, in a few words: the name a screen reader gives the figure. */
export function mapTitle(map: MapDisplay): string {
  const short = (p: MapPoint) => shortLabel(nameOf(p));
  const near = map.origin ? (map.origin.you ? 'you' : short(map.origin)) : undefined;
  const stops = [...(map.origin && map.points.length < 2 ? [map.origin] : []), ...map.points];
  if (map.route && stops.length >= 2) return `Map: route from ${short(stops[0])} to ${short(stops[stops.length - 1])}`;
  if (map.points.length === 0) return map.origin?.you ? 'Map: where you are' : `Map: ${near ?? 'no places'}`;
  if (map.points.length === 1 && !near) return `Map: ${short(map.points[0])}`;
  const places = `${map.points.length} ${map.points.length === 1 ? 'place' : 'places'}`;
  return near ? `Map: ${places} near ${near}` : `Map: ${places}`;
}

/**
 * The legend: every place of the map as a list, which is what a screen reader reads in place of the drawing.
 * Distances are straight lines from the origin when the tool gave one ("you" when it is where the owner is), else
 * from the first point; `from` names that reference, and is undefined when no row has a distance to show.
 */
export function legendRows(map: MapDisplay, miles: boolean): { from?: string; rows: LegendRow[] } {
  const reference = map.origin ?? (map.points.length > 1 ? map.points[0] : undefined);
  const rows: LegendRow[] = [];
  if (map.origin) {
    rows.push({
      key: 'origin',
      mark: map.origin.you ? 'you' : 'from',
      name: map.origin.you ? `You: ${nameOf(map.origin)}` : nameOf(map.origin),
      href: placeLink(map.origin),
    });
  }
  map.points.forEach((point, i) => {
    const measured = reference && reference !== point;
    rows.push({
      key: `p${i}`,
      mark: String(i + 1),
      name: nameOf(point),
      ...(measured
        ? { detail: `${formatDistance(distance(reference, point), miles)} ${compass(bearing(reference, point))}` }
        : {}),
      href: placeLink(point),
    });
  });
  const measures = rows.some((row) => row.detail !== undefined);
  const from = map.origin?.you ? 'you' : reference ? shortLabel(nameOf(reference)) : undefined;
  return { ...(measures && from ? { from } : {}), rows };
}
