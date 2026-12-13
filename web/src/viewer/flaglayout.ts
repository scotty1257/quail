import type { TagBox } from './labels';

/**
 * Where flags go in a picture: each flag is a pin on its piece, a leader line and a box with its id and text. All of
 * it is decided here, without a canvas, so the pane and the snapshot lay flags out the same way and a test can check
 * it. Positions are in layout units: CSS pixels in the pane, picture pixels in a snapshot.
 */

/** A flag's pin, in layout units. `hidden`: its piece is not seen (behind the part, clipped away, or too small). */
export interface FlagPin {
  id: number;
  text: string;
  x: number;
  y: number;
  hidden: boolean;
}

/** A laid-out flag: its pin, its box, and the box's lines (`#id` first, then the text). */
export interface FlagBox {
  id: number;
  pin: { x: number; y: number };
  box: { x: number; y: number; width: number; height: number };
  hidden: boolean;
  lines: string[];
}

type Rect = FlagBox['box'];
type Size = { width: number; height: number };

/** Characters a line of flag text holds: a box beside a 1024-wide picture stays narrower than a fifth of it. */
export const FLAG_WRAP = 28;
/** Lines of text a box shows before it ends in an ellipsis; MAX_FLAG_TEXT is 120, so long notes lose little. */
export const FLAG_LINES = 4;
/** A line's height and the box's padding, in layout units, for the tags' 12-pixel font. */
export const FLAG_LINE_HEIGHT = 15;
export const FLAG_PADDING = 5;
/** Space between two boxes. */
const GAP = 4;
/** Space between the boxes and the part's outline, and between the boxes and the frame's edge. */
const MARGIN = 8;

/**
 * A flag's text as at most FLAG_LINES lines of at most FLAG_WRAP characters, broken at spaces; a word longer than a
 * line is cut into pieces. Text past the last line is replaced by an ellipsis on it.
 */
export function wrapFlagText(text: string): string[] {
  const words = text
    .split(' ')
    .filter(Boolean)
    .flatMap((w) =>
      Array.from({ length: Math.ceil(w.length / FLAG_WRAP) }, (_, i) => w.slice(i * FLAG_WRAP, (i + 1) * FLAG_WRAP)),
    );
  const lines: string[] = [];
  let line = '';
  for (const word of words) {
    if (line && line.length + 1 + word.length <= FLAG_WRAP) line += ` ${word}`;
    else {
      if (line) lines.push(line);
      line = word;
    }
  }
  if (line) lines.push(line);
  if (lines.length <= FLAG_LINES) return lines;
  const last = lines[FLAG_LINES - 1];
  return [...lines.slice(0, FLAG_LINES - 1), `${last.length < FLAG_WRAP ? last : last.slice(0, FLAG_WRAP - 1)}…`];
}

/** One flag while it is being laid out. */
interface Item {
  pin: FlagPin;
  text: string[];
  /** Shown as its id alone: there was no room for its text. */
  short: boolean;
  side: 'left' | 'right';
}

/**
 * Lays out flags' boxes. Each box goes beside the part, on the side of `outline` (the part's box on screen) nearer its
 * pin, in a column whose boxes keep their pins' top-to-bottom order, so leaders on one side do not cross. Boxes stay
 * inside `frame` and never overlap. When one side's column is taller than the frame, flags move to the other side
 * (those whose pins are nearest it first); when both are full, boxes shrink to their `#id` alone, highest ids first on
 * each side, so the lowest ids keep their text; when even that does not fit, a side takes more columns, outwards. No
 * flag is ever left out: a note that silently disappears is worse than a crowded picture. `measure` gives a line's
 * width in layout units.
 */
export function layoutFlags(pins: FlagPin[], frame: Size, outline: Rect, measure: (text: string) => number): FlagBox[] {
  const area = clampRect(outline, frame);
  const middle = area.x + area.width / 2;
  const items: Item[] = pins.map((pin) => ({
    pin,
    text: wrapFlagText(pin.text),
    short: false,
    side: pin.x < middle ? 'left' : 'right',
  }));
  const room = frame.height - 2 * MARGIN;
  const linesOf = (it: Item) => [`#${it.pin.id}`, ...(it.short ? [] : it.text)];
  const heightOf = (it: Item) => linesOf(it).length * FLAG_LINE_HEIGHT + 2 * FLAG_PADDING;
  const on = (side: Item['side']) => items.filter((it) => it.side === side);
  const stack = (side: Item['side']) => on(side).reduce((sum, it) => sum + heightOf(it) + GAP, -GAP);

  balanceSides(items, room, heightOf, stack);
  for (const side of ['left', 'right'] as const) {
    const byId = on(side).sort((a, b) => b.pin.id - a.pin.id);
    for (const it of byId) {
      if (stack(side) <= room) break;
      it.short = true;
    }
  }

  const out: FlagBox[] = [];
  for (const side of ['left', 'right'] as const) {
    const column = on(side).sort((a, b) => a.pin.y - b.pin.y || a.pin.id - b.pin.id);
    if (column.length === 0) continue;
    const boxes = column.map((it) => {
      const lines = linesOf(it);
      const width = Math.max(...lines.map(measure)) + 2 * FLAG_PADDING;
      return { it, lines, width, height: heightOf(it) };
    });
    // All are short when a side still overflows: one row height, as many rows as the frame holds per column.
    const rows = stack(side) <= room ? boxes.length : Math.max(1, Math.floor((room + GAP) / (boxes[0].height + GAP)));
    const columns = chunks(boxes, rows);
    const xs = columnEdges(
      columns.map((c) => Math.max(...c.map((b) => b.width))),
      side,
      area,
      frame,
    );
    columns.forEach((c, i) => {
      const ys = stackColumn(
        c.map((b) => ({ y: b.it.pin.y, height: b.height })),
        frame.height,
      );
      c.forEach((b, j) => {
        const x = side === 'left' ? xs[i] - b.width : xs[i];
        out.push({
          id: b.it.pin.id,
          pin: { x: b.it.pin.x, y: b.it.pin.y },
          box: { x: Math.max(0, Math.min(frame.width - b.width, x)), y: ys[j], width: b.width, height: b.height },
          hidden: b.it.pin.hidden,
          lines: b.lines,
        });
      });
    });
  }
  return out.sort((a, b) => a.id - b.id);
}

/**
 * Moves flags off a side whose column is taller than `room` to the other side, pins nearest that side first, while
 * that leaves the two sides no more uneven than before.
 */
function balanceSides(
  items: Item[],
  room: number,
  heightOf: (it: Item) => number,
  stack: (side: Item['side']) => number,
): void {
  for (const [from, to] of [
    ['left', 'right'],
    ['right', 'left'],
  ] as const) {
    const nearest = items
      .filter((it) => it.side === from)
      .sort((a, b) => (to === 'right' ? b.pin.x - a.pin.x : a.pin.x - b.pin.x) || b.pin.id - a.pin.id);
    for (const it of nearest) {
      if (stack(from) <= room) break;
      const h = heightOf(it) + GAP;
      if (stack(to) + h > stack(from) - h) break;
      it.side = to;
    }
  }
}

/** The x each column's boxes align to: the right edge of a left column, the left edge of a right one, innermost first. */
function columnEdges(widths: number[], side: 'left' | 'right', area: Rect, frame: Size): number[] {
  const total = widths.reduce((sum, w) => sum + w + GAP, -GAP);
  if (side === 'left') {
    // The block of columns ends at the outline, or starts at the frame's margin when there is no room before it.
    let edge = Math.max(area.x - MARGIN, MARGIN + total);
    return widths.map((w) => {
      const at = edge;
      edge -= w + GAP;
      return at;
    });
  }
  let edge = Math.min(area.x + area.width + MARGIN, frame.width - MARGIN - total);
  return widths.map((w) => {
    const at = edge;
    edge += w + GAP;
    return at;
  });
}

/**
 * The top of each box in a column (given top to bottom), each as near centred on its pin as the boxes above and below
 * it allow, all within the frame's margins.
 */
function stackColumn(boxes: { y: number; height: number }[], height: number): number[] {
  const ys = boxes.map((b) => b.y - b.height / 2);
  for (let i = 0; i < ys.length; i++)
    ys[i] = Math.max(ys[i], MARGIN, i > 0 ? ys[i - 1] + boxes[i - 1].height + GAP : MARGIN);
  for (let i = ys.length - 1; i >= 0; i--)
    ys[i] = Math.min(
      ys[i],
      height - MARGIN - boxes[i].height,
      i < ys.length - 1 ? ys[i + 1] - GAP - boxes[i].height : Infinity,
    );
  return ys.map((y) => Math.max(0, y));
}

function chunks<T>(list: T[], size: number): T[][] {
  return Array.from({ length: Math.ceil(list.length / size) }, (_, i) => list.slice(i * size, (i + 1) * size));
}

/** `r` cut to the frame: a part zoomed past the edges has no room beyond the frame to put boxes in. */
function clampRect(r: Rect, frame: Size): Rect {
  const x = Math.max(0, Math.min(frame.width, r.x));
  const y = Math.max(0, Math.min(frame.height, r.y));
  return {
    x,
    y,
    width: Math.max(0, Math.min(frame.width, r.x + r.width) - x),
    height: Math.max(0, Math.min(frame.height, r.y + r.height) - y),
  };
}

/**
 * The pins of a scene's flags. A flag whose piece has an anchor (a pixel well inside the piece, from pieceAnchors) is
 * pinned there: a face's centre may not lie on the face (an annulus's is in its hole). One without, its piece unseen,
 * is pinned at `at`, its piece's own point projected (a face's centre, an edge's middle, a vertex), clamped into the
 * frame, and is hidden. A point that could not be projected pins it at the frame's middle.
 */
export function flagPins(
  flags: readonly { id: number; target: string; text: string; at: { x: number; y: number } }[],
  anchors: ReadonlyMap<string, { x: number; y: number }>,
  frame: Size,
): FlagPin[] {
  return flags.map(({ id, target, text, at }) => {
    const anchor = anchors.get(target);
    if (anchor) return { id, text, x: anchor.x, y: anchor.y, hidden: false };
    const known = Number.isFinite(at.x) && Number.isFinite(at.y);
    return {
      id,
      text,
      x: known ? Math.max(0, Math.min(frame.width, at.x)) : frame.width / 2,
      y: known ? Math.max(0, Math.min(frame.height, at.y)) : frame.height / 2,
      hidden: true,
    };
  });
}

/**
 * The part's box on screen: around every pixel of an id picture (top row first) that is not background, in layout
 * units of `unit` pixels each. An empty picture gives an empty box at its middle.
 */
export function outlineOf(pixels: Uint8Array, width: number, height: number, unit: number): Rect {
  let minX = width;
  let minY = height;
  let maxX = -1;
  let maxY = -1;
  for (let y = 0; y < height; y++)
    for (let x = 0; x < width; x++) {
      const i = 4 * (y * width + x);
      if (pixels[i] === 0 && pixels[i + 1] === 0 && pixels[i + 2] === 0) continue;
      if (x < minX) minX = x;
      if (x > maxX) maxX = x;
      if (y < minY) minY = y;
      if (y > maxY) maxY = y;
    }
  if (maxX < 0) return { x: width / 2 / unit, y: height / 2 / unit, width: 0, height: 0 };
  return { x: minX / unit, y: minY / unit, width: (maxX - minX + 1) / unit, height: (maxY - minY + 1) / unit };
}

/** The flag whose box is under (x, y), in layout units, for a click on the pane. */
export function flagAt(boxes: readonly FlagBox[], x: number, y: number): number | undefined {
  return boxes.find((f) => x >= f.box.x && x <= f.box.x + f.box.width && y >= f.box.y && y <= f.box.y + f.box.height)
    ?.id;
}

/** Where a flag's leader meets its box: the middle of the side that faces the pin. */
export function leaderEnd(f: FlagBox): { x: number; y: number } {
  const { x, y, width, height } = f.box;
  return { x: f.pin.x > x + width / 2 ? x + width : x, y: y + height / 2 };
}

/**
 * Flags' boxes as placeTags' `avoid` takes them: centred boxes in picture pixels, `scale` pixels to a layout unit.
 * Boxes are placed first and number tags keep clear of them (see placeTags).
 */
export function flagBoxesToAvoid(flags: readonly FlagBox[], scale: number): TagBox[] {
  return flags.map(({ id, box }) => ({
    name: `#${id}`,
    x: (box.x + box.width / 2) * scale,
    y: (box.y + box.height / 2) * scale,
    w: box.width * scale,
    h: box.height * scale,
  }));
}
