import { describe, expect, it } from 'vitest';
import type { MapDisplay } from '../src/interaction/map';
import {
  bearing,
  cachedMeasure,
  clampView,
  compass,
  distance,
  EDGE,
  estimateWidth,
  extent,
  FIT_MAX_ZOOM,
  fanOut,
  fittedView,
  fitView,
  formatDistance,
  formatDuration,
  fromScreen,
  furniture,
  graticule,
  labelPlate,
  labelsBesideLit,
  layoutLabels,
  legendRows,
  MAX_LATITUDE,
  MAX_ZOOM,
  MIN_ZOOM,
  PLACE_ZOOM,
  panBy,
  pinchView,
  project,
  routePath,
  SAME_PLACE,
  SCALE_ROOM,
  type Size,
  scaleBar,
  type Tile,
  tilesFor,
  toScreen,
  tripText,
  unproject,
  usesMiles,
  type View,
  zoomAbout,
} from '../web/src/map';
import { climbView, FLAT_SPAN, stepsView } from '../web/src/maproute';

const PORTLAND = { lat: 45.5202, lon: -122.6742 };
const SIZE = { width: 640, height: 360 };
const worldWidth = (zoom: number) => 256 * 2 ** zoom;

describe('Web Mercator', () => {
  it('puts the equator at the middle of the world and the corner at the top left', () => {
    expect(project({ lat: 0, lon: 0 }, 0)).toEqual({ x: 128, y: 128 });
    const corner = project({ lat: MAX_LATITUDE, lon: -180 }, 0);
    expect(corner.x).toBeCloseTo(0, 6);
    expect(corner.y).toBeCloseTo(0, 6);
    // The world doubles with each zoom level.
    expect(project({ lat: 0, lon: 0 }, 3)).toEqual({ x: 1024, y: 1024 });
  });

  it('projects a known place to its known pixel, and back', () => {
    const px = project(PORTLAND, 12);
    expect(px.x).toBeCloseTo(166973.4946, 3);
    expect(px.y).toBeCloseTo(375046.4182, 3);
    const back = unproject(px, 12);
    expect(back.lat).toBeCloseTo(PORTLAND.lat, 9);
    expect(back.lon).toBeCloseTo(PORTLAND.lon, 9);
  });

  it('holds a latitude past what the projection can show at its edge, never at infinity', () => {
    expect(project({ lat: 90, lon: 0 }, 0).y).toBeCloseTo(0, 6);
    expect(project({ lat: -90, lon: 0 }, 0).y).toBeCloseTo(256, 6);
  });
});

describe('where a place falls on the screen', () => {
  const view: View = { ...PORTLAND, zoom: 14 };

  it('puts the centre of the view at the centre of the drawing', () => {
    expect(toScreen(PORTLAND, view, SIZE)).toEqual({ x: 320, y: 180 });
  });

  it('puts north up and east right', () => {
    expect(toScreen({ lat: 45.53, lon: PORTLAND.lon }, view, SIZE).y).toBeLessThan(180);
    expect(toScreen({ lat: PORTLAND.lat, lon: -122.66 }, view, SIZE).x).toBeGreaterThan(320);
  });

  it('reads a screen point back as its place', () => {
    const place = fromScreen({ x: 100, y: 300 }, view, SIZE);
    const again = toScreen(place, view, SIZE);
    expect(again.x).toBeCloseTo(100, 6);
    expect(again.y).toBeCloseTo(300, 6);
  });
});

describe('fitting the view to what is shown', () => {
  const cafes: MapDisplay = {
    kind: 'map',
    origin: { lat: 45.52025, lon: -122.67419, label: 'Portland, Oregon', you: true },
    points: [
      { lat: 45.5223, lon: -122.6734, label: 'Stumptown Coffee' },
      { lat: 45.5194, lon: -122.6815, label: 'Case Study Coffee' },
      { lat: 45.5262, lon: -122.6843, label: 'Barista' },
    ],
  };

  it('takes the box round every point, the origin and the route', () => {
    expect(extent(cafes)).toEqual({ south: 45.5194, west: -122.6843, north: 45.5262, east: -122.6734 });
    const route: MapDisplay = {
      kind: 'map',
      points: [cafes.points[0]],
      route: [
        [45.5, -122.7],
        [45.6, -122.6],
      ],
    };
    expect(extent(route)).toEqual({ south: 45.5, west: -122.7, north: 45.6, east: -122.6 });
  });

  it('shows everything inside the padding, as large as it will go', () => {
    const padding = 48;
    const view = fitView(extent(cafes), SIZE, padding);
    const all = [cafes.origin as { lat: number; lon: number }, ...cafes.points].map((p) => toScreen(p, view, SIZE));
    for (const p of all) {
      expect(p.x).toBeGreaterThanOrEqual(padding - 1e-6);
      expect(p.x).toBeLessThanOrEqual(SIZE.width - padding + 1e-6);
      expect(p.y).toBeGreaterThanOrEqual(padding - 1e-6);
      expect(p.y).toBeLessThanOrEqual(SIZE.height - padding + 1e-6);
    }
    // One axis is tight: the outermost points touch the padding on it.
    const tightX = Math.min(...all.map((p) => p.x)) - padding < 1e-6;
    const tightY = Math.min(...all.map((p) => p.y)) - padding < 1e-6;
    expect(tightX || tightY).toBe(true);
  });

  it('centres one place at a zoom that shows the streets round it', () => {
    const one = fitView(extent({ kind: 'map', points: [cafes.points[0]] }), SIZE, 48);
    expect(one).toEqual({ lat: 45.5223, lon: -122.6734, zoom: PLACE_ZOOM });
  });

  it('does not zoom past the streets for places a few metres apart', () => {
    const near = { south: 45.5, west: -122.6, north: 45.50001, east: -122.59999 };
    expect(fitView(near, SIZE, 48).zoom).toBe(FIT_MAX_ZOOM);
  });

  it('centres a place at a pole where the projection ends, so the scale bar still has a length', () => {
    for (const lat of [90, -90, 89.9]) {
      const view = fittedView({ kind: 'map', points: [{ lat, lon: 0, label: 'Pole' }] }, SIZE);
      expect(Math.abs(view.lat)).toBeLessThanOrEqual(MAX_LATITUDE);
      const bar = scaleBar(view, 96, false);
      expect(bar.px).toBeGreaterThan(30);
      expect(bar.px).toBeLessThanOrEqual(96);
      expect(bar.label).toMatch(/^\d+ k?m$/);
    }
    // A view somehow at the pole itself measures as the projection's edge does, not as nothing.
    expect(Number.isFinite(scaleBar({ lat: 90, lon: 0, zoom: 5 }, 96, true).px)).toBe(true);
  });

  it('takes the narrower way round the world, across the date line when that is shorter', () => {
    const islands: MapDisplay = {
      kind: 'map',
      points: [
        { lat: -18.1416, lon: 178.4419, label: 'Suva' },
        { lat: -13.8333, lon: -171.7667, label: 'Apia' },
        { lat: -21.1394, lon: -175.2049, label: 'Nukuʻalofa' },
      ],
    };
    const box = extent(islands);
    expect(box.west).toBe(178.4419);
    expect(box.east).toBeCloseTo(188.2333, 4);
    // Places that do not straddle the date line keep the usual box, with no longitude past 180.
    expect(extent({ kind: 'map', points: [islands.points[1], islands.points[2]] })).toEqual({
      south: -21.1394,
      north: -13.8333,
      west: -175.2049,
      east: -171.7667,
    });
  });

  it('wraps a place to its copy nearest the view, so one just across the date line is drawn beside it', () => {
    const view: View = { lat: -18, lon: 179.5, zoom: 6 };
    const apia = toScreen({ lat: -13.8333, lon: -171.7667 }, view, SIZE);
    const suva = toScreen({ lat: -18.1416, lon: 178.4419 }, view, SIZE);
    expect(apia.x).toBeGreaterThan(suva.x);
    expect(apia.x - suva.x).toBeLessThan(worldWidth(6) / 20);
    // A route across the date line is one short line, not a stroke across the world.
    const d = routePath(
      [
        [-16.8, 179.9],
        [-16.81, -179.95],
        [-16.82, -179.8],
      ],
      view,
      SIZE,
    );
    const xs = [...d.matchAll(/[ML](-?[\d.]+),/g)].map((m) => Number(m[1]));
    expect(xs).toHaveLength(3);
    expect(xs[1]).toBeGreaterThan(xs[0]);
    expect(xs[2] - xs[0]).toBeLessThan(100);
  });

  const SETS: Record<string, MapDisplay> = {
    'three capitals across the date line': {
      kind: 'map',
      points: [
        { lat: -18.1416, lon: 178.4419, label: 'Suva' },
        { lat: -13.8333, lon: -171.7667, label: 'Apia' },
        { lat: -21.1394, lon: -175.2049, label: 'Nukuʻalofa' },
      ],
    },
    'four cities round the world': {
      kind: 'map',
      points: [
        { lat: 45.5152, lon: -122.6784, label: 'Portland' },
        { lat: 35.6762, lon: 139.6503, label: 'Tokyo' },
        { lat: 51.5074, lon: -0.1278, label: 'London' },
        { lat: -33.8688, lon: 151.2093, label: 'Sydney' },
      ],
    },
    'the whole world, poles included': {
      kind: 'map',
      points: [
        { lat: 90, lon: 0, label: 'North Pole' },
        { lat: -90, lon: 0, label: 'South Pole' },
        { lat: 0, lon: -179.9, label: 'West' },
        { lat: 0, lon: 60, label: 'Middle' },
        { lat: 10, lon: -60, label: 'Between' },
        { lat: 0, lon: 179.9, label: 'East' },
      ],
    },
  };
  // A phone's drawing (390 wide, less the column's margins, at its least height) and a laptop's at 1280.
  const SIZES: Size[] = [
    { width: 358, height: 224 },
    { width: 768, height: 384 },
    { width: 1280, height: 720 },
  ];

  it.each(Object.entries(SETS))('shows every marker of %s on a phone and on a laptop', (_name, map) => {
    for (const size of SIZES) {
      const view = fittedView(map, size);
      expect(view.zoom).toBeGreaterThanOrEqual(MIN_ZOOM);
      for (const place of map.points) {
        const at = toScreen(place, view, size);
        expect(at.x, `${place.label} at ${size.width}`).toBeGreaterThanOrEqual(12);
        expect(at.x, `${place.label} at ${size.width}`).toBeLessThanOrEqual(size.width - 12);
        expect(at.y, `${place.label} at ${size.width}`).toBeGreaterThanOrEqual(12);
        expect(at.y, `${place.label} at ${size.width}`).toBeLessThanOrEqual(size.height - 12);
        // Nor is a marker (a disc of 12 and its ring) under the zoom buttons in the top corner.
        const [controls] = furniture(size);
        const under = at.x + 15 > controls.left && at.y - 15 < controls.bottom;
        expect(under, `${place.label} under the buttons at ${size.width}`).toBe(false);
      }
    }
    // Places spread round the world need a view further out than zoom 1, where they used to be cut off.
    expect(fittedView(SETS['four cities round the world'], SIZES[0]).zoom).toBeLessThan(1);
  });

  it('still fits when the drawing is smaller than twice the padding', () => {
    const view = fitView(extent(cafes), { width: 60, height: 40 }, 48);
    expect(Number.isFinite(view.zoom)).toBe(true);
    expect(view.zoom).toBeGreaterThanOrEqual(MIN_ZOOM);
  });
});

describe('moving the view', () => {
  const view: View = { ...PORTLAND, zoom: 14 };

  it('pans the drawing by the distance dragged', () => {
    const moved = panBy(view, 40, -25);
    const at = toScreen(PORTLAND, moved, SIZE);
    expect(at.x).toBeCloseTo(360, 6);
    expect(at.y).toBeCloseTo(155, 6);
  });

  it('zooms about a point: the place under the pointer stays under it', () => {
    const anchor = { x: 500, y: 90 };
    const place = fromScreen(anchor, view, SIZE);
    const zoomed = zoomAbout(view, 16.5, anchor, SIZE);
    expect(zoomed.zoom).toBe(16.5);
    const after = toScreen(place, zoomed, SIZE);
    expect(after.x).toBeCloseTo(anchor.x, 4);
    expect(after.y).toBeCloseTo(anchor.y, 4);
  });

  it('zooms about the centre without moving it', () => {
    const zoomed = zoomAbout(view, 12, { x: 320, y: 180 }, SIZE);
    expect(zoomed.lat).toBeCloseTo(view.lat, 9);
    expect(zoomed.lon).toBeCloseTo(view.lon, 9);
  });

  it('follows two fingers: spreading zooms about the point between them, and moving both pans', () => {
    const from = { centre: { x: 200, y: 120 }, distance: 80 };
    const held = fromScreen(from.centre, view, SIZE);
    const spread = pinchView(view, from, { centre: from.centre, distance: 160 }, SIZE);
    expect(spread.zoom).toBeCloseTo(15, 9);
    expect(toScreen(held, spread, SIZE).x).toBeCloseTo(200, 4);
    expect(toScreen(held, spread, SIZE).y).toBeCloseTo(120, 4);
    const carried = pinchView(view, from, { centre: { x: 260, y: 100 }, distance: 40 }, SIZE);
    expect(carried.zoom).toBeCloseTo(13, 9);
    expect(toScreen(held, carried, SIZE).x).toBeCloseTo(260, 4);
    expect(toScreen(held, carried, SIZE).y).toBeCloseTo(100, 4);
    // Fingers that have not parted yet change nothing.
    const still = pinchView(view, { ...from, distance: 0 }, from, SIZE);
    expect(still.zoom).toBe(view.zoom);
    expect(still.lat).toBeCloseTo(view.lat, 9);
    expect(still.lon).toBeCloseTo(view.lon, 9);
  });

  it('clamps the zoom, the latitude and the longitude, and leaves a longitude in range exactly as it was', () => {
    expect(clampView({ lat: 45.5223, lon: -122.6734, zoom: 15 }).lon).toBe(-122.6734);
    expect(clampView({ lat: 0, lon: 0, zoom: 40 }).zoom).toBe(MAX_ZOOM);
    expect(clampView({ lat: 0, lon: 0, zoom: -3 }).zoom).toBe(MIN_ZOOM);
    expect(clampView({ lat: 89, lon: 0, zoom: 3 }).lat).toBe(MAX_LATITUDE);
    expect(clampView({ lat: -89, lon: 0, zoom: 3 }).lat).toBe(-MAX_LATITUDE);
    expect(clampView({ lat: 0, lon: 190, zoom: 3 }).lon).toBe(-170);
    expect(clampView({ lat: 0, lon: -200, zoom: 3 }).lon).toBe(160);
    expect(clampView({ lat: Number.NaN, lon: Number.NaN, zoom: Number.NaN })).toEqual({
      lat: 0,
      lon: 0,
      zoom: MIN_ZOOM,
    });
    expect(zoomAbout(view, 99, { x: 0, y: 0 }, SIZE).zoom).toBe(MAX_ZOOM);
    expect(panBy({ lat: 84, lon: 0, zoom: 2 }, 0, 5000).lat).toBe(MAX_LATITUDE);
  });
});

describe('distance and bearing', () => {
  const paris = { lat: 48.8566, lon: 2.3522 };
  const london = { lat: 51.5074, lon: -0.1278 };

  it('measures the great circle', () => {
    expect(Math.round(distance(paris, london) / 1000)).toBe(344);
    expect(distance(paris, paris)).toBe(0);
  });

  it('gives the bearing to set out on, clockwise from north', () => {
    expect(bearing({ lat: 0, lon: 0 }, { lat: 1, lon: 0 })).toBeCloseTo(0, 6);
    expect(bearing({ lat: 0, lon: 0 }, { lat: 0, lon: 1 })).toBeCloseTo(90, 6);
    expect(bearing({ lat: 0, lon: 0 }, { lat: -1, lon: 0 })).toBeCloseTo(180, 6);
    expect(bearing({ lat: 0, lon: 0 }, { lat: 0, lon: -1 })).toBeCloseTo(270, 6);
    expect(bearing(paris, london)).toBeCloseTo(330.02, 1);
  });

  it('names the bearing by its nearest of eight points', () => {
    expect([0, 44, 46, 90, 135, 180, 225, 270, 315, 338, 359.9].map(compass)).toEqual([
      'N',
      'NE',
      'NE',
      'E',
      'SE',
      'S',
      'SW',
      'W',
      'NW',
      'N',
      'N',
    ]);
  });

  it("writes a distance in the reader's units", () => {
    expect(usesMiles('en-US')).toBe(true);
    expect(usesMiles('en-GB')).toBe(false);
    expect(usesMiles('de')).toBe(false);
    expect(formatDistance(350, false)).toBe('350 m');
    expect(formatDistance(1234, false)).toBe('1.2 km');
    expect(formatDistance(12500, false)).toBe('13 km');
    expect(formatDistance(100, true)).toBe('328 ft');
    expect(formatDistance(1609.344 * 3.2, true)).toBe('3.2 mi');
    expect(formatDistance(1609.344 * 42, true)).toBe('42 mi');
  });
});

describe('the scale bar', () => {
  it('is a round length no longer than the room it has', () => {
    const bar = scaleBar({ ...PORTLAND, lat: 45.5, zoom: 15 }, 100, false);
    expect(bar.label).toBe('200 m');
    expect(bar.px).toBeCloseTo(59.73, 1);
    expect(scaleBar({ lat: 0, lon: 0, zoom: 0 }, 100, false)).toMatchObject({ label: '10000 km' });
    expect(scaleBar({ lat: 0, lon: 0, zoom: 0 }, 100, false).px).toBeCloseTo(63.88, 1);
  });

  it('is in feet and miles for a reader who uses them', () => {
    const bar = scaleBar({ ...PORTLAND, lat: 45.5, zoom: 15 }, 100, true);
    expect(bar.label).toBe('1000 ft');
    expect(bar.px).toBeCloseTo(91.03, 1);
    expect(scaleBar({ ...PORTLAND, zoom: 9 }, 100, true).label).toBe('10 mi');
  });

  it('is never longer than its room, at any zoom', () => {
    for (let zoom = MIN_ZOOM; zoom <= MAX_ZOOM; zoom += 0.37) {
      for (const miles of [true, false]) {
        const bar = scaleBar({ ...PORTLAND, zoom }, 96, miles);
        expect(bar.px).toBeLessThanOrEqual(96);
        expect(bar.px).toBeGreaterThan(96 / 3);
      }
    }
  });
});

describe('the street map tiles under the drawing', () => {
  /** Every column and row edge is shared by its neighbours, and the tiles reach past every edge of the drawing. */
  const expectCovered = (tiles: Tile[], size: Size) => {
    const lefts = [...new Set(tiles.map((t) => t.left))].sort((a, b) => a - b);
    const tops = [...new Set(tiles.map((t) => t.top))].sort((a, b) => a - b);
    expect(lefts[0]).toBeLessThanOrEqual(0);
    expect(Math.max(...tiles.map((t) => t.left + t.width))).toBeGreaterThanOrEqual(size.width);
    for (let i = 1; i < lefts.length; i++) {
      const before = tiles.find((t) => t.left === lefts[i - 1]) as Tile;
      expect(before.left + before.width).toBe(lefts[i]);
    }
    for (let i = 1; i < tops.length; i++) {
      const before = tiles.find((t) => t.top === tops[i - 1]) as Tile;
      expect(before.top + before.height).toBe(tops[i]);
    }
    expect(new Set(tiles.map((t) => t.key)).size).toBe(tiles.length);
  };

  it('covers the drawing with whole-pixel tiles at the view zoom, the one under the centre where it belongs', () => {
    const view: View = { ...PORTLAND, zoom: 15 };
    const tiles = tilesFor(view, SIZE);
    expectCovered(tiles, SIZE);
    expect(tiles.every((t) => t.z === 15 && t.width >= 255 && t.width <= 257)).toBe(true);
    expect(Math.min(...tiles.map((t) => t.top))).toBeLessThanOrEqual(0);
    expect(Math.max(...tiles.map((t) => t.top + t.height))).toBeGreaterThanOrEqual(SIZE.height);
    const centre = project(view, 15);
    const middle = tiles.find((t) => t.x === Math.floor(centre.x / 256) && t.y === Math.floor(centre.y / 256));
    expect(middle).toBeDefined();
    const m = middle as Tile;
    // The tile's corner is where Web Mercator puts it, to the pixel.
    expect(Math.abs(m.left - (SIZE.width / 2 - (centre.x - m.x * 256)))).toBeLessThanOrEqual(1);
    expect(Math.abs(m.top - (SIZE.height / 2 - (centre.y - m.y * 256)))).toBeLessThanOrEqual(1);
    expect(m.href).toBe(`/tiles/15/${m.x}/${m.y}.png`);
  });

  it('takes the nearest whole zoom between levels, and scales its tiles to fit', () => {
    const lower = tilesFor({ ...PORTLAND, zoom: 14.4 }, SIZE);
    expect(lower.every((t) => t.z === 14)).toBe(true);
    expect(lower[0].width).toBeGreaterThanOrEqual(Math.floor(256 * 2 ** 0.4));
    expect(lower[0].width).toBeLessThanOrEqual(Math.ceil(256 * 2 ** 0.4));
    const upper = tilesFor({ ...PORTLAND, zoom: 14.6 }, SIZE);
    expect(upper.every((t) => t.z === 15)).toBe(true);
    expect(upper[0].width).toBeLessThanOrEqual(Math.ceil(256 * 2 ** -0.4));
    expectCovered(upper, SIZE);
  });

  it('wraps across the date line, drawing the tiles either side of it together', () => {
    const view: View = { lat: -17.7, lon: 179.95, zoom: 6 };
    const tiles = tilesFor(view, SIZE);
    expectCovered(tiles, SIZE);
    const xs = new Set(tiles.map((t) => t.x));
    expect(xs.has(63)).toBe(true);
    expect(xs.has(0)).toBe(true);
    expect(tiles.every((t) => t.x >= 0 && t.x < 64)).toBe(true);
    const east = tiles.find((t) => t.x === 0) as Tile;
    const west = tiles.find((t) => t.x === 63 && t.y === east.y) as Tile;
    expect(west.left + west.width).toBe(east.left);
  });

  it('draws no rows past the poles, and copies of the whole world when zoomed right out', () => {
    const out = tilesFor({ lat: 0, lon: 0, zoom: MIN_ZOOM }, SIZE);
    expect(out.every((t) => t.z === 0 && t.x === 0 && t.y === 0)).toBe(true);
    expect(out.length).toBeGreaterThanOrEqual(5);
    expect(out[0].width).toBe(128);
    const north = tilesFor({ lat: MAX_LATITUDE, lon: 0, zoom: 4 }, SIZE);
    expect(north.every((t) => t.y >= 0 && t.y < 16)).toBe(true);
    expect(Math.min(...north.map((t) => t.top))).toBe(SIZE.height / 2);
  });

  it('asks for nothing on a drawing with no size, and never past street level', () => {
    expect(tilesFor({ ...PORTLAND, zoom: 15 }, { width: 0, height: 0 })).toEqual([]);
    expect(tilesFor({ ...PORTLAND, zoom: MAX_ZOOM }, SIZE).every((t) => t.z === 19)).toBe(true);
  });
});

describe('the grid that stands in for a street map', () => {
  it('rules meridians and parallels at a round step, a comfortable distance apart', () => {
    const view: View = { ...PORTLAND, zoom: 14 };
    const grid = graticule(view, SIZE);
    expect(grid.step).toBe(0.01);
    expect(grid.meridians.length).toBeGreaterThanOrEqual(3);
    expect(grid.meridians.length).toBeLessThanOrEqual(10);
    expect(grid.parallels.length).toBeGreaterThanOrEqual(2);
    const gap = grid.meridians[1].at - grid.meridians[0].at;
    expect(gap).toBeGreaterThanOrEqual(60);
    expect(gap).toBeLessThanOrEqual(200);
    for (const m of grid.meridians) {
      expect(m.at).toBeGreaterThanOrEqual(0);
      expect(m.at).toBeLessThanOrEqual(SIZE.width);
    }
    // -122.67° is 12267 steps of 0.01° west of 0°, and it is where it should be.
    const line = grid.meridians.find((m) => m.index === -12267);
    expect(line?.at).toBeCloseTo(toScreen({ lat: PORTLAND.lat, lon: -122.67 }, view, SIZE).x, 6);
    // North is up: a parallel further north is drawn higher.
    const [a, b] = grid.parallels;
    expect(a.index).toBeGreaterThan(b.index);
    expect(a.at).toBeLessThan(b.at);
  });

  it('widens the step as the view zooms out', () => {
    expect(graticule({ ...PORTLAND, zoom: 5 }, SIZE).step).toBe(5);
    expect(graticule({ ...PORTLAND, zoom: 1 }, SIZE).step).toBe(90);
  });

  it('rules each line once, however far out the view is and wherever the date line falls', () => {
    for (const view of [
      { lat: 0, lon: 0, zoom: MIN_ZOOM },
      { lat: 20, lon: 179, zoom: 0 },
      { lat: -18, lon: -179.5, zoom: 1.3 },
      { lat: -18, lon: 179.5, zoom: 6 },
    ]) {
      for (const size of [SIZE, { width: 1280, height: 720 }]) {
        const grid = graticule(view, size);
        const meridians = grid.meridians.map((m) => m.index);
        const parallels = grid.parallels.map((p) => p.index);
        expect(new Set(meridians).size).toBe(meridians.length);
        expect(new Set(parallels).size).toBe(parallels.length);
        // No two meridians are the same line round the world, and none is ruled more than 180° from the centre.
        const lons = meridians.map((i) => i * grid.step);
        expect(Math.max(...lons) - Math.min(...lons)).toBeLessThan(360);
        for (const lon of lons) expect(Math.abs(lon - view.lon)).toBeLessThanOrEqual(180);
      }
    }
    // Across the date line both sides are ruled.
    const across = graticule({ lat: -18, lon: 179.5, zoom: 6 }, SIZE);
    expect(across.meridians.some((m) => m.index * across.step > 180)).toBe(true);
    expect(across.meridians.some((m) => m.index * across.step < 180)).toBe(true);
  });

  it('rules nothing past the edge of the projection', () => {
    const top = graticule({ lat: 84, lon: 0, zoom: 3 }, SIZE);
    expect(top.parallels.every((p) => Math.abs(p.index * top.step) <= 85)).toBe(true);
  });
});

describe('the route as a path', () => {
  it('draws from the first vertex through the rest, in screen pixels to one decimal', () => {
    const view: View = { ...PORTLAND, zoom: 14 };
    const d = routePath(
      [
        [PORTLAND.lat, PORTLAND.lon],
        [45.53, -122.66],
      ],
      view,
      SIZE,
    );
    expect(d).toMatch(/^M320,180 L\d+(\.\d)?,\d+(\.\d)?$/);
    expect(routePath([], view, SIZE)).toBe('');
  });
});

describe('labels beside the markers', () => {
  const mark = (x: number, y: number, text: string) => ({ x, y, r: 12, text });
  const box = (l: { x: number; y: number; width: number; height: number }) => ({
    left: l.x,
    right: l.x + l.width,
    top: l.y,
    bottom: l.y + l.height,
  });
  const overlap = (a: ReturnType<typeof box>, b: ReturnType<typeof box>) =>
    a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom;

  it('sets a label to the right of its marker when there is room', () => {
    const [label] = layoutLabels([mark(100, 100, 'Stumptown Coffee')], SIZE);
    expect(label).toMatchObject({ text: 'Stumptown Coffee', anchor: 'start' });
    expect(label?.x).toBeGreaterThan(112);
  });

  it('moves a label to another side sooner than let it cross a marker, a label or the edge', () => {
    const marks = [mark(100, 100, 'Stumptown Coffee'), mark(150, 104, 'Case Study Coffee'), mark(620, 200, 'Barista')];
    const labels = layoutLabels(marks, SIZE);
    const placed = labels.filter((l) => l !== undefined);
    expect(placed).toHaveLength(3);
    for (const [i, a] of placed.entries()) {
      expect(a.x).toBeGreaterThanOrEqual(0);
      expect(a.x + a.width).toBeLessThanOrEqual(SIZE.width);
      for (const b of placed.slice(i + 1)) expect(overlap(box(a), box(b))).toBe(false);
      for (const m of marks) {
        // A marker's ring is drawn a few pixels past its disc, and a name keeps clear of that too.
        const ring = { left: m.x - m.r - 4, right: m.x + m.r + 4, top: m.y - m.r - 4, bottom: m.y + m.r + 4 };
        if (m.text !== a.text) expect(overlap(box(a), ring), `${a.text} over ${m.text}`).toBe(false);
      }
    }
    // The marker at the right edge has its label on the left.
    expect(labels[2]).toMatchObject({ anchor: 'end' });
  });

  it('leaves a label out when no side is free: the legend has the name', () => {
    const crowd = Array.from({ length: 12 }, (_, i) =>
      mark(300 + (i % 4) * 14, 170 + Math.floor(i / 4) * 14, `Café ${i}`),
    );
    const labels = layoutLabels(crowd, SIZE);
    expect(labels.some((l) => l === undefined)).toBe(true);
    expect(labels.some((l) => l !== undefined)).toBe(true);
  });

  it('cuts a long name, and writes none for a marker off the drawing', () => {
    const [long, off] = layoutLabels(
      [mark(100, 100, 'Portland International Airport Terminal'), mark(-50, 100, 'Elsewhere')],
      SIZE,
    );
    expect(long?.text).toBe('Portland International Air…');
    expect(off).toBeUndefined();
    // "Stumptown Coffee Roasters" is a usual length for a place's name, and is written whole.
    expect(layoutLabels([mark(100, 100, 'Stumptown Coffee Roasters')], SIZE)[0]?.text).toBe(
      'Stumptown Coffee Roasters',
    );
  });

  it('cuts a long name between whole characters, never inside an emoji', () => {
    const family = '\u{1F468}\u200D\u{1F469}\u200D\u{1F467}\u200D\u{1F466}';
    const flag = '\u{1F1F5}\u{1F1F9}';
    for (const name of [`Caf\u00e9 ${family.repeat(30)}`, `Bar ${flag.repeat(30)}`, `${family}${'x'.repeat(40)}`]) {
      const [label] = layoutLabels([mark(100, 100, name)], { width: 2000, height: 360 });
      const text = label?.text ?? '';
      expect(text.endsWith('\u2026')).toBe(true);
      const kept = text.slice(0, -1);
      // What is kept is the name's own start, ending on a whole character.
      expect(name.startsWith(kept)).toBe(true);
      const rest = name.slice(kept.length);
      expect(rest.startsWith(family) || rest.startsWith(flag) || /^[ x]/.test(rest)).toBe(true);
      expect([...new Intl.Segmenter().segment(kept)].length).toBeLessThanOrEqual(26);
    }
  });

  it('allows a name the room its widest letters take, so it never runs under the next marker', () => {
    // Measured in the page: the small text of the drawing averages 6.5px a letter for a name like this one.
    const [label] = layoutLabels([mark(100, 100, 'Stumptown Coffee Roast…')], SIZE);
    expect(label?.width).toBeGreaterThanOrEqual(148.6);
    // The second marker stands just past where the first one's name would end; the name goes elsewhere.
    const tight = layoutLabels([mark(100, 100, 'Courier Coffee'), mark(100 + 12 + 4 + 92 + 14, 100, 'One')], SIZE);
    expect(tight[0]?.anchor).not.toBe('start');
  });
});

describe('the plate behind a lit name', () => {
  const label = { x: 116, y: 93, width: 82.5, height: 14, text: 'Courier Coffee' };

  it('leaves out the names its plate would cross, and only those, while a name is lit', () => {
    const at = (x: number, y: number, text: string) => ({
      x,
      y,
      width: 80,
      height: 14,
      anchor: 'start' as const,
      text,
    });
    const labels = [at(100, 100, 'One'), at(150, 106, 'Two'), at(400, 100, 'Three'), undefined];
    // The first name is lit and drawn on its plate, so the second, which it crosses, is left out; the third is kept.
    expect(labelsBesideLit(labels, 0, labels[0])).toEqual([undefined, undefined, labels[2], undefined]);
    // A lit name placed on its own (its marker had no free side) clears the names under it too.
    expect(labelsBesideLit(labels, 3, at(380, 95, 'Four'))).toEqual([labels[0], labels[1], undefined, undefined]);
    // With nothing lit, every name is drawn.
    expect(labelsBesideLit(labels, -1, undefined)).toEqual(labels);
  });

  it("is the name's box with a little room, whichever side of its marker it is on", () => {
    for (const anchor of ['start', 'end', 'middle'] as const) {
      expect(labelPlate({ ...label, anchor })).toEqual({ x: 114, y: 92, width: 86.5, height: 16 });
    }
  });
});

describe('the room a name takes', () => {
  it('is measured once per name, and estimated where nothing can measure it', () => {
    const asked: string[] = [];
    const measure = cachedMeasure({
      measureText: (text) => {
        asked.push(text);
        return { width: text.length * 5 };
      },
    });
    expect(measure('Barista')).toBe(35);
    expect(measure('Barista')).toBe(35);
    expect(asked).toEqual(['Barista']);
    expect(cachedMeasure(undefined)).toBe(estimateWidth);
  });

  it('is the width the page measured, so a narrow name takes no more room than it needs', () => {
    const [label] = layoutLabels([{ x: 100, y: 100, r: 12, text: 'Barista' }], SIZE, { measure: () => 41 });
    expect(label?.width).toBe(43);
  });

  it('keeps clear of the zoom buttons, the scale bar and the north mark', () => {
    const phone = { width: 358, height: 224 };
    const taken = furniture(phone);
    const [controls, scale, north] = taken;
    expect(controls.right).toBe(358);
    expect(controls.top).toBe(0);
    expect(scale.left).toBe(0);
    expect(scale.right).toBeGreaterThanOrEqual(EDGE + SCALE_ROOM);
    expect(scale.bottom).toBe(224);
    expect(north.right).toBe(358);
    expect(north.bottom).toBe(224);
    // A marker beside the buttons writes its name on its other side, not into them; one by the scale bar, above it.
    const [top, bottom] = layoutLabels(
      [
        { x: 225, y: 20, r: 12, text: 'Heart Coffee' },
        { x: 90, y: 200, r: 12, text: 'Case Study Coffee' },
      ],
      phone,
      { taken },
    );
    const box = (l: { x: number; y: number; width: number; height: number }) => ({
      left: l.x,
      right: l.x + l.width,
      top: l.y,
      bottom: l.y + l.height,
    });
    expect(top?.anchor).toBe('end');
    expect(bottom?.y).toBeLessThan(200);
    for (const label of [top, bottom]) {
      expect(label).toBeDefined();
      for (const area of taken) {
        const b = box(label as NonNullable<typeof label>);
        expect(b.left < area.right && area.left < b.right && b.top < area.bottom && area.top < b.bottom).toBe(false);
      }
    }
  });
});

describe("a route's own length and time", () => {
  const route: MapDisplay = {
    kind: 'map',
    points: [
      { lat: 45.52, lon: -122.67, label: 'Portland' },
      { lat: 45.59, lon: -122.59, label: 'Airport' },
    ],
    route: [
      [45.52, -122.67],
      [45.59, -122.59],
    ],
    travel: 'car',
    distance: 16400,
    duration: 1260,
  };

  it("is said as the route tool says it, in the reader's units", () => {
    expect(tripText(route, false)).toBe('16 km by car, about 21 min');
    expect(tripText({ ...route, distance: 2140, duration: 420, travel: 'foot' }, false)).toBe(
      '2.1 km on foot, about 7 min',
    );
    expect(tripText({ ...route, travel: 'bike' }, true)).toBe('10 mi by bike, about 21 min');
    expect(tripText({ ...route, travel: undefined, duration: undefined }, false)).toBe('16 km');
    expect(formatDuration(3900)).toBe('1 h 05 min');
    expect(formatDuration(10)).toBe('1 min');
  });

  it('is nothing for a map with no route or no distance', () => {
    expect(tripText({ ...route, route: undefined }, false)).toBeUndefined();
    expect(tripText({ ...route, distance: undefined }, false)).toBeUndefined();
  });

  it('stands in the legend for the straight-line distances, which a road does not follow', () => {
    const legend = legendRows(route, false);
    expect(legend.trip).toBe('16 km by car, about 21 min');
    expect(legend.from).toBeUndefined();
    expect(legend.rows.every((row) => row.detail === undefined)).toBe(true);
    // Without its own distance a route is measured as before.
    expect(legendRows({ ...route, distance: undefined }, false)).toMatchObject({ from: 'Portland' });
  });
});

describe("a route's climb", () => {
  const ride = (over: Partial<MapDisplay> = {}): MapDisplay => ({
    kind: 'map',
    points: [],
    route: [
      [45.55, -122.57],
      [45.51, -122.59],
    ],
    distance: 800,
    profile: [60, 185, 55, 170, 120],
    climb: 240,
    descent: 180,
    ...over,
  });
  /** The heights a line is drawn at, down from the top of the plot. */
  const heights = (line = '') => [...line.matchAll(/ ([\d.]+)/g)].map(([, y]) => Number(y));

  it('is said in metres, with its ends on the scale and the same in words', () => {
    expect(climbView(ride(), false)).toMatchObject({
      climb: '240 m',
      descent: '180 m',
      high: '185 m',
      low: '55 m',
      length: '800 m',
      words: 'Climbs 240 metres and drops 180 metres. The lowest point is at 55 metres and the highest at 185 metres.',
    });
  });

  it('is said in feet for a reader who uses them', () => {
    expect(climbView(ride({ climb: 1000 }), true)).toMatchObject({
      climb: '3,281 ft',
      descent: '591 ft',
      high: '607 ft',
      low: '180 ft',
      length: '0.5 mi',
      words: 'Climbs 3,281 feet and drops 591 feet. The lowest point is at 180 feet and the highest at 607 feet.',
    });
  });

  it('is drawn from edge to edge, the highest sample at the top and the lowest at the bottom', () => {
    const view = climbView(ride(), false);
    expect(view?.line).toMatch(/^M0 [\d.]+L25 [\d.]+L50 [\d.]+L75 [\d.]+L100 [\d.]+$/);
    const [, high, low] = heights(view?.line);
    expect(Math.min(...heights(view?.line))).toBe(high);
    expect(Math.max(...heights(view?.line))).toBe(low);
    expect(view?.area).toBe(`${view?.line}L100 56L0 56Z`);
  });

  it('is a level line for flat ground, with no number that is not one', () => {
    const view = climbView(ride({ distance: 300, profile: [12, 12, 12], climb: 0, descent: 0 }), false);
    expect(new Set(heights(view?.line)).size).toBe(1);
    expect(JSON.stringify(view)).not.toMatch(/NaN|Infinity|null/);
    // One height, since its highest and lowest read the same.
    expect(view).toMatchObject({ climb: '0 m', descent: '0 m', low: '12 m' });
    expect(view).not.toHaveProperty('high');
    expect(view?.words).toBe('Climbs 0 metres and drops 0 metres. The route stays at 12 metres.');
  });

  it('draws a wobble of a few metres as nearly flat, its highest point labelled where it is drawn', () => {
    const view = climbView(ride({ profile: [10, 13, 10, 12] }), false);
    const drawn = heights(view?.line);
    expect(Math.max(...drawn) - Math.min(...drawn)).toBeLessThan(10);
    expect(view).toMatchObject({ high: '13 m', low: '10 m' });
    expect(view?.highAt).toBeCloseTo((Math.min(...drawn) / 56) * 100, 1);
    // A route that fills the scale has its highest point at the top.
    expect(climbView(ride({ profile: [10, 10 + FLAT_SPAN] }), false)?.highAt).toBeLessThan(10);
  });

  it('says "at least" when the samples are too far apart to show every hill', () => {
    const profile = Array.from({ length: 100 }, (_, i) => 60 + i);
    expect(climbView(ride({ distance: 15_000, profile }), false)?.least).toBe(false);
    const long = climbView(ride({ distance: 80_000, profile }), false);
    expect(long?.least).toBe(true);
    expect(long?.words).toMatch(/^Climbs at least 240 metres and drops at least 180 metres\. The lowest/);
  });

  it('is drawn below the sea too, and without a climb the map does not state', () => {
    const view = climbView(
      ride({ profile: [-427, -300], climb: undefined, descent: undefined, distance: undefined }),
      false,
    );
    expect(view).toMatchObject({ low: '-427 m', high: '-300 m', length: 'End' });
    expect(view?.climb).toBeUndefined();
    expect(view?.words).toBe('The lowest point is at -427 metres and the highest at -300 metres.');
  });

  it('is nothing for a route without a profile', () => {
    expect(climbView(ride({ profile: undefined }), false)).toBeUndefined();
  });
});

describe("a route's steps", () => {
  const step = (text: string, distance: number, turn: 'left' | 'arrive' = 'left') => ({ text, distance, turn });
  const drive = (steps: MapDisplay['steps'], distance?: number): MapDisplay => ({
    kind: 'map',
    points: [],
    steps,
    distance,
  });

  it("are listed with their distance in the reader's units, and none for arriving", () => {
    const view = stepsView(drive([step('Turn left', 1300), step('Arrive', 0, 'arrive')], 1300), false);
    expect(view).toEqual({
      name: '2 steps',
      rows: [
        { text: 'Turn left', turn: 'left', distance: '1.3 km' },
        { text: 'Arrive', turn: 'arrive' },
      ],
    });
    expect(stepsView(drive([step('Turn left', 1300)]), true)?.rows[0].distance).toBe('0.8 mi');
  });

  it('say how far is left when they stop before the end, never that you have arrived', () => {
    const first = Array.from({ length: 25 }, () => step('Turn left', 100));
    expect(stepsView(drive(first, 12_500), false)).toMatchObject({
      name: 'the first 25 steps',
      rest: 'The last 10 km are not listed here. Open the route in Maps for the rest.',
    });
    expect(stepsView(drive(first), false)?.rest).toBe(
      'The rest of the way is not listed here. Open the route in Maps for it.',
    );
    // Twenty-five that end by arriving are all there are.
    const whole = [...first.slice(1), step('Arrive', 0, 'arrive')];
    expect(stepsView(drive(whole, 2400), false)).toMatchObject({ name: '25 steps' });
    expect(stepsView(drive(whole, 2400), false)).not.toHaveProperty('rest');
  });

  it('are nothing for a route that lists none', () => {
    expect(stepsView(drive(undefined), false)).toBeUndefined();
    expect(stepsView(drive([]), false)).toBeUndefined();
  });
});

describe('the legend', () => {
  const origin = { lat: 45.52025, lon: -122.67419, label: 'Portland, Oregon', you: true };
  const stumptown = { lat: 45.5223, lon: -122.6734, label: 'Stumptown Coffee' };
  const powells = { lat: 45.52306, lon: -122.68133, label: "Powell's City of Books, 1005, West Burnside Street" };

  it('lists the owner first, then each place with its number, distance and direction from the owner', () => {
    const legend = legendRows({ kind: 'map', origin, points: [stumptown, powells] }, false);
    expect(legend.from).toBe('you');
    expect(legend.rows).toEqual([
      { key: 'origin', mark: 'you', name: 'You: Portland, Oregon', href: expect.stringContaining('ll=45.52025') },
      { key: 'p0', mark: '1', name: 'Stumptown Coffee', detail: '236 m N', href: expect.any(String) },
      {
        key: 'p1',
        mark: '2',
        name: "Powell's City of Books, 1005, West Burnside Street",
        detail: '638 m NW',
        href: expect.stringContaining('q=Powell'),
      },
    ]);
  });

  it('measures from a named place by its short name', () => {
    const legend = legendRows({ kind: 'map', origin: { ...powells, you: false }, points: [stumptown] }, true);
    expect(legend.from).toBe("Powell's City of Books");
    expect(legend.rows[0]).toMatchObject({ mark: 'from', name: "Powell's City of Books, 1005, West Burnside Street" });
    expect(legend.rows[1].detail).toMatch(/^\d\.\d mi E$|^\d+ ft E$/);
  });

  it('measures from the first point when the tool gave no origin, and that point has no distance', () => {
    const legend = legendRows({ kind: 'map', points: [origin, powells] }, false);
    expect(legend.from).toBe('Portland');
    expect(legend.rows.map((r) => r.detail)).toEqual([undefined, '638 m NW']);
  });

  it('says nothing of distances for one place alone', () => {
    const legend = legendRows({ kind: 'map', points: [stumptown] }, false);
    expect(legend.from).toBeUndefined();
    expect(legend.rows).toEqual([{ key: 'p0', mark: '1', name: 'Stumptown Coffee', href: expect.any(String) }]);
    expect(legendRows({ kind: 'map', points: [], origin }, false).from).toBeUndefined();
  });

  it('says two places at the same spot are the same place, with no direction', () => {
    const upstairs = { ...stumptown, label: 'Stumptown Coffee (upstairs)' };
    const legend = legendRows({ kind: 'map', points: [stumptown, upstairs] }, true);
    expect(legend.rows[1].detail).toBe('same place');
    // Under a metre apart is the same place; a few metres is a distance with a direction.
    const near = { ...stumptown, lat: stumptown.lat + 0.5 / 111_000 };
    expect(legendRows({ kind: 'map', origin, points: [near] }, false).rows[1].detail).not.toBe('same place');
    expect(legendRows({ kind: 'map', points: [stumptown, near] }, false).rows[1].detail).toBe('same place');
    const apart = { ...stumptown, lat: stumptown.lat + 3 / 111_000 };
    expect(legendRows({ kind: 'map', points: [stumptown, apart] }, false).rows[1].detail).toBe('3 m N');
    expect(SAME_PLACE).toBe(1);
  });

  it('names a place with no label by its coordinates', () => {
    const legend = legendRows({ kind: 'map', points: [{ lat: 45.5, lon: -122.6, label: '' }] }, false);
    expect(legend.rows[0].name).toBe('45.50000, -122.60000');
  });
});

describe('places at the same spot', () => {
  const cafe = { lat: 45.5223, lon: -122.6734 };

  it('draws the second marker beside the first, so both numbers show', () => {
    const offsets = fanOut([cafe, cafe, { lat: 45.53, lon: -122.68 }]);
    expect(offsets[0]).toEqual({ x: 0, y: 0 });
    expect(offsets[2]).toEqual({ x: 0, y: 0 });
    // A marker's disc is 12 pixels round and its ring 15: the second one's ring stops short of the first one's number.
    expect(Math.hypot(offsets[1].x, offsets[1].y)).toBeGreaterThanOrEqual(2 * 12);
    expect(Math.hypot(offsets[1].x, offsets[1].y)).toBeLessThanOrEqual(30);
  });

  it('gives each of several at one spot a place of its own, and treats under a metre apart as one spot', () => {
    const nearly = { lat: cafe.lat + 0.5 / 111_000, lon: cafe.lon };
    const offsets = fanOut([cafe, nearly, cafe, cafe, cafe]);
    const seen = new Set(offsets.map((o) => `${Math.round(o.x)},${Math.round(o.y)}`));
    expect(seen.size).toBe(5);
    // A place a few metres off is a place of its own, drawn where it is.
    expect(fanOut([cafe, { lat: cafe.lat + 5 / 111_000, lon: cafe.lon }])[1]).toEqual({ x: 0, y: 0 });
  });
});
