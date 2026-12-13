import { describe, expect, it } from 'vitest';
import type { MapDisplay } from '../src/interaction/map';
import {
  bearing,
  clampView,
  compass,
  distance,
  extent,
  FIT_MAX_ZOOM,
  fitView,
  formatDistance,
  fromScreen,
  graticule,
  labelPlate,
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
  scaleBar,
  tileAt,
  tilesIn,
  toScreen,
  unproject,
  usesMiles,
  type View,
  zoomAbout,
} from '../web/src/map';

const PORTLAND = { lat: 45.5202, lon: -122.6742 };
const SIZE = { width: 640, height: 360 };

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

  it('names the tile a place is in, for a tile layer to come', () => {
    expect(tileAt(PORTLAND, 12)).toEqual({ z: 12, x: 652, y: 1465 });
    expect(tileAt(PORTLAND, 15)).toEqual({ z: 15, x: 5217, y: 11720 });
    expect(tileAt({ lat: 51.5074, lon: -0.1278 }, 10)).toEqual({ z: 10, x: 511, y: 340 });
    expect(tileAt({ lat: -33.8568, lon: 151.2153 }, 14)).toEqual({ z: 14, x: 15073, y: 9831 });
    expect(tileAt({ lat: 0, lon: 0 }, 0)).toEqual({ z: 0, x: 0, y: 0 });
    // The far edges fall in the last tile, not one past it.
    expect(tileAt({ lat: -90, lon: 180 }, 2)).toEqual({ z: 2, x: 3, y: 3 });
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

  it('uses the box the tool gave when it gave one', () => {
    const bounds = { south: 45, west: -123, north: 46, east: -122 };
    expect(extent({ ...cafes, bounds })).toEqual(bounds);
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

  it('does not zoom past the streets for places a few metres apart, nor out past the world', () => {
    const near = { south: 45.5, west: -122.6, north: 45.50001, east: -122.59999 };
    expect(fitView(near, SIZE, 48).zoom).toBe(FIT_MAX_ZOOM);
    const world = { south: -80, west: -179, north: 80, east: 179 };
    expect(fitView(world, SIZE, 48).zoom).toBe(MIN_ZOOM);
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

  it('clamps the zoom, the latitude and the longitude', () => {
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

describe('the tiles a view would need (for a tile layer to come; nothing fetches them)', () => {
  it('covers the drawing with whole tiles at the nearest whole zoom', () => {
    const view: View = { ...PORTLAND, zoom: 12 };
    const tiles = tilesIn(view, SIZE);
    expect(tiles.every((t) => t.z === 12 && t.size === 256)).toBe(true);
    // 640 by 360 needs at most 4 columns and 3 rows of 256.
    expect(tiles.length).toBeGreaterThanOrEqual(6);
    expect(tiles.length).toBeLessThanOrEqual(12);
    expect(tiles).toContainEqual(expect.objectContaining({ z: 12, x: 652, y: 1465 }));
    const home = tiles.find((t) => t.x === 652 && t.y === 1465);
    const centre = project(PORTLAND, 12);
    expect(home?.left).toBeCloseTo(652 * 256 - centre.x + 320, 6);
    expect(home?.top).toBeCloseTo(1465 * 256 - centre.y + 180, 6);
    // Together they cover every corner of the drawing.
    for (const [x, y] of [
      [0, 0],
      [639, 0],
      [0, 359],
      [639, 359],
    ]) {
      expect(tiles.some((t) => x >= t.left && x < t.left + t.size && y >= t.top && y < t.top + t.size)).toBe(true);
    }
  });

  it('scales the tiles of the nearest whole zoom when the zoom is between two', () => {
    const tiles = tilesIn({ ...PORTLAND, zoom: 12.4 }, SIZE);
    expect(tiles[0].z).toBe(12);
    expect(tiles[0].size).toBeCloseTo(256 * 2 ** 0.4, 6);
    expect(tilesIn({ ...PORTLAND, zoom: 12.6 }, SIZE)[0].z).toBe(13);
  });

  it('never names a tile outside the world, and wraps east to west', () => {
    const tiles = tilesIn({ lat: 80, lon: 179, zoom: 2 }, SIZE);
    for (const t of tiles) {
      expect(t.y).toBeGreaterThanOrEqual(0);
      expect(t.y).toBeLessThan(4);
      expect(t.x).toBeGreaterThanOrEqual(0);
      expect(t.x).toBeLessThan(4);
    }
    expect(new Set(tiles.map((t) => t.x)).size).toBeGreaterThan(1);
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

describe('the grid that stands in for tiles', () => {
  it('rules meridians and parallels at a round step, a comfortable distance apart', () => {
    const view: View = { ...PORTLAND, zoom: 14 };
    const grid = graticule(view, SIZE);
    expect(grid.step).toBe(0.01);
    expect(grid.meridians.length).toBeGreaterThanOrEqual(3);
    expect(grid.meridians.length).toBeLessThanOrEqual(10);
    expect(grid.parallels.length).toBeGreaterThanOrEqual(2);
    const gap = grid.meridians[1].x - grid.meridians[0].x;
    expect(gap).toBeGreaterThanOrEqual(60);
    expect(gap).toBeLessThanOrEqual(200);
    for (const m of grid.meridians) {
      expect(m.x).toBeGreaterThanOrEqual(0);
      expect(m.x).toBeLessThanOrEqual(SIZE.width);
    }
    expect(grid.meridians.map((m) => m.label)).toContain('122.67°W');
    expect(grid.parallels.map((p) => p.label)).toContain('45.52°N');
    // North is up: a parallel further north is drawn higher.
    const [a, b] = grid.parallels;
    expect(Number.parseFloat(a.label) > Number.parseFloat(b.label)).toBe(a.y < b.y);
  });

  it('widens the step as the view zooms out, and labels whole degrees without decimals', () => {
    const wide = graticule({ ...PORTLAND, zoom: 5 }, SIZE);
    expect(wide.step).toBe(5);
    expect(wide.meridians.map((m) => m.label)).toContain('120°W');
    expect(graticule({ lat: 0, lon: 0, zoom: 5 }, SIZE).parallels.map((p) => p.label)).toContain('0°');
    expect(graticule({ lat: -33.86, lon: 151.21, zoom: 14 }, SIZE).parallels[0].label).toMatch(/°S$/);
    expect(graticule({ lat: -33.86, lon: 151.21, zoom: 14 }, SIZE).meridians[0].label).toMatch(/°E$/);
  });

  it('rules nothing past the edge of the projection', () => {
    const top = graticule({ lat: 84, lon: 0, zoom: 3 }, SIZE);
    expect(top.parallels.every((p) => Math.abs(Number.parseFloat(p.label)) <= 85)).toBe(true);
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
  const label = { x: 116, y: 93, width: 120, height: 14, text: 'Courier Coffee' };

  it('is the estimated box with a little room until the name has been measured', () => {
    expect(labelPlate({ ...label, anchor: 'start' })).toEqual({ x: 113, y: 92, width: 126, height: 16 });
  });

  it('hugs the measured name, from the end of it that sits at the marker', () => {
    expect(labelPlate({ ...label, anchor: 'start' }, 82.5)).toEqual({ x: 113, y: 92, width: 88.5, height: 16 });
    // A name to the left of its marker ends at the marker, so the plate grows leftward from there.
    expect(labelPlate({ ...label, anchor: 'end' }, 82.5)).toEqual({ x: 150.5, y: 92, width: 88.5, height: 16 });
    expect(labelPlate({ ...label, anchor: 'middle' }, 80)).toEqual({ x: 133, y: 92, width: 86, height: 16 });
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

  it('names a place with no label by its coordinates', () => {
    const legend = legendRows({ kind: 'map', points: [{ lat: 45.5, lon: -122.6, label: '' }] }, false);
    expect(legend.rows[0].name).toBe('45.50000, -122.60000');
  });
});
