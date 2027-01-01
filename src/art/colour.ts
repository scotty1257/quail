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

/** WCAG's relative luminance of a colour: 0 for black, 1 for white. */
function luminance(hex: string): number {
  const [r, g, b] = toRgb(hex).map((v) => {
    const c = v / 255;
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

/** WCAG's contrast between two colours, from 1 to 21. */
export function contrast(a: string, b: string): number {
  const [light, dark] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (light + 0.05) / (dark + 0.05);
}

const toLinear = (v: number) => (v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4);
const fromLinear = (v: number) => (v <= 0.0031308 ? 12.92 * v : 1.055 * v ** (1 / 2.4) - 0.055);

/** A colour as OKLab's three cone responses, its step before lightness, a and b. */
function toLms(hex: string): RGB {
  const [r, g, b] = toRgb(hex).map((v) => toLinear(v / 255));
  const l = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b);
  const m = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b);
  const s = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b);
  return [l, m, s];
}

/**
 * `hex` with `by` added to its OKLab lightness (0 to 1) and its hue and strength kept, as far as sRGB holds them: a
 * mix toward white or black would wash a colour out on the way.
 */
export function lighten(hex: string, by: number): string {
  const [l, m, s] = toLms(hex);
  // OKLab's lightness adds to each cone response alike, so the shift needs no trip through its a and b.
  const [x, y, z] = [l, m, s].map((v) => Math.max(0, v + by) ** 3);
  return toHex([
    fromLinear(Math.max(0, 4.0767416621 * x - 3.3077115913 * y + 0.2309699292 * z)) * 255,
    fromLinear(Math.max(0, -1.2684380046 * x + 2.6097574011 * y - 0.3413193965 * z)) * 255,
    fromLinear(Math.max(0, -0.0041960863 * x - 0.7034186147 * y + 1.707614701 * z)) * 255,
  ]);
}

/** How far apart two colours look: their distance in OKLab, × 100. About 2 is the least an eye sees. */
export function apart(a: string, b: string): number {
  const [x, y] = [toOklab(a), toOklab(b)];
  return 100 * Math.hypot(x[0] - y[0], x[1] - y[1], x[2] - y[2]);
}

function toOklab(hex: string): RGB {
  const [l, m, s] = toLms(hex);
  return [
    0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s,
    1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s,
    0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s,
  ];
}
