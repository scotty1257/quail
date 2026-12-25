import { WEATHER_ICON_DARK, WEATHER_ICON_LIGHT, weatherIcon } from '../art/weather';
import {
  partHeading,
  type WeatherDay,
  type WeatherDisplay,
  type WeatherHour,
  type WeatherHours,
  type WeatherKind,
  weatherKind,
} from '../interaction/weather';
import { weatherText } from '../tools/location/weather';

/**
 * The weather card as the terminal draws it under a `weather` tool row: the 14 by 14 icon as half blocks beside the
 * weather now, a row a day for a longer forecast or a tile an hour for part of a day, and how old a reopened forecast
 * is. Finished rows go into Ink's <Static> and are never redrawn, so the card is still: the icon is its first frame.
 * This file is the pure part; WeatherCard in src/ui/components.tsx only colours what it returns.
 */

/** One terminal cell of the icon: two art pixels, the upper as the foreground of `▀` and the lower as its background. */
export interface IconCell {
  char: '▀' | '▄' | ' ';
  fg?: string;
  bg?: string;
}

/**
 * An icon grid (rows of palette keys, '.' see-through) as lines of half-block cells, two pixel rows a line. A cell
 * with both halves filled is `▀` on the lower colour; one with only its lower half is `▄`, so the terminal's own
 * background shows above it. A key the palette lacks is see-through.
 */
export function halfBlocks(grid: readonly string[], palette: Record<string, string>): IconCell[][] {
  const lines: IconCell[][] = [];
  for (let y = 0; y < grid.length; y += 2) {
    const top = [...grid[y]];
    const bottom = [...(grid[y + 1] ?? '')];
    lines.push(top.map((key, x) => cell(palette[key], palette[bottom[x]])));
  }
  return lines;
}

function cell(top: string | undefined, bottom: string | undefined): IconCell {
  if (top && bottom) return { char: '▀', fg: top, bg: bottom };
  if (top) return { char: '▀', fg: top };
  if (bottom) return { char: '▄', fg: bottom };
  return { char: ' ' };
}

/** A run of icon cells with one style, so a line is drawn as a few pieces of text rather than one a cell. */
export interface IconRun {
  text: string;
  fg?: string;
  bg?: string;
}

/** A line of icon cells with neighbours of the same colours joined. */
export function iconRuns(line: readonly IconCell[]): IconRun[] {
  const runs: IconRun[] = [];
  for (const c of line) {
    const last = runs.at(-1);
    if (last && last.fg === c.fg && last.bg === c.bg) last.text += c.char;
    else runs.push({ text: c.char, ...(c.fg ? { fg: c.fg } : {}), ...(c.bg ? { bg: c.bg } : {}) });
  }
  return runs;
}

/** Which Covey theme colour (src/ui/theme.ts) a piece of a line takes, by its name there. */
export type WeatherTone = 'text' | 'muted' | 'faint' | 'accent' | 'warn';
/** A piece of a card line in one colour. */
export interface WeatherSeg {
  text: string;
  tone: WeatherTone;
}
export type WeatherLine = WeatherSeg[];

/** What the terminal draws: `icon` is left out for a screen reader or a terminal without colour. */
export interface WeatherCardLines {
  icon?: IconCell[][];
  facts: WeatherLine[];
  /** A row a day, for a forecast of several days. Empty for one day, and when there are `hours`. */
  days: WeatherLine[];
  /** The heading and the tiles under it, for a forecast about part of a day. Empty for any other. */
  hours: WeatherLine[];
  /** "Forecast from Sun 20 Dec, 9:14 AM", when the forecast was fetched over an hour before `now`. */
  stale?: string;
}

/** The condition of a day row, one word or two, from its kind; the mockup's words. */
const KIND_WORD: Record<WeatherKind, string> = {
  clear: 'Clear',
  night: 'Clear',
  partly: 'Partly cloudy',
  cloudy: 'Overcast',
  fog: 'Fog',
  rain: 'Rain',
  snow: 'Snow',
  storm: 'Thunderstorms',
};

/** The condition on an hour's tile, short enough for its column. */
const TILE_WORD: Record<WeatherKind, string> = {
  clear: 'Sun',
  night: 'Moon',
  partly: 'Partly',
  cloudy: 'Cloud',
  fog: 'Fog',
  rain: 'Rain',
  snow: 'Snow',
  storm: 'Storm',
};

const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/**
 * A day row's name: the short weekday and date of its YYYY-MM-DD date, "Tue 22 Dec", with "Today, " before it when
 * `today`. The date is the place's own, so it is read in UTC: the viewer's time zone must not move it a day.
 */
export function dayName(date: string, today: boolean): string {
  const [y, m, d] = date.split('-').map(Number);
  const weekday = WEEKDAYS[new Date(Date.UTC(y, m - 1, d)).getUTCDay()];
  return `${today ? 'Today, ' : ''}${weekday} ${d} ${MONTHS[m - 1]}`;
}

/** A forecast older than this says when it was fetched, as the page's card does. */
export const STALE_MS = 60 * 60_000;

/**
 * A time in the viewer's own zone, as the cards say when they were fetched: "Sun 20 Dec, 9:14 AM". Given `now`, a time
 * from another year names it, "Sun 20 Dec 2026, 9:14 AM".
 */
export function fetchedAt(at: number, now?: number): string {
  const d = new Date(at);
  const h = d.getHours();
  const clock = `${h % 12 || 12}:${String(d.getMinutes()).padStart(2, '0')} ${h < 12 ? 'AM' : 'PM'}`;
  const year = now === undefined || new Date(now).getFullYear() === d.getFullYear() ? '' : ` ${d.getFullYear()}`;
  return `${WEEKDAYS[d.getDay()]} ${d.getDate()} ${MONTHS[d.getMonth()]}${year}, ${clock}`;
}

/** The widest a day row's bar gets, as in the mockup; a narrower terminal gets a shorter one. */
const BAR_MAX = 26;
/** Below this the condition words are left out of the day rows to keep room for the bar. */
const BAR_MIN = 8;

/** The columns of an hour's tile: the longest word or number in one and a gap of at least two. */
const TILE_WIDTH = 8;

const deg = (v: number) => `${Math.round(v)}°`;
/** The part of a day or an hour that its chance of rain is read from. */
type Chance = Pick<WeatherDay, 'code' | 'rain'>;
const chanceOf = (when: Chance) => (weatherKind(when.code, true) === 'snow' ? 'snow' : 'rain');
/** The chance of rain as a whole number, 0 when the forecast doesn't give one. */
const rainOf = (when: Chance) => Math.round(when.rain ?? 0);
/** The chance of rain of a day row or an hour is shown only from 20%, as on the page. */
const showsRain = (when: Chance) => rainOf(when) >= 20;

/** The day the card is about: today, or the day its hours are of. */
const cardDay = (w: WeatherDisplay) => w.days.find((d) => d.date === w.hours?.date) ?? w.days[0];

/**
 * The lines beside the icon. Hours take the place of the high and low, and with hours of a later day today's chance of
 * rain goes too, because it would read as that day's.
 */
function factLines(w: WeatherDisplay): WeatherLine[] {
  const day = cardDay(w);
  const headline = w.now ? `${deg(w.now.temp)} ${weatherText(w.now.code)}` : KIND_WORD[weatherKind(day.code, true)];
  const lines: WeatherLine[] = [[{ text: headline, tone: 'text' }]];
  if (!w.hours)
    lines.push([
      { text: 'High ', tone: 'muted' },
      { text: deg(day.hi), tone: 'text' },
      { text: '  Low ', tone: 'muted' },
      { text: deg(day.lo), tone: 'text' },
    ]);
  if (day === w.days[0] && day.rain !== undefined)
    lines.push([
      { text: `${rainOf(day)}%`, tone: 'accent' },
      { text: ` chance of ${chanceOf(day)}`, tone: 'muted' },
    ]);
  if (w.now) lines.push([{ text: `Wind ${Math.round(w.now.wind)} ${w.imperial ? 'mph' : 'km/h'}`, tone: 'muted' }]);
  return lines;
}

/** A day as one sentence, for a screen reader: no columns or bar to read out. */
function plainDay(day: WeatherDay, today: boolean): WeatherLine {
  const rain = showsRain(day) ? `, ${rainOf(day)}% chance of ${chanceOf(day)}` : '';
  const word = KIND_WORD[weatherKind(day.code, true)].toLowerCase();
  return [
    { text: `${dayName(day.date, today)}: ${word}${rain}, low ${deg(day.lo)}, high ${deg(day.hi)}`, tone: 'text' },
  ];
}

/**
 * The day rows: name, condition, chance of rain, low, bar, high. Every bar is on one scale from the coldest low to the
 * warmest high, so a warm day's warm part sits right and a cold day's left. The bar takes what `width` leaves, up to
 * BAR_MAX; when that is under BAR_MIN "Today, " goes first, then the condition words, and the bar keeps at least
 * BAR_MIN / 2. The first day is today unless the forecast is `stale`.
 */
function dayRows(days: readonly WeatherDay[], width: number, stale: boolean): WeatherLine[] {
  const lo = Math.min(...days.map((d) => Math.round(d.lo)));
  const hi = Math.max(...days.map((d) => Math.round(d.hi)));
  const words = days.map((d) => KIND_WORD[weatherKind(d.code, true)]);
  const wordW = Math.max(...words.map((w) => w.length)) + 2;
  const rainW = days.some(showsRain) ? 6 : 0;
  const loW = Math.max(...days.map((d) => String(Math.round(d.lo)).length));
  const hiW = Math.max(...days.map((d) => String(Math.round(d.hi)).length));
  const numbersW = rainW + loW + 2 + 1 + hiW + 1;
  const named = (today: boolean) => days.map((d, i) => dayName(d.date, today && i === 0));
  const widthOf = (names: string[]) => Math.max(...names.map((name) => name.length)) + 2;
  const full = named(!stale);
  const names = width - widthOf(full) - numbersW - wordW >= BAR_MIN ? full : named(false);
  const nameW = widthOf(names);
  const fixed = nameW + numbersW;
  const withWords = width - fixed - wordW >= BAR_MIN;
  const n = Math.max(BAR_MIN / 2, Math.min(BAR_MAX, width - fixed - (withWords ? wordW : 0)));
  const at = (v: number) => Math.round(((Math.round(v) - lo) / (hi - lo || 1)) * n);
  return days.map((d, i) => {
    const start = Math.min(at(d.lo), n - 1);
    const end = Math.min(n, Math.max(at(d.hi), start + 1));
    const line: WeatherLine = [{ text: names[i].padEnd(nameW), tone: 'text' }];
    if (withWords) line.push({ text: words[i].padEnd(wordW), tone: 'text' });
    const rain = showsRain(d) ? `${rainOf(d)}%` : '';
    if (rainW) line.push({ text: rain.padStart(4).padEnd(rainW), tone: 'accent' });
    line.push({ text: `${String(Math.round(d.lo)).padStart(loW)}° `, tone: 'muted' });
    if (start) line.push({ text: '─'.repeat(start), tone: 'faint' });
    line.push({ text: '━'.repeat(end - start), tone: 'warn' });
    if (n - end) line.push({ text: '─'.repeat(n - end), tone: 'faint' });
    line.push({ text: ` ${deg(d.hi)}`, tone: 'text' });
    return line;
  });
}

/** An hour as its tile names it, on a 12-hour clock: "9 AM", "12 PM". */
const hourName = (hour: number) => `${hour % 12 || 12} ${hour < 12 ? 'AM' : 'PM'}`;

/** An hour as one sentence, for a screen reader. A partly cloudy night says so: only a tile has to call it a moon. */
function plainHour(h: WeatherHour): WeatherLine {
  const word = KIND_WORD[weatherKind(h.code, true)].toLowerCase();
  const rain = showsRain(h) ? `, ${rainOf(h)}% chance of ${chanceOf(h)}` : '';
  return [{ text: `${hourName(h.hour)}: ${word}, ${deg(h.temp)}${rain}`, tone: 'text' }];
}

/** One line across a row of tiles: what `cell` says of each hour, in columns. */
function tileLine(row: readonly WeatherHour[], tone: WeatherTone, cell: (h: WeatherHour) => string): WeatherLine {
  const cells = row.map((h) => cell(h).padEnd(TILE_WIDTH));
  return [{ text: cells.join('').trimEnd(), tone }];
}

/** A row of tiles side by side. The line for the chance of rain is there only when one of the hours shows it. */
function tileRow(row: readonly WeatherHour[]): WeatherLine[] {
  const lines = [
    tileLine(row, 'muted', (h) => hourName(h.hour)),
    tileLine(row, 'text', (h) => TILE_WORD[weatherKind(h.code, h.day)]),
    tileLine(row, 'text', (h) => deg(h.temp)),
  ];
  if (row.some(showsRain)) lines.push(tileLine(row, 'accent', (h) => (showsRain(h) ? `${rainOf(h)}%` : '')));
  return lines;
}

/** The hours in tiles, as many a row as `width` holds, with a line between the rows. */
function tileRows(list: readonly WeatherHour[], width: number): WeatherLine[] {
  const perRow = Math.max(1, Math.floor(width / TILE_WIDTH));
  const lines: WeatherLine[] = [];
  for (let i = 0; i < list.length; i += perRow) {
    // A space, because Ink gives a line without text no height.
    if (i) lines.push([{ text: ' ', tone: 'text' }]);
    lines.push(...tileRow(list.slice(i, i + perRow)));
  }
  return lines;
}

/** What the tiles are of. The date is named unless they are today's, which only a forecast that is not `stale` says. */
function hoursHeading(w: WeatherDisplay, hours: WeatherHours, stale: boolean): WeatherLine {
  const today = !stale && hours.date === w.days[0].date;
  return [{ text: partHeading(hours.part, today, dayName(hours.date, false)), tone: 'text' }];
}

/**
 * The terminal's weather card for a forecast already checked by readWeatherDisplay. `width` is the columns its lines
 * may take; `now` is the clock to judge its age by. `plain` (a screen reader) leaves out the icon and writes each day
 * or hour as a sentence; `art: false` (no colour) leaves out only the icon. `light` picks the icon colours for a light
 * terminal background.
 */
export function weatherCard(
  w: WeatherDisplay,
  o: { width: number; now: number; plain?: boolean; art?: boolean; light?: boolean },
): WeatherCardLines {
  const plain = o.plain ?? false;
  const kind = w.now ? weatherKind(w.now.code, w.now.day) : weatherKind(cardDay(w).code, true);
  const stale = o.now - w.at > STALE_MS;
  const dayLines = () =>
    plain ? w.days.map((d, i) => plainDay(d, i === 0 && !stale)) : dayRows(w.days, o.width, stale);
  const hourLines = (hours: WeatherHours) => [
    hoursHeading(w, hours, stale),
    ...(plain ? hours.list.map(plainHour) : tileRows(hours.list, o.width)),
  ];
  const card: WeatherCardLines = {
    facts: factLines(w),
    days: w.hours || w.days.length < 2 ? [] : dayLines(),
    hours: w.hours ? hourLines(w.hours) : [],
  };
  if (!plain && (o.art ?? true))
    card.icon = halfBlocks(weatherIcon(kind, 0), o.light ? WEATHER_ICON_LIGHT : WEATHER_ICON_DARK);
  if (stale) card.stale = `Forecast from ${fetchedAt(w.at)}`;
  return card;
}
