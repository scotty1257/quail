import chalk from 'chalk';
import { colorAt, mix } from '../art/colour';
import { flowT, pulseT, SHIMMER_WIDTH, shimmerDistance } from '../art/motion';
import { twilightStops } from '../art/palette';
import { theme } from './theme';

export { colorAt, mix };

/**
 * Colour gradients for the UI: the header card, the wordmark, headings, and the animated spinner and input bar.
 * Colours are '#rrggbb'. Animated helpers take the app's frame counter (~8 ticks a second).
 */

/** The palette's signature gradient, a twilight sky: cool blue through lavender and orchid to rose and peach. */
export const twilight = () => twilightStops(theme);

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
    .map((ch, i) => (ch === ' ' ? ch : chalk.hex(colorAt(stops, flowT(i, n, frame, span), true))(ch)))
    .join('');
}

/** A bright band sweeping left to right across `base`-coloured text. */
export function shimmer(text: string, frame: number, base: string, bright: string): string {
  const chars = Array.from(text);
  return chars
    .map((ch, i) => {
      const d = shimmerDistance(i, chars.length, frame);
      return ch === ' ' ? ch : chalk.hex(d < SHIMMER_WIDTH ? mix(bright, base, d / SHIMMER_WIDTH) : base)(ch);
    })
    .join('');
}

/** One colour cycling slowly around the gradient: an animated accent (the input bar while quail works). */
export const pulse = (frame: number, stops: string[] = twilight()) => colorAt(stops, pulseT(frame), true);
