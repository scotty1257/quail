import { z } from 'zod';
import { fromSite } from '../../autonomy/label';
import { isTimeZone } from '../../interaction/card';
import {
  buildWeatherDisplay,
  buildWeatherHours,
  partHeading,
  WEATHER_PARTS,
  type WeatherHours,
  type WeatherPart,
  type WeatherReply,
} from '../../interaction/weather';
import { defineTool, traitsFor } from '../registry';
import { namesPlace, type Place, resolvePlace, sourceNote } from './geocode';
import { getJson } from './http';
import { imperial } from './units';

/** Open-Meteo's WMO weather codes in words. */
const WMO: Record<number, string> = {
  0: 'clear',
  1: 'mostly clear',
  2: 'partly cloudy',
  3: 'overcast',
  45: 'fog',
  48: 'freezing fog',
  51: 'light drizzle',
  53: 'drizzle',
  55: 'heavy drizzle',
  56: 'freezing drizzle',
  57: 'freezing drizzle',
  61: 'light rain',
  63: 'rain',
  65: 'heavy rain',
  66: 'freezing rain',
  67: 'freezing rain',
  71: 'light snow',
  73: 'snow',
  75: 'heavy snow',
  77: 'snow grains',
  80: 'light showers',
  81: 'showers',
  82: 'violent showers',
  85: 'snow showers',
  86: 'heavy snow showers',
  95: 'thunderstorm',
  96: 'thunderstorm with hail',
  99: 'thunderstorm with heavy hail',
};
/** A WMO weather code in words. */
export const weatherText = (code: number) => WMO[code] ?? `code ${code}`;

/** The Open-Meteo forecast reply (the fields quail asks for). */
export type Meteo = {
  timezone: string;
  utc_offset_seconds: number;
  current?: {
    time: string;
    temperature_2m: number;
    apparent_temperature: number;
    weather_code: number;
    wind_speed_10m: number;
    precipitation: number;
    relative_humidity_2m: number;
    /** 1 between sunrise and sunset, 0 at night: the card draws a moon for a clear night. */
    is_day: number;
  };
  daily?: {
    time: string[];
    weather_code: number[];
    temperature_2m_max: number[];
    temperature_2m_min: number[];
    precipitation_probability_max: (number | null)[];
    sunrise: string[];
    sunset: string[];
  };
  /** Sent only when asked for (see meteo). */
  hourly?: WeatherReply['hourly'];
};

/**
 * Current conditions and `days` of daily forecast at a place, in the locale's units, and with `byHour` every hour of
 * those days. The hours are asked for only when a question needs them: seven days hold 168.
 */
export async function meteo(p: Place, days: number, signal: AbortSignal, byHour = false): Promise<Meteo> {
  const imp = imperial();
  const params = new URLSearchParams({
    latitude: String(p.lat),
    longitude: String(p.lon),
    timezone: 'auto',
    forecast_days: String(days),
    current:
      'temperature_2m,apparent_temperature,weather_code,wind_speed_10m,precipitation,relative_humidity_2m,is_day',
    daily: 'weather_code,temperature_2m_max,temperature_2m_min,precipitation_probability_max,sunrise,sunset',
    ...(byHour ? { hourly: 'temperature_2m,weather_code,precipitation_probability,is_day' } : {}),
    ...(imp ? { temperature_unit: 'fahrenheit', wind_speed_unit: 'mph', precipitation_unit: 'inch' } : {}),
  });
  return getJson<Meteo>(`https://api.open-meteo.com/v1/forecast?${params}`, signal);
}

/**
 * The IANA time zone a place is in, from a forecast request that asks for no weather. Throws when the reply names no
 * zone a clock can be read in.
 */
export async function placeTimeZone(place: Place, signal: AbortSignal): Promise<string> {
  const params = new URLSearchParams({
    latitude: String(place.lat),
    longitude: String(place.lon),
    timezone: 'auto',
  });
  const url = `https://api.open-meteo.com/v1/forecast?${params}`;
  const timeZone = (await getJson<Pick<Meteo, 'timezone'> | null>(url, signal))?.timezone;
  if (!isTimeZone(timeZone)) throw new Error(`Couldn't get the time zone for ${place.label}. Try a city nearby.`);
  return timeZone;
}

/** "Thursday 2:41 PM" at a UTC offset, independent of this machine's timezone. */
export function localTime(offsetSec: number, now = Date.now()): string {
  const d = new Date(now + offsetSec * 1000);
  return d.toLocaleString(undefined, { timeZone: 'UTC', weekday: 'long', hour: 'numeric', minute: '2-digit' });
}

const hhmm = (iso: string) => iso.slice(11, 16);

/** A forecast date as the text names it: "Mon, Dec 21". */
const dayName = (date: string) =>
  new Date(`${date}T12:00:00Z`).toLocaleDateString(undefined, {
    timeZone: 'UTC',
    weekday: 'short',
    month: 'short',
    day: 'numeric',
  });

/** The chance of rain as the text says it after a day or an hour, or nothing when the forecast gives none. */
const rainText = (chance: number | null | undefined) => (typeof chance === 'number' ? `, rain chance ${chance}%` : '');

/** What the call was for on its row, after the place: "4 days", "this morning", "tomorrow night", "in 3 days". */
function spanLabel(days: number, part: WeatherPart | undefined): string | undefined {
  if (!part) return days > 1 ? `${days} days` : undefined;
  if (days === 1) return partHeading(part, true, '').toLowerCase();
  if (days === 2) return part === 'rest' ? 'tomorrow' : `tomorrow ${part}`;
  const later = `in ${days - 1} days`;
  return part === 'rest' ? later : `${part} ${later}`;
}

/**
 * The hours of `part` of the last of the `days` asked for. The hours already past are left out only when that is today
 * at the place, by its own clock when the forecast was fetched (`at`): this machine may be a day behind it. Without
 * the place's offset nobody can tell which are past, so there are none, as for a broken hourly block.
 */
function hoursOfPart(m: Meteo, part: WeatherPart, days: number, at: number): WeatherHours | undefined {
  const date = m.daily?.time[days - 1];
  if (!date || !Number.isFinite(m.utc_offset_seconds)) return undefined;
  const there = new Date(at + m.utc_offset_seconds * 1000);
  const today = there.toISOString().slice(0, 10) === date;
  return buildWeatherHours(m.hourly, { date, part, ...(today ? { nowHour: there.getUTCHours() } : {}) });
}

/** The hours as the model reads them: a line that names the day, then one an hour. */
function hourLines({ date, list }: WeatherHours, deg: string): string[] {
  const lines = list.map(
    ({ hour, code, temp, rain }) =>
      `${String(hour).padStart(2, '0')}:00: ${weatherText(code)}, ${temp}${deg}${rainText(rain)}`,
  );
  return [`${dayName(date)}, hour by hour:`, ...lines];
}

/**
 * The text's closing line when the result carries a card: the numbers are already on screen, so the answer should say
 * what they mean rather than read them out again.
 */
export const WEATHER_CARD_LINE =
  "The user sees these numbers on a weather card: answer in a sentence or two about what they mean for the user's plans, without repeating them.";

/** `weather`: current conditions, a daily forecast and, for a question about part of a day, its hours. */
export const weatherTool = defineTool({
  name: 'weather',
  description:
    "Current weather and a daily forecast (up to 7 days) for the user's location or a named place: conditions, temperatures, chance of rain, sunrise and sunset.",
  schema: z.object({
    place: z.string().optional().describe("Leave out for the user's location"),
    days: z
      .number()
      .int()
      .min(1)
      .max(7)
      .optional()
      .describe('Days from today: 1 today (default), 2 tomorrow, 3 next couple of days, 4 next few days, 7 next week'),
    part: z
      .enum(WEATHER_PARTS)
      .optional()
      .describe(
        'Only for a question about part of a day, to show it hour by hour: rest (the rest of the day), morning, afternoon, evening, night (tonight). It is the part of the last of the days',
      ),
  }),
  risk: 'network',
  traits: traitsFor({ publicResult: (a) => namesPlace(a.place), readsOnly: () => true }),
  brings: () => fromSite('open-meteo.com'),
  label: (a) => [a.place || 'here', spanLabel(a.days ?? 1, a.part)].filter(Boolean).join(' · '),
  async run({ place, days = 1, part }, ctx) {
    const p = await resolvePlace(ctx.config, place, ctx.signal);
    const m = await meteo(p, days, ctx.signal, part !== undefined);
    const at = Date.now();
    const imp = imperial();
    const deg = imp ? '°F' : '°C';
    const lines = [`Weather for ${p.label}${sourceNote(p)} — local time ${localTime(m.utc_offset_seconds)}`];
    const c = m.current;
    if (c)
      lines.push(
        `Now: ${weatherText(c.weather_code)}, ${Math.round(c.temperature_2m)}${deg} (feels ${Math.round(c.apparent_temperature)}${deg}), humidity ${c.relative_humidity_2m}%, wind ${Math.round(c.wind_speed_10m)} ${imp ? 'mph' : 'km/h'}${c.precipitation ? `, precipitation ${c.precipitation} ${imp ? 'in' : 'mm'}` : ''}`,
      );
    const d = m.daily;
    if (d)
      for (let i = 0; i < d.time.length; i++) {
        const rain = rainText(d.precipitation_probability_max[i]);
        lines.push(
          `${dayName(d.time[i])}: ${weatherText(d.weather_code[i])}, ${Math.round(d.temperature_2m_min[i])}–${Math.round(d.temperature_2m_max[i])}${deg}${rain}, sunrise ${hhmm(d.sunrise[i])}, sunset ${hhmm(d.sunset[i])}`,
        );
      }
    const hours = part && hoursOfPart(m, part, days, at);
    if (hours) lines.push(...hourLines(hours, deg));
    const weather = buildWeatherDisplay({ place: p.town ?? p.label, reply: m, imperial: imp, at, hours });
    if (weather) lines.push(WEATHER_CARD_LINE);
    return {
      output: lines.join('\n'),
      ...(weather ? { weather } : {}),
      summary: c ? `${weatherText(c.weather_code)}, ${Math.round(c.temperature_2m)}${deg}` : `${days}-day forecast`,
    };
  },
});
