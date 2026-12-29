import { z } from 'zod';
import type { Json } from '../../autonomy/digest';
import { fromSite } from '../../autonomy/label';
import { asSentence } from '../../autonomy/run';
import { whenSaid } from '../../autonomy/said';
import type { Config } from '../../config';
import { buildWeatherHours, type WeatherHour } from '../../interaction/weather';
import { currentPlace } from '../../tools/location/geocode';
import { imperial } from '../../tools/location/units';
import { meteo } from '../../tools/location/weather';
import type { KeeperParts, NewItem, Source } from '../types';
import { MINUTE_MS, sourceThatLooks } from './looks';

/**
 * The forecast for today and tomorrow where the owner lives, every 3 hours, as a row for each day it changed for. The
 * row doesn't say where that is: a forecast is anybody's to see, and the town is not.
 */

const FRESH_MS = 180 * MINUTE_MS;
/** How soon quail sees that the location was set, changed or taken out. To look at the setting asks nobody anything. */
const LOOK_MS = 5 * MINUTE_MS;
const DAYS = 2;

/** One day of the forecast, by its own clock. */
interface Day {
  date: string;
  unit: string;
  hours: readonly WeatherHour[];
}

/** What a day said when its row was made, as text: whether it says another thing is all that is asked of it. */
const SEEN = z.record(z.string(), z.string());

async function forecast(config: Config, signal: AbortSignal): Promise<Day[]> {
  const { hourly } = await meteo(await currentPlace(config, signal), DAYS, signal, true);
  const dates = new Set((hourly?.time ?? []).map((time) => time.slice(0, 10)));
  const days = [...dates].flatMap((date): Day[] => {
    const hours = buildWeatherHours(hourly, { date, part: 'rest' })?.list;
    return hours ? [{ date, unit: imperial() ? '°F' : '°C', hours }] : [];
  });
  if (!days.length) throw new Error('open-meteo.com sent no hours');
  return days;
}

const forecastItem = ({ date, unit, hours }: Day, at: number): NewItem => ({
  ...{ source: 'weather', external: date, rev: String(at), kind: 'weather.forecast', at },
  title: `The weather on ${whenSaid(date) ?? date}`,
  data: { unit, hours } as unknown as Json,
  label: fromSite('open-meteo.com'),
});

export function weatherSource(config: Config, parts: KeeperParts): Source {
  return sourceThatLooks('weather', [], parts, ({ cursor, write, health, signal }) => {
    let before = SEEN.safeParse(cursor).data ?? {};
    /** Which location the last forecast was for, and when it came. */
    let last: { location: string; at: number } | undefined;
    const fetchFor = async (location: string, looked: number) => {
      const days = await forecast(config, signal).catch((e: unknown) => {
        health({ state: 'offline', said: `Quail couldn't get the weather: ${asSentence(e)}` });
        throw e;
      });
      const now = Object.fromEntries(days.map((day) => [day.date, JSON.stringify([day.unit, day.hours])]));
      const others = days.filter(({ date }) => now[date] !== before[date]);
      write(
        others.map((day) => forecastItem(day, looked)),
        now,
      );
      before = now;
      last = { location, at: looked };
    };
    return async () => {
      const location = config.location?.trim();
      // Without one, currentPlace() would ask a service where this Mac's address is.
      if (!location) {
        health({ state: 'limited', said: 'Set location to your town for the weather.' });
        return LOOK_MS;
      }
      const looked = parts.now();
      // The clock may have been set back since.
      const isFresh = last?.location === location && Math.abs(looked - last.at) < FRESH_MS;
      if (!isFresh) await fetchFor(location, looked);
      health({ state: 'ok' });
      return LOOK_MS;
    };
  });
}
