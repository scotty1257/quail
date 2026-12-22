import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { WEATHER_ICON_DARK, weatherIcon } from '../src/art/weather';
import { WEATHER_KINDS, type WeatherDisplay } from '../src/interaction/weather';
import { PixelArt } from '../web/src/pixel/Art';
import { QUAIL_ROOM, SCENE_H, type SceneRect, SKY, sceneShelter, weatherScene } from '../web/src/pixel/weatherscene';
import { WeatherView } from '../web/src/views/WeatherView';
import { artPixel, artWidth, dayName, forecastFrom, weatherCard } from '../web/src/weather';
import { contrast, declared, lengthPx, token } from './css';

/** Sunday 20 December 2026, 17:14 UTC. */
const AT = Date.UTC(2026, 11, 20, 17, 14);
const SOON = AT + 60_000;

const ONE: WeatherDisplay = {
  kind: 'weather',
  place: 'Portland, Oregon',
  imperial: true,
  at: AT,
  now: { temp: 46, feels: 43, code: 63, wind: 12, day: true },
  days: [{ date: '2026-12-20', code: 63, hi: 49, lo: 42, rain: 85, sunset: '16:30' }],
};

const day = (date: string, code: number, hi: number, lo: number, rain: number) => ({
  date,
  code,
  hi,
  lo,
  rain,
  sunset: '16:31',
});
const WEEK: WeatherDisplay = {
  ...ONE,
  days: [
    ONE.days[0],
    day('2026-12-21', 61, 48, 41, 80),
    day('2026-12-22', 2, 52, 38, 20),
    day('2026-12-23', 0, 50, 33, 5),
    day('2026-12-24', 0, 46, 31, 19),
    day('2026-12-25', 73, 36, 28, 60),
    day('2026-12-26', 2, 41, 29, 15),
  ],
};

const card = (w: WeatherDisplay, now = SOON, locale = 'en-GB') => weatherCard(w, { now, locale, timeZone: 'UTC' });
const draw = (w: WeatherDisplay, now = SOON) =>
  renderToStaticMarkup(createElement(WeatherView, { weather: w, now, locale: 'en-GB', timeZone: 'UTC' }));
const count = (haystack: string, needle: string) => haystack.split(needle).length - 1;

describe('the card for one day', () => {
  const view = card(ONE);

  it('leads with the temperature now, the condition in words and the place', () => {
    expect(view).toMatchObject({ temp: '46°', condition: 'Rain', place: 'Portland, Oregon', scene: 'rain' });
  });

  it('lists feels like, the chance of rain, the wind and the sunset, then a range from low to high', () => {
    expect(view.facts.map((f) => f.text)).toEqual([
      'Feels like 43°',
      '85% chance of rain',
      'Wind 12 mph',
      'Sunset 16:30',
    ]);
    expect(view.facts.find((f) => f.wet)?.text).toBe('85% chance of rain');
    expect(view.range).toMatchObject({ low: 'Low 42°', high: 'High 49°', left: 0, right: 0 });
    // 46° between 42° and 49°: four sevenths of the way along.
    expect(view.range?.now).toBeCloseTo((4 / 7) * 100);
    expect(view.days).toEqual([]);
  });

  it('says snow for a snowy day, and gives the wind in km/h when the units are metric', () => {
    const snowy = { ...ONE, imperial: false, days: [{ ...ONE.days[0], code: 73 }] };
    expect(card(snowy).facts.map((f) => f.text)).toContain('85% chance of snow');
    expect(card(snowy).facts.map((f) => f.text)).toContain('Wind 12 km/h');
  });

  it('formats the sunset in the place’s own time, in the reader’s locale', () => {
    expect(card(ONE, SOON, 'en-US').facts.at(-1)?.text).toMatch(/^Sunset 4:30\sPM$/u);
  });

  it('draws the facts and the range under the scene, with no day rows', () => {
    const out = draw(ONE);
    expect(out).toContain('class="weather-facts"');
    expect(out).toContain('>Feels like 43°<');
    expect(out).toContain('>Low 42°<');
    expect(out).toContain('>High 49°<');
    expect(count(out, 'class="weather-now-dot"')).toBe(1);
    expect(out).not.toContain('class="weather-days"');
    expect(out).toMatch(/<b class="weather-temp">46°<\/b>/);
  });

  it('heads a forecast with no weather now by the day’s high, with no dot and no feels like', () => {
    const { now: _, ...later } = ONE;
    const view = card(later);
    expect(view.temp).toBe('49°');
    expect(view.range?.now).toBeUndefined();
    expect(view.facts.map((f) => f.text)).toEqual(['85% chance of rain', 'Sunset 16:30']);
    expect(count(draw(later), 'class="weather-now-dot"')).toBe(0);
  });
});

describe('the card for a week', () => {
  const view = card(WEEK);

  it('gives each day its weekday and date, and says which is today', () => {
    expect(view.days.map((d) => d.name)).toEqual([
      'Today, Sun 20 Dec',
      'Mon 21 Dec',
      'Tue 22 Dec',
      'Wed 23 Dec',
      'Thu 24 Dec',
      'Fri 25 Dec',
      'Sat 26 Dec',
    ]);
    expect(draw(WEEK)).toContain('<span>Mon 21 Dec</span>');
  });

  it('puts every bar on one scale, from the coldest low to the warmest high', () => {
    // 28° (Fri) to 52° (Tue): 24 degrees.
    const at = (v: number) => ((v - 28) / 24) * 100;
    for (const [i, d] of WEEK.days.entries()) {
      expect(view.days[i].left).toBeCloseTo(at(d.lo));
      expect(view.days[i].right).toBeCloseTo(100 - at(d.hi));
    }
    expect(view.days[5].left).toBe(0);
    expect(view.days[2].right).toBe(0);
  });

  it('gives today alone the dot for now, and the chance of rain only from 20%', () => {
    expect(view.days.map((d) => d.now !== undefined)).toEqual([true, false, false, false, false, false, false]);
    expect(view.days[0].now).toBeCloseTo(((46 - 28) / 24) * 100);
    expect(view.days.map((d) => d.rain)).toEqual(['85%', '80%', '20%', undefined, undefined, '60%', undefined]);
  });

  it('draws a row a day with a moving pixel icon, and no facts or range', () => {
    const out = draw(WEEK);
    expect(count(out, 'class="weather-day"')).toBe(7);
    expect(count(out, 'class="pixel-art weather-icon"')).toBe(7);
    expect(count(out, 'class="weather-now-dot"')).toBe(1);
    expect(out).not.toContain('class="weather-facts"');
    expect(out).not.toContain('class="weather-range"');
  });

  it('draws each icon at frame 0 on a server, as under Reduce Motion', () => {
    const out = draw(WEEK);
    const still = renderToStaticMarkup(
      createElement(PixelArt, { rows: weatherIcon('rain', 0), palette: WEATHER_ICON_DARK, className: 'weather-icon' }),
    );
    expect(out).toContain(still);
  });

  it('names a day from its date in UTC, so the reader’s time zone cannot move it', () => {
    for (const tz of ['Pacific/Kiritimati', 'Pacific/Pago_Pago', 'UTC']) {
      vi.stubEnv('TZ', tz);
      expect(dayName('2026-12-21', 1, 'en-US')).toBe('Mon, Dec 21');
      expect(dayName('2026-12-26', 6, 'en-US')).toBe('Sat, Dec 26');
    }
    expect(dayName('2026-12-21', 0, 'en-US')).toBe('Today, Mon, Dec 21');
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });
});

describe('an old forecast', () => {
  it('says when it was fetched once it is more than an hour old', () => {
    expect(forecastFrom(AT, AT + 60 * 60_000, 'en-GB', 'UTC')).toBeUndefined();
    expect(forecastFrom(AT, AT + 61 * 60_000, 'en-GB', 'UTC')).toBe('Forecast from Sun 20 Dec, 17:14');
    expect(draw(ONE, AT + 2 * 60 * 60_000)).toContain('>Forecast from Sun 20 Dec, 17:14<');
    expect(draw(ONE)).not.toContain('Forecast from');
  });

  it('names its first day by the date, since that day may no longer be today', () => {
    expect(card(WEEK, AT + 26 * 60 * 60_000).days[0].name).toBe('Sun 20 Dec');
  });
});

describe('what a screen reader hears', () => {
  it('hides the drawing and reads one summary of the weather now, the range and each day', () => {
    const out = draw(WEEK);
    expect(out).toMatch(/<div class="weather-card" aria-hidden="true"><div class="weather-scene"><canvas /);
    const summary = out.match(/<figcaption class="sr-only">(.*?)<\/figcaption>/)?.[1] ?? '';
    expect(summary).toContain('Portland, Oregon: 46°, rain.');
    expect(summary).toContain('Today, Sun 20 Dec: rain, low 42°, high 49°, 85% chance of rain.');
    expect(summary).toContain('Fri 25 Dec: snow, low 28°, high 36°, 60% chance of snow.');
  });

  it('reads the facts of a one-day card', () => {
    expect(card(ONE).summary).toBe(
      'Portland, Oregon: 46°, rain. Feels like 43°. Low 42°, high 49°, 85% chance of rain. Wind 12 mph. Sunset 16:30.',
    );
  });
});

describe('the art pixel', () => {
  it('is 4px in a desktop column and 3px under 600px, and the scene covers the card in whole art pixels', () => {
    expect([artPixel(800), artPixel(600), artPixel(599), artPixel(343)]).toEqual([4, 4, 3, 3]);
    expect(artWidth(800)).toBe(200);
    expect(artWidth(343)).toBe(115);
  });
});

describe('the scene', () => {
  const W = 160;
  const frames = Array.from({ length: 48 }, (_, f) => f);
  const parts = (rects: SceneRect[], part: SceneRect['part']) => rects.filter((r) => r.part === part);

  it('paints nothing outside the canvas, in whole art pixels, for every kind, theme and frame', () => {
    for (const kind of WEATHER_KINDS)
      for (const theme of ['light', 'dark'] as const)
        for (const f of [0, 7, 37, 300, 12_345]) {
          for (const r of weatherScene(W, kind, theme, f)) {
            expect([r.x, r.y, r.w, r.h].every(Number.isInteger)).toBe(true);
            expect(r.w).toBeGreaterThan(0);
            expect(r.h).toBeGreaterThan(0);
            expect(r.x).toBeGreaterThanOrEqual(0);
            expect(r.y).toBeGreaterThanOrEqual(0);
            expect(r.x + r.w).toBeLessThanOrEqual(W);
            expect(r.y + r.h).toBeLessThanOrEqual(SCENE_H);
          }
        }
  });

  it('draws the same picture for the same frame', () => {
    expect(weatherScene(W, 'snow', 'dark', 9)).toEqual(weatherScene(W, 'snow', 'dark', 9));
  });

  it('stands the quail on the ground at the right, in every kind', () => {
    for (const kind of WEATHER_KINDS) {
      const bird = parts(weatherScene(W, kind, 'light', 0), 'quail');
      expect(bird.length).toBeGreaterThan(0);
      expect(Math.max(...bird.map((r) => r.x + r.w))).toBeLessThanOrEqual(W);
      expect(Math.min(...bird.map((r) => r.x))).toBeGreaterThan(W / 2);
    }
  });

  it('holds an umbrella over the quail in rain and storm, which stops every drop', () => {
    for (const kind of ['rain', 'storm'] as const)
      for (const f of frames) {
        const rects = weatherScene(W, kind, 'dark', f);
        expect(parts(rects, 'umbrella').length).toBeGreaterThan(0);
        expect(parts(rects, 'drop').length).toBeGreaterThan(0);
        const shelter = sceneShelter(W);
        const under = [...parts(rects, 'drop'), ...parts(rects, 'splash')].filter(
          (r) => r.x + r.w > shelter.left && r.x < shelter.right && r.y + r.h > shelter.top + 1,
        );
        expect(under).toEqual([]);
      }
    expect(parts(weatherScene(W, 'clear', 'dark', 0), 'umbrella')).toEqual([]);
  });

  it('caps the quail with snow in snow, on white ground, with no umbrella', () => {
    const rects = weatherScene(W, 'snow', 'light', 0);
    expect(parts(rects, 'cap').length).toBeGreaterThan(0);
    expect(parts(rects, 'flake').length).toBeGreaterThan(0);
    expect(parts(rects, 'umbrella')).toEqual([]);
    expect(parts(weatherScene(W, 'rain', 'light', 0), 'cap')).toEqual([]);
  });

  it('puts a moon and stars in a clear night, and a sun in a clear day', () => {
    const night = weatherScene(W, 'night', 'light', 0);
    expect(parts(night, 'moon').length).toBeGreaterThan(0);
    expect(parts(night, 'star').length).toBeGreaterThan(0);
    expect(parts(night, 'sun')).toEqual([]);
    const day = weatherScene(W, 'clear', 'light', 0);
    expect(parts(day, 'sun').length).toBeGreaterThan(0);
    expect(parts(day, 'moon')).toEqual([]);
  });

  it('strikes a bolt now and then in a storm, and never flashes the whole card', () => {
    const bolts = frames.filter((f) => parts(weatherScene(W, 'storm', 'dark', f), 'bolt').length > 0);
    expect(bolts.length).toBeGreaterThan(0);
    expect(bolts.length).toBeLessThan(frames.length / 4);
    const sky = (f: number) => parts(weatherScene(W, 'storm', 'dark', f), 'sky');
    expect(sky(bolts[0])).toEqual(sky(0));
  });

  it('drifts the clouds in whole pixels as the frames go by', () => {
    const clouds = (f: number) => parts(weatherScene(W, 'cloudy', 'dark', f), 'cloud');
    expect(clouds(0)).not.toEqual(clouds(16));
    expect(parts(weatherScene(W, 'fog', 'dark', 0), 'fog').length).toBeGreaterThan(0);
  });

  it('keeps the words over the sky readable: the text colour on every sky at 4.5:1, in both themes', () => {
    const ink = token('color-text-primary');
    for (const theme of ['light', 'dark'] as const)
      for (const kind of WEATHER_KINDS) {
        // A night sky is dark in both themes, so its words are the dark theme's (color-scheme: dark on the scene).
        const words = theme === 'dark' || kind === 'night' ? ink.dark : ink.light;
        for (const sky of SKY[theme][kind])
          expect(contrast(words, sky), `${theme} ${kind} ${sky}`).toBeGreaterThan(4.5);
      }
  });
});

describe('the words over the sky', () => {
  it('keeps the quail, its umbrella and its snow cap within QUAIL_ROOM art pixels of the right edge', () => {
    for (const W of [115, 160, 200])
      for (const kind of WEATHER_KINDS)
        for (const r of weatherScene(W, kind, 'dark', 0))
          if (['quail', 'pole', 'umbrella', 'cap'].includes(r.part))
            expect(r.x, `${kind} ${r.part}`).toBeGreaterThanOrEqual(W - QUAIL_ROOM);
  });

  it('stop short of the quail at every art pixel size, so a long place never runs over the bird', () => {
    const end = declared('.weather-headline', 'inset-inline-end');
    expect(end).toBeDefined();
    for (const pixel of ['calc(var(--spacing-0-5) * 2)', 'calc(var(--spacing-0-5) * 1.5)']) {
      const px = lengthPx(pixel);
      expect(lengthPx(end ?? '', { 'quail-pixel': pixel })).toBeGreaterThanOrEqual(QUAIL_ROOM * px);
    }
    expect(declared('.weather[data-narrow] .weather-headline', 'inset-inline-end')).toBeUndefined();
  });

  it('keeps the condition and the place to one line each, cut with an ellipsis', () => {
    for (const selector of ['.weather-condition', '.weather-place']) {
      expect(declared(selector, 'white-space'), selector).toBe('nowrap');
      expect(declared(selector, 'overflow'), selector).toBe('hidden');
      expect(declared(selector, 'text-overflow'), selector).toBe('ellipsis');
    }
    const long = { ...ONE, place: 'San Francisco, California, United States of America, North America' };
    const out = draw(long);
    expect(out).toContain(`<span class="weather-place">${long.place}</span>`);
    expect(out).toContain('<span class="weather-condition">Rain</span>');
    // The summary keeps the whole name, for a screen reader.
    expect(out).toContain(`<figcaption class="sr-only">${long.place}: 46°`);
  });
});

describe('the sun and the moon', () => {
  const overlaps = (a: SceneRect, b: SceneRect) =>
    a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;

  it('sit in the quail’s corner at every width, clear of the words, and never on the bird', () => {
    // Frames 0 to 15 swap the long and short rays; 44 to 47 are a clear day's bob.
    const frames = [...Array.from({ length: 16 }, (_, f) => f), 44, 45, 46, 47];
    for (const W of [115, 160, 200])
      for (const kind of ['clear', 'partly', 'night'] as const)
        for (const theme of ['light', 'dark'] as const)
          for (const f of frames) {
            const rects = weatherScene(W, kind, theme, f);
            const lights = rects.filter((r) => r.part === 'sun' || r.part === 'moon');
            expect(lights.length, `${W} ${kind}`).toBeGreaterThan(0);
            const bird = rects.filter((r) => ['quail', 'pole', 'umbrella', 'cap'].includes(r.part));
            for (const light of lights) {
              expect(light.x, `${W} ${kind} ${f}`).toBeGreaterThanOrEqual(W - QUAIL_ROOM);
              expect(
                bird.filter((b) => overlaps(light, b)),
                `${W} ${kind} ${theme} ${f}`,
              ).toEqual([]);
            }
          }
  });
});
