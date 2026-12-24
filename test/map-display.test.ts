import { describe, expect, it } from 'vitest';
import { agentEventSchema } from '../src/engine/protocol/events';
import {
  buildMapDisplay,
  climbIsLeast,
  MAP_MAX_ELEVATION,
  MAP_MAX_LABEL,
  MAP_MAX_POINTS,
  MAP_MAX_PROFILE,
  MAP_MAX_ROUTE,
  MAP_MAX_STEP_TEXT,
  MAP_MAX_STEPS,
  type MapDisplay,
  mapsLinkText,
  mapsTarget,
  placeLink,
  readMapDisplay,
  simplifyRoute,
} from '../src/interaction/map';
import { buildPlaceDetails, telLink } from '../src/interaction/placedetails';
import { plainLabel } from '../src/interaction/plainline';

const cafe = { lat: 45.5231, lon: -122.6765, label: 'Case Study Coffee' };
const you = { lat: 45.5202, lon: -122.6742, label: 'Portland, Oregon', you: true };

const DETAILS = {
  kind: 'cafe',
  address: '2211 East Burnside Street, Portland',
  hours: 'Mo-Fr 07:00-18:00',
  phone: '+1 503 555 0142',
  website: 'https://heartroasters.example/',
};

/** A tool_end event carrying `map`, as the hub would frame it. */
const toolEnd = (map: unknown) => ({
  type: 'tool_end',
  id: 'c1',
  name: 'places',
  label: 'coffee',
  ms: 12,
  result: { output: 'text', summary: '1 found', map },
});

const step = { text: 'Turn left onto Burnside Street', distance: 120, turn: 'left' } as const;
/** A route with the three things bike and foot routes add. */
const climbed = {
  kind: 'map',
  points: [cafe],
  route: [
    [45, -122],
    [45.01, -122.01],
  ],
  steps: [step, { text: 'Arrive', distance: 0, turn: 'arrive' }],
  profile: [12, 30.5, -2],
  climb: 18,
  descent: 0,
};
const withRoute = (over: object) => ({ ...climbed, ...over });
const many = <T>(length: number, value: T) => Array.from({ length }, () => value);

describe('reading a map value', () => {
  const VALID: Record<string, unknown> = {
    'one place': { kind: 'map', points: [cafe] },
    'the owner alone': { kind: 'map', points: [], origin: you },
    'places round a named place': { kind: 'map', points: [cafe], origin: { ...you, you: false } },
    'a route': {
      kind: 'map',
      points: [cafe, { lat: 45.6, lon: -122.5, label: 'Airport' }],
      route: [
        [45.5231, -122.6765],
        [45.6, -122.5],
      ],
      travel: 'car',
    },
    'a route with its own distance and time': {
      kind: 'map',
      points: [cafe, { lat: 45.6, lon: -122.5, label: 'Airport' }],
      route: [
        [45.5231, -122.6765],
        [45.6, -122.5],
      ],
      travel: 'car',
      distance: 16400,
      duration: 1260,
    },
    'a distance of nothing': { kind: 'map', points: [cafe], distance: 0, duration: 0 },
    // 40 emoji are 80 UTF-16 units: the longest label there is, measured the way every reader measures it.
    'a label of 40 emoji': { kind: 'map', points: [{ ...cafe, label: '😀'.repeat(40) }] },
    'a name written right to left': { kind: 'map', points: [{ ...cafe, label: 'مقهى القدس קפה' }] },
    'a place with every detail': { kind: 'map', points: [{ ...cafe, details: DETAILS }] },
    'a place with only its hours': { kind: 'map', points: [{ ...cafe, details: { hours: '24/7' } }] },
    'the poles and the date line': { kind: 'map', points: [{ lat: -90, lon: 180, label: '' }] },
    'a route with steps and a climb': climbed,
    'a route with no steps to list': withRoute({ steps: [] }),
    'the most steps and samples': withRoute({
      steps: many(MAP_MAX_STEPS, { ...step, text: 'x'.repeat(MAP_MAX_STEP_TEXT) }),
      profile: many(MAP_MAX_PROFILE, MAP_MAX_ELEVATION),
    }),
    'a climb without a profile': { kind: 'map', points: [cafe], climb: 1, descent: 2 },
  };

  const INVALID: Record<string, unknown> = {
    'not an object': 'map',
    null: null,
    'another kind': { kind: 'chart', points: [cafe] },
    'no points list': { kind: 'map' },
    'nothing to show': { kind: 'map', points: [] },
    'a latitude past the pole': { kind: 'map', points: [{ ...cafe, lat: 90.01 }] },
    'a longitude past the date line': { kind: 'map', points: [{ ...cafe, lon: -180.5 }] },
    'a latitude that is not a number': { kind: 'map', points: [{ ...cafe, lat: '45.5' }] },
    'a latitude that is not finite': { kind: 'map', points: [{ ...cafe, lat: Number.NaN }] },
    'a point with no label': { kind: 'map', points: [{ lat: 1, lon: 2 }] },
    'a label over the cap': { kind: 'map', points: [{ ...cafe, label: 'x'.repeat(MAP_MAX_LABEL + 1) }] },
    'a label with a control character': { kind: 'map', points: [{ ...cafe, label: 'Caf\u001b[31m' }] },
    'a label with a line break': { kind: 'map', points: [{ ...cafe, label: 'Caf\ne' }] },
    'a point with an extra key': { kind: 'map', points: [{ ...cafe, href: 'https://example.com' }] },
    'an extra key at the top': { kind: 'map', points: [cafe], tiles: 'https://example.com/{z}/{x}/{y}.png' },
    'too many points': { kind: 'map', points: Array.from({ length: MAP_MAX_POINTS + 1 }, () => cafe) },
    'a route of one vertex': { kind: 'map', points: [cafe], route: [[45, -122]] },
    'a route vertex with three numbers': {
      kind: 'map',
      points: [cafe],
      route: [
        [45, -122, 3],
        [46, -122],
      ],
    },
    'a route vertex out of range': {
      kind: 'map',
      points: [cafe],
      route: [
        [45, -122],
        [95, -122],
      ],
    },
    'a route over the cap': {
      kind: 'map',
      points: [cafe],
      route: Array.from({ length: MAP_MAX_ROUTE + 1 }, (_, i) => [45 + i / 1e4, -122]),
    },
    'an origin without you': { kind: 'map', points: [cafe], origin: { lat: 1, lon: 2, label: 'x' } },
    'an unknown way to travel': { kind: 'map', points: [cafe], travel: 'plane' },
    // No tool gives a box to fit to, so the key is unknown like any other.
    bounds: { kind: 'map', points: [cafe], bounds: { south: 45, west: -123, north: 46, east: -122 } },
    // 41 emoji are 41 code points and 82 UTF-16 units: over the cap however zod would count them by default.
    'a label of 41 emoji': { kind: 'map', points: [{ ...cafe, label: '😀'.repeat(41) }] },
    'a label with a right-to-left override': { kind: 'map', points: [{ ...cafe, label: 'Caf\u202egnp.exe' }] },
    'a label with a left-to-right mark': { kind: 'map', points: [{ ...cafe, label: 'Caf\u200e' }] },
    'a label with a right-to-left mark': { kind: 'map', points: [{ ...cafe, label: 'Caf\u200f' }] },
    'a label with an Arabic letter mark': { kind: 'map', points: [{ ...cafe, label: 'Caf\u061c' }] },
    'a label with a bidi embedding': { kind: 'map', points: [{ ...cafe, label: '\u202aCaf\u202c' }] },
    'a label with a bidi isolate': { kind: 'map', points: [{ ...cafe, label: '\u2066Caf\u2069' }] },
    'an origin whose label has a bidi override': { kind: 'map', points: [], origin: { ...you, label: 'a\u202db' } },
    'details with nothing in them': { kind: 'map', points: [{ ...cafe, details: {} }] },
    'details that are not an object': { kind: 'map', points: [{ ...cafe, details: 'open' }] },
    'details with an unknown key': { kind: 'map', points: [{ ...cafe, details: { ...DETAILS, rating: '5' } }] },
    'an empty phone': { kind: 'map', points: [{ ...cafe, details: { phone: '' } }] },
    'hours over the cap': { kind: 'map', points: [{ ...cafe, details: { hours: 'x'.repeat(256) } }] },
    'an address with a line break': { kind: 'map', points: [{ ...cafe, details: { address: 'a\nb' } }] },
    'a website that is a script': { kind: 'map', points: [{ ...cafe, details: { website: 'javascript:alert(1)' } }] },
    'a website with a user name': {
      kind: 'map',
      points: [{ ...cafe, details: { website: 'https://bank.example@evil.example/' } }],
    },
    'an origin with details': { kind: 'map', points: [cafe], origin: { ...you, details: DETAILS } },
    'a negative distance': { kind: 'map', points: [cafe], distance: -1 },
    'a distance round the planet many times': { kind: 'map', points: [cafe], distance: 1e9 },
    'a distance that is not a number': { kind: 'map', points: [cafe], distance: '16 km' },
    'a duration that is not finite': { kind: 'map', points: [cafe], duration: Number.POSITIVE_INFINITY },
    'a negative duration': { kind: 'map', points: [cafe], duration: -5 },
    'too many steps': withRoute({ steps: many(MAP_MAX_STEPS + 1, step) }),
    'an empty step': withRoute({ steps: [{ ...step, text: '' }] }),
    'a long step': withRoute({ steps: [{ ...step, text: 'x'.repeat(MAP_MAX_STEP_TEXT + 1) }] }),
    'a step with an escape': withRoute({ steps: [{ ...step, text: 'a\u001bb' }] }),
    'a step with a bidi override': withRoute({ steps: [{ ...step, text: 'a\u202eb' }] }),
    'an unknown turn': withRoute({ steps: [{ ...step, turn: 'jump' }] }),
    'a negative step distance': withRoute({ steps: [{ ...step, distance: -1 }] }),
    'a step without its distance': withRoute({ steps: [{ text: 'Go', turn: 'left' }] }),
    'an extra key on a step': withRoute({ steps: [{ ...step, href: 'x' }] }),
    'a profile of one': withRoute({ profile: [1] }),
    'a profile over the cap': withRoute({ profile: many(MAP_MAX_PROFILE + 1, 1) }),
    'an elevation that is not finite': withRoute({ profile: [1, Number.NaN] }),
    'a profile without a route': withRoute({ route: undefined }),
    'an elevation past anywhere': withRoute({ profile: [0, MAP_MAX_ELEVATION + 1] }),
    'a depth past anywhere': withRoute({ profile: [-MAP_MAX_ELEVATION - 1, 0] }),
    'a negative climb': withRoute({ climb: -1 }),
    'a negative descent': withRoute({ descent: -1 }),
  };

  it.each(Object.entries(VALID))('accepts %s, and so does the hub frame', (_name, value) => {
    expect(readMapDisplay(value)).toEqual(value);
    expect(agentEventSchema.safeParse(toolEnd(value)).success).toBe(true);
  });

  it.each(Object.entries(INVALID))('refuses %s, and so does the hub frame', (_name, value) => {
    expect(readMapDisplay(value)).toBeUndefined();
    expect(agentEventSchema.safeParse(toolEnd(value)).success).toBe(false);
  });

  it('returns a copy, so nothing a frame carried is shared with the transcript', () => {
    const value = { kind: 'map', points: [{ ...cafe }] };
    const read = readMapDisplay(value);
    expect(read).not.toBe(value);
    expect(read?.points[0]).not.toBe(value.points[0]);
  });

  it('lets a tool result without a map through the hub frame as before', () => {
    expect(agentEventSchema.safeParse(toolEnd(undefined)).success).toBe(true);
  });
});

describe('building a map value from what a tool found', () => {
  it('rounds coordinates to six decimal places and keeps the order', () => {
    const map = buildMapDisplay({
      points: [
        { lat: 45.52310049, lon: -122.67650051, label: 'A' },
        { lat: 45.6, lon: -122.5, label: 'B' },
      ],
    });
    expect(map).toEqual({
      kind: 'map',
      points: [
        { lat: 45.5231, lon: -122.676501, label: 'A' },
        { lat: 45.6, lon: -122.5, label: 'B' },
      ],
    });
  });

  it('drops a point it cannot place, and gives nothing when none is left', () => {
    const bad = [
      { lat: Number.NaN, lon: 1, label: 'nowhere' },
      { lat: 91, lon: 1, label: 'past the pole' },
      { lat: 1, lon: 181, label: 'past the date line' },
      { lat: Number.POSITIVE_INFINITY, lon: 0, label: 'off the map' },
    ];
    expect(buildMapDisplay({ points: [...bad, cafe] })?.points).toEqual([cafe]);
    expect(buildMapDisplay({ points: bad })).toBeUndefined();
    expect(buildMapDisplay({ points: [] })).toBeUndefined();
  });

  it(`keeps the first ${MAP_MAX_POINTS} points`, () => {
    const many = Array.from({ length: 120 }, (_, i) => ({ lat: i / 10, lon: 0, label: `p${i}` }));
    const map = buildMapDisplay({ points: many });
    expect(map?.points).toHaveLength(MAP_MAX_POINTS);
    expect(map?.points.at(-1)?.label).toBe(`p${MAP_MAX_POINTS - 1}`);
  });

  it('makes a label plain text of one line, cut with an ellipsis', () => {
    expect(plainLabel('  Café\n\tdu   Monde\u0007 ', MAP_MAX_LABEL)).toBe('Café du Monde');
    expect(plainLabel('\u001b[31mred\u001b[0m', MAP_MAX_LABEL)).toBe('[31mred [0m');
    const long = plainLabel('a'.repeat(300), MAP_MAX_LABEL);
    expect(long).toHaveLength(MAP_MAX_LABEL);
    expect(long.endsWith('…')).toBe(true);
    // The marks that turn the reading direction round are taken out: a name must read as it is written.
    expect(plainLabel('Caf\u202egnp.exe', MAP_MAX_LABEL)).toBe('Cafgnp.exe');
    expect(plainLabel('\u2066a\u2069\u200e\u200f\u061c\u202a\u202b\u202c\u202d b', MAP_MAX_LABEL)).toBe('a b');
    expect(plainLabel('مقهى القدس', MAP_MAX_LABEL)).toBe('مقهى القدس');
    // Cut by code point, so an emoji is never left as half a pair.
    expect(plainLabel('😀'.repeat(200), MAP_MAX_LABEL)).not.toMatch(/[\ud800-\udbff](?![\udc00-\udfff])/);
    const map = buildMapDisplay({ points: [{ ...cafe, label: `Powell's\r\nBooks ${'x'.repeat(200)}` }] });
    expect(map?.points[0].label.startsWith("Powell's Books x")).toBe(true);
    expect(readMapDisplay(map)).toEqual(map);
  });

  it('keeps where the tool measured from, and whether that is the owner', () => {
    const map = buildMapDisplay({ points: [cafe], origin: { ...you, lat: 45.5202000001 } });
    expect(map?.origin).toEqual(you);
    expect(buildMapDisplay({ points: [], origin: you })).toEqual({ kind: 'map', points: [], origin: you });
    expect(buildMapDisplay({ points: [cafe], origin: { ...you, lat: 200 } })).toEqual({ kind: 'map', points: [cafe] });
  });

  it(`simplifies a long route to at most ${MAP_MAX_ROUTE} vertices, keeping both ends and the corners`, () => {
    // 4,000 vertices along two straight legs with a right angle between them.
    const leg1 = Array.from({ length: 2000 }, (_, i) => [45 + i / 20000, -122] as [number, number]);
    const leg2 = Array.from({ length: 2000 }, (_, i) => [45.1, -122 + i / 20000] as [number, number]);
    const map = buildMapDisplay({ points: [cafe], route: [...leg1, ...leg2], travel: 'car' });
    const route = map?.route ?? [];
    expect(route.length).toBeGreaterThanOrEqual(3);
    expect(route.length).toBeLessThanOrEqual(MAP_MAX_ROUTE);
    expect(route[0]).toEqual([45, -122]);
    expect(route.at(-1)).toEqual([45.1, -122 + 1999 / 20000]);
    expect(route.some(([lat, lon]) => Math.abs(lat - 45.1) < 1e-4 && Math.abs(lon + 122) < 1e-4)).toBe(true);
    expect(map?.travel).toBe('car');
    expect(readMapDisplay(map)).toEqual(map);
  });

  it('simplifies a winding route under the cap too', () => {
    const winding = Array.from(
      { length: 20000 },
      (_, i) => [45 + Math.sin(i / 7) / 100 + i / 1e5, -122 + Math.cos(i / 11) / 100 + i / 1e5] as [number, number],
    );
    const simple = simplifyRoute(winding, MAP_MAX_ROUTE);
    expect(simple.length).toBeLessThanOrEqual(MAP_MAX_ROUTE);
    expect(simple.length).toBeGreaterThan(MAP_MAX_ROUTE / 4);
    expect(simple[0]).toEqual(winding[0]);
    expect(simple.at(-1)).toEqual(winding.at(-1));
  });

  it('simplifies the worst line a routing server could send in a moment, not a minute', () => {
    // A sawtooth: every vertex is a corner, so a simplifier that starts again for each tolerance it tries does the
    // most work it can. 20,000 of these took over a minute and held the whole engine while they did.
    const sawtooth = Array.from({ length: 20000 }, (_, i) => [45 + (i % 2) * 0.01, -122 + i / 1e5] as [number, number]);
    const started = performance.now();
    const simple = simplifyRoute(sawtooth, MAP_MAX_ROUTE);
    const map = buildMapDisplay({ points: [cafe], route: sawtooth, travel: 'car' });
    expect(performance.now() - started).toBeLessThan(2000);
    expect(simple.length).toBeLessThanOrEqual(MAP_MAX_ROUTE);
    expect(simple[0]).toEqual(sawtooth[0]);
    expect(simple.at(-1)).toEqual(sawtooth.at(-1));
    expect(map?.route?.length).toBeLessThanOrEqual(MAP_MAX_ROUTE);
    // The longest sawtooth that is weighed whole (a longer one is thinned first): every one of its vertices is a
    // corner, and it keeps as many as it may.
    const short = sawtooth.slice(0, 2000);
    const before = performance.now();
    expect(simplifyRoute(short, MAP_MAX_ROUTE)).toHaveLength(MAP_MAX_ROUTE);
    expect(performance.now() - before).toBeLessThan(2000);
    // A real road of 300,000 vertices (a drive across a continent) is the same moment.
    const road = Array.from(
      { length: 300000 },
      (_, i) => [45 + Math.sin(i / 900) / 10 + i / 1e5, -122 + Math.cos(i / 700) / 10 + i / 1e5] as [number, number],
    );
    const again = performance.now();
    const drive = simplifyRoute(road, MAP_MAX_ROUTE);
    expect(performance.now() - again).toBeLessThan(2000);
    expect(drive.length).toBeLessThanOrEqual(MAP_MAX_ROUTE);
    expect(drive[0]).toEqual(road[0]);
    expect(drive.at(-1)).toEqual(road.at(-1));
  });

  it('keeps exactly as many vertices as it may when the line has that many bends', () => {
    const winding = Array.from(
      { length: 1500 },
      (_, i) => [45 + Math.sin(i / 3) / 100 + i / 1e4, -122 + Math.cos(i / 5) / 100] as [number, number],
    );
    const simple = simplifyRoute(winding, 500);
    expect(simple).toHaveLength(500);
    // In the route's own order, and only vertices the route had.
    const at = simple.map((v) => winding.indexOf(v));
    expect(at.every((i) => i >= 0)).toBe(true);
    expect([...at].sort((a, b) => a - b)).toEqual(at);
  });

  it('keeps the tip of a long spur drawn in a few vertices among many dense ones', () => {
    // A dense 2 km city stretch of 18,000 vertices, then a road 50 km north and straight back in 40, then 1,960 east.
    // Picking every k-th vertex before simplifying cut 5 km off the spur's tip.
    const route: [number, number][] = [];
    for (let i = 0; i < 18000; i++) route.push([45 + (i / 18000) * 0.02, -122 + 0.0005 * Math.sin(i / 30)]);
    const [baseLat, baseLon] = route[route.length - 1];
    for (let k = 1; k <= 20; k++) route.push([baseLat + k * 0.0225, baseLon + k * 0.0001]);
    for (let k = 19; k >= 0; k--) route.push([baseLat + k * 0.0225, baseLon + 0.004 - k * 0.0001]);
    const [endLat, endLon] = route[route.length - 1];
    for (let k = 1; k < 1960; k++) route.push([endLat, endLon + k * 0.0005]);
    const tip = Math.max(...route.map(([lat]) => lat));
    // Whichever vertex the dense stretch starts on, the tip stays within about a metre.
    for (let shift = 0; shift < 12; shift++) {
      const simple = simplifyRoute(route.slice(shift), MAP_MAX_ROUTE);
      expect(simple.length).toBeLessThanOrEqual(MAP_MAX_ROUTE);
      expect(tip - Math.max(...simple.map(([lat]) => lat))).toBeLessThan(1e-5);
    }
  });

  it('keeps a short hairpin in a long straight route', () => {
    // 400 km of straight road in 60,000 vertices with a road 3.3 km out and back on itself half way along.
    const route: [number, number][] = [];
    for (let i = 0; i < 30000; i++) route.push([45, -122 + (i / 30000) * 2]);
    const [, turn] = route[route.length - 1];
    for (let k = 1; k <= 10; k++) route.push([45 + k * 0.003, turn]);
    for (let k = 9; k >= 0; k--) route.push([45 + k * 0.003, turn + 0.0001]);
    for (let i = 1; i < 30000; i++) route.push([45, turn + 0.0001 + (i / 30000) * 2]);
    for (const shift of [0, 7, 13, 29]) {
      const from = route.slice(shift);
      const simple = simplifyRoute(from, MAP_MAX_ROUTE);
      expect(Math.max(...simple.map(([lat]) => lat))).toBeCloseTo(45.03, 6);
      expect(simple[0]).toEqual(from[0]);
      expect(simple.at(-1)).toEqual(from.at(-1));
    }
  });

  it('keeps a long zigzag a zigzag', () => {
    // Every vertex a corner, 20,000 of them: an even stride picked only the bottoms and drew a straight line.
    const zigzag = Array.from({ length: 20000 }, (_, i) => [45 + (i % 2) * 0.01, -122 + i * 1e-4] as [number, number]);
    const simple = simplifyRoute(zigzag, MAP_MAX_ROUTE);
    expect(simple).toHaveLength(MAP_MAX_ROUTE);
    const tops = simple.filter(([lat]) => lat > 45.005).length;
    expect(tops).toBeGreaterThan(MAP_MAX_ROUTE / 4);
    expect(simple.length - tops).toBeGreaterThan(MAP_MAX_ROUTE / 4);
  });

  it("carries a route's own distance and time, whole metres and seconds, and none without a line", () => {
    const route: [number, number][] = [
      [45, -122],
      [45.01, -122.01],
    ];
    const map = buildMapDisplay({ points: [cafe], route, travel: 'car', distance: 16431.6, duration: 1259.5 });
    expect(map).toMatchObject({ distance: 16432, duration: 1260 });
    expect(readMapDisplay(map)).toEqual(map);
    expect(buildMapDisplay({ points: [cafe], distance: 16431.6, duration: 1259.5 })).toEqual({
      kind: 'map',
      points: [cafe],
    });
    // A figure the server could not have meant is left out; the line is still drawn.
    const odd = buildMapDisplay({ points: [cafe], route, distance: Number.NaN, duration: -3 });
    expect(odd).toEqual({ kind: 'map', points: [cafe], route });
  });

  it('leaves a short route as it is, and drops one with fewer than two usable vertices', () => {
    const short: [number, number][] = [
      [45, -122],
      [45.01, -122.01],
      [45.02, -122],
    ];
    expect(simplifyRoute(short, MAP_MAX_ROUTE)).toEqual(short);
    expect(buildMapDisplay({ points: [cafe], route: short })?.route).toEqual(short);
    expect(
      buildMapDisplay({
        points: [cafe],
        route: [
          [45, -122],
          [Number.NaN, 0],
        ],
      }),
    ).toEqual({ kind: 'map', points: [cafe] });
  });
});

describe('what a search knows about a place', () => {
  it('takes the first of several phones and websites, and fills in a missing scheme', () => {
    expect(
      buildPlaceDetails({ phone: '+1 503 555 0142; +1 503 555 0143', website: 'www.a.example;b.example' }),
    ).toEqual({
      phone: '+1 503 555 0142',
      website: 'https://www.a.example/',
    });
  });

  it('leaves out what it cannot show, and gives nothing when that is everything', () => {
    expect(buildPlaceDetails({ kind: 'cafe', website: 'javascript:alert(1)' })).toEqual({ kind: 'cafe' });
    expect(buildPlaceDetails({ website: 'https://bank.example@evil.example/' })).toBeUndefined();
    expect(buildPlaceDetails({ kind: '', address: ' ', hours: undefined, website: 'on request' })).toBeUndefined();
    // Cut hours could read as other hours.
    expect(buildPlaceDetails({ hours: 'Mo 09:00-10:00; '.repeat(30) })).toBeUndefined();
  });

  it('makes its text plain, so a map never drops for one odd tag', () => {
    const map = buildMapDisplay({
      points: [{ ...cafe, details: { address: '1\nMain \u202eSt', kind: 'x'.repeat(200) } }],
    });
    expect(map?.points[0].details?.address).toBe('1 Main St');
    expect(map?.points[0].details?.kind).toHaveLength(80);
  });

  it('dials one plain number, and nothing that would dial another', () => {
    expect(telLink('+1 (503) 555-0142')).toBe('tel:+15035550142');
    expect(telLink('+44 (0)20 7946 0123')).toBe('tel:+442079460123');
    expect(telLink('503.555.0142')).toBe('tel:5035550142');
    for (const phone of ['+1 503 555 0142 x12', '1-800-FLOWERS', '*21*555#', '555,,9', '12', 'call us']) {
      expect(telLink(phone), phone).toBeUndefined();
    }
  });
});

describe('the link that opens a map in Apple Maps', () => {
  it('opens one place as a pin with its name', () => {
    expect(placeLink(cafe)).toBe('https://maps.apple.com/?ll=45.52310,-122.67650&q=Case%20Study%20Coffee');
    expect(mapsTarget({ kind: 'map', points: [cafe] })).toEqual({ url: placeLink(cafe), name: 'Case Study Coffee' });
  });

  it('URL-encodes a name, whatever it holds', () => {
    const url = placeLink({ lat: 48.8584, lon: 2.2945, label: 'Tour Eiffel & Café #1 ?q=x/../"<script>' });
    expect(url).toBe(
      'https://maps.apple.com/?ll=48.85840,2.29450&q=Tour%20Eiffel%20%26%20Caf%C3%A9%20%231%20%3Fq%3Dx%2F..%2F%22%3Cscript%3E',
    );
    const parsed = new URL(url);
    expect(parsed.origin).toBe('https://maps.apple.com');
    expect([...parsed.searchParams.keys()]).toEqual(['ll', 'q']);
    expect(parsed.searchParams.get('q')).toBe('Tour Eiffel & Café #1 ?q=x/../"<script>');
    expect(parsed.hash).toBe('');
  });

  it('pins a place with no name by its coordinates', () => {
    expect(placeLink({ lat: -33.8568, lon: 151.2153, label: '' })).toBe(
      'https://maps.apple.com/?ll=-33.85680,151.21530&q=-33.85680,151.21530',
    );
  });

  it('opens a route as directions from its first stop to its last, by the same way of travelling', () => {
    const route: MapDisplay = {
      kind: 'map',
      points: [
        { lat: 45.5202, lon: -122.6742, label: 'Portland, Oregon' },
        { lat: 45.5898, lon: -122.5951, label: 'Portland International Airport, Oregon' },
      ],
      route: [
        [45.5202, -122.6742],
        [45.5898, -122.5951],
      ],
      travel: 'car',
    };
    expect(mapsTarget(route)).toEqual({
      url: 'https://maps.apple.com/?saddr=45.52020,-122.67420&daddr=45.58980,-122.59510&dirflg=d',
      name: 'the route to Portland International Airport',
    });
    expect(mapsTarget({ ...route, travel: 'foot' }).url).toMatch(/&dirflg=w$/);
    // Apple documents no flag for cycling, so Maps picks.
    expect(mapsTarget({ ...route, travel: 'bike' }).url).toMatch(/&daddr=45\.58980,-122\.59510$/);
  });

  it('opens the first of several places, and the owner when there is nothing else', () => {
    const second = { lat: 45.53, lon: -122.68, label: 'Barista' };
    expect(mapsTarget({ kind: 'map', points: [cafe, second], origin: you }).url).toBe(placeLink(cafe));
    expect(mapsTarget({ kind: 'map', points: [], origin: you })).toEqual({
      url: placeLink(you),
      name: 'Portland',
    });
  });

  it('names what the link opens in one short line, for the terminal', () => {
    const second = { lat: 45.53, lon: -122.68, label: 'Barista' };
    const powells = { lat: 45.52306, lon: -122.68133, label: "Powell's City of Books, 1005, West Burnside Street" };
    expect(mapsLinkText({ kind: 'map', points: [powells] })).toBe("Open in Maps: Powell's City of Books");
    expect(mapsLinkText({ kind: 'map', points: [cafe, second], origin: you })).toBe(
      'Open in Maps: Case Study Coffee (first of 2)',
    );
    expect(mapsLinkText({ kind: 'map', points: [], origin: you })).toBe('Open in Maps: Portland');
    expect(
      mapsLinkText({
        kind: 'map',
        points: [cafe, powells],
        route: [
          [45.5231, -122.6765],
          [45.52306, -122.68133],
        ],
      }),
    ).toBe("Open in Maps: the route to Powell's City of Books");
  });
});

describe('a climb sampled too far apart to be the whole of it', () => {
  /** A route of `distance` metres with `samples` elevations along it. */
  const sampled = (distance: number | undefined, samples: number) =>
    ({ ...climbed, distance, profile: many(samples, 1) }) as MapDisplay;

  it('is one with more than 200 m between its samples', () => {
    expect(climbIsLeast(sampled(19_800, 100))).toBe(false);
    expect(climbIsLeast(sampled(19_801, 100))).toBe(true);
    expect(climbIsLeast(sampled(4444, 51))).toBe(false);
    expect(climbIsLeast(sampled(201, 2))).toBe(true);
  });

  it('is not said of a map that does not give its length or its profile', () => {
    expect(climbIsLeast(sampled(undefined, 100))).toBe(false);
    expect(climbIsLeast({ kind: 'map', points: [], distance: 100_000, climb: 1, descent: 1 })).toBe(false);
  });
});

describe('building a route with steps and a climb', () => {
  const route = climbed.route as [number, number][];

  it('reads the additions as a fresh copy', () => {
    const read = readMapDisplay(climbed);
    expect(read?.steps?.[0]).not.toBe(step);
    expect(read?.profile).not.toBe(climbed.profile);
  });

  it('builds them tidy, trimmed to the caps and only beside a route', () => {
    const profile = Array.from({ length: 500 }, (_, i) => i);
    const map = buildMapDisplay({
      points: [cafe],
      route,
      steps: Array.from({ length: 40 }, () => ({ ...step, text: 'Turn\nleft', distance: 120.4 })),
      profile,
      climb: 499.4,
      descent: 0,
    });
    expect(map?.steps).toHaveLength(MAP_MAX_STEPS);
    expect(map?.steps?.[0]).toEqual({ ...step, text: 'Turn left' });
    expect(map?.profile).toHaveLength(MAP_MAX_PROFILE);
    expect(map?.profile?.[0]).toBe(0);
    expect(map?.profile?.at(-1)).toBe(499);
    expect(map).toMatchObject({ climb: 499, descent: 0 });
    expect(buildMapDisplay({ points: [cafe], steps: [step], profile, climb: 1 })).toEqual({
      kind: 'map',
      points: [cafe],
    });
  });

  it('leaves out an addition it cannot show and keeps the map', () => {
    const map = buildMapDisplay({
      points: [cafe],
      route,
      steps: [step, { ...step, text: ' ' }],
      profile: [1, Number.NaN],
      climb: -3,
    });
    expect(map).toEqual({ kind: 'map', points: [cafe], route });
  });
});

describe('plainLabel and surrogates', () => {
  it.each([
    ['a lone high half', 'a\ud800b', 'a\ufffdb'],
    ['a lone low half', 'a\udc00b', 'a\ufffdb'],
    ['an intact emoji', 'a😀b', 'a😀b'],
  ])('handles %s', (_name, text, label) => {
    expect(plainLabel(text, 80)).toBe(label);
  });
});
