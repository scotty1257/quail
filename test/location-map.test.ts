import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { type Config, DEFAULTS } from '../src/config';
import { type MapDisplay, readMapDisplay } from '../src/interaction/map';
import { locationTools } from '../src/tools/location';
import { decodePolyline } from '../src/tools/location/route';
import type { ToolResult } from '../src/tools/registry';
import { toolCtx } from './helpers';

/**
 * The location tools against canned replies from the services they call, so nothing leaves the machine. Each test
 * pins the text the model reads, byte for byte as it was before results carried a map, and the map beside it.
 */

const PORTLAND = {
  lat: '45.5202471',
  lon: '-122.674194',
  display_name: 'Portland, Multnomah County, Oregon, United States',
  type: 'city',
  class: 'boundary',
};
const POWELLS = {
  lat: '45.5230622',
  lon: '-122.6813295',
  display_name: "Powell's City of Books, 1005, West Burnside Street, Pearl District, Portland, Oregon, United States",
  type: 'books',
  class: 'shop',
};
const cafe = (name: string, lat: string, lon: string, road: string, extra: Record<string, string> = {}) => ({
  lat,
  lon,
  display_name: `${name}, ${road}, Portland`,
  name,
  category: 'amenity',
  type: 'cafe',
  address: { road, city: 'Portland' },
  extratags: extra,
});
const CAFES = [
  cafe('Stumptown Coffee', '45.5223', '-122.6734', 'Southwest 3rd Avenue', { opening_hours: 'Mo-Su 07:00-17:00' }),
  cafe('Case Study Coffee', '45.5194', '-122.6815', 'Southwest 10th Avenue'),
  cafe('Courier Coffee', '45.5221', '-122.6822', 'Southwest Oak Street', { website: 'https://couriercoffee.example' }),
  cafe('Heart Coffee', '45.5229', '-122.6836', 'Southwest 12th Avenue'),
  cafe('Barista', '45.5262', '-122.6843', 'Northwest 13th Avenue'),
];
/** Google's worked example: (38.5, -120.2), (40.7, -120.95), (43.252, -126.453). */
const POLYLINE = '_p~iF~ps|U_ulLnnqC_mqNvxq`@';
const ROUTE = {
  code: 'Ok',
  routes: [
    {
      distance: 2140,
      duration: 420,
      geometry: POLYLINE,
      legs: [
        {
          steps: [
            { distance: 300, name: 'Southwest Broadway', maneuver: { type: 'depart', modifier: 'north' } },
            { distance: 1840, name: 'West Burnside Street', maneuver: { type: 'turn', modifier: 'left' } },
            { distance: 0, name: '', maneuver: { type: 'arrive' } },
          ],
        },
      ],
    },
  ],
};

/** Every address the tools asked for, and the canned reply for each. */
let asked: URL[] = [];
let cafes: unknown[] = CAFES;
let route: unknown = ROUTE;

function reply(url: URL): unknown {
  if (url.host === 'nominatim.openstreetmap.org') {
    const q = url.searchParams.get('q');
    if (q === 'Portland, Oregon') return [PORTLAND];
    if (q === "Powell's Books") return [POWELLS];
    if (url.searchParams.get('amenity') === 'cafe') return cafes;
    return [];
  }
  if (url.host === 'overpass-api.de') return { elements: [] };
  if (url.host === 'routing.openstreetmap.de') return route;
  return undefined;
}

beforeAll(() => {
  // en-GB: metres and kilometres, whatever the machine running the tests is set to.
  vi.spyOn(Intl.NumberFormat.prototype, 'resolvedOptions').mockReturnValue({ locale: 'en-GB' } as never);
  vi.stubGlobal('fetch', async (input: string | URL) => {
    const url = new URL(String(input));
    asked.push(url);
    const body = reply(url);
    // Open-Meteo is down in these tests, so `location` leaves the timezone and the clock out of its text.
    if (body === undefined) return new Response('unavailable', { status: 503 });
    return new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } });
  });
});
afterAll(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});
beforeEach(() => {
  asked = [];
  cafes = CAFES;
  route = ROUTE;
});

const config: Config = { ...structuredClone(DEFAULTS), location: 'Portland, Oregon' };

async function run(name: string, args: Record<string, unknown>): Promise<ToolResult> {
  const tool = locationTools.find((t) => t.name === name);
  if (!tool) throw new Error(`no ${name} tool`);
  const result = await tool.run(args as never, toolCtx('/tmp', config));
  return typeof result === 'string' ? { output: result } : result;
}

const YOU = { lat: 45.520247, lon: -122.674194, label: 'Portland, Oregon', you: true };

describe('location', () => {
  it("shows where the owner is as the map's origin, with the text unchanged", async () => {
    const result = await run('location', {});
    expect(result.output).toBe(
      [
        'User location: Portland, Oregon (from the quail config)',
        'Coordinates: 45.52025, -122.67419',
        'Type: city',
      ].join('\n'),
    );
    expect(result.map).toEqual({ kind: 'map', points: [], origin: YOU });
  });

  it('shows a named place as one point, with the text unchanged', async () => {
    const result = await run('location', { place: "Powell's Books" });
    expect(result.output).toBe(
      [
        "Place: Powell's City of Books, 1005, West Burnside Street, Pearl District, Portland, Oregon, United States",
        'Coordinates: 45.52306, -122.68133',
        'Type: books',
        'Straight-line distance from the user (Portland, Oregon): 638 m',
      ].join('\n'),
    );
    expect(result.map).toEqual({
      kind: 'map',
      points: [
        {
          lat: 45.523062,
          lon: -122.681329,
          label: "Powell's City of Books, 1005, West Burnside Street, Pearl District, Portland, O…",
        },
      ],
    });
  });
});

describe('places', () => {
  it('tries the category when a search by name finds nothing', async () => {
    for (const what of ['wifi cafe', 'open late cafe']) {
      asked = [];
      const result = await run('places', { what });
      expect(result.output).toContain('Stumptown Coffee');
      const first = asked.find(
        (u) => u.host === 'nominatim.openstreetmap.org' && u.searchParams.has('q') && u.searchParams.get('q') === what,
      );
      expect(first, 'searched by name first').toBeDefined();
    }
  });

  it('numbers the places as its text does, measured from the owner, with what it knows about each', async () => {
    const result = await run('places', { what: 'coffee' });
    expect(result.output).toBe(
      [
        '"coffee" within 2.0 km of Portland, Oregon (from the quail config) (closest first, straight-line distance):',
        '1. Stumptown Coffee — 237 m · cafe',
        '   address: Southwest 3rd Avenue, Portland',
        '   hours: Mo-Su 07:00-17:00',
        '   map: https://www.openstreetmap.org/?mlat=45.52230&mlon=-122.67340#map=18/45.52230/-122.67340',
        '2. Case Study Coffee — 577 m · cafe',
        '   address: Southwest 10th Avenue, Portland',
        '   map: https://www.openstreetmap.org/?mlat=45.51940&mlon=-122.68150#map=18/45.51940/-122.68150',
        '3. Courier Coffee — 657 m · cafe',
        '   address: Southwest Oak Street, Portland',
        '   website: https://couriercoffee.example',
        '   map: https://www.openstreetmap.org/?mlat=45.52210&mlon=-122.68220#map=18/45.52210/-122.68220',
        '4. Heart Coffee — 790 m · cafe',
        '   address: Southwest 12th Avenue, Portland',
        '   map: https://www.openstreetmap.org/?mlat=45.52290&mlon=-122.68360#map=18/45.52290/-122.68360',
        '5. Barista — 1.0 km · cafe',
        '   address: Northwest 13th Avenue, Portland',
        '   map: https://www.openstreetmap.org/?mlat=45.52620&mlon=-122.68430#map=18/45.52620/-122.68430',
        'Recommend the one or two that fit the request best and say why. Do not recite the whole list unless the user asked for one.',
      ].join('\n'),
    );
    expect(result.map).toEqual({
      kind: 'map',
      origin: YOU,
      points: [
        {
          lat: 45.5223,
          lon: -122.6734,
          label: 'Stumptown Coffee',
          details: { kind: 'cafe', address: 'Southwest 3rd Avenue, Portland', hours: 'Mo-Su 07:00-17:00' },
        },
        {
          lat: 45.5194,
          lon: -122.6815,
          label: 'Case Study Coffee',
          details: { kind: 'cafe', address: 'Southwest 10th Avenue, Portland' },
        },
        {
          lat: 45.5221,
          lon: -122.6822,
          label: 'Courier Coffee',
          details: {
            kind: 'cafe',
            address: 'Southwest Oak Street, Portland',
            website: 'https://couriercoffee.example/',
          },
        },
        {
          lat: 45.5229,
          lon: -122.6836,
          label: 'Heart Coffee',
          details: { kind: 'cafe', address: 'Southwest 12th Avenue, Portland' },
        },
        {
          lat: 45.5262,
          lon: -122.6843,
          label: 'Barista',
          details: { kind: 'cafe', address: 'Northwest 13th Avenue, Portland' },
        },
      ],
    });
  });

  it('carries a phone under either tag, and drops a website that is no plain link', async () => {
    cafes = [
      cafe('One', '45.5223', '-122.6734', 'Oak', {
        'contact:phone': '+1 503 555 0142',
        website: 'javascript:alert(1)',
      }),
    ];
    const map = (await run('places', { what: 'coffee' })).map as MapDisplay;
    expect(map.points[0].details).toEqual({ kind: 'cafe', address: 'Oak, Portland', phone: '+1 503 555 0142' });
  });

  it("says a restaurant's first cuisines, and not a café's", async () => {
    cafes = [
      cafe('Bean', '45.5223', '-122.6734', 'Oak', { cuisine: 'coffee_shop;sandwich' }),
      { ...cafe('Wok', '45.5194', '-122.6815', 'Oak', { cuisine: 'thai;vegan;noodle' }), type: 'restaurant' },
    ];
    const map = (await run('places', { what: 'coffee' })).map as MapDisplay;
    expect(map.points.map((p) => p.details?.kind)).toEqual(['cafe', 'thai, vegan restaurant']);
  });

  it('measures from a named place without calling it the owner', async () => {
    const result = await run('places', { what: 'coffee', near: "Powell's Books", limit: 2 });
    const map = result.map as MapDisplay;
    expect(map.origin).toMatchObject({ lat: 45.523062, lon: -122.681329, you: false });
    expect(map.points.map((p) => p.label)).toEqual(['Courier Coffee', 'Heart Coffee']);
  });

  it('carries no map when nothing was found, with the text unchanged', async () => {
    cafes = [];
    const result = await run('places', { what: 'coffee', radius_km: 1 });
    expect(result.output).toBe(
      'No "coffee" found within 1.0 km of Portland, Oregon (from the quail config). Try a different word (OpenStreetMap may also simply be missing it).',
    );
    expect(result.map).toBeUndefined();
  });

  it('keeps a name that is not plain text out of the map as written', async () => {
    cafes = [cafe('Caf\u001b]8;;https://evil.example\u0007\nNew line', '45.5223', '-122.6734', 'Oak')];
    const map = (await run('places', { what: 'coffee' })).map as MapDisplay;
    expect(map.points[0].label).toBe('Caf ]8;;https://evil.example New line');
    expect(readMapDisplay(map)).toEqual(map);
  });
});

describe('route', () => {
  it('draws the line between the two stops, with the text unchanged', async () => {
    const result = await run('route', { to: "Powell's Books" });
    expect(result.output).toBe(
      [
        'From: Portland, Oregon (from the quail config)',
        "To: Powell's City of Books, 1005, West Burnside Street, Pearl District, Portland, Oregon, United States",
        'By car: 2.1 km, about 7 min (no live traffic)',
        'Directions:',
        '1. Head north on Southwest Broadway — 300 m',
        '2. Turn left onto West Burnside Street — 1.8 km',
        '3. Arrive',
      ].join('\n'),
    );
    expect(result.map).toEqual({
      kind: 'map',
      points: [
        { lat: 45.520247, lon: -122.674194, label: 'Portland, Oregon' },
        {
          lat: 45.523062,
          lon: -122.681329,
          label: "Powell's City of Books, 1005, West Burnside Street, Pearl District, Portland, O…",
        },
      ],
      route: [
        [38.5, -120.2],
        [40.7, -120.95],
        [43.252, -126.453],
      ],
      travel: 'car',
      distance: 2140,
      duration: 420,
      steps: [
        { text: 'Head north on Southwest Broadway', distance: 300, turn: 'depart' },
        { text: 'Turn left onto West Burnside Street', distance: 1840, turn: 'left' },
        { text: 'Arrive', distance: 0, turn: 'arrive' },
      ],
    });
  });

  it('asks the routing server for the line, and no server it did not already call', async () => {
    await run('route', { to: "Powell's Books", mode: 'foot', steps: false });
    const routing = asked.filter((u) => u.host === 'routing.openstreetmap.de');
    expect(routing).toHaveLength(1);
    expect(routing[0].pathname).toBe('/routed-foot/route/v1/driving/-122.674194,45.5202471;-122.6813295,45.5230622');
    expect(routing[0].searchParams.get('overview')).toBe('full');
    // The format is asked for by name, so the line is the one decodePolyline reads whatever the server's default is.
    expect(routing[0].searchParams.get('geometries')).toBe('polyline');
    expect(routing[0].searchParams.get('steps')).toBe('false');
    await run('location', { place: "Powell's Books" });
    await run('places', { what: 'coffee' });
    const hosts = new Set(asked.map((u) => u.host));
    expect([...hosts].sort()).toEqual([
      'api.open-meteo.com',
      'nominatim.openstreetmap.org',
      'routing.openstreetmap.de',
    ]);
  });

  it('still answers, without a line, when the server sends no geometry it can read', async () => {
    route = { ...ROUTE, routes: [{ ...ROUTE.routes[0], geometry: undefined }] };
    const result = await run('route', { to: "Powell's Books" });
    expect(result.output).toContain('By car: 2.1 km, about 7 min');
    expect((result.map as MapDisplay).route).toBeUndefined();
    expect((result.map as MapDisplay).points).toHaveLength(2);
  });

  it('carries no map when there is no route', async () => {
    route = { code: 'NoRoute', message: 'Impossible route between points' };
    const result = await run('route', { to: "Powell's Books" });
    expect(result.isError).toBe(true);
    expect(result.map).toBeUndefined();
  });

  it('reads an encoded polyline, and gives nothing for one that is cut short or not text', () => {
    expect(decodePolyline(POLYLINE)).toEqual([
      [38.5, -120.2],
      [40.7, -120.95],
      [43.252, -126.453],
    ]);
    expect(decodePolyline('')).toEqual([]);
    expect(decodePolyline('_p~iF~ps|U_ulL')).toEqual([]);
    expect(decodePolyline(undefined)).toEqual([]);
    expect(decodePolyline({ type: 'LineString' })).toEqual([]);
  });

  it('reads a long line, and none of one longer than any road', () => {
    // '??' is one vertex that moves nowhere. Two million characters is a million vertices: more than any route.
    expect(decodePolyline('??'.repeat(500_000))).toHaveLength(500_000);
    expect(decodePolyline('??'.repeat(1_000_001))).toEqual([]);
  });

  it('answers with the stops and no line when the server sends a line too long to read', async () => {
    route = { ...ROUTE, routes: [{ ...ROUTE.routes[0], geometry: '??'.repeat(1_000_001) }] };
    const result = await run('route', { to: "Powell's Books" });
    expect(result.output).toContain('By car: 2.1 km, about 7 min');
    expect((result.map as MapDisplay).route).toBeUndefined();
    expect((result.map as MapDisplay).points).toHaveLength(2);
  });
});

/** A full Open-Meteo reply for Portland, two days, with the fields the weather tool asks for. */
const METEO = {
  timezone: 'America/Los_Angeles',
  utc_offset_seconds: -28800,
  current: {
    time: '2026-12-21T09:15',
    temperature_2m: 7.4,
    apparent_temperature: 4.6,
    weather_code: 61,
    wind_speed_10m: 13.7,
    precipitation: 0.4,
    relative_humidity_2m: 91,
    is_day: 1,
  },
  daily: {
    time: ['2026-12-21', '2026-12-22'],
    weather_code: [61, 2],
    temperature_2m_max: [9.2, 11.5],
    temperature_2m_min: [5.6, 3.4],
    precipitation_probability_max: [80, 20],
    sunrise: ['2026-12-21T07:50', '2026-12-22T07:51'],
    sunset: ['2026-12-21T16:31', '2026-12-22T16:32'],
  },
};

/** Every Open-Meteo address the weather tool asked for in the last run. */
let meteoAsked: URL[] = [];

/** Answers Open-Meteo with `body` and the geocoder with Portland, for one test. */
function meteoReplies(body: unknown, hit: unknown = PORTLAND) {
  meteoAsked = [];
  vi.stubGlobal('fetch', async (input: string | URL) => {
    const url = new URL(String(input));
    if (url.host === 'api.open-meteo.com') meteoAsked.push(url);
    return new Response(JSON.stringify(url.host === 'api.open-meteo.com' ? body : [hit]), { status: 200 });
  });
}

const CARD_LINE =
  "The user sees these numbers on a weather card: answer in a sentence or two about what they mean for the user's plans, without repeating them.";

describe('weather', () => {
  it('carries a weather card and no map: a forecast is not a place to look at', async () => {
    meteoReplies(METEO);
    const before = Date.now();
    const result = await run('weather', {});
    expect(result.output).toContain('Weather for Portland, Oregon');
    expect(result.map).toBeUndefined();
    expect(result.weather).toEqual({
      kind: 'weather',
      place: 'Portland, Oregon',
      imperial: false,
      at: expect.any(Number),
      now: { temp: 7, feels: 5, code: 61, wind: 14, day: true },
      days: [
        { date: '2026-12-21', code: 61, hi: 9, lo: 6, rain: 80, sunrise: '07:50', sunset: '16:31' },
        { date: '2026-12-22', code: 2, hi: 12, lo: 3, rain: 20, sunrise: '07:51', sunset: '16:32' },
      ],
    });
    expect(result.weather?.at).toBeGreaterThanOrEqual(before);
    expect(result.weather?.at).toBeLessThanOrEqual(Date.now());
  });

  it('names the town, state and country on the card, not the street address the geocoder gives', async () => {
    const address = {
      road: 'Moody Street',
      town: 'Waltham',
      county: 'Middlesex County',
      state: 'Massachusetts',
      country: 'United States',
    };
    const display_name = 'Moody Street, Waltham, Middlesex County, Massachusetts, 02453, United States';
    meteoReplies(METEO, { ...PORTLAND, display_name, address });
    const result = await run('weather', { place: 'Moody Street, Waltham' });
    expect(result.weather?.place).toBe('Waltham, Massachusetts, United States');
    // The model still reads the whole address, so it can tell a wrong match.
    expect(result.output).toContain(`Weather for ${display_name}`);
  });

  it('asks for is_day and one day by default', async () => {
    meteoReplies(METEO);
    await run('weather', {});
    expect(meteoAsked).toHaveLength(1);
    expect(meteoAsked[0].searchParams.get('current')?.split(',')).toContain('is_day');
    expect(meteoAsked[0].searchParams.get('forecast_days')).toBe('1');
  });

  it('names the days on the row only when there is more than one', () => {
    const tool = locationTools.find((t) => t.name === 'weather');
    expect(tool?.label?.({ days: 1 } as never)).toBe('here');
    expect(tool?.label?.({ place: 'Leeds', days: 4 } as never)).toBe('Leeds · 4 days');
  });

  it('asks for the days the model chose', async () => {
    meteoReplies(METEO);
    await run('weather', { days: 7 });
    expect(meteoAsked[0].searchParams.get('forecast_days')).toBe('7');
  });

  it('tells the model the user sees the numbers on a card, in its closing line', async () => {
    meteoReplies(METEO);
    const result = await run('weather', {});
    const lines = result.output.split('\n');
    expect(lines.at(-1)).toBe(CARD_LINE);
    expect(lines[1]).toBe('Now: light rain, 7°C (feels 5°C), humidity 91%, wind 14 km/h, precipitation 0.4 mm');
  });

  it('shows no card, and says nothing of one, when the reply has no daily forecast', async () => {
    meteoReplies({ timezone: 'America/Los_Angeles', utc_offset_seconds: -28800, current: METEO.current });
    const result = await run('weather', {});
    expect(result.weather).toBeUndefined();
    expect(result.output).not.toContain('weather card');
  });

  it('shows no card for a reply with nothing in it', async () => {
    meteoReplies({ timezone: 'America/Los_Angeles', utc_offset_seconds: -28800 });
    const result = await run('weather', {});
    expect(result.output).toContain('Weather for Portland, Oregon');
    expect(result.map).toBeUndefined();
    expect(result.weather).toBeUndefined();
  });
});
