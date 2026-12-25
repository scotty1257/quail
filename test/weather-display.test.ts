import { describe, expect, it } from 'vitest';
import { agentEventSchema } from '../src/engine/protocol/events';
import {
  buildWeatherDisplay,
  readWeatherDisplay,
  WEATHER_MAX_DAYS,
  type WeatherDisplay,
  type WeatherHours,
  type WeatherReply,
  weatherKind,
} from '../src/interaction/weather';

const day = { date: '2026-12-21', code: 61, hi: 49, lo: 42, rain: 80, sunrise: '07:50', sunset: '16:31' };
const now = { temp: 45, feels: 41, code: 61, wind: 9, day: true };
const AT = Date.UTC(2026, 11, 21, 17, 14);
const one: WeatherDisplay = { kind: 'weather', place: 'Portland, Oregon', imperial: true, at: AT, now, days: [day] };

/** A tool_end event carrying `weather`, as the hub would frame it. */
const toolEnd = (weather: unknown) => ({
  type: 'tool_end',
  id: 'c1',
  name: 'weather',
  label: 'here',
  ms: 12,
  result: { output: 'text', summary: 'light rain, 45°F', weather },
});

const hour = { hour: 9, temp: 42, code: 61, rain: 60, day: true };
/** The forecast with these hours, or with this morning's one when none are given. */
const withHours = (hours: Record<string, unknown> = {}) => ({
  ...one,
  hours: { date: day.date, part: 'morning', list: [hour], ...hours },
});
const wholeDay = Array.from({ length: 24 }, (_, i) => ({ ...hour, hour: i }));

const week = Array.from({ length: WEATHER_MAX_DAYS }, (_, i) => ({ ...day, date: `2026-12-${21 + i}` }));

describe('reading a weather value', () => {
  const VALID: Record<string, unknown> = {
    'one day with the weather now': one,
    'a forecast without the weather now': { ...one, now: undefined },
    'a whole week': { ...one, days: week },
    'metric units': { ...one, imperial: false },
    'below freezing and at the extremes': {
      ...one,
      now: { temp: -200, feels: 200, code: 99, wind: 500, day: false },
      days: [{ ...day, hi: 200, lo: -200, rain: 0, code: 0, sunset: '00:00' }],
    },
    'a fraction of a degree and a percent': { ...one, days: [{ ...day, hi: 48.5, rain: 12.5 }] },
    'midnight and the last minute': { ...one, days: [{ ...day, sunset: '23:59' }] },
    'a forecast saved without its sunrise': { ...one, days: [{ ...day, sunrise: undefined }] },
    'a day without a chance of rain': { ...one, days: [{ ...day, rain: undefined }] },
    'a leap day': { ...one, days: [{ ...day, date: '2028-02-29' }] },
    'an empty place': { ...one, place: '' },
    'a place of 40 emoji': { ...one, place: '😀'.repeat(40) },
    'a place written right to left': { ...one, place: 'القدس' },
    'fetched at the epoch': { ...one, at: 0 },
    'one hour of today': withHours(),
    'several hours, with a gap between them': withHours({ list: [hour, { ...hour, hour: 11 }] }),
    'a whole day of hours': withHours({ part: 'rest', list: wholeDay }),
    'hours of a later day': { ...withHours({ date: '2026-12-23', part: 'night' }), days: week },
    'an hour without a chance of rain': withHours({ list: [{ ...hour, rain: undefined }] }),
    'hours left out': { ...one, hours: undefined },
  };

  const INVALID: Record<string, unknown> = {
    'not an object': 'weather',
    null: null,
    'another kind': { ...one, kind: 'map' },
    'no kind': { ...one, kind: undefined },
    'an unknown key': { ...one, icon: 'https://example.com/rain.png' },
    'an unknown key in now': { ...one, now: { ...now, humidity: 80 } },
    'an unknown key in a day': { ...one, days: [{ ...day, moonrise: '07:50' }] },
    'no days': { ...one, days: [] },
    'more than a week': { ...one, days: [...week, { ...day, date: '2026-12-28' }] },
    'days that are not a list': { ...one, days: day },
    'no place': { ...one, place: undefined },
    'a place over the cap': { ...one, place: 'x'.repeat(81) },
    'a place of 41 emoji': { ...one, place: '😀'.repeat(41) },
    'a place with a line break': { ...one, place: 'Portland\nOregon' },
    'a place with a control character': { ...one, place: 'Portland\u001b[31m' },
    'a place with a bidi override': { ...one, place: 'a\u202eb' },
    'units that are not a boolean': { ...one, imperial: 'yes' },
    'a negative time': { ...one, at: -1 },
    'a time with a fraction': { ...one, at: 1.5 },
    'a time that is not a number': { ...one, at: '2026-12-21' },
    'a temperature that is too hot': { ...one, now: { ...now, temp: 201 } },
    'a temperature that is not finite': { ...one, now: { ...now, feels: Number.NaN } },
    'a temperature that is a string': { ...one, now: { ...now, temp: '45' } },
    'a negative wind': { ...one, now: { ...now, wind: -1 } },
    'a gale past any there is': { ...one, now: { ...now, wind: 501 } },
    'a code with a fraction': { ...one, now: { ...now, code: 61.5 } },
    'a code past 99': { ...one, days: [{ ...day, code: 100 }] },
    'a negative code': { ...one, days: [{ ...day, code: -1 }] },
    'day or night as a number': { ...one, now: { ...now, day: 1 } },
    'now missing its wind': { ...one, now: { temp: 45, feels: 41, code: 61, day: true } },
    'a high too cold': { ...one, days: [{ ...day, hi: -201 }] },
    'a chance of rain that is null': { ...one, days: [{ ...day, rain: null }] },
    'a chance of rain over 100': { ...one, days: [{ ...day, rain: 101 }] },
    'a negative chance of rain': { ...one, days: [{ ...day, rain: -5 }] },
    'a day with no date': { ...one, days: [{ ...day, date: undefined }] },
    'a date with a time': { ...one, days: [{ ...day, date: '2026-12-21T00:00' }] },
    'a date that is not a day': { ...one, days: [{ ...day, date: '2026-02-30' }] },
    'a thirteenth month': { ...one, days: [{ ...day, date: '2026-13-01' }] },
    'a sunrise with seconds': { ...one, days: [{ ...day, sunrise: '07:50:00' }] },
    'a sunset with seconds': { ...one, days: [{ ...day, sunset: '16:31:00' }] },
    'a sunset at 24:00': { ...one, days: [{ ...day, sunset: '24:00' }] },
    'a sunset at minute 60': { ...one, days: [{ ...day, sunset: '16:60' }] },
    'a sunset as a whole timestamp': { ...one, days: [{ ...day, sunset: '2026-12-21T16:31' }] },
    'hours that are null': { ...one, hours: null },
    'hours that are a list': { ...one, hours: [hour] },
    'an unknown key in the hours': withHours({ heading: 'This morning' }),
    'an unknown key in an hour': withHours({ list: [{ ...hour, wind: 9 }] }),
    'an unknown part of the day': withHours({ part: 'noon' }),
    'hours of no part': withHours({ part: undefined }),
    'no hours in the list': withHours({ list: [] }),
    'more hours than a day has': withHours({ list: [...wholeDay, { ...hour, hour: 24 }] }),
    'hours that are not a list': withHours({ list: hour }),
    'hour 24': withHours({ list: [{ ...hour, hour: 24 }] }),
    'hour -1': withHours({ list: [{ ...hour, hour: -1 }] }),
    'an hour with a fraction': withHours({ list: [{ ...hour, hour: 1.5 }] }),
    'hours out of order': withHours({ list: [{ ...hour, hour: 10 }, hour] }),
    'an hour twice': withHours({ list: [hour, hour] }),
    'hours of a day the card does not have': withHours({ date: '2026-12-22' }),
    'hours of no day': withHours({ date: undefined }),
    'an hour with day or night as a number': withHours({ list: [{ ...hour, day: 1 }] }),
    'an hour with a chance of rain over 100': withHours({ list: [{ ...hour, rain: 101 }] }),
    'an hour with a chance of rain that is null': withHours({ list: [{ ...hour, rain: null }] }),
    'an hour too hot': withHours({ list: [{ ...hour, temp: 201 }] }),
    'an hour with a code past 99': withHours({ list: [{ ...hour, code: 100 }] }),
  };

  it.each(Object.entries(VALID))('accepts %s, and so does the hub frame', (_name, value) => {
    const read = readWeatherDisplay(value);
    const { now: shown, ...rest } = value as WeatherDisplay;
    expect(read).toEqual(shown === undefined ? rest : value);
    expect(agentEventSchema.safeParse(toolEnd(value)).success).toBe(true);
  });

  it.each(Object.entries(INVALID))('refuses %s, and so does the hub frame', (_name, value) => {
    expect(readWeatherDisplay(value)).toBeUndefined();
    expect(agentEventSchema.safeParse(toolEnd(value)).success).toBe(false);
  });

  it('returns a copy, so nothing a frame carried is shared with the transcript', () => {
    const value = structuredClone(one);
    const read = readWeatherDisplay(value);
    expect(read).not.toBe(value);
    expect(read?.now).not.toBe(value.now);
    expect(read?.days).not.toBe(value.days);
    expect(read?.days[0]).not.toBe(value.days[0]);
  });

  it('returns a copy of the hours too', () => {
    const value = withHours();
    const read = readWeatherDisplay(value);
    expect(read?.hours).toEqual(value.hours);
    expect(read?.hours).not.toBe(value.hours);
    expect(read?.hours?.list[0]).not.toBe(hour);
  });

  it('lets a tool result without a forecast through the hub frame as before', () => {
    expect(agentEventSchema.safeParse(toolEnd(undefined)).success).toBe(true);
  });
});

/** A full Open-Meteo reply for Portland, two days, as the weather tool asks for it. */
const REPLY: WeatherReply = {
  current: {
    temperature_2m: 45.4,
    apparent_temperature: 40.6,
    weather_code: 61,
    wind_speed_10m: 8.7,
    is_day: 1,
  },
  daily: {
    time: ['2026-12-21', '2026-12-22'],
    weather_code: [61, 2],
    temperature_2m_max: [49.2, 52.5],
    temperature_2m_min: [41.6, 38.4],
    precipitation_probability_max: [80, 20],
    sunrise: ['2026-12-21T07:50', '2026-12-22T07:51'],
    sunset: ['2026-12-21T16:31', '2026-12-22T16:32'],
  },
};

describe('building a weather value from an Open-Meteo reply', () => {
  it('rounds to whole degrees, reads day or night, and keeps the sunrise and sunset as HH:MM', () => {
    expect(buildWeatherDisplay({ place: 'Portland, Oregon', reply: REPLY, imperial: true, at: AT })).toEqual({
      kind: 'weather',
      place: 'Portland, Oregon',
      imperial: true,
      at: AT,
      now: { temp: 45, feels: 41, code: 61, wind: 9, day: true },
      days: [
        { date: '2026-12-21', code: 61, hi: 49, lo: 42, rain: 80, sunrise: '07:50', sunset: '16:31' },
        { date: '2026-12-22', code: 2, hi: 53, lo: 38, rain: 20, sunrise: '07:51', sunset: '16:32' },
      ],
    });
  });

  it('carries the hours it is given, and has no hours otherwise', () => {
    const input = { place: 'x', reply: REPLY, imperial: true, at: AT };
    const hours: WeatherHours = { date: '2026-12-22', part: 'morning', list: [hour] };
    expect(buildWeatherDisplay({ ...input, hours })?.hours).toEqual(hours);
    expect(buildWeatherDisplay(input)).not.toHaveProperty('hours');
  });

  it('reads night from is_day 0', () => {
    const night = { ...REPLY, current: { ...REPLY.current, is_day: 0 } } as WeatherReply;
    expect(buildWeatherDisplay({ place: 'x', reply: night, imperial: false, at: AT })?.now?.day).toBe(false);
  });

  it('makes the place a plain label of one line', () => {
    const built = buildWeatherDisplay({ place: `Port\nland ${'y'.repeat(100)}`, reply: REPLY, imperial: true, at: AT });
    expect(built?.place).toMatch(/^Port land y+…$/);
    expect(built?.place.length).toBe(80);
  });

  it('gives a forecast with no weather now when the reply has no current block', () => {
    const built = buildWeatherDisplay({ place: 'x', reply: { daily: REPLY.daily }, imperial: true, at: AT });
    expect(built).toBeDefined();
    expect(built).not.toHaveProperty('now');
  });

  it('leaves out a chance of rain the forecast does not give, as the text the model reads does (#374)', () => {
    const daily = { ...REPLY.daily, precipitation_probability_max: [null, 20] } as WeatherReply['daily'];
    const built = buildWeatherDisplay({ place: 'x', reply: { ...REPLY, daily }, imperial: true, at: AT });
    expect(built?.days[0]).not.toHaveProperty('rain');
    expect(built?.days[1].rain).toBe(20);
  });

  const BROKEN: Record<string, WeatherReply> = {
    'no daily block': { current: REPLY.current },
    'no days at all': { ...REPLY, daily: { ...(REPLY.daily as NonNullable<WeatherReply['daily']>), time: [] } },
    'a list shorter than the days': {
      ...REPLY,
      daily: { ...(REPLY.daily as NonNullable<WeatherReply['daily']>), temperature_2m_max: [49.2] },
    },
    'a sunset that is not a time': {
      ...REPLY,
      daily: { ...(REPLY.daily as NonNullable<WeatherReply['daily']>), sunset: ['soon', 'later'] },
    },
    'a current block without is_day': {
      ...REPLY,
      current: { ...REPLY.current, is_day: undefined } as unknown as WeatherReply['current'],
    },
    'a temperature that is not a number': {
      ...REPLY,
      current: { ...REPLY.current, temperature_2m: null } as unknown as WeatherReply['current'],
    },
    'more than a week of days': {
      ...REPLY,
      daily: {
        time: Array.from({ length: 8 }, (_, i) => `2026-12-${21 + i}`),
        weather_code: Array(8).fill(0),
        temperature_2m_max: Array(8).fill(50),
        temperature_2m_min: Array(8).fill(40),
        precipitation_probability_max: Array(8).fill(0),
        sunset: Array.from({ length: 8 }, (_, i) => `2026-12-${21 + i}T16:30`),
      },
    },
  };

  it.each(Object.entries(BROKEN))('gives nothing, not a repaired forecast, for a reply with %s', (_name, reply) => {
    expect(buildWeatherDisplay({ place: 'x', reply, imperial: true, at: AT })).toBeUndefined();
  });
});

describe('the kind of weather a code shows', () => {
  const CASES: [number, boolean, string][] = [
    [0, true, 'clear'],
    [1, true, 'clear'],
    [0, false, 'night'],
    [1, false, 'night'],
    [2, true, 'partly'],
    [2, false, 'night'],
    [3, true, 'cloudy'],
    [3, false, 'cloudy'],
    [45, true, 'fog'],
    [48, false, 'fog'],
    [51, true, 'rain'],
    [57, true, 'rain'],
    [61, true, 'rain'],
    [67, false, 'rain'],
    [80, true, 'rain'],
    [82, true, 'rain'],
    [71, true, 'snow'],
    [77, true, 'snow'],
    [85, true, 'snow'],
    [86, false, 'snow'],
    [95, true, 'storm'],
    [96, true, 'storm'],
    [99, false, 'storm'],
    [4, true, 'cloudy'],
    [50, true, 'cloudy'],
    [70, true, 'cloudy'],
    [90, true, 'cloudy'],
    [1.5, true, 'cloudy'],
  ];
  it.each(CASES)('code %s (day %s) is %s', (code, isDay, kind) => {
    expect(weatherKind(code, isDay)).toBe(kind);
  });
});
