import { describe, expect, it } from 'vitest';
import { mix } from '../src/art/colour';
import { pagePalette } from '../src/art/pagethemes';
import { FJORD } from '../src/art/palette';
import {
  artLayout,
  type Box,
  drawMeadow,
  MEADOW_PX,
  type MeadowFrame,
  type MeadowPart,
  type Put,
} from '../web/src/pixel/meadow';
import { luminance } from './css';

/*
 * The meadow behind home (web/src/pixel/meadow.ts), read as the list of rectangles a frame puts down: what is in it
 * by theme, that nothing bright or moving runs behind the words, and that a small page leaves parts out.
 */

type Rect = { x: number; y: number; w: number; h: number; color: string; part: MeadowPart; alpha: number };

const WORDS: Box = { left: 60, top: 86, right: 280, bottom: 182 };
const BASE: MeadowFrame = { width: 340, height: 270, theme: 'light', time: 7.3, words: WORDS };

/** Every rectangle of a frame: the tests' page, with `over` changed. */
function rects(over: Partial<MeadowFrame> = {}): Rect[] {
  const out: Rect[] = [];
  const put: Put = (x, y, w, h, color, part, alpha) => out.push({ x, y, w, h, color, part, alpha });
  drawMeadow({ ...BASE, ...over }, put);
  return out;
}

const of = (list: Rect[], ...parts: MeadowPart[]) => list.filter((r) => parts.includes(r.part));
const has = (list: Rect[], part: MeadowPart) => list.some((r) => r.part === part);
/** Whether a rectangle covers any pixel of `box`. */
const covers = (r: Rect, box: Box) =>
  r.x < box.right && r.x + r.w > box.left && r.y < box.bottom && r.y + r.h > box.top;

/** A list's pixels as 'x,y'. */
const pixels = (list: Rect[]) => {
  const out = new Set<string>();
  for (const r of list)
    for (let x = r.x; x < r.x + r.w; x++) for (let y = r.y; y < r.y + r.h; y++) out.add(`${x},${y}`);
  return out;
};

/** How many separate groups of touching pixels a list makes: birds that do not overlap count one each. */
function groups(list: Rect[]): number {
  const left = pixels(list);
  let count = 0;
  for (const start of left) {
    count++;
    const queue = [start];
    left.delete(start);
    for (let at = queue.pop(); at; at = queue.pop()) {
      const [x, y] = at.split(',').map(Number);
      for (let i = -1; i < 2; i++)
        for (let j = -1; j < 2; j++) if (left.delete(`${x + i},${y + j}`)) queue.push(`${x + i},${y + j}`);
    }
  }
  return count;
}

/** 60 times across two minutes. */
const TIMES = Array.from({ length: 60 }, (_, i) => i * 2.03);
const SKY_PARTS: MeadowPart[] = ['sun', 'moon', 'bird', 'star', 'seed', 'firefly'];

describe('the meadow scene', () => {
  it('draws the same picture for the same frame, in whole art pixels inside the page', () => {
    for (const theme of ['light', 'dark'] as const) {
      const frame = { theme, pointer: { x: 100.4, y: 250.2, strength: 0.6 }, sinceSend: 0.8 };
      const list = rects(frame);
      expect(list).toEqual(rects(frame));
      expect(list.every((r) => [r.x, r.y, r.w, r.h].every(Number.isInteger))).toBe(true);
      expect(list.every((r) => r.x >= 0 && r.y >= 0 && r.w > 0 && r.h > 0)).toBe(true);
      expect(list.every((r) => r.x + r.w <= 340 && r.y + r.h <= 270)).toBe(true);
    }
  });

  it('has a sun and seeds in the light theme, and a moon, stars and fireflies in the dark', () => {
    const light = rects();
    const dark = rects({ theme: 'dark' });
    for (const part of ['sun', 'seed'] as const)
      expect([has(light, part), has(dark, part)], part).toEqual([true, false]);
    for (const part of ['moon', 'star', 'firefly'] as const)
      expect([has(light, part), has(dark, part)], part).toEqual([false, true]);
    for (const part of ['bird', 'grass', 'flower', 'quail', 'chick'] as const)
      expect([has(light, part), has(dark, part)], part).toEqual([true, true]);
  });

  it('flies 15 birds', () => {
    // Birds that overlap or have flown off the edge count short, never long, so the most seen is how many there are.
    const seen = Array.from({ length: 400 }, (_, i) => groups(of(rects({ time: i * 0.37 }), 'bird')));
    expect(Math.max(...seen)).toBe(15);
  });

  it('grows out of the page it is drawn on, whatever the theme', () => {
    const { page, ink } = pagePalette('light', 'solarized-light').roles;
    const solarized = rects({ name: 'solarized-light' });
    expect(new Set(of(solarized, 'bird').map((r) => r.color))).toEqual(new Set([ink]));
    expect(of(solarized, 'grass')[0].color).toBe(mix(page, '#5f8a72', 0.3));
    expect(of(rects(), 'grass')[0].color).toBe(mix(FJORD.light.page, '#5f8a72', 0.3));
  });

  it('draws birds near black by day, and by night darker over the moon than off it', () => {
    expect(new Set(of(rects(), 'bird').map((r) => r.color))).toEqual(new Set([FJORD.light.ink]));
    const over: Rect[] = [];
    const off: Rect[] = [];
    for (let time = 0; time < 60; time += 0.25) {
      const list = rects({ theme: 'dark', time });
      const disc = pixels(of(list, 'moon').filter((r) => r.alpha === 1));
      for (const b of of(list, 'bird')) (disc.has(`${b.x},${b.y}`) ? over : off).push(b);
    }
    expect(over.length).toBeGreaterThan(0);
    const darkest = Math.min(...off.map((b) => luminance(b.color)));
    for (const b of over) expect(luminance(b.color)).toBeLessThan(darkest);
  });

  it.each(['light', 'dark'] as const)('keeps the sky and the drifting lights off the words, in %s', (theme) => {
    for (const time of TIMES) {
      // The pointer pushes birds about, down towards the words included.
      for (const pointer of [undefined, { x: 170, y: 40, strength: 1 }]) {
        const list = of(rects({ theme, time, pointer }), ...SKY_PARTS);
        expect(list.filter((r) => covers(r, WORDS))).toEqual([]);
      }
    }
  });

  it('leaves the birds out of a sky too low for them, and the sun or moon unless it stands beside the words', () => {
    for (const theme of ['light', 'dark'] as const) {
      const low = rects({ theme, words: { ...WORDS, top: 20, right: 300 } });
      expect(of(low, 'bird', 'sun', 'moon')).toEqual([]);
      const narrow = rects({ theme, words: { ...WORDS, top: 20, right: 240 } });
      expect(of(narrow, 'bird')).toEqual([]);
      expect(of(narrow, 'sun', 'moon').length).toBeGreaterThan(0);
    }
  });

  it('puts none of them over the greeting on a page as wide as a phone', () => {
    // 390 by 760 CSS pixels: the column takes the width but for the page's own padding.
    const words = { left: 5, top: 44, right: 125, bottom: 200 };
    for (const theme of ['light', 'dark'] as const) {
      for (const time of TIMES) {
        const list = rects({ width: 130, height: 254, theme, time, words });
        expect(of(list, ...SKY_PARTS).filter((r) => covers(r, words))).toEqual([]);
        expect(of(list, 'sun', 'moon')).toEqual([]);
      }
    }
  });

  it('keeps the grass and the walkers under the words, however little room there is', () => {
    for (const room of [60, 50, 34, 30, 20, 8, 1, 0, -12]) {
      const words = { ...WORDS, bottom: 270 - room };
      for (const time of TIMES.slice(0, 12)) {
        const list = of(rects({ words, time, sinceSend: 1 }), 'grass', 'flower', 'quail', 'chick');
        expect(
          list.filter((r) => r.y < words.bottom),
          `${room} rows`,
        ).toEqual([]);
        if (room < 54) expect(has(list, 'quail'), `${room} rows`).toBe(false);
        if (room < 26) expect(has(list, 'chick'), `${room} rows`).toBe(false);
      }
    }
    expect(has(rects({ words: { ...WORDS, bottom: 240 } }), 'grass')).toBe(true);
  });

  it('shortens the grass in proportion on a short page, rather than cutting its tops off in a line', () => {
    for (const room of [44, 32, 20]) {
      const tops = new Map<number, number>();
      for (const r of of(rects({ words: { ...WORDS, bottom: 270 - room } }), 'grass')) {
        tops.set(r.x, Math.min(tops.get(r.x) ?? Infinity, r.y));
      }
      const cut = [...tops.values()].filter((y) => y <= 270 - room + 1);
      expect(cut.length, `${room} rows`).toBeLessThan(10);
    }
  });

  it('parts the grass near the pointer and leaves the rest alone', () => {
    const still = rects();
    const parted = rects({ pointer: { x: 100, y: 255, strength: 1 } });
    const grass = (list: Rect[], keep: (x: number) => boolean) => of(list, 'grass', 'flower').filter((r) => keep(r.x));
    expect(grass(parted, (x) => Math.abs(x - 100) < 22)).not.toEqual(grass(still, (x) => Math.abs(x - 100) < 22));
    // A blade that leans in from 30 pixels off still ends well short of 50.
    expect(grass(parted, (x) => Math.abs(x - 100) > 50)).toEqual(grass(still, (x) => Math.abs(x - 100) > 50));
    expect(rects({ pointer: { x: 100, y: 255, strength: 0 } })).toEqual(still);
  });

  it('sends the birds up when a message is sent, and has them back within six seconds', () => {
    const birds = (sinceSend?: number) => of(rects({ sinceSend }), 'bird');
    expect(birds(1)).not.toEqual(birds());
    expect(birds(6)).toEqual(birds());
    expect(of(rects({ sinceSend: 1 }), 'grass')).not.toEqual(of(rects(), 'grass'));
    expect(rects({ sinceSend: 6 })).toEqual(rects());
  });

  it('is a complete picture at time 0, the one Reduce Motion holds', () => {
    const whole = pixels(of(rects({ time: 3600 / 7, words: undefined, width: 2000 }), 'quail')).size;
    for (const theme of ['light', 'dark'] as const) {
      const list = rects({ theme, time: 0 });
      const quail = pixels(of(list, 'quail'));
      // Either step of its walk: they differ by the two pixels of a lifted leg.
      expect(Math.abs(quail.size - whole)).toBeLessThanOrEqual(2);
      expect(has(list, 'chick')).toBe(true);
      expect(groups(of(list, 'bird'))).toBeGreaterThanOrEqual(8);
    }
    // On a phone too, where the mockup's place for the quail runs off the edge.
    const phone = rects({ time: 0, width: 130, height: 254, words: { left: 5, top: 60, right: 125, bottom: 190 } });
    expect(Math.abs(pixels(of(phone, 'quail')).size - whole)).toBeLessThanOrEqual(2);
  });

  it('puts nothing on a page with no size, or one not measured yet', () => {
    for (const size of [{ width: 0 }, { height: 0 }, { width: 0, height: 0 }, { width: Number.NaN }])
      expect(rects(size)).toEqual([]);
  });
});

describe('the page in art pixels', () => {
  const edges = (left: number, top: number, right: number, bottom: number) => ({ left, top, right, bottom });

  it('covers the page and boxes the words, measured from its corner and rounded outwards', () => {
    const layout = artLayout(edges(60, 10, 1081, 811), [
      edges(200, 250, 280, 314),
      edges(184, 330, 952, 500),
      edges(184, 516, 700, 548),
    ]);
    expect(layout).toMatchObject({ width: Math.ceil(1021 / MEADOW_PX), height: Math.ceil(801 / MEADOW_PX) });
    const { words } = layout;
    // Nothing of the words is outside the box, and the box keeps only a little air round them.
    expect((words?.left ?? 0) * MEADOW_PX).toBeLessThanOrEqual(124);
    expect((words?.top ?? 0) * MEADOW_PX).toBeLessThanOrEqual(240);
    expect((words?.right ?? 0) * MEADOW_PX).toBeGreaterThanOrEqual(892);
    expect((words?.bottom ?? 0) * MEADOW_PX).toBeGreaterThanOrEqual(538);
    expect((words?.bottom ?? 0) * MEADOW_PX).toBeLessThan(538 + 4 * MEADOW_PX);
  });

  it('has no words when nothing on the page has a size', () => {
    expect(artLayout(edges(0, 0, 300, 300), [edges(0, 0, 0, 0)]).words).toBeUndefined();
    expect(artLayout(edges(0, 0, 0, 0), [])).toEqual({ width: 0, height: 0, words: undefined });
  });
});
