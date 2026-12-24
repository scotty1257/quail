import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  readSideWidth,
  SIDE_DEFAULT,
  SIDE_MIN,
  SIDE_STEP,
  SIDE_STEP_BIG,
  SIDE_WIDTH_KEY,
  sideDragWidth,
  sideKeyWidth,
  sideLayout,
  TRANSCRIPT_MIN,
  writeSideWidth,
} from '../web/src/sidepane';
import { FIT_REST_MS, followSize, RESIZE_WAIT_MS } from '../web/src/terminal/pane';
import { SideRow } from '../web/src/views/SideRow';
import { declaredAtTop, lengthPx } from './css';

describe("the side column's width", () => {
  it('shares the row evenly until the owner chooses a width', () => {
    expect(sideLayout(1600, undefined)).toEqual({
      stacked: false,
      width: 800,
      min: SIDE_MIN,
      max: 1600 - TRANSCRIPT_MIN,
    });
    expect(sideLayout(1600, 500).width).toBe(500);
  });

  it('keeps the column and the transcript their minimums', () => {
    expect(sideLayout(1600, 100).width).toBe(SIDE_MIN);
    expect(sideLayout(1600, 1500).width).toBe(1600 - TRANSCRIPT_MIN);
    // Exactly room for both.
    expect(sideLayout(TRANSCRIPT_MIN + SIDE_MIN, 900)).toMatchObject({ stacked: false, width: SIDE_MIN });
  });

  it('stacks the column under the transcript when both minimums do not fit side by side', () => {
    expect(sideLayout(TRANSCRIPT_MIN + SIDE_MIN - 1, 500).stacked).toBe(true);
    expect(sideLayout(400, undefined).stacked).toBe(true);
  });

  it('uses the choice or the default before the row is measured', () => {
    expect(sideLayout(0, undefined)).toMatchObject({ stacked: false, width: SIDE_DEFAULT });
    expect(sideLayout(0, 700)).toMatchObject({ stacked: false, width: 700 });
    expect(sideLayout(0, 10).width).toBe(SIDE_MIN);
  });

  it('moves with the arrow keys, further with Shift, and to the ends with Home and End', () => {
    const layout = sideLayout(1600, 600);
    const key = (k: string, shiftKey = false, rtl = false) => sideKeyWidth({ key: k, shiftKey }, layout, rtl);
    // The column is at the end: moving the handle left widens it.
    expect(key('ArrowLeft')).toBe(600 + SIDE_STEP);
    expect(key('ArrowRight')).toBe(600 - SIDE_STEP);
    expect(key('ArrowLeft', true)).toBe(600 + SIDE_STEP_BIG);
    expect(key('ArrowRight', true)).toBe(600 - SIDE_STEP_BIG);
    expect(key('Home')).toBe(layout.max);
    expect(key('End')).toBe(SIDE_MIN);
    expect(key('ArrowUp')).toBeUndefined();
    expect(key('a')).toBeUndefined();
    // Right to left, the column is on the left and the arrows mirror.
    expect(key('ArrowRight', false, true)).toBe(600 + SIDE_STEP);
    // Clamped at the ends.
    expect(sideKeyWidth({ key: 'ArrowRight', shiftKey: true }, sideLayout(1600, SIDE_MIN + 1))).toBe(SIDE_MIN);
  });

  it('follows a drag, clamped', () => {
    const layout = sideLayout(1600, 600);
    expect(sideDragWidth({ startX: 1000, startWidth: 600, x: 900 }, layout)).toBe(700);
    expect(sideDragWidth({ startX: 1000, startWidth: 600, x: 1100 }, layout)).toBe(500);
    expect(sideDragWidth({ startX: 1000, startWidth: 600, x: 1100, rtl: true }, layout)).toBe(700);
    expect(sideDragWidth({ startX: 1000, startWidth: 600, x: 0 }, layout)).toBe(layout.max);
    expect(sideDragWidth({ startX: 1000, startWidth: 600, x: 2000 }, layout)).toBe(SIDE_MIN);
  });
});

describe('the remembered width', () => {
  const storage = (value: string | null) => ({ getItem: (k: string) => (k === SIDE_WIDTH_KEY ? value : null) });

  it('reads a stored width', () => {
    expect(readSideWidth(storage('520'))).toBe(520);
    expect(readSideWidth(storage('520.6'))).toBe(521);
  });

  it('ignores a missing, bad or blocked value', () => {
    expect(readSideWidth(undefined)).toBeUndefined();
    for (const bad of [null, '', 'wide', 'NaN', 'Infinity', '-500', '1e3', '12', '99999', '{}']) {
      expect(readSideWidth(storage(bad)), String(bad)).toBeUndefined();
    }
    const blocked = {
      getItem: () => {
        throw new Error('denied');
      },
    };
    expect(readSideWidth(blocked)).toBeUndefined();
  });

  it('writes a width, forgets it on reset, and survives a storage that throws', () => {
    const map = new Map<string, string>();
    const store = {
      setItem: (k: string, v: string) => void map.set(k, v),
      removeItem: (k: string) => void map.delete(k),
    };
    writeSideWidth(store, 612.4);
    expect(map.get(SIDE_WIDTH_KEY)).toBe('612');
    writeSideWidth(store, undefined);
    expect(map.has(SIDE_WIDTH_KEY)).toBe(false);
    const full = {
      setItem: () => {
        throw new Error('full');
      },
      removeItem: () => {},
    };
    expect(() => writeSideWidth(full, 600)).not.toThrow();
  });
});

describe("the terminal's sizes during a drag", () => {
  beforeEach(() => void vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  /** A pane at 80 columns: `drag(cols)` changes its size, `fits` and `told` are what followed, `takes` how slow a fit is. */
  const pane = () => {
    const told: string[] = [];
    const at = { cols: 80, rows: 24, takes: 5, fits: 0, clock: 0 };
    const following = followSize(
      { cols: 80, rows: 24 },
      {
        fit() {
          at.fits++;
          at.clock += at.takes;
          return { cols: at.cols, rows: at.rows };
        },
        tell: (size) => told.push(`${size.cols}x${size.rows}`),
      },
      () => at.clock,
    );
    const drag = (cols: number, rows = 24) => {
      Object.assign(at, { cols, rows });
      following.changed();
    };
    const pass = (ms: number) => {
      at.clock += ms;
      vi.advanceTimersByTime(ms);
    };
    return { at, told, drag, pass, dispose: following.dispose };
  };

  it('gives the text and the shell each size together: the first at once, then one per wait, and the last one', () => {
    const { at, told, drag, pass } = pane();
    drag(80);
    expect([at.fits, told]).toEqual([1, []]);
    pass(RESIZE_WAIT_MS);
    drag(82);
    expect([at.fits, told]).toEqual([2, ['82x24']]);
    for (const cols of [84, 86, 88]) drag(cols);
    pass(RESIZE_WAIT_MS - 1);
    expect([at.fits, told]).toEqual([2, ['82x24']]);
    pass(1);
    expect([at.fits, told]).toEqual([3, ['82x24', '88x24']]);
    pass(500);
    expect(at.fits).toBe(3);
    drag(90, 30);
    expect(told).toEqual(['82x24', '88x24', '90x30']);
  });

  it('follows nothing once the pane is gone', () => {
    const { at, told, drag, pass, dispose } = pane();
    drag(82);
    drag(90);
    dispose();
    pass(1000);
    expect([at.fits, told]).toEqual([1, ['82x24']]);
  });

  it('waits until the size rests after a slow fit, and goes on as before after a quick one', () => {
    const { at, told, drag, pass } = pane();
    at.takes = 200;
    drag(82);
    drag(84);
    pass(FIT_REST_MS - 1);
    drag(86);
    pass(FIT_REST_MS - 1);
    expect([at.fits, told]).toEqual([1, ['82x24']]);
    at.takes = 5;
    pass(1);
    expect([at.fits, told]).toEqual([2, ['82x24', '86x24']]);
    pass(RESIZE_WAIT_MS);
    drag(88);
    expect(told).toEqual(['82x24', '86x24', '88x24']);
  });
});

describe('the handle between the transcript and the side column', () => {
  const chat = createElement('div', { className: 'chat-area' }, 'transcript');
  const render = (side?: string) =>
    renderToStaticMarkup(
      createElement(SideRow, { chat, side: side === undefined ? undefined : createElement('section', null, side) }),
    );

  it('is a focusable vertical separator with its value and range when a side pane shows', () => {
    const out = render('terminal');
    expect(out).toMatch(
      /^<div class="conversation-row"><div class="chat-area">transcript<\/div><div class="side-handle"/,
    );
    expect(out).toContain('role="separator"');
    expect(out).toContain('aria-orientation="vertical"');
    expect(out).toContain('aria-label="Resize the side panes"');
    expect(out).toContain(`aria-valuenow="${SIDE_DEFAULT}"`);
    expect(out).toContain(`aria-valuemin="${SIDE_MIN}"`);
    expect(out).toContain('aria-valuemax=');
    expect(out).toContain('tabindex="0"');
    expect(out).toContain(
      `<div class="conversation-side" style="inline-size:${SIDE_DEFAULT}px"><section>terminal</section>`,
    );
  });

  it('is not there without a side pane, and the transcript keeps its place', () => {
    const out = render();
    expect(out).toBe('<div class="conversation-only"><div class="chat-area">transcript</div></div>');
    expect(out).not.toContain('separator');
  });
});

describe('the panes under the transcript, on a phone', () => {
  const stacked = (rest: string, property: string) =>
    declaredAtTop(`.conversation-row.stacked ${rest}`, property) ?? '';
  const growth = (flex: string) => Number(flex.split(' ')[0]);

  it('leaves the conversation the larger share, which also holds the top row and the message box', () => {
    const conversation = growth(stacked('> .chat-area', 'flex'));
    const share = conversation / (conversation + growth(stacked('> .conversation-side', 'flex')));
    expect(share).toBeCloseTo(0.6);
    // With the keyboard up there is no room for both: the conversation's row, its message box and some lines go first.
    expect(stacked('> .chat-area', 'min-height')).toMatch(/^min\(100%, /);
  });

  it('keeps enough of the part, the mockup and the changes to see, and scrolls to what does not fit', () => {
    expect(stacked('> .conversation-side', 'overflow-y')).toBe('auto');
    // Not shrunk to the column: two panes there had no height left for what they show.
    expect(stacked('> .conversation-side > :is(.view3d, .mockups-pane, .diff-pane)', 'flex')).toBe('1 0 auto');
    const shown = stacked(':is(.view3d-stage, .mockups-body, .diff-body)', 'flex-basis');
    expect(lengthPx(shown)).toBeGreaterThanOrEqual(120);
  });
});
