import chalk from 'chalk';
import { theme } from './theme';

/**
 * Colour gradients for the UI: the header card, the wordmark, headings, and the animated spinner and input bar.
 * Colours are '#rrggbb'. Animated helpers take the app's frame counter (~8 ticks a second).
 */

type RGB = [number, number, number];
const toRgb = (h: string): RGB => {
  const n = parseInt(h.slice(1, 7), 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
};
const toHex = (c: RGB) =>
  '#' +
  c
    .map((v) =>
      Math.round(Math.max(0, Math.min(255, v)))
        .toString(16)
        .padStart(2, '0'),
    )
    .join('');

/** The colour `t` (0–1) of the way from `a` to `b`. */
export function mix(a: string, b: string, t: number): string {
  const x = toRgb(a);
  const y = toRgb(b);
  const k = Math.max(0, Math.min(1, t));
  return toHex([x[0] + (y[0] - x[0]) * k, x[1] + (y[1] - x[1]) * k, x[2] + (y[2] - x[2]) * k]);
}

/** The colour at `t` along evenly spaced stops. `cyclic` joins the last stop back to the first and wraps `t`. */
export function colorAt(stops: string[], t: number, cyclic = false): string {
  if (stops.length === 1) return stops[0];
  if (cyclic) {
    const s = (((t % 1) + 1) % 1) * stops.length;
    const i = Math.floor(s);
    return mix(stops[i], stops[(i + 1) % stops.length], s - i);
  }
  const s = Math.max(0, Math.min(1, t)) * (stops.length - 1);
  const i = Math.min(stops.length - 2, Math.floor(s));
  return mix(stops[i], stops[i + 1], s - i);
}

/** The palette's signature gradient, a twilight sky: cool blue through lavender and orchid to rose and peach. */
export const twilight = () => [theme.sky, theme.accent, theme.accent2, theme.rose, theme.peach];

/** Text coloured along a gradient, a colour per character (spaces left alone). */
export function gradient(text: string, stops: string[] = twilight()): string {
  const chars = Array.from(text);
  const last = Math.max(1, chars.length - 1);
  return chars.map((ch, i) => (ch === ' ' ? ch : chalk.hex(colorAt(stops, i / last))(ch))).join('');
}

/** Text whose gradient flows along it as `frame` advances. `span` is how much of the gradient one line shows. */
export function flow(text: string, frame: number, stops: string[] = twilight(), span = 0.6): string {
  const chars = Array.from(text);
  const n = Math.max(1, chars.length);
  return chars
    .map((ch, i) => (ch === ' ' ? ch : chalk.hex(colorAt(stops, (i / n) * span - frame * 0.04, true))(ch)))
    .join('');
}

/** A bright band sweeping left to right across `base`-coloured text. */
export function shimmer(text: string, frame: number, base: string, bright: string): string {
  const chars = Array.from(text);
  const period = chars.length + 8;
  const head = (frame % period) - 4;
  return chars
    .map((ch, i) => {
      const d = Math.abs(i - head);
      return ch === ' ' ? ch : chalk.hex(d < 3 ? mix(bright, base, d / 3) : base)(ch);
    })
    .join('');
}

/** One colour cycling slowly around the gradient: an animated accent (the input bar while quail works). */
export const pulse = (frame: number, stops: string[] = twilight()) => colorAt(stops, frame * 0.025, true);
