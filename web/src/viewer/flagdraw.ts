import { FLAG_LINE_HEIGHT, FLAG_PADDING, type FlagBox, PIN_SIZE } from './flaglayout';
import { TAG_FONT } from './labels';

/**
 * Draws flags laid out by layoutFlags onto a 2D canvas: the pane's overlay and a snapshot's picture. Every position
 * comes from the layout; this only paints. The font is the number tags' system monospace: a canvas uses it without
 * loading anything, which the page's Content-Security-Policy would refuse.
 */

/** The flags' font at `ratio` canvas pixels per layout unit: the number tags' font. */
export function flagFont(ratio: number): string {
  return `600 ${TAG_FONT * ratio}px ui-monospace, Menlo, monospace`;
}

/** A line's width in layout units, measured on `ctx` in the flags' font: the `measure` layoutFlags takes. */
export function flagMeasure(ctx: CanvasRenderingContext2D): (text: string) => number {
  return (text) => {
    ctx.font = flagFont(1);
    return ctx.measureText(text).width;
  };
}

/** The pin's colour: an orange that stands out on the grey part, on any face colour quail suggests, and on white. */
const PIN = '#e8590c';
const INK = 'rgba(20, 22, 28, 0.9)';
/** A hidden flag is drawn at this opacity, with a dashed leader and border, so it reads as "behind" at a glance. */
const HIDDEN_ALPHA = 0.55;

/** The light casing a dark leader gets on a dark background, so it shows against both the pane and the grey part. */
const CASING = 'rgba(255, 255, 255, 0.6)';

/**
 * The casing drawFlags should give leaders on `background` (a CSS colour: `#rgb`, `#rrggbb`, `rgb()` or `rgba()`):
 * CASING when it is dark (luma under 0.5, Rec. 709 weights on the sRGB values), where the dark ink alone would vanish
 * between the part and a box; undefined on a light background, or a colour it cannot read.
 */
export function leaderCasing(background: string): string | undefined {
  const rgb = parseColor(background);
  if (!rgb) return undefined;
  const [r, g, b] = rgb.map((v) => v / 255);
  return 0.2126 * r + 0.7152 * g + 0.0722 * b < 0.5 ? CASING : undefined;
}

/** A CSS colour's red, green and blue (0–255) in the forms a theme's computed style or quail's settings give. */
function parseColor(css: string): [number, number, number] | undefined {
  const text = css.trim().toLowerCase();
  const hex = /^#([0-9a-f]{3}|[0-9a-f]{6})$/.exec(text)?.[1];
  if (hex) {
    const full = hex.length === 3 ? [...hex].map((c) => c + c).join('') : hex;
    return [0, 2, 4].map((i) => Number.parseInt(full.slice(i, i + 2), 16)) as [number, number, number];
  }
  const fn = /^rgba?\(\s*([\d.]+)[\s,]+([\d.]+)[\s,]+([\d.]+)\s*(?:[,/]\s*[\d.]+%?\s*)?\)$/.exec(text);
  if (!fn) return undefined;
  const values = fn.slice(1, 4).map(Number);
  return values.every((v) => v <= 255) ? (values as [number, number, number]) : undefined;
}

/**
 * Paints `flags` (in layout units) at `ratio` canvas pixels per unit: leaders first, then boxes, then pins. The
 * layout keeps leaders out of other boxes whenever it can without dropping notes' text; where one still crosses a
 * box, it goes under the box. That is the lesser evil: a line struck through a note makes the note unreadable, while
 * a leader that passes under a box and comes out the other side can still be followed. Pins stay on top so none is
 * lost under a box laid over the part. With `casing` (see leaderCasing), each leader is first stroked wider in that
 * colour, so its dark core shows on a dark background; a snapshot, on light grey, passes none.
 */
export function drawFlags(
  ctx: CanvasRenderingContext2D,
  flags: readonly FlagBox[],
  ratio: number,
  casing?: string,
): void {
  ctx.save();
  ctx.font = flagFont(ratio);
  ctx.textAlign = 'left';
  ctx.textBaseline = 'middle';
  for (const f of flags) {
    style(ctx, f, ratio);
    for (const [colour, width] of casing
      ? ([
          [casing, 3.5],
          [INK, 1.5],
        ] as const)
      : ([[INK, 1.5]] as const)) {
      ctx.strokeStyle = colour;
      ctx.lineWidth = width * ratio;
      ctx.beginPath();
      ctx.moveTo(f.pin.x * ratio, f.pin.y * ratio);
      ctx.lineTo(f.leader.x * ratio, f.leader.y * ratio);
      ctx.stroke();
    }
  }
  ctx.lineWidth = 1.5 * ratio;
  for (const f of flags) {
    style(ctx, f, ratio);
    const { x, y, width, height } = f.box;
    ctx.beginPath();
    ctx.roundRect(x * ratio, y * ratio, width * ratio, height * ratio, 4 * ratio);
    ctx.fillStyle = 'rgba(255, 255, 255, 0.94)';
    ctx.fill();
    ctx.strokeStyle = INK;
    ctx.stroke();
    f.lines.forEach((line, i) => {
      ctx.fillStyle = i === 0 ? PIN : INK;
      const middle = y + FLAG_PADDING + (i + 0.5) * FLAG_LINE_HEIGHT;
      ctx.fillText(line, (x + FLAG_PADDING) * ratio, middle * ratio);
    });
  }
  for (const f of flags) {
    style(ctx, f, ratio);
    ctx.setLineDash([]);
    ctx.beginPath();
    ctx.arc(f.pin.x * ratio, f.pin.y * ratio, (PIN_SIZE / 2 - 1) * ratio, 0, 2 * Math.PI);
    ctx.fillStyle = f.hidden ? '#ffffff' : PIN;
    ctx.fill();
    ctx.strokeStyle = f.hidden ? PIN : '#ffffff';
    ctx.stroke();
  }
  ctx.restore();
}

/** Opacity and dashes for a flag: full and solid when its piece is seen, dimmed and dashed when hidden. */
function style(ctx: CanvasRenderingContext2D, f: FlagBox, ratio: number): void {
  ctx.globalAlpha = f.hidden ? HIDDEN_ALPHA : 1;
  ctx.setLineDash(f.hidden ? [5 * ratio, 4 * ratio] : []);
}
