import { stripVTControlCharacters } from 'node:util';
import chalk from 'chalk';
import { renderToString } from 'ink';
import { createElement } from 'react';
import stringWidth from 'string-width';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { BUSY_SPOTS, EGG_H, EGG_LIGHT, EGG_W, eggAngle, eggPixels, SPOT_COUNT, speckleCount } from '../src/art/egg';
import { SPECKLE_STEPS, SPECKLE_TICK_MS } from '../src/art/motion';
import { BANNER_FULL, Banner } from '../src/ui/components';
import { bannerRows } from '../src/ui/quail';

const silhouette = (g: (string | undefined)[][]) => g.map((row) => row.map((c) => (c ? '#' : '.')).join(''));

describe('the egg', () => {
  it('draws only n speckles', () => {
    const bare = eggPixels(0.9, false, 0);
    const full = eggPixels(0.9);
    expect(eggPixels(0.9, false, SPOT_COUNT)).toEqual(full);
    expect(SPOT_COUNT).toBe(22);
    // A speckle only darkens the shell it sits on: no pixel of the full egg is lighter than the bare one's.
    const lum = (c: string) => [1, 3, 5].reduce((sum, i) => sum + parseInt(c.slice(i, i + 2), 16), 0);
    const pairs = bare.flatMap((row, y) => row.map((c, x) => [c, full[y][x]] as const));
    const changed = pairs.filter(([a, b]) => a !== b);
    expect(changed.length).toBeGreaterThan(0);
    expect(changed.filter(([a, b]) => lum(b as string) > lum(a as string))).toEqual([]);
    expect(silhouette(bare)).toEqual(silhouette(full));
    // More speckles are more marks: half of them sit between none and all.
    const half = eggPixels(0.9, false, SPOT_COUNT / 2);
    const marks = (g: typeof bare) => g.flat().filter((c, i) => c !== bare.flat()[i]).length;
    expect(marks(half)).toBeGreaterThan(0);
    expect(marks(half)).toBeLessThan(marks(full));
  });

  it("speckles in one at a time over the spec's 2.8 s cycle of eight 0.35 s steps, then clears and starts over", () => {
    expect(SPECKLE_TICK_MS).toBe(350);
    expect(SPECKLE_STEPS).toBe(8);
    expect(SPECKLE_STEPS * SPECKLE_TICK_MS).toBe(2800);
    for (let step = 0; step < SPECKLE_STEPS; step++) expect(speckleCount(step)).toBe(step);
    expect(speckleCount(SPECKLE_STEPS)).toBe(0);
    expect(speckleCount(2 * SPECKLE_STEPS + 5)).toBe(5);
  });

  it("adds a mark of its own at each of the busy egg's steps, on the side of the egg it shows", () => {
    expect(BUSY_SPOTS).toHaveLength(SPECKLE_STEPS - 1);
    expect(new Set(BUSY_SPOTS).size).toBe(BUSY_SPOTS.length);
    for (const light of [false, true]) {
      for (let shown = 0; shown < SPECKLE_STEPS - 1; shown++) {
        const before = eggPixels(eggAngle(0), light, shown).flat();
        const after = eggPixels(eggAngle(0), light, shown + 1).flat();
        expect(after.filter((c, i) => c !== before[i]).length, `step ${shown + 1}`).toBeGreaterThan(0);
      }
    }
  });

  it('paints the egg in Covey shell and speckle', () => {
    const px = eggPixels(0.9, true)
      .flat()
      .filter((c): c is string => !!c);
    const chan = (c: string) => [1, 3, 5].map((i) => parseInt(c.slice(i, i + 2), 16));
    const stops = Object.values(EGG_LIGHT).map(chan);
    // a mix of the egg's colours stays inside their range in every channel
    const lo = [0, 1, 2].map((i) => Math.min(...stops.map((c) => c[i])));
    const hi = [0, 1, 2].map((i) => Math.max(...stops.map((c) => c[i])));
    const onSegment = (c: number[]) => c.every((v, i) => v >= lo[i] - 1 && v <= hi[i] + 1);
    expect(px.filter((c) => !onSegment(chan(c)))).toEqual([]);
    // the lit shell shows through unspeckled; the specular highlight is a tint toward white, not the shell
    const shell = chan('#efe3cc');
    const near = (c: number[]) => c.every((v, i) => Math.abs(v - shell[i]) <= 8);
    expect(px.map(chan).some(near)).toBe(true);
  });

  const angles = [0, 0.7, 1.9, 3.1, 4.4, 5.8];

  it('keeps its outline as it spins about its long axis, while the speckles move', () => {
    const outline = silhouette(eggPixels(angles[0]));
    for (const a of angles) expect(silhouette(eggPixels(a))).toEqual(outline);
    const looks = new Set(angles.map((a) => JSON.stringify(eggPixels(a))));
    expect(looks.size).toBe(angles.length);
  });

  // The first egg was about 8 × 16 pixels and read as a slim capsule; a quail egg is about three-quarters as wide as tall.
  it('is about as plump as a real quail egg', () => {
    const g = eggPixels(0);
    const wide = Math.max(...g.map((row) => row.filter(Boolean).length));
    const tall = g.filter((row) => row.some(Boolean)).length;
    expect(wide / tall).toBeGreaterThanOrEqual(0.7);
    expect(wide / tall).toBeLessThan(0.9);
  });

  it('is egg-shaped: taller than wide, and wider in its lower half', () => {
    const g = eggPixels(0);
    expect(g).toHaveLength(EGG_H);
    for (const row of g) expect(row).toHaveLength(EGG_W);
    const widths = g.map((row) => row.filter(Boolean).length);
    const filled = widths.filter((w) => w > 0).length;
    expect(filled).toBeGreaterThan(Math.max(...widths));
    const half = EGG_H / 2;
    const sum = (ws: number[]) => ws.reduce((a, b) => a + b, 0);
    expect(sum(widths.slice(half))).toBeGreaterThan(sum(widths.slice(0, half)));
    // The grid's first column stays empty: it is the gap between the card's text and the egg.
    for (const row of g) expect(row[0]).toBeUndefined();
  });

  it('draws the same pixels every time, in light and dark looks', () => {
    expect(eggPixels(1.234)).toEqual(eggPixels(1.234));
    expect(eggPixels(1.234, true)).toEqual(eggPixels(1.234, true));
    expect(eggPixels(1.234, true)).not.toEqual(eggPixels(1.234));
    for (const c of eggPixels(2).flat()) if (c) expect(c).toMatch(/^#[0-9a-f]{6}$/);
  });

  it('turns once every 64 frames', () => {
    expect(eggAngle(64) - eggAngle(0)).toBeCloseTo(2 * Math.PI);
  });
});

describe('the egg in the header card', () => {
  const info = {
    version: '0.3.0',
    mode: 'code',
    model: 'ornith-1.5:9b',
    cwd: '~/repos/quail',
    tip: 'shift+tab modes · @ files · ! shell · /help',
  };
  const level = chalk.level;
  beforeEach(() => {
    chalk.level = 3;
  });
  afterEach(() => {
    chalk.level = level;
  });
  /** Each row as one string per column, colour codes kept, so a change in colour alone shows up. */
  const cells = (width: number, frame: number) =>
    bannerRows({ ...info, width, frame }).map((row) => {
      const out: string[] = [];
      let fg = '';
      let bg = '';
      for (const part of row.split(/(\x1b\[[0-9;]*m)/)) {
        if (!part.startsWith('\x1b[')) for (const ch of part) out.push(`${fg}|${bg}|${ch}`);
        else if (part.startsWith('\x1b[38;')) fg = part;
        else if (part.startsWith('\x1b[48;')) bg = part;
        else if (part === '\x1b[39m') fg = '';
        else if (part === '\x1b[49m') bg = '';
      }
      return out;
    });
  const eggCol = (width: number) => width - 2 - EGG_W;

  it('spins only the egg: other frames change nothing outside its columns', () => {
    const a = cells(BANNER_FULL, 0);
    const b = cells(BANNER_FULL, 20);
    let changed = 0;
    a.forEach((row, r) => {
      row.forEach((cell, x) => {
        if (cell === b[r][x]) return;
        changed++;
        expect(x).toBeGreaterThanOrEqual(eggCol(BANNER_FULL));
        expect(x).toBeLessThan(eggCol(BANNER_FULL) + EGG_W);
      });
    });
    expect(changed).toBeGreaterThan(0);
  });

  it('is left out when the card is too narrow for the wordmark, the version and the egg', () => {
    const plain = (w: number, frame: number) => bannerRows({ ...info, width: w, frame }).join('\n');
    // 64 and 72 fit the quail and the wordmark but not the egg as well; 40 fits only the wordmark.
    for (const narrow of [72, 64, 40]) expect(plain(narrow, 0)).toBe(plain(narrow, 20));
    // Without the quail, 52 has room for the egg again.
    for (const wide of [BANNER_FULL, 52]) expect(plain(wide, 0)).not.toBe(plain(wide, 20));
  });

  it('keeps the text clear of the egg', () => {
    for (const width of [BANNER_FULL, 52]) {
      const rows = bannerRows({
        ...info,
        width,
        cwd: `~/${'deep/'.repeat(20)}project`,
        model: 'a-very-long-model-name:with-a-tag',
        tip: 'a long tip that would run all the way across the card if nothing stopped it',
      }).map((r) => stripVTControlCharacters(r));
      for (const r of [4, 6, 7, 8]) {
        const text = rows[r].replace(/[▀▄]/g, ' ').trimEnd();
        expect(text.length, `row ${r} at width ${width}: ${rows[r]}`).toBeLessThanOrEqual(eggCol(width));
      }
      expect(rows[4]).toContain('v0.3.0');
    }
  });

  // At 72 columns the egg cut the code-mode tip to "… ! sh…" and sat cramped against the text.
  it('once wide enough, leaves room for the whole tip and a clear gap before the egg', () => {
    const tip = 'shift+tab modes · @ files · ! shell · /help';
    const rows = bannerRows({ ...info, width: BANNER_FULL, tip }).map((r) => stripVTControlCharacters(r));
    expect(rows[8]).toContain(tip);
    const text = rows[8].replace(/[▀▄]/g, ' ').trimEnd();
    expect(eggCol(BANNER_FULL) - text.length).toBeGreaterThanOrEqual(3);
  });

  it('is not drawn without colour', () => {
    chalk.level = 0;
    const rows = bannerRows({ ...info, width: BANNER_FULL }).map((r) => stripVTControlCharacters(r));
    for (const row of rows.slice(1, 9)) expect(row.slice(eggCol(BANNER_FULL))).not.toMatch(/[▀▄]/);
  });
});

describe('the Banner component', () => {
  const props = { mode: 'code', model: 'm', cwd: '/tmp/p', version: '1.0.0', width: 80 };
  it('stretches across the whole window, inside its two-column margins', () => {
    const level = chalk.level;
    chalk.level = 3;
    try {
      const out = renderToString(createElement(Banner, { ...props, width: 160 }), { columns: 160 });
      const widest = Math.max(...out.split('\n').map((r) => stringWidth(r)));
      expect(widest).toBe(160 - 2);
    } finally {
      chalk.level = level;
    }
  });
  it('draws frame 0 whether or not it animates', () => {
    const level = chalk.level;
    chalk.level = 3;
    try {
      const still = renderToString(createElement(Banner, props), { columns: 80 });
      expect(renderToString(createElement(Banner, { ...props, animate: true }), { columns: 80 })).toBe(still);
      const width = props.width - 4;
      const rows = bannerRows({ mode: 'code', model: 'm', cwd: '/tmp/p', version: '1.0.0', width, frame: 0 });
      // Ink trims trailing blanks, so compare each row without its edges.
      for (const row of rows) expect(stripVTControlCharacters(still)).toContain(stripVTControlCharacters(row).trim());
    } finally {
      chalk.level = level;
    }
  });
});
