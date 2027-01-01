import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { neutralTheme } from '@astryxdesign/theme-neutral/built';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DARK_THEMES, LIGHT_THEMES } from '../src/art/pagethemes';
import type { Connection } from '../web/src/connection';
import { contextMeter, formatTokens } from '../web/src/context';
import {
  RING_BOX,
  RING_LEAST,
  RING_RADIUS,
  RING_TICK_GAP,
  RING_TICK_WIDTH,
  RING_TRACK_WIDTH,
  RING_WIDTH,
  ringColour,
  ringFill,
  ringTick,
  tickCut,
  tickLine,
} from '../web/src/contextring';
import { cellColour, litCells, METER_CELLS, METER_PALETTE, meterPalette } from '../web/src/pixel/meter';
import { applyFrame, Conversations, emptyConversation } from '../web/src/store';
import { ContextMeter } from '../web/src/views/ContextMeter';
import { Conversation } from '../web/src/views/Conversation';
import { composerGrounds, contrast as contrastOf, declared, paint, wearPalettes } from './css';

type Theme = 'dark' | 'light';
const THEMES: Theme[] = ['light', 'dark'];
const html = (el: Parameters<typeof renderToStaticMarkup>[0]) => renderToStaticMarkup(el);

/** WCAG contrast between two #rrggbb colours. */
function contrast(a: string, b: string): number {
  const lum = (hex: string) => {
    const [r, g, bl] = [1, 3, 5].map((i) => {
      const c = Number.parseInt(hex.slice(i, i + 2), 16) / 255;
      return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
    });
    return 0.2126 * r + 0.7152 * g + 0.0722 * bl;
  };
  const [x, y] = [lum(a), lum(b)].sort((p, q) => q - p);
  return (x + 0.05) / (y + 0.05);
}

/** A colour's hue in degrees (0 red, 120 green) and its saturation (0 grey, 1 pure), as HSV has them. */
function hueAndSaturation(hex: string): { hue: number; saturation: number } {
  const [r, g, b] = [1, 3, 5].map((i) => Number.parseInt(hex.slice(i, i + 2), 16) / 255);
  const max = Math.max(r, g, b);
  const spread = max - Math.min(r, g, b);
  const sector = max === r ? ((g - b) / spread) % 6 : max === g ? (b - r) / spread + 2 : (r - g) / spread + 4;
  return { hue: (sector * 60 + 360) % 360, saturation: spread / max };
}

/**
 * The colours the corner can sit on, from the theme's own tokens: the surface the shell's main area paints (white, or
 * #262626 in the dark theme; read from the built page), and the body colour around it, in case the corner moves.
 */
function cornerBackgrounds(theme: Theme): string[] {
  return ['--color-background-surface', '--color-background-body'].map((token) => {
    const m = neutralTheme.tokens[token].match(/^light-dark\(\s*([^,]+?)\s*,\s*([^)]+?)\s*\)$/);
    if (!m) throw new Error(`${token} is not a light-dark() pair`);
    return theme === 'light' ? m[1] : m[2];
  });
}

describe('how many cells of the meter are lit', () => {
  it('lights cells in proportion to the tokens used, left to right, ten to the bar', () => {
    expect(METER_CELLS).toBe(10);
    expect(litCells(35, 100)).toBe(3);
    expect(litCells(60, 100)).toBe(6);
    expect(litCells(85, 100)).toBe(8);
    expect(litCells(12_400, 131_072)).toBe(1);
    expect(litCells(65_536, 131_072)).toBe(5);
  });

  it('lights one cell as soon as anything is used, and none before', () => {
    expect(litCells(0, 131_072)).toBe(0);
    expect(litCells(1, 131_072)).toBe(1);
    expect(litCells(2, 100)).toBe(1);
  });

  it('lights every cell only at the limit or past it, so a full bar means full', () => {
    expect(litCells(99_999, 100_000)).toBe(9);
    expect(litCells(100_000, 100_000)).toBe(10);
    expect(litCells(150_000, 100_000)).toBe(10);
  });

  it('lights nothing for a count or a limit that is not a number above zero', () => {
    for (const [used, limit] of [
      [Number.NaN, 100],
      [-5, 100],
      [50, 0],
      [50, -1],
      [50, Number.NaN],
      [50, Number.POSITIVE_INFINITY],
    ]) {
      expect(litCells(used, limit), `${used} of ${limit}`).toBe(0);
    }
  });
});

describe("the meter's colours", () => {
  const ramp = (theme: Theme) => Array.from({ length: METER_CELLS }, (_, i) => cellColour(i, theme));

  it.each(THEMES)(
    'colour a cell by where it stands, green at the left through amber to red, in the %s theme',
    (theme) => {
      const hues = ramp(theme).map((c) => hueAndSaturation(c).hue);
      expect(hues[0]).toBeGreaterThan(120);
      expect(hues[0]).toBeLessThan(160);
      // Amber in the middle of the bar, red (the hue wraps at 360) at its end.
      expect(hues[5]).toBeGreaterThan(25);
      expect(hues[5]).toBeLessThan(55);
      expect(Math.min(hues[9], 360 - hues[9])).toBeLessThan(10);
      // One direction all the way: no cell is greener than the cell to its left.
      const unwrapped = hues.map((h) => (h > 300 ? h - 360 : h));
      for (let i = 1; i < unwrapped.length; i++) expect(unwrapped[i], `cell ${i}`).toBeLessThan(unwrapped[i - 1]);
    },
  );

  it.each(THEMES)('keep every step saturated, with no grey or brown in the middle, in the %s theme', (theme) => {
    for (const [i, colour] of ramp(theme).entries()) {
      expect(hueAndSaturation(colour).saturation, `cell ${i} ${colour}`).toBeGreaterThanOrEqual(0.6);
    }
    expect(new Set(ramp(theme)).size).toBe(METER_CELLS);
  });

  it.each(THEMES)('stand 3:1 from the corner behind them, every lit colour and the track, in the %s theme', (theme) => {
    const pages = cornerBackgrounds(theme);
    expect(pages).toEqual(theme === 'light' ? ['#ffffff', '#f1f1f1'] : ['#262626', '#1b1b1b']);
    for (const page of pages) {
      for (const [i, colour] of ramp(theme).entries()) {
        expect(contrast(colour, page), `cell ${i} ${colour} on ${page}`).toBeGreaterThanOrEqual(3);
      }
      expect(contrast(METER_PALETTE[theme].track, page), `track on ${page}`).toBeGreaterThanOrEqual(3);
    }
  });

  it.each(THEMES)("stand 3:1 from the composer's glass the ring sits on, every step and the track, in %s", (theme) => {
    // The glass over each ground that scrolls under the composer, the worst of them included.
    for (const [name, ground] of Object.entries(composerGrounds(theme))) {
      const glass = paint('var(--quail-composer-glass)', theme, ground);
      for (const [i, colour] of ramp(theme).entries()) {
        expect(contrastOf(colour, glass), `step ${i} ${colour} over ${name}`).toBeGreaterThanOrEqual(3);
      }
      expect(contrastOf(METER_PALETTE[theme].track, glass), `track over ${name}`).toBeGreaterThanOrEqual(3);
      // The tick, in the ink, sits in a cut through the ring, where the glass shows: it stands off that.
      const ink = paint('var(--color-text-primary)', theme, glass);
      expect(contrastOf(ink, glass), `tick over ${name}`).toBeGreaterThanOrEqual(3);
    }
  });

  describe.each(LIGHT_THEMES.map(({ name }, i) => ({ light: name, dark: DARK_THEMES[i].name })).slice(1))(
    'in $light and $dark',
    (pair) => {
      beforeAll(() => wearPalettes(pair));
      afterAll(() => wearPalettes());

      it.each(THEMES)("stand 3:1 from that theme's own glass, still coloured and in order (%s)", (theme) => {
        const steps = Array.from({ length: METER_CELLS }, (_, i) => cellColour(i, theme, pair[theme]));
        for (const [name, ground] of Object.entries(composerGrounds(theme))) {
          const glass = paint('var(--quail-composer-glass)', theme, ground);
          for (const [i, colour] of steps.entries())
            expect(contrastOf(colour, glass), `step ${i} ${colour} over ${name}`).toBeGreaterThanOrEqual(3);
          const { track } = meterPalette(theme, pair[theme]);
          expect(contrastOf(track, glass), `track over ${name}`).toBeGreaterThanOrEqual(3);
        }
        for (const [i, colour] of steps.entries())
          expect(hueAndSaturation(colour).saturation, `step ${i} ${colour}`).toBeGreaterThanOrEqual(0.5);
        expect(new Set(steps).size).toBe(METER_CELLS);
      });
    },
  );

  it('are the same for a cell outside the bar as for its nearest end', () => {
    expect(cellColour(-3, 'dark')).toBe(cellColour(0, 'dark'));
    expect(cellColour(99, 'dark')).toBe(cellColour(METER_CELLS - 1, 'dark'));
  });
});

describe('how much of the ring is filled', () => {
  it('fills the share of the window used, clockwise from the top', () => {
    expect(ringFill(32_768, 131_072)).toBe(0.25);
    expect(ringFill(65_536, 131_072)).toBe(0.5);
    expect(ringFill(95_846, 131_072)).toBeCloseTo(0.731, 3);
  });

  it('shows a sliver as soon as anything is used, so a short conversation does not read as empty', () => {
    expect(ringFill(1, 131_072)).toBe(RING_LEAST);
    expect(ringFill(12_400, 131_072)).toBeCloseTo(0.0946, 4);
    expect(RING_LEAST).toBeGreaterThan(0);
    expect(RING_LEAST).toBeLessThan(0.1);
  });

  it('is whole only at the limit or past it, so a full ring means full', () => {
    expect(ringFill(131_071, 131_072)).toBeLessThan(1);
    expect(ringFill(131_072, 131_072)).toBe(1);
    expect(ringFill(140_000, 131_072)).toBe(1);
  });

  it('fills nothing for a count or a limit that is not a number above zero', () => {
    for (const [used, limit] of [
      [0, 100],
      [Number.NaN, 100],
      [-5, 100],
      [50, 0],
      [50, Number.NaN],
      [50, Number.POSITIVE_INFINITY],
    ]) {
      expect(ringFill(used, limit), `${used} of ${limit}`).toBe(0);
    }
  });
});

describe('where compaction starts on the ring', () => {
  it('is the share of the window the compaction point stands at', () => {
    // 95,846 of 131,072 is 73%, a little under three quarters of the way round.
    expect(ringTick(95_846, 131_072)).toBeCloseTo(0.731, 3);
    expect(ringTick(19_169, 32_768)).toBeCloseTo(0.585, 3);
  });

  it('is unknown without a point inside the window, and then no tick is drawn', () => {
    for (const point of [undefined, 0, -1, Number.NaN, 131_072, 140_000]) {
      expect(ringTick(point, 131_072), String(point)).toBeUndefined();
    }
    expect(ringTick(95_846, 0)).toBeUndefined();
  });

  it('crosses the ring as a short line within its band, at its place round from the top', () => {
    const at = (share: number) => tickLine(share);
    const radius = (x: number, y: number) => Math.hypot(x - RING_BOX / 2, y - RING_BOX / 2);
    // At 20px a tick that reached past the ring on both sides read as a stray minus beside it: it stays in the band.
    for (const share of [0, 0.125, 0.25, 0.5, 0.731]) {
      const { x1, y1, x2, y2 } = at(share);
      expect(radius(x1, y1), `${share}`).toBeCloseTo(RING_RADIUS - RING_WIDTH / 2, 1);
      expect(radius(x2, y2), `${share}`).toBeCloseTo(RING_RADIUS + RING_WIDTH / 2, 1);
    }
    // At the top, at three o'clock and at the bottom: clockwise from twelve, as the fill runs.
    expect(at(0)).toMatchObject({ x1: 10, x2: 10 });
    expect(at(0).y2).toBeLessThan(at(0).y1);
    expect(at(0.25)).toMatchObject({ y1: 10, y2: 10 });
    expect(at(0.25).x2).toBeGreaterThan(at(0.25).x1);
    expect(at(0.5).y2).toBeGreaterThan(at(0.5).y1);
  });

  it('sits in a cut through the ring as wide as the tick and a gap on each side, along the same line', () => {
    const radius = (x: number, y: number) => Math.hypot(x - RING_BOX / 2, y - RING_BOX / 2);
    for (const share of [0, 0.25, 0.731]) {
      const tick = tickLine(share);
      const cut = tickCut(share);
      // The cut covers the whole band, a little past it, so no sliver of the fill is left beside the tick.
      expect(radius(cut.x1, cut.y1)).toBeLessThan(radius(tick.x1, tick.y1));
      expect(radius(cut.x2, cut.y2)).toBeGreaterThan(radius(tick.x2, tick.y2));
      expect(radius(cut.x2, cut.y2)).toBeLessThan(RING_BOX / 2);
      // On the same line through the middle as the tick.
      const cross = (tick.x2 - tick.x1) * (cut.y2 - cut.y1) - (tick.y2 - tick.y1) * (cut.x2 - cut.x1);
      expect(Math.abs(cross)).toBeLessThan(0.05);
    }
  });
});

describe("the ring's colour", () => {
  it('steps from green to amber to red as the ring fills, by the colour of the cell its fill reaches', () => {
    for (const theme of THEMES) {
      expect(ringColour(1, 1, theme)).toBe(cellColour(METER_CELLS - 1, theme));
      expect(ringColour(12_400, 131_072, theme)).toBe(cellColour(0, theme));
      expect(ringColour(46_000, 131_072, theme)).toBe(cellColour(2, theme));
      expect(ringColour(100_000, 131_072, theme)).toBe(cellColour(6, theme));
    }
  });
});

describe('a token count as the meter writes it', () => {
  it('writes a count below a thousand as it is', () => {
    expect(formatTokens(0)).toBe('0');
    expect(formatTokens(7)).toBe('7');
    expect(formatTokens(999)).toBe('999');
  });

  it('writes thousands with one decimal up to a hundred thousand, and whole above', () => {
    expect(formatTokens(1000)).toBe('1.0k');
    expect(formatTokens(12_400)).toBe('12.4k');
    expect(formatTokens(32_768)).toBe('32.8k');
    expect(formatTokens(99_949)).toBe('99.9k');
    expect(formatTokens(99_950)).toBe('100k');
    expect(formatTokens(131_072)).toBe('131k');
    expect(formatTokens(200_000)).toBe('200k');
    expect(formatTokens(999_499)).toBe('999k');
  });

  it('writes millions the same way', () => {
    expect(formatTokens(999_500)).toBe('1.0M');
    expect(formatTokens(1_048_576)).toBe('1.0M');
    expect(formatTokens(2_500_000)).toBe('2.5M');
    expect(formatTokens(120_000_000)).toBe('120M');
  });

  it('rounds a fraction, and writes nothing a count cannot be as 0', () => {
    expect(formatTokens(12.6)).toBe('13');
    expect(formatTokens(-4)).toBe('0');
    expect(formatTokens(Number.NaN)).toBe('0');
  });
});

describe('what the meter shows for a conversation', () => {
  it('shows nothing before the first request, when no tokens have been sent', () => {
    expect(contextMeter({})).toBeUndefined();
    expect(contextMeter({ contextUsed: 0, contextLimit: 131_072 })).toBeUndefined();
    expect(contextMeter({ contextLimit: 131_072 })).toBeUndefined();
  });

  const WINDOW = { contextLimit: 131_072, contextCompactAt: 95_846 };
  const counted = (used: string) => `${used} of 131,072 tokens of context used`;
  const RULE = 'Quail summarizes the conversation at 95.8k.';

  it('fills the ring by the tokens used out of the window, and says them in full for the tooltip', () => {
    expect(contextMeter({ contextUsed: 12_400, contextLimit: 131_072 })).toEqual({
      used: 12_400,
      limit: 131_072,
      fill: 12_400 / 131_072,
      tip: '12,400 of 131,072 tokens of context used',
    });
  });

  it('shows the count alone, with no bar, when the engine sent no window', () => {
    expect(contextMeter({ contextUsed: 12_400 })).toEqual({
      used: 12_400,
      text: '12.4k tokens',
      tip: '12,400 tokens of context used',
    });
    // A compaction point means nothing without the window it is a share of.
    expect(contextMeter({ contextUsed: 12_400, contextCompactAt: 95_846 })?.tip).toBe('12,400 tokens of context used');
  });

  it('says where quail summarizes as a plain fact whenever the engine named the point, and ticks the ring there', () => {
    expect(contextMeter({ contextUsed: 12_400, ...WINDOW })).toMatchObject({
      tick: 95_846 / 131_072,
      tip: `${counted('12,400')}. ${RULE}`,
    });
    // The point is written as the count is: a 32,768 window compacts at 19.2k.
    expect(contextMeter({ contextUsed: 900, contextLimit: 32_768, contextCompactAt: 19_169 })).toMatchObject({
      tick: 19_169 / 32_768,
      tip: '900 of 32,768 tokens of context used. Quail summarizes the conversation at 19.2k.',
    });
  });

  it('says quail will compact soon only once the count has passed that point', () => {
    const at = (contextUsed: number) => contextMeter({ contextUsed, ...WINDOW })?.tip;
    expect(at(95_846)).toBe(`${counted('95,846')}. ${RULE}`);
    expect(at(95_847)).toBe(`${counted('95,847')}. ${RULE} Quail will compact the conversation soon.`);
    expect(at(131_071)).toBe(`${counted('131,071')}. ${RULE} Quail will compact the conversation soon.`);
  });

  it('says what the engine does once the window is full: it drops old output and turns, it does not summarize', () => {
    const full = 'The window is full, so it drops old tool output or whole old turns instead.';
    for (const [used, written] of [
      [131_072, '131,072'],
      [140_000, '140,000'],
    ] as const) {
      const tip = contextMeter({ contextUsed: used, ...WINDOW })?.tip;
      expect(tip).toBe(`${counted(written)}. ${RULE} ${full}`);
      expect(tip).not.toContain('will compact');
    }
  });

  it('says nothing about compaction when the engine named no point: the page does not guess one', () => {
    for (const used of [118_000, 131_072, 140_000]) {
      const view = contextMeter({ contextUsed: used, contextLimit: 131_072 });
      expect(view?.tip).toBe(counted(used.toLocaleString('en')));
      expect(view).not.toHaveProperty('tick');
    }
    // Nor for a point at or past the window, which no ring could mark.
    const beyond = contextMeter({ contextUsed: 12_400, contextLimit: 131_072, contextCompactAt: 131_072 });
    expect(beyond?.tip).toBe(counted('12,400'));
    expect(beyond).not.toHaveProperty('tick');
  });

  it('fills the whole ring at or past the window, in the last colour, and still says the real count', () => {
    const over = contextMeter({ contextUsed: 140_000, contextLimit: 131_072 });
    expect(over).toMatchObject({ fill: 1, tip: counted('140,000') });
    expect(over).not.toHaveProperty('text');
  });
});

describe('the context meter', () => {
  const meter = (props: Parameters<typeof ContextMeter>[0]) => html(createElement(ContextMeter, props));
  const attr = (out: string, name: string) => new RegExp(` ${name}="([^"]*)"`).exec(out)?.[1];
  const TIP = '12,400 of 131,072 tokens of context used. Quail summarizes the conversation at 95.8k.';

  it('is one button a screen reader names once: the count in whole numbers and what quail does about it', () => {
    const out = meter({ used: 12_400, limit: 131_072, compactAt: 95_846 });
    expect(out).toMatch(/<button type="button" class="context-meter" aria-label="/);
    expect(attr(out, 'aria-label')).toBe(TIP);
    // No second value beside the name: a range's value text would say the count again.
    for (const again of ['aria-valuetext', 'aria-valuenow', 'aria-describedby', 'role="meter"']) {
      expect(out).not.toContain(again);
    }
  });

  it('gives its tooltip the very words of its name, which is how the tooltip knows it describes nothing more', () => {
    // Astryx adds aria-describedby unless the tooltip's text is the trigger's aria-label, character for character.
    const out = meter({ used: 12_400, limit: 131_072, compactAt: 95_846 });
    const copies = out.split(TIP).length - 1;
    // The name, and the tooltip's own copy of its text (hidden, and named by nothing).
    expect(copies).toBe(2);
    expect(out).toMatch(new RegExp(`<span[^>]* hidden=""[^>]*>${TIP.replace(/[.]/g, '\\.')}</span>`));
  });

  it('is a small ring and no words: the count is in its tooltip', () => {
    const out = meter({ used: 46_000, limit: 131_072 });
    expect(out).toMatch(/<button type="button" class="context-meter" aria-label="[^"]*"><svg class="context-ring"/);
    expect(out).not.toContain('46.0k');
    expect(out).not.toContain('context-count');
  });

  it('draws the ring as a picture hidden from readers: the track, then the fill from the top in its colour step', () => {
    const out = meter({ used: 46_000, limit: 131_072 });
    expect(out).toMatch(
      new RegExp(
        `<svg class="context-ring" viewBox="0 0 ${RING_BOX} ${RING_BOX}" aria-hidden="true" focusable="false">`,
      ),
    );
    const circles = [...out.matchAll(/<circle [^>]*>/g)].map((m) => m[0]);
    expect(circles).toHaveLength(2);
    const [track, fill] = circles;
    expect(track).toContain(`stroke="${METER_PALETTE.dark.track}"`);
    // 46,000 of 131,072 is 35%: the fill runs a little over a third of the way round, in the third step's colour.
    expect(fill).toContain(`stroke="${cellColour(2, 'dark')}"`);
    expect(fill).toContain('pathLength="100"');
    expect(fill).toContain(`stroke-dasharray="${((46_000 / 131_072) * 100).toFixed(2)} 100"`);
    expect(fill).toContain(`transform="rotate(-90 ${RING_BOX / 2} ${RING_BOX / 2})"`);
    for (const circle of circles) {
      expect(circle).toContain(`r="${RING_RADIUS}"`);
      expect(circle).toContain('fill="none"');
    }
    expect(out).not.toContain('style=');
  });

  it('tells how full it is by shape as well as colour: a thin track all the way round, the fill at full width', () => {
    // The steps and the grey track are as light as each other in places (1.03:1 in the light theme), so the fill is
    // three times the track's width: the filled share stands out where the line thickens.
    expect(RING_TRACK_WIDTH).toBeGreaterThan(0);
    expect(RING_TRACK_WIDTH * 3).toBeLessThanOrEqual(RING_WIDTH);
    const [track, fill] = [...meter({ used: 46_000, limit: 131_072 }).matchAll(/<circle [^>]*>/g)].map((m) => m[0]);
    expect(track).toContain(`stroke-width="${RING_TRACK_WIDTH}"`);
    expect(fill).toContain(`stroke-width="${RING_WIDTH}"`);
    // On the same centre line, so the track runs through the middle of the fill.
    for (const circle of [track, fill]) expect(circle).toContain(`r="${RING_RADIUS}"`);
  });

  it('ticks the ring where compaction starts, and leaves the tick out when the engine named no point', () => {
    const tick = meter({ used: 46_000, limit: 131_072, compactAt: 95_846 }).match(
      /<line class="context-ring-tick"[^>]*>/g,
    );
    expect(tick).toHaveLength(1);
    const { x1, y1, x2, y2 } = tickLine(95_846 / 131_072);
    expect(tick?.[0]).toContain(`x1="${x1}" y1="${y1}" x2="${x2}" y2="${y2}"`);
    expect(tick?.[0]).toContain(`stroke-width="${RING_TICK_WIDTH}"`);
    expect(meter({ used: 46_000, limit: 131_072 })).not.toContain('<line');
    expect(meter({ used: 46_000, limit: 131_072 })).not.toContain('<mask');
  });

  it('cuts the track and the fill where the tick crosses them, so the tick shows on every step of the fill', () => {
    // The dark theme's middle steps are as pale as its ink (#ffd23f): drawn on the fill, the tick was lost there.
    const out = meter({ used: 100_000, limit: 131_072, compactAt: 95_846 });
    const mask = out.match(/<mask id="([^"]+)" mask[Uu]nits="userSpaceOnUse"[^>]*>(.*?)<\/mask>/);
    expect(mask, out).not.toBeNull();
    const [, id, inside] = mask ?? [];
    // Everything shows but the cut: a white box, then the cut's line in black, the tick's width and a gap each side.
    expect(inside).toMatch(new RegExp(`^<rect width="${RING_BOX}" height="${RING_BOX}" fill="white"></rect>`));
    const cut = tickCut(95_846 / 131_072);
    expect(inside).toContain(
      `<line x1="${cut.x1}" y1="${cut.y1}" x2="${cut.x2}" y2="${cut.y2}" stroke="black" stroke-width="${RING_TICK_WIDTH + 2 * RING_TICK_GAP}"></line>`,
    );
    // The track and the fill are in the masked group; the tick, after it, is not.
    const group = out.match(
      /<g mask="url\(#([^)]+)\)">(?:<circle [^>]*><\/circle>){2}<\/g><line class="context-ring-tick"/,
    );
    expect(group?.[1]).toBe(id);
    // An id a url() names as written: no colon or other character a fragment would need escaped.
    expect(id).toMatch(/^[\w-]+$/);
  });

  it('says the compaction note in its name once the engine is due to compact', () => {
    const out = meter({ used: 100_000, limit: 131_072, compactAt: 95_846 });
    expect(attr(out, 'aria-label')).toBe(
      '100,000 of 131,072 tokens of context used. Quail summarizes the conversation at 95.8k. Quail will compact the conversation soon.',
    );
  });

  it('is the count alone with no ring when there is no window, read and reached the same way', () => {
    const out = meter({ used: 12_400 });
    expect(out).toMatch(/<button type="button" class="context-meter" aria-label="12,400 tokens of context used">/);
    expect(out).not.toContain('<svg');
    expect(out).toContain('>12.4k tokens</span>');
  });

  it('draws nothing before the first reply is measured', () => {
    expect(meter({})).toBe('');
    expect(meter({ used: 0, limit: 131_072 })).toBe('');
  });

  it('draws an empty ring before then once /context asked, so the breakdown has a button to open at', () => {
    const out = meter({ limit: 131_072, asked: true });
    expect(attr(out, 'aria-label')).toBe('No tokens of context counted yet');
    expect(out).toContain('stroke-dasharray="0.00 100"');
    expect(attr(meter({ used: 46_000, limit: 131_072, asked: true }), 'aria-label')).toContain('46,000');
  });

  it('is drawn again only when one of its three numbers changes, not for every frame of streamed text', () => {
    // memo compares props one by one, and these are numbers: a text frame leaves all three as they were.
    expect((ContextMeter as unknown as { $$typeof: symbol }).$$typeof).toBe(Symbol.for('react.memo'));
    const frame = (seq: number, body: object) =>
      ({ kind: 'event', sessionId: 's', seq, ...body }) as unknown as Parameters<typeof applyFrame>[1];
    const before = emptyConversation({ contextUsed: 12_400, contextLimit: 131_072, contextCompactAt: 95_846 });
    const after = applyFrame(before, frame(1, { event: { type: 'text', text: 'A covey' } }), 0);
    expect(after).not.toBe(before);
    for (const key of ['contextUsed', 'contextLimit', 'contextCompactAt'] as const) {
      expect(after.status[key]).toBe(before.status[key]);
    }
  });
});

describe('the conversation page', () => {
  const connection = {
    onEvent: () => () => {},
    request: () => new Promise(() => {}),
    engineVersion: '0.4.0',
  } as unknown as Connection;
  const page = (state: ReturnType<typeof emptyConversation>) => {
    const conversations = { subscribe: () => () => {}, get: () => state, resets: () => 0 } as unknown as Conversations;
    return html(createElement(Conversation, { connection, conversations, sessionId: 's' }));
  };
  const frame = (seq: number, body: object) =>
    ({ kind: 'event', sessionId: 's', seq, ...body }) as unknown as Parameters<typeof applyFrame>[1];
  /** A conversation the engine has counted 12,400 tokens in, with one message in the transcript. */
  const asked = (status: Parameters<typeof emptyConversation>[0]) =>
    applyFrame(
      emptyConversation({ contextUsed: 12_400, ...status }),
      frame(1, { controller: { kind: 'turn.started', turnId: 't1', input: 'What is a covey?' } }),
      0,
    );
  const corner = (out: string) => /<div class="chat-corner">(.*?)<div class="conversation"[^>]*>/.exec(out)?.[1] ?? '';

  /** The composer's footer row: from the status line to the end of Send (or Stop, while the turn runs). */
  const footer = (out: string) => out.slice(out.indexOf('<div class="status">'));

  it('shows the ring in the composer’s footer, just before Send', () => {
    const out = page(asked({ contextLimit: 131_072 }));
    const foot = footer(out);
    const order = ['class="context-meter"', 'class="context-ring"', 'astryx-chat-send-button'];
    const places = order.map((part) => foot.indexOf(part));
    expect(
      places.every((at) => at >= 0),
      foot,
    ).toBe(true);
    expect(places).toEqual([...places].sort((a, b) => a - b));
    // After the status line's choices, not among them.
    expect(foot.indexOf('class="context-meter"')).toBeGreaterThan(foot.indexOf('</div>'));
  });

  it('sits in the group Astryx holds Send in, which the stylesheet lets give up width (see below)', () => {
    type El = { classes: string[]; parent?: El; children: El[] };
    /** The page's elements as a tree, enough to find a parent: tags only, void and self-closed ones closed at once. */
    const tree = (markup: string): El[] => {
      const all: El[] = [];
      const root: El = { classes: [], children: [] };
      let at = root;
      for (const [, close, tag, attrs, self] of markup.matchAll(/<(\/?)([a-zA-Z][\w-]*)([^>]*?)(\/?)>/g)) {
        if (close) {
          at = at.parent ?? root;
          continue;
        }
        const el: El = { classes: /class="([^"]*)"/.exec(attrs)?.[1].split(' ') ?? [], parent: at, children: [] };
        at.children.push(el);
        all.push(el);
        if (!self && !['input', 'br', 'img', 'hr', 'meta', 'link', 'source', 'wbr'].includes(tag)) at = el;
      }
      return all;
    };
    const els = tree(page(asked({ contextLimit: 131_072 })));
    const send = els.find((el) => el.classes.includes('astryx-chat-send-button'));
    const group = send?.parent;
    const holds = (el: El | undefined, cls: string): boolean =>
      !!el?.children.some((c) => c.classes.includes(cls) || holds(c, cls));
    // `.astryx-chat-composer :has(> .astryx-chat-send-button):has(.context-meter)` is this group.
    expect(group && holds(group, 'context-meter')).toBe(true);
    expect(holds(group, 'status')).toBe(false);
  });

  it('leaves the corner its Share button', () => {
    const out = corner(page(asked({ contextLimit: 131_072 })));
    expect(out).not.toContain('context-meter');
    expect(out.indexOf('share-button')).toBeGreaterThan(-1);
  });

  it('shows the count alone there when the engine sent no window', () => {
    const out = footer(page(asked({})));
    expect(out).toContain('>12.4k tokens</span>');
    expect(out).not.toContain('context-ring');
  });

  it('shows no meter before the first request, though the window is known', () => {
    const out = page(emptyConversation({ contextLimit: 131_072 }));
    expect(out).not.toContain('context-meter');
  });

  it("keeps the count out of the status line's choices, which are the mode, the model and auto", () => {
    const out = page(asked({ mode: 'code', model: 'ornith', contextLimit: 131_072 }));
    // The line runs from its own opening to the meter, which sits after it in the footer; the switches' inline
    // styles (a transform in percent) are not words.
    const status = out
      .slice(out.indexOf('<div class="status">'), out.indexOf('class="context-meter"'))
      .replace(/ style="[^"]*"/g, '');
    for (const kept of ['Mode: code', 'Model: Ornith']) expect(status).toContain(kept);
    for (const gone of ['tokens', 'context', '12.4k', '12k', '%']) expect(status, gone).not.toContain(gone);
  });

  it('opens its tooltip above, since the composer sits at the foot of the window', () => {
    const source = readFileSync(join(__dirname, '..', 'web', 'src', 'views', 'ContextMeter.tsx'), 'utf8');
    expect(source).toMatch(/<Tooltip content=\{view\.tip\} placement="above"/);
  });
});

describe('the store follows how full the context is', () => {
  const frame = (seq: number, body: object) =>
    ({ kind: 'event', sessionId: 's1', seq, ...body }) as unknown as Parameters<typeof applyFrame>[1];
  const status = { kind: 'status.changed', mode: 'chat', auto: false, planMode: false, model: 'm', think: false };

  it('shows a rename: a status frame with a title sets it, one without keeps the last', () => {
    const named = applyFrame(emptyConversation(), frame(1, { controller: { ...status, title: 'My trip plan' } }), 0);
    expect(named.status.title).toBe('My trip plan');
    expect(applyFrame(named, frame(2, { controller: status }), 0).status.title).toBe('My trip plan');
  });

  it('takes the window and the compaction point from a status frame, and the count when it carries one', () => {
    const s = applyFrame(
      emptyConversation(),
      frame(1, { controller: { ...status, contextUsed: 7000, contextLimit: 32_768, contextCompactAt: 19_169 } }),
      0,
    );
    expect(s.status).toMatchObject({ contextUsed: 7000, contextLimit: 32_768, contextCompactAt: 19_169 });
  });

  it('keeps the count it has when a status frame carries none, and follows the next that does', () => {
    let s = applyFrame(emptyConversation(), frame(1, { controller: { ...status, contextUsed: 900 } }), 0);
    s = applyFrame(s, frame(2, { controller: { ...status, contextLimit: 131_072 } }), 0);
    expect(s.status).toMatchObject({ contextUsed: 900, contextLimit: 131_072 });
    s = applyFrame(s, frame(3, { controller: { ...status, contextUsed: 1200, contextLimit: 131_072 } }), 0);
    expect(s.status).toMatchObject({ contextUsed: 1200, contextLimit: 131_072 });
  });

  it("never takes a request's estimated size for the count: only the engine's own figure moves the meter", () => {
    let s = applyFrame(emptyConversation(), frame(1, { controller: { ...status, contextUsed: 80_000 } }), 0);
    // The estimate runs high (about 1.2 times what the server counts on the development Mac).
    s = applyFrame(s, frame(2, { event: { type: 'request', promptTokens: 96_000, newTokens: 300 } }), 0);
    expect(s.status.contextUsed).toBe(80_000);
    // Before anything is measured there is no count at all, so no meter.
    const first = applyFrame(
      emptyConversation({ contextLimit: 131_072 }),
      frame(1, { event: { type: 'request', promptTokens: 3318, newTokens: 3318 } }),
      0,
    );
    expect(contextMeter(first.status)).toBeUndefined();
  });

  it('drops the window when the model it moved to has none the engine can state', () => {
    let s = applyFrame(emptyConversation(), frame(1, { controller: { ...status, contextLimit: 131_072 } }), 0);
    s = applyFrame(s, frame(2, { controller: { ...status, model: 'other', contextUsed: 900 } }), 0);
    expect(s.status.contextLimit).toBeUndefined();
    expect(s.status.contextCompactAt).toBeUndefined();
    expect(contextMeter(s.status)).toMatchObject({ text: '900 tokens' });
  });

  it('hides the meter again when the engine says nothing is used (/clear)', () => {
    let s = applyFrame(emptyConversation(), frame(1, { controller: { ...status, contextUsed: 900 } }), 0);
    expect(contextMeter(s.status)).toBeDefined();
    s = applyFrame(s, frame(2, { controller: { ...status, contextUsed: 0, contextLimit: 131_072 } }), 0);
    expect(contextMeter(s.status)).toBeUndefined();
  });

  /** A connection whose session.open and session.attach answer with `reply`. */
  const replying = (reply: Record<string, unknown>) =>
    ({
      onEvent: () => {},
      onState: () => {},
      onSaved: () => {},
      follow: () => {},
      request: async () => reply,
    }) as unknown as Connection;
  const opened = async (reply: Record<string, unknown>) => {
    const conversations = new Conversations(replying({ sessionId: 's1', mode: 'chat', model: 'm', ...reply }));
    return conversations.get(await conversations.open({ cwd: '/srv/notes', mode: 'chat' }))?.status;
  };

  it('reads the window from the open reply, so the first request already has something to be out of', async () => {
    const status = await opened({ contextUsed: 0, contextLimit: 131_072, contextCompactAt: 95_846 });
    expect(status).toMatchObject({ contextUsed: 0, contextLimit: 131_072, contextCompactAt: 95_846 });
  });

  it('reads the count too from an attach reply: a second tab shows the meter of a conversation under way', async () => {
    const conversations = new Conversations(
      replying({ mode: 'chat', model: 'm', contextUsed: 12_400, contextLimit: 131_072 }),
    );
    await conversations.attach('s1');
    expect(contextMeter(conversations.get('s1')?.status ?? {})).toMatchObject({ used: 12_400, limit: 131_072 });
  });

  it('ignores a figure in a reply that is not a whole number in range, as it would a missing one', async () => {
    for (const bad of ['131072', 0, -1, 1.5, null, Number.MAX_SAFE_INTEGER + 2]) {
      const status = await opened({ contextLimit: bad, contextCompactAt: bad });
      expect(status?.contextLimit, String(bad)).toBeUndefined();
      expect(status?.contextCompactAt, String(bad)).toBeUndefined();
    }
    for (const bad of ['900', -1, 1.5, null]) expect((await opened({ contextUsed: bad }))?.contextUsed).toBeUndefined();
  });
});

describe("the meter's rules in the stylesheet", () => {
  it('draws the ring the size of an icon, in a box the size of the icon buttons beside it', () => {
    expect(declared('.context-ring', 'inline-size')).toBe('var(--spacing-5)');
    expect(declared('.context-ring', 'block-size')).toBe('var(--spacing-5)');
    expect(declared('.context-meter', 'inline-size')).toBe(declared('.status-icon', 'inline-size'));
    expect(declared('.context-meter', 'block-size')).toBe(declared('.status-icon', 'block-size'));
  });

  it("draws the tick in the page's ink, so it stands out from the track and from every step of the fill", () => {
    expect(declared('.context-ring-tick', 'stroke')).toBe('var(--color-text-primary)');
  });
});
