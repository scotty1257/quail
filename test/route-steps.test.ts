import { renderToString } from 'ink';
import type { Message } from 'ollama';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import stringWidth from 'string-width';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { canonicalMessage } from '../src/agent/request';
import { type Config, DEFAULTS } from '../src/config';
import type { Frame } from '../src/interaction/blocks';
import { EMPTY_TRANSCRIPT } from '../src/interaction/blocks';
import { MAP_MAX_PROFILE, MAP_MAX_STEPS, type MapDisplay, readMapDisplay } from '../src/interaction/map';
import { reduce } from '../src/interaction/reduce';
import { replayFrames } from '../src/interaction/replay';
import { setLinks } from '../src/links';
import { locationTools } from '../src/tools/location';
import { climbOf, countsRoofs, ELEVATION_TIMEOUT, routeProfile } from '../src/tools/location/elevation';
import { cardStepText, stepText, stepTurn } from '../src/tools/location/route';
import type { ToolResult } from '../src/tools/registry';
import { ToolLine } from '../src/ui/components';
import { MapView } from '../web/src/views/MapView';
import { toolCtx } from './helpers';

/**
 * The `route` tool's directions and climb, against canned replies from the three services it calls. The elevations
 * are Open-Meteo's own, asked for once on 2026-12-24 along the straight line from Rocky Butte to Mount Tabor, two
 * public parks in Portland, Oregon: `{"elevation": [181.0, …]}`, one number for each of the 100 coordinates sent.
 */
const ROCKY_BUTTE: [number, number] = [45.5465, -122.5653];
const MOUNT_TABOR: [number, number] = [45.5118, -122.5936];
// biome-ignore format: one reply, as it came.
const HILLS = [
  181, 181, 176, 176, 176, 165, 165, 152, 131, 127, 127, 85, 85, 70, 68, 68, 68, 68, 67, 67, 68, 68, 67, 68, 68, 67,
  67, 66, 66, 62, 62, 62, 60, 61, 70, 70, 72, 72, 71, 74, 74, 76, 76, 77, 78, 78, 78, 78, 79, 79, 78, 78, 80, 80, 79,
  79, 79, 79, 79, 80, 80, 80, 80, 80, 80, 80, 83, 83, 87, 86, 88, 90, 100, 100, 107, 114, 114, 121, 121, 120, 125,
  122, 122, 126, 132, 139, 176, 176, 189, 189, 187, 198, 198, 200, 177,
];

/** One number of an encoded polyline (the other way round from decodePolyline). */
function encoded(value: number): string {
  let rest = value < 0 ? ~(value << 1) : value << 1;
  let out = '';
  while (rest >= 32) {
    out += String.fromCharCode((32 | (rest & 31)) + 63);
    rest >>= 5;
  }
  return out + String.fromCharCode(rest + 63);
}
const polyline = (line: [number, number][]) => {
  const at = [0, 0];
  return line
    .flatMap((vertex) =>
      vertex.map((degrees, axis) => {
        const whole = Math.round(degrees * 1e5);
        const text = encoded(whole - at[axis]);
        at[axis] = whole;
        return text;
      }),
    )
    .join('');
};

type Osrm = { distance: number; name: string; maneuver: { type: string; modifier?: string } };
const STEPS: Osrm[] = [
  { distance: 650, name: 'Rocky Butte Road', maneuver: { type: 'depart', modifier: 'south' } },
  { distance: 0, name: 'Nowhere', maneuver: { type: 'new name', modifier: 'straight' } },
  { distance: 3100, name: '92nd Avenue', maneuver: { type: 'turn', modifier: 'slight left' } },
  { distance: 0, name: '', maneuver: { type: 'arrive' } },
];
const osrm = (steps: Osrm[], line = [ROCKY_BUTTE, MOUNT_TABOR]) => ({
  code: 'Ok',
  routes: [{ distance: 4444, duration: 1080, geometry: polyline(line), legs: [{ steps }] }],
});

let asked: URL[] = [];
let routing: unknown;
/** What Open-Meteo answers with, given how many coordinates it was sent. */
let elevation: (count: number) => Response | Promise<Response>;
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
/**
 * The recorded elevations up to the summit, `count` of them from end to end. The straight line leaves it down a cliff
 * no road takes, which reads like a roof (countsRoofs).
 */
const hills = (count: number) =>
  Array.from({ length: count }, (_, i) => HILLS[Math.round((i * (HILLS.length - 2)) / (count - 1))]);
const elevationAsked = () => asked.filter((url) => url.host === 'api.open-meteo.com');

beforeEach(() => {
  asked = [];
  routing = osrm(STEPS);
  elevation = (count) => json({ elevation: hills(count) });
  setLinks('off');
  vi.spyOn(Intl.NumberFormat.prototype, 'resolvedOptions').mockReturnValue({ locale: 'en-GB' } as never);
  vi.stubGlobal('fetch', async (input: string | URL) => {
    const url = new URL(String(input));
    asked.push(url);
    if (url.host === 'nominatim.openstreetmap.org') {
      const [lat, lon] = url.searchParams.get('q') === 'Rocky Butte' ? ROCKY_BUTTE : MOUNT_TABOR;
      return json([{ lat: String(lat), lon: String(lon), display_name: `${url.searchParams.get('q')}, Portland` }]);
    }
    if (url.host === 'routing.openstreetmap.de') return json(routing);
    if (url.host === 'api.open-meteo.com') return elevation(url.searchParams.get('latitude')?.split(',').length ?? 0);
    throw new Error(`unexpected host ${url.host}`);
  });
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const config: Config = { ...structuredClone(DEFAULTS), location: 'Portland, Oregon' };
async function ride(args: Record<string, unknown> = {}): Promise<ToolResult & { map: MapDisplay }> {
  const tool = locationTools.find((t) => t.name === 'route');
  const result = await tool?.run(
    { from: 'Rocky Butte', to: 'Mount Tabor', mode: 'bike', ...args } as never,
    toolCtx('/tmp', config),
  );
  return result as ToolResult & { map: MapDisplay };
}
const textFor = (mode: string) =>
  [
    'From: Rocky Butte, Portland',
    'To: Mount Tabor, Portland',
    `By ${mode}: 4.4 km, about 18 min (no live traffic)`,
    'Directions:',
    '1. Head south on Rocky Butte Road — 650 m',
    '2. Turn slight left onto 92nd Avenue — 3.1 km',
    '3. Arrive',
  ].join('\n');

describe("a route's steps", () => {
  it('are the ones the text lists, for a car too, with no elevation asked for', async () => {
    const { output, map } = await ride({ mode: 'car' });
    expect(output).toBe(textFor('car'));
    expect(map.steps).toEqual([
      { text: 'Start on Rocky Butte Road', distance: 650, turn: 'depart' },
      { text: 'Turn slightly left onto 92nd Avenue', distance: 3100, turn: 'left' },
      { text: 'Arrive', distance: 0, turn: 'arrive' },
    ]);
    expect(map).not.toHaveProperty('profile');
    expect(map).not.toHaveProperty('climb');
    expect(elevationAsked()).toEqual([]);
  });

  it('are the first 25 of a long route, as in the text', async () => {
    const turn = (i: number): Osrm => ({ distance: 100, name: `Road ${i}`, maneuver: { type: 'turn' } });
    routing = osrm([...Array.from({ length: 30 }, (_, i) => turn(i + 1)), STEPS[3]]);
    const { output, map } = await ride();
    expect(map.steps).toHaveLength(MAP_MAX_STEPS);
    expect(map.steps?.at(-1)?.text).toBe('Continue onto Road 25');
    expect(output).toContain('25. Continue onto Road 25 — 100 m\n… 6 more steps');
  });

  it('are left out when the model asked for none', async () => {
    const { output, map } = await ride({ steps: false });
    expect(output).not.toContain('Directions');
    expect(map).not.toHaveProperty('steps');
    expect(map.profile).toBeDefined();
  });

  it('each turn one of eight ways, whatever OSRM calls it', () => {
    const turns: [string, string | undefined, string][] = [
      ['depart', 'left', 'depart'],
      ['arrive', 'right', 'arrive'],
      ['turn', 'left', 'left'],
      ['turn', 'slight left', 'left'],
      ['turn', 'sharp left', 'left'],
      ['turn', 'slight right', 'right'],
      ['turn', 'sharp right', 'right'],
      ['end of road', 'right', 'right'],
      ['turn', 'straight', 'straight'],
      ['new name', undefined, 'straight'],
      ['new name', 'slight right', 'right'],
      ['continue', 'uturn', 'uturn'],
      ['turn', 'uturn', 'uturn'],
      ['fork', 'slight left', 'left'],
      ['on ramp', 'right', 'right'],
      ['off ramp', 'slight right', 'right'],
      ['on ramp', undefined, 'straight'],
      ['merge', 'slight left', 'merge'],
      ['roundabout', 'right', 'roundabout'],
      ['rotary', undefined, 'roundabout'],
      // OSRM's words for a roundabout so small it is taken as a turn, which is how the text says it.
      ['roundabout turn', 'left', 'left'],
      ['exit roundabout', 'right', 'right'],
      ['teleport', undefined, 'straight'],
      ['teleport', 'left', 'left'],
      ['turn', 'constructor', 'straight'],
    ];
    for (const [type, modifier, turn] of turns) expect(stepTurn({ type, modifier }), `${type} ${modifier}`).toBe(turn);
  });

  it('are plain sentences on the card, with and without a road to name', () => {
    const sentences: [string, string | undefined, string, string][] = [
      ['depart', 'left', 'Start on Oak Street', 'Start'],
      ['depart', undefined, 'Start on Oak Street', 'Start'],
      ['arrive', 'right', 'Arrive', 'Arrive'],
      ['turn', 'left', 'Turn left onto Oak Street', 'Turn left'],
      ['turn', 'right', 'Turn right onto Oak Street', 'Turn right'],
      ['turn', 'slight left', 'Turn slightly left onto Oak Street', 'Turn slightly left'],
      ['turn', 'slight right', 'Turn slightly right onto Oak Street', 'Turn slightly right'],
      ['turn', 'sharp left', 'Turn sharply left onto Oak Street', 'Turn sharply left'],
      ['turn', 'sharp right', 'Turn sharply right onto Oak Street', 'Turn sharply right'],
      ['turn', 'uturn', 'Make a U-turn onto Oak Street', 'Make a U-turn'],
      ['turn', 'straight', 'Continue straight onto Oak Street', 'Continue straight'],
      ['turn', undefined, 'Continue onto Oak Street', 'Continue'],
      ['continue', 'uturn', 'Make a U-turn onto Oak Street', 'Make a U-turn'],
      ['continue', 'left', 'Turn left onto Oak Street', 'Turn left'],
      ['new name', 'straight', 'Continue straight onto Oak Street', 'Continue straight'],
      ['new name', 'slight left', 'Continue slightly left onto Oak Street', 'Continue slightly left'],
      ['new name', undefined, 'Continue onto Oak Street', 'Continue'],
      ['notification', 'right', 'Continue right onto Oak Street', 'Continue right'],
      ['use lane', 'straight', 'Continue straight onto Oak Street', 'Continue straight'],
      ['merge', 'right', 'Merge right onto Oak Street', 'Merge right'],
      ['merge', 'slight left', 'Merge slightly left onto Oak Street', 'Merge slightly left'],
      ['merge', 'straight', 'Merge onto Oak Street', 'Merge'],
      ['merge', undefined, 'Merge onto Oak Street', 'Merge'],
      ['fork', 'slight left', 'Keep left at the fork onto Oak Street', 'Keep left at the fork'],
      ['fork', 'right', 'Keep right at the fork onto Oak Street', 'Keep right at the fork'],
      ['fork', 'sharp right', 'Keep right at the fork onto Oak Street', 'Keep right at the fork'],
      ['fork', 'straight', 'Go straight at the fork onto Oak Street', 'Go straight at the fork'],
      ['fork', undefined, 'Go straight at the fork onto Oak Street', 'Go straight at the fork'],
      ['on ramp', 'slight right', 'Take the ramp on the right onto Oak Street', 'Take the ramp on the right'],
      ['off ramp', 'left', 'Take the ramp on the left onto Oak Street', 'Take the ramp on the left'],
      ['on ramp', 'straight', 'Take the ramp onto Oak Street', 'Take the ramp'],
      ['off ramp', undefined, 'Take the ramp onto Oak Street', 'Take the ramp'],
      ['end of road', 'left', 'Turn left at the end of the road onto Oak Street', 'Turn left at the end of the road'],
      ['end of road', undefined, 'Continue onto Oak Street', 'Continue'],
      ['roundabout', 'right', 'Take the roundabout onto Oak Street', 'Take the roundabout'],
      ['rotary', undefined, 'Take the roundabout onto Oak Street', 'Take the roundabout'],
      ['roundabout turn', 'left', 'Turn left at the roundabout onto Oak Street', 'Turn left at the roundabout'],
      ['exit roundabout', 'right', 'Leave the roundabout onto Oak Street', 'Leave the roundabout'],
      ['exit rotary', undefined, 'Leave the roundabout onto Oak Street', 'Leave the roundabout'],
      ['teleport', 'sharp left', 'Turn sharply left onto Oak Street', 'Turn sharply left'],
      ['teleport', undefined, 'Continue onto Oak Street', 'Continue'],
      ['turn', 'constructor', 'Continue onto Oak Street', 'Continue'],
    ];
    for (const [type, modifier, named, unnamed] of sentences) {
      const say = (name: string) => cardStepText({ distance: 10, name, maneuver: { type, modifier } });
      expect(say('Oak Street'), `${type} ${modifier}`).toBe(named);
      expect(say(''), `${type} ${modifier}, no name`).toBe(unnamed);
    }
  });

  it('read as before in the text', () => {
    const text = (type: string, modifier?: string) =>
      stepText({ distance: 3100, name: 'Oak Street', maneuver: { type, modifier } });
    expect(text('turn', 'slight left')).toBe('Turn slight left onto Oak Street — 3.1 km');
    expect(text('turn', 'uturn')).toBe('Turn uturn onto Oak Street — 3.1 km');
    expect(text('depart', 'left')).toBe('Head left on Oak Street — 3.1 km');
    expect(text('fork', 'slight right')).toBe('Fork slight right onto Oak Street — 3.1 km');
    expect(text('on ramp')).toBe('On ramp onto Oak Street — 3.1 km');
    expect(text('merge', 'right')).toBe('Merge right onto Oak Street — 3.1 km');
    expect(text('rotary')).toBe('Take the roundabout onto Oak Street — 3.1 km');
    expect(text('new name')).toBe('Continue onto Oak Street — 3.1 km');
    expect(text('arrive')).toBe('Arrive');
  });
});

describe('the climb of a bike or foot route', () => {
  it.each(['bike', 'foot'])('goes on the map by %s, with the text unchanged', async (mode) => {
    const { output, map } = await ride({ mode });
    expect(output).toBe(textFor(mode));
    expect(map.profile?.[0]).toBe(181);
    expect(map.profile?.at(-1)).toBe(200);
    expect(map.climb).toBeGreaterThan(130);
    expect(map.descent).toBeGreaterThan(110);
    expect(readMapDisplay(map)).toEqual(map);
  });

  it('is asked for once, along the line and nothing else, to four decimal places', async () => {
    await ride();
    const [url, ...more] = elevationAsked();
    expect(more).toEqual([]);
    expect(url.pathname).toBe('/v1/elevation');
    expect([...url.searchParams.keys()]).toEqual(['latitude', 'longitude']);
    const [lats, lons] = ['latitude', 'longitude'].map((key) => url.searchParams.get(key)?.split(',') ?? []);
    for (const degrees of [...lats, ...lons]) expect(degrees).toMatch(/^-?\d+\.\d{4}$/);
    expect(lats).toHaveLength(lons.length);
    expect([lats[0], lons[0]]).toEqual(['45.5465', '-122.5653']);
    expect([lats.at(-1), lons.at(-1)]).toEqual(['45.5118', '-122.5936']);
    // 4.44 km is 50 squares of the elevation data, 90 m each, and a sample at every edge of them.
    expect(lats).toHaveLength(51);
  });

  it('is sampled evenly by distance, not by vertex, and never more than one request takes', async () => {
    // Nine vertices crowd the first kilometre of a degree, and one long straight road makes up the rest.
    const crowded = Array.from({ length: 9 }, (_, i): [number, number] => [45 + i * 0.001, 0]);
    await routeProfile([...crowded, [46, 0]], new AbortController().signal);
    const lats = (elevationAsked()[0].searchParams.get('latitude') ?? '').split(',').map(Number);
    expect(lats).toHaveLength(MAP_MAX_PROFILE);
    const gaps = lats.slice(1).map((lat, i) => lat - lats[i]);
    for (const gap of gaps) expect(gap).toBeCloseTo(1 / 99, 3);
  });

  it('is sampled the short way over the 180th meridian, as the ferry goes', async () => {
    for (const [from, to] of [
      [179.99, -179.99],
      [-179.99, 179.99],
    ]) {
      asked = [];
      await routeProfile(
        [
          [-16.8, from],
          [-16.8, to],
        ],
        new AbortController().signal,
      );
      const lons = (elevationAsked()[0].searchParams.get('longitude') ?? '').split(',').map(Number);
      expect(lons.length).toBeGreaterThan(10);
      for (const lon of lons) {
        expect(Math.abs(lon)).toBeGreaterThanOrEqual(179.99);
        expect(Math.abs(lon)).toBeLessThanOrEqual(180);
      }
      expect([lons[0], lons.at(-1)]).toEqual([from, to]);
    }
  });

  it.each<[string, () => Response | Promise<Response>]>([
    ['answers 500', () => json({ error: true }, 500)],
    ['refuses the request', () => json({ error: true, reason: 'Too many coordinates' }, 400)],
    ['cannot be reached', () => Promise.reject(new TypeError('fetch failed'))],
    ['answers with something that is not JSON', () => new Response('<html>')],
    ['answers with null', () => json(null)],
    ['answers with no elevations', () => json({})],
    ['answers with too few', () => json({ elevation: [1, 2, 3] })],
    ['answers with text for one', () => json({ elevation: [...hills(49), '12'] })],
    ['answers with null for one', () => json({ elevation: [...hills(49), null] })],
    ['answers with a height past anywhere', () => json({ elevation: [...hills(49), 1e6] })],
  ])('is left off, and the route stays, when the elevation service %s', async (_, reply) => {
    elevation = reply;
    const { output, isError, map } = await ride();
    expect(isError).toBeFalsy();
    expect(output).toBe(textFor('bike'));
    expect(map.route).toHaveLength(2);
    expect(map.steps).toHaveLength(3);
    for (const key of ['profile', 'climb', 'descent']) expect(map).not.toHaveProperty(key);
  });

  it('is not asked for when there is no line to ask about', async () => {
    routing = osrm(STEPS, []);
    await ride();
    routing = osrm(STEPS, [ROCKY_BUTTE, ROCKY_BUTTE]);
    await ride();
    expect(elevationAsked()).toEqual([]);
  });

  it('is given up on when the call is cancelled, and after a short time of its own', async () => {
    const hangs = (_: unknown, init?: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        const { signal } = init ?? {};
        if (signal?.aborted) reject(signal.reason);
        signal?.addEventListener('abort', () => reject(signal.reason));
      });
    vi.stubGlobal('fetch', hangs);
    const call = new AbortController();
    const cancelled = routeProfile([ROCKY_BUTTE, MOUNT_TABOR], call.signal);
    call.abort();
    expect(await cancelled).toBeUndefined();

    expect(ELEVATION_TIMEOUT).toBeLessThanOrEqual(5000);
    // The time runs out at once for this request's own limit, and never for any other.
    vi.spyOn(AbortSignal, 'timeout').mockImplementation((ms) =>
      ms === ELEVATION_TIMEOUT ? AbortSignal.abort() : new AbortController().signal,
    );
    expect(await routeProfile([ROCKY_BUTTE, MOUNT_TABOR], new AbortController().signal)).toBeUndefined();
  });
});

describe('climb and descent', () => {
  it('of flat ground are nothing, however the samples wobble', () => {
    const noisy = Array.from({ length: 100 }, (_, i) => 20 + (i % 2) * 3);
    expect(climbOf(noisy)).toEqual({ climb: 0, descent: 0 });
    expect(climbOf([12, 12, 12])).toEqual({ climb: 0, descent: 0 });
  });

  it('count a reversal from five metres, and none under', () => {
    const saw = (metres: number) => Array.from({ length: 11 }, (_, i) => 20 + (i % 2) * metres);
    expect(climbOf(saw(4))).toEqual({ climb: 0, descent: 0 });
    expect(climbOf(saw(5))).toEqual({ climb: 25, descent: 25 });
  });

  it('leave out a small dip at either end', () => {
    expect(climbOf([10, 8, 30, 27])).toEqual({ climb: 22, descent: 0 });
  });

  it('of a real hill are its rises and falls, without the wobble on the way', () => {
    // 181 down to 60, up to 200 and down to 177. Every rise added up would say 154 up and 158 down.
    expect(climbOf(HILLS)).toEqual({ climb: 140, descent: 144 });
  });

  it('add up a slope too gentle to show between two samples', () => {
    expect(climbOf(Array.from({ length: 100 }, (_, i) => i))).toEqual({ climb: 99, descent: 0 });
    expect(climbOf(Array.from({ length: 100 }, (_, i) => -i))).toEqual({ climb: 0, descent: 99 });
  });
});

describe('heights that are roofs, not the ground', () => {
  // Recorded 2026-12-24 from Open-Meteo along OSRM walks, one sample about every 88 m.
  it.each([
    ['along 42nd Street', '56 63 51 70 44 40'],
    ['from 34th to 57th Street', '41 37 42 53 45 57 85 100 103 103 122 132 113 143 135 85 65 65 44 52 74 94 48 58 64'],
    ['across the Chicago Loop', '199 196 193 181 184 188 197 254 260 249 229 228 217 204 209 192 180 201 227 227 191'],
  ])('are known by a steep rise and a steep fall close together: %s', (_, heights) => {
    expect(countsRoofs(heights.split(' ').map(Number), 88)).toBe(true);
  });

  it.each([
    ['up to Positano', '93 125 141 151 173 186 227 240 240 312 369 369 398 398'],
    ['over Telegraph Hill', '34 36 38 46 50 62 62 87 87'],
    ['by the Fort Tryon cliffs', '53 55 56 49 49 37 40 31 39 38 37 44 44 56 48 54 63 65 72 75 70 68'],
  ])('are not seen in a real hill, however steep: %s', (_, heights) => {
    expect(countsRoofs(heights.split(' ').map(Number), 88)).toBe(false);
    expect(countsRoofs(heights.split(' ').map(Number).reverse(), 88)).toBe(false);
  });

  it('leave a walk without its climb, and the rest as it was', async () => {
    elevation = (count) => json({ elevation: Array.from({ length: count }, (_, i) => (i % 6 === 3 ? 135 : 23)) });
    const { output, isError, map } = await ride({ mode: 'foot' });
    expect(isError).toBeFalsy();
    expect(output).toBe(textFor('foot'));
    for (const key of ['profile', 'climb', 'descent']) expect(map).not.toHaveProperty(key);
  });
});

const drawn = (map: MapDisplay) => renderToStaticMarkup(createElement(MapView, { map, locale: 'en-GB' }));
const terminal = (result: ToolResult) =>
  renderToString(createElement(ToolLine, { name: 'route', label: 'x', risk: 'network', result } as never), {
    columns: 100,
  })
    .replace(/\x1b\[[0-9;]*m/g, '')
    .split('\n');

describe('a route in a conversation', () => {
  /** The saved messages of a turn that called `route`, written and read back as the store does. */
  const saved = (map: MapDisplay): Message[] =>
    JSON.parse(
      JSON.stringify([
        { role: 'user', content: 'ride to Mount Tabor?' },
        { role: 'assistant', content: '', tool_calls: [{ function: { name: 'route', arguments: { to: 'x' } } }] },
        { role: 'tool', content: textFor('bike'), tool_name: 'route', map },
        { role: 'assistant', content: 'It is hilly.' },
      ]),
    );

  it('is drawn again with its steps and climb when it is reopened', async () => {
    const { map } = await ride();
    const row = replayFrames(saved(map), [])
      .map((item, i) => ({ seq: i + 1, ...item.body }) as Frame)
      .reduce(reduce, EMPTY_TRANSCRIPT)
      .blocks.find((block) => block.kind === 'tool');
    const reopened = row?.kind === 'tool' ? row.map : undefined;
    expect(reopened).toEqual(map);
    const page = drawn(reopened as MapDisplay);
    expect(page).toBe(drawn(map));
    expect(page).toContain('Turn slightly left onto 92nd Avenue');
    expect(page).toContain('class="route-climb-line"');
  });

  it('sends the model none of it', async () => {
    const { map } = await ride();
    expect(Object.keys(canonicalMessage(saved(map)[2]))).toEqual(['role', 'content', 'tool_name']);
  });

  it('has one line for the climb after its Maps link in the terminal, in the units of the machine', async () => {
    const result = await ride();
    const at = terminal(result).findIndex((line) => line.includes('Open in Maps: the route to Mount Tabor'));
    const { climb, descent } = result.map;
    // The address wraps under the link's words, so the climb is on the first line after it.
    expect(terminal(result).slice(at + 1)).toContain(`    ↑ ${climb} m ↓ ${descent} m`);
    expect(terminal(result).join('\n')).not.toContain('92nd Avenue');
    vi.spyOn(Intl.NumberFormat.prototype, 'resolvedOptions').mockReturnValue({ locale: 'en-US' } as never);
    const high = { ...result, map: { ...result.map, climb: 1000, descent: 0 } };
    expect(terminal(high)).toContain('    ↑ 3,281 ft ↓ 0 ft');
    for (const line of terminal(high)) expect(stringWidth(line)).toBeLessThanOrEqual(100);
  });

  it('says "at least" in the terminal for a ride too long to sample closely', async () => {
    const result = await ride();
    const far = { ...result, map: { ...result.map, distance: 100_000, climb: 900, descent: 850 } };
    expect(terminal(far)).toContain('    At least ↑ 900 m ↓ 850 m');
  });

  it('has no such line without a climb, or for a failed call', async () => {
    const result = await ride({ mode: 'car' });
    expect(terminal(result).join('\n')).not.toContain('↑');
    const failed = { ...(await ride()), isError: true };
    expect(terminal(failed).join('\n')).not.toContain('↑');
  });
});
