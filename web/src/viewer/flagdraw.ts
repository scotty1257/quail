import { FLAG_LINE_HEIGHT, FLAG_PADDING, type FlagBox, leaderEnd, PIN_SIZE } from './flaglayout';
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

/**
 * Paints `flags` (in layout units) at `ratio` canvas pixels per unit: leaders first, then boxes, then pins. The
 * layout keeps leaders out of other boxes whenever it has room; where a crowded picture leaves one crossing a box, it
 * goes under the box. That is the lesser evil: a line struck through a note makes the note unreadable, while a leader
 * that passes under a box and comes out the other side can still be followed. Pins stay on top so none is lost under
 * a box laid over the part.
 */
export function drawFlags(ctx: CanvasRenderingContext2D, flags: readonly FlagBox[], ratio: number): void {
  ctx.save();
  ctx.lineWidth = 1.5 * ratio;
  ctx.font = flagFont(ratio);
  ctx.textAlign = 'left';
  ctx.textBaseline = 'middle';
  for (const f of flags) {
    const end = leaderEnd(f);
    style(ctx, f, ratio);
    ctx.strokeStyle = INK;
    ctx.beginPath();
    ctx.moveTo(f.pin.x * ratio, f.pin.y * ratio);
    ctx.lineTo(end.x * ratio, end.y * ratio);
    ctx.stroke();
  }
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
