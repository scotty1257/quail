import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, normalize } from 'node:path';
import chalk from 'chalk';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { bands, colorAt } from '../src/art/colour';
import { flowT, pulseT, shimmerDistance } from '../src/art/motion';
import { DARK_PALETTE, twilightStops } from '../src/art/palette';
import { pixelRuns, SPRITE, WORDMARK } from '../src/art/sprite';
import { theme } from '../src/style';
import { flow, twilight } from '../src/ui/gradient';

const ART = join(__dirname, '..', 'src', 'art');

describe('src/art', () => {
  it('imports nothing from outside src/art', () => {
    const files = readdirSync(ART).filter((f) => f.endsWith('.ts'));
    expect(files.length).toBeGreaterThan(0);
    const stray: string[] = [];
    for (const file of files) {
      const text = readFileSync(join(ART, file), 'utf8');
      for (const [, spec] of text.matchAll(/(?:from |import\()'([^']+)'/g)) {
        const inside = spec.startsWith('.') && normalize(join('src/art', dirname(file), spec)).startsWith('src/art/');
        if (!inside) stray.push(`${file} → ${spec}`);
      }
    }
    expect(stray).toEqual([]);
  });
});

describe('palette', () => {
  it('seeds theme and gives the twilight stops', () => {
    expect(theme).toEqual(DARK_PALETTE);
    expect(twilightStops(DARK_PALETTE)).toEqual(['#7dd3fc', '#b794f6', '#e879f9', '#f472b6', '#fdba74']);
  });
});

describe('pixelRuns', () => {
  it.each([
    ['SPRITE', SPRITE],
    ['WORDMARK', WORDMARK],
  ])('repaints %s exactly', (_, rows) => {
    const grid = rows.map((r) => Array.from({ length: r.length }, () => '.'));
    for (const run of pixelRuns(rows)) {
      expect(run.w).toBeGreaterThanOrEqual(1);
      expect(run.x + run.w).toBeLessThanOrEqual(rows[run.y].length);
      for (let k = 0; k < run.w; k++) grid[run.y][run.x + k] = run.ch;
    }
    expect(grid.map((r) => r.join(''))).toEqual(rows);
  });

  it('splits a row at colour changes and orders runs by row then column', () => {
    expect(pixelRuns(['aab.b', 'c'])).toEqual([
      { x: 0, y: 0, w: 2, ch: 'a' },
      { x: 2, y: 0, w: 1, ch: 'b' },
      { x: 4, y: 0, w: 1, ch: 'b' },
      { x: 0, y: 1, w: 1, ch: 'c' },
    ]);
  });
});

describe('bands', () => {
  it('samples the cyclic gradient evenly', () => {
    const stops = twilightStops(DARK_PALETTE);
    const out = bands(stops, 10);
    expect(out).toHaveLength(10);
    expect(out[0]).toBe(stops[0]);
    out.forEach((c, i) => {
      expect(c).toBe(colorAt(stops, i / 10, true));
    });
  });
});

describe('motion maths', () => {
  it('flowT, shimmerDistance and pulseT', () => {
    expect(flowT(1, 4, 5)).toBeCloseTo(0.25 * 0.6 - 0.2);
    expect(flowT(2, 4, 0, 1)).toBe(0.5);
    expect(shimmerDistance(0, 10, 0)).toBe(4);
    expect(shimmerDistance(6, 10, 10)).toBe(0);
    expect(shimmerDistance(6, 10, 28)).toBe(shimmerDistance(6, 10, 10));
    expect(pulseT(40)).toBe(1);
  });

  describe('flow', () => {
    let level: typeof chalk.level;
    beforeEach(() => {
      level = chalk.level;
      chalk.level = 3;
    });
    afterEach(() => {
      chalk.level = level;
    });

    it('colours each character at flowT', () => {
      const want = [...'abc'].map((ch, i) => chalk.hex(colorAt(twilight(), flowT(i, 3, 5), true))(ch)).join('');
      expect(flow('abc', 5)).toBe(want);
    });
  });
});
