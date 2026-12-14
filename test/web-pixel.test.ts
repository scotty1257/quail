import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { bands, colorAt, mix } from '../src/art/colour';
import { EGG_FRAMES, EGG_H, EGG_W, eggAngle, eggPixels } from '../src/art/egg';
import { flowT, SHIMMER_WIDTH, SPINNER, TWINKLE } from '../src/art/motion';
import { DARK_PALETTE, rampStops } from '../src/art/palette';
import { FEATHERS_DARK, FEATHERS_LIGHT, SPRITE } from '../src/art/sprite';
import { bandIndex } from '../web/src/pixel/bands';
import { Egg, eggRgba } from '../web/src/pixel/Egg';
import { FlowSpinner } from '../web/src/pixel/FlowSpinner';
import { FlowText } from '../web/src/pixel/FlowText';
import { frameAt, frameSubscriber, subscribeFrame } from '../web/src/pixel/frame';
import { QUAIL_DARK, QUAIL_LIGHT, shades } from '../web/src/pixel/quail';
import { Shimmer } from '../web/src/pixel/Shimmer';
import { Sprite } from '../web/src/pixel/Sprite';
import { iconSvg } from '../web/src/pixel/svg';
import { Twinkle } from '../web/src/pixel/Twinkle';

const ICON_PATH = join(__dirname, '..', 'web', 'icon.svg');
const ICON_BACKGROUND = '#1a1815';
/** `npm run icon` sets UPDATE_ICON=1 to rewrite web/icon.svg from the art module before the comparison. */
if (process.env.UPDATE_ICON === '1') writeFileSync(ICON_PATH, iconSvg(FEATHERS_DARK, ICON_BACKGROUND));

const html = (el: Parameters<typeof renderToStaticMarkup>[0]) => renderToStaticMarkup(el);

/** The rects of an svg's markup as { x, y, width, height, fill }. */
function rects(markup: string) {
  return [...markup.matchAll(/<rect ([^>]*?)\/?>/g)].map((m) => {
    const attr = (name: string) => new RegExp(`(?:^| )${name}="([^"]*)"`).exec(m[1])?.[1] ?? '';
    return { x: +attr('x'), y: +attr('y'), width: +attr('width'), height: +attr('height'), fill: attr('fill') };
  });
}

/** The copy a reader never hears: the aria-hidden half of a FlowText or Shimmer. */
const hiddenCopy = (out: string) => /<span aria-hidden="true">(.*)<\/span><\/span>$/.exec(out)?.[1] ?? '';

describe("the quail's colours", () => {
  it('colours the bird as a California quail', () => {
    expect(FEATHERS_LIGHT).toEqual({
      k: '#2e2622',
      h: '#7d6b5b',
      w: '#fbf8f2',
      e: '#1b1614',
      f: '#1b1614',
      b: '#3a302a',
      g: '#5f7290',
      z: '#c8d2df',
      B: '#7f90a8',
      t: '#44536a',
      s: '#efe3cc',
      S: '#9a4b2c',
      l: '#3a302a',
    });
    expect(FEATHERS_DARK).toEqual({
      k: '#6b584a',
      h: '#9a8572',
      w: '#f4efe6',
      e: '#0f0d0c',
      f: '#0f0d0c',
      b: '#8a7a6c',
      g: '#7d90ad',
      z: '#d5dde8',
      B: '#9aabc3',
      t: '#5d6d86',
      s: '#e9dcc4',
      S: '#c0673f',
      l: '#8a7a6c',
    });
  });

  it('shades the large quail a step off its feathers', () => {
    for (const f of [FEATHERS_LIGHT, FEATHERS_DARK]) {
      const s = shades(f);
      expect(s.C).toBe(mix(f.B, '#ffffff', 0.2));
      expect(s.D).toBe(mix(f.B, '#000000', 0.2));
      expect(s.K).toBe(mix(f.k, '#000000', 0.2));
      expect(s.n).toBe(mix(f.h, '#ffffff', 0.2));
      expect(s.i).toBe(f.w);
      expect(s.j).toBe(mix(f.g, '#ffffff', 0.2));
      expect(s.p).toBe(mix(f.s, '#000000', 0.2));
    }
    expect(QUAIL_DARK.C).toBe(shades(FEATHERS_DARK).C);
    expect(QUAIL_LIGHT.S).toBe(FEATHERS_LIGHT.S);
  });
});

describe('the pixel components', () => {
  it('Sprite repaints to the terminal sprite', () => {
    const out = html(createElement(Sprite));
    const grid = SPRITE.map((row) => Array.from(row, () => '.'));
    for (const r of rects(out)) for (let x = r.x; x < r.x + r.width; x++) grid[r.y][x] = r.fill;
    const expected = SPRITE.map((row) => Array.from(row, (ch) => (ch === '.' ? '.' : FEATHERS_DARK[ch])));
    expect(grid).toEqual(expected);
    expect(out).toContain('shape-rendering="crispEdges"');
    expect(out).toContain('aria-hidden="true"');
    expect(out).toContain('viewBox="0 0 20 16"');
    expect(out).not.toContain('style=');
  });

  it('eggRgba is the egg as RGBA bytes: the shell opaque, the page showing through, only the speckles moving', () => {
    const f0 = eggRgba(0, false);
    expect(f0).toHaveLength(EGG_W * EGG_H * 4);
    const px = eggPixels(eggAngle(0), false);
    const alpha = (b: Uint8ClampedArray) => Array.from(b).filter((_, i) => i % 4 === 3);
    expect(alpha(f0)).toEqual(px.flat().map((c) => (c ? 255 : 0)));
    expect(alpha(f0)).toContain(0);
    const y = px.findIndex((row) => row.some(Boolean));
    const x = px[y].findIndex(Boolean);
    const hex = px[y][x] as string;
    const o = (y * EGG_W + x) * 4;
    expect(Array.from(f0.slice(o, o + 3))).toEqual([1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16)));
    const f16 = eggRgba(16, false);
    expect(Array.from(f16)).not.toEqual(Array.from(f0));
    expect(alpha(f16)).toEqual(alpha(f0));
    expect(Array.from(eggRgba(EGG_FRAMES, false))).toEqual(Array.from(f0));
    // The light theme's shell is its own colour, on the same outline.
    expect(Array.from(eggRgba(0, true))).not.toEqual(Array.from(f0));
    expect(alpha(eggRgba(0, true))).toEqual(alpha(f0));
  });

  it('Egg is a 14 by 16 canvas hidden from screen readers, sized by the class it is given', () => {
    const out = html(createElement(Egg, { className: 'egg-md' }));
    expect(out).toBe(
      `<canvas class="pixel-egg egg-md" width="${EGG_W}" height="${EGG_H}" aria-hidden="true"></canvas>`,
    );
  });

  it('bandIndex wraps and matches the stepped colours', () => {
    const stops = rampStops(DARK_PALETTE);
    for (const t of [-2.37, -0.01, 0, 0.05, 0.5, 0.99, 1, 1.3, 7.77]) {
      const i = bandIndex(t);
      expect(i).toBeGreaterThanOrEqual(0);
      expect(i).toBeLessThanOrEqual(9);
      const wrapped = ((t % 1) + 1) % 1;
      expect(bands(stops, 10)[i]).toBe(colorAt(stops, Math.floor(wrapped * 10) / 10, true));
    }
  });

  it('FlowText gives the words once to readers and colours the copy by band', () => {
    const out = html(createElement(FlowText, { text: 'ab c', frame: 5 }));
    expect(out.match(/ab c/g)).toHaveLength(1);
    expect(out).toContain('<span class="sr-only">ab c</span>');
    const copy = hiddenCopy(out);
    const classes = [...copy.matchAll(/<span class="([^"]+)">(.)<\/span>/g)].map((m) => [m[2], m[1]]);
    expect(classes).toEqual([
      ['a', `tw-${bandIndex(flowT(0, 4, 5))}`],
      ['b', `tw-${bandIndex(flowT(1, 4, 5))}`],
      ['c', `tw-${bandIndex(flowT(3, 4, 5))}`],
    ]);
    expect(copy).toContain('</span> <span');
    expect(out).not.toContain('style=');
  });

  it('Shimmer lights the characters near its head and gives the words once to readers', () => {
    const text = 'abcdefghij';
    const out = html(createElement(Shimmer, { text, frame: 6 }));
    expect(out).toContain(`<span class="sr-only">${text}</span>`);
    const copy = hiddenCopy(out);
    const lit = [...copy.matchAll(/<span class="(shim-\d)">(.)<\/span>/g)].map((m) => [m[2], m[1]]);
    expect(SHIMMER_WIDTH).toBe(3);
    expect(lit).toEqual([
      ['a', 'shim-2'],
      ['b', 'shim-1'],
      ['c', 'shim-0'],
      ['d', 'shim-1'],
      ['e', 'shim-2'],
    ]);
    expect(copy.replace(/<[^>]+>/g, '')).toBe(text);
  });

  it('Twinkle is the star at its frame, hidden from readers', () => {
    expect(html(createElement(Twinkle, { frame: 3 }))).toBe(
      `<span class="twinkle" aria-hidden="true">${TWINKLE[3]}</span>`,
    );
    expect(html(createElement(Twinkle, { frame: TWINKLE.length }))).toContain(`>${TWINKLE[0]}<`);
  });

  it('FlowSpinner is the braille frame in its twilight band, hidden or named', () => {
    const band = `tw-${bandIndex(flowT(0, 1, 7))}`;
    expect(html(createElement(FlowSpinner, { frame: 7 }))).toBe(
      `<span aria-hidden="true" class="flow-spinner ${band}">${SPINNER[7]}</span>`,
    );
    expect(html(createElement(FlowSpinner, { frame: 7, label: 'Running' }))).toBe(
      // Named, its glyph is hidden inside, as Astryx's Spinner hides its drawing: the name alone is announced.
      `<span role="progressbar" aria-label="Running" class="flow-spinner ${band}"><span aria-hidden="true">${SPINNER[7]}</span></span>`,
    );
    expect(html(createElement(FlowSpinner, { frame: SPINNER.length }))).toContain(`>${SPINNER[0]}<`);
  });

  it('the app icon is the sprite on the page background', () => {
    expect(readFileSync(ICON_PATH, 'utf8')).toBe(iconSvg(FEATHERS_DARK, ICON_BACKGROUND));
    const manifest = JSON.parse(readFileSync(join(__dirname, '..', 'web', 'manifest.webmanifest'), 'utf8'));
    expect(manifest.theme_color).toBe(ICON_BACKGROUND);
    expect(manifest.background_color).toBe(ICON_BACKGROUND);
  });
});

describe('the page clock', () => {
  it('frameAt is zero under reduced motion and a floor division otherwise', () => {
    expect(frameAt(99999, 110, true)).toBe(0);
    expect(frameAt(0, 110, false)).toBe(0);
    expect(frameAt(219, 110, false)).toBe(1);
    expect(frameAt(220, 110, false)).toBe(2);
  });

  /** requestAnimationFrame, cancelAnimationFrame and the reduced-motion query, faked so a test can step them. */
  let pending: Map<number, FrameRequestCallback>;
  let nextId: number;
  let reduced: boolean;
  let motionListeners: Set<() => void>;
  const step = () => {
    const due = [...pending.values()];
    pending.clear();
    for (const cb of due) cb(0);
  };

  beforeEach(() => {
    pending = new Map();
    nextId = 1;
    reduced = false;
    motionListeners = new Set();
    vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => {
      pending.set(nextId, cb);
      return nextId++;
    });
    vi.stubGlobal('cancelAnimationFrame', (id: number) => pending.delete(id));
    vi.stubGlobal('matchMedia', (query: string) => ({
      get matches() {
        return query === '(prefers-reduced-motion: reduce)' && reduced;
      },
      addEventListener: (_: string, fn: () => void) => motionListeners.add(fn),
      removeEventListener: (_: string, fn: () => void) => motionListeners.delete(fn),
    }));
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('runs one animation-frame loop while anything listens, and stops with the last listener', () => {
    const a = vi.fn();
    const b = vi.fn();
    const offA = subscribeFrame(a);
    const offB = subscribeFrame(b);
    expect(pending.size).toBe(1);
    step();
    step();
    expect(a).toHaveBeenCalledTimes(2);
    expect(b).toHaveBeenCalledTimes(2);
    expect(pending.size).toBe(1);
    offA();
    step();
    expect(a).toHaveBeenCalledTimes(2);
    expect(b).toHaveBeenCalledTimes(3);
    offB();
    expect(pending.size).toBe(0);
    expect(motionListeners.size).toBe(0);
  });

  it('stands still under reduced motion, and starts when the owner allows motion again', () => {
    reduced = true;
    const fn = vi.fn();
    const off = subscribeFrame(fn);
    expect(pending.size).toBe(0);
    reduced = false;
    for (const listener of [...motionListeners]) listener();
    expect(fn).toHaveBeenCalled();
    expect(pending.size).toBe(1);
    reduced = true;
    for (const listener of [...motionListeners]) listener();
    expect(pending.size).toBe(0);
    off();
  });

  it('leaves a row that is not live off the clock', () => {
    const off = frameSubscriber(false)(vi.fn());
    expect(pending.size).toBe(0);
    expect(motionListeners.size).toBe(0);
    off();
    expect(frameSubscriber(true)).toBe(subscribeFrame);
  });
});
