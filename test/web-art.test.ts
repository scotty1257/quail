import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { EGG_H, EGG_W } from '../src/art/egg';
import { FEATHERS_DARK, FEATHERS_LIGHT, SPRITE, SPRITE_W } from '../src/art/sprite';
import { EmptyNest, NestWithEgg, PixelArt, Quail } from '../web/src/pixel/Art';
import { NEST, NEST_BACK, NEST_DARK, NEST_EGG, NEST_FRONT, NEST_H, NEST_LIGHT, NEST_W } from '../web/src/pixel/nest';
import { QUAIL, QUAIL_DARK, QUAIL_H, QUAIL_LIGHT, QUAIL_W } from '../web/src/pixel/quail';

const html = (el: Parameters<typeof renderToStaticMarkup>[0]) => renderToStaticMarkup(el);
const HEX = /^#[0-9a-f]{6}$/;

/** The characters a grid uses, without the see-through '.'. */
const inks = (rows: string[]) => [...new Set(rows.join(''))].filter((ch) => ch !== '.').sort();

/** What is wrong with a grid and its two palettes; nothing when every pixel has a colour in both themes. */
function gridFaults(rows: string[], width: number, palettes: Record<string, string>[]): string[] {
  const faults: string[] = [];
  rows.forEach((row, y) => {
    if (row.length !== width) faults.push(`row ${y} is ${row.length} wide, not ${width}`);
  });
  for (const palette of palettes) {
    for (const ch of inks(rows)) if (!HEX.test(palette[ch] ?? '')) faults.push(`'${ch}' has no #rrggbb colour`);
  }
  return faults;
}

/** The grid an svg's rects paint, as rows of fill colours ('.' where nothing is painted). */
function painted(markup: string, width: number, height: number): string[][] {
  const grid = Array.from({ length: height }, () => Array<string>(width).fill('.'));
  for (const m of markup.matchAll(/<rect ([^>]*?)\/?>/g)) {
    const attr = (name: string) => new RegExp(`(?:^| )${name}="([^"]*)"`).exec(m[1])?.[1] ?? '';
    for (let x = +attr('x'); x < +attr('x') + +attr('width'); x++) grid[+attr('y')][x] = attr('fill');
  }
  return grid;
}

const colours = (rows: string[], palette: Record<string, string>) =>
  rows.map((row) => Array.from(row, (ch) => (ch === '.' ? '.' : palette[ch])));

describe("home's quail", () => {
  it('is drawn on a grid twice as fine as the small sprite, every pixel coloured in both themes', () => {
    expect([QUAIL_W, QUAIL_H]).toEqual([40, 32]);
    expect([QUAIL_W, QUAIL_H]).toEqual([SPRITE_W * 2, SPRITE.length * 2]);
    expect(gridFaults(QUAIL, QUAIL_W, [QUAIL_DARK, QUAIL_LIGHT])).toEqual([]);
    expect(Object.keys(QUAIL_LIGHT).sort()).toEqual(Object.keys(QUAIL_DARK).sort());
    // No palette entry is left over from a part the art no longer draws.
    expect(Object.keys(QUAIL_DARK).sort()).toEqual(inks(QUAIL));
  });

  it("keeps the small sprite's feathers and adds shading steps between them", () => {
    for (const [ch, colour] of Object.entries(FEATHERS_DARK)) expect(QUAIL_DARK[ch], ch).toBe(colour);
    // The light page softens the belly's scales, which read as spots at this size; the rest are the small bird's.
    for (const [ch, colour] of Object.entries(FEATHERS_LIGHT)) {
      if (ch !== 'S') expect(QUAIL_LIGHT[ch], ch).toBe(colour);
    }
    const steps = (rows: string[], palette: Record<string, string>) =>
      new Set(inks(rows).map((ch) => palette[ch])).size;
    for (const [big, small] of [
      [QUAIL_DARK, FEATHERS_DARK],
      [QUAIL_LIGHT, FEATHERS_LIGHT],
    ]) {
      expect(steps(QUAIL, big)).toBeGreaterThanOrEqual(steps(SPRITE, small) + 8);
    }
    // It is not the small sprite doubled: doubled art repeats every pixel in 2 by 2 blocks.
    const doubled = SPRITE.flatMap((row) => {
      const wide = Array.from(row, (ch) => ch + ch).join('');
      return [wide, wide];
    });
    expect(QUAIL).not.toEqual(doubled);
  });

  it('faces right with its plume over the bill, and stands on two legs on the bottom row', () => {
    const find = (ch: string) =>
      QUAIL.flatMap((row, y) => Array.from(row, (c, x) => (c === ch ? [{ x, y }] : [])).flat());
    const eye = find('e');
    const bill = find('b');
    const plume = find('k');
    expect(Math.min(...bill.map((p) => p.x))).toBeGreaterThan(Math.max(...eye.map((p) => p.x)));
    // The topknot: the top rows are plume alone, and it reaches forward past the eye.
    expect(inks(QUAIL.slice(0, 3))).toEqual(['k']);
    expect(Math.max(...plume.map((p) => p.x))).toBeGreaterThan(Math.max(...eye.map((p) => p.x)));
    expect(Math.max(...plume.map((p) => p.y))).toBeLessThan(Math.min(...eye.map((p) => p.y)));
    expect(inks([QUAIL[QUAIL_H - 1]])).toEqual(['l']);
    expect(QUAIL[QUAIL_H - 1].match(/l+/g)).toHaveLength(2);
  });

  it('Quail repaints the grid as an svg in whole art pixels, hidden from readers and sized by its class', () => {
    const out = html(createElement(Quail, { className: 'quail-lg' }));
    expect(painted(out, QUAIL_W, QUAIL_H)).toEqual(colours(QUAIL, QUAIL_DARK));
    expect(out).toMatch(/^<svg class="pixel-art pixel-quail quail-lg"/);
    expect(out).toContain(`viewBox="0 0 ${QUAIL_W} ${QUAIL_H}"`);
    expect(out).toContain('shape-rendering="crispEdges"');
    expect(out).toContain('aria-hidden="true"');
    expect(out).not.toContain('style=');
  });
});

describe('the nest', () => {
  it('is two layers on one 48 by 20 grid, every pixel coloured in both themes', () => {
    expect([NEST_W, NEST_H]).toEqual([48, 20]);
    for (const layer of [NEST_BACK, NEST_FRONT, NEST]) {
      expect(layer).toHaveLength(NEST_H);
      expect(gridFaults(layer, NEST_W, [NEST_DARK, NEST_LIGHT])).toEqual([]);
    }
    expect(Object.keys(NEST_LIGHT).sort()).toEqual(Object.keys(NEST_DARK).sort());
    expect(Object.keys(NEST_DARK).sort()).toEqual(inks(NEST));
  });

  it('has a far rim with a hollow and a near wall over it, which together are the empty nest', () => {
    // The hollow is behind; nothing of it is in the layer drawn over an egg.
    expect(inks(NEST_BACK)).toContain('o');
    expect(inks(NEST_FRONT)).not.toContain('o');
    NEST.forEach((row, y) => {
      Array.from(row, (ch, x) =>
        expect(ch, `${x},${y}`).toBe(NEST_FRONT[y][x] === '.' ? NEST_BACK[y][x] : NEST_FRONT[y][x]),
      );
    });
    // Twigs in at least four tones, lit straw to shadow: a weave, not a flat shape.
    for (const tone of ['a', 'b', 'c', 'd', 'e']) expect(inks(NEST)).toContain(tone);
    // A shallow bowl: more than twice as wide as tall, widest near the rim and narrowing to its base.
    const width = (row: string) => row.replace(/^\.+|\.+$/g, '').length;
    expect(Math.max(...NEST.map(width))).toBe(NEST_W);
    expect(width(NEST[NEST_H - 3])).toBeLessThan(NEST_W * 0.7);
  });

  it('seats the egg over the middle of the hollow, its lowest rows behind the near wall', () => {
    expect(NEST_EGG.x * 2 + EGG_W).toBe(NEST_W);
    // The egg's rows, counted on the nest's grid: it stands `up` rows above it and ends EGG_H - up rows down.
    const bottom = EGG_H - NEST_EGG.up;
    for (let x = NEST_EGG.x + 2; x < NEST_EGG.x + EGG_W - 2; x++) {
      const wallTop = NEST_FRONT.findIndex((row) => row[x] !== '.');
      const hollowTop = NEST_BACK.findIndex((row) => row[x] === 'o');
      // The wall starts above the egg's foot (so it hides it) and below the hollow's far edge (so the egg shows).
      expect(wallTop, `column ${x}`).toBeGreaterThan(hollowTop);
      expect(bottom - wallTop, `column ${x}`).toBeGreaterThanOrEqual(2);
      expect(bottom, `column ${x}`).toBeLessThan(NEST_H);
    }
  });

  it('EmptyNest is the whole nest as one svg, hidden from readers', () => {
    const out = html(createElement(EmptyNest, { className: 'nest-sm' }));
    expect(painted(out, NEST_W, NEST_H)).toEqual(colours(NEST, NEST_DARK));
    expect(out).toMatch(/^<svg class="pixel-art pixel-nest nest-sm"/);
    expect(out).toContain(`viewBox="0 0 ${NEST_W} ${NEST_H}"`);
    expect(out).toContain('aria-hidden="true"');
  });

  it('NestWithEgg stacks the far rim, the spinning egg and the near wall, in that order', () => {
    const out = html(createElement(NestWithEgg, {}));
    const [back = '', front = ''] = out.match(/<svg\b.*?<\/svg>/g) ?? [];
    expect(painted(back, NEST_W, NEST_H)).toEqual(colours(NEST_BACK, NEST_DARK));
    expect(painted(front, NEST_W, NEST_H)).toEqual(colours(NEST_FRONT, NEST_DARK));
    expect(out).toMatch(
      /^<span class="nest-with-egg" aria-hidden="true"><svg class="pixel-art pixel-nest nest-back".*<\/svg><canvas class="pixel-egg nest-egg"[^>]*><\/canvas><svg class="pixel-art pixel-nest nest-front".*<\/svg><\/span>$/,
    );
  });

  it('PixelArt draws one rect for each run of a colour', () => {
    const out = html(createElement(PixelArt, { rows: ['aab', '.b.'], palette: { a: '#111111', b: '#222222' } }));
    expect(out.match(/<rect /g)).toHaveLength(3);
    expect(out).toContain('<rect x="0" y="0" width="2" height="1" fill="#111111">');
    expect(out).toContain('viewBox="0 0 3 2"');
  });
});

describe('the art in the stylesheet', () => {
  const CSS = readFileSync(join(__dirname, '..', 'web', 'src', 'app.css'), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
  /** The last declaration of `property` in rules whose selector list names `selector` as written. */
  const declared = (selector: string, property: string): string | undefined =>
    [...CSS.matchAll(/([^{}]+)\{([^}]*)\}/g)]
      .filter((m) => m[1].split(',').some((s) => s.trim() === selector))
      .flatMap((m) => [...m[2].matchAll(/(?:^|;)\s*([\w-]+):\s*([^;]+)/g)].filter((d) => d[1] === property))
      .map((d) => d[2].trim())
      .at(-1);

  it('sizes each drawing by its own grid, in whole art pixels with hard edges', () => {
    expect(declared('.pixel-quail', 'width')).toBe(`calc(var(--quail-pixel) * ${QUAIL_W})`);
    expect(declared('.pixel-quail', 'height')).toBe(`calc(var(--quail-pixel) * ${QUAIL_H})`);
    expect(declared('.pixel-nest', 'width')).toBe(`calc(var(--quail-pixel) * ${NEST_W})`);
    expect(declared('.pixel-nest', 'height')).toBe(`calc(var(--quail-pixel) * ${NEST_H})`);
    expect(declared('.pixel-art', 'image-rendering')).toBe('pixelated');
    expect(declared('.pixel-art', 'flex')).toBe('none');
  });

  it("draws home's quail at 4px an art pixel: 160 by 128, larger than the 120 by 96 bird it replaces", () => {
    // --spacing-0-5 is 2px (test/web-style.test.ts reads it from Astryx).
    expect(declared('.quail-lg', '--quail-pixel')).toBe('calc(var(--spacing-0-5) * 2)');
    expect(QUAIL_W * 4).toBeGreaterThan(SPRITE_W * 6);
  });

  it("places the egg in the nest by the art's own numbers", () => {
    expect(declared('.nest-with-egg', 'padding-block-start')).toBe(`calc(var(--quail-pixel) * ${NEST_EGG.up})`);
    expect(declared('.nest-egg', 'inset-inline-start')).toBe(`calc(var(--quail-pixel) * ${NEST_EGG.x})`);
    expect(declared('.nest-egg', 'inset-block-start')).toBe('0');
    expect(declared('.nest-front', 'position')).toBe('absolute');
    expect(declared('.nest-front', 'inset-block-end')).toBe('0');
  });

  it("scales the Projects page's nest with the window in whole pixels, between 3px and 8px an art pixel", () => {
    expect(declared('.nest-action', 'container-type')).toBe('inline-size');
    // By the page's width and by the window's height, whichever is tighter: a wide, short window (1100 by 732) must
    // not give the nest half its height. The height is the shell's own, which follows a phone's keyboard.
    expect(declared('.nest-button', '--quail-pixel')?.replace(/\s+/g, ' ')).toBe(
      'clamp( calc(var(--spacing-0-5) * 1.5), round(down, min(calc(100cqi / 88), calc(var(--viewport-height, 100dvh) / 120)), 1px), var(--spacing-2) )',
    );
  });
});
