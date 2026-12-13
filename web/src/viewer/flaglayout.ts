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

/** A laid-out flag's lines and size, before its place is known. */
interface Sized {
  it: Item;
  lines: string[];
  width: number;
  height: number;
}

/** A stretch of the frame, down or across, that boxes may be put in. */
interface Band {
  top: number;
  bottom: number;
}

/**
 * Lays out flags' boxes. Each box goes beside the part, on the side of `outline` (the part's box on screen) nearer its
 * pin, in a column whose boxes keep their pins' top-to-bottom order, so leaders on one side do not cross. Boxes stay
 * inside `frame` and never overlap. When one side's column is taller than the frame, flags move to the other side
 * (those whose pins are nearest it first); when both are full, boxes shrink to their `#id` alone, highest ids first on
 * each side, so the lowest ids keep their text; when even that does not fit, a side takes more columns, outwards.
 *
 * A frame narrower than the part's outline plus a box (the pane is often taller than 4:3, and the part fills its
 * width) has no room beside the part: boxes then stack above and below it, each over its pin, in their pins' order,
 * shrinking the same way. Only when there is no room there either do boxes go over the part.
 *
 * No flag is ever left out: a note that silently disappears is worse than a crowded picture. `measure` gives a line's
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
  const size = (it: Item): Sized => {
    const lines = [`#${it.pin.id}`, ...(it.short ? [] : it.text)];
    const width = Math.max(...lines.map(measure)) + 2 * FLAG_PADDING;
    return { it, lines, width, height: lines.length * FLAG_LINE_HEIGHT + 2 * FLAG_PADDING };
  };
  const widest = Math.max(0, ...items.map((it) => size(it).width));
  const free = { left: area.x - 2 * MARGIN, right: frame.width - area.x - area.width - 2 * MARGIN };
  const roomy = (['left', 'right'] as const).filter((side) => free[side] >= widest);
  if (roomy.length === 0) {
    const banded = inBands(items, size, area, frame);
    if (banded) return banded;
    for (const it of items) it.short = false;
  }
  return beside(items, size, roomy, area, frame);
}

/** Boxes in columns beside the outline, on the sides in `roomy` (both, when neither has room and nothing else did). */
function beside(
  items: Item[],
  size: (it: Item) => Sized,
  roomy: readonly ('left' | 'right')[],
  area: Rect,
  frame: Size,
): FlagBox[] {
  const room = frame.height - 2 * MARGIN;
  const on = (side: Item['side']) => items.filter((it) => it.side === side);
  const stack = (side: Item['side']) => stackHeight(on(side).map(size));
  if (roomy.length === 1) for (const it of items) it.side = roomy[0];
  else balanceSides(items, room, size, stack);
  for (const side of ['left', 'right'] as const) shrinkUntil(on(side), () => stack(side) <= room);

  const out: FlagBox[] = [];
  for (const side of ['left', 'right'] as const) {
    const boxes = byPinHeight(on(side)).map(size);
    if (boxes.length === 0) continue;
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
      const ys = spread(
        c.map((b) => ({ at: b.it.pin.y, size: b.height })),
        { top: MARGIN, bottom: frame.height - MARGIN },
      );
      c.forEach((b, j) => {
        out.push(boxOf(b, side === 'left' ? xs[i] - b.width : xs[i], ys[j], frame));
      });
    });
  }
  return out.sort((a, b) => a.id - b.id);
}

/**
 * Boxes in the bands above and below the outline: pins in the outline's upper half go above it if they can, so leaders
 * stay short. In a band, boxes sit in rows ordered by their pins' x, each as near over its pin as its neighbours allow,
 * the first row nearest the part; undefined when even boxes shrunk to their ids do not fit.
 */
function inBands(items: Item[], size: (it: Item) => Sized, area: Rect, frame: Size): FlagBox[] | undefined {
  const bands = [
    { top: MARGIN, bottom: area.y - MARGIN },
    { top: area.y + area.height + MARGIN, bottom: frame.height - MARGIN },
  ].filter((b) => b.bottom > b.top);
  const ordered = byPinHeight(items);
  const upper = ordered.filter((it) => it.pin.y < area.y + area.height / 2).length;
  const across = { top: MARGIN, bottom: frame.width - MARGIN };
  const split = () => splitIntoBands(ordered.map(size), bands, upper, across);
  shrinkUntil(ordered, () => split() !== undefined);
  const groups = split();
  if (!groups) return undefined;
  const out: FlagBox[] = [];
  groups.forEach((group, i) => {
    const band = bands[i];
    // The band below the part fills downwards from it; a band above it, upwards (unless it is the only band, below).
    const downwards = band.top > area.y;
    let edge = downwards ? band.top : band.bottom;
    for (const row of rowsOf(group, across)) {
      const height = Math.max(...row.map((b) => b.height));
      const xs = spread(
        row.map((b) => ({ at: b.it.pin.x, size: b.width })),
        across,
      );
      row.forEach((b, j) => {
        out.push(boxOf(b, xs[j], downwards ? edge : edge - b.height, frame));
      });
      edge += downwards ? height + GAP : -(height + GAP);
    }
  });
  return out.sort((a, b) => a.id - b.id);
}

/**
 * `boxes` (in pin-height order) cut into one run per band, each run's rows no taller than its band: the cut nearest
 * `preferred` boxes in the first band that fits, or undefined when none does.
 */
function splitIntoBands(boxes: Sized[], bands: Band[], preferred: number, across: Band): Sized[][] | undefined {
  const fits = (run: Sized[], band: Band) => rowsHeight(rowsOf(run, across)) <= band.bottom - band.top;
  if (bands.length === 0) return undefined;
  if (bands.length === 1) return fits(boxes, bands[0]) ? [boxes] : undefined;
  const cuts = Array.from({ length: boxes.length + 1 }, (_, k) => k).sort(
    (a, b) => Math.abs(a - preferred) - Math.abs(b - preferred) || a - b,
  );
  const cut = cuts.find((k) => fits(boxes.slice(0, k), bands[0]) && fits(boxes.slice(k), bands[1]));
  return cut === undefined ? undefined : [boxes.slice(0, cut), boxes.slice(cut)];
}

/** Boxes in rows across `across`, in their pins' x order, as many side by side in a row as fit. */
function rowsOf(boxes: Sized[], across: Band): Sized[][] {
  const sorted = [...boxes].sort((a, b) => a.it.pin.x - b.it.pin.x || a.it.pin.id - b.it.pin.id);
  const rows: Sized[][] = [];
  let used = 0;
  for (const b of sorted) {
    const row = rows.at(-1);
    if (row && used + GAP + b.width <= across.bottom - across.top) {
      row.push(b);
      used += GAP + b.width;
    } else {
      rows.push([b]);
      used = b.width;
    }
  }
  return rows;
}

/** The height of rows stacked with gaps between them; 0 for none. */
function rowsHeight(rows: Sized[][]): number {
  return stackHeight(rows.map((row) => ({ height: Math.max(...row.map((b) => b.height)) })));
}

/** Shrinks items to their ids, highest id first, until `fits` says they fit or all are shrunk. */
function shrinkUntil(items: Item[], fits: () => boolean): void {
  for (const it of [...items].sort((a, b) => b.pin.id - a.pin.id)) {
    if (fits()) return;
    it.short = true;
  }
}

/** Items top to bottom by pin, ids breaking ties so the same input always lays out the same. */
function byPinHeight(items: Item[]): Item[] {
  return [...items].sort((a, b) => a.pin.y - b.pin.y || a.pin.id - b.pin.id);
}

/** The height of boxes stacked with gaps between them; 0 for none. */
function stackHeight(boxes: { height: number }[]): number {
  return boxes.length === 0 ? 0 : boxes.reduce((sum, b) => sum + b.height + GAP, -GAP);
}

/** A laid-out flag with its box at (x, y), moved inside the frame across. */
function boxOf(b: Sized, x: number, y: number, frame: Size): FlagBox {
  return {
    id: b.it.pin.id,
    pin: { x: b.it.pin.x, y: b.it.pin.y },
    box: { x: Math.max(0, Math.min(frame.width - b.width, x)), y, width: b.width, height: b.height },
    hidden: b.it.pin.hidden,
    lines: b.lines,
  };
}

/**
 * Moves flags off a side whose column is taller than `room` to the other side, pins nearest that side first, while
 * that leaves the two sides no more uneven than before.
 */
function balanceSides(
  items: Item[],
  room: number,
  size: (it: Item) => Sized,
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
      const h = size(it).height + GAP;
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
 * Where each of a line of boxes starts (given in order along the line, each with the point it would be centred on and
 * its size), each as near centred on its point as its neighbours allow, all within `range`.
 */
function spread(boxes: { at: number; size: number }[], range: Band): number[] {
  const starts = boxes.map((b) => b.at - b.size / 2);
  for (let i = 0; i < starts.length; i++)
    starts[i] = Math.max(starts[i], range.top, i > 0 ? starts[i - 1] + boxes[i - 1].size + GAP : range.top);
  for (let i = starts.length - 1; i >= 0; i--)
    starts[i] = Math.min(
      starts[i],
      range.bottom - boxes[i].size,
      i < starts.length - 1 ? starts[i + 1] - GAP - boxes[i].size : Number.POSITIVE_INFINITY,
    );
  return starts.map((v) => Math.max(0, v));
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

/**
 * Where a flag's leader meets its box: the middle of the side that faces the pin, for a box beside it; straight above
 * or below the pin, for a box over or under it.
 */
export function leaderEnd(f: FlagBox): { x: number; y: number } {
  const { x, y, width, height } = f.box;
  const over = f.pin.x >= x && f.pin.x <= x + width;
  if (over && f.pin.y > y + height) return { x: f.pin.x, y: y + height };
  if (over && f.pin.y < y) return { x: f.pin.x, y };
  return { x: f.pin.x > x + width / 2 ? x + width : x, y: y + height / 2 };
}

/** The size of a pin's dot, in layout units, as number tags keep clear of it. */
export const PIN_SIZE = 10;

/**
 * Flags' boxes and pins as placeTags' `avoid` takes them: centred boxes in picture pixels, `scale` pixels to a layout
 * unit. Flags are laid out first and number tags keep clear of them (see placeTags): a pin sits on its piece's anchor,
 * where that piece's number would otherwise go.
 */
export function flagBoxesToAvoid(flags: readonly FlagBox[], scale: number): TagBox[] {
  return flags.flatMap(({ id, box, pin }) => [
    {
      name: `#${id}`,
      x: (box.x + box.width / 2) * scale,
      y: (box.y + box.height / 2) * scale,
      w: box.width * scale,
      h: box.height * scale,
    },
    { name: `#${id} pin`, x: pin.x * scale, y: pin.y * scale, w: PIN_SIZE * scale, h: PIN_SIZE * scale },
  ]);
}
