import { describe, expect, it } from 'vitest';
import { agentEventSchema } from '../src/desktop/protocol/events';
import {
  buildMapDisplay,
  MAP_MAX_LABEL,
  MAP_MAX_POINTS,
  MAP_MAX_ROUTE,
  type MapDisplay,
  mapsLinkText,
  mapsTarget,
  placeLink,
  plainLabel,
  readMapDisplay,
  simplifyRoute,
} from '../src/interaction/map';

const cafe = { lat: 45.5231, lon: -122.6765, label: 'Case Study Coffee' };
const you = { lat: 45.5202, lon: -122.6742, label: 'Portland, Oregon', you: true };

/** A tool_end event carrying `map`, as the hub would frame it. */
const toolEnd = (map: unknown) => ({
  type: 'tool_end',
  id: 'c1',
  name: 'places',
  label: 'coffee',
  ms: 12,
  result: { output: 'text', summary: '1 found', map },
});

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
    'given bounds': { kind: 'map', points: [cafe], bounds: { south: 45, west: -123, north: 46, east: -122 } },
    'the poles and the date line': { kind: 'map', points: [{ lat: -90, lon: 180, label: '' }] },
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
    'bounds upside down': { kind: 'map', points: [cafe], bounds: { south: 46, west: -123, north: 45, east: -122 } },
    'bounds with a key missing': { kind: 'map', points: [cafe], bounds: { south: 45, west: -123, north: 46 } },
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
    expect(plainLabel('  Café\n\tdu   Monde\u0007 ')).toBe('Café du Monde');
    expect(plainLabel('\u001b[31mred\u001b[0m')).toBe('[31mred [0m');
    const long = plainLabel('a'.repeat(300));
    expect(long).toHaveLength(MAP_MAX_LABEL);
    expect(long.endsWith('…')).toBe(true);
    // Cut by code point, so an emoji is never left as half a pair.
    expect(plainLabel('😀'.repeat(200))).not.toMatch(/[\ud800-\udbff](?![\udc00-\udfff])/);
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
