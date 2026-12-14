import { colorAt } from '../../../src/art/colour';
import type { Theme } from '../theme';

/**
 * The cells of the context meter. Ten, so one cell is 10% of the window: the bar sits in the composer's footer beside
 * Send, where twenty would take a third of a phone's row.
 */
export const METER_CELLS = 10;

/**
 * The meter's art grid, in art pixels: a one-pixel frame with its corners cut, a pixel of room inside it, and the
 * cells in a row, each two wide and three tall with a pixel between them (2 + 10 × 2 + 9 + 2 across).
 */
export const METER_W = 33;
export const METER_H = 7;

/** The colours of one theme: the stops the lit cells run through, and the frame and empty cells. */
export interface MeterPalette {
  /** Green, yellow-green, amber, orange, red, evenly spaced along the bar. */
  ramp: string[];
  /** The frame and the dash of an empty cell. */
  track: string;
}

/**
 * Each stop is saturated and at least 3:1 from what is behind the meter, the composer's surface, and from the body
 * colour around it (test/web-meter.test.ts computes both for every cell). On a light
 * page that rules out a bright yellow, so the middle of the light ramp is a deep gold. A straight green-to-red blend
 * passes through brown, which is why the ramp names the hues between.
 */
export const METER_PALETTE: Record<Theme, MeterPalette> = {
  light: { ramp: ['#128a3a', '#5b8a00', '#b07a00', '#d2560a', '#c81e1e'], track: '#848484' },
  dark: { ramp: ['#30d158', '#b4e33d', '#ffd23f', '#ff9f43', '#ff5252'], track: '#777777' },
};

/**
 * How many cells are lit for `used` tokens of a `limit`: in proportion, rounded down so a full bar means the window
 * is full, and never none once anything is used. A count or a limit that is not a number above zero lights nothing.
 */
export function litCells(used: number, limit: number, cells = METER_CELLS): number {
  if (!(used > 0) || !(limit > 0) || !Number.isFinite(limit)) return 0;
  if (used >= limit) return cells;
  return Math.max(1, Math.floor((used / limit) * cells));
}

/**
 * The cell of the bar the compaction point falls in, counting from zero: the count at which the engine summarises
 * the conversation, as a share of the window. Undefined when there is no such point inside the window, and then the
 * bar has no notch. With the default settings it is the eighth cell (73% of the window), so in ordinary use the
 * fill stops there and the red end is only reached when compaction cannot keep up.
 */
export function compactionCell(compactAt: number | undefined, limit: number, cells = METER_CELLS): number | undefined {
  if (compactAt === undefined || !(compactAt > 0) || !(limit > 0) || !(compactAt < limit)) return undefined;
  return Math.floor((compactAt / limit) * cells);
}

/**
 * A cell's colour when lit, by where it stands in the bar and not by how full the bar is: the left end is always
 * green and the right end always red, so the colour of the last lit cell says how near the limit the count is.
 */
export function cellColour(index: number, theme: Theme, cells = METER_CELLS): string {
  const i = Math.max(0, Math.min(cells - 1, index));
  return colorAt(METER_PALETTE[theme].ramp, cells > 1 ? i / (cells - 1) : 0);
}

/** One rectangle of the art, in art pixels. */
export interface MeterRect {
  x: number;
  y: number;
  w: number;
  h: number;
  fill: string;
}

/**
 * The meter as rectangles: the frame, then the cells left to right, then the notch. A lit cell is a block three
 * pixels tall in its own colour; an empty one is a dash in the track colour, so how far the bar is filled reads from
 * the shapes alone, without the colours.
 *
 * `notch` is the cell compaction starts in (`compactionCell`). The frame is notched at that cell's left edge: one
 * pixel in from the top line and one from the bottom, in the column between two cells, where no cell ever draws.
 */
export function meterRects(lit: number, theme: Theme, notch?: number): MeterRect[] {
  const { track } = METER_PALETTE[theme];
  const frame: MeterRect[] = [
    { x: 1, y: 0, w: METER_W - 2, h: 1, fill: track },
    { x: 1, y: METER_H - 1, w: METER_W - 2, h: 1, fill: track },
    { x: 0, y: 1, w: 1, h: METER_H - 2, fill: track },
    { x: METER_W - 1, y: 1, w: 1, h: METER_H - 2, fill: track },
  ];
  const cells = Array.from({ length: METER_CELLS }, (_, i): MeterRect => {
    const x = 2 + i * 3;
    return i < lit ? { x, y: 2, w: 2, h: 3, fill: cellColour(i, theme) } : { x, y: 3, w: 2, h: 1, fill: track };
  });
  return [...frame, ...cells, ...notchRects(notch, track)];
}

function notchRects(cell: number | undefined, fill: string): MeterRect[] {
  if (cell === undefined || !Number.isInteger(cell) || cell < 0 || cell >= METER_CELLS) return [];
  const x = 1 + cell * 3;
  return [
    { x, y: 1, w: 1, h: 1, fill },
    { x, y: METER_H - 2, w: 1, h: 1, fill },
  ];
}
