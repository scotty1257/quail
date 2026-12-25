import {
  partHeading,
  type WeatherDay,
  type WeatherDisplay,
  type WeatherHours,
  type WeatherKind,
  weatherKind,
} from '../../src/interaction/weather';

/**
 * What the weather card (views/WeatherView.tsx) writes, worked out from a forecast alone so a test can read the card
 * without rendering it: the words over the scene, the facts and range of a one-day forecast, the rows of a longer one,
 * the tiles of part of a day, the age of an old one and the sentence a screen reader hears in place of the drawing.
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

/** A fact under the scene; `wet` draws it in the rain colour. */
export interface WeatherFact {
  text: string;
  wet?: boolean;
  /** Drawn before the text in place of its name: "12 mph" beside a gust of wind. */
  icon?: 'wind' | 'sunrise' | 'sunset';
}

/**
 * A bar's place on its scale, in percent: the fill runs from `left` to 100 − `right`, and `now`, when there is one, is
 * where the dot for the temperature now sits.
 */
export interface RangeBar {
  left: number;
  right: number;
  now?: number;
  /** The fill's colours, a CSS gradient (temperatureFill). */
  fill: string;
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

/** One hour of part of a day. `time` is the hour as the reader's locale writes it. `rain` is shown only from 20%. */
export interface WeatherHourTile {
  hour: number;
  time: string;
  kind: WeatherKind;
  temp: string;
  rain?: string;
}

/**
 * Everything the card writes. A one-day forecast has `facts` and `range`; a longer one has `days`, and neither. A
 * forecast for part of a day has `facts` and `hours` instead of a range or days, however many days it holds.
 */
export interface WeatherCardView {
  /** The kind of sky the scene draws: the weather now, or that of the card's day when the forecast has no now. */
  scene: WeatherKind;
  temp: string;
  condition: string;
  place: string;
  facts: WeatherFact[];
  range?: RangeBar & { low: string; high: string };
  days: WeatherDayRow[];
  /** The part of a day the question was about: "This morning", then a tile an hour. */
  hours?: { heading: string; tiles: WeatherHourTile[] };
  /** "Forecast from Sun 20 Dec, 9:14 AM" once the forecast is over an hour old. */
  age?: string;
  /** The card in one paragraph, for a screen reader: the drawing and the rows are hidden from it. */
  summary: string;
}

/** The US states and their postal abbreviations, by the names the geocoders write. */
const STATES: Record<string, string> = {
  Alabama: 'AL',
  Alaska: 'AK',
  Arizona: 'AZ',
  Arkansas: 'AR',
  California: 'CA',
  Colorado: 'CO',
  Connecticut: 'CT',
  Delaware: 'DE',
  'District of Columbia': 'DC',
  Florida: 'FL',
  Georgia: 'GA',
  Hawaii: 'HI',
  Idaho: 'ID',
  Illinois: 'IL',
  Indiana: 'IN',
  Iowa: 'IA',
  Kansas: 'KS',
  Kentucky: 'KY',
  Louisiana: 'LA',
  Maine: 'ME',
  Maryland: 'MD',
  Massachusetts: 'MA',
  Michigan: 'MI',
  Minnesota: 'MN',
  Mississippi: 'MS',
  Missouri: 'MO',
  Montana: 'MT',
  Nebraska: 'NE',
  Nevada: 'NV',
  'New Hampshire': 'NH',
  'New Jersey': 'NJ',
  'New Mexico': 'NM',
  'New York': 'NY',
  'North Carolina': 'NC',
  'North Dakota': 'ND',
  Ohio: 'OH',
  Oklahoma: 'OK',
  Oregon: 'OR',
  Pennsylvania: 'PA',
  'Rhode Island': 'RI',
  'South Carolina': 'SC',
  'South Dakota': 'SD',
  Tennessee: 'TN',
  Texas: 'TX',
  Utah: 'UT',
  Vermont: 'VT',
  Virginia: 'VA',
  Washington: 'WA',
  'West Virginia': 'WV',
  Wisconsin: 'WI',
  Wyoming: 'WY',
};
const STATE_CODES = new Set(Object.values(STATES));
const UNITED_STATES = /^(United States( of America)?|USA?)$/;

/**
 * A place as the card names it: the town and its state's abbreviation in the United States ("Waltham, MA"), the town
 * and the country anywhere else ("Paris, France"). "Georgia" at the end is the country, as the geocoders always write
 * "United States" after the state. A name cut short at the label's cap keeps its town alone.
 */
export function placeLabel(place: string): string {
  const parts = place.split(', ');
  const [town] = parts;
  if (parts.length === 1 || place.endsWith('…')) return town;
  const last = parts[parts.length - 1];
  const american = UNITED_STATES.test(last);
  const state = parts
    .slice(1)
    .reverse()
    .find((part) => STATE_CODES.has(part) || (part in STATES && (american || part !== 'Georgia')));
  if (state) return `${town}, ${STATES[state] ?? state}`;
  return american ? town : `${town}, ${last}`;
}

/** The colour of a temperature in °C, by its token in astryx.css; a temperature between two is a mix of theirs. */
const TEMPERATURE_COLORS: readonly (readonly [celsius: number, color: string])[] = [
  [-12, 'var(--quail-temp-freezing)'],
  [0, 'var(--quail-temp-cold)'],
  [8, 'var(--quail-temp-cool)'],
  [15, 'var(--quail-temp-mild)'],
  [22, 'var(--quail-temp-warm)'],
  [29, 'var(--quail-temp-hot)'],
  [36, 'var(--quail-temp-scorching)'],
];

/**
 * The gradient of a bar that runs from `lo` to `hi`. The colours belong to temperatures, not to the bar's ends, so a
 * cold day is blue from end to end and the same degree is the same colour on every row. A stop outside the range has a
 * place below 0% or past 100%, which CSS allows, so the ends are mixed as the middle is.
 */
export function temperatureFill(lo: number, hi: number, imperial: boolean): string {
  const celsius = (v: number) => (imperial ? ((v - 32) * 5) / 9 : v);
  const [from, to] = [celsius(lo), celsius(hi)];
  const stops = TEMPERATURE_COLORS.map(([at, color]) => {
    const percent = Math.round(((at - from) / (to - from || 1)) * 10_000) / 100;
    return `${color} ${percent}%`;
  });
  return `linear-gradient(to right in oklab, ${stops.join(', ')})`;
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

/** A chance of rain or snow under this many percent is left off a day's row and an hour's tile. */
const SHOWN_CHANCE = 20;

/** "rain", or "snow" when the weather of the day or the hour is snow. */
const fallsAs = (code: number) => (weatherKind(code, true) === 'snow' ? 'snow' : 'rain');

/** "85% chance of rain", or undefined when the forecast doesn't give a chance, which is not the same as 0%. */
const chanceOf = ({ rain, code }: { rain?: number; code: number }) =>
  rain === undefined ? undefined : `${rain}% chance of ${fallsAs(code)}`;

/** The chance as a row or a tile writes it, "60%", as a part of it to spread; nothing under SHOWN_CHANCE. */
const shownChance = (rain?: number) => (rain !== undefined && rain >= SHOWN_CHANCE ? { rain: `${rain}%` } : {});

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

/** A sunrise or sunset of HH:MM in the place's own time, written as the reader's locale writes a time (16:30, 4:30 PM). */
export function sunTime(hhmm: string, locale?: string): string {
  const [h, m] = hhmm.split(':').map(Number);
  return new Intl.DateTimeFormat(locale, { hour: 'numeric', minute: '2-digit', timeZone: 'UTC' }).format(
    Date.UTC(2000, 0, 1, h, m),
  );
}

/** A moment as a card's age gives it: "Sun 20 Dec, 17:14", or "Sun 20 Dec 2026, 17:14" `withYear`. */
export function dayAndTime(at: number, locale?: string, timeZone?: string, withYear = false): string {
  const day = new Intl.DateTimeFormat(locale, {
    weekday: 'short',
    day: 'numeric',
    month: 'short',
    ...(withYear ? { year: 'numeric' } : {}),
    timeZone,
  }).format(at);
  return `${day}, ${new Intl.DateTimeFormat(locale, { timeStyle: 'short', timeZone }).format(at)}`;
}

/** "Forecast from Sun 20 Dec, 17:14" for a forecast fetched more than an hour before `now`, else undefined. */
export function forecastFrom(at: number, now: number, locale?: string, timeZone?: string): string | undefined {
  return now - at > STALE_MS ? `Forecast from ${dayAndTime(at, locale, timeZone)}` : undefined;
}

/** A tile for each hour. The hours are the place's own, so they are written in UTC, as sunTime writes a sunset. */
function hourTiles(hours: WeatherHours, locale?: string): WeatherHourTile[] {
  const clock = new Intl.DateTimeFormat(locale, { hour: 'numeric', timeZone: 'UTC' });
  return hours.list.map((h) => ({
    hour: h.hour,
    time: clock.format(Date.UTC(2000, 0, 1, h.hour)),
    kind: weatherKind(h.code, h.day),
    temp: degrees(h.temp),
    ...shownChance(h.rain),
  }));
}

/** The hours in words for a screen reader: the heading, then "9 AM: light rain, 42°, 60% chance of rain." an hour. */
function hoursSaid({ heading, tiles }: NonNullable<WeatherCardView['hours']>, hours: WeatherHours): string[] {
  const said = tiles.map(({ time, temp, rain }, i) => {
    const hour = hours.list[i];
    const parts = [conditionWord(hour.code).toLowerCase(), temp, rain && chanceOf(hour)];
    return `${time}: ${parts.filter(Boolean).join(', ')}.`;
  });
  return [`${heading}.`, ...said];
}

/** The card a forecast draws, as words and places on a scale. */
export function weatherCard(w: WeatherDisplay, clock: CardClock): WeatherCardView {
  const today = w.days[0];
  const stale = clock.now - w.at > STALE_MS;
  const speed = w.imperial ? 'mph' : 'km/h';
  // The day the card is about leads it when there is no weather now: today, or the day its hours are of.
  const lead = w.days.find((d) => d.date === w.hours?.date) ?? today;
  const temp = w.now?.temp ?? lead.hi;
  const code = w.now?.code ?? lead.code;
  const condition = conditionWord(code);
  const scene = weatherKind(code, w.now?.day ?? true);
  const highAndChance = (d: WeatherDay) => [`high ${degrees(d.hi)}`, chanceOf(d)].filter(Boolean).join(', ');
  const todaysChance = chanceOf(today);

  const lowest = Math.min(...w.days.map((d) => d.lo));
  const highest = Math.max(...w.days.map((d) => d.hi));
  const at = scale(lowest, highest);
  const bar = (lo: number, hi: number, first: boolean): RangeBar => ({
    left: at(lo),
    right: 100 - at(hi),
    fill: temperatureFill(lo, hi, w.imperial),
    ...(first && w.now ? { now: at(w.now.temp) } : {}),
  });

  const dayRows = !w.hours && w.days.length > 1;
  const oneDay = !w.hours && !dayRows;
  // Today's chance of rain and sunset would read as those of the later day whose hours are under them.
  const todaysFacts = w.hours ? w.hours.date === today.date : oneDay;
  const facts: WeatherFact[] = dayRows
    ? []
    : [
        ...(w.now ? [{ text: `Feels like ${degrees(w.now.feels)}` }] : []),
        ...(todaysFacts && todaysChance ? [{ text: todaysChance, wet: true }] : []),
        ...(w.now ? [{ text: `${w.now.wind} ${speed}`, icon: 'wind' as const }] : []),
        ...(todaysFacts && today.sunrise
          ? [{ text: sunTime(today.sunrise, clock.locale), icon: 'sunrise' as const }]
          : []),
        ...(todaysFacts ? [{ text: sunTime(today.sunset, clock.locale), icon: 'sunset' as const }] : []),
      ];
  const range = oneDay
    ? { ...bar(today.lo, today.hi, true), low: `Low ${degrees(today.lo)}`, high: `High ${degrees(today.hi)}` }
    : undefined;
  const days: WeatherDayRow[] = dayRows
    ? w.days.map((d, i) => ({
        ...bar(d.lo, d.hi, i === 0),
        date: d.date,
        name: dayName(d.date, i, clock.locale, stale),
        kind: weatherKind(d.code, true),
        ...shownChance(d.rain),
        low: degrees(d.lo),
        high: degrees(d.hi),
      }))
    : [];
  const hours = w.hours && {
    heading: partHeading(
      w.hours.part,
      todaysFacts && !stale,
      // Named as a stale day is, by its date alone: partHeading has its own words for today.
      dayName(w.hours.date, 0, clock.locale, true),
    ),
    tiles: hourTiles(w.hours, clock.locale),
  };
  const age = forecastFrom(w.at, clock.now, clock.locale, clock.timeZone);

  const said = [`${w.place}: ${degrees(temp)}, ${condition.toLowerCase()}.`];
  if (w.now) said.push(`Feels like ${degrees(w.now.feels)}.`);
  if (oneDay) said.push(`Low ${degrees(today.lo)}, ${highAndChance(today)}.`);
  else if (todaysFacts && todaysChance) said.push(`${todaysChance}.`);
  if (w.now) said.push(`Wind ${w.now.wind} ${speed}.`);
  if (todaysFacts && today.sunrise) said.push(`Sunrise ${sunTime(today.sunrise, clock.locale)}.`);
  if (todaysFacts) said.push(`Sunset ${sunTime(today.sunset, clock.locale)}.`);
  days.forEach(({ name }, i) => {
    const d = w.days[i];
    said.push(`${name}: ${conditionWord(d.code).toLowerCase()}, low ${degrees(d.lo)}, ${highAndChance(d)}.`);
  });
  if (w.hours && hours) said.push(...hoursSaid(hours, w.hours));
  if (age) said.push(`${age}.`);

  return {
    scene,
    temp: degrees(temp),
    condition,
    place: placeLabel(w.place),
    facts,
    range,
    days,
    ...(hours ? { hours } : {}),
    ...(age ? { age } : {}),
    summary: said.join(' '),
  };
}
