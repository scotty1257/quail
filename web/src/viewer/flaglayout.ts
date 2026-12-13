import { inColumns } from './flagcolumns';
import { type Item, MARGIN, type Rect, type Size } from './flagplace';
import { inRows } from './flagrows';
import { type Segment, segmentHitsRect, type TagBox } from './labels';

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

/**
 * A laid-out flag: its pin, its box, the box's lines (`#id` first, then the text), and where its leader meets the box
 * (chosen by the layout, which knows the other boxes the leader must miss).
 */
export interface FlagBox {
  id: number;
  pin: { x: number; y: number };
  box: { x: number; y: number; width: number; height: number };
  hidden: boolean;
  lines: string[];
  leader: { x: number; y: number };
}

/** Characters a line of flag text holds: a box beside a 1024-wide picture stays narrower than a fifth of it. */
export const FLAG_WRAP = 28;
/** Lines of text a box shows before it ends in an ellipsis; MAX_FLAG_TEXT is 120, so long notes lose little. */
export const FLAG_LINES = 4;
/** A line's height and the box's padding, in layout units, for the tags' 12-pixel font. */
export const FLAG_LINE_HEIGHT = 15;
export const FLAG_PADDING = 5;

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

/**
 * Lays out flags' boxes, inside `frame`, never overlapping, outside `outline` (the part's box on screen) whenever there
 * is room. Beside the part when there is room for the widest box (flagcolumns.ts): each box on the side nearer its
 * pin, in a column in its pins' order. Else above and below it (flagrows.ts), in rows. Else, a frame with no room
 * anywhere, in columns laid over the part. Leaders are kept out of other flags' boxes wherever the room allows, and
 * every leader meets its box on an edge that faces its pin.
 *
 * When a column or band is full, boxes shrink to their `#id` alone, highest ids first, so the lowest ids keep their
 * text. No flag is ever left out: a note that silently disappears is worse than a crowded picture. `measure` gives a
 * line's width in layout units; each box is measured once, with its text and without.
 */
export function layoutFlags(pins: FlagPin[], frame: Size, outline: Rect, measure: (text: string) => number): FlagBox[] {
  const area = clampRect(outline, frame);
  const middle = area.x + area.width / 2;
  const measured = (lines: string[]) => ({
    lines,
    width: Math.max(...lines.map(measure)) + 2 * FLAG_PADDING,
    height: lines.length * FLAG_LINE_HEIGHT + 2 * FLAG_PADDING,
  });
  const items: Item[] = pins.map((pin) => {
    const idOnly = measured([`#${pin.id}`]);
    const text = wrapFlagText(pin.text);
    return {
      pin,
      idOnly,
      full: text.length ? measured([`#${pin.id}`, ...text]) : idOnly,
      short: false,
      side: pin.x < middle ? 'left' : 'right',
    };
  });
  const widest = Math.max(0, ...items.map((it) => it.full.width));
  const free = { left: area.x - 2 * MARGIN, right: frame.width - area.x - area.width - 2 * MARGIN };
  const roomy = (['left', 'right'] as const).filter((side) => free[side] >= widest);
  if (roomy.length === 0) {
    const rows = inRows(items, area, frame);
    if (rows) return rows;
    for (const it of items) it.short = false;
  }
  return inColumns(items, roomy, area, frame);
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

/** Where a flag's leader meets its box, as the layout chose. */
export function leaderEnd(f: FlagBox): { x: number; y: number } {
  return f.leader;
}

/** A flag's leader as a segment, `scale` pixels to a layout unit. */
export function leaderOf(f: FlagBox, scale = 1): Segment {
  return { x1: f.pin.x * scale, y1: f.pin.y * scale, x2: f.leader.x * scale, y2: f.leader.y * scale };
}

/**
 * Every place a flag's leader runs through another flag's box, as (leader's flag, box's flag) pairs: what a reader
 * could misread as a leader ending at the wrong note, or a line struck through its text. The layout keeps these to
 * the ones it has no room to avoid.
 */
export function leaderCrossings(flags: readonly FlagBox[]): { leader: number; box: number }[] {
  return flags.flatMap((f) =>
    flags.filter((o) => o.id !== f.id && segmentHitsRect(leaderOf(f), o.box)).map((o) => ({ leader: f.id, box: o.id })),
  );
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
