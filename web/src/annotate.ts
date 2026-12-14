/**
 * The marks on an image being edited, as plain data: a list of operations in IMAGE coordinates (pixels of the working
 * image, before any crop), a history for undo and redo, the rectangle arithmetic the tools share, and `render`, which
 * draws the list onto any 2D context. The viewer's screen canvas and the export both go through `render`, so what is
 * seen is what is sent. Nothing here touches the DOM, so the tests call it without a browser.
 */

export interface Point {
  x: number;
  y: number;
}

export interface Size {
  width: number;
  height: number;
}

export interface Rect extends Point, Size {}

/** One mark. Every number is in image pixels, so a mark stays on the same pixels at any zoom and after a crop. */
export type Op =
  /** A highlighter line through `points`, `width` pixels wide. */
  | { kind: 'stroke'; points: Point[]; color: string; width: number }
  /**
   * A line of text whose box starts at (x, y). `width`, `height` and `baseline` (from the box's top down to the
   * text's baseline) were measured when it was placed, so finding it under a press and drawing it need no canvas.
   */
  | {
      kind: 'text';
      x: number;
      y: number;
      text: string;
      color: string;
      size: number;
      width: number;
      height: number;
      baseline: number;
    }
  /** An area painted opaque black. */
  | { kind: 'redact'; rect: Rect }
  /** What is left of the image; the newest crop is the one that counts. */
  | { kind: 'crop'; rect: Rect };

/** What a step of the history did, for the words the live region says. */
export type Action = 'highlight' | 'text' | 'move' | 'edit' | 'redact' | 'crop' | 'reset';

/** A state the document can go back or forward to, and the action that lies between it and the next one. */
interface Step {
  ops: Op[];
  action: Action;
}

/** The marks as they are now, with what undo and redo return to. Never changed in place: every edit is a new Doc. */
export interface Doc {
  ops: Op[];
  /** Earlier states, oldest first. */
  past: Step[];
  /** Undone states, the next to redo last. */
  future: Step[];
}

export const EMPTY_DOC: Doc = { ops: [], past: [], future: [] };

const ACTION_OF: Record<Op['kind'], Action> = { stroke: 'highlight', text: 'text', redact: 'redact', crop: 'crop' };

/** The document with `ops` as its marks, reached by `action`. What had been undone can no longer be redone. */
function change(doc: Doc, ops: Op[], action: Action): Doc {
  return { ops, past: [...doc.past, { ops: doc.ops, action }], future: [] };
}

/** The document with one more mark. */
export function addOp(doc: Doc, op: Op): Doc {
  return change(doc, [...doc.ops, op], ACTION_OF[op.kind]);
}

/** The document with the text at `index` moved so its box starts at `to`; unchanged when that mark is not text. */
export function moveText(doc: Doc, index: number, to: Point): Doc {
  const op = doc.ops[index];
  if (op?.kind !== 'text') return doc;
  return change(doc, doc.ops.with(index, { ...op, x: to.x, y: to.y }), 'move');
}

/**
 * The document with the label at `index` typed again as `label`, or removed when `label` is undefined (its words were
 * all deleted). Unchanged when that mark is not text or nothing in it differs.
 */
export function editText(doc: Doc, index: number, label: Op | undefined): Doc {
  const op = doc.ops[index];
  if (op?.kind !== 'text' || (label && label.kind !== 'text')) return doc;
  if (!label) return change(doc, doc.ops.toSpliced(index, 1), 'edit');
  if (JSON.stringify(op) === JSON.stringify(label)) return doc;
  return change(doc, doc.ops.with(index, label), 'edit');
}

/** The document with every mark removed, as one step undo brings back. With no marks there is nothing to do. */
export function resetDoc(doc: Doc): Doc {
  return doc.ops.length ? change(doc, [], 'reset') : doc;
}

export const canUndo = (doc: Doc): boolean => doc.past.length > 0;
export const canRedo = (doc: Doc): boolean => doc.future.length > 0;

/** Whether there is anything to save: the image has marks that the attachment does not. */
export const isDirty = (doc: Doc): boolean => doc.ops.length > 0;

/** One step back, and the action it undid; the same document when there is nothing to undo. */
export function undo(doc: Doc): { doc: Doc; action?: Action } {
  const last = doc.past.at(-1);
  if (!last) return { doc };
  return {
    doc: { ops: last.ops, past: doc.past.slice(0, -1), future: [...doc.future, { ops: doc.ops, action: last.action }] },
    action: last.action,
  };
}

/** One step forward again, and the action it redid; the same document when there is nothing to redo. */
export function redo(doc: Doc): { doc: Doc; action?: Action } {
  const next = doc.future.at(-1);
  if (!next) return { doc };
  return {
    doc: { ops: next.ops, past: [...doc.past, { ops: doc.ops, action: next.action }], future: doc.future.slice(0, -1) },
    action: next.action,
  };
}

const DID: Record<Action, string> = {
  highlight: 'Highlighted',
  text: 'Added text',
  move: 'Moved text',
  edit: 'Changed text',
  redact: 'Blacked out an area',
  crop: 'Cropped the image',
  reset: 'Removed every mark',
};

const NOUN: Record<Action, string> = {
  highlight: 'highlight',
  text: 'text',
  move: 'text move',
  edit: 'text change',
  redact: 'black out',
  crop: 'crop',
  reset: 'reset',
};

/** What the live region says after an action, or after undoing or redoing one: "Blacked out an area", "Undid crop". */
export function announce(action: Action, how: 'do' | 'undo' | 'redo' = 'do'): string {
  if (how === 'do') return DID[action];
  return `${how === 'undo' ? 'Undid' : 'Redid'} ${NOUN[action]}`;
}

/** A named choice in a tool's options. */
export interface Ink {
  name: string;
  color: string;
}

/**
 * The highlighter's colours: the four a real set of markers has, bright enough to read as a tint at HIGHLIGHT_ALPHA
 * on a white page and on a photo.
 */
export const HIGHLIGHT_INKS: Ink[] = [
  { name: 'Yellow', color: '#ffd60a' },
  { name: 'Green', color: '#34c759' },
  { name: 'Pink', color: '#ff5fa2' },
  { name: 'Blue', color: '#32ade6' },
];

/** Text colours: a red that shows on most screenshots, then black and white for whatever it does not show on. */
export const TEXT_INKS: Ink[] = [
  { name: 'Red', color: '#e5484d' },
  { name: 'Black', color: '#111111' },
  { name: 'White', color: '#ffffff' },
  { name: 'Yellow', color: '#ffd60a' },
  { name: 'Blue', color: '#2f6fed' },
];

/** How see-through a highlight is: text under it must stay readable, and the colour must still read as a colour. */
export const HIGHLIGHT_ALPHA = 0.4;

/** A blacked-out area is this and nothing else. */
export const REDACT_COLOR = '#000000';

/** The weight text is drawn in: heavy enough to read over a photo. */
export const TEXT_WEIGHT = 600;

/** A text box's height as a multiple of its font size. */
export const TEXT_LINE = 1.2;

/** A size choice: a share of the longer visible side, so a mark looks alike on a phone photo and a small screenshot. */
export interface SizeChoice {
  name: string;
  share: number;
  /** The smallest it gets, in image pixels, however small the image. */
  least: number;
}

/** A medium highlighter covers a line of text in a screenshot shown whole; thin underlines, thick covers a block. */
export const STROKE_WIDTHS: SizeChoice[] = [
  { name: 'Thin', share: 0.01, least: 2 },
  { name: 'Medium', share: 0.02, least: 4 },
  { name: 'Thick', share: 0.04, least: 8 },
];

export const TEXT_SIZES: SizeChoice[] = [
  { name: 'Small', share: 0.025, least: 10 },
  { name: 'Large', share: 0.05, least: 16 },
];

/** A size choice in image pixels for an image of which `visible` shows. */
export function inkSize(choice: SizeChoice, visible: Size): number {
  return Math.max(choice.least, Math.round(choice.share * Math.max(visible.width, visible.height)));
}

const clamp = (value: number, least: number, most: number) => Math.min(Math.max(value, least), most);

/** The rectangle between two corners, whichever way it was dragged; inside `bounds` when given. */
export function rectFrom(a: Point, b: Point, bounds?: Rect): Rect {
  const inside = (p: Point): Point =>
    bounds
      ? { x: clamp(p.x, bounds.x, bounds.x + bounds.width), y: clamp(p.y, bounds.y, bounds.y + bounds.height) }
      : p;
  const [p, q] = [inside(a), inside(b)];
  return { x: Math.min(p.x, q.x), y: Math.min(p.y, q.y), width: Math.abs(p.x - q.x), height: Math.abs(p.y - q.y) };
}

/**
 * The rectangle grown outward to whole pixels. A blacked-out area must cover every pixel it touches: a fractional
 * edge would be blended with what is under it, and a blend still carries the pixel it was meant to hide.
 */
export function pixelRect(r: Rect): Rect {
  const x = Math.floor(r.x);
  const y = Math.floor(r.y);
  return { x, y, width: Math.ceil(r.x + r.width) - x, height: Math.ceil(r.y + r.height) - y };
}

/** The side of the largest block a JPEG is coded in: 16 pixels, when its colour is stored at half size. */
export const JPEG_BLOCK = 16;

/**
 * The rectangle a blacked-out area is painted as in an image saved in blocks of `block` pixels counted from `origin`
 * (the saved image's corner, which a crop moves). A JPEG block that holds both black and picture decodes with
 * neither exact, and a decoder smooths colour across a block's outermost pixels. So the area grows outward by at
 * least one pixel to the block lines: every pixel the owner covered is then in a block that is black all through and
 * decodes as exactly black, at any quality. That covers up to `block` pixels more on each side than was dragged.
 * With a block of 1 (an image saved exactly, as a PNG is) it is the whole-pixel rectangle.
 */
export function blockRect(r: Rect, origin: Point, block: number): Rect {
  if (block <= 1) return pixelRect(r);
  const x = Math.floor((r.x - origin.x - 1) / block) * block + origin.x;
  const y = Math.floor((r.y - origin.y - 1) / block) * block + origin.y;
  return {
    x,
    y,
    width: Math.ceil((r.x + r.width - origin.x + 1) / block) * block + origin.x - x,
    height: Math.ceil((r.y + r.height - origin.y + 1) / block) * block + origin.y - y,
  };
}

/** The rectangle moved by (dx, dy), stopping at the edges of `bounds` without changing size. */
export function nudgeRect(r: Rect, dx: number, dy: number, bounds: Rect): Rect {
  return {
    ...r,
    x: clamp(r.x + dx, bounds.x, Math.max(bounds.x, bounds.x + bounds.width - r.width)),
    y: clamp(r.y + dy, bounds.y, Math.max(bounds.y, bounds.y + bounds.height - r.height)),
  };
}

/** The rectangle with its far corner moved by (dw, dh): never smaller than `least`, never out of `bounds`. */
export function resizeRect(r: Rect, dw: number, dh: number, bounds: Rect, least: number): Rect {
  return {
    ...r,
    width: clamp(r.width + dw, least, Math.max(least, bounds.x + bounds.width - r.x)),
    height: clamp(r.height + dh, least, Math.max(least, bounds.y + bounds.height - r.y)),
  };
}

/** The eight places a rectangle can be dragged by: its corners and the middles of its sides. */
export type Handle = 'n' | 's' | 'e' | 'w' | 'ne' | 'nw' | 'se' | 'sw';
export const HANDLES: Handle[] = ['nw', 'n', 'ne', 'e', 'se', 's', 'sw', 'w'];

/**
 * The rectangle with `handle` dragged to `to`. A handle moves only the edges it is on; an edge stops `least` short of
 * the opposite one, and at the edge of `bounds`.
 */
export function dragHandle(r: Rect, handle: Handle, to: Point, bounds: Rect, least: number): Rect {
  let [left, top, right, bottom] = [r.x, r.y, r.x + r.width, r.y + r.height];
  if (handle.includes('w')) left = clamp(to.x, bounds.x, right - least);
  if (handle.includes('e')) right = clamp(to.x, left + least, bounds.x + bounds.width);
  if (handle.includes('n')) top = clamp(to.y, bounds.y, bottom - least);
  if (handle.includes('s')) bottom = clamp(to.y, top + least, bounds.y + bounds.height);
  return { x: left, y: top, width: right - left, height: bottom - top };
}

/**
 * What a key does to a rectangle being placed (a crop, or an area to black out): the arrow keys move it, Shift with
 * them resizes it from its far corner, Enter takes it and Escape drops it. A step is a hundredth of the longer side
 * of `bounds`, at least one pixel. Undefined for any other key.
 */
export function rectKey(
  e: { key: string; shiftKey: boolean },
  r: Rect,
  bounds: Rect,
): { rect: Rect } | { done: true } | { cancel: true } | undefined {
  if (e.key === 'Enter') return { done: true };
  if (e.key === 'Escape') return { cancel: true };
  const step = Math.max(1, Math.round(Math.max(bounds.width, bounds.height) / 100));
  const move: Record<string, Point> = {
    ArrowLeft: { x: -step, y: 0 },
    ArrowRight: { x: step, y: 0 },
    ArrowUp: { x: 0, y: -step },
    ArrowDown: { x: 0, y: step },
  };
  const by = move[e.key];
  if (!by) return undefined;
  return { rect: e.shiftKey ? resizeRect(r, by.x, by.y, bounds, step) : nudgeRect(r, by.x, by.y, bounds) };
}

/**
 * The part of the image that shows: the newest crop, on whole pixels and inside the image, or all of it. Whole
 * pixels, so the saved image's size is a whole number and its edge is not a blend.
 */
export function cropOf(ops: Op[], image: Size): Rect {
  const crop = ops.findLast((op) => op.kind === 'crop');
  if (crop?.kind !== 'crop') return { x: 0, y: 0, width: image.width, height: image.height };
  const r = pixelRect(crop.rect);
  const x = clamp(r.x, 0, image.width);
  const y = clamp(r.y, 0, image.height);
  return {
    x,
    y,
    width: clamp(r.x + r.width, x, image.width) - x,
    height: clamp(r.y + r.height, y, image.height) - y,
  };
}

/** The size of what shows: the canvas a document is drawn on, and the size of the image it saves as. */
export function visibleSize(ops: Op[], image: Size): Size {
  const { width, height } = cropOf(ops, image);
  return { width, height };
}

/** The index of the newest text whose box holds `p`, or -1. Only text can be picked up and moved. */
export function hitText(ops: Op[], p: Point): number {
  return ops.findLastIndex(
    (op) => op.kind === 'text' && p.x >= op.x && p.x <= op.x + op.width && p.y >= op.y && p.y <= op.y + op.height,
  );
}

/** The CSS font a text mark is drawn in, for the canvas and for the box it is typed in. */
export function textFont(size: number, family: string): string {
  return `${TEXT_WEIGHT} ${size}px ${family}`;
}

/** The part of a 2D context `render` uses; a canvas's own context fits, and so does a test's recorder. */
export type Surface = Pick<
  CanvasRenderingContext2D,
  | 'save'
  | 'restore'
  | 'setTransform'
  | 'beginPath'
  | 'moveTo'
  | 'lineTo'
  | 'stroke'
  | 'clearRect'
  | 'fillRect'
  | 'fillText'
  | 'globalAlpha'
  | 'globalCompositeOperation'
  | 'strokeStyle'
  | 'fillStyle'
  | 'lineWidth'
  | 'lineCap'
  | 'lineJoin'
  | 'font'
  | 'textBaseline'
> & { drawImage(image: never, x: number, y: number, width: number, height: number): void };

function drawStroke(ctx: Surface, op: Extract<Op, { kind: 'stroke' }>): void {
  const [first, ...rest] = op.points;
  if (!first) return;
  ctx.globalAlpha = HIGHLIGHT_ALPHA;
  ctx.globalCompositeOperation = 'source-over';
  ctx.strokeStyle = op.color;
  ctx.lineWidth = op.width;
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';
  // One path stroked once: the line is evenly see-through, even where it crosses itself.
  ctx.beginPath();
  ctx.moveTo(first.x, first.y);
  // A press without a drag has one point; a line back to it draws the round end as a dot.
  for (const p of rest.length ? rest : [first]) ctx.lineTo(p.x, p.y);
  ctx.stroke();
}

function drawText(ctx: Surface, op: Extract<Op, { kind: 'text' }>, family: string): void {
  ctx.globalAlpha = 1;
  ctx.globalCompositeOperation = 'source-over';
  ctx.font = textFont(op.size, family);
  ctx.textBaseline = 'alphabetic';
  ctx.fillStyle = op.color;
  ctx.fillText(op.text, op.x, op.y + op.baseline);
}

function drawRedaction(ctx: Surface, r: Rect): void {
  // Set every time, whatever came before: a blacked-out area is never see-through and never blended.
  ctx.globalAlpha = 1;
  ctx.globalCompositeOperation = 'source-over';
  ctx.fillStyle = REDACT_COLOR;
  ctx.fillRect(r.x, r.y, r.width, r.height);
}

/** How `render` draws for the way the image will be saved; the screen and the export pass the same. */
export interface RenderOptions {
  /** The font family text is drawn in. */
  font?: string;
  /** The block size of the encoding the image is saved in: blacked-out areas grow to its lines (see blockRect). */
  block?: number;
  /** A colour painted under the image, for an encoding with no see-through pixels. */
  paper?: string;
}

/**
 * Draws the document: the image, the highlights and text in the order they were made, then every blacked-out area on
 * top of all of it, so nothing made later (a highlight is see-through) can show what an area hides. The context
 * belongs to a canvas the size of `visibleSize(ops, image)`; a crop only moves the origin, so pixels outside it are
 * never on the canvas. The saved image is that canvas encoded, which is why it has no layers and no trace of what
 * was under a black rectangle.
 */
export function render(ops: Op[], ctx: Surface, image: Size, o: RenderOptions = {}): void {
  const crop = cropOf(ops, image);
  const family = o.font ?? 'sans-serif';
  ctx.save();
  ctx.setTransform(1, 0, 0, 1, -crop.x, -crop.y);
  ctx.globalAlpha = 1;
  ctx.globalCompositeOperation = 'source-over';
  // The canvas is drawn again for every change; an image with see-through parts must not pile up on itself.
  ctx.clearRect(crop.x, crop.y, crop.width, crop.height);
  if (o.paper) {
    ctx.fillStyle = o.paper;
    ctx.fillRect(crop.x, crop.y, crop.width, crop.height);
  }
  ctx.drawImage(image as never, 0, 0, image.width, image.height);
  for (const op of ops) {
    if (op.kind === 'stroke') drawStroke(ctx, op);
    else if (op.kind === 'text') drawText(ctx, op, family);
  }
  for (const op of ops) {
    if (op.kind === 'redact') drawRedaction(ctx, blockRect(op.rect, crop, o.block ?? 1));
  }
  ctx.restore();
}
