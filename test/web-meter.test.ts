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
  compactionCell,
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

describe('where compaction starts on the bar', () => {
  /** The pixels of the notch: what the art gains when it is drawn for a compaction cell. */
  const notchOf = (cell: number | undefined, theme: Theme = 'dark') => {
    const plain = new Set(meterRects(7, theme).map((r) => JSON.stringify(r)));
    return meterRects(7, theme, cell).filter((r) => !plain.has(JSON.stringify(r)));
  };

  it('is the cell the compaction point falls in: the fifteenth of twenty for the default window', () => {
    // 95,846 of 131,072 is 73%, inside the cell that covers 70% to 75%.
    expect(compactionCell(95_846, 131_072)).toBe(14);
    expect(compactionCell(19_169, 32_768)).toBe(11);
    expect(compactionCell(50, 100)).toBe(10);
    expect(compactionCell(1, 131_072)).toBe(0);
    expect(compactionCell(99, 100)).toBe(19);
  });

  it('is unknown without a point inside the window, and then nothing is drawn for it', () => {
    for (const point of [undefined, 0, -1, Number.NaN, 131_072, 140_000]) {
      expect(compactionCell(point, 131_072), String(point)).toBeUndefined();
    }
    expect(compactionCell(95_846, 0)).toBeUndefined();
    expect(notchOf(undefined)).toEqual([]);
  });

  it.each(THEMES)(
    'notches the frame one pixel in, top and bottom, at the left edge of that cell, in the %s theme',
    (theme) => {
      const { track } = METER_PALETTE[theme];
      // Cell 14 starts at x = 2 + 14 * 3 = 44; the notch is the column before it, between two cells.
      expect(notchOf(14, theme)).toEqual([
        { x: 43, y: 1, w: 1, h: 1, fill: track },
        { x: 43, y: METER_H - 2, w: 1, h: 1, fill: track },
      ]);
      expect(notchOf(0, theme).map((r) => r.x)).toEqual([1, 1]);
      expect(notchOf(19, theme).map((r) => r.x)).toEqual([58, 58]);
    },
  );

  it('stands at the same place however full the bar is, and covers no pixel of a cell or the frame', () => {
    for (const lit of [0, 7, 14, 15, 20]) {
      const rects = meterRects(lit, 'light', 14);
      const notch = rects.filter((r) => r.x === 43);
      expect(
        notch.map((r) => [r.y, r.w, r.h]),
        `${lit} lit`,
      ).toEqual([
        [1, 1, 1],
        [METER_H - 2, 1, 1],
      ]);
      const covered = new Set<string>();
      for (const r of rects) {
        for (let y = r.y; y < r.y + r.h; y++) {
          for (let x = r.x; x < r.x + r.w; x++) {
            expect(covered.has(`${x},${y}`), `${x},${y} drawn twice`).toBe(false);
            covered.add(`${x},${y}`);
          }
        }
      }
    }
  });

  it('is not drawn for a cell outside the bar', () => {
    for (const cell of [-1, 20, 2.5, Number.NaN]) expect(notchOf(cell), String(cell)).toEqual([]);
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
  const RULE = 'Quail summarises the conversation at 95.8k.';

  it('shows the tokens used out of the window, in short beside the bar and in full for the tooltip', () => {
    expect(contextMeter({ contextUsed: 12_400, contextLimit: 131_072 })).toEqual({
      used: 12_400,
      limit: 131_072,
      lit: 1,
      text: '12.4k / 131k',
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

  it('says where quail summarises as a plain fact whenever the engine named the point, and notches the bar there', () => {
    expect(contextMeter({ contextUsed: 12_400, ...WINDOW })).toMatchObject({
      notch: 14,
      tip: `${counted('12,400')}. ${RULE}`,
    });
    // The point is written as the count is: a 32,768 window compacts at 19.2k.
    expect(contextMeter({ contextUsed: 900, contextLimit: 32_768, contextCompactAt: 19_169 })).toMatchObject({
      notch: 11,
      tip: '900 of 32,768 tokens of context used. Quail summarises the conversation at 19.2k.',
    });
  });

  it('says quail will compact soon only once the count has passed that point', () => {
    const at = (contextUsed: number) => contextMeter({ contextUsed, ...WINDOW })?.tip;
    expect(at(95_846)).toBe(`${counted('95,846')}. ${RULE}`);
    expect(at(95_847)).toBe(`${counted('95,847')}. ${RULE} Quail will compact the conversation soon.`);
    expect(at(131_071)).toBe(`${counted('131,071')}. ${RULE} Quail will compact the conversation soon.`);
  });

  it('says what the engine does once the window is full: it drops old output and turns, it does not summarise', () => {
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
      expect(view).not.toHaveProperty('notch');
    }
    // Nor for a point at or past the window, which no bar could mark.
    const beyond = contextMeter({ contextUsed: 12_400, contextLimit: 131_072, contextCompactAt: 131_072 });
    expect(beyond?.tip).toBe(counted('12,400'));
    expect(beyond).not.toHaveProperty('notch');
  });

  it('lights every cell at or past the window, and still says the real count', () => {
    const over = contextMeter({ contextUsed: 140_000, contextLimit: 131_072 });
    expect(over).toMatchObject({ lit: 20, text: '140k / 131k', tip: counted('140,000') });
  });
});

describe('the context meter', () => {
  const meter = (props: Parameters<typeof ContextMeter>[0]) => html(createElement(ContextMeter, props));
  const attr = (out: string, name: string) => new RegExp(` ${name}="([^"]*)"`).exec(out)?.[1];
  const TIP = '12,400 of 131,072 tokens of context used. Quail summarises the conversation at 95.8k.';

  it('is one picture a screen reader reads once: the count in whole numbers and what quail does about it', () => {
    const out = meter({ used: 12_400, limit: 131_072, compactAt: 95_846 });
    expect(out).toMatch(/<div class="context-meter" role="img" aria-label="/);
    expect(attr(out, 'aria-label')).toBe(TIP);
    // No second value beside the name: a range's value text would say the count again.
    for (const again of ['aria-valuetext', 'aria-valuenow', 'aria-describedby', 'role="meter"']) {
      expect(out).not.toContain(again);
    }
    // Reachable by keyboard, so the count in full shows on focus where the short one has no room.
    expect(attr(out, 'tabindex')).toBe('0');
  });

  it('gives its tooltip the very words of its name, which is how the tooltip knows it describes nothing more', () => {
    // Astryx adds aria-describedby unless the tooltip's text is the trigger's aria-label, character for character.
    const out = meter({ used: 12_400, limit: 131_072, compactAt: 95_846 });
    const copies = out.split(TIP).length - 1;
    // The name, and the tooltip's own copy of its text (hidden, and named by nothing).
    expect(copies).toBe(2);
    expect(out).toMatch(new RegExp(`<span[^>]* hidden=""[^>]*>${TIP.replace(/[.]/g, '\\.')}</span>`));
  });

  it('writes the short count before the bar, so the bar keeps its place as the count grows a digit', () => {
    const out = meter({ used: 46_000, limit: 131_072 });
    expect(out).toMatch(
      /<span class="context-count">.*>46\.0k \/ 131k<\/span><\/span><svg class="pixel-meter meter-sm"/,
    );
  });

  it('draws the bar as hard-edged art hidden from readers', () => {
    const out = meter({ used: 46_000, limit: 131_072 });
    expect(out).toMatch(
      /<svg class="pixel-meter meter-sm" viewBox="0 0 63 7" shape-rendering="crispEdges" aria-hidden="true" focusable="false">/,
    );
    const fills = [...out.matchAll(/<rect [^>]*fill="([^"]+)"/g)].map((m) => m[1]);
    // 46,000 of 131,072 is 35%: seven of the twenty cells, each in its own colour.
    expect(fills.filter((f) => f !== METER_PALETTE.dark.track)).toEqual(
      Array.from({ length: 7 }, (_, i) => cellColour(i, 'dark')),
    );
    expect(out).not.toContain('style=');
  });

  it('notches the bar where compaction starts, and leaves the notch out when the engine named no point', () => {
    const notch = /<rect x="43" y="1" width="1" height="1"/;
    expect(meter({ used: 46_000, limit: 131_072, compactAt: 95_846 })).toMatch(notch);
    expect(meter({ used: 46_000, limit: 131_072 })).not.toMatch(notch);
  });

  it('says the compaction note in its name once the engine is due to compact', () => {
    const out = meter({ used: 100_000, limit: 131_072, compactAt: 95_846 });
    expect(attr(out, 'aria-label')).toBe(
      '100,000 of 131,072 tokens of context used. Quail summarises the conversation at 95.8k. Quail will compact the conversation soon.',
    );
  });

  it('is the count alone with no bar when there is no window, read and reached the same way', () => {
    const out = meter({ used: 12_400 });
    expect(out).toMatch(
      /<div class="context-meter" role="img" aria-label="12,400 tokens of context used" tabindex="0">/,
    );
    expect(out).not.toContain('<svg');
    expect(out).toContain('>12.4k tokens</span>');
  });

  it('draws nothing before the first reply is measured', () => {
    expect(meter({})).toBe('');
    expect(meter({ used: 0, limit: 131_072 })).toBe('');
  });

  it('is drawn again only when one of its three numbers changes, not for every frame of streamed text', () => {
    // memo compares props one by one, and these are numbers: a text frame leaves all three as they were.
    expect((ContextMeter as unknown as { $$typeof: symbol }).$$typeof).toBe(Symbol.for('react.memo'));
    const frame = (seq: number, body: object) =>
      ({ kind: 'event', sessionId: 's', seq, ...body }) as unknown as Parameters<typeof applyFrame>[1];
    const before = emptyConversation({ contextUsed: 12_400, contextLimit: 131_072, contextCompactAt: 95_846 });
    const after = applyFrame(before, frame(1, { event: { type: 'text', text: 'A covey' } }));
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
    );
  const corner = (out: string) => /<div class="chat-corner">(.*?)<div class="conversation">/.exec(out)?.[1] ?? '';

  it('shows the meter in the corner of the chat area: the count and the bar, then Share, then the egg', () => {
    const out = corner(page(asked({ contextLimit: 131_072 })));
    const order = ['class="context-meter"', '12.4k / 131k', 'class="pixel-meter', 'share-button', 'pixel-egg'];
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
    expect(out).toMatch(
      /^<div class="conversation-only"><div class="chat-area"><div class="chat-corner"><div class="chat-heading">(?:(?!<\/div>).)*<\/div><canvas class="pixel-egg egg-sm"/,
    );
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

  it('sets the count in figures of one width, on one line, at the end of its box against the bar', () => {
    expect(declared('.context-meter', 'font-variant-numeric')).toBe('tabular-nums');
    expect(declared('.context-count', 'white-space')).toBe('nowrap');
    // The box ends at Share and its parts are packed to that end, so a longer count grows away from the bar.
    expect(declared('.context-meter', 'justify-content')).toBe('flex-end');
  });

  it('gives the count up before the bar where the corner is too narrow for both: the bar wraps into a one-line box', () => {
    expect(declared('.context-meter', 'display')).toBe('flex');
    // The count comes first, so it is the bar that wraps; reversed and packed to the far edge, the bar's line is
    // the one inside the box.
    expect(declared('.context-meter', 'flex-wrap')).toBe('wrap-reverse');
    expect(declared('.context-meter', 'align-content')).toBe('flex-end');
    expect(declared('.context-meter', 'overflow')).toBe('hidden');
    expect(declared('.context-meter', 'block-size')).toBe('var(--spacing-6)');
    // The count's line then lands a whole box below the bar, outside the clip, never half shown.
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

  it('moves nothing: the bar changes once per reply, with no transition or animation to reduce', () => {
    for (const selector of ['.context-meter', '.pixel-meter', '.context-count']) {
      expect(declared(selector, 'transition'), selector).toBeUndefined();
      expect(declared(selector, 'animation'), selector).toBeUndefined();
    }
  });
});
