import { colorAt } from '../../../src/art/colour';
import type { Theme } from '../theme';

/**
 * The steps of the context ring's colour: ten, so each is 10% of the window (ringColour). They were the cells of the
 * pixel bar the ring replaced, and keep its colours.
 */
export const METER_CELLS = 10;

/** The colours of one theme: the stops the steps run through, and the ring's empty track. */
export interface MeterPalette {
  /** Green, yellow-green, amber, orange, red, evenly spaced along the steps. */
  ramp: string[];
  /** The part of the ring not yet filled. */
  track: string;
}

/**
 * Each step and the track are saturated (the track aside) and at least 3:1 from what is behind the ring, the
 * composer's glass over whatever scrolls under it: the glass over the solid plum accent is the worst ground, and sets
 * the middle of the light ramp and both tracks (test/web-meter.test.ts computes every step). On a light page that
 * rules out a bright yellow, so the middle of the light ramp is a deep gold. A straight green-to-red blend passes
 * through brown, which is why the ramp names the hues between.
 */
export const METER_PALETTE: Record<Theme, MeterPalette> = {
  light: { ramp: ['#128a3a', '#588600', '#a57300', '#c8520a', '#c81e1e'], track: '#7b7b7b' },
  dark: { ramp: ['#30d158', '#b4e33d', '#ffd23f', '#ff9f43', '#ff5252'], track: '#878787' },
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
 * A cell's colour when lit, by where it stands in the bar and not by how full the bar is: the left end is always
 * green and the right end always red, so the colour of the last lit cell says how near the limit the count is.
 */
export function cellColour(index: number, theme: Theme, cells = METER_CELLS): string {
  const i = Math.max(0, Math.min(cells - 1, index));
  return colorAt(METER_PALETTE[theme].ramp, cells > 1 ? i / (cells - 1) : 0);
}
