import { type MapDisplay, type MapPoint, placeLink, shortLabel } from '../../src/interaction/map';
import type { PlaceDetails } from '../../src/interaction/placedetails';

/**
 * The geometry of the page's map, apart from the drawing so a test can call it: the Web Mercator projection every
 * web map uses, fitting a view to what is shown, panning and zooming, and the furniture that makes a drawing without
 * a street map still read as a map (a faint grid of meridians and parallels, a scale bar, labels that keep clear of
 * each other and of the controls), and the street map tiles that cover a view. Nothing here fetches anything.
 *
 * Longitude wraps: a view's centre is kept within ±180°, and every place is drawn at the copy of itself nearest the
 * centre, so places either side of the date line sit together.
 */

/** The world is 256 pixels square at zoom 0, as in the standard web map numbering. */
export const TILE_SIZE = 256;
/**
 * The farthest out the view goes, fitted or zoomed. At -1 the whole world is 128 pixels square, so any set of places
 * fits a phone's drawing (358 by 224) with its padding; at 1 a set round the world was cut off there.
 */
export const MIN_ZOOM = -1;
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

/** A longitude as its copy within 180° of `centre`, which may itself be past ±180: the one drawn beside it. */
export const nearLon = (lon: number, centre: number) => centre + ((((lon - centre + 180) % 360) + 360) % 360) - 180;

/**
 * Where a place falls on a drawing of `size` showing `view`: at its copy nearest the view's centre, so a place just
 * across the date line is drawn beside the view and not a world away.
 */
export function toScreen(place: LatLon, view: View, size: Size): Pixel {
  const at = project({ lat: place.lat, lon: nearLon(place.lon, view.lon) }, view.zoom);
  const centre = project(view, view.zoom);
  return { x: at.x - centre.x + size.width / 2, y: at.y - centre.y + size.height / 2 };
}

/** The place under a point of the drawing. Its longitude is not wrapped: west of the date line it is below -180. */
export function fromScreen(point: Pixel, view: View, size: Size): LatLon {
  const centre = project(view, view.zoom);
  return unproject({ x: centre.x + point.x - size.width / 2, y: centre.y + point.y - size.height / 2 }, view.zoom);
}

/** A box on the ground to fit the view to. `east` is never less than `west`: past 180 when it crosses the date line. */
export interface Bounds {
  south: number;
  west: number;
  north: number;
  east: number;
}

/**
 * The narrowest span of longitude that holds them all: everything but the widest gap between two neighbours, the gap
 * across the date line included. Suva, Apia and Nukuʻalofa are 10° apart across the date line, not 350° apart along
 * the equator. A tie keeps the usual box, west to east without crossing.
 */
function lonSpan(lons: number[]): { west: number; east: number } {
  const sorted = [...lons].sort((a, b) => a - b);
  const last = sorted.length - 1;
  let gapAfter = last;
  let widest = sorted[0] + 360 - sorted[last];
  for (let i = 0; i < last; i++) {
    const gap = sorted[i + 1] - sorted[i];
    if (gap > widest) {
      widest = gap;
      gapAfter = i;
    }
  }
  if (gapAfter === last) return { west: sorted[0], east: sorted[last] };
  return { west: sorted[gapAfter + 1], east: sorted[gapAfter] + 360 };
}

/** The box to fit: the one round every point, the origin and the route, the narrower way round the world. */
export function extent(map: MapDisplay): Bounds {
  const places: LatLon[] = [
    ...map.points,
    ...(map.origin ? [map.origin] : []),
    ...(map.route ?? []).map(([lat, lon]) => ({ lat, lon })),
  ];
  const lats = places.map((p) => p.lat);
  return { south: Math.min(...lats), north: Math.max(...lats), ...lonSpan(places.map((p) => p.lon)) };
}

/** The room kept clear inside each edge of the drawing when a view is fitted, in pixels. */
export interface Padding {
  top: number;
  right: number;
  bottom: number;
  left: number;
}

/**
 * The view that shows a box as large as it will go with `padding` pixels clear inside each edge (one number for all
 * four), so a marker at the edge of the box is whole and its label has room. One place alone is centred at
 * PLACE_ZOOM. A drawing smaller than its padding keeps half its size for the box, centred. The view is one the drawing
 * can show (clampView): a place at a pole is centred at the projection's edge, where the scale bar still has a length.
 */
export function fitView(bounds: Bounds, size: Size, padding: number | Padding): View {
  const pad = typeof padding === 'number' ? { top: padding, right: padding, bottom: padding, left: padding } : padding;
  const topLeft = project({ lat: bounds.north, lon: bounds.west }, 0);
  const bottomRight = project({ lat: bounds.south, lon: bounds.east }, 0);
  const across = bottomRight.x - topLeft.x;
  const down = bottomRight.y - topLeft.y;
  if (across <= 0 && down <= 0) return clampView({ lat: bounds.south, lon: bounds.west, zoom: PLACE_ZOOM });
  const room = (length: number, before: number, after: number) => Math.max(length - before - after, length / 2, 1);
  const width = room(size.width, pad.left, pad.right);
  const height = room(size.height, pad.top, pad.bottom);
  const zoom = clamp(
    Math.min(
      across > 0 ? Math.log2(width / across) : Number.POSITIVE_INFINITY,
      down > 0 ? Math.log2(height / down) : Number.POSITIVE_INFINITY,
    ),
    MIN_ZOOM,
    FIT_MAX_ZOOM,
  );
  // The box's middle goes to the middle of the room left inside the padding, which is off the drawing's own middle
  // when one side keeps more (the top, under the zoom buttons). A drawing too small for its padding is not shifted.
  const shift = (length: number, kept: number, before: number, after: number) =>
    kept === length - before - after ? (before - after) / 2 : 0;
  const scale = 2 ** zoom;
  const middle = {
    x: ((topLeft.x + bottomRight.x) / 2) * scale - shift(size.width, width, pad.left, pad.right),
    y: ((topLeft.y + bottomRight.y) / 2) * scale - shift(size.height, height, pad.top, pad.bottom),
  };
  return clampView({ ...unproject(middle, zoom), zoom });
}

/**
 * The room kept clear round what is fitted: a marker and the start of its name, less on a narrow drawing, and at the
 * top enough to keep a marker clear of the zoom buttons over that corner. The foot keeps only a marker's height clear:
 * a name stands beside its marker, and the drawing is too short to give more away.
 */
export function paddingFor(size: Size): Padding {
  const side = Math.round(Math.min(56, size.width * 0.12));
  return { top: Math.max(side, CONTROLS.height + 16), right: side, bottom: Math.min(side, 32), left: side };
}

/** The view that shows the whole of a map on a drawing of `size`. */
export const fittedView = (map: MapDisplay, size: Size): View => fitView(extent(map), size, paddingFor(size));

/** A view the drawing can show: the zoom within its limits, the centre on the projected world, longitude wrapped. */
export function clampView(view: View): View {
  const finite = (v: number, fallback: number) => (Number.isFinite(v) ? v : fallback);
  const lon = finite(view.lon, 0);
  return {
    lat: clamp(finite(view.lat, 0), -MAX_LATITUDE, MAX_LATITUDE),
    // Only a longitude past the edge is wrapped, so one in range keeps every digit it had.
    lon: lon >= -180 && lon < 180 ? lon : ((((lon + 180) % 360) + 360) % 360) - 180,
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

/**
 * The ground a pixel covers at the view's centre, in metres. Mercator stretches with latitude, hence the cosine,
 * taken at most at the projection's edge, so a view at a pole still has a scale.
 */
export function metresPerPixel(view: View): number {
  return (EQUATOR * Math.cos(rad(clamp(view.lat, -MAX_LATITUDE, MAX_LATITUDE)))) / worldSize(view.zoom);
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

/** One ruled line of the grid: where it crosses the drawing, and a key that names it once however the view moves. */
export interface GridLine {
  /** The line's number of steps from 0°, unwrapped: no two lines of one grid share it. */
  index: number;
  at: number;
}

/**
 * The faint grid that stands in for a street map: meridians and parallels at the finest round step that keeps them
 * GRID_MIN_GAP apart. It moves and rescales with the view as a map would, which is what makes a drawing of dots read
 * as one. It carries no coordinates: a degree means nothing to someone looking for a café. Meridians are ruled once
 * round the world, within 180° of the centre, so a view zoomed out past the world's width draws no line twice; and
 * parallels stop where the projection does.
 */
export function graticule(view: View, size: Size): { step: number; meridians: GridLine[]; parallels: GridLine[] } {
  const perDegree = worldSize(view.zoom) / 360;
  const step = GRID_STEPS.findLast((s) => s * perDegree >= GRID_MIN_GAP) ?? GRID_STEPS[0];
  const northWest = fromScreen({ x: 0, y: 0 }, view, size);
  const southEast = fromScreen({ x: size.width, y: size.height }, view, size);
  const west = Math.max(northWest.lon, view.lon - 180);
  const east = Math.min(southEast.lon, view.lon + 180);
  const meridians: GridLine[] = [];
  for (let i = Math.ceil(west / step); i * step < east; i++) {
    meridians.push({ index: i, at: size.width / 2 + (i * step - view.lon) * perDegree });
  }
  const parallels: GridLine[] = [];
  const top = Math.min(northWest.lat, 85);
  const bottom = Math.max(southEast.lat, -85);
  for (let i = Math.floor(top / step); i >= Math.ceil(bottom / step); i--) {
    parallels.push({ index: i, at: toScreen({ lat: i * step, lon: view.lon }, view, size).y });
  }
  return { step, meridians, parallels };
}

/** One street map tile as the drawing places it: its address, the engine path it is asked for at, and its box. */
export interface Tile {
  /** Unique within one drawing: a copy of the world beside another has the same z/x/y but its own column. */
  key: string;
  z: number;
  x: number;
  y: number;
  /** Relative to the page, so it is asked of the engine on https://quail.fly and quail://app alike. */
  href: string;
  left: number;
  top: number;
  width: number;
  height: number;
}

/**
 * The street map tiles that cover a drawing of `size` showing `view`, from the engine's /tiles/ (src/web/tiles.ts).
 * The zoom is the nearest whole level from 0 to MAX_ZOOM, its tiles scaled to the view's own zoom. Columns wrap round
 * the world, as places do, so the tiles either side of the date line sit together and a view zoomed out past the
 * world's width shows copies of it; rows past the poles are left out, showing the ground. Each edge is rounded to the
 * pixel and shared with the neighbour's, so no hairline of ground shows between two tiles.
 */
export function tilesFor(view: View, size: Size): Tile[] {
  if (!(size.width > 0 && size.height > 0)) return [];
  const z = clamp(Math.round(view.zoom), 0, MAX_ZOOM);
  const side = 2 ** z;
  const span = TILE_SIZE * 2 ** (view.zoom - z);
  const centre = project(view, z);
  // Where the world's north-west corner falls on the drawing, at the view's zoom.
  const originX = size.width / 2 - (centre.x * span) / TILE_SIZE;
  const originY = size.height / 2 - (centre.y * span) / TILE_SIZE;
  const edgeX = (column: number) => Math.round(originX + column * span);
  const edgeY = (row: number) => Math.round(originY + row * span);
  const tiles: Tile[] = [];
  const firstRow = Math.max(0, Math.floor(-originY / span));
  const lastRow = Math.min(side - 1, Math.ceil((size.height - originY) / span) - 1);
  const firstColumn = Math.floor(-originX / span);
  const lastColumn = Math.ceil((size.width - originX) / span) - 1;
  for (let row = firstRow; row <= lastRow; row++) {
    for (let column = firstColumn; column <= lastColumn; column++) {
      const x = ((column % side) + side) % side;
      tiles.push({
        key: `${z}/${column}/${row}`,
        z,
        x,
        y: row,
        href: `/tiles/${z}/${x}/${row}.png`,
        left: edgeX(column),
        top: edgeY(row),
        width: edgeX(column + 1) - edgeX(column),
        height: edgeY(row + 1) - edgeY(row),
      });
    }
  }
  return tiles;
}

/** A coordinate of the drawing to a tenth of a pixel: as fine as the eye can tell, and short in the markup. */
export const tenth = (v: number) => Math.round(v * 10) / 10;

/**
 * A route as an SVG path on the drawing: a move to its first vertex and a line to each of the rest. Each vertex is
 * taken at its copy nearest the one before, so a road across the date line is one line and not a stroke across the
 * whole drawing; the first is nearest the view's centre.
 */
export function routePath(route: [number, number][], view: View, size: Size): string {
  const centre = project(view, view.zoom);
  let lon = view.lon;
  return route
    .map(([lat, raw], i) => {
      lon = nearLon(raw, lon);
      const at = project({ lat, lon }, view.zoom);
      const [x, y] = [at.x - centre.x + size.width / 2, at.y - centre.y + size.height / 2];
      return `${i === 0 ? 'M' : 'L'}${tenth(x)},${tenth(y)}`;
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

/** The longest name written on the drawing, in characters as a reader counts them; the legend has every name whole. */
const LABEL_CHARS = 26;

/**
 * A text's characters as a reader counts them: a family emoji joined by zero-width joiners, a flag or a letter with
 * its accent is one. Where the browser cannot segment text, by code point, so a surrogate pair is never split.
 */
function characters(text: string): string[] {
  if (typeof Intl !== 'undefined' && typeof Intl.Segmenter === 'function') {
    return Array.from(new Intl.Segmenter(undefined, { granularity: 'grapheme' }).segment(text), (s) => s.segment);
  }
  return Array.from(text);
}

/** A name cut to LABEL_CHARS characters with an ellipsis, between whole characters. */
function cutName(text: string): string {
  if (text.length <= LABEL_CHARS) return text;
  const chars = characters(text);
  return chars.length > LABEL_CHARS ? `${chars.slice(0, LABEL_CHARS).join('').trimEnd()}…` : text;
}
/**
 * A label's width before the page has measured its text (and in a test): measured in the page, the drawing's small
 * text runs from 5.5px a letter ("Barista") to 6.5px ("Stumptown Coffee Roast…"); this allows the widest.
 */
const LABEL_GLYPH = 6.6;
const LABEL_HEIGHT = 14;
/** The room between a marker and its name, and how far past a marker's disc its ring is drawn. */
const LABEL_GAP = 4;

/** How wide a piece of text is drawn, in pixels. */
export type Measure = (text: string) => number;
/** The estimate that stands in until the page has measured the text: generous, so a name never runs long. */
export const estimateWidth: Measure = (text) => text.length * LABEL_GLYPH;

/** A rectangle of the drawing, by its edges. */
export interface Area {
  left: number;
  right: number;
  top: number;
  bottom: number;
}
const crosses = (a: Area, b: Area) => a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom;

/** The edge the scale bar and the north mark keep from. */
export const EDGE = 12;
/** The longest the scale bar is drawn. */
export const SCALE_ROOM = 96;
/** The zoom and reset buttons in the top corner, with the room round them: three small buttons on a plate. */
const CONTROLS = { width: 112, height: 48 };

/**
 * The parts of the drawing a name may not cover: the zoom buttons (top right), the scale bar and its length (bottom
 * left) and the north mark (bottom right). A name under one of them would be cut off or hidden.
 */
export function furniture(size: Size): Area[] {
  return [
    { left: size.width - CONTROLS.width, right: size.width, top: 0, bottom: CONTROLS.height },
    { left: 0, right: EDGE + SCALE_ROOM + 8, top: size.height - EDGE - 26, bottom: size.height },
    { left: size.width - EDGE - 24, right: size.width, top: size.height - EDGE - 36, bottom: size.height },
  ];
}

/**
 * A way to measure text that asks a canvas once per name and remembers it. `context` is a 2D canvas context with its
 * font set to the labels' own; without one (no canvas, or a test) the estimate stands in.
 */
export function cachedMeasure(context: { measureText(text: string): { width: number } } | undefined): Measure {
  if (!context) return estimateWidth;
  const known = new Map<string, number>();
  return (text) => {
    let width = known.get(text);
    if (width === undefined) {
      width = context.measureText(text).width;
      known.set(text, width);
    }
    return width;
  };
}

/**
 * A place for each marker's name, in the markers' order: to its right, else its left, below or above, wherever the
 * name crosses no marker, no name already placed, nothing in `taken` (the controls, the scale bar, the north mark)
 * and no edge of the drawing. A marker with no free side, or off the drawing, gets `undefined`: its name is left out
 * here and read in the legend, never drawn over another. `measure` gives a name's width; it is estimated without one.
 */
export function layoutLabels(
  marks: Mark[],
  size: Size,
  { measure = estimateWidth, taken: kept = [] }: { measure?: Measure; taken?: Area[] } = {},
): (PlacedLabel | undefined)[] {
  const reach = (m: Mark) => m.r + LABEL_GAP;
  const discs: Area[] = marks.map((m) => ({
    left: m.x - reach(m),
    right: m.x + reach(m),
    top: m.y - reach(m),
    bottom: m.y + reach(m),
  }));
  const taken: Area[] = [...kept];
  return marks.map((m) => {
    if (m.x < 0 || m.x > size.width || m.y < 0 || m.y > size.height || m.text === '') return undefined;
    const text = cutName(m.text);
    const width = measure(text) + 2;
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
      const box: Area = { left: s.x, right: s.x + s.width, top: s.y, bottom: s.y + s.height };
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

/** The plate drawn behind the name of the marker that is lit, so it reads over its neighbours' names. */
export function labelPlate(label: PlacedLabel): { x: number; y: number; width: number; height: number } {
  return { x: tenth(label.x - 2), y: tenth(label.y - 1), width: tenth(label.width + 4), height: label.height + 2 };
}

/**
 * The names drawn beside the lit one: all but the lit marker's own (`lit`, its index, is drawn on its plate after
 * them) and any its plate crosses. The lit name may have been placed over its neighbours' when its marker had no free
 * side, and a plate only half over another name leaves the rest of that name sticking out from under it.
 */
export function labelsBesideLit(
  labels: (PlacedLabel | undefined)[],
  lit: number,
  litLabel: PlacedLabel | undefined,
): (PlacedLabel | undefined)[] {
  const plate = litLabel && labelPlate(litLabel);
  const covered = (l: PlacedLabel) =>
    plate !== undefined &&
    crosses(
      { left: plate.x, right: plate.x + plate.width, top: plate.y, bottom: plate.y + plate.height },
      { left: l.x, right: l.x + l.width, top: l.y, bottom: l.y + l.height },
    );
  return labels.map((label, i) => (label === undefined || i === lit || covered(label) ? undefined : label));
}

/**
 * Two places nearer than this, in metres, are one spot: the legend says "same place" with no direction, and the
 * drawing sets the second marker beside the first (fanOut). A metre is the six decimal places a map's coordinates
 * keep, ten times over.
 */
export const SAME_PLACE = 1;
/**
 * How far from its spot a marker sharing it is drawn: just past the first marker's disc (12 pixels round), so its ring
 * touches the first one's and covers none of its number. At 20 the ring covered the corner of the first number.
 */
const FAN = 26;

/**
 * How far to move each place's marker on the drawing, in pixels, so places at one spot do not hide each other's
 * numbers: the first at a spot stays where it is, and each one after it is set round it, the first up and to the
 * right, then on round clockwise, a ring further out every six.
 */
export function fanOut(places: LatLon[]): Pixel[] {
  const spots: { at: LatLon; count: number }[] = [];
  return places.map((place) => {
    const spot = spots.find((s) => distance(s.at, place) < SAME_PLACE);
    if (!spot) {
      spots.push({ at: place, count: 1 });
      return { x: 0, y: 0 };
    }
    const k = spot.count++ - 1;
    const angle = -Math.PI / 4 + ((k % 6) * Math.PI) / 3;
    const reach = FAN * (1 + Math.floor(k / 6));
    return { x: tenth(reach * Math.cos(angle)), y: tenth(reach * Math.sin(angle)) };
  });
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
  /** What a search knows about the place, shown under its name. */
  details?: PlaceDetails;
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

/** A travel time as the route tool writes it: "21 min", "1 h 05 min". */
export function formatDuration(seconds: number): string {
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${Math.max(1, minutes)} min`;
  return `${Math.floor(minutes / 60)} h ${String(minutes % 60).padStart(2, '0')} min`;
}

const BY: Record<string, string> = { car: 'by car', bike: 'by bike', foot: 'on foot' };

/**
 * A route's own length and time along the road, as the routing server gave them: "16 km by car, about 21 min".
 * Undefined for a map with no route or no distance.
 */
export function tripText(map: MapDisplay, miles: boolean): string | undefined {
  if (!map.route || map.distance === undefined) return undefined;
  const how = map.travel ? ` ${BY[map.travel]}` : '';
  const time = map.duration === undefined ? '' : `, about ${formatDuration(map.duration)}`;
  return `${formatDistance(map.distance, miles)}${how}${time}`;
}

/** How far and which way `to` is from `from`: "240 m NE", or "same place" under a metre, where a bearing means nothing. */
function distanceText(from: LatLon, to: LatLon, miles: boolean): string {
  const metres = distance(from, to);
  return metres < SAME_PLACE ? 'same place' : `${formatDistance(metres, miles)} ${compass(bearing(from, to))}`;
}

/**
 * The legend: every place of the map as a list, which is what a screen reader reads in place of the drawing.
 * Distances are straight lines from the origin when the tool gave one ("you" when it is where the owner is), else
 * from the first point; `from` names that reference, and is undefined when no row has a distance to show. A route
 * with its road distance says that instead (`trip`), and its stops have no straight-line distance beside it.
 */
export function legendRows(map: MapDisplay, miles: boolean): { from?: string; trip?: string; rows: LegendRow[] } {
  const trip = tripText(map, miles);
  const reference = trip ? undefined : (map.origin ?? (map.points.length > 1 ? map.points[0] : undefined));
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
      ...(measured ? { detail: distanceText(reference, point, miles) } : {}),
      href: placeLink(point),
      ...(point.details ? { details: point.details } : {}),
    });
  });
  const measures = rows.some((row) => row.detail !== undefined);
  const from = map.origin?.you ? 'you' : reference ? shortLabel(nameOf(reference)) : undefined;
  return { ...(measures && from ? { from } : {}), ...(trip ? { trip } : {}), rows };
}
