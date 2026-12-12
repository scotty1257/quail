/** Colour maths on '#rrggbb' strings, shared by the terminal gradients and the browser's. */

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

/**
 * `n` colours sampled evenly round the gradient: `colorAt(stops, i / n, cyclic)` for i in 0..n-1. These are the
 * discrete stops the browser's stepped gradient uses in place of a per-character colour.
 */
export function bands(stops: string[], n: number, cyclic = true): string[] {
  return Array.from({ length: n }, (_, i) => colorAt(stops, i / n, cyclic));
}
