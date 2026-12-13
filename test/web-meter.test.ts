import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { neutralTheme } from '@astryxdesign/theme-neutral/built';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { Connection } from '../web/src/connection';
import { contextMeter, formatTokens } from '../web/src/context';
import {
  cellColour,
  litCells,
  METER_CELLS,
  METER_H,
  METER_PALETTE,
  METER_W,
  type MeterRect,
  meterRects,
} from '../web/src/pixel/meter';
import { applyFrame, Conversations, emptyConversation } from '../web/src/store';
import { ContextMeter } from '../web/src/views/ContextMeter';
import { Conversation } from '../web/src/views/Conversation';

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
  it('lights cells in proportion to the tokens used, left to right', () => {
    expect(METER_CELLS).toBe(20);
    expect(litCells(35, 100)).toBe(7);
    expect(litCells(60, 100)).toBe(12);
    expect(litCells(85, 100)).toBe(17);
    expect(litCells(12_400, 131_072)).toBe(1);
    expect(litCells(65_536, 131_072)).toBe(10);
  });

  it('lights one cell as soon as anything is used, and none before', () => {
    expect(litCells(0, 131_072)).toBe(0);
    expect(litCells(1, 131_072)).toBe(1);
    expect(litCells(2, 100)).toBe(1);
  });

  it('lights every cell only at the limit or past it, so a full bar means full', () => {
    expect(litCells(99_999, 100_000)).toBe(19);
    expect(litCells(100_000, 100_000)).toBe(20);
    expect(litCells(150_000, 100_000)).toBe(20);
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
      expect(hues[10]).toBeGreaterThan(25);
      expect(hues[10]).toBeLessThan(55);
      expect(Math.min(hues[19], 360 - hues[19])).toBeLessThan(10);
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

  it('are the same for a cell outside the bar as for its nearest end', () => {
    expect(cellColour(-3, 'dark')).toBe(cellColour(0, 'dark'));
    expect(cellColour(99, 'dark')).toBe(cellColour(METER_CELLS - 1, 'dark'));
  });
});

describe("the meter's art", () => {
  /** The art as rows of characters: `#` the frame and the empty slots (the track colour), a digit for a lit cell. */
  const drawn = (rects: MeterRect[], theme: Theme) => {
    const grid = Array.from({ length: METER_H }, () => Array.from({ length: METER_W }, () => '.'));
    for (const r of rects) {
      for (let y = r.y; y < r.y + r.h; y++) {
        for (let x = r.x; x < r.x + r.w; x++) {
          expect(grid[y][x], `two rects cover ${x},${y}`).toBe('.');
          grid[y][x] = r.fill === METER_PALETTE[theme].track ? '#' : 'o';
        }
      }
    }
    return grid.map((row) => row.join(''));
  };

  it('is a 63 by 7 frame with its corners cut, around twenty cells two pixels wide and one apart', () => {
    const rows = drawn(meterRects(0, 'dark'), 'dark');
    expect([METER_W, METER_H]).toEqual([63, 7]);
    const slots = Array.from({ length: METER_CELLS }, () => '##').join('.');
    expect(rows).toEqual([
      `.${'#'.repeat(61)}.`,
      `#${'.'.repeat(61)}#`,
      `#${'.'.repeat(61)}#`,
      `#.${slots}.#`,
      `#${'.'.repeat(61)}#`,
      `#${'.'.repeat(61)}#`,
      `.${'#'.repeat(61)}.`,
    ]);
  });

  it('draws a lit cell three pixels tall and an empty one as a dash, so the fill reads without its colours', () => {
    const rows = drawn(meterRects(7, 'light'), 'light');
    const lit = Array.from({ length: 7 }, () => 'oo');
    const dashes = Array.from({ length: 13 }, () => '##');
    const blanks = Array.from({ length: 13 }, () => '..');
    for (const y of [2, 4]) expect(rows[y]).toBe(`#.${[...lit, ...blanks].join('.')}.#`);
    expect(rows[3]).toBe(`#.${[...lit, ...dashes].join('.')}.#`);
  });

  it('colours each lit cell by its place in the bar, in the colours of the theme it is drawn for', () => {
    for (const theme of THEMES) {
      const cells = meterRects(METER_CELLS, theme).filter((r) => r.h === 3 && r.w === 2);
      expect(cells.map((r) => r.fill)).toEqual(Array.from({ length: METER_CELLS }, (_, i) => cellColour(i, theme)));
      expect(cells.map((r) => r.x)).toEqual(Array.from({ length: METER_CELLS }, (_, i) => 2 + i * 3));
    }
    expect(cellColour(0, 'light')).not.toBe(cellColour(0, 'dark'));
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

  it('shows the tokens used out of the window, in short beside the bar and in full for a reader', () => {
    expect(contextMeter({ contextUsed: 12_400, contextLimit: 131_072 })).toEqual({
      used: 12_400,
      limit: 131_072,
      lit: 1,
      text: '12.4k / 131k',
      label: '12,400 of 131,072 tokens of context used',
      tip: '12,400 of 131,072 tokens of context used',
    });
  });

  it('shows the count alone, with no bar, when the engine sent no window', () => {
    expect(contextMeter({ contextUsed: 12_400 })).toEqual({
      used: 12_400,
      text: '12.4k tokens',
      label: '12,400 tokens of context used',
      tip: '12,400 tokens of context used',
    });
  });

  it('says quail will compact soon only once the count has passed the point the engine named', () => {
    const at = (contextUsed: number) =>
      contextMeter({ contextUsed, contextLimit: 131_072, contextCompactAt: 95_846 })?.tip;
    expect(at(95_846)).toBe('95,846 of 131,072 tokens of context used');
    expect(at(95_847)).toBe('95,847 of 131,072 tokens of context used. quail will compact the conversation soon.');
    // 90% of the window says nothing when the engine named no point: the page does not guess one.
    expect(contextMeter({ contextUsed: 118_000, contextLimit: 131_072 })?.tip).toBe(
      '118,000 of 131,072 tokens of context used',
    );
  });

  it('lights every cell at or past the window, and still says the real count', () => {
    const over = contextMeter({ contextUsed: 140_000, contextLimit: 131_072 });
    expect(over).toMatchObject({ lit: 20, text: '140k / 131k', label: '140,000 of 131,072 tokens of context used' });
  });
});

describe('the context meter', () => {
  const meter = (status: Parameters<typeof contextMeter>[0]) => html(createElement(ContextMeter, { status }));
  const attr = (out: string, name: string) => new RegExp(` ${name}="([^"]*)"`).exec(out)?.[1];

  it('is a meter a screen reader can read: its range, where it stands and the count in words', () => {
    const out = meter({ contextUsed: 12_400, contextLimit: 131_072 });
    expect(out).toMatch(/<div class="context-meter" role="meter"/);
    expect(attr(out, 'aria-label')).toBe('Context');
    expect(attr(out, 'aria-valuemin')).toBe('0');
    expect(attr(out, 'aria-valuemax')).toBe('131072');
    expect(attr(out, 'aria-valuenow')).toBe('12400');
    expect(attr(out, 'aria-valuetext')).toBe('12,400 of 131,072 tokens of context used');
    // Reachable by keyboard, so the count in full shows on focus where the short one has no room.
    expect(attr(out, 'tabindex')).toBe('0');
  });

  it('draws the bar as hard-edged art hidden from readers, with the short count beside it', () => {
    const out = meter({ contextUsed: 46_000, contextLimit: 131_072 });
    expect(out).toMatch(
      /<svg class="pixel-meter meter-sm" viewBox="0 0 63 7" shape-rendering="crispEdges" aria-hidden="true" focusable="false">/,
    );
    const fills = [...out.matchAll(/<rect [^>]*fill="([^"]+)"/g)].map((m) => m[1]);
    // 46,000 of 131,072 is 35%: seven of the twenty cells, each in its own colour.
    expect(fills.filter((f) => f !== METER_PALETTE.dark.track)).toEqual(
      Array.from({ length: 7 }, (_, i) => cellColour(i, 'dark')),
    );
    expect(out).toMatch(/<span class="context-count">.*>46\.0k \/ 131k<\/span><\/span>/);
    expect(out).not.toContain('style=');
  });

  it('keeps the value it reports inside its range when the count has passed the window', () => {
    const out = meter({ contextUsed: 140_000, contextLimit: 131_072 });
    expect(attr(out, 'aria-valuenow')).toBe('131072');
    expect(attr(out, 'aria-valuetext')).toBe('140,000 of 131,072 tokens of context used');
  });

  it('carries the same sentence as its tooltip, with the compaction note once the engine is due to compact', () => {
    const out = meter({ contextUsed: 100_000, contextLimit: 131_072, contextCompactAt: 95_846 });
    expect(out).toContain('100,000 of 131,072 tokens of context used. quail will compact the conversation soon.');
  });

  it('is the count alone, with no bar and no meter role, when there is no window to measure against', () => {
    const out = meter({ contextUsed: 12_400 });
    expect(out).toMatch(/<div class="context-meter"/);
    expect(out).not.toContain('role="meter"');
    expect(out).not.toContain('<svg');
    expect(out).toContain('>12.4k tokens</span>');
    expect(out).toContain('12,400 tokens of context used');
  });

  it('draws nothing before the first request', () => {
    expect(meter({})).toBe('');
    expect(meter({ contextUsed: 0, contextLimit: 131_072 })).toBe('');
  });
});

describe('the conversation page', () => {
  const connection = {
    onEvent: () => () => {},
    request: () => new Promise(() => {}),
    engineVersion: '0.4.0',
  } as unknown as Connection;
  const page = (state: ReturnType<typeof emptyConversation>) => {
    const conversations = { subscribe: () => () => {}, get: () => state } as unknown as Conversations;
    return html(createElement(Conversation, { connection, conversations, sessionId: 's' }));
  };
  const frame = (seq: number, body: object) =>
    ({ kind: 'event', sessionId: 's', seq, ...body }) as unknown as Parameters<typeof applyFrame>[1];
  /** A conversation the engine has counted 12,400 tokens in, with one message in the transcript. */
  const asked = (status: Parameters<typeof emptyConversation>[0]) =>
    applyFrame(
      emptyConversation({ contextUsed: 12_400, ...status }),
      frame(1, { controller: { kind: 'turn.started', turnId: 't1', input: 'What is a covey?' } }),
    );
  const corner = (out: string) => /<div class="chat-corner">(.*?)<div class="conversation">/.exec(out)?.[1] ?? '';

  it('shows the meter in the corner of the chat area: the bar and the count, then Share, then the egg', () => {
    const out = corner(page(asked({ contextLimit: 131_072 })));
    const order = ['class="context-meter"', 'class="pixel-meter', '12.4k / 131k', 'share-button', 'pixel-egg'];
    const places = order.map((part) => out.indexOf(part));
    expect(
      places.every((at) => at >= 0),
      out,
    ).toBe(true);
    expect(places).toEqual([...places].sort((a, b) => a - b));
  });

  it('shows the count alone there when the engine sent no window', () => {
    const out = corner(page(asked({})));
    expect(out).toContain('>12.4k tokens</span>');
    expect(out).not.toContain('pixel-meter');
  });

  it('shows no meter before the first request, though the window is known', () => {
    const out = page(emptyConversation({ contextLimit: 131_072 }));
    expect(out).toMatch(/^<div class="chat-area"><div class="chat-corner"><canvas class="pixel-egg egg-sm"/);
    expect(out).not.toContain('context-meter');
  });

  it("no longer shows the count in the composer's status line, which keeps the mode, the model and auto", () => {
    const out = page(asked({ mode: 'code', model: 'ornith', contextLimit: 131_072 }));
    const status = /<div class="status">(.*?)<\/div>/.exec(out)?.[1] ?? '';
    for (const kept of ['code', 'ornith', 'auto']) expect(status).toContain(kept);
    for (const gone of ['tokens', 'context', '12.4k', '12k', '%']) expect(status).not.toContain(gone);
    expect(out.match(/12\.4k/g)).toHaveLength(1);
  });
});

describe('the store follows how full the context is', () => {
  const frame = (seq: number, body: object) =>
    ({ kind: 'event', sessionId: 's1', seq, ...body }) as unknown as Parameters<typeof applyFrame>[1];
  const status = { kind: 'status.changed', mode: 'chat', auto: false, planMode: false, model: 'm', think: false };

  it('takes the window and the compaction point from a status frame, and the count when it carries one', () => {
    const s = applyFrame(
      emptyConversation(),
      frame(1, { controller: { ...status, contextUsed: 7000, contextLimit: 32_768, contextCompactAt: 19_169 } }),
    );
    expect(s.status).toMatchObject({ contextUsed: 7000, contextLimit: 32_768, contextCompactAt: 19_169 });
  });

  it('keeps the count it has when a status frame carries none, and follows the next that does', () => {
    let s = applyFrame(emptyConversation(), frame(1, { controller: { ...status, contextUsed: 900 } }));
    s = applyFrame(s, frame(2, { controller: { ...status, contextLimit: 131_072 } }));
    expect(s.status).toMatchObject({ contextUsed: 900, contextLimit: 131_072 });
    s = applyFrame(s, frame(3, { controller: { ...status, contextUsed: 1200, contextLimit: 131_072 } }));
    expect(s.status).toMatchObject({ contextUsed: 1200, contextLimit: 131_072 });
  });

  it("never takes a request's estimated size for the count: only the engine's own figure moves the meter", () => {
    let s = applyFrame(emptyConversation(), frame(1, { controller: { ...status, contextUsed: 80_000 } }));
    // The estimate runs high (about 1.2 times what the server counts on the development Mac).
    s = applyFrame(s, frame(2, { event: { type: 'request', promptTokens: 96_000, newTokens: 300 } }));
    expect(s.status.contextUsed).toBe(80_000);
    // Before anything is measured there is no count at all, so no meter.
    const first = applyFrame(
      emptyConversation({ contextLimit: 131_072 }),
      frame(1, { event: { type: 'request', promptTokens: 3318, newTokens: 3318 } }),
    );
    expect(contextMeter(first.status)).toBeUndefined();
  });

  it('drops the window when the model it moved to has none the engine can state', () => {
    let s = applyFrame(emptyConversation(), frame(1, { controller: { ...status, contextLimit: 131_072 } }));
    s = applyFrame(s, frame(2, { controller: { ...status, model: 'other', contextUsed: 900 } }));
    expect(s.status.contextLimit).toBeUndefined();
    expect(s.status.contextCompactAt).toBeUndefined();
    expect(contextMeter(s.status)).toMatchObject({ text: '900 tokens' });
  });

  it('hides the meter again when the engine says nothing is used (/clear)', () => {
    let s = applyFrame(emptyConversation(), frame(1, { controller: { ...status, contextUsed: 900 } }));
    expect(contextMeter(s.status)).toBeDefined();
    s = applyFrame(s, frame(2, { controller: { ...status, contextUsed: 0, contextLimit: 131_072 } }));
    expect(contextMeter(s.status)).toBeUndefined();
  });

  /** A connection whose session.open and session.attach answer with `reply`. */
  const replying = (reply: Record<string, unknown>) =>
    ({ onEvent: () => {}, follow: () => {}, request: async () => reply }) as unknown as Connection;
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
    expect(contextMeter(conversations.get('s1')?.status ?? {})).toMatchObject({ text: '12.4k / 131k' });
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
  const CSS = readFileSync(join(__dirname, '..', 'web', 'src', 'app.css'), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
  const rules = [...CSS.matchAll(/([^{}]+)\{([^}]*)\}/g)];
  const declared = (selector: string, property: string): string | undefined =>
    rules
      .filter((m) => m[1].split(',').some((s) => s.trim() === selector))
      .flatMap((m) => [...m[2].matchAll(/(?:^|;)\s*([\w-]+):\s*([^;]+)/g)].filter((d) => d[1] === property))
      .map((d) => d[2].trim())
      .at(-1);

  it("draws the bar at the corner egg's pixel size, 126 by 14 CSS pixels, with hard edges", () => {
    expect(declared('.meter-sm', '--quail-pixel')).toBe(declared('.egg-sm', '--quail-pixel'));
    expect(declared('.pixel-meter', 'width')).toBe(`calc(var(--quail-pixel) * ${METER_W})`);
    expect(declared('.pixel-meter', 'height')).toBe(`calc(var(--quail-pixel) * ${METER_H})`);
    expect(declared('.pixel-meter', 'image-rendering')).toBe('pixelated');
    expect(declared('.pixel-meter', 'flex')).toBe('none');
  });

  it('sets the count in figures of one width, on one line, so a changing count does not shift the corner', () => {
    expect(declared('.context-meter', 'font-variant-numeric')).toBe('tabular-nums');
    expect(declared('.context-count', 'white-space')).toBe('nowrap');
  });

  it('gives the count up before the bar where the corner is too narrow for both: it wraps out of a one-line box', () => {
    expect(declared('.context-meter', 'display')).toBe('flex');
    expect(declared('.context-meter', 'flex-wrap')).toBe('wrap');
    expect(declared('.context-meter', 'overflow')).toBe('hidden');
    expect(declared('.context-meter', 'block-size')).toBe('var(--spacing-6)');
    // A wrapped count lands a whole box below the bar, outside the clip, never half shown.
    expect(declared('.context-meter', 'row-gap')).toBe('var(--spacing-6)');
    // The bar with its margin is as tall as the box, so it stands at one height, wrapped or not.
    expect(declared('.pixel-meter', 'margin-block')).toBe(
      `calc((var(--spacing-6) - var(--quail-pixel) * ${METER_H}) / 2)`,
    );
    // It never gives up the bar itself: the box is at least as wide as its widest part.
    expect(declared('.context-meter', 'min-inline-size')).toBe('min-content');
  });

  it("rings the meter on keyboard focus with the shell's own ring, standing off the bar and the count", () => {
    expect(declared('.context-meter:focus-visible', 'outline')).toBe(
      'var(--focus-outline-width) var(--focus-outline-style) var(--focus-outline-color)',
    );
    expect(declared('.context-meter:focus-visible', 'outline-offset')).toBe('var(--focus-outline-offset)');
  });

  it('moves nothing: the bar changes once per request, with no transition or animation to reduce', () => {
    for (const selector of ['.context-meter', '.pixel-meter', '.context-count']) {
      expect(declared(selector, 'transition'), selector).toBeUndefined();
      expect(declared(selector, 'animation'), selector).toBeUndefined();
    }
  });
});
