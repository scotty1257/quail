import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { type ApprovalState, approvalFor } from '../src/agent/approval';
import { hoursAhead, timeIn, userTimeZone } from '../src/clock';
import { DEFAULTS } from '../src/config';
import { approvalChoices } from '../src/interaction/approvals';
import { type ClockCard, readCardDisplay } from '../src/interaction/card';
import { replayedRisk } from '../src/interaction/replay';
import { weatherTool } from '../src/tools/location/weather';
import { nowTool } from '../src/tools/personal';
import type { Risk, ToolContext, ToolDef, ToolResult } from '../src/tools/registry';
import { toolCtx } from './helpers';

/**
 * `now` for the user and for another place, against canned replies from the geocoder and Open-Meteo, on a held clock.
 * The text is what the model reads, so it is pinned whole.
 */

/** 9:41 on Thursday morning in Tokyo, still Wednesday evening in New York. */
const AT = Date.UTC(2026, 11, 24, 0, 41, 30);
const HOME = { lat: '40.7127', lon: '-74.0060', display_name: 'New York, United States' };

interface Stop {
  name: string;
  timeZone: unknown;
  address?: Record<string, string>;
}
const TOKYO: Stop = { name: 'Tokyo, Japan', timeZone: 'Asia/Tokyo' };

/** Every request the tools made, and the place the services know besides the user's own. */
let asked: URL[] = [];
let stop: Stop | undefined;

const reply = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });

function service(url: URL): Response {
  if (url.host === 'nominatim.openstreetmap.org') {
    if (url.searchParams.get('q') === DEFAULT_LOCATION) return reply([HOME]);
    return reply(stop ? [{ lat: '35.68', lon: '139.76', display_name: stop.name, address: stop.address }] : []);
  }
  if (url.host === 'api.open-meteo.com') return reply({ timezone: stop?.timeZone, utc_offset_seconds: 0 });
  return reply({}, 503);
}

const DEFAULT_LOCATION = 'New York';
const context = (): ToolContext => toolCtx('.', { ...structuredClone(DEFAULTS), location: DEFAULT_LOCATION });

const run = async (tool: ToolDef, args: Record<string, unknown>, ctx = context()) =>
  (await tool.run(args as never, ctx)) as ToolResult;
const now = (args: Record<string, unknown>, ctx?: ToolContext) => run(nowTool, args, ctx);

/** What `now` says for a place in `timeZone`. */
async function timeAt(name: string, timeZone: unknown): Promise<ToolResult> {
  stop = { name, timeZone };
  return now({ place: name });
}

const risk = (args: Record<string, unknown>): Risk => (nowTool.risk as (a: unknown) => Risk)(args);

beforeEach(() => {
  asked = [];
  stop = TOKYO;
  vi.useFakeTimers({ toFake: ['Date'], now: AT });
  vi.stubEnv('TZ', 'America/New_York');
  vi.stubGlobal('fetch', async (input: string | URL) => {
    const url = new URL(String(input));
    asked.push(url);
    return service(url);
  });
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe('now without a place', () => {
  it.each([{}, { place: '' }, { place: '  \n' }])('is the plain local time for %j, with no request', async (args) => {
    expect(await now(args)).toBe('Wednesday, December 23, 2026, 7:41 PM (America/New_York)');
    expect(risk(args)).toBe('safe');
    expect(asked).toEqual([]);
  });
});

describe('now for a place', () => {
  it('says the date and time there and how far ahead of the user it is', async () => {
    const r = await now({ place: 'Tokyo' });
    expect(r.output).toBe(
      'Tokyo, Japan: Thursday, December 24, 2026, 9:41 AM (Asia/Tokyo), 14 hours ahead of the user.',
    );
    expect(r.summary).toBe('9:41 AM');
    expect(r.isError).toBeUndefined();
  });

  it('asks for the name in English, not in the language of the place', async () => {
    await now({ place: 'Tokyo' });
    const names = asked.filter((url) => url.host === 'nominatim.openstreetmap.org');
    expect(names.map((url) => url.searchParams.get('accept-language'))).toEqual(names.map(() => 'en'));
    expect(names).not.toEqual([]);
  });

  it("carries a clock card with the user's zone first", async () => {
    const { card } = await now({ place: 'Tokyo' });
    expect(card).toEqual({
      kind: 'clock',
      at: AT,
      zones: [
        { label: 'New York', timeZone: 'America/New_York' },
        { label: 'Tokyo, Japan', timeZone: 'Asia/Tokyo' },
      ],
    });
    expect(readCardDisplay(card)).toEqual(card);
  });

  it('names the town on the card and the whole address in the text, as weather does', async () => {
    stop = {
      name: 'Portland, Multnomah County, Oregon, United States',
      timeZone: 'America/Los_Angeles',
      address: { city: 'Portland', state: 'Oregon', country: 'United States' },
    };
    const r = await now({ place: 'Portland' });
    expect(r.output).toMatch(/^Portland, Multnomah County, Oregon, United States: /);
    expect((r.card as ClockCard).zones[1].label).toBe('Portland, Oregon, United States');
  });

  it.each([
    ['Kolkata, India', 'Asia/Kolkata', 'Thursday, December 24, 2026, 6:11 AM', '10.5 hours ahead of the user'],
    ['Kathmandu, Nepal', 'Asia/Kathmandu', 'Thursday, December 24, 2026, 6:26 AM', '10.75 hours ahead of the user'],
    ['Halifax, Canada', 'America/Halifax', 'Wednesday, December 23, 2026, 8:41 PM', '1 hour ahead of the user'],
    ['Chicago, USA', 'America/Chicago', 'Wednesday, December 23, 2026, 6:41 PM', '1 hour behind the user'],
    ['Honolulu, USA', 'Pacific/Honolulu', 'Wednesday, December 23, 2026, 2:41 PM', '5 hours behind the user'],
    ['Toronto, Canada', 'America/Toronto', 'Wednesday, December 23, 2026, 7:41 PM', 'the same time as the user'],
  ])('words the difference for %s', async (name, timeZone, time, apart) => {
    expect((await timeAt(name, timeZone)).output).toBe(`${name}: ${time} (${timeZone}), ${apart}.`);
  });

  it.each([
    ['2027-03-14T06:59:00Z', '5 hours'],
    ['2027-03-14T07:00:00Z', '4 hours'],
    ['2027-03-28T00:59:00Z', '4 hours'],
    ['2027-03-28T01:00:00Z', '5 hours'],
  ])('counts daylight saving time as it stands at %s', async (at, hours) => {
    vi.setSystemTime(new Date(at));
    expect((await timeAt('London, UK', 'Europe/London')).output).toContain(`(Europe/London), ${hours} ahead`);
  });

  it('reads the clock when the answers are in, not when it asked', async () => {
    const answered = globalThis.fetch;
    vi.stubGlobal('fetch', async (input: string | URL) => {
      if (String(input).includes('open-meteo')) vi.setSystemTime(AT + 60_000);
      return answered(input);
    });
    const r = await now({ place: 'Tokyo' });
    expect(r.output).toContain('9:42 AM');
    expect((r.card as ClockCard).at).toBe(AT + 60_000);
  });

  it('counts from UTC when the machine names no zone', async () => {
    vi.stubEnv('TZ', '');
    const r = await now({ place: 'Tokyo' });
    expect(r.output).toMatch(/, 9 hours ahead of the user\.$/);
    expect((r.card as ClockCard).zones[0]).toEqual({ label: 'UTC', timeZone: 'UTC' });
  });

  it("means the user's own location by the words weather does", async () => {
    stop = { name: 'unused', timeZone: 'America/New_York' };
    const r = await now({ place: 'here' });
    expect(r.output).toBe(
      'New York (from the quail config): Wednesday, December 23, 2026, 7:41 PM (America/New_York), the same time as the user.',
    );
  });
});

describe('now for a place it cannot time', () => {
  it('names a place the geocoder does not find', async () => {
    stop = undefined;
    await expect(now({ place: 'Nowhereville' })).rejects.toThrow('Couldn\'t find "Nowhereville" on the map.');
  });

  it.each([undefined, 9, 'Mars/Olympus', 'Etc/Unknown'])('refuses %j as a time zone', async (timeZone) => {
    await expect(timeAt('Tokyo, Japan', timeZone)).rejects.toThrow(
      "Couldn't get the time zone for Tokyo, Japan. Try a city nearby.",
    );
  });

  it('names the place when the reply is empty', async () => {
    vi.stubGlobal('fetch', async (input: string | URL) => {
      const url = new URL(String(input));
      return url.host === 'api.open-meteo.com' ? reply(null) : service(url);
    });
    await expect(now({ place: 'Tokyo' })).rejects.toThrow("Couldn't get the time zone for Tokyo, Japan.");
  });

  it('stops when the turn is stopped', async () => {
    const stopped = new AbortController();
    stopped.abort();
    vi.stubGlobal('fetch', async (_: unknown, init?: RequestInit) => init?.signal?.throwIfAborted());
    await expect(now({ place: 'Tokyo' }, { ...context(), signal: stopped.signal })).rejects.toThrow(/abort/i);
  });
});

describe('now for a place is as private as weather', () => {
  it('asks the same services, and sends them nothing weather does not', async () => {
    await now({ place: 'Tokyo' });
    const forNow = asked;
    asked = [];
    await run(weatherTool, { place: 'Tokyo' });
    const bare = (url: URL) => url.origin + url.pathname;
    // The user's own location is looked up once and kept, so only the first tool may ask for it.
    const forPlace = (urls: URL[]) => urls.filter((url) => url.searchParams.get('q') !== DEFAULT_LOCATION);
    expect(forPlace(forNow).map(bare)).toEqual(forPlace(asked).map(bare));
    expect(forPlace(forNow)[0].href).toBe(forPlace(asked)[0].href);
    expect([...forPlace(forNow)[1].searchParams]).toEqual([
      ['latitude', '35.68'],
      ['longitude', '139.76'],
      ['timezone', 'auto'],
    ]);
    for (const [key, value] of forPlace(forNow)[1].searchParams)
      expect(forPlace(asked)[1].searchParams.get(key)).toBe(value);
  });

  it('is approved as weather is: by the network setting, and always after a secret', () => {
    const states: Partial<ApprovalState>[] = [
      { autoApproveNetwork: true },
      { autoApproveNetwork: false },
      { autoApproveNetwork: true, egress: { read: 'read a secret' } },
      { autoApproveNetwork: true, recovered: true },
    ];
    const approval = (tool: ToolDef, args: Record<string, unknown>, of: Risk, over: Partial<ApprovalState>) =>
      approvalFor(tool, args, of, {
        rules: { allow: [], deny: [], ask: [] },
        cwd: '.',
        ctx: context(),
        auto: false,
        allowed: new Set(),
        egressOffline: true,
        recovered: false,
        ...over,
      } as ApprovalState);
    const place = { place: 'Tokyo' };
    expect(risk(place)).toBe('network');
    for (const state of states) {
      expect(approval(nowTool, place, risk(place), state)).toEqual(approval(weatherTool, place, 'network', state));
      expect(approval(nowTool, {}, risk({}), state)).toEqual({ ask: false });
    }
  });

  it('says what a session answer allows', () => {
    const labels = approvalChoices({ tool: { name: 'now' }, args: { place: 'Tokyo' } }).map((c) => c.label);
    expect(labels.join('\n')).toContain('time lookups');
  });

  it('keeps its risk and its label in a reopened conversation', () => {
    expect(replayedRisk(nowTool, { place: 'Tokyo' })).toBe('network');
    expect(replayedRisk(nowTool, { place: ' ' })).toBe('safe');
    expect(replayedRisk(nowTool, { place: null })).toBe('safe');
    expect(nowTool.label?.({ place: ' Tokyo ' } as never)).toBe('Tokyo');
    expect(nowTool.label?.({} as never)).toBe('');
  });
});

describe('the clock in another zone', () => {
  it('writes the time as the context block writes the user its own', () => {
    expect(timeIn('Asia/Tokyo', new Date(AT))).toBe('Thursday, December 24, 2026, 9:41 AM (Asia/Tokyo)');
  });

  it('counts hours ahead of the user, below zero when behind', () => {
    expect(hoursAhead('Asia/Kathmandu', new Date(AT))).toBe(10.75);
    expect(hoursAhead('America/Los_Angeles', new Date(AT))).toBe(-3);
    expect(hoursAhead('America/New_York', new Date(AT))).toBe(0);
  });

  it("is the machine's zone, or UTC when it names none", () => {
    expect(userTimeZone()).toBe('America/New_York');
    vi.stubEnv('TZ', '');
    expect(userTimeZone()).toBe('UTC');
  });
});
