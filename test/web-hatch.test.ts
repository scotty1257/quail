import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { EGG_H, EGG_W } from '../src/art/egg';
import { FEATHERS_DARK } from '../src/art/sprite';
import { CAP_ROWS, CHICK, chickRgba, eggRows } from '../web/src/pixel/chick';
import { eggRgba } from '../web/src/pixel/Egg';
import { Hatch } from '../web/src/views/Hatch';

afterEach(() => vi.unstubAllGlobals());

describe('the chick and the egg that hatches it', () => {
  it('is a pixel grid of at most 8 by 7 in down, beak and eye', () => {
    expect(CHICK.length).toBeLessThanOrEqual(7);
    for (const row of CHICK) {
      expect(row.length).toBeLessThanOrEqual(8);
      expect(row).toMatch(/^[.wbe]*$/);
    }
    const letters = new Set(CHICK.join(''));
    for (const l of ['w', 'b', 'e']) expect(letters.has(l)).toBe(true);
  });

  it('colours the chick from the feathers, and leaves the rest clear', () => {
    const rgba = chickRgba(false);
    expect(rgba).toHaveLength(8 * CHICK.length * 4);
    const hex = (o: number) => `#${[0, 1, 2].map((i) => rgba[o + i].toString(16).padStart(2, '0')).join('')}`;
    const eye = CHICK.findIndex((r) => r.includes('e'));
    const o = (eye * 8 + CHICK[eye].indexOf('e')) * 4;
    expect(rgba[o + 3]).toBe(255);
    expect(hex(o)).not.toBe(hex(0));
    expect(rgba[3]).toBe(0);
    expect(Array.from(chickRgba(true))).not.toEqual(Array.from(chickRgba(false)));
  });

  it('cuts the cap from the egg’s top five art rows, fully speckled, and the base from the rest', () => {
    const egg = eggRgba(false);
    expect(CAP_ROWS).toBe(5);
    const cap = eggRows(egg, 0, CAP_ROWS);
    const base = eggRows(egg, CAP_ROWS, EGG_H);
    expect(cap).toHaveLength(EGG_W * CAP_ROWS * 4);
    expect(base).toHaveLength(EGG_W * (EGG_H - CAP_ROWS) * 4);
    expect(Array.from([...cap, ...base])).toEqual(Array.from(egg));
  });

  it('uses the feather palette', () => {
    expect(Object.keys(FEATHERS_DARK)).toEqual(expect.arrayContaining(['w', 'b', 'e']));
  });
});

describe('Hatch', () => {
  const html = (seconds: number) => renderToStaticMarkup(createElement(Hatch, { seconds }));

  it('words the line as the terminal does, with a space before each unit as the tool rows write a time', () => {
    expect(html(41)).toContain('Done in 41.0 s');
    expect(html(75)).toContain('Done in 1 min 15 s');
  });

  it('is one status line a screen reader hears once, with the art hidden from it', () => {
    const out = html(41);
    expect(out.match(/role="status"/g)).toHaveLength(1);
    expect(out).toContain('hatch-wobble');
    expect(out).toContain('hatch-cap');
    expect(out).toContain('hatch-chick');
    expect(out.match(/<canvas/g)).toHaveLength(3);
    expect(out.match(/aria-hidden="true"/g)?.length).toBeGreaterThanOrEqual(3);
  });

  it('shows nothing animated under reduced motion: the plain line', () => {
    vi.stubGlobal('matchMedia', (query: string) => ({
      matches: query.includes('prefers-reduced-motion'),
      addEventListener: () => {},
      removeEventListener: () => {},
    }));
    const out = html(41);
    expect(out).toContain('Done in 41.0 s');
    expect(out).not.toMatch(/hatch-/);
    expect(out).not.toContain('<canvas');
    expect(out).toContain('role="status"');
  });
});
