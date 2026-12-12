import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { bands, colorAt } from '../src/art/colour';
import { EGG_FRAMES, EGG_H, EGG_W, eggAngle, eggPixels } from '../src/art/egg';
import { FRAME_MS, flowT, SHIMMER_WIDTH, TWINKLE } from '../src/art/motion';
import { DARK_PALETTE, twilightStops } from '../src/art/palette';
import { FEATHERS_DARK, SPRITE, WORDMARK, WORDMARK_W } from '../src/art/sprite';
import { bandIndex } from '../web/src/pixel/bands';
import { Egg, eggRgba } from '../web/src/pixel/Egg';
import { FlowText } from '../web/src/pixel/FlowText';
import { frameAt } from '../web/src/pixel/frame';
import { PixelStatus } from '../web/src/pixel/PixelStatus';
import { Shimmer } from '../web/src/pixel/Shimmer';
import { Sprite } from '../web/src/pixel/Sprite';
import { StepGradient } from '../web/src/pixel/StepGradient';
import { iconSvg } from '../web/src/pixel/svg';
import { Twinkle } from '../web/src/pixel/Twinkle';
import { Wordmark } from '../web/src/pixel/Wordmark';

const ICON_PATH = join(__dirname, '..', 'web', 'icon.svg');
const ICON_BACKGROUND = '#1a1625';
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

  it('Wordmark repaints to the wordmark in the twilight gradient', () => {
    const out = html(createElement(Wordmark));
    const grid = WORDMARK.map((row) => Array.from(row, () => '.'));
    const stops = twilightStops(DARK_PALETTE);
    for (const r of rects(out)) {
      expect(r.fill).toBe(colorAt(stops, r.x / (WORDMARK_W - 1)));
      for (let y = r.y; y < r.y + r.height; y++) grid[y][r.x] = '#';
    }
    expect(grid.map((row) => row.join(''))).toEqual(WORDMARK);
    expect(out).toContain('viewBox="0 0 25 10"');
    expect(out).not.toContain('style=');
  });

  it('eggRgba is the egg as RGBA bytes, with only the speckles moving', () => {
    const f0 = eggRgba(0, false);
    expect(f0).toHaveLength(EGG_W * EGG_H * 4);
    const px = eggPixels(eggAngle(0), false);
    const alpha = (b: Uint8ClampedArray) => Array.from(b).filter((_, i) => i % 4 === 3);
    expect(alpha(f0)).toEqual(px.flat().map((c) => (c ? 255 : 0)));
    const y = px.findIndex((row) => row.some(Boolean));
    const x = px[y].findIndex(Boolean);
    const hex = px[y][x] as string;
    const o = (y * EGG_W + x) * 4;
    expect(Array.from(f0.slice(o, o + 3))).toEqual([1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16)));
    const f16 = eggRgba(16, false);
    expect(Array.from(f16)).not.toEqual(Array.from(f0));
    expect(alpha(f16)).toEqual(alpha(f0));
    expect(Array.from(eggRgba(EGG_FRAMES, false))).toEqual(Array.from(f0));
  });

  it('Egg is a 14 by 16 hidden canvas', () => {
    const out = html(createElement(Egg));
    expect(out).toContain('<canvas');
    expect(out).toContain('class="pixel-egg"');
    expect(out).toContain(`width="${EGG_W}"`);
    expect(out).toContain(`height="${EGG_H}"`);
    expect(out).toContain('aria-hidden="true"');
  });

  it('frameAt is zero when reduced and a floor division otherwise', () => {
    expect(frameAt(99999, 110, true)).toBe(0);
    expect(frameAt(0, 110, false)).toBe(0);
    expect(frameAt(219, 110, false)).toBe(1);
    expect(frameAt(220, 110, false)).toBe(2);
  });

  it('bandIndex wraps and matches the stepped colours', () => {
    const stops = twilightStops(DARK_PALETTE);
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
    const copy = /<span aria-hidden="true">(.*)<\/span><\/span>$/.exec(out)?.[1] ?? '';
    const classes = [...copy.matchAll(/<span class="([^"]+)">(.)<\/span>/g)].map((m) => [m[2], m[1]]);
    expect(classes).toEqual([
      ['a', `tw-${bandIndex(flowT(0, 4, 5))}`],
      ['b', `tw-${bandIndex(flowT(1, 4, 5))}`],
      ['c', `tw-${bandIndex(flowT(3, 4, 5))}`],
    ]);
    expect(copy).toContain('</span> <span');
    expect(out).not.toContain('style=');
  });

  it('Shimmer lights the characters near its head', () => {
    const text = 'abcdefghij';
    const out = html(createElement(Shimmer, { text, frame: 6 }));
    const copy = /<span aria-hidden="true">(.*)<\/span><\/span>$/.exec(out)?.[1] ?? '';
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

  it('Twinkle, PixelStatus and StepGradient', () => {
    expect(html(createElement(Twinkle, { frame: 3 }))).toContain(`>${TWINKLE[3]}</span>`);
    const status = html(createElement(PixelStatus, { state: 'error' }));
    expect(status).toContain('class="px-status px-status-error"');
    expect(status).toContain('<span class="sr-only">Failed</span>');
    const classes = [...html(createElement(StepGradient, { phase: 3 })).matchAll(/<i class="([^"]+)"/g)].map(
      (m) => m[1],
    );
    expect(classes).toEqual(Array.from({ length: 10 }, (_, i) => `tw-${(i + 3) % 10}`));
    expect(FRAME_MS).toBeGreaterThan(0);
  });

  it('the app icon is the sprite on the page background', () => {
    expect(readFileSync(ICON_PATH, 'utf8')).toBe(iconSvg(FEATHERS_DARK, ICON_BACKGROUND));
    const manifest = JSON.parse(readFileSync(join(__dirname, '..', 'web', 'manifest.webmanifest'), 'utf8'));
    expect(manifest.theme_color).toBe(ICON_BACKGROUND);
    expect(manifest.background_color).toBe(ICON_BACKGROUND);
  });
});
