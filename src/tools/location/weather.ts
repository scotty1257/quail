import { z } from 'zod';
import { isTimeZone } from '../../interaction/card';
import { buildWeatherDisplay } from '../../interaction/weather';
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
};

/** Current conditions and `days` of daily forecast at a place, in the locale's units. */
export async function meteo(p: Place, days: number, signal: AbortSignal): Promise<Meteo> {
  const imp = imperial();
  const params = new URLSearchParams({
    latitude: String(p.lat),
    longitude: String(p.lon),
    timezone: 'auto',
    forecast_days: String(days),
    current:
      'temperature_2m,apparent_temperature,weather_code,wind_speed_10m,precipitation,relative_humidity_2m,is_day',
    daily: 'weather_code,temperature_2m_max,temperature_2m_min,precipitation_probability_max,sunrise,sunset',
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

/**
 * The text's closing line when the result carries a card: the numbers are already on screen, so the answer should say
 * what they mean rather than read them out again.
 */
export const WEATHER_CARD_LINE =
  "The user sees these numbers on a weather card: answer in a sentence or two about what they mean for the user's plans, without repeating them.";

/** `weather`: current conditions and a daily forecast. */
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
  }),
  risk: 'network',
  traits: traitsFor({ publicResult: (a) => namesPlace(a.place) }),
  label: (a) => `${a.place || 'here'}${a.days && a.days > 1 ? ` · ${a.days} days` : ''}`,
  async run({ place, days = 1 }, ctx) {
    const p = await resolvePlace(ctx.config, place, ctx.signal);
    const m = await meteo(p, days, ctx.signal);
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
        const day = new Date(`${d.time[i]}T12:00:00Z`).toLocaleDateString(undefined, {
          timeZone: 'UTC',
          weekday: 'short',
          month: 'short',
          day: 'numeric',
        });
        const chance = d.precipitation_probability_max[i];
        const rain = typeof chance === 'number' ? `, rain chance ${chance}%` : '';
        lines.push(
          `${day}: ${weatherText(d.weather_code[i])}, ${Math.round(d.temperature_2m_min[i])}–${Math.round(d.temperature_2m_max[i])}${deg}${rain}, sunrise ${hhmm(d.sunrise[i])}, sunset ${hhmm(d.sunset[i])}`,
        );
      }
    const weather = buildWeatherDisplay({ place: p.town ?? p.label, reply: m, imperial: imp, at: Date.now() });
    if (weather) lines.push(WEATHER_CARD_LINE);
    return {
      output: lines.join('\n'),
      ...(weather ? { weather } : {}),
      summary: c ? `${weatherText(c.weather_code)}, ${Math.round(c.temperature_2m)}${deg}` : `${days}-day forecast`,
    };
  },
});
