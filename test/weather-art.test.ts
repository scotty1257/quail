import { describe, expect, it } from 'vitest';
import {
  WEATHER_ICON_DARK,
  WEATHER_ICON_LIGHT,
  WEATHER_ICON_PERIOD,
  WEATHER_ICON_SIZE,
  weatherIcon,
} from '../src/art/weather';
import { WEATHER_KINDS } from '../src/interaction/weather';

/** Every frame an icon has before it repeats. */
const framesOf = (kind: (typeof WEATHER_KINDS)[number]) =>
  Array.from({ length: WEATHER_ICON_PERIOD[kind] }, (_, f) => weatherIcon(kind, f));

describe('the weather icons', () => {
  it('has a period for every kind', () => {
    expect(Object.keys(WEATHER_ICON_PERIOD).sort()).toEqual([...WEATHER_KINDS].sort());
  });

  it.each(WEATHER_KINDS)('draws every frame of %s 14 by 14 in palette colours only', (kind) => {
    const keys = new Set(['.', ...Object.keys(WEATHER_ICON_DARK)]);
    for (const grid of framesOf(kind)) {
      expect(grid).toHaveLength(WEATHER_ICON_SIZE);
      for (const row of grid) {
        expect(row).toHaveLength(WEATHER_ICON_SIZE);
        for (const ch of row) expect(keys.has(ch), `${kind}: ${ch}`).toBe(true);
      }
      expect(grid.join('').replaceAll('.', '').length).toBeGreaterThan(0);
    }
  });

  it('names the same colours in the light palette as the dark, as hex', () => {
    expect(Object.keys(WEATHER_ICON_LIGHT).sort()).toEqual(Object.keys(WEATHER_ICON_DARK).sort());
    for (const colour of [...Object.values(WEATHER_ICON_DARK), ...Object.values(WEATHER_ICON_LIGHT)])
      expect(colour).toMatch(/^#[0-9a-f]{6}$/);
  });

  it('moves the kinds that move, and repeats after its period', () => {
    for (const kind of WEATHER_KINDS) {
      const frames = framesOf(kind).map((g) => g.join('\n'));
      expect(new Set(frames).size > 1, kind).toBe(WEATHER_ICON_PERIOD[kind] > 1);
      expect(weatherIcon(kind, WEATHER_ICON_PERIOD[kind] + 1)).toEqual(weatherIcon(kind, 1));
    }
  });

  it('takes any frame number, negative or fractional, as the clock gives it', () => {
    expect(weatherIcon('rain', -1)).toEqual(weatherIcon('rain', WEATHER_ICON_PERIOD.rain - 1));
    expect(weatherIcon('clear', 4.7)).toEqual(weatherIcon('clear', 4));
  });

  it('draws the sun, the moon, the drops, the flakes and the bolt in their own colours', () => {
    const has = (kind: (typeof WEATHER_KINDS)[number], ch: string) => weatherIcon(kind, 0).join('').includes(ch);
    expect(has('clear', 'y')).toBe(true);
    expect(has('night', 'm')).toBe(true);
    expect(has('night', 'y')).toBe(false);
    expect(has('partly', 'y') && has('partly', 'w')).toBe(true);
    expect(has('rain', 'r')).toBe(true);
    expect(has('snow', 's') && !has('snow', 'r')).toBe(true);
    expect(has('storm', 'y') && has('storm', 'r')).toBe(true);
    expect(has('fog', 'v')).toBe(true);
  });

  it('draws the clear sky as the sun with its rays', () => {
    expect(weatherIcon('clear', 0)).toEqual([
      '..............',
      '..............',
      '.......y......',
      '...y.......y..',
      '.....yyyy.....',
      '....yyyyyy....',
      '....yyyyyy....',
      '..y.yyyyyy..y.',
      '....yyyyyy....',
      '.....yyyy.....',
      '..............',
      '...y.......y..',
      '.......y......',
      '..............',
    ]);
  });
});
