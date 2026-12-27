import { afterEach, describe, expect, it } from 'vitest';
import type { ContextBreakdown } from '../src/interaction/contextview';
import { contextRows } from '../src/interaction/contextview';
import { applyLightPalette, theme } from '../src/style';
import { contextColour } from '../src/ui/contextpanel';
import {
  type ContextKey,
  type ContextLine,
  type ContextScreenOptions,
  type ContextState,
  contextKey,
  contextScreen,
  openContextState,
  type Span,
} from '../src/ui/contextscreen';
import { displayWidth } from '../src/ui/graphemes';
import { textRows } from '../src/ui/viewport';
import { contrast } from './css';

const TOOLS = Array.from({ length: 40 }, (_, i) => ({ name: `tool_${i}`, tokens: 100 }));
const B: ContextBreakdown = {
  used: 21_000,
  measured: true,
  budget: 123_000,
  compactAt: 95_000,
  free: 74_000,
  buffer: 28_000,
  images: 0,
  categories: [
    { id: 'system', name: 'System prompt', tokens: 6000, parts: [{ name: 'How to work', tokens: 6000 }] },
    { id: 'tools', name: 'Tool schemas', tokens: 4000, parts: TOOLS },
    { id: 'messages', name: 'Messages', tokens: 10_000, parts: [{ name: 'Tool results', tokens: 10_000 }] },
    {
      id: 'added',
      name: 'Added context (time, git, memory)',
      tokens: 1000,
      parts: [{ name: '<context>', tokens: 1000 }],
    },
  ],
  largest: [{ name: '#2 read_file result — const a = 1;', tokens: 8000 }],
};
/** The sizes the App gives the panel in a 120×40 and an 80×24 terminal. */
const WIDE: ContextScreenOptions = { width: 112, rows: 26 };
const SMALL: ContextScreenOptions = { width: 72, rows: 10 };

const text = (spans: Span[]) => spans.map((s) => s.text).join('');
const lines = (l: ContextLine[]) => l.map((x) => text(x.spans));
function press(state: ContextState, o: ContextScreenOptions, ...keys: (keyof ContextKey)[]): ContextState {
  return keys.reduce((s, k) => {
    const next = contextKey(s, { [k]: true }, o);
    if (typeof next === 'string') throw new Error(next);
    return next;
  }, state);
}
/** The words round the rows, which wrap in a narrow window. */
const words = (s: ReturnType<typeof contextScreen>) =>
  [s.title, s.headline, ...s.notes, s.message, s.footer].filter((t) => t !== undefined);
/** The lines a screen draws, its padding excluded, as ContextPanel lays it out. */
function height(s: ReturnType<typeof contextScreen>, width: number): number {
  const body = s.beside
    ? Math.max(s.grid.length, s.lines.length)
    : s.lines.length + (s.grid.length ? s.grid.length + 1 : 0);
  return textRows(words(s), width) + (s.spaced ? 2 : 0) + body;
}

describe('the /context panel', () => {
  const start = openContextState(B);

  it('opens on the headline, the rows with their tokens and share, and where quail summarizes', () => {
    const s = contextScreen(start, WIDE);
    expect(s.headline).toBe('About 21k of 123k usable tokens (17%)');
    expect(lines(s.lines)).toEqual([
      '█ System prompt                      6.0k   5%',
      '▓ Tool schemas                       4.0k   3%',
      '▒ Messages                            10k   8%',
      '░ Added context (time, git, memory)  1.0k  <1%'.replace('<1%', ' 1%'),
      '· Free space                          74k  60%',
      '× Compaction buffer                   28k  23%',
    ]);
    expect(s.notes).toEqual(['quail summarizes older turns past 95k tokens.']);
    expect(s.footer).toBe('↑↓ select · enter details · s summarize now · esc close');
  });

  it('puts the grid beside the list in 120×40 and in 80×24, above it when narrow, and drops it when short too', () => {
    expect(contextScreen(start, WIDE)).toMatchObject({ beside: true, spaced: true });
    expect(contextScreen(start, WIDE).grid).toHaveLength(10);
    expect(contextScreen(start, SMALL)).toMatchObject({ beside: true, spaced: false });
    expect(contextScreen(start, SMALL).grid).toHaveLength(6);
    const narrow = contextScreen(start, { width: 50, rows: 26 });
    expect(narrow.beside).toBe(false);
    expect(narrow.grid).toHaveLength(5);
    expect(contextScreen(start, { width: 50, rows: 10 }).grid).toEqual([]);
  });

  it('draws no grid for a screen reader, and names the same keys', () => {
    const s = contextScreen(start, { ...WIDE, grid: false });
    expect(s.grid).toEqual([]);
    expect(s.footer).toContain('s summarize now');
  });

  it('never draws more lines or columns than it was given, at any size', () => {
    for (let width = 36; width <= 120; width += 7) {
      for (let rows = 7; rows <= 30; rows++) {
        const o = { width, rows, working: true };
        const refused = press(start, o, 'summarize');
        for (const state of [
          start,
          refused,
          press(start, o, 'down', 'enter'),
          press(start, o, 'down', 'down', 'enter'),
        ]) {
          const s = contextScreen(state, o);
          // Under the least a panel can be useful in, its three rows still show.
          const least = textRows(words(s), width) + 3;
          expect(height(s, width), `${width}×${rows}`).toBeLessThanOrEqual(Math.max(rows, least));
          expect(least, `${width}×${rows}`).toBeLessThanOrEqual(Math.max(rows, 8));
          const grid = Math.max(0, ...s.grid.map((l) => displayWidth(text(l))));
          const list = Math.max(
            ...s.lines.map((l) => displayWidth(text(l.spans)) + (l.selected === undefined ? 0 : 2)),
          );
          expect(s.beside ? grid + 3 + list : Math.max(grid, list), `${width}×${rows}`).toBeLessThanOrEqual(width);
        }
      }
    }
  });

  it('draws each category in its own glyph and colour, the grid as the list', () => {
    const s = contextScreen(start, WIDE);
    const glyphs = new Map(s.lines.map((l) => [l.spans[0].tone, l.spans[0].text.trim()]));
    expect(new Set(glyphs.values()).size).toBe(contextRows(B).length);
    for (const span of s.grid.flat())
      expect(new Set(span.text.trim().split(' '))).toEqual(new Set([glyphs.get(span.tone)]));
    expect(new Set([...glyphs.keys()].map(contextColour)).size).toBe(glyphs.size);
  });

  it('moves with the arrows, stopping at the ends, and offers details only where there are some', () => {
    expect(press(start, WIDE, 'up').cursor).toBe(0);
    const end = press(start, WIDE, ...Array(9).fill('down'));
    expect(end.cursor).toBe(5);
    expect(contextScreen(end, WIDE).footer).toBe('↑↓ select · s summarize now · esc close');
    expect(press(end, WIDE, 'enter').open).toBeUndefined();
  });

  it('opens a row with enter or right and goes back with left or esc, to the same row; esc at the top closes', () => {
    for (const open of ['enter', 'right'] as const) {
      const parts = press(start, WIDE, 'down', open);
      expect(contextScreen(parts, WIDE).title).toBe('Context: Tool schemas');
      for (const back of ['left', 'escape'] as const) {
        expect(press(parts, WIDE, back)).toMatchObject({ cursor: 1, open: undefined });
      }
    }
    expect(contextKey(start, { escape: true }, WIDE)).toBe('close');
    expect(contextKey(start, { left: true }, WIDE)).toBe(start);
  });

  it('summarizes on s, and while quail works only says why it does not', () => {
    const busy = { ...WIDE, working: true };
    expect(contextKey(start, { summarize: true }, WIDE)).toBe('summarize');
    const refused = press(start, busy, 'summarize');
    const why = "quail is working. Summarize when it's done.";
    expect(contextScreen(refused, busy)).toMatchObject({ message: why, footer: contextScreen(start, busy).footer });
    // It goes with the next key, and once it is no longer so.
    expect(contextScreen(press(refused, busy, 'down'), busy).message).toBeUndefined();
    expect(contextScreen(refused, WIDE).message).toBeUndefined();
    expect(contextKey(refused, { summarize: true }, WIDE)).toBe('summarize');
    // Where there is no line to spare, it stands in for the keys.
    const tight = { width: 72, rows: 6, working: true };
    expect(contextScreen(refused, tight)).toMatchObject({ message: why, footer: undefined });
  });

  it('takes no s among the parts of a row, whose last line does not name it', () => {
    const parts = press(start, WIDE, 'enter');
    expect(contextScreen(parts, WIDE).footer).not.toContain('summarize');
    expect(contextKey(parts, { summarize: true }, WIDE)).toEqual(parts);
  });

  it('scrolls a long list, says where it is, and stops at its ends', () => {
    const parts = press(start, SMALL, 'down', 'enter');
    const top = contextScreen(parts, SMALL);
    expect(top.headline).toBe('4.0k tokens, 3% of the usable context · 1–5 of 40');
    expect(top.footer).toBe('↑↓ scroll · ← or esc back');
    expect(lines(contextScreen(press(parts, SMALL, 'down'), SMALL).lines)[0]).toContain('tool_1 ');
    const bottom = press(parts, SMALL, ...Array(60).fill('down'));
    expect(contextScreen(bottom, SMALL).headline).toContain('36–40 of 40');
    // One press up moves at once: the presses past the end were not counted.
    expect(contextScreen(press(bottom, SMALL, 'up'), SMALL).headline).toContain('35–39 of 40');
  });

  it('lists the largest single items under the messages', () => {
    const s = contextScreen(press(start, WIDE, 'down', 'down', 'enter'), WIDE);
    expect(lines(s.lines).map((l) => l.trimEnd())).toEqual([
      'Tool results                         10k   8%',
      '',
      'Largest items',
      '#2 read_file result — const a = 1;  8.0k   7%',
    ]);
    expect(s.footer).toBe('← or esc back');
  });
});

describe("the panel's colours", () => {
  const dark = { ...theme };
  afterEach(() => Object.assign(theme, dark));
  it.each(['dark', 'light'])('stand 3:1 off the panel in the %s palette', (palette) => {
    if (palette === 'light') applyLightPalette();
    for (const { id } of contextRows(B)) {
      expect(contrast(contextColour(id), theme.panel), id).toBeGreaterThanOrEqual(3);
    }
  });
});
