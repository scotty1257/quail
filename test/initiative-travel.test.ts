import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { type Config, DEFAULTS } from '../src/config';
import { fromFor, isAddress, MAP_PACE, wayKey, wayTo } from '../src/initiative/travel';
import type { Meeting } from '../src/keeper/agenda';
import { travelSeconds } from '../src/tools/location/route';

/**
 * When to leave (3.3 of docs/superpowers/specs/2026-12-27-assistant/spec-initiative.md): which places can be asked
 * about, where the owner leaves from, and the way the map finds, on a map of a test's own. No request leaves the test.
 */

const at = (hour: number, minute = 0) => new Date(2026, 11, 28, hour, minute).getTime();

/** The places the fake map knows, by what is asked, with their streets and towns as Nominatim names them. */
const MAP: Record<string, { lat: number; lon: number; road?: string; number?: string; name?: string }> = {
  'Storgatan 1': { lat: 59.33, lon: 18.06, road: 'Storgatan', number: '1' },
  'Kungsgatan 12': { lat: 59.336, lon: 18.07, road: 'Kungsgatan', number: '12' },
  'Folktandvården Odenplan': { lat: 59.343, lon: 18.049, name: 'Folktandvården Odenplan', road: 'Odenplan' },
  'Storgatan 2': { lat: 59.3301, lon: 18.0601, road: 'Storgatan', number: '2' },
  'Avenyn 1, Göteborg': { lat: 57.7, lon: 11.97, road: 'Kungsportsavenyen', number: '1' },
};

/** What the map was asked, as URLs, and when. */
let asked: URL[] = [];
let askedAt: number[] = [];

function fakeMap(o: { down?: boolean; seconds?: number } = {}) {
  asked = [];
  askedAt = [];
  vi.stubGlobal('fetch', async (input: string | URL) => {
    const url = new URL(String(input));
    asked.push(url);
    askedAt.push(Date.now());
    if (o.down) throw new TypeError('fetch failed');
    if (url.host === 'nominatim.openstreetmap.org') {
      const hit = MAP[url.searchParams.get('q') ?? ''];
      if (!hit) return Response.json([]);
      const address = {
        ...(hit.road && { road: hit.road }),
        ...(hit.number && { house_number: hit.number }),
        city: hit.lat < 58 ? 'Göteborg' : 'Stockholm',
        country: 'Sverige',
      };
      const display = [hit.name, hit.number, hit.road, address.city, 'Sverige'].filter(Boolean).join(', ');
      return Response.json([
        {
          lat: String(hit.lat),
          lon: String(hit.lon),
          display_name: display,
          address,
          ...(hit.name && { name: hit.name }),
        },
      ]);
    }
    if (url.host === 'routing.openstreetmap.de')
      return Response.json({ code: 'Ok', routes: [{ distance: 1200, duration: o.seconds ?? 1440, legs: [] }] });
    throw new Error(`The test's map doesn't know ${url.host}`);
  });
}

// Nominatim allows a question a second; the tests don't wait for it, but the one that checks the pace.
beforeEach(() => {
  MAP_PACE.gapMs = 0;
});
afterEach(() => {
  vi.unstubAllGlobals();
  MAP_PACE.gapMs = 1000;
});

const config = (assistant: Partial<Config['assistant']>, location = ''): Config => ({
  ...structuredClone(DEFAULTS),
  location,
  assistant: { ...DEFAULTS.assistant, on: true, travelBy: 'car', ...assistant },
});

const meeting = (external: string, o: Partial<Meeting>): Meeting => ({
  ...{ external, rev: '1', title: external, place: '', start: at(14), end: at(15), allDay: false },
  ...{ accepted: true, free: false },
  ...o,
});

describe('isAddress', () => {
  it('takes a street, a place with a name, and an address with a town', () => {
    for (const place of ['Kungsgatan 12', 'Folktandvården Odenplan', 'Avenyn 1, Göteborg', '221B Baker Street, London'])
      expect(isAddress(place), place).toBe(true);
  });

  it('refuses a link, a phone number, a room and a call', () => {
    const not = [
      '',
      '   ',
      'https://zoom.us/j/123456',
      'meet.google.com/abc-defg-hij',
      'www.example.com',
      '+46 8 123 456 78',
      '08-123 45 67',
      'Room 4.12',
      'Conference room B',
      'Rum 3',
      'Zoom',
      'Microsoft Teams Meeting',
      'Online',
      'FaceTime',
      'Phone call',
    ];
    for (const place of not) expect(isAddress(place), place).toBe(false);
  });
});

describe('wayKey', () => {
  it('is 8 characters that change with the start and the way of travel', () => {
    const key = wayKey('Storgatan 1', 'car');
    expect(key).toMatch(/^[0-9a-f]{8}$/);
    expect(wayKey('Storgatan 1', 'car')).toBe(key);
    expect(wayKey('Storgatan 2', 'car')).not.toBe(key);
    expect(wayKey('Storgatan 1', 'bike')).not.toBe(key);
  });
});

describe('fromFor', () => {
  const dentist = meeting('D', { place: 'Kungsgatan 12', start: at(14), end: at(15) });

  it('leaves from the place of the accepted event before, when that ends less than two hours earlier', () => {
    const lunch = meeting('L', { place: 'Folktandvården Odenplan', start: at(12), end: at(13) });
    const settings = config({ travelFrom: 'Storgatan 1' });
    expect(fromFor(settings, [lunch, dentist], dentist)).toEqual({ from: 'Folktandvården Odenplan', prior: lunch });
    const early = { ...lunch, start: at(10), end: at(11, 30) };
    expect(fromFor(settings, [early, dentist], dentist)).toEqual({ from: 'Storgatan 1' });
    // One the owner hasn't said yes to, a room, and one that lasts all day aren't where they are.
    for (const other of [
      { ...lunch, accepted: undefined },
      { ...lunch, place: 'Room 4' },
      { ...lunch, allDay: true },
    ])
      expect(fromFor(settings, [other, dentist], dentist)).toEqual({ from: 'Storgatan 1' });
  });

  it('else from assistant.travelFrom, else from the location when that is an address and not only a town', () => {
    expect(fromFor(config({ travelFrom: ' Storgatan 1 ' }, 'Delft'), [dentist], dentist)).toEqual({
      from: 'Storgatan 1',
    });
    expect(fromFor(config({}, 'Storgatan 1, Stockholm'), [dentist], dentist)).toEqual({
      from: 'Storgatan 1, Stockholm',
    });
    expect(fromFor(config({}, 'Stockholm'), [dentist], dentist)).toBeUndefined();
    expect(fromFor(config({}), [dentist], dentist)).toBeUndefined();
  });
});

describe('wayTo', () => {
  const signal = new AbortController().signal;

  it('stops a way that waits for the one ahead at once when it is stopped', async () => {
    fakeMap();
    const answer = globalThis.fetch;
    let release = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    vi.stubGlobal('fetch', async (input: string | URL) => {
      await held;
      return answer(input);
    });
    const settings = config({ travelFrom: 'Storgatan 1' });
    const ahead = wayTo(settings, 'Kungsgatan 12', undefined, signal);
    const stop = new AbortController();
    const queued = wayTo(settings, 'Folktandvården Odenplan', undefined, stop.signal);
    stop.abort(new Error('stopped'));
    await expect(queued).rejects.toThrow('stopped');
    release();
    expect((await ahead)?.to).toBe('Kungsgatan 12, Stockholm');
    expect(asked.filter(({ searchParams }) => searchParams.get('q') === 'Folktandvården Odenplan')).toEqual([]);
  });

  it('works out one way after another, its questions to Nominatim the pace apart', async () => {
    MAP_PACE.gapMs = 120;
    fakeMap();
    const settings = config({ travelFrom: 'Storgatan 1' });
    const ways = await Promise.all([
      wayTo(settings, 'Kungsgatan 12', undefined, signal),
      wayTo(settings, 'Folktandvården Odenplan', undefined, signal),
    ]);
    expect(ways.map((way) => way?.to)).toEqual(['Kungsgatan 12, Stockholm', 'Folktandvården Odenplan, Stockholm']);
    const hosts = asked.map(({ host }) => host.split('.')[0]);
    expect(hosts).toEqual(['nominatim', 'nominatim', 'routing', 'nominatim', 'nominatim', 'routing']);
    const geocoded = askedAt.filter((_, i) => hosts[i] === 'nominatim');
    // The pace counts from when a question may go, and this from when it arrives: a few ms later on a busy Mac.
    for (let i = 1; i < geocoded.length; i++) expect(geocoded[i] - geocoded[i - 1]).toBeGreaterThan(80);
  });

  it('gives the way the map found, with the address it found, by the owner’s way of travel', async () => {
    fakeMap();
    const way = await wayTo(config({ travelFrom: 'Storgatan 1' }), 'Kungsgatan 12', undefined, signal);
    expect(way).toEqual({ from: 'Storgatan 1, Stockholm', to: 'Kungsgatan 12, Stockholm', seconds: 1440, by: 'car' });
    const routing = asked.filter((url) => url.host === 'routing.openstreetmap.de');
    expect(routing).toHaveLength(1);
    expect(routing[0].pathname).toMatch(/^\/routed-car\/route\/v1\/driving\/18\.06,59\.33;18\.07,59\.336$/);
    expect(routing[0].searchParams.get('overview')).toBe('false');
    expect(routing[0].searchParams.get('steps')).toBe('false');
  });

  it('names a place by its name when it has no house number', async () => {
    fakeMap({ seconds: 600 });
    const way = await wayTo(config({ travelBy: 'bike' }), 'Folktandvården Odenplan', 'Storgatan 1', signal);
    expect(way).toMatchObject({ to: 'Folktandvården Odenplan, Stockholm', seconds: 600, by: 'bike' });
  });

  it('gives none for what the map doesn’t know, what is too near or too far, a room, and with travelBy off', async () => {
    fakeMap();
    const from = 'Storgatan 1';
    expect(await wayTo(config({}), 'Nowhere street 99', from, signal)).toBeUndefined();
    expect(await wayTo(config({}), 'Storgatan 2', from, signal)).toBeUndefined();
    expect(await wayTo(config({}), 'Avenyn 1, Göteborg', from, signal)).toBeUndefined();
    expect(await wayTo(config({}), 'Kungsgatan 12', 'Nowhere street 99', signal)).toBeUndefined();
    asked = [];
    expect(await wayTo(config({}), 'Room 4', from, signal)).toBeUndefined();
    expect(await wayTo(config({ travelBy: 'off' }), 'Kungsgatan 12', from, signal)).toBeUndefined();
    expect(await wayTo(config({}), 'Kungsgatan 12', undefined, signal)).toBeUndefined();
    expect(asked).toEqual([]);
  });

  it('throws when the map doesn’t answer, so that the job is tried again', async () => {
    fakeMap({ down: true });
    await expect(wayTo(config({}), 'Kungsgatan 12', 'Storgatan 1', signal)).rejects.toThrow('fetch failed');
  });
});

describe('travelSeconds', () => {
  it('asks the routing server without the line or the steps, and gives none when there is no route', async () => {
    fakeMap({ seconds: 300 });
    const a = { lat: 59.33, lon: 18.06, label: 'a', source: 'geocoded' as const };
    const b = { lat: 59.336, lon: 18.07, label: 'b', source: 'geocoded' as const };
    expect(await travelSeconds(a, b, 'foot', new AbortController().signal)).toBe(300);
    expect(asked[0].pathname).toMatch(/^\/routed-foot\//);
    vi.stubGlobal('fetch', async () => Response.json({ code: 'NoRoute', routes: [] }));
    expect(await travelSeconds(a, b, 'foot', new AbortController().signal)).toBeUndefined();
  });
});
