import chalk from 'chalk';
import { renderToString } from 'ink';
import { createElement } from 'react';
import stringWidth from 'string-width';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { WEATHER_ICON_DARK, WEATHER_ICON_LIGHT, weatherIcon } from '../src/art/weather';
import type { WeatherDisplay } from '../src/interaction/weather';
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
  });

  it('leaves the icon out when the terminal has no colour', () => {
    chalk.level = 0;
    const out = render(props({ output: 'text', weather: one }));
    expect(out).not.toMatch(/[▀▄]/);
    expect(out).toContain('46° rain');
  });
});
