import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DEFAULTS } from '../src/config';
import {
  buildWeatherHours,
  partHeading,
  partHours,
  WEATHER_PARTS,
  type WeatherPart,
  type WeatherReply,
} from '../src/interaction/weather';
import { WEATHER_CARD_LINE, weatherTool } from '../src/tools/location/weather';
import type { ToolResult } from '../src/tools/registry';
import { toolCtx } from './helpers';

/** The hours of a part of a day: which ones, what they are called, and how the weather tool asks for and gives them. */

type Hourly = NonNullable<WeatherReply['hourly']>;

const two = (n: number) => String(n).padStart(2, '0');

/**
 * Open-Meteo's hourly block for whole days, from the first one's midnight, with the hours already past. Each hour is
 * 30.4 degrees and its own number warmer, rains with a 6.4% chance an hour, and is day from 8 to 16.
 */
const hourlyFor = (...dates: string[]): Hourly => {
  const hours = dates.flatMap((date) => Array.from({ length: 24 }, (_, hour) => ({ date, hour })));
  return {
    time: hours.map(({ date, hour }) => `${date}T${two(hour)}:00`),
    temperature_2m: hours.map(({ hour }) => 30.4 + hour),
    weather_code: hours.map(({ hour }) => (hour === 11 ? 3 : 61)),
    precipitation_probability: hours.map(({ hour }) => Math.min(100, 6.4 * hour)),
    is_day: hours.map(({ hour }) => (hour >= 8 && hour <= 16 ? 1 : 0)),
  };
};

const TODAY = '2026-12-21';
const TOMORROW = '2026-12-22';
const BLOCK = hourlyFor(TODAY, TOMORROW);

/** The block with one hour's value in one of its lists changed. */
const withValue = (list: Exclude<keyof Hourly, 'time'>, at: number, value: unknown): Hourly => ({
  ...BLOCK,
  [list]: (BLOCK[list] as unknown[]).with(at, value) as never,
});

describe('the hours of a part of a day', () => {
  const CASES: [WeatherPart, number | undefined, number, number][] = [
    ['morning', undefined, 6, 12],
    ['afternoon', undefined, 12, 18],
    ['evening', undefined, 18, 24],
    ['night', undefined, 18, 24],
    ['rest', undefined, 0, 24],
    // The hours already past drop off, the current one stays.
    ['morning', 9, 9, 12],
    ['morning', 11, 11, 12],
    ['afternoon', 12, 12, 18],
    ['night', 23, 23, 24],
    ['rest', 0, 0, 24],
    ['rest', 23, 23, 24],
    // Before it begins, and once it is over, all of it.
    ['morning', 3, 6, 12],
    ['morning', 12, 6, 12],
    ['morning', 15, 6, 12],
  ];
  it.each(CASES)('%s, asked at %s, is %s to %s', (part, nowHour, from, to) => {
    expect(partHours(part, nowHour)).toEqual({ from, to });
  });
});

describe('the words over the tiles', () => {
  it.each([
    ['rest', 'Rest of today', 'Sat 26 Dec'],
    ['morning', 'This morning', 'Sat 26 Dec, morning'],
    ['afternoon', 'This afternoon', 'Sat 26 Dec, afternoon'],
    ['evening', 'This evening', 'Sat 26 Dec, evening'],
    ['night', 'Tonight', 'Sat 26 Dec, night'],
  ] as const)('%s is "%s" today and "%s" on another day', (part, today, other) => {
    expect(partHeading(part, true, 'Sat 26 Dec')).toBe(today);
    expect(partHeading(part, false, 'Sat 26 Dec')).toBe(other);
  });
});

describe('picking the hours from an Open-Meteo reply', () => {
  it('takes only the hours of the date, rounded, with day or night as a boolean', () => {
    expect(buildWeatherHours(BLOCK, { date: TOMORROW, part: 'morning' })).toEqual({
      date: TOMORROW,
      part: 'morning',
      list: [
        { hour: 6, temp: 36, code: 61, rain: 38, day: false },
        { hour: 7, temp: 37, code: 61, rain: 45, day: false },
        { hour: 8, temp: 38, code: 61, rain: 51, day: true },
        { hour: 9, temp: 39, code: 61, rain: 58, day: true },
        { hour: 10, temp: 40, code: 61, rain: 64, day: true },
        { hour: 11, temp: 41, code: 3, rain: 70, day: true },
      ],
    });
  });

  it('drops the hours already past', () => {
    const hours = buildWeatherHours(BLOCK, { date: TODAY, part: 'rest', nowHour: 21 });
    expect(hours?.date).toBe(TODAY);
    expect(hours?.list.map((h) => h.hour)).toEqual([21, 22, 23]);
  });

  it('gives all 24 hours for the rest of a day that has not begun', () => {
    expect(buildWeatherHours(BLOCK, { date: TOMORROW, part: 'rest' })?.list).toHaveLength(24);
  });

  it('leaves out a chance of rain the forecast does not give', () => {
    const hours = buildWeatherHours(withValue('precipitation_probability', 9, null), {
      date: TODAY,
      part: 'morning',
      nowHour: 9,
    });
    expect(hours?.list[0]).toEqual({ hour: 9, temp: 39, code: 61, day: true });
    expect(hours?.list[0]).not.toHaveProperty('rain');
    expect(hours?.list[1].rain).toBe(64);
  });

  const BROKEN: Record<string, unknown> = {
    'no hourly block': undefined,
    'an hourly block that is null': null,
    'no list of times': { ...BLOCK, time: undefined },
    'a list shorter than the times': { ...BLOCK, temperature_2m: BLOCK.temperature_2m.slice(1) },
    'no list of day and night': { ...BLOCK, is_day: undefined },
    'a temperature that is null': withValue('temperature_2m', 9, null),
    'a code that is null': withValue('weather_code', 9, null),
    'a chance of rain past 100': withValue('precipitation_probability', 9, 130),
    'an is_day that is neither 0 nor 1': withValue('is_day', 9, 2),
    'a time that is not one': { ...BLOCK, time: BLOCK.time.with(9, 'nine') },
    'an hour that comes twice': { ...BLOCK, time: BLOCK.time.with(10, `${TODAY}T09:00`) },
    'none of the hours of the date': hourlyFor(TOMORROW),
  };
  it.each(Object.entries(BROKEN))('gives nothing, not repaired hours, for %s', (_name, block) => {
    const want = { date: TODAY, part: 'morning' } as const;
    expect(buildWeatherHours(BLOCK, want)).toBeDefined();
    expect(buildWeatherHours(block as Hourly, want)).toBeUndefined();
  });
});

const PORTLAND = { lat: '45.52', lon: '-122.67', display_name: 'Portland, Oregon, United States' };

const daily = (dates: string[]) => ({
  time: dates,
  weather_code: dates.map(() => 61),
  temperature_2m_max: dates.map(() => 49.2),
  temperature_2m_min: dates.map(() => 41.6),
  precipitation_probability_max: dates.map(() => 80),
  sunrise: dates.map((date) => `${date}T07:50`),
  sunset: dates.map((date) => `${date}T16:31`),
});

/** Open-Meteo's reply for these days, without the hourly block it sends only when asked. */
const meteoReply = (dates: string[], utcOffsetHours: number) => ({
  timezone: 'Etc/Test',
  utc_offset_seconds: utcOffsetHours * 3600,
  current: {
    time: `${dates[0]}T09:15`,
    temperature_2m: 45.4,
    apparent_temperature: 40.6,
    weather_code: 61,
    wind_speed_10m: 8.7,
    precipitation: 0,
    relative_humidity_2m: 91,
    is_day: 1,
  },
  daily: daily(dates),
});

/** 9:15 on Monday morning in Portland. */
const AT = Date.UTC(2026, 11, 21, 17, 15);

describe('the weather tool asked about a part of a day', () => {
  let asked: URL[] = [];
  let forecast: Record<string, unknown>;

  /** What the tool gives for `args`, for a reader in the United States. */
  const run = async (args: Record<string, unknown>) =>
    (await weatherTool.run(
      args as never,
      toolCtx('.', { ...structuredClone(DEFAULTS), location: 'Portland, Oregon' }),
    )) as ToolResult;
  /** The hour lines of the text, with the line over them. */
  const hourLines = (output: string) => {
    const lines = output.split('\n');
    const over = lines.findIndex((line) => line.endsWith(', hour by hour:'));
    return over < 0 ? [] : lines.slice(over, lines.indexOf(WEATHER_CARD_LINE));
  };

  beforeEach(() => {
    asked = [];
    forecast = { ...meteoReply([TODAY], -8), hourly: hourlyFor(TODAY) };
    vi.useFakeTimers({ toFake: ['Date'], now: AT });
    vi.stubEnv('TZ', 'America/New_York');
    vi.spyOn(Intl.NumberFormat.prototype, 'resolvedOptions').mockReturnValue({ locale: 'en-US' } as never);
    vi.stubGlobal('fetch', async (input: string | URL) => {
      const url = new URL(String(input));
      if (url.host === 'nominatim.openstreetmap.org') return Response.json([PORTLAND]);
      if (url.host !== 'api.open-meteo.com') return new Response('unavailable', { status: 503 });
      asked.push(url);
      const { hourly, ...rest } = forecast;
      return Response.json(url.searchParams.has('hourly') ? { ...rest, hourly } : rest);
    });
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('asks for no hours, and gives none, when the question names no part', async () => {
    const result = await run({});
    expect(asked).toHaveLength(1);
    expect([...asked[0].searchParams.keys()]).toEqual([
      'latitude',
      'longitude',
      'timezone',
      'forecast_days',
      'current',
      'daily',
      'temperature_unit',
      'wind_speed_unit',
      'precipitation_unit',
    ]);
    expect(result.weather).toBeDefined();
    expect(result.weather).not.toHaveProperty('hours');
    expect(hourLines(result.output)).toEqual([]);
    expect(result.output.split('\n')).toHaveLength(4);
  });

  it('gives the hours left of this morning, on the card and in the text', async () => {
    const result = await run({ part: 'morning' });
    expect(asked[0].searchParams.get('hourly')).toBe('temperature_2m,weather_code,precipitation_probability,is_day');
    expect(asked[0].searchParams.get('forecast_days')).toBe('1');
    expect(result.weather?.hours).toEqual({
      date: TODAY,
      part: 'morning',
      list: [
        { hour: 9, temp: 39, code: 61, rain: 58, day: true },
        { hour: 10, temp: 40, code: 61, rain: 64, day: true },
        { hour: 11, temp: 41, code: 3, rain: 70, day: true },
      ],
    });
    const lines = result.output.split('\n');
    const [over, ...hours] = hourLines(result.output);
    // The hours follow the day's own line and are named after it.
    expect(over).toBe(`${lines[2].split(':')[0]}, hour by hour:`);
    expect(lines[3]).toBe(over);
    expect(hours).toEqual([
      '09:00: light rain, 39°F, rain chance 58%',
      '10:00: light rain, 40°F, rain chance 64%',
      '11:00: overcast, 41°F, rain chance 70%',
    ]);
    expect(lines.at(-1)).toBe(WEATHER_CARD_LINE);
  });

  it('gives the whole morning once it is over', async () => {
    vi.setSystemTime(Date.UTC(2026, 11, 21, 23, 0));
    const result = await run({ part: 'morning' });
    expect(result.weather?.hours?.list.map((h) => h.hour)).toEqual([6, 7, 8, 9, 10, 11]);
  });

  it('gives the part of the last of the days asked for, from its start', async () => {
    forecast = { ...meteoReply([TODAY, TOMORROW], -8), hourly: hourlyFor(TODAY, TOMORROW) };
    const result = await run({ days: 2, part: 'morning' });
    expect(asked[0].searchParams.get('forecast_days')).toBe('2');
    expect(result.weather?.days).toHaveLength(2);
    expect(result.weather?.hours?.date).toBe(TOMORROW);
    expect(result.weather?.hours?.list.map((h) => h.hour)).toEqual([6, 7, 8, 9, 10, 11]);
    expect(hourLines(result.output)[0]).toBe(`${result.output.split('\n')[3].split(':')[0]}, hour by hour:`);
  });

  it("goes by the place's own hour and date, not this machine's", async () => {
    // 9:41 on Thursday morning in Tokyo, still Wednesday evening in New York, where this machine is.
    vi.setSystemTime(Date.UTC(2026, 11, 24, 0, 41));
    expect(new Date().getDate()).toBe(23);
    forecast = { ...meteoReply(['2026-12-24'], 9), hourly: hourlyFor('2026-12-24') };
    const { weather } = await run({ place: 'Tokyo', part: 'rest' });
    expect(weather?.hours?.date).toBe('2026-12-24');
    expect(weather?.hours?.list[0].hour).toBe(9);
    expect(weather?.hours?.list).toHaveLength(15);
  });

  it('says no chance of rain for an hour Open-Meteo gives none for', async () => {
    const hourly = hourlyFor(TODAY);
    hourly.precipitation_probability[9] = null;
    forecast = { ...forecast, hourly };
    const result = await run({ part: 'morning' });
    expect(hourLines(result.output)[1]).toBe('09:00: light rain, 39°F');
  });

  it.each([
    ['has no hourly block', { hourly: undefined }],
    ['has a broken one', { hourly: { ...hourlyFor(TODAY), temperature_2m: [] } }],
    ["leaves out the place's offset", { utc_offset_seconds: undefined }],
  ])('gives the card and the text as before when the reply %s', async (_name, changed) => {
    forecast = { ...forecast, ...changed };
    const result = await run({ part: 'morning' });
    expect(result).toEqual(await run({}));
    expect(result.weather).not.toHaveProperty('hours');
  });

  it('names the part on the tool row', () => {
    const label = (args: Record<string, unknown>) => weatherTool.label?.(args as never);
    expect(WEATHER_PARTS.map((part) => label({ part }))).toEqual([
      'here · rest of today',
      'here · this morning',
      'here · this afternoon',
      'here · this evening',
      'here · tonight',
    ]);
    expect(label({ place: 'Leeds', days: 1, part: 'night' })).toBe('Leeds · tonight');
    expect(label({ days: 2, part: 'morning' })).toBe('here · tomorrow morning');
    expect(label({ days: 2, part: 'rest' })).toBe('here · tomorrow');
    expect(label({ days: 4, part: 'morning' })).toBe('here · morning in 3 days');
    expect(label({ days: 4, part: 'rest' })).toBe('here · in 3 days');
  });
});
