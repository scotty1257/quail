import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, normalize } from 'node:path';
import chalk from 'chalk';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { bands, colorAt } from '../src/art/colour';
import { flowT, pulseT, shimmerDistance } from '../src/art/motion';
import { COVEY, DARK_PALETTE, FJORD, LIGHT_PALETTE, RISK, rampStops } from '../src/art/palette';
import { pixelRuns, SPRITE, WORDMARK } from '../src/art/sprite';
import { theme } from '../src/style';
import { flow, ramp } from '../src/ui/gradient';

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
  it('seeds theme and gives the ramp stops', () => {
    expect(theme).toEqual(DARK_PALETTE);
    expect(rampStops(DARK_PALETTE)).toEqual(['#9ab6e0', '#8ea3c2', '#d8bd8e', '#d08a63']);
  });

  it('builds Covey from the spec values', () => {
    expect(COVEY.light.page).toBe('#e5e1db');
    expect(COVEY.light.you).toBe('#f0dccd');
    expect(COVEY.light.onDanger).toBe('#ffffff');
    expect(COVEY.light.toast).toBe('#26221e');
    expect(COVEY.dark.page).toBe('#161411');
    expect(COVEY.dark.you).toBe('#4a3128');
    expect(COVEY.dark.onDanger).toBe('#1a1815');
    expect(COVEY.dark.onToast).toBe('#1a1815');
    expect(RISK.light).toEqual({ safe: '#2f5288', network: '#2f6f5a', write: '#8a5a12', exec: '#8f3320' });
    expect(RISK.dark).toEqual({ safe: '#9ab6e0', network: '#8fcbb0', write: '#e3b46a', exec: '#ec9a83' });
  });

  it("builds Fjord, the browser's palette, from the spec values, with Covey's status colours", () => {
    expect(FJORD.light).toMatchObject({
      page: '#dde6e6',
      side: '#f2f7f7',
      surface: '#f4f8f8',
      fill: '#e3ecec',
      line: '#c3d3d3',
      ink: '#182424',
      muted: '#4c6060',
      code: '#e6eeee',
      accent: '#6b3a72',
      onAccent: '#ffffff',
    });
    expect(FJORD.dark).toMatchObject({
      page: '#0f1717',
      side: '#1a2626',
      surface: '#1a2626',
      fill: '#223131',
      line: '#2b3c3c',
      ink: '#e0ecec',
      muted: '#93abab',
      code: '#142020',
      accent: '#d3a6da',
    });
    for (const mode of ['light', 'dark'] as const) {
      // The owner's bubble is the muted fill, and danger and ok are Covey's.
      expect(FJORD[mode].you).toBe(FJORD[mode].fill);
      expect(FJORD[mode].danger).toBe(COVEY[mode].danger);
      expect(FJORD[mode].ok).toBe(COVEY[mode].ok);
    }
  });

  it("leaves no purple in the terminal's palettes", () => {
    const purple = ['#b794f6', '#e879f9', '#7c3aed', '#c026d3', '#7dd3fc', '#f472b6', '#fdba74'];
    const values = [DARK_PALETTE, LIGHT_PALETTE, COVEY.light, COVEY.dark, RISK.light, RISK.dark].flatMap((o) =>
      Object.values(o),
    );
    expect(values.filter((v) => purple.includes(v))).toEqual([]);
  });

  it.each(['light', 'dark'] as const)('maps the terminal onto Covey in the %s theme', (mode) => {
    const p = mode === 'dark' ? DARK_PALETTE : LIGHT_PALETTE;
    const c = COVEY[mode];
    expect(p).toMatchObject({
      text: c.ink,
      muted: c.muted,
      panel: c.surface,
      panel2: c.code,
      bar: c.side,
      border: c.line,
      accent: c.accent,
      onAccent: c.onAccent,
      ok: c.ok,
      err: c.danger,
      warn: RISK[mode].write,
    });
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
    const stops = rampStops(DARK_PALETTE);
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
      const want = [...'abc'].map((ch, i) => chalk.hex(colorAt(ramp(), flowT(i, 3, 5), true))(ch)).join('');
      expect(flow('abc', 5)).toBe(want);
    });
  });
});
