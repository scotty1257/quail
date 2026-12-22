import { describe, expect, it } from 'vitest';
import { linesUpAt, thumbAt } from '../web/src/terminal/scrollbar';

describe("the terminal scrollbar's thumb", () => {
  it('is not there with nothing to scroll, and ends at the bottom with the newest line', () => {
    expect(thumbAt({ scrollback: 0, rows: 20, up: 0 }, 400)).toBeUndefined();
    expect(thumbAt({ scrollback: 20, rows: 20, up: 0 }, 400)).toEqual({ top: 200, height: 200 });
    expect(thumbAt({ scrollback: 20, rows: 20, up: 20 }, 400)).toEqual({ top: 0, height: 200 });
  });

  it('stays large enough to grab over a long scrollback', () => {
    expect(thumbAt({ scrollback: 10_000, rows: 20, up: 0 }, 400)).toEqual({ top: 380, height: 20 });
  });

  it('maps a dragged thumb back to lines, held within both ends', () => {
    const s = { scrollback: 1000, rows: 20, up: 0 };
    for (const up of [0, 250, 1000]) expect(linesUpAt(thumbAt({ ...s, up }, 400)?.top ?? -1, s, 400)).toBe(up);
    expect(linesUpAt(-50, s, 400)).toBe(1000);
    expect(linesUpAt(900, s, 400)).toBe(0);
  });
});
