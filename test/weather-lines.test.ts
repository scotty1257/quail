import chalk from 'chalk';
import { renderToString } from 'ink';
import { createElement } from 'react';
import stringWidth from 'string-width';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { WEATHER_ICON_DARK, WEATHER_ICON_LIGHT, weatherIcon } from '../src/art/weather';
import type { WeatherDisplay, WeatherHour, WeatherPart } from '../src/interaction/weather';
import { look } from '../src/style';
import { ToolLine } from '../src/ui/components';
import { dayName, halfBlocks, iconRuns, weatherCard } from '../src/ui/weatherlines';

const plain = (s: string) => s.replace(/\x1b\[[0-9;]*m/g, '').replace(/\x1b\][^\x07]*\x07/g, '');
const text = (line: { text: string }[]) => line.map((s) => s.text).join('');

const AT = Date.UTC(2026, 11, 21, 17, 14);
const day = { date: '2026-12-21', code: 61, hi: 49, lo: 42, rain: 85, sunset: '16:31' };
const one: WeatherDisplay = {
  kind: 'weather',
  place: 'Portland, Oregon',
  imperial: true,
  at: AT,
  now: { temp: 46, feels: 41, code: 63, wind: 12, day: true },
  days: [day],
};
/** Monday 21 December to Sunday 27 December 2026, warming then cooling. */
const week: WeatherDisplay = {
  ...one,
  days: [
    day,
    { date: '2026-12-22', code: 3, hi: 50, lo: 40, rain: 10, sunset: '16:32' },
    { date: '2026-12-23', code: 0, hi: 55, lo: 38, rain: 0, sunset: '16:32' },
    { date: '2026-12-24', code: 71, hi: 36, lo: 30, rain: 60, sunset: '16:33' },
    { date: '2026-12-25', code: 95, hi: 47, lo: 41, rain: 90, sunset: '16:33' },
    { date: '2026-12-26', code: 45, hi: 44, lo: 39, rain: 20, sunset: '16:34' },
    { date: '2026-12-27', code: 2, hi: 48, lo: 35, rain: 19, sunset: '16:35' },
  ],
};

const morning: WeatherHour[] = [
  { hour: 9, temp: 42, code: 61, rain: 60, day: true },
  { hour: 10, temp: 43, code: 61, rain: 40, day: true },
  { hour: 11, temp: 45, code: 3, rain: 10, day: true },
];
/** The forecast of a question about part of a day: today of one day's forecast, or a later day of the week's. */
const byHour = (list: WeatherHour[], part: WeatherPart = 'morning', date = day.date): WeatherDisplay => ({
  ...(date === day.date ? one : week),
  hours: { date, part, list },
});
/** Hours `from` to 23, each cloudy with no chance of rain unless `rain` gives it one. */
const until = (from: number, rain: Record<number, number> = {}): WeatherHour[] =>
  Array.from({ length: 24 - from }, (_, i) => from + i).map((hour) => ({
    hour,
    temp: 40,
    code: 3,
    ...(rain[hour] === undefined ? {} : { rain: rain[hour] }),
    day: hour < 17,
  }));

describe('the icon as half blocks', () => {
  const palette = { a: '#111111', b: '#222222' };

  it('draws two pixel rows a line: upper half in the foreground, lower half in the background', () => {
    const lines = halfBlocks(['ab.a', 'ba..'], palette);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toEqual([
      { char: '▀', fg: '#111111', bg: '#222222' },
      { char: '▀', fg: '#222222', bg: '#111111' },
      { char: ' ' },
      { char: '▀', fg: '#111111' },
    ]);
  });

  it('draws a lower half alone with the lower block, and an unknown key as see-through', () => {
    expect(halfBlocks(['.z', 'ab'], palette)[0]).toEqual([
      { char: '▄', fg: '#111111' },
      { char: '▄', fg: '#222222' },
    ]);
  });

  it('turns a 14 by 14 icon into 7 lines of 14 cells', () => {
    const lines = halfBlocks(weatherIcon('rain', 0), WEATHER_ICON_DARK);
    expect(lines).toHaveLength(7);
    expect(lines.every((l) => l.length === 14)).toBe(true);
  });

  it('joins cells of one style into runs, so a line is a few pieces of text', () => {
    const runs = iconRuns([{ char: ' ' }, { char: ' ' }, { char: '▀', fg: '#1' }, { char: '▀', fg: '#1' }]);
    expect(runs).toEqual([{ text: '  ' }, { text: '▀▀', fg: '#1' }]);
  });
});

describe('day names', () => {
  it('gives each day its short weekday and date, read in UTC, and says which is today', () => {
    expect(dayName('2026-12-21', true)).toBe('Today, Mon 21 Dec');
    expect(dayName('2026-12-22', false)).toBe('Tue 22 Dec');
    expect(dayName('2027-01-03', false)).toBe('Sun 3 Jan');
  });
});

describe('the card for one day', () => {
  it('has the icon, the weather now, the high and low, the chance of rain and the wind, and no day rows', () => {
    const card = weatherCard(one, { width: 80, now: AT });
    expect(card.icon).toHaveLength(7);
    expect(card.facts.map(text)).toEqual(['46° rain', 'High 49°  Low 42°', '85% chance of rain', 'Wind 12 mph']);
    expect(card.days).toEqual([]);
    expect(card.stale).toBeUndefined();
  });

  it('says snow for a snowy day, and km/h in metric', () => {
    const snowy = { ...one, imperial: false, days: [{ ...day, code: 73 }] };
    const facts = weatherCard(snowy, { width: 80, now: AT }).facts.map(text);
    expect(facts[2]).toBe('85% chance of snow');
    expect(facts[3]).toBe('Wind 12 km/h');
  });

  it('leaves out a chance of rain the forecast does not give (#374)', () => {
    const unknown = { ...day, rain: undefined };
    const facts = weatherCard({ ...one, days: [unknown] }, { width: 80, now: AT }).facts.map(text);
    expect(facts).toEqual(['46° rain', 'High 49°  Low 42°', 'Wind 12 mph']);
    const rows = weatherCard({ ...week, days: [unknown, ...week.days.slice(1)] }, { width: 80, now: AT }).days;
    expect(text(rows[0])).not.toMatch(/%|NaN/);
    expect(text(rows[3])).toContain('60%');
  });

  it('leads with the day when the forecast has no weather now', () => {
    const facts = weatherCard({ ...one, now: undefined }, { width: 80, now: AT }).facts.map(text);
    expect(facts).toEqual(['Rain', 'High 49°  Low 42°', '85% chance of rain']);
  });

  it('says when it was fetched once it is over an hour old', () => {
    const at = new Date(2026, 11, 20, 9, 14).getTime();
    expect(weatherCard({ ...one, at }, { width: 80, now: at + 60 * 60_000 }).stale).toBeUndefined();
    expect(weatherCard({ ...one, at }, { width: 80, now: at + 61 * 60_000 }).stale).toBe(
      'Forecast from Sun 20 Dec, 9:14 AM',
    );
    const evening = new Date(2026, 11, 20, 21, 5).getTime();
    expect(weatherCard({ ...one, at: evening }, { width: 80, now: evening + 86_400_000 }).stale).toBe(
      'Forecast from Sun 20 Dec, 9:05 PM',
    );
  });
});

describe('the card for a week', () => {
  const card = weatherCard(week, { width: 80, now: AT });
  const rows = card.days.map(text);

  it('has a row a day, each with its weekday and date', () => {
    expect(rows.map((r) => r.split(/\s{2,}/)[0])).toEqual([
      'Today, Mon 21 Dec',
      'Tue 22 Dec',
      'Wed 23 Dec',
      'Thu 24 Dec',
      'Fri 25 Dec',
      'Sat 26 Dec',
      'Sun 27 Dec',
    ]);
    expect(rows[0]).toMatch(/^Today, Mon 21 Dec\s+Rain\s+85%\s+42° [─━]+ 49°$/);
    expect(rows[3]).toContain('Snow');
    expect(rows[4]).toContain('Thunderstorms');
  });

  it('shows the chance of rain only when it is 20% or more', () => {
    expect(rows[5]).toContain('20%');
    expect(rows[6]).not.toContain('19%');
    expect(rows[1]).not.toContain('10%');
  });

  it('puts every bar on one scale, from the coldest low to the warmest high', () => {
    const bars = rows.map((r) => r.replace(/^.*?° /, '').replace(/ -?\d+°$/, ''));
    const width = bars[0].length;
    expect(bars.every((b) => b.length === width)).toBe(true);
    // Thursday holds the coldest low, so its warm part starts at the left edge; Wednesday the warmest high.
    expect(bars[3].startsWith('━')).toBe(true);
    expect(bars[2].endsWith('━')).toBe(true);
    expect(bars[0].startsWith('─')).toBe(true);
    expect(bars[0].endsWith('─')).toBe(true);
    // The bars line up: every row is as wide as the first.
    expect(new Set(rows.map((r) => stringWidth(r))).size).toBe(1);
  });

  it('draws the warm part of the bar in the warning colour and the rest faint', () => {
    const tones = new Set(card.days[0].filter((s) => /[─━]/.test(s.text)).map((s) => `${s.text[0]}${s.tone}`));
    expect(tones).toEqual(new Set(['─faint', '━warn']));
  });

  it('shortens the bar on a narrow terminal, and leaves the words out when even that will not fit', () => {
    const wide = weatherCard(week, { width: 120, now: AT }).days.map(text);
    const narrow = weatherCard(week, { width: 50, now: AT }).days.map(text);
    const tiny = weatherCard(week, { width: 40, now: AT }).days.map(text);
    expect(stringWidth(narrow[0])).toBeLessThanOrEqual(50);
    expect(stringWidth(narrow[0])).toBeLessThan(stringWidth(wide[0]));
    expect(narrow[0]).toContain('Rain');
    expect(stringWidth(tiny[0])).toBeLessThanOrEqual(40);
    expect(tiny[0]).not.toContain('Rain');
    expect(tiny[0]).toMatch(/━/);
    // "Today, " goes before the condition words do; the weekday and date always stay.
    expect(narrow[0]).toMatch(/^Mon 21 Dec /);
    expect(tiny[0]).toMatch(/^Mon 21 Dec /);
  });

  it('does not call the first day today once the forecast is old', () => {
    const later = AT + 26 * 3_600_000;
    expect(text(weatherCard(week, { width: 80, now: later }).days[0])).toMatch(/^Mon 21 Dec /);
    expect(text(weatherCard(week, { width: 80, now: later, plain: true }).days[0])).toMatch(/^Mon 21 Dec: rain/);
  });
});

describe('the card for part of a day', () => {
  const lines = (w: WeatherDisplay, o: { width?: number; now?: number; plain?: boolean } = {}) =>
    weatherCard(w, { width: 80, now: AT, ...o }).hours.map(text);

  it('has a tile an hour in columns under the heading, and no day rows or high and low', () => {
    const card = weatherCard(byHour(morning), { width: 80, now: AT });
    expect(card.hours.map(text)).toEqual([
      'This morning',
      '9 AM    10 AM   11 AM',
      'Rain    Rain    Cloud',
      '42°     43°     45°',
      '60%     40%',
    ]);
    expect(card.days).toEqual([]);
    expect(card.facts.map(text)).toEqual(['46° rain', '85% chance of rain', 'Wind 12 mph']);
    expect(card.icon).toHaveLength(7);
  });

  it('has no tiles when the question was not about part of a day', () => {
    expect(weatherCard(one, { width: 80, now: AT }).hours).toEqual([]);
    expect(weatherCard(week, { width: 80, now: AT }).hours).toEqual([]);
  });

  it('is a single tile for the last hour of a period', () => {
    expect(lines(byHour(morning.slice(2)))).toEqual(['This morning', '11 AM', 'Cloud', '45°']);
  });

  it('colours the chance as the day rows do, the hour muted and the temperature as text', () => {
    const [, ...tile] = weatherCard(byHour(morning), { width: 80, now: AT }).hours;
    expect(tile.map((line) => line.map((seg) => seg.tone))).toEqual([['muted'], ['text'], ['text'], ['accent']]);
  });

  it('has a short word for each kind of weather, a moon for a clear night', () => {
    const codes: [number, boolean, string][] = [
      [0, true, 'Sun'],
      [0, false, 'Moon'],
      [2, true, 'Partly'],
      [3, true, 'Cloud'],
      [45, true, 'Fog'],
      [61, true, 'Rain'],
      [71, true, 'Snow'],
      [95, true, 'Storm'],
    ];
    const list = codes.map(([code, isDay], i) => ({ hour: 6 + i, temp: 40, code, day: isDay }));
    expect(lines(byHour(list, 'rest'))[2].split(/\s+/)).toEqual(codes.map(([, , word]) => word));
  });

  it('writes noon and midnight on a 12-hour clock', () => {
    const at = (hour: number) => lines(byHour([{ hour, temp: 40, code: 3, day: true }], 'rest'))[1];
    expect([0, 1, 11, 12, 13, 23].map(at)).toEqual(['12 AM', '1 AM', '11 AM', '12 PM', '1 PM', '11 PM']);
  });

  it('keeps the columns apart for the widest numbers', () => {
    const cold = [9, 10].map((hour) => ({ hour, temp: -40, code: 2, rain: 100, day: true }));
    expect(lines(byHour(cold)).slice(1)).toEqual(['9 AM    10 AM', 'Partly  Partly', '-40°    -40°', '100%    100%']);
  });

  it('shows a chance from 20%, and leaves its line out of a row where no hour reaches it', () => {
    const rainAt = (rain?: number) => lines(byHour([{ hour: 9, temp: 42, code: 61, rain, day: true }]));
    expect(rainAt(20)).toContain('20%');
    expect(rainAt(19)).toHaveLength(4);
    expect(rainAt()).toHaveLength(4);
    expect(lines(byHour(until(18, { 23: 30 }), 'evening'), { width: 32 })).toEqual([
      'This evening',
      '6 PM    7 PM    8 PM    9 PM',
      'Cloud   Cloud   Cloud   Cloud',
      '40°     40°     40°     40°',
      ' ',
      '10 PM   11 PM',
      'Cloud   Cloud',
      '40°     40°',
      '        30%',
    ]);
  });

  it('wraps the tiles onto more rows, never wider than the terminal gives it', () => {
    const rest = byHour(until(8, { 9: 60, 20: 100 }), 'rest');
    const tilesIn = (row: string) => row.match(/\d+ [AP]M/g)?.length;
    for (const [width, rows] of [
      [80, [10, 6]],
      [40, [5, 5, 5, 1]],
      [39, [4, 4, 4, 4]],
    ] as const) {
      const card = lines(rest, { width });
      expect(Math.max(...card.map((l) => stringWidth(l)))).toBeLessThanOrEqual(width);
      expect(card.filter((l) => / [AP]M/.test(l)).map(tilesIn)).toEqual(rows);
      expect(card.filter((l) => !l.trim())).toHaveLength(rows.length - 1);
    }
    expect(lines(rest, { width: 7 }).filter((l) => / [AP]M/.test(l))).toHaveLength(16);
  });

  it('has only the weather now beside the icon for a later day, and names the day over the tiles', () => {
    const card = weatherCard(byHour(morning, 'morning', '2026-12-22'), { width: 80, now: AT });
    expect(card.facts.map(text)).toEqual(['46° rain', 'Wind 12 mph']);
    expect(text(card.hours[0])).toBe('Tue 22 Dec, morning');
    expect(card.days).toEqual([]);
    expect(lines(byHour(until(0), 'rest', '2026-12-22'))[0]).toBe('Tue 22 Dec');
  });

  it('leads with the day of the tiles when the forecast has no weather now', () => {
    const later = { ...byHour(morning, 'morning', '2026-12-24'), now: undefined };
    const card = weatherCard(later, { width: 80, now: AT });
    expect(card.facts.map(text)).toEqual(['Snow']);
    expect(card.icon).toEqual(halfBlocks(weatherIcon('snow', 0), WEATHER_ICON_DARK));
    const today = weatherCard({ ...byHour(morning), now: undefined }, { width: 80, now: AT });
    expect(today.facts.map(text)).toEqual(['Rain', '85% chance of rain']);
  });

  it('names the period of a fresh forecast for today, and the date of an old one', () => {
    const heading = (part: WeatherPart, now = AT) => lines(byHour(until(18), part), { now })[0];
    expect((['rest', 'afternoon', 'evening', 'night'] as const).map((part) => heading(part))).toEqual([
      'Rest of today',
      'This afternoon',
      'This evening',
      'Tonight',
    ]);
    expect(heading('night', AT + 60 * 60_000)).toBe('Tonight');
    expect(heading('night', AT + 61 * 60_000)).toBe('Mon 21 Dec, night');
    expect(heading('rest', AT + 61 * 60_000)).toBe('Mon 21 Dec');
  });

  it('is a sentence an hour for a screen reader', () => {
    expect(lines(byHour(morning), { plain: true })).toEqual([
      'This morning',
      '9 AM: rain, 42°, 60% chance of rain',
      '10 AM: rain, 43°, 40% chance of rain',
      '11 AM: overcast, 45°',
    ]);
    const night = [
      { hour: 21, temp: 30, code: 73, rain: 70, day: false },
      { hour: 22, temp: 29, code: 2, rain: 19, day: false },
      { hour: 23, temp: 28, code: 0, day: false },
    ];
    expect(lines(byHour(night, 'night'), { plain: true })).toEqual([
      'Tonight',
      '9 PM: snow, 30°, 70% chance of snow',
      '10 PM: partly cloudy, 29°',
      '11 PM: clear, 28°',
    ]);
  });
});

describe('the card under a weather row', () => {
  const props = (result: Record<string, unknown>) => ({ name: 'weather', label: 'here', risk: 'network', result });
  const render = (p: Record<string, unknown>, columns = 100) =>
    plain(renderToString(createElement(ToolLine, p as never), { columns }));
  let level: typeof chalk.level;
  beforeEach(() => {
    level = chalk.level;
    chalk.level = 3;
    vi.useFakeTimers();
    vi.setSystemTime(AT);
  });
  afterEach(() => {
    chalk.level = level;
    look.light = false;
    vi.useRealTimers();
    vi.unstubAllEnvs();
  });

  it('draws the icon beside the weather now', () => {
    const lines = render(props({ output: 'text', summary: 'rain, 46°F', weather: one })).split('\n');
    expect(lines[1]).toBe('  ⎿ rain, 46°F');
    const card = lines.slice(2, 9);
    expect(card.some((l) => /[▀▄]/.test(l))).toBe(true);
    expect(card.some((l) => l.includes('46° rain'))).toBe(true);
    expect(card.some((l) => l.includes('Wind 12 mph'))).toBe(true);
    expect(lines.join('\n')).not.toContain('Today');
  });

  it('adds a row a day for a week', () => {
    const out = render(props({ output: 'text', summary: 'rain, 46°F', weather: week }));
    for (const name of ['Today, Mon 21 Dec', 'Tue 22 Dec', 'Sun 27 Dec']) expect(out).toContain(`${name} `);
    expect(out).toContain('━');
  });

  it('adds the heading and a tile an hour for part of a day', () => {
    const out = render(props({ output: 'text', summary: 'rain, 46°F', weather: byHour(morning) }));
    const rows = out.split('\n').map((l) => l.trim());
    const at = rows.indexOf('This morning');
    expect(rows.slice(at - 1, at + 5)).toEqual([
      '',
      'This morning',
      '9 AM    10 AM   11 AM',
      'Rain    Rain    Cloud',
      '42°     43°     45°',
      '60%     40%',
    ]);
    expect(out).toContain('46° rain');
    expect(out).not.toMatch(/High|[─━]/);
  });

  it('keeps a blank line between two rows of tiles, and every line inside a narrow terminal', () => {
    const weather = byHour(until(8, { 9: 60 }), 'rest');
    const rows = render({ ...props({ output: 'text', weather }), width: 40 }, 40).split('\n');
    const second = rows.findIndex((l) => l.trim().startsWith('12 PM'));
    expect(rows.slice(second - 2, second).map((l) => l.trim())).toEqual(['60%', '']);
    expect(Math.max(...rows.map((l) => stringWidth(l)))).toBeLessThanOrEqual(40);
    // Inside the row's two-column indent the tiles have 38 columns, so four fit and none is broken over two lines.
    expect(rows.filter((l) => / [AP]M/.test(l)).map((l) => l.match(/ [AP]M/g)?.length)).toEqual([4, 4, 4, 4]);
  });

  it('uses the icon colours for the terminal theme', () => {
    const raw = (light: boolean) => {
      look.light = light;
      return renderToString(createElement(ToolLine, props({ output: 'text', weather: one }) as never), {
        columns: 100,
      });
    };
    const hex = (h: string) => {
      const n = Number.parseInt(h.slice(1), 16);
      return `${(n >> 16) & 255};${(n >> 8) & 255};${n & 255}`;
    };
    expect(raw(false)).toContain(hex(WEATHER_ICON_DARK.w));
    expect(raw(true)).toContain(hex(WEATHER_ICON_LIGHT.w));
  });

  it('shows nothing for a failed call or a forecast that does not check out', () => {
    expect(render(props({ output: 'No such place', isError: true, weather: one }))).not.toMatch(/[▀▄]|Wind/);
    const bad = { ...one, days: [{ ...day, hi: 900 }] };
    expect(render(props({ output: 'text', summary: 'done', weather: bad }))).not.toMatch(/[▀▄]|Wind/);
    expect(render(props({ output: 'text', summary: 'done', weather: 'sunny' }))).not.toMatch(/[▀▄]|Wind/);
  });

  it('is drawn for a result replayed from a saved conversation, with how old it is', () => {
    const at = AT - 3 * 3_600_000;
    const out = render(props({ output: '', summary: 'earlier', weather: { ...one, at } }));
    expect(out).toContain('46° rain');
    expect(out).toContain('Forecast from ');
  });

  it('is plain lines for a screen reader: no icon and no bars', () => {
    vi.stubEnv('INK_SCREEN_READER', 'true');
    const out = render(props({ output: 'text', summary: 'rain, 46°F', weather: week }));
    expect(out).not.toMatch(/[▀▄─━]/);
    expect(out).toContain('46° rain');
    expect(out).toContain('Today, Mon 21 Dec: rain, 85% chance of rain, low 42°, high 49°');
    expect(out).toContain('Tue 22 Dec: overcast, low 40°, high 50°');
    const hours = render(props({ output: 'text', summary: 'rain, 46°F', weather: byHour(morning) }));
    expect(hours).not.toMatch(/[▀▄─━]/);
    expect(hours).toContain('9 AM: rain, 42°, 60% chance of rain');
  });

  it('leaves the icon out when the terminal has no colour', () => {
    chalk.level = 0;
    const out = render(props({ output: 'text', weather: one }));
    expect(out).not.toMatch(/[▀▄]/);
    expect(out).toContain('46° rain');
  });
});
