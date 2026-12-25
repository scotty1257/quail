/**
 * The forecast a weather result carries beside its text, for the weather card the clients draw under the tool row (the
 * page's pixel scene and day rows, the terminal's half-block icon). Like a map (src/interaction/map.ts) it is for the
 * people reading the transcript, never for the model: the text is all the model sees, so the request and the cached
 * prefix are the same bytes with or without it (src/agent/request.ts).
 *
 * Front-end-neutral and dependency-free, because the page imports it: the hub frame's zod schema
 * (src/engine/protocol/events.ts) restates these rules and test/weather-display.test.ts holds the two to the same
 * cases.
 */

import { isPlainLine, plainLabel } from './plainline';

/** The most days one card shows: the most the weather tool asks Open-Meteo for. */
export const WEATHER_MAX_DAYS = 7;
/** The longest place label, in UTF-16 units, as a map label is measured (MAP_MAX_LABEL). */
export const WEATHER_MAX_LABEL = 80;
/** The largest temperature either way, in °C or °F: past anything on Earth, so a garbled reply has no card. */
export const WEATHER_MAX_TEMP = 200;
/** The fastest wind, in km/h or mph: past the strongest gust recorded. */
export const WEATHER_MAX_WIND = 500;
/** The highest WMO weather code there is. */
export const WEATHER_MAX_CODE = 99;
/** The most hours one card shows: a whole day of them. */
export const WEATHER_MAX_HOURS = 24;

/** The parts of a day a forecast can be asked for by the hour. `rest` is what is left of the day. */
export const WEATHER_PARTS = ['rest', 'morning', 'afternoon', 'evening', 'night'] as const;
export type WeatherPart = (typeof WEATHER_PARTS)[number];

/** What the weather now is like at the place. `day` is Open-Meteo's `is_day`: false between sunset and sunrise. */
export interface WeatherNow {
  temp: number;
  feels: number;
  /** A WMO weather code, a whole number from 0 to WEATHER_MAX_CODE. */
  code: number;
  wind: number;
  day: boolean;
}

/**
 * One day of the forecast. `date` is YYYY-MM-DD, `sunrise` and `sunset` HH:MM, all in the place's own time, as
 * Open-Meteo gives them with `timezone=auto`. A forecast saved before 1.21 has no `sunrise`. `rain` is the day's highest
 * chance of rain or snow, in percent, left out when the forecast doesn't give one.
 */
export interface WeatherDay {
  date: string;
  code: number;
  hi: number;
  lo: number;
  rain?: number;
  sunrise?: string;
  sunset: string;
}

/**
 * One hour of the forecast. `hour` is 0 to 23 in the place's own time, `day` is Open-Meteo's `is_day` for it, and
 * `rain` is the chance of rain or snow in percent, left out when the forecast doesn't give one.
 */
export interface WeatherHour {
  hour: number;
  temp: number;
  code: number;
  rain?: number;
  day: boolean;
}

/**
 * The hours of a part of one day. `list` holds the hours to show, 1 to WEATHER_MAX_HOURS of them in order: the tool
 * leaves out those already past when the forecast was fetched, so a client draws them all.
 */
export interface WeatherHours {
  date: string;
  part: WeatherPart;
  list: WeatherHour[];
}

/**
 * What a weather result shows on a card. `place` is a plain one-line label (isPlainLine), `imperial` says the numbers
 * are °F and mph rather than °C and km/h, `at` is when the forecast was fetched (ms since 1970, so a reopened
 * conversation can say how old it is), `now` is the weather at that moment when Open-Meteo gave it, and `days` runs
 * from today, 1 to WEATHER_MAX_DAYS of them. `hours` is there only when the question was about part of a day, and is of
 * one of `days`; a forecast saved before 1.26 has none.
 */
export interface WeatherDisplay {
  kind: 'weather';
  place: string;
  imperial: boolean;
  at: number;
  now?: WeatherNow;
  days: WeatherDay[];
  hours?: WeatherHours;
}

/** What a card draws for a code: the scene, the day row's icon and the terminal's icon all choose by it. */
export type WeatherKind = 'clear' | 'night' | 'partly' | 'cloudy' | 'fog' | 'rain' | 'snow' | 'storm';
/** Every kind, in a fixed order, for a front end or a test that walks them all. */
export const WEATHER_KINDS: readonly WeatherKind[] = [
  'clear',
  'night',
  'partly',
  'cloudy',
  'fog',
  'rain',
  'snow',
  'storm',
];

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const onlyKeys = (v: Record<string, unknown>, allowed: readonly string[]) =>
  Object.keys(v).every((k) => allowed.includes(k));
const inRange = (v: unknown, min: number, max: number): v is number =>
  typeof v === 'number' && Number.isFinite(v) && v >= min && v <= max;
const isTemp = (v: unknown): v is number => inRange(v, -WEATHER_MAX_TEMP, WEATHER_MAX_TEMP);
const isCode = (v: unknown): v is number => Number.isInteger(v) && inRange(v, 0, WEATHER_MAX_CODE);

const DATE = /^(\d{4})-(\d{2})-(\d{2})$/;
/** A sunrise or sunset: HH:MM on a 24-hour clock, 00:00 to 23:59. */
export const SUN_TIME_PATTERN = /^(?:[01]\d|2[0-3]):[0-5]\d$/;

/** Whether text is a real calendar day written YYYY-MM-DD: 2026-02-30 and 2026-13-01 are not. */
export function isWeatherDate(v: unknown): v is string {
  const m = typeof v === 'string' ? DATE.exec(v) : null;
  if (!m) return false;
  const [year, month, date] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const d = new Date(Date.UTC(year, month - 1, date));
  return d.getUTCFullYear() === year && d.getUTCMonth() === month - 1 && d.getUTCDate() === date;
}

const NOW_KEYS = ['temp', 'feels', 'code', 'wind', 'day'] as const;
const DAY_KEYS = ['date', 'code', 'hi', 'lo', 'rain', 'sunrise', 'sunset'] as const;
const HOURS_KEYS = ['date', 'part', 'list'] as const;
const HOUR_KEYS = ['hour', 'temp', 'code', 'rain', 'day'] as const;

const isSunTime = (v: unknown): v is string => typeof v === 'string' && SUN_TIME_PATTERN.test(v);

function readNow(v: unknown): WeatherNow | undefined {
  if (!isRecord(v) || !onlyKeys(v, NOW_KEYS)) return undefined;
  const { temp, feels, code, wind, day } = v;
  if (!isTemp(temp) || !isTemp(feels) || !isCode(code) || !inRange(wind, 0, WEATHER_MAX_WIND)) return undefined;
  return typeof day === 'boolean' ? { temp, feels, code, wind, day } : undefined;
}

function readDay(v: unknown): WeatherDay | undefined {
  if (!isRecord(v) || !onlyKeys(v, DAY_KEYS)) return undefined;
  const { date, code, hi, lo, rain, sunrise, sunset } = v;
  if (!isWeatherDate(date) || !isCode(code) || !isTemp(hi) || !isTemp(lo)) return undefined;
  if (rain !== undefined && !inRange(rain, 0, 100)) return undefined;
  if (!isSunTime(sunset) || (sunrise !== undefined && !isSunTime(sunrise))) return undefined;
  return {
    date,
    code,
    hi,
    lo,
    ...(rain === undefined ? {} : { rain }),
    ...(sunrise === undefined ? {} : { sunrise }),
    sunset,
  };
}

/** Whether each hour comes after the one before it, so none is drawn twice or out of its place. */
export const hoursInOrder = (list: readonly { hour: number }[]): boolean =>
  list.every((one, i) => i === 0 || one.hour > list[i - 1].hour);

const isPart = (v: unknown): v is WeatherPart => (WEATHER_PARTS as readonly unknown[]).includes(v);

function readHour(v: unknown): WeatherHour | undefined {
  if (!isRecord(v) || !onlyKeys(v, HOUR_KEYS)) return undefined;
  const { hour, temp, code, rain, day } = v;
  if (!Number.isInteger(hour) || !inRange(hour, 0, 23) || !isTemp(temp) || !isCode(code)) return undefined;
  if (rain !== undefined && !inRange(rain, 0, 100)) return undefined;
  return typeof day === 'boolean' ? { hour, temp, code, ...(rain === undefined ? {} : { rain }), day } : undefined;
}

function readHours(v: unknown): WeatherHours | undefined {
  if (!isRecord(v) || !onlyKeys(v, HOURS_KEYS)) return undefined;
  const { date, part } = v;
  if (!isWeatherDate(date) || !isPart(part)) return undefined;
  if (!Array.isArray(v.list) || v.list.length < 1 || v.list.length > WEATHER_MAX_HOURS) return undefined;
  const list: WeatherHour[] = [];
  for (const item of v.list) {
    const one = readHour(item);
    if (!one) return undefined;
    list.push(one);
  }
  return hoursInOrder(list) ? { date, part, list } : undefined;
}

/**
 * The forecast a frame, a saved message or a tool result carries, as a fresh copy, or undefined when any part of it is
 * not exactly a WeatherDisplay. It fails closed, as readMapDisplay does: an unknown key, a number out of range, a date
 * or time that is not one, a place with a control character, no days or more than a week of them, or hours out of order
 * or of a day the card doesn't have means no card at all, never a repaired one, because the clients draw what this
 * returns.
 */
export function readWeatherDisplay(value: unknown): WeatherDisplay | undefined {
  if (!isRecord(value) || value.kind !== 'weather') return undefined;
  if (!onlyKeys(value, ['kind', 'place', 'imperial', 'at', 'now', 'days', 'hours'])) return undefined;
  const { place, imperial, at } = value;
  if (!isPlainLine(place, WEATHER_MAX_LABEL) || typeof imperial !== 'boolean') return undefined;
  if (typeof at !== 'number' || !Number.isSafeInteger(at) || at < 0) return undefined;
  if (!Array.isArray(value.days) || value.days.length < 1 || value.days.length > WEATHER_MAX_DAYS) return undefined;
  const days: WeatherDay[] = [];
  for (const item of value.days) {
    const one = readDay(item);
    if (!one) return undefined;
    days.push(one);
  }
  const weather: WeatherDisplay = { kind: 'weather', place, imperial, at, days };
  if (value.now !== undefined) {
    const now = readNow(value.now);
    if (!now) return undefined;
    weather.now = now;
  }
  if (value.hours !== undefined) {
    const hours = readHours(value.hours);
    if (!hours || !days.some((one) => one.date === hours.date)) return undefined;
    weather.hours = hours;
  }
  return weather;
}

/**
 * The parts of Open-Meteo's forecast reply a card is built from (src/tools/location/weather.ts asks for them). Written
 * here rather than imported, so the page can import this file without the tools.
 */
export interface WeatherReply {
  current?: {
    temperature_2m: number;
    apparent_temperature: number;
    weather_code: number;
    wind_speed_10m: number;
    is_day: number;
  };
  daily?: {
    time: string[];
    weather_code: number[];
    temperature_2m_max: number[];
    temperature_2m_min: number[];
    /** Open-Meteo sends null for a day it has no chance for. */
    precipitation_probability_max: (number | null)[];
    sunrise?: string[];
    sunset: string[];
  };
  /** Asked for only when the question is about part of a day: 24 hours a day from today's 00:00, the past ones too. */
  hourly?: {
    /** YYYY-MM-DDTHH:00, in the place's own time. */
    time: string[];
    temperature_2m: number[];
    weather_code: number[];
    /** Null for an hour Open-Meteo has no chance for. */
    precipitation_probability: (number | null)[];
    is_day: number[];
  };
}

/**
 * What the weather tool hands over: the place as it resolved it, Open-Meteo's reply, its units, the time and, for a
 * question about part of a day, its hours (buildWeatherHours).
 */
export interface WeatherInput {
  place: string;
  reply: WeatherReply;
  imperial: boolean;
  /** When the forecast was fetched, ms since 1970. */
  at: number;
  hours?: WeatherHours;
}

/** A number rounded to a whole one, or the value itself when it is not a number, so the reader refuses it. */
const whole = (v: unknown) => (typeof v === 'number' ? Math.round(v) : v);

/** The HH:MM of Open-Meteo's YYYY-MM-DDTHH:MM, or the value itself when it is not text, so the reader refuses it. */
const timeOf = (v: unknown) => (typeof v === 'string' ? v.slice(11) : v);

/** Open-Meteo's `is_day` as a boolean, or the value itself when it is neither 1 nor 0, so the reader refuses it. */
const dayOf = (v: unknown) => (v === 1 ? true : v === 0 ? false : v);

/** The first hour of each part of a day and the hour after its last, on the place's own 24-hour clock. */
const PART_HOURS: Record<WeatherPart, { from: number; to: number }> = {
  rest: { from: 0, to: 24 },
  morning: { from: 6, to: 12 },
  afternoon: { from: 12, to: 18 },
  evening: { from: 18, to: 24 },
  night: { from: 18, to: 24 },
};

/**
 * The first hour shown and the hour after the last. `nowHour` is given only when the period is today's: the hours
 * before it are left out, unless the whole period is over, which shows all of it rather than an empty card.
 */
export function partHours(part: WeatherPart, nowHour?: number): { from: number; to: number } {
  const { from, to } = PART_HOURS[part];
  const over = nowHour !== undefined && nowHour >= to;
  return { from: nowHour === undefined || over ? from : Math.max(from, nowHour), to };
}

/** The date and hour of one entry of Open-Meteo's `hourly.time`. */
const HOUR_TIME = /^(\d{4}-\d{2}-\d{2})T([01]\d|2[0-3]):00$/;

/**
 * The hours of one part of one day, rounded, or undefined when the hourly block is missing or broken: hours that can't
 * be read are left off the card and out of the text, never repaired. `want.nowHour` is as partHours takes it.
 */
export function buildWeatherHours(
  hourly: WeatherReply['hourly'],
  want: { date: string; part: WeatherPart; nowHour?: number },
): WeatherHours | undefined {
  if (!hourly || !Array.isArray(hourly.time)) return undefined;
  const { time, temperature_2m, weather_code, precipitation_probability, is_day } = hourly;
  const lists = [temperature_2m, weather_code, precipitation_probability, is_day];
  if (!lists.every((list) => Array.isArray(list) && list.length === time.length)) return undefined;
  const { from, to } = partHours(want.part, want.nowHour);
  const list: Record<keyof WeatherHour, unknown>[] = [];
  for (const [i, text] of time.entries()) {
    const at = HOUR_TIME.exec(text);
    if (!at) return undefined;
    const hour = Number(at[2]);
    if (at[1] !== want.date || hour < from || hour >= to) continue;
    list.push({
      hour,
      temp: whole(temperature_2m[i]),
      code: weather_code[i],
      rain: whole(precipitation_probability[i] ?? undefined),
      day: dayOf(is_day[i]),
    });
  }
  return readHours({ date: want.date, part: want.part, list });
}

/** What each part of today is called over its tiles. */
const TODAY_HEADING: Record<WeatherPart, string> = {
  rest: 'Rest of today',
  morning: 'This morning',
  afternoon: 'This afternoon',
  evening: 'This evening',
  night: 'Tonight',
};

/**
 * The words over the tiles. `day` is the date as the client writes it, named for any day but today and for a forecast
 * too old to say "this morning" of, for which a client passes `today` as false.
 */
export function partHeading(part: WeatherPart, today: boolean, day: string): string {
  if (today) return TODAY_HEADING[part];
  return part === 'rest' ? day : `${day}, ${part}`;
}

/**
 * The card for a weather result: temperatures and wind in whole numbers, the place as a plain label, each day's sunrise
 * and sunset as HH:MM, and the hours when it is given any. Undefined when the reply is incomplete (no daily block,
 * lists of different lengths, a value that is not a number), never a repaired forecast, so the card shows what the
 * model read or nothing. A reply without a current block gives a forecast with no `now`.
 */
export function buildWeatherDisplay(input: WeatherInput): WeatherDisplay | undefined {
  const d = input.reply.daily;
  if (!d || !Array.isArray(d.time)) return undefined;
  const lists = [d.weather_code, d.temperature_2m_max, d.temperature_2m_min, d.precipitation_probability_max, d.sunset];
  if (!lists.every((list) => Array.isArray(list) && list.length === d.time.length)) return undefined;
  const days = d.time.map((date, i) => ({
    date,
    code: d.weather_code[i],
    hi: whole(d.temperature_2m_max[i]),
    lo: whole(d.temperature_2m_min[i]),
    rain: whole(d.precipitation_probability_max[i] ?? undefined),
    sunrise: timeOf(d.sunrise?.[i]),
    sunset: timeOf(d.sunset[i]),
  }));
  const c = input.reply.current;
  const now = c && {
    temp: whole(c.temperature_2m),
    feels: whole(c.apparent_temperature),
    code: c.weather_code,
    wind: whole(c.wind_speed_10m),
    day: dayOf(c.is_day),
  };
  const place = plainLabel(input.place, WEATHER_MAX_LABEL);
  // The reader is the one definition of a valid card, so what the tool attaches is what a client will accept.
  const { imperial, at, hours } = input;
  return readWeatherDisplay({ kind: 'weather', place, imperial, at, now, days, hours });
}

/**
 * The kind of weather a WMO code shows. Clear and partly cloudy skies at night (`day` false) are `night`: a moon, not a
 * sun. A forecast day has no day or night of its own, so its row passes true. A code with no picture of its own is
 * `cloudy`, the plainest sky.
 */
export function weatherKind(code: number, day: boolean): WeatherKind {
  if (!Number.isInteger(code)) return 'cloudy';
  if (code === 0 || code === 1) return day ? 'clear' : 'night';
  if (code === 2) return day ? 'partly' : 'night';
  if (code === 45 || code === 48) return 'fog';
  if ((code >= 51 && code <= 67) || (code >= 80 && code <= 82)) return 'rain';
  if ((code >= 71 && code <= 77) || code === 85 || code === 86) return 'snow';
  if (code >= 95 && code <= 99) return 'storm';
  return 'cloudy';
}
