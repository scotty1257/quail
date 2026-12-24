import type { TerminalColors } from './theme';

/**
 * The terminal's colours, so a new theme reaches the text already there. ghostty takes its palette when a terminal is
 * made and answers each cell in plain red, green and blue, with no way to change the palette after. So it is made with
 * a stand-in for each colour (colorSlots), and the cells it answers have the stand-ins changed for the theme's colours
 * as they are drawn (themed). A program's own 24-bit colours pass through.
 */

/** The colours of a cell, as ghostty answers them. */
interface CellColors {
  fg_r: number;
  fg_g: number;
  fg_b: number;
  bg_r: number;
  bg_g: number;
  bg_b: number;
}

/** The sixteen colours a program picks by number, in their order. */
const PALETTE = [
  'black',
  'red',
  'green',
  'yellow',
  'blue',
  'magenta',
  'cyan',
  'white',
  'brightBlack',
  'brightRed',
  'brightGreen',
  'brightYellow',
  'brightBlue',
  'brightMagenta',
  'brightCyan',
  'brightWhite',
] as const satisfies readonly (keyof TerminalColors)[];

/**
 * The first stand-in; the rest follow it. Any colour but 0 would do (0 is "not set" to ghostty), as long as programs
 * don't ask for these exact ones: a loud pink no palette has.
 */
const FIRST_SLOT = 0xfe01a0;

/** The stand-ins as ghostty's configuration takes them. */
export function colorSlots(): { fgColor: number; bgColor: number; palette: number[] } {
  return {
    fgColor: FIRST_SLOT,
    bgColor: FIRST_SLOT + 1,
    palette: PALETTE.map((_, i) => FIRST_SLOT + 2 + i),
  };
}

/**
 * The code that sets a colour a cell has: one of the terminal's own by its number, so it goes on following the theme,
 * and a program's own by its red, green and blue.
 */
export function colorCode(rgb: number, ground: 'color' | 'background'): string {
  const first = ground === 'color' ? 30 : 40;
  const slot = rgb - FIRST_SLOT - 2;
  if (slot === -2 || slot === -1) return String(first + 9);
  if (slot >= 0 && slot < PALETTE.length) return String(slot < 8 ? first + slot : first + 60 + slot - 8);
  return `${first + 8};2;${rgb >> 16};${(rgb >> 8) & 0xff};${rgb & 0xff}`;
}

/** Changes the stand-ins in a cell for the colours of a theme, in place, and returns the cell. */
export function themed(colors: TerminalColors): <T extends CellColors>(cell: T) => T {
  const slots = colorSlots();
  const real = new Map<number, number>([
    [slots.fgColor, rgb(colors.foreground)],
    [slots.bgColor, rgb(colors.background)],
    ...PALETTE.map((name, i): [number, number] => [slots.palette[i], rgb(colors[name])]),
  ]);
  return (cell) => {
    const fg = real.get((cell.fg_r << 16) | (cell.fg_g << 8) | cell.fg_b);
    if (fg !== undefined) [cell.fg_r, cell.fg_g, cell.fg_b] = [fg >> 16, (fg >> 8) & 0xff, fg & 0xff];
    const bg = real.get((cell.bg_r << 16) | (cell.bg_g << 8) | cell.bg_b);
    if (bg !== undefined) [cell.bg_r, cell.bg_g, cell.bg_b] = [bg >> 16, (bg >> 8) & 0xff, bg & 0xff];
    return cell;
  };
}

/** A `#rrggbb` as a number. */
function rgb(hex: string): number {
  return Number.parseInt(hex.slice(1), 16);
}
