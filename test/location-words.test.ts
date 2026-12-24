import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { type Config, DEFAULTS } from '../src/config';
import { locationTools } from '../src/tools/location';
import { placeFilter } from '../src/tools/location/places';
import type { ToolResult } from '../src/tools/registry';
import { toolCtx } from './helpers';

/** The place and weather tools against stubbed services: what a model's words mean, and what a failure says (#374). */
const HOME = { lat: '42.36', lon: '-71.06', display_name: 'Boston, Massachusetts, United States', type: 'city' };
const config: Config = { ...structuredClone(DEFAULTS), location: 'Boston, MA' };

/** Every request, and the services that answer 429 to a search. */
let asked: URL[] = [];
let down = new Set<string>();
/** Open-Meteo's chance of rain for each day. */
let rain: (number | null)[] = [40];

const isPlaceSearch = (url: URL) => url.host === 'overpass-api.de' || url.searchParams.get('bounded') === '1';

function reply(url: URL): unknown {
  if (url.host === 'nominatim.openstreetmap.org') return isPlaceSearch(url) ? [] : [HOME];
  if (url.host === 'overpass-api.de') return { elements: [] };
  const days = rain.map((_, i) => `2026-12-${24 + i}`);
  return {
    timezone: 'America/New_York',
    utc_offset_seconds: -18000,
    daily: {
      time: days,
      weather_code: days.map(() => 61),
      temperature_2m_max: days.map(() => 40),
      temperature_2m_min: days.map(() => 30),
      precipitation_probability_max: rain,
      sunrise: days.map((d) => `${d}T07:10`),
      sunset: days.map((d) => `${d}T16:15`),
    },
  };
}

beforeEach(() => {
  asked = [];
  down = new Set();
  rain = [40];
  vi.stubGlobal('fetch', async (input: string | URL) => {
    const url = new URL(String(input));
    asked.push(url);
    if (down.has(url.host) && isPlaceSearch(url)) return new Response('busy', { status: 429 });
    return Response.json(reply(url));
  });
});
afterEach(() => vi.unstubAllGlobals());

async function run(name: string, args: Record<string, unknown>): Promise<ToolResult> {
  const tool = locationTools.find((t) => t.name === name)!;
  return (await tool.run(args as never, toolCtx('/tmp', config))) as ToolResult;
}

describe('the kind of place a query names', () => {
  it.each([
    ['food bank', ['social_facility', 'food_bank']],
    ['food banks near me', ['social_facility', 'food_bank']],
    ['food pantry', ['social_facility', 'food_bank']],
    ['fast food', ['amenity', 'fast_food']],
    ['fast food restaurant', ['amenity', 'fast_food']],
    ['café', ['amenity', 'cafe']],
    ['cafe\u0301s nearby', ['amenity', 'cafe']],
    ['CAFÉ', ['amenity', 'cafe']],
    // As before.
    ['food', ['amenity', 'restaurant']],
    ['burger restaurant', ['amenity', 'restaurant']],
    ['bank', ['amenity', 'bank']],
    ['cafe', ['amenity', 'cafe']],
  ])('%s', (what, tag) => {
    expect(placeFilter(what).tag).toEqual(tag);
  });

  it.each(['Café Nero', 'Greater Boston Food Bank', 'Bank of America'])('%s is a name', (what) => {
    expect(placeFilter(what)).toEqual({ name: what });
  });
});

describe('where the user is, in words', () => {
  it.each([
    'here',
    'near me',
    'my location',
    'my current location',
    'My current location.',
    "the user's location",
    'the user’s current location',
    'user location',
    'around me',
    'around here',
    'near here',
    'close to me',
    'near my location',
    'current city',
    'my area',
    'where I am',
  ])('"%s" is not looked up as a place', async (place) => {
    const { output } = await run('location', { place });
    expect(output).toMatch(/^User location: Boston, MA/);
    expect(asked.filter((u) => u.searchParams.get('q') === place)).toEqual([]);
  });

  it.each(['Hereford', 'Me Cuc', 'My Tho', 'Nearby, Scotland', 'Current River', 'Area 51'])(
    '"%s" is a place',
    async (place) => {
      expect((await run('location', { place })).output).toMatch(/^Place: /);
      expect(asked.some((u) => u.searchParams.get('q') === place)).toBe(true);
    },
  );
});

describe('a search for places while the map services are down', () => {
  const NOMINATIM = 'nominatim.openstreetmap.org';
  const OVERPASS = 'overpass-api.de';

  it('says it could not run when both fail, and not that there is none', async () => {
    down = new Set([NOMINATIM, OVERPASS]);
    const { output, summary, isError } = await run('places', { what: 'pharmacy' });
    expect(isError).toBe(true);
    expect(output).toMatch(/^The search for "pharmacy" could not run/);
    expect(output).toMatch(/does not mean there is none/);
    expect(output).not.toMatch(/found|quick search/);
    expect(summary).toBe('search failed');
  });

  it('does not ask again for the kind of place when a search by name could not run', async () => {
    down = new Set([NOMINATIM, OVERPASS]);
    expect((await run('places', { what: 'wifi cafe' })).isError).toBe(true);
    expect(asked.filter((u) => u.host === OVERPASS)).toHaveLength(1);
  });

  it('says only the quick search ran when the other one fails', async () => {
    down = new Set([OVERPASS]);
    const { output, isError } = await run('places', { what: 'pharmacy' });
    expect(isError).toBeFalsy();
    expect(output).toMatch(/^No "pharmacy" found within .*only the quick search ran/);
  });

  it('says none was found when the exhaustive search ran', async () => {
    down = new Set([NOMINATIM]);
    const { output, isError } = await run('places', { what: 'pharmacy' });
    expect(isError).toBeFalsy();
    expect(output).toMatch(/^No "pharmacy" found within/);
    expect(output).not.toContain('quick search');
  });
});

describe('a chance of rain the forecast does not give', () => {
  it('is left out of the text and the card, and 0% is still said', async () => {
    rain = [null, 0, 40];
    const { output, weather } = await run('weather', { days: 3 });
    const [first, second, third] = output.split('\n').slice(1);
    expect(first).not.toMatch(/rain chance|%/);
    expect(first).toMatch(/, sunrise 07:10, sunset 16:15$/);
    expect(second).toContain(', rain chance 0%, ');
    expect(third).toContain(', rain chance 40%, ');
    expect(weather?.days.map((d) => d.rain)).toEqual([undefined, 0, 40]);
    expect(weather?.days[0]).not.toHaveProperty('rain');
  });
});
