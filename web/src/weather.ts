import { type WeatherDisplay, type WeatherKind, weatherKind } from '../../src/interaction/weather';

/**
 * What the weather card (views/WeatherView.tsx) writes, worked out from a forecast alone so a test can read the card
 * without rendering it: the words over the scene, the facts and range of a one-day forecast, the rows of a longer one,
 * the age of an old one and the sentence a screen reader hears in place of the drawing.
 */

/** A forecast older than this says when it was fetched: a reopened conversation can be days old. */
export const STALE_MS = 60 * 60 * 1000;

/** The column width under which the scene's art pixels are 3 CSS pixels, not 4: a phone. */
export const NARROW_PX = 600;

/** The size of one art pixel of the scene, in CSS pixels, for a card `widthPx` wide. */
export const artPixel = (widthPx: number): number => (widthPx < NARROW_PX ? 3 : 4);

/** How many art pixels wide the scene is drawn for a card `widthPx` wide: enough to cover it, the last one clipped. */
export const artWidth = (widthPx: number): number => Math.ceil(widthPx / artPixel(widthPx));

/** WMO weather codes in sentence case, for the condition under the temperature. A code not listed is "Cloudy". */
const CONDITION: Record<number, string> = {
  0: 'Clear',
  1: 'Mostly clear',
  2: 'Partly cloudy',
  3: 'Overcast',
  45: 'Fog',
  48: 'Freezing fog',
  51: 'Light drizzle',
  53: 'Drizzle',
  55: 'Heavy drizzle',
  56: 'Freezing drizzle',
  57: 'Freezing drizzle',
  61: 'Light rain',
  63: 'Rain',
  65: 'Heavy rain',
  66: 'Freezing rain',
  67: 'Freezing rain',
  71: 'Light snow',
  73: 'Snow',
  75: 'Heavy snow',
  77: 'Snow grains',
  80: 'Light showers',
  81: 'Showers',
  82: 'Heavy showers',
  85: 'Snow showers',
  86: 'Heavy snow showers',
  95: 'Thunderstorms',
  96: 'Thunderstorms with hail',
  99: 'Thunderstorms with hail',
};

/** A WMO code in words, sentence case. */
export const conditionWord = (code: number): string => CONDITION[code] ?? 'Cloudy';

/** A fact under a one-day scene; `wet` draws it in the rain colour. */
export interface WeatherFact {
  text: string;
  wet?: boolean;
}

/**
 * A bar's place on its scale, in percent: the fill runs from `left` to 100 − `right`, and `now`, when there is one, is
 * where the dot for the temperature now sits.
 */
export interface RangeBar {
  left: number;
  right: number;
  now?: number;
}

/** One row of a forecast of two days or more. `rain` is shown only from 20%. */
export interface WeatherDayRow extends RangeBar {
  date: string;
  name: string;
  kind: WeatherKind;
  rain?: string;
  low: string;
  high: string;
}

/** Everything the card writes. A one-day forecast has `facts` and `range`; a longer one has `days`, and neither. */
export interface WeatherCardView {
  /** The kind of sky the scene draws: the weather now, or today's when the forecast has no now. */
  scene: WeatherKind;
  temp: string;
  condition: string;
  place: string;
  facts: WeatherFact[];
  range?: RangeBar & { low: string; high: string };
  days: WeatherDayRow[];
  /** "Forecast from Sun 20 Dec, 9:14 AM" once the forecast is over an hour old. */
  age?: string;
  /** The card in one paragraph, for a screen reader: the drawing and the rows are hidden from it. */
  summary: string;
}

/** The reader's clock, locale and (for a test) time zone the card's times are written in. */
export interface CardClock {
  now: number;
  locale?: string;
  timeZone?: string;
}

const degrees = (v: number) => `${v}°`;
const clamp = (v: number) => Math.min(100, Math.max(0, v));

/** A scale from `lo` to `hi`, in percent of the bar; a scale of one temperature puts it at the left. */
const scale = (lo: number, hi: number) => (v: number) => clamp(((v - lo) / (hi - lo || 1)) * 100);

/** "rain", or "snow" on a day whose weather is snow. */
const fallsAs = (code: number) => (weatherKind(code, true) === 'snow' ? 'snow' : 'rain');

/**
 * A day's name: its short weekday and date as the reader's locale writes them ("Mon 21 Dec", "Mon, Dec 21"), with
 * "Today, " before the first day of a fresh forecast. The date is read in UTC, so the reader's own time zone can never move it a day: it is the place's calendar day, as Open-Meteo gives it.
 */
export function dayName(date: string, index: number, locale?: string, stale = false): string {
  const [y, m, d] = date.split('-').map(Number);
  const day = new Intl.DateTimeFormat(locale, {
    weekday: 'short',
    day: 'numeric',
    month: 'short',
    timeZone: 'UTC',
  }).format(Date.UTC(y, m - 1, d));
  return index === 0 && !stale ? `Today, ${day}` : day;
}

/** A sunset of HH:MM in the place's own time, written as the reader's locale writes a time (16:30, 4:30 PM). */
export function sunsetTime(hhmm: string, locale?: string): string {
  const [h, m] = hhmm.split(':').map(Number);
  return new Intl.DateTimeFormat(locale, { hour: 'numeric', minute: '2-digit', timeZone: 'UTC' }).format(
    Date.UTC(2000, 0, 1, h, m),
  );
}

/** "Forecast from Sun 20 Dec, 17:14" for a forecast fetched more than an hour before `now`, else undefined. */
export function forecastFrom(at: number, now: number, locale?: string, timeZone?: string): string | undefined {
  if (now - at <= STALE_MS) return undefined;
  const day = new Intl.DateTimeFormat(locale, { weekday: 'short', day: 'numeric', month: 'short', timeZone }).format(
    at,
  );
  const time = new Intl.DateTimeFormat(locale, { timeStyle: 'short', timeZone }).format(at);
  return `Forecast from ${day}, ${time}`;
}

/** The card a forecast draws, as words and places on a scale. */
export function weatherCard(w: WeatherDisplay, clock: CardClock): WeatherCardView {
  const today = w.days[0];
  const stale = clock.now - w.at > STALE_MS;
  const speed = w.imperial ? 'mph' : 'km/h';
  const temp = w.now?.temp ?? today.hi;
  const code = w.now?.code ?? today.code;
  const condition = conditionWord(code);
  const scene = w.now ? weatherKind(w.now.code, w.now.day) : weatherKind(today.code, true);
  const chance = (d: { rain: number; code: number }) => `${d.rain}% chance of ${fallsAs(d.code)}`;

  const lowest = Math.min(...w.days.map((d) => d.lo));
  const highest = Math.max(...w.days.map((d) => d.hi));
  const at = scale(lowest, highest);
  const bar = (lo: number, hi: number, first: boolean): RangeBar => ({
    left: at(lo),
    right: 100 - at(hi),
    ...(first && w.now ? { now: at(w.now.temp) } : {}),
  });

  const one = w.days.length === 1;
  const facts: WeatherFact[] = one
    ? [
        ...(w.now ? [{ text: `Feels like ${degrees(w.now.feels)}` }] : []),
        { text: chance(today), wet: true },
        ...(w.now ? [{ text: `Wind ${w.now.wind} ${speed}` }] : []),
        { text: `Sunset ${sunsetTime(today.sunset, clock.locale)}` },
      ]
    : [];
  const range = one
    ? { ...bar(today.lo, today.hi, true), low: `Low ${degrees(today.lo)}`, high: `High ${degrees(today.hi)}` }
    : undefined;
  const days: WeatherDayRow[] = one
    ? []
    : w.days.map((d, i) => ({
        ...bar(d.lo, d.hi, i === 0),
        date: d.date,
        name: dayName(d.date, i, clock.locale, stale),
        kind: weatherKind(d.code, true),
        ...(d.rain >= 20 ? { rain: `${d.rain}%` } : {}),
        low: degrees(d.lo),
        high: degrees(d.hi),
      }));
  const age = forecastFrom(w.at, clock.now, clock.locale, clock.timeZone);

  const said = [`${w.place}: ${degrees(temp)}, ${condition.toLowerCase()}.`];
  if (w.now) said.push(`Feels like ${degrees(w.now.feels)}.`);
  if (one) said.push(`Low ${degrees(today.lo)}, high ${degrees(today.hi)}, ${chance(today)}.`);
  if (w.now) said.push(`Wind ${w.now.wind} ${speed}.`);
  if (one) said.push(`Sunset ${sunsetTime(today.sunset, clock.locale)}.`);
  w.days.forEach((d, i) => {
    if (one) return;
    const name = days[i].name;
    said.push(
      `${name}: ${conditionWord(d.code).toLowerCase()}, low ${degrees(d.lo)}, high ${degrees(d.hi)}, ${chance(d)}.`,
    );
  });
  if (age) said.push(`${age}.`);

  return {
    scene,
    temp: degrees(temp),
    condition,
    place: w.place,
    facts,
    range,
    days,
    ...(age ? { age } : {}),
    summary: said.join(' '),
  };
}
