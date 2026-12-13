import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { FEATHERS_DARK, SPRITE } from '../src/art/sprite';
import { Sprite } from '../web/src/pixel/Sprite';
import { iconSvg } from '../web/src/pixel/svg';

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

  it('the app icon is the sprite on the page background', () => {
    expect(readFileSync(ICON_PATH, 'utf8')).toBe(iconSvg(FEATHERS_DARK, ICON_BACKGROUND));
    const manifest = JSON.parse(readFileSync(join(__dirname, '..', 'web', 'manifest.webmanifest'), 'utf8'));
    expect(manifest.theme_color).toBe(ICON_BACKGROUND);
    expect(manifest.background_color).toBe(ICON_BACKGROUND);
  });
});
